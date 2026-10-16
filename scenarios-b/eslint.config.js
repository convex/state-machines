import tseslint from "typescript-eslint";
import machines from "../eslint-rules/index.js";

// Standalone lint: the root deliberately excludes both scenario folders.
// The v5 brand protects server events; these rules protect schema and writes.
export default [
  { ignores: ["**/_generated/**", "**/node_modules/**", "**/.convex/**"] },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    plugins: { machines },
    rules: {
      "machines/no-optional-on-machine-tables": "error",
      "machines/no-direct-state-writes": "error",
      "machines/require-disable-reason": "error",
    },
  },
  {
    files: ["convex/**/*.ts"],
    ignores: ["convex/functions.ts", "convex/machines.ts", "convex/**/*.test.ts", "convex/*.fixture.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{
        group: ["**/_generated/server"], importNames: ["mutation", "internalMutation"],
        message: "Use the guarded mutation builders from functions.ts.",
      }] }],
    },
  },
  // Deliberate bad writes and server calls prove the boundaries in tests
  // and compile-time probes; the fixture is the runtime escape-hatch probe.
  {
    files: ["convex/**/*.test.ts", "convex/scenarios.check.ts", "convex/*.fixture.ts"],
    rules: { "machines/no-direct-state-writes": "off" },
  },
];
