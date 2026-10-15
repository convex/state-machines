// Writes eslint-rules/ownership.json: the table, state field and rev of every
// machine, and the fields it owns, for the machines lint rules. It loads the
// machines themselves (their manifests, plus `rev`, which the manifest leaves
// out), so it can't drift from them, and `npm run lint` checks it's current.
//
//   npx tsx eslint-rules/ownership.ts           rewrite eslint-rules/ownership.json
//   npx tsx eslint-rules/ownership.ts --check   fail if it's out of date
//
// A machine module is any module under convex/ that calls defineMachine,
// except tests and the compile-time probe.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Manifest } from "../convex/lib/machine";

export type OwnedMachine = {
  id: string;
  /** Where it's defined, and the export to call `send` and `create` on. */
  module: string;
  export: string;
  table: string;
  /** The union field, or null when the row is the union. */
  field: string | null;
  rev: string | null;
  /** What app code may not write: the field and rev, or (row unions) the status, timer and states' data. */
  owned: string[];
};
export type Ownership = { generatedBy: string; machines: OwnedMachine[] };

const root = fileURLToPath(new URL("..", import.meta.url));
const outPath = join(root, "eslint-rules/ownership.json");

type MachineLike = { table: string; field?: string; rev?: string; manifest: Manifest; send: unknown };
const isMachine = (value: unknown): value is MachineLike =>
  typeof value === "object" &&
  value !== null &&
  "manifest" in value &&
  "table" in value &&
  typeof (value as { send?: unknown }).send === "function";

function machineModules(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.ts$/.test(file) && !/(^|\/)_generated\/|\.test\.ts$|\.check\.ts$/.test(file))
    .map((file) => join(dir, file))
    .filter((file) => /\bdefineMachine\s*\(/.test(readFileSync(file, "utf8")))
    .sort();
}

export async function loadOwnership(dir = join(root, "convex")): Promise<Ownership> {
  const machines: OwnedMachine[] = [];
  for (const file of machineModules(dir)) {
    const exports = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(exports)) {
      if (!isMachine(value)) continue;
      const { manifest } = value;
      const field = value.field ?? null;
      const rev = value.rev ?? null;
      const owned = field
        ? [field]
        : [
            "status",
            ...(manifest.states.some((state) => state.timed) ? ["timer"] : []),
            ...new Set(manifest.states.flatMap((state) => state.data)),
          ];
      machines.push({
        id: manifest.id,
        module: relative(root, file),
        export: name,
        table: value.table,
        field,
        rev,
        owned: rev ? [...owned, rev] : owned,
      });
    }
  }
  return { generatedBy: "npx tsx eslint-rules/ownership.ts", machines };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const json = `${JSON.stringify(await loadOwnership(), null, 2)}\n`;
  if (process.argv.includes("--check")) {
    if (readFileSync(outPath, "utf8") !== json) {
      console.error("eslint-rules/ownership.json is out of date. Run `npm run lint:ownership`.");
      process.exit(1);
    }
  } else {
    writeFileSync(outPath, json);
    console.log(`Wrote eslint-rules/ownership.json (${JSON.parse(json).machines.length} machines).`);
  }
}
