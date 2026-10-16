import tseslint from "typescript-eslint";
import machines from "./eslint-rules/index.js";

// The machines rules (eslint-rules/README.md): no optional or nullable fields
// next to a machine's state union, no db writes to a machine's state or rows,
// no way round the internal brand, and a reason on any eslint-disable that
// turns one off. They find machines by the union's shape and the field's
// name, and with types (convex/ is linted with them) by the app's DataModel.
export default [
  // The scenario ports are v3's, waiting to be re-ported to v5: not linted for now.
  { ignores: ["**/_generated/**", "**/node_modules/**", "scenarios-a/**", "scenarios-b/**"] },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    plugins: { machines, "@typescript-eslint": tseslint.plugin },
    rules: {
      "machines/no-optional-on-machine-tables": "error",
      "machines/no-direct-state-writes": "error",
      "machines/no-brand-bypass": "error",
      "machines/require-disable-reason": "error",
    },
  },
  // Types let the rules read the data model (which tables hold a machine),
  // an ID's table, a spread's fields and a union imported from another file.
  {
    files: ["convex/**/*.ts", "scripts/**/*.ts"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "@typescript-eslint/no-explicit-any": "error" },
  },
  // App code writes through the guarded builders in convex/functions.ts,
  // which the catalog makes from the raw ones in convex/machines.ts. The raw
  // ones skip the write guard, compile-time and runtime.
  {
    files: ["convex/**/*.ts"],
    ignores: ["convex/machines.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/_generated/server"],
              importNames: ["mutation", "internalMutation"],
              message:
                "Import mutation and internalMutation from ./functions: their ctx.db can't write a machine's state or delete its rows. The raw builders skip that guard.",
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
  // convex/machines.ts registers the delivery. The tests, their setup, the
  // probes and the fixtures run it, and reach for `_handler`, on purpose.
  { files: ["convex/machines.ts"], rules: { "machines/no-brand-bypass": ["error", { deliver: false }] } },
  {
    files: ["convex/**/*.test.ts", "convex/test.setup.ts", "convex/types.check.ts", "convex/fixtures/**"],
    rules: { "machines/no-brand-bypass": "off" },
  },
  {
    files: ["eslint-rules/**"],
    rules: { "machines/no-optional-on-machine-tables": "off", "machines/no-direct-state-writes": "off", "machines/no-brand-bypass": "off" },
  },
];
