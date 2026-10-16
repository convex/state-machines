import type { GenericSchema, SchemaDefinition } from "convex/server";
import type { GenericValidator } from "convex/values";

// The schema-level version of no-optional-on-machine-tables: it walks the
// validators Convex checks every row against, not the code that builds
// them, so a helper, a spread or an import can't hide a field from it. It
// runs with the tests rather than in the editor, and names a path, not a
// line. schema-check.test.ts runs it on the app's schema, and README.md
// compares the two.

type Loose = "optional" | "nullable";
type Finding = { path: string; message: string };
type Validator = GenericValidator & {
  fields?: Record<string, Validator>;
  members?: Validator[];
};
type AnySchema = SchemaDefinition<GenericSchema, boolean>;

const looseness = (validator: Validator): Loose | null =>
  validator.isOptional === "optional"
    ? "optional"
    : validator.kind === "union" && validator.members!.some((member) => member.kind === "null")
      ? "nullable"
      : null;

const isStateUnion = (validator: Validator) =>
  validator.kind === "union" &&
  validator.members!.length > 0 &&
  validator.members!.every((member) => member.kind === "object" && member.fields!.kind?.kind === "literal");

/** Optional or nullable fields that belong to no state, on every table that holds a state union. */
export function looseFields(schema: AnySchema): Finding[] {
  const found: Finding[] = [];

  // A field in every member of a union, optional in all of them.
  const everywhere = (union: Validator, name: string) => {
    const members = union.members!.map((member) => member.fields!);
    for (const field of Object.keys(members[0])) {
      if (field === "kind") continue;
      const same = members.map((fields) => fields[field]);
      if (!same.every((validator) => validator && looseness(validator))) continue;
      const how = same.every((validator) => looseness(validator) === "nullable") ? "nullable" : "optional";
      found.push({ path: `${name}.${field}`, message: `${field} is ${how} in every state of ${name}, so it isn't any state's data` });
    }
  };

  // Every optional or nullable field, and in plain objects, theirs.
  const walk = (fields: Record<string, Validator>, path: string, owner: string) => {
    for (const [name, validator] of Object.entries(fields)) {
      const how = looseness(validator);
      if (how) found.push({ path: `${path}.${name}`, message: `${path}.${name} is ${how}, on a table that holds ${owner}` });
      else if (validator.kind === "object") walk(validator.fields!, `${path}.${name}`, owner);
    }
  };

  for (const [table, definition] of Object.entries(schema.tables)) {
    const doc = definition.validator as Validator;
    if (doc.kind === "union") {
      if (isStateUnion(doc)) everywhere(doc, table);
      continue;
    }
    if (doc.kind !== "object") continue;
    const fields = doc.fields!;
    // A state union's field, with or without the optional that's refused below.
    const owners = new Map<string, string>();
    for (const [name, validator] of Object.entries(fields)) {
      const inner = validator.isOptional === "optional" ? { ...validator, isOptional: "required" } : validator;
      if (isStateUnion(inner as Validator)) owners.set(name, name === "state" || name.endsWith("State") ? "a machine's state" : "a state union");
    }
    if (!owners.size) continue;

    const owner = [...owners].map(([name, what]) => `${what} (${table}.${name})`).join(" and ");
    for (const [name, what] of owners) {
      if (looseness(fields[name]))
        found.push({ path: `${table}.${name}`, message: `${table}.${name} holds ${what}, so it must be required` });
      everywhere(fields[name], `${table}.${name}`);
    }
    walk(Object.fromEntries(Object.entries(fields).filter(([name]) => !owners.has(name))), table, owner);
  }
  return found;
}
