import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": new URL(".", import.meta.url).pathname,
      "better-sqlite3": new URL("./tests/better-sqlite3-on-bun.ts", import.meta.url).pathname,
    },
  },
  test: {
    server: { deps: { inline: ["zod", "@get-bb/plugin-sdk"] } },
    testTimeout: 30_000,
    projects: [
      { extends: true, test: { name: "dom", environment: "jsdom", include: ["app.test.tsx", "sidebar-footer.test.tsx", "banked-resets.test.tsx", "stale-usage.test.tsx", "lib/card-pace.test.ts"] } },
      { extends: true, test: { name: "node", environment: "node", include: ["*.test.ts", "*.test.tsx", "lib/*.test.ts", "tests/*.test.mjs"], exclude: [...configDefaults.exclude, ...["app.test.tsx", "sidebar-footer.test.tsx", "banked-resets.test.tsx", "stale-usage.test.tsx", "lib/card-pace.test.ts"]] } },
    ],
  },
});
