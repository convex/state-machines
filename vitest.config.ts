import { defineConfig } from "vitest/config";

// The Convex functions and the library, in the edge runtime convex-test needs.
export default defineConfig({
  test: {
    include: ["convex/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
  },
});
