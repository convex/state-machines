// Optional slower audit: remove each expected-error directive in a temporary
// copy, require a compiler error from that copy, then remove it. The source
// probes stay intact even if a compiler invocation fails.
import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const root = new URL("../", import.meta.url);
const original = readFileSync(new URL("convex/scenarios.check.ts", root), "utf8");
const temporary = new URL("convex/probe.audit.ts", root);
const markers = [...original.matchAll(/^[ \t]*\/\/ @ts-expect-error[^\n]*/gm)];
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
try {
  for (const [index, marker] of markers.entries()) {
    writeFileSync(temporary, original.slice(0, marker.index) + marker[0].replace("@ts-expect-error", "directive removed") + original.slice(marker.index! + marker[0].length));
    const result = spawnSync(process.execPath, [tsc, "--noEmit", "-p", "convex"], { cwd: root, encoding: "utf8" });
    const errors = (result.stdout ?? "").split("\n").filter((line) => line.includes("probe.audit.ts(") && line.includes("error TS"));
    const expectedLine = original.slice(0, marker.index).split("\n").length + 1;
    const intended = errors.find((line) => line.includes(`probe.audit.ts(${expectedLine},`));
    if (result.status === 0 || !intended) throw new Error(`Probe ${index + 1} did not trigger its expected error: ${result.stderr ?? ""}`);
    console.log(`Probe ${index + 1}, line ${expectedLine}: ${intended.slice(intended.indexOf("error TS"))}`);
  }
  console.log(`All ${markers.length} expected-error probes independently triggered compiler errors.`);
} finally {
  unlinkSync(temporary);
}
