import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "apps/server/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["packages/**/src/**/*.ts", "apps/server/src/**/*.ts"],
      exclude: ["**/index.ts", "**/*.d.ts"]
    }
  }
});
