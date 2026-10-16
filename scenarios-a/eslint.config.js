import tseslint from "typescript-eslint";
import machines from "../eslint-rules/index.js";

// This app has its own DataModel. The root deliberately skips scenario
// ports, so run the v4 rules here, including the sendServer boundary.
export default [
  { ignores: ["convex/_generated/**", "node_modules/**"] },
  {
    files: ["convex/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { machines, "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "machines/no-optional-on-machine-tables": "error",
      "machines/no-direct-state-writes": "error",
      "machines/server-sends-in-internal": "error",
      "machines/require-disable-reason": "error",
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    files: ["convex/**/*.ts"],
    ignores: ["convex/functions.ts", "convex/machines.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/_generated/server"],
              importNames: ["mutation", "internalMutation"],
              message: "Import the guarded builders from functions.ts.",
            },
          ],
        },
      ],
    },
  },
  {
    // These deliberately exercise the mistakes the types and runtime refuse.
    files: ["convex/**/*.test.ts", "convex/**/types.check.ts", "convex/writes.fixture.ts"],
    rules: { "machines/no-direct-state-writes": "off", "machines/server-sends-in-internal": "off" },
  },
];
