// Recount HEAD's v3 sources and the working tree with v3's file sets and
// line filter. KYC's shared states.ts belongs to the history variant once;
// parallel.ts is the incremental alternative. Also normalize with the same
// TypeScript printer on both sides to expose formatting effects.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const root = new URL("../../", import.meta.url);
// The v3 tree at task start. Pin it so the comparison survives this port's
// eventual commit; this tree was verified identical to HEAD's scenarios-b.
const baseline = "eb21b2059a7188e169649d53140c5ec72e6bb39b";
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
const source = (file: string, version: "v3" | "v4") => version === "v3"
  ? execFileSync("git", ["show", `${baseline}:${file}`], { cwd: root, encoding: "utf8" })
  : readFileSync(new URL(file, root), "utf8");
const count = (files: string[], version: "v3" | "v4", normalize = false) => files.reduce((sum, file) => {
  const text = source(file, version);
  return sum + codeLines(normalize ? normalized(text) : text);
}, 0);
const totals = { m3: 0, m4: 0, e3: 0, e4: 0, normalized3: 0, normalized4: 0 };
for (const item of scenarios) {
  const row = {
    m3: count(item.files, "v3"), m4: count(item.files, "v4"),
    e3: count(item.endpoints, "v3"), e4: count(item.endpoints, "v4"),
    normalized3: count([...item.files, ...item.endpoints], "v3", true),
    normalized4: count([...item.files, ...item.endpoints], "v4", true),
  };
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += row[key];
  console.log(`${item.name}: ${JSON.stringify(row)}`);
}
console.log(`Total: ${JSON.stringify(totals)}`);

// Count the same outside-machine fragments on both sides, not whole files
// a second time: the second inquiry lookup/index and addDriver's offer loop.
// v4 additionally keeps the provider's receipt in app data.
for (const version of ["v3", "v4"] as const) {
  const functions = source("scenarios-b/convex/kyc/functions.ts", version).split("\n");
  const index = functions.findIndex((line) => line.includes('.withIndex("by_resumed_inquiry"'));
  const schema = source("scenarios-b/convex/schema.ts", version).split("\n");
  const historyLookup = codeLines(functions.slice(index - 2, index + 2).join("\n"))
    + schema.filter((line) => line.includes('.index("by_resumed_inquiry"')).length;
  const receipts = functions.filter((line) => line.includes('ctx.db.query("identityEvents")') || line.includes('ctx.db.insert("identityEvents"')).length
    + schema.filter((line) => line.includes("identityEvents: defineTable")).length;
  const dispatch = source("scenarios-b/convex/dispatch/functions.ts", version).split("\n")
    .filter((line) => line.includes("for (const item of await waiting(")).length;
  console.log(`${version} outside workarounds: ${JSON.stringify({ kyc: historyLookup + receipts, dispatch, total: historyLookup + receipts + dispatch })}`);
}
