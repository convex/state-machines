import {
  bindingOf,
  keyName,
  literalsAt,
  looksLikeDb,
  machinesOf,
  memberName,
  staticString,
  tablesOfId,
  textOf,
  typeHas,
  typesOf,
  unwrap,
  variableOf,
} from "./utils.js";

// Only a machine changes its state. `ctx.db.insert`, `patch` and `replace`
// that write a machine's state field or rev (or, on a row union, its status
// and its states' data) are refused, wherever they are, except where the
// config turns the rule off (the library). Machine modules aren't exempt:
// an effect returns the next state's data and the library writes it, and
// the runtime guard refuses an effect's own write. An insert or a replace on
// a machine's table always writes its state, so either is refused outright.
//
// What it follows: `ctx.db` and `db` however they're named, destructured or
// aliased (`const write = ctx.db.patch`), casts, computed keys with a const
// name, spreads, `Object.assign` and update objects filled in later, as far
// as the file shows them. With type information it also reads an ID's table
// (`patch(projectId, ...)`) and the fields of anything spread or passed in.
// What it can't see: a key or a value only known at runtime, spread
// arguments, a helper that wraps the db, and writes from another function
// (`ctx.runMutation`). The runtime guard has those.

const WRITES = new Set(["insert", "patch", "replace"]);

const isObjectAssign = (node) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Object" &&
  !node.callee.computed &&
  node.callee.property.name === "assign";

