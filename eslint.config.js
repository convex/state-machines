import pluginJs from "@eslint/js";
import convexPlugin from "@convex-dev/eslint-plugin";
import globals from "globals";
import oracles from "@tanstack/eslint-plugin-oracles";
import tseslint from "typescript-eslint";
import machines from "./src/eslint/index.js";

// Convex's own rules on every Convex function, and this package's rules
// (src/eslint, `@convex-dev/state-machines/eslint`) on the example apps, as
// an app would use them. With types, they read each app's DataModel.
export default [
  {
    ignores: ["dist/**", "viewer/scripts/*.mjs", "site/scripts/**", "site/dist/**", "**/_generated/**", "**/node_modules/**", "**/.convex/**", "**/*.config.{js,mjs,cjs,ts}", "src/eslint/fixture/**"],
  },
  {
    files: ["**/*.{js,mjs,ts}"],
    languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true, allowTaggedTemplates: true }],
    },
  },
  // Convex code: the package and each app's convex/ run in Convex's runtime.
  {
    files: ["src/**/*.ts", "examples/*/convex/**/*.ts"],
    languageOptions: { globals: globals.worker },
    plugins: { "@convex-dev": convexPlugin },
    rules: {
      ...convexPlugin.configs.recommended[0].rules,
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
  // The lint rules, and the apps' scripts, run in Node.
  { files: ["src/eslint/**/*.js", "examples/*/scripts/**/*.ts"], languageOptions: { globals: globals.node } },

  // The package's rules on the example apps.
  { files: ["examples/*/convex/**/*.ts"], ...machines.configs.recommended },
  // App code writes through the guarded builders in convex/functions.ts,
  // which the catalog makes from the raw ones in convex/machines.ts. The raw
  // ones skip the write guard, compile-time and runtime.
  {
    files: ["examples/*/convex/**/*.ts"],
    ignores: ["examples/*/convex/machines.ts", "examples/*/convex/functions.ts", "examples/*/convex/**/*.test.ts", "examples/*/convex/**/*.fixture.ts"],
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
  // The tests, the compile-time probes and the fixtures write a machine's
  // state on purpose, to prove the guards refuse it, and run the delivery and
  // reach for `_handler`, as the tests' way to the internal brand.
  {
    files: ["examples/*/convex/**/*.test.ts", "examples/*/convex/**/*.check.ts", "examples/*/convex/**/*.fixture.ts", "examples/*/convex/test.*.ts", "examples/*/*.setup.ts"],
    rules: { "machines/no-direct-state-writes": "off", "machines/no-brand-bypass": "off" },
  },
  // The compile-time probes (*.check.ts) are never run: their calls aren't
  // awaited, and their arguments are there for their types.
  {
    files: ["examples/*/convex/**/*.check.ts"],
    rules: { "@typescript-eslint/no-floating-promises": "off", "@typescript-eslint/no-unused-vars": "off" },
  },
  // Each app's convex/machines.ts registers the delivery.
  { files: ["examples/*/convex/machines.ts"], rules: { "machines/no-brand-bypass": ["error", { deliverEvent: false }] } },
  // The oracle tests (src/client/*.oracle.test.ts) and their fixtures: only
  // `oracleProperty` declares a law there, and no comment switches a rule off.
  oracles.configs.recommended,
  oracles.configs.production,
];
