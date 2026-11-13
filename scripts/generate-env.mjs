import { randomBytes } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";

const envPath = new URL("../.env", import.meta.url);
const examplePath = new URL("../.env.example", import.meta.url);

try {
  await access(envPath);
  console.log(".env already exists; leaving it unchanged");
  process.exit(0);
} catch {
  // Create a new local file below.
}

const adminPassword = `${randomBytes(24).toString("base64url")}a1`;
const replacements = new Map([
  ["ENCRYPTION_KEY", randomBytes(32).toString("base64")],
  ["SESSION_SECRET", randomBytes(48).toString("base64url")],
  ["ADMIN_PASSWORD", adminPassword],
  ["SEARCHHUB_UID", String(process.getuid?.() ?? 1000)],
  ["SEARCHHUB_GID", String(process.getgid?.() ?? 1000)],
  ["DATABASE_PATH", "./data/searchhub.db"]
]);

let contents = await readFile(examplePath, "utf8");
for (const [key, value] of replacements) {
  contents = contents.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`);
}
await writeFile(envPath, contents, { encoding: "utf8", mode: 0o600 });
console.log(`Created .env. Initial admin password: ${adminPassword}`);
console.log(
  "Store the admin password securely; it is not recoverable from the generated .env after you change it."
);
