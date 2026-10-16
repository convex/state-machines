import noDirectStateWrites from "./no-direct-state-writes.js";
import noOptionalOnMachineTables from "./no-optional-on-machine-tables.js";
import requireDisableReason from "./require-disable-reason.js";

// Lint rules that keep a schema-first state machine design intact
// (README.md). Register as `machines`. They find a machine's tables by the
// union's shape and the field's name, and with type information (convex/ is
// linted with it) by the app's DataModel: there's nothing to configure.
const plugin = {
  meta: { name: "eslint-plugin-machines", version: "0.3.0" },
  rules: {
    "no-optional-on-machine-tables": noOptionalOnMachineTables,
    "no-direct-state-writes": noDirectStateWrites,
    "require-disable-reason": requireDisableReason,
  },
};

// All three rules as errors.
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
