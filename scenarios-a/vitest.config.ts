import { defineConfig } from "vitest/config";

// The five scenarios' Convex functions, in the edge runtime convex-test
// needs. The library is the root's; timers and history live in this app's schema.
export default defineConfig({
  test: {
    include: ["convex/**/*.test.ts"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
  },
  server: { fs: { allow: [".."] } },
});
