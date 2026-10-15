import noDirectStateWrites from "./no-direct-state-writes.js";
import noOptionalOnMachineTables from "./no-optional-on-machine-tables.js";
import requireDisableReason from "./require-disable-reason.js";

// Lint rules that keep a schema-first state machine design intact
// (README.md). Register as `machines`, and pass what each machine owns as
// `settings.machines` (eslint-rules/ownership.json).
const plugin = {
  meta: { name: "eslint-plugin-machines", version: "0.1.0" },
  rules: {
    "no-optional-on-machine-tables": noOptionalOnMachineTables,
    "no-direct-state-writes": noDirectStateWrites,
    "require-disable-reason": requireDisableReason,
  },
};

// All three rules as errors. Add `settings: { machines: ownership }` beside it.
plugin.configs = {
  recommended: {
    plugins: { machines: plugin },
    rules: {
      "machines/no-optional-on-machine-tables": "error",
      "machines/no-direct-state-writes": "error",
      "machines/require-disable-reason": "error",
    },
  },
};

export default plugin;
