import { defineConfig } from "vitest/config";

// The oracle tests on their own, in the edge runtime convex-test needs:
// `npm run test:oracles`, and the gap check's `--config`.
export default defineConfig({
  test: {
    include: ["src/client/**/*oracle*.test.ts"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
  },
});
