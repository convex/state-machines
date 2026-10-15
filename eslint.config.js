import tseslint from "typescript-eslint";
import machines from "./eslint-rules/index.js";
import ownership from "./eslint-rules/ownership.json" with { type: "json" };

// The machines rules (eslint-rules/README.md): no optional or nullable fields
// next to a machine's state union, no db writes to a machine's state, and a
// reason on any eslint-disable that turns either off. ownership.json says
// which tables and fields each machine owns; `npm run lint` checks it's
// current before it lints, and runs the rules' tests and the schema check
// after.
export default [
  // scenarios-a/ and scenarios-b/ are apps of their own, with their own
  // machines, so this app's ownership.json doesn't describe them.
  { ignores: ["**/_generated/**", "**/node_modules/**", "scenarios-*/**"] },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    plugins: { machines, "@typescript-eslint": tseslint.plugin },
    settings: { machines: ownership },
    rules: {
      "machines/no-optional-on-machine-tables": "error",
      "machines/no-direct-state-writes": "error",
      "machines/require-disable-reason": "error",
    },
  },
  // Types let the rules read an ID's table (`patch(projectId, ...)`), a
  // spread's fields and a union imported from another file.
  {
    files: ["convex/**/*.ts", "scripts/**/*.ts"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "@typescript-eslint/no-explicit-any": "error" },
  },
  // App code writes through the guarded builders in convex/functions.ts. The
  // raw ones skip the write guard, compile-time and runtime.
  {
    files: ["convex/**/*.ts"],
    ignores: ["convex/functions.ts", "convex/timers.ts", "convex/history/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/_generated/server"],
              importNames: ["mutation", "internalMutation"],
              message:
                "Import mutation and internalMutation from ./functions: their ctx.db can't write a machine's state. The raw builders skip that guard.",
            },
          ],
        },
      ],
    },
  },
  // The library writes the machines' state. The tests, the compile-time probe
  // and the fixtures write it on purpose, to prove the guards refuse it, and
  // the rules' own tests are full of the mistakes they catch.
  {
    files: ["convex/lib/machine.ts", "convex/**/*.test.ts", "convex/types.check.ts", "convex/fixtures/**"],
    rules: { "machines/no-direct-state-writes": "off" },
  },
  {
    files: ["eslint-rules/**"],
    rules: { "machines/no-optional-on-machine-tables": "off", "machines/no-direct-state-writes": "off" },
  },
];
