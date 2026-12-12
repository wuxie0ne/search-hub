import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/server/src/**/*.test.ts", "apps/web/tests/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      include: ["apps/server/src/**/*.ts"],
      exclude: ["**/*.test.ts", "**/index.ts", "**/stdio.ts", "**/*.d.ts"]
    }
  }
});
