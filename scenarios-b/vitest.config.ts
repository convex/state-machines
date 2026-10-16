import { defineConfig } from "vitest/config";

// The five scenarios' functions and the library, in the edge runtime
// convex-test needs. Run from this folder: the root's config doesn't see it.
export default defineConfig({
  test: {
    setupFiles: ["./capture.setup.ts"],
    include: ["convex/**/*.test.ts"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
  },
});
