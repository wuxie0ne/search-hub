import { expect, it } from "vitest";
import { createContainer } from "../app/container.js";
import { loadConfig } from "../config.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";

it("changes only an authenticated admin's password and revokes existing sessions", async () => {
  const oldPassword = "InitialPassword123";
  const newPassword = "UpdatedPassword456";
  const config = loadConfig({
    APP_ENV: "test",
    SEARCHHUB_PROXY_PUBLIC: "false",
    DATABASE_PATH: ":memory:",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SESSION_SECRET: "b".repeat(32),
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: oldPassword
  });
  const container = await createContainer(config, createLogger("silent"));
  const { app } = createApp(container);
  const login = (password: string) =>
    app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password })
    });
  const change = (cookie: string, currentPassword: string, next: string) =>
    app.request("/api/admin/v1/password", {
      method: "PUT",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword, newPassword: next })
    });
  const me = (cookie: string) => app.request("/api/admin/v1/me", { headers: { cookie } });
  try {
    const first = (await login(oldPassword)).headers.get("set-cookie")!.split(";")[0]!;
    const second = (await login(oldPassword)).headers.get("set-cookie")!.split(";")[0]!;
    expect((await change("", oldPassword, newPassword)).status).toBe(401);
    expect((await change(first, "wrong", newPassword)).status).toBe(403);
    for (const invalid of ["short1", "OnlyLettersHere", oldPassword]) {
      expect((await change(first, oldPassword, invalid)).status).toBe(400);
    }
    expect((await me(first)).status).toBe(200);
    expect((await me(second)).status).toBe(200);
    const response = await change(first, oldPassword, newPassword);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(401);
    expect((await login(oldPassword)).status).toBe(401);
    expect((await login(newPassword)).status).toBe(200);
  } finally {
    container.sqlite.close();
  }
});
