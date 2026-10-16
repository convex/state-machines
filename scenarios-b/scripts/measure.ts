// Recount the pinned v5 sources and the working tree with v5's file sets and
// line filter. KYC's shared states.ts belongs to the history variant once;
// parallel.ts is the incremental alternative. Also normalize with the same
// TypeScript printer on both sides to expose formatting effects.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
// The v5 tree at task start. Pin it so the comparison survives this port's
// eventual commit; this tree was verified identical to HEAD's scenarios-b.
const baseline = "5bba9a04aa52ac1ae22e08bf2d044b93a44b31d9";
const scenario = (name: string, folder: string, files: string[], endpoints = true) => ({
  name, files: files.map((file) => `scenarios-b/convex/${folder}/${file}.ts`),
  endpoints: endpoints ? [`scenarios-b/convex/${folder}/functions.ts`] : [],
});
const scenarios = [
  scenario("6. Booking", "booking", ["states", "booking"]),
  scenario("7. Lobby", "lobby", ["states", "match", "player"]),
  scenario("8. Publishing", "publishing", ["states", "post", "revision"]),
  scenario("9. KYC history", "kyc", ["states", "kyc"]),
  scenario("9. KYC second machine", "kyc", ["parallel"], false),
  scenario("10. Dispatch", "dispatch", ["states", "delivery"]),
];
const codeLines = (source: string) => source.split("\n").filter((line) => line.trim() && !/^(\/\/|\/\*|\*|\*\/)/.test(line.trim())).length;
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const normalized = (source: string) => printer.printFile(ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
const source = (file: string, version: "v5" | "v6") => version === "v5"
  ? execFileSync("git", ["show", `${baseline}:${file}`], { cwd: root, encoding: "utf8" })
  : readFileSync(new URL(file, root), "utf8");
const count = (files: string[], version: "v5" | "v6", normalize = false) => files.reduce((sum, file) => {
  const text = source(file, version);
  return sum + codeLines(normalize ? normalized(text) : text);
}, 0);
const totals = { m5: 0, m6: 0, e5: 0, e6: 0, normalized5: 0, normalized6: 0 };
for (const item of scenarios) {
  const row = {
    m5: count(item.files, "v5"), m6: count(item.files, "v6"),
    e5: count(item.endpoints, "v5"), e6: count(item.endpoints, "v6"),
    normalized5: count([...item.files, ...item.endpoints], "v5", true),
    normalized6: count([...item.files, ...item.endpoints], "v6", true),
  };
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += row[key];
  console.log(`${item.name}: ${JSON.stringify(row)}`);
}
console.log(`Total: ${JSON.stringify(totals)}`);

// Count the same outside-machine fragments on both sides, not whole files
// a second time: the second inquiry lookup/index and addDriver's offer loop.
// Both keep provider receipts. v6 uses created IDs again, and moves the
// optional expected-state checks to the application boundary.
for (const version of ["v5", "v6"] as const) {
  const functions = source("scenarios-b/convex/kyc/functions.ts", version).split("\n");
  const index = functions.findIndex((line) => line.includes('.withIndex("by_resumed_inquiry"'));
  const schema = source("scenarios-b/convex/schema.ts", version).split("\n");
  const historyLookup = codeLines(functions.slice(index - 2, index + 2).join("\n"))
    + schema.filter((line) => line.includes('.index("by_resumed_inquiry"')).length;
  const receipts = functions.filter((line) => line.includes('ctx.db.query("identityEvents")') || line.includes('ctx.db.insert("identityEvents"')).length
    + schema.filter((line) => line.includes("identityEvents: defineTable")).length;
  const dispatch = source("scenarios-b/convex/dispatch/functions.ts", version).split("\n")
    .filter((line) => line.includes("for (const item of await waiting(")).length;
  const childLookup = (folder: string, index: string) => {
    const lines = source(`scenarios-b/convex/${folder}/functions.ts`, version).split("\n");
    const found = lines.findIndex((line) => line.includes(`.withIndex("${index}"`));
    return found < 0 ? 0 : codeLines(lines.slice(found - 1, found + 2).join("\n"));
  };
  const staleCheck = (folder: string) => source(`scenarios-b/convex/${folder}/functions.ts`, version).split("\n")
    .filter((line) => line.includes("if (expectedState && compareValues(")).length;
  const booking = staleCheck("booking");
  const dispatchStale = staleCheck("dispatch");
  const lobby = childLookup("lobby", "by_match");
  const publishing = childLookup("publishing", "by_post");
  console.log(`${version} outside workaround lines: ${JSON.stringify({ booking, lobby, publishing, kyc: historyLookup + receipts, dispatch: dispatch + dispatchStale, total: booking + lobby + publishing + historyLookup + receipts + dispatch + dispatchStale })}`);
  console.log(`${version} outside workaround count: ${JSON.stringify({ booking: Number(booking > 0), lobby: Number(lobby > 0), publishing: Number(publishing > 0), kyc: 2, dispatch: 1 + Number(dispatchStale > 0), total: 3 + Number(lobby > 0) + Number(publishing > 0) + Number(booking > 0) + Number(dispatchStale > 0) })}`);
}

for (const version of ["v5", "v6"] as const) {
  const shared = Object.fromEntries(["schema", "machines", "functions"].map((name) => [name, count([`scenarios-b/convex/${name}.ts`], version)]));
  console.log(`${version} shared code lines: ${JSON.stringify(shared)}`);
}

// Only dedicated label lines count here. An inline state's label disappears
// without removing that line, so counting every label property would inflate
// the explanation of the raw LOC reduction.
for (const version of ["v5", "v6"] as const) {
  let labels = 0;
  for (const item of scenarios) for (const file of item.files) {
    let block = false;
    for (const line of source(file, version).split("\n")) {
      if (block) {
        labels++;
        if (line.trim() === "},") block = false;
      } else if (line.trimStart().startsWith("labels:")) {
        labels++;
        block = !line.trimEnd().endsWith("},");
      } else if (line.trimStart().startsWith("label:")) labels++;
    }
  }
  console.log(`${version} dedicated presentation lines: ${labels}`);
}
