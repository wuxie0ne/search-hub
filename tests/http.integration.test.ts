import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { generateApiToken, hashPassword } from "../packages/auth/src/index.js";
import {
  adminUsers,
  apiTokens,
  createDatabase,
  runSqlMigrations,
  type DatabaseHandle
} from "../packages/database/src/index.js";
import { createApp } from "../apps/server/src/app.js";
import { syncCatalog } from "../apps/server/src/bootstrap.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createLogger } from "../apps/server/src/logger.js";
import { createServices } from "../apps/server/src/services.js";

const databasePath = process.env.TEST_DATABASE_PATH ?? ":memory:";

describe("HTTP application integration", () => {
  let database: DatabaseHandle;
  let webRoot = "";
  let app: ReturnType<typeof createApp>;
  const username = `test-admin-${randomUUID()}`;
  const password = "IntegrationPassword123";
  let integrationToken = "";
  let integrationTokenId = "";

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), "searchhub-web-"));
    await mkdir(join(webRoot, "assets"), { recursive: true });
    await writeFile(join(webRoot, "assets", "test.css"), "body { color: #111; }");
    const config = loadConfig({
      ...process.env,
      APP_ENV: "test",
      DATABASE_PATH: databasePath,
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      SESSION_SECRET: "test-session-secret-that-is-at-least-32-characters",
      PUBLIC_ORIGIN: "http://localhost:8080",
      TRUSTED_ORIGINS: "http://localhost:5173,http://localhost:8080",
      MIGRATIONS_PATH: "migrations",
      WEB_ROOT: webRoot
    });
    database = createDatabase(databasePath);
    await runSqlMigrations(database, "migrations");
    await syncCatalog(database.db);
    await database.db
      .insert(adminUsers)
      .values({ username, passwordHash: await hashPassword(password) });
    const logger = createLogger(config);
    const services = await createServices(config, database.db, logger);
    app = createApp({ config, database, logger, services });
  });

  afterAll(async () => {
    if (integrationTokenId)
      await database.db.delete(apiTokens).where(eq(apiTokens.id, integrationTokenId));
    await database.db.delete(adminUsers).where(eq(adminUsers.username, username));
    await database.close();
    await rm(webRoot, { recursive: true, force: true });
  });

  it("enforces login, CSRF, Bearer scope, and Origin checks", async () => {
    const login = await app.request("/api/admin/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    expect(login.status).toBe(200);
    const cookiePairs = login.headers.get("set-cookie") ?? "";
    const session = /sh_session=([^;,]+)/.exec(cookiePairs)?.[1];
    const csrf = /sh_csrf=([^;,]+)/.exec(cookiePairs)?.[1];
    expect(session).toBeTruthy();
    expect(csrf).toBeTruthy();

    const blocked = await app.request("/api/admin/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `sh_session=${session}` },
      body: JSON.stringify({ name: randomUUID() })
    });
    expect(blocked.status).toBe(403);

    const created = await app.request("/api/admin/v1/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `sh_session=${session}`,
        "X-CSRF-Token": csrf!
      },
      body: JSON.stringify({
        name: randomUUID(),
        scopes: ["providers:read", "search:read", "fetch:read"],
        allowed_providers: [],
        rpm_limit: 100,
        daily_limit: 1000,
        monthly_limit: 5000,
        expires_at: null
      })
    });
    expect(created.status).toBe(201);
    const payload = (await created.json()) as { token: { id: string; plaintext: string } };
    integrationToken = payload.token.plaintext;
    integrationTokenId = payload.token.id;
    const storedToken = await database.db.query.apiTokens.findFirst({
      where: eq(apiTokens.id, integrationTokenId)
    });
    expect(storedToken?.encryptedSecret).toMatch(
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
    );
    expect(storedToken?.encryptedSecret).not.toContain(integrationToken);
    const revealedToken = await app.request(`/api/admin/v1/tokens/${integrationTokenId}/secret`, {
      headers: { Cookie: `sh_session=${session}` }
    });
    expect(revealedToken.status).toBe(200);
    expect(revealedToken.headers.get("cache-control")).toBe("no-store");
    expect(((await revealedToken.json()) as { secret: string }).secret).toBe(integrationToken);
    const tokenList = await app.request("/api/admin/v1/tokens", {
      headers: { Cookie: `sh_session=${session}` }
    });
    expect(
      (
        (await tokenList.json()) as { tokens: { id: string; secret_available: boolean }[] }
      ).tokens.find((token) => token.id === integrationTokenId)?.secret_available
    ).toBe(true);
    const sameOriginCapabilities = await app.request(
      "http://100.64.1.99:8080/api/v1/capabilities",
      {
        headers: {
          Authorization: `Bearer ${payload.token.plaintext}`,
          Origin: "http://100.64.1.99:8080"
        }
      }
    );
    expect(sameOriginCapabilities.status).toBe(200);
    expect(
      ((await sameOriginCapabilities.json()) as { providers: unknown[] }).providers
    ).toHaveLength(26);

    const asset = await app.request("http://100.64.1.99:8080/assets/test.css", {
      headers: {
        Accept: "text/css,*/*;q=0.1",
        Origin: "http://100.64.1.99:8080"
      }
    });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/css");
    expect(await asset.text()).toContain("color");

    const overview = await app.request("/api/admin/v1/stats/overview", {
      headers: { Cookie: `sh_session=${session}` }
    });
    expect(overview.status).toBe(200);
    expect(((await overview.json()) as { providers: { total: number } }).providers.total).toBe(26);

    const integration = await app.request("/api/admin/v1/integration", {
      headers: { Cookie: `sh_session=${session}` }
    });
    expect(integration.status).toBe(200);
    expect(await integration.json()).toEqual({
      public_origin: "http://localhost:8080",
      mcp_enabled: true,
      mcp_path: "/mcp"
    });

    const originBlocked = await app.request("http://100.64.1.99:8080/api/v1/capabilities", {
      headers: {
        Authorization: `Bearer ${payload.token.plaintext}`,
        Origin: "https://evil.example"
      }
    });
    expect(originBlocked.status).toBe(403);
  });

  it("lists credentials across providers and accepts key-only creation", async () => {
    const login = await app.request("/api/admin/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    expect(login.status).toBe(200);
    const cookiePairs = login.headers.get("set-cookie") ?? "";
    const session = /sh_session=([^;,]+)/.exec(cookiePairs)?.[1];
    const csrf = /sh_csrf=([^;,]+)/.exec(cookiePairs)?.[1];
    expect(session).toBeTruthy();
    expect(csrf).toBeTruthy();
    const headers = {
      Cookie: `sh_session=${session}`,
      "X-CSRF-Token": csrf!,
      "Content-Type": "application/json"
    };

    const providerResponse = await app.request("/api/admin/v1/providers", {
      headers: { Cookie: `sh_session=${session}` }
    });
    expect(providerResponse.status).toBe(200);
    const providerList = (
      (await providerResponse.json()) as {
        providers: {
          instanceId: string;
          name: string;
          code: string;
          supported_filters: Record<string, boolean>;
        }[];
      }
    ).providers;
    expect(
      providerList.find((provider) => provider.code === "anysearch")?.supported_filters
    ).toMatchObject({ language: true, region: true });
    const targets = providerList.slice(0, 2);
    expect(targets).toHaveLength(2);

    const createdCredentials: {
      id: string;
      alias: string;
      secret: string;
      provider: (typeof targets)[number];
    }[] = [];
    try {
      for (const provider of targets) {
        const created = await app.request(
          `/api/admin/v1/providers/${provider.instanceId}/credentials`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ secret: `integration-test-secret-${provider.code}` })
          }
        );
        expect(created.status).toBe(201);
        const credential = ((await created.json()) as { credential: { id: string; alias: string } })
          .credential;
        expect(credential.alias).toMatch(/^Key [0-9a-f]{8}$/);
        createdCredentials.push({
          ...credential,
          secret: `integration-test-secret-${provider.code}`,
          provider
        });
      }

      const listed = await app.request("/api/admin/v1/credentials", {
        headers: { Cookie: `sh_session=${session}` }
      });
      expect(listed.status).toBe(200);
      const credentials = (
        (await listed.json()) as {
          credentials: {
            id: string;
            provider_instance_id: string;
            provider_name: string;
            provider_code: string;
            masked_secret: string;
          }[];
        }
      ).credentials;
      for (const created of createdCredentials) {
        expect(credentials).toContainEqual(
          expect.objectContaining({
            id: created.id,
            provider_instance_id: created.provider.instanceId,
            provider_name: created.provider.name,
            provider_code: created.provider.code,
            masked_secret: "••••••••"
          })
        );
        const revealed = await app.request(`/api/admin/v1/credentials/${created.id}/secret`, {
          headers: { Cookie: `sh_session=${session}` }
        });
        expect(revealed.status).toBe(200);
        expect(revealed.headers.get("cache-control")).toBe("no-store");
        expect(((await revealed.json()) as { secret: string }).secret).toBe(created.secret);
      }
    } finally {
      await Promise.all(
        createdCredentials.map((credential) =>
          app.request(`/api/admin/v1/credentials/${credential.id}`, {
            method: "DELETE",
            headers
          })
        )
      );
    }
  });

  it("regenerates legacy tokens that predate reversible encrypted storage", async () => {
    const login = await app.request("/api/admin/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    const cookiePairs = login.headers.get("set-cookie") ?? "";
    const session = /sh_session=([^;,]+)/.exec(cookiePairs)?.[1];
    const csrf = /sh_csrf=([^;,]+)/.exec(cookiePairs)?.[1];
    expect(session).toBeTruthy();
    expect(csrf).toBeTruthy();

    const legacy = generateApiToken();
    const legacyId = randomUUID();
    await database.db.insert(apiTokens).values({
      id: legacyId,
      name: "Legacy integration token",
      tokenPrefix: legacy.prefix,
      tokenHash: legacy.hash,
      scopes: ["search:read"]
    });
    try {
      const unavailable = await app.request(`/api/admin/v1/tokens/${legacyId}/secret`, {
        headers: { Cookie: `sh_session=${session}` }
      });
      expect(unavailable.status).toBe(409);

      const regenerated = await app.request(`/api/admin/v1/tokens/${legacyId}/regenerate`, {
        method: "POST",
        headers: { Cookie: `sh_session=${session}`, "X-CSRF-Token": csrf! }
      });
      expect(regenerated.status).toBe(200);
      const replacement = (await regenerated.json()) as { secret: string };
      expect(replacement.secret).toMatch(/^sh_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

      const revealed = await app.request(`/api/admin/v1/tokens/${legacyId}/secret`, {
        headers: { Cookie: `sh_session=${session}` }
      });
      expect(revealed.status).toBe(200);
      expect(((await revealed.json()) as { secret: string }).secret).toBe(replacement.secret);
    } finally {
      await database.db.delete(apiTokens).where(eq(apiTokens.id, legacyId));
    }
  });

  it("rejects SSRF fetch targets even for an authenticated user flow", async () => {
    const denied = await app.request("/api/v1/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${integrationToken}` },
      body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data" })
    });
    expect(denied.status).toBe(400);
  });
});
