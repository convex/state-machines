import { defineConfig } from "vitest/config";

// The five scenarios' Convex functions, in the edge runtime convex-test
// needs. The library and the history component are the root's, one level up.
export default defineConfig({
  test: {
    include: ["convex/**/*.test.ts"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
  },
  server: { fs: { allow: [".."] } },
});