export default {
  meta: {
    type: "problem",
    docs: { description: "Only a machine writes its state: no db writes to a machine's state field or rev." },
    schema: [],
    messages: {
      patch:
        "This patch {{verb}} `{{key}}`{{via}}, {{what}} on {{table}}. Only the machine changes it: send it an event with `{{send}}` ({{module}}). If no event does what you need, add a transition to the machine.",
      insert:
        "{{table}} rows hold {{whose}} state ({{owned}}), so they're created by {{create}} ({{module}}), which sets the initial state. Don't insert them directly.",
      replace:
        "A replace on {{table}} rewrites {{whose}} state ({{owned}}). Patch the app's own fields instead, and change the state by sending an event with `{{send}}` ({{module}}).",
      unknownTable:
        "This {{method}} {{verb}} `{{key}}`{{via}}, which is {{owners}}. If that's the table, send the machine an event instead. If it isn't, name the table, `{{named}}`, so this rule can tell.",
    },
  },

  create(context) {
    const machines = machinesOf(context);
    if (!machines.length) return {};
    const types = typesOf(context);
    const byTable = new Map();
    for (const machine of machines) byTable.set(machine.table, [...(byTable.get(machine.table) ?? []), machine]);

    // `ctx.db`, `db`, `const db = ctx.db`, `const { db } = ctx`, `({ db }) =>`,
    // and anything typed as a db writer.
    function isDb(node, depth = 0) {
      node = unwrap(node);
      if (!node || depth > 5) return false;
      if (node.type === "MemberExpression" && memberName(node, context) === "db") return true;
      if (node.type === "Identifier") {
        if (node.name === "db" || node.name.endsWith("Db")) return true;
        const binding = bindingOf(variableOf(context, node));
        if (binding?.path.at(-1) === "db") return true;
        if (binding && !binding.path.length && binding.init && isDb(binding.init, depth + 1)) return true;
      }
      return looksLikeDb(types, node);
    }

    // The write method a call makes: `ctx.db.patch(...)`, `ctx.db["patch"](...)`,
    // or `patch(...)` after `const { patch } = ctx.db`, `const patch =
    // ctx.db.patch` or `ctx.db.patch.bind(ctx.db)`.
    function writeMethod(call) {
      const callee = unwrap(call.callee);
      if (callee.type === "MemberExpression") return methodOf(callee);
      if (callee.type !== "Identifier") return null;
      const binding = bindingOf(variableOf(context, callee));
      if (binding && !binding.path.length && !binding.reassigned) {
        let init = unwrap(binding.init);
        if (init?.type === "CallExpression" && init.callee.type === "MemberExpression" && memberName(init.callee, context) === "bind")
          init = unwrap(init.callee.object);
        return init?.type === "MemberExpression" ? methodOf(init) : null;
      }
      const name = binding?.path.at(-1);
      if (!WRITES.has(name)) return null;
      if (binding.path.length >= 2) return binding.path.at(-2) === "db" ? name : null;
      return binding.init && isDb(binding.init) ? name : null;
    }

    function methodOf(member) {
      const name = memberName(member, context);
      return WRITES.has(name) && isDb(member.object) ? name : null;
    }

    // The keys a written value has, from among `keys`: written out, spread
    // in from an object in the file, assigned later (`update.stage = ...`),
    // or (with types) in the type of whatever is spread or passed. Each is
    // reported where the call shows it: the property, the spread, or the
    // value passed.
    function keysIn(value, keys) {
      const found = new Map();
      const add = (key, node, verb, via) => {
        if (keys.has(key) && !found.has(key)) found.set(key, { key, node, verb, via });
      };
      collect(value, { at: value, via: "", keys, add, depth: 0 });
      if (types)
        for (const key of keys)
          if (!found.has(key) && typeHas(types, value, key)) add(key, value, "can write", " (its type has it)");
      return [...found.values()];
    }

    function collect(node, { at, via, keys, add, depth }) {
      node = unwrap(node);
      if (!node || depth > 5) return;
      const deeper = { at, via, keys, add, depth: depth + 1 };
      if (node.type === "ObjectExpression") {
        for (const property of node.properties) {
          const here = depth ? at : property;
          if (property.type === "Property") {
            const name = keyName(property, context);
            if (name !== null) add(name, here, "writes", via);
            else if (types) for (const key of literalsAt(types, property.key) ?? []) add(key, here, "writes", via);
            continue;
          }
          const through = depth ? via : ` through \`${textOf(context, property)}\``;
          collect(property.argument, { ...deeper, at: here, via: through });
          if (types)
            for (const key of keys)
              if (typeHas(types, unwrap(property.argument), key)) add(key, here, "can write", `${through} (its type has it)`);
        }
        return;
      }
      if (node.type === "ConditionalExpression") {
        collect(node.consequent, deeper);
        collect(node.alternate, deeper);
        return;
      }
      if (node.type === "LogicalExpression") {
        collect(node.left, deeper);
        collect(node.right, deeper);
        return;
      }
      if (isObjectAssign(node)) {
        for (const source of node.arguments) collect(source, deeper);
        return;
      }
      if (node.type !== "Identifier") return;
      const variable = variableOf(context, node);
      const binding = bindingOf(variable);
      const named = depth ? via : ` through \`${node.name}\``;
      if (binding?.init && !binding.path.length) collect(binding.init, { ...deeper, via: named });
      // `const update = {}; update.stage = next;`, or `Object.assign(update, { stage })`.
      for (const reference of variable?.references ?? []) {
        const parent = reference.identifier.parent;
        if (
          parent.type === "MemberExpression" &&
          parent.object === reference.identifier &&
          parent.parent.type === "AssignmentExpression" &&
          parent.parent.left === parent
        ) {
          const name = memberName(parent, context);
          if (name) add(name, at, "writes", named);
        }
        if (isObjectAssign(parent) && parent.arguments[0] === reference.identifier)
          for (const source of parent.arguments.slice(1)) collect(source, { ...deeper, via: named });
      }
    }

    const sendOf = (machine) => `${machine.export}.send(ctx, id, event)`;
    const what = (machine, key) =>
      key === machine.field
        ? `the ${machine.id} machine's state`
        : key === machine.rev
          ? `the ${machine.id} machine's rev`
          : key === "status" || key === "timer"
            ? `the ${machine.id} machine's ${key}`
            : `part of the ${machine.id} machine's state`;
    const ownedText = (list) => [...new Set(list.flatMap((machine) => machine.owned))].join(", ");
    const whose = (list) =>
      list.length === 1
        ? `the ${list[0].id} machine's`
        : `the ${list.map((machine) => machine.id).join(" and ")} machines'`;
    const modules = (list) => [...new Set(list.map((machine) => machine.module))].join(", ");

    return {
      CallExpression(call) {
        const method = writeMethod(call);
        if (!method) return;
        const args = call.arguments;
        if (args.some((arg) => arg.type === "SpreadElement")) return;
        // insert(table, value), patch/replace(table, id, value), or the
        // older patch/replace(id, value).
        const named = method === "insert" || args.length >= 3;
        const value = method === "insert" ? args[1] : named ? args[2] : args[1];
        const tableArg = named ? args[0] : null;
        const tables = tableArg
          ? (staticString(tableArg, context) !== null ? [staticString(tableArg, context)] : literalsAt(types, tableArg))
          : tablesOfId(types, args[0]);

        if (tables) {
          const owners = tables.flatMap((table) => byTable.get(table) ?? []);
          if (!owners.length) return;
          const table = owners[0].table;
          const onTable = owners.filter((machine) => machine.table === table);
          if (method === "insert" || method === "replace") {
            context.report({
              node: call,
              messageId: method,
              data: {
                table,
                whose: whose(onTable),
                owned: ownedText(onTable),
                create: onTable.map((machine) => `\`${machine.export}.create(ctx, fields)\``).join(" or "),
                send: sendOf(onTable[0]),
                module: modules(onTable),
              },
            });
            return;
          }
          if (!value) return;
          for (const { key, node, verb, via } of keysIn(value, new Set(owners.flatMap((machine) => machine.owned)))) {
            const machine = owners.find((item) => item.owned.includes(key));
            context.report({
              node,
              messageId: "patch",
              data: {
                verb,
                via,
                key,
                what: what(machine, key),
                table: machine.table,
                send: sendOf(machine),
                module: machine.module,
              },
            });
          }
          return;
        }

        // The table isn't known (an ID with no type information, or a
        // table name in a variable): any machine's fields count.
        if (!value) return;
        for (const { key, node, verb, via } of keysIn(value, new Set(machines.flatMap((machine) => machine.owned)))) {
          const owners = machines
            .filter((machine) => machine.owned.includes(key))
            .map((machine) => `${what(machine, key)} on ${machine.table} (${machine.module})`);
          context.report({
            node,
            messageId: "unknownTable",
            data: {
              method,
              verb,
              via,
              key,
              owners: owners.join(", or "),
              named: method === "insert" ? 'ctx.db.insert("<table>", value)' : `ctx.db.${method}("<table>", id, value)`,
            },
          });
        }
      },
    };
  },
};
