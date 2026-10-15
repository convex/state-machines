import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The machines rules' tests, and the schema-level check, in Node. The root
// config runs convex/ in the edge runtime, which ESLint doesn't run in.
export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  test: {
    include: ["eslint-rules/**/*.test.{js,ts}"],
    environment: "node",
    testTimeout: 30_000,
  },
});
