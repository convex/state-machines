// Measures this app against HEAD before the v7 port. Earlier figures come
// from the pinned v6 snapshot, without rerunning incompatible old libraries.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { format, version as prettierVersion } from "prettier";
import ts from "typescript";

const baseline = "092956914cf8fcc1f98461d4e0585e53f3253dc0";
const app = new URL("../", import.meta.url);
const scenarios = [
  {
    name: "Order",
    folder: "order",
    machines: ["states", "payment", "fulfillment"],
    endpoints: ["orders", "stock", "provider"],
    v2: [235, 106],
    workarounds: [3, 1, 1, 1, 1, 1],
  },
  {
    name: "Subscription",
    folder: "subscription",
    machines: ["states", "subscription"],
    endpoints: ["subscriptions", "provider"],
    v2: [236, 95],
    workarounds: [4, 1, 1, 1, 1, 1],
  },
  {
    name: "Approval",
    folder: "approval",
    machines: ["states", "review", "approval"],
    endpoints: ["approvals"],
    v2: [231, 70],
    workarounds: [2, 0, 0, 0, 0, 0],
  },
  { name: "Ticket", folder: "ticket", machines: ["states", "ticket"], endpoints: ["tickets"], v2: [198, 59], workarounds: [3, 1, 0, 0, 0, 0] },
  { name: "Jobs", folder: "job", machines: ["states", "job"], endpoints: ["jobs"], v2: [163, 73], workarounds: [4, 0, 0, 0, 0, 0] },
];

const source = (path: string, old: boolean) =>
  old ? execFileSync("git", ["show", `${baseline}:scenarios-a/${path}`], { cwd: app, encoding: "utf8" }) : readFileSync(new URL(path, app), "utf8");

// Comments become spaces, preserving newlines and code on a comment's line.
function withoutComments(code: string) {
  // Use parsed token boundaries. A bare scanner needs template rescanning;
  // otherwise a template's tail can make a later comment look like code.
  const file = ts.createSourceFile("measure.ts", code, ts.ScriptTarget.Latest, true);
  const ranges = new Map<number, number>();
  function visit(node: ts.Node) {
    for (const range of [...(ts.getLeadingCommentRanges(code, node.pos) ?? []), ...(ts.getTrailingCommentRanges(code, node.end) ?? [])])
      ranges.set(range.pos, range.end);
    for (const child of node.getChildren(file)) visit(child);
  }
  visit(file);
  for (const [start, end] of [...ranges].sort(([a], [b]) => b - a))
    code = code.slice(0, start) + code.slice(start, end).replace(/[^\n\r]/g, " ") + code.slice(end);
  return code;
}
const lines = (code: string) =>
  withoutComments(code)
    .split(/\r?\n/)
    .filter((line) => line.trim()).length;
async function count(paths: string[], old: boolean, normalized: boolean) {
  let total = 0;
  for (const path of paths) {
    const code = source(path, old);
    // Remove comments before formatting too, so comment wrapping and their
    // placement can't make the normalized comparison look smaller or larger.
    total += lines(normalized ? await format(withoutComments(code), { parser: "typescript", printWidth: 150 }) : code);
  }
  return total;
}

// Attribute only the provider inbox boundary, as in the v4 report.
function selectedLines(path: string, old: boolean, select: (node: ts.Node) => boolean) {
  const file = ts.createSourceFile(path, source(path, old), ts.ScriptTarget.Latest, true);
  let total = 0;
  function visit(node: ts.Node) {
    if (select(node)) total += lines(node.getText(file));
    else ts.forEachChild(node, visit);
  }
  visit(file);
  return total;
}
const boundary = (node: ts.Node) => ts.isConditionalExpression(node) && node.condition.getText().includes("firstDelivery(");
const workaroundLines = [
  [selectedLines("convex/order/orders.ts", true, boundary), selectedLines("convex/order/orders.ts", false, boundary)],
  [selectedLines("convex/subscription/subscriptions.ts", true, boundary), selectedLines("convex/subscription/subscriptions.ts", false, boundary)],
  [0, 0],
  [0, 0],
  [0, 0],
];
// The v6 snapshot preserves its measured v5 and earlier source counts.
const earlier = JSON.parse(source("docs/measurements.json", true)) as {
  baseline: string;
  v3Source: string;
  v4Source: string;
  v4Shared: { raw: number; normalized: number };
  v3Shared: { raw: number; normalized: number };
  rows: {
    scenario: string;
    v3: { machine: number; endpoints: number };
    v4: { machine: number; endpoints: number };
    v4Normalized: { machine: number; endpoints: number };
    v3Normalized: { machine: number; endpoints: number };
    raw: { machine: number; endpoints: number }[];
    normalized: { machine: number; endpoints: number }[];
  }[];
  shared: { raw: number; normalized: number }[];
};

const rows = [];
for (const [index, scenario] of scenarios.entries()) {
  const machinePaths = scenario.machines.map((name) => `convex/${scenario.folder}/${name}.ts`);
  const endpointPaths = scenario.endpoints.map((name) => `convex/${scenario.folder}/${name}.ts`);
  const counts = [];
  for (const normalized of [false, true]) {
    const versions = [];
    for (const old of [true, false])
      versions.push({
        machine: await count(machinePaths, old, normalized),
        endpoints: await count(endpointPaths, old, normalized),
      });
    counts.push(versions);
  }
  rows.push({
    scenario: scenario.name,
    v2: scenario.v2,
    v3: earlier.rows[index].v3,
    v4: earlier.rows[index].v4,
    v5: earlier.rows[index].raw[0],
    v5Normalized: earlier.rows[index].normalized[0],
    v4Normalized: earlier.rows[index].v4Normalized,
    v3Normalized: earlier.rows[index].v3Normalized,
    raw: counts[0],
    normalized: counts[1],
    workarounds: scenario.workarounds,
    workaroundLines: workaroundLines[index],
  });
}

// Keep this definition identical on both sides. No generated code, tests,
// probes, CLI/test setup, lint config, diagrams or measurement scripts.
const shared = ["convex/schema.ts", "convex/machines.ts", "convex/functions.ts", "convex/lib/auth.ts"];
const sharedCounts = [];
for (const old of [true, false])
  sharedCounts.push({
    raw: await count([...shared, "convex/lib/webhooks.ts"], old, false),
    normalized: await count([...shared, "convex/lib/webhooks.ts"], old, true),
  });
const result = {
  baseline,
  versions: ["v6", "v7"],
  v5Source: earlier.baseline,
  v5Shared: earlier.shared[0],
  v4Source: earlier.v4Source,
  v4Shared: earlier.v4Shared,
  v3Source: earlier.v3Source,
  v3Shared: earlier.v3Shared,
  prettier: prettierVersion,
  printWidth: 150,
  rows,
  shared: sharedCounts,
  boundaryWorkaround: {
    helper: [lines(source("convex/lib/webhooks.ts", true)), lines(source("convex/lib/webhooks.ts", false))],
    schemaDeclarations: [1, 1],
    endpointUses: [2, 2],
  },
};
const output = JSON.stringify(result, null, 2) + "\n";
const snapshot = new URL("docs/measurements.json", app);
if (process.argv.includes("--write")) {
  writeFileSync(snapshot, output);
  console.log("Wrote docs/measurements.json.");
} else if (process.argv.includes("--check")) {
  if (readFileSync(snapshot, "utf8") !== output) throw new Error("Measurements changed. Run npm run measure -- --write and update README.md.");
  console.log("docs/measurements.json matches the pinned v6 source and current v7 app.");
} else console.log(output);
