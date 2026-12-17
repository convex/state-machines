// The layout must not get more tangled. For every machine in the three examples (and fixtures/, real
// apps' machines that showed a layout bug), both ways round, the
// counts in layout.baseline.json are the most it may have of what makes a drawing confusing: arrows
// crossing, arrows behind boxes, arrows on one line, and doors with another arrow under them (see
// measure.ts). Fewer is fine: rewrite the file with `UPDATE_LAYOUT_BASELINE=1 npm test`.
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import business from "../data/business.manifests.json";
import coordination from "../data/coordination.manifests.json";
import letsBuildIt from "../data/lets-build-it.manifests.json";
import blog from "./fixtures/blog.manifests.json";
import { layout, placeDoors } from "./layout";
import { measure, type Score } from "./measure";
import type { Manifest } from "./types";

const FILE = new URL("./layout.baseline.json", import.meta.url);
const GUARDED = ["crossings", "throughBoxes", "overlaps", "doorHits"] as const;
const examples = { business, coordination, "lets-build-it": letsBuildIt, blog } as unknown as Record<string, Manifest[]>;
const machines = Object.entries(examples).flatMap(([example, list]) => list.map((m) => ({ key: `${example}/${m.name}`, m })));
const baseline: Record<string, Record<string, Score>> = JSON.parse(readFileSync(FILE, "utf8"));

describe("layout", () => {
  const now: Record<string, Record<string, Score>> = {};
  for (const { key, m } of machines)
    for (const dir of ["horizontal", "vertical"] as const)
      test(`${key} ${dir} is no more tangled than it was`, () => {
        const { width, height, ...score } = measure(m, dir);
        (now[key] ??= {})[dir] = score;
        if (process.env.UPDATE_LAYOUT_BASELINE) return;
        const was = baseline[key]?.[dir];
        expect(was, `no baseline for ${key} ${dir}: run UPDATE_LAYOUT_BASELINE=1 npm test`).toBeDefined();
        for (const name of GUARDED) expect(score[name], `${name} (${width}x${height})`).toBeLessThanOrEqual(was[name]);
      });

  test("failed renewals and receipt reviews stay off the normal path without losing any arrows", () => {
    const subscription = examples.business.find((m) => m.name === "subscription")!;
    const payment = examples.business.find((m) => m.name === "payment")!;
    const camelCase = { ...subscription, transitions: subscription.transitions.map((t) => t.event === "PAYMENT_FAILED" ? { ...t, event: "paymentFailed" } : t) };
    for (const m of [subscription, camelCase, payment]) {
      const lay = layout(m);
      expect(lay.spine).toEqual(m === payment ? ["awaiting", "authorised", "capturing", "captured"] : ["trialing", "active", "paused"]);
      for (const t of m.transitions) expect(lay.byId[`${t.from}>${t.to ?? t.from}`].events).toContain(t.event);
    }
    const path = ["trialing", "active", "past_due", "charging"];
    expect(layout(subscription, {}, path).spine).toEqual(path);
  });

  test("a polling timer can finish normally on its last branch even when the next state allows a recheck", () => {
    const source = examples.business.find((m) => m.name === "payment")!;
    const m: Manifest = {
      ...source,
      states: ["polling", "ready_for_review", "done"].map((kind) => ({ kind, final: kind === "done", data: [], timers: kind === "polling" ? [{ event: "POLL", at: "nextAt" }] : [] })),
      transitions: [
        { from: "start", event: "BEGIN", to: "polling" },
        { from: "polling", event: "POLL", to: null, order: { index: 1, of: 2 }, guards: ["pending"] },
        { from: "polling", event: "POLL", to: "ready_for_review", order: { index: 2, of: 2 } },
        { from: "ready_for_review", event: "RECHECK", to: "polling" },
        { from: "ready_for_review", event: "FINISH", to: "done" },
      ].map((t) => ({ guards: [], sends: [], creates: [], ...t })),
    };
    expect(layout(m).spine).toEqual(["polling", "ready_for_review", "done"]);
  });

  test("the vertical payment diagram fits a capture failure with its input and lock icons", () => {
    const m = examples.business.find((item) => item.name === "payment")!;
    const lay = layout(m, { capture_review: { w: 208, h: 38 } }, undefined, "vertical");
    const edge = lay.byId["capture_review>voided"];
    const w = 36 + 116 + 16 + 17; // base, label at 1.25 scale, input, lock
    const at = placeDoors(lay, "capture_review", [{ key: "failure", edge, w }]).failure;
    expect(at.x - w / 2).toBeGreaterThan(lay.boxes.capture_review.x + lay.boxes.capture_review.w);
    expect(at.x + w / 2).toBeLessThan(lay.boxes.voided.x);
  });

  test("the happy path is a straight line, both ways round", () => {
    for (const { m } of machines)
      for (const dir of ["horizontal", "vertical"] as const) {
        const lay = layout(m, {}, undefined, dir);
        for (const edge of lay.edges.filter((item) => item.spine && item.from !== "start")) {
          const across = dir === "horizontal" ? edge.poly.map((p) => p.y) : edge.poly.map((p) => p.x);
          expect(Math.max(...across) - Math.min(...across), `${m.name} ${edge.id}`).toBeLessThan(0.5);
        }
      }
  });

  // The blog's Failed is a hub whose arrows out go round the far side, and Mark sent once went with them:
  // round the whole drawing to Sent, right beside it.
  test("a state's arrow to its neighbour in the same column is one short straight line", () => {
    for (const { m } of machines)
      for (const dir of ["horizontal", "vertical"] as const) {
        const lay = layout(m, {}, undefined, dir);
        for (const edge of lay.edges) {
          const [a, b] = [lay.boxes[edge.from], lay.boxes[edge.to]];
          if (!a || !b || edge.stay || a.col !== b.col || Math.abs(a.lane - b.lane) !== 1) continue;
          expect(edge.how, `${m.name} ${dir} ${edge.id}`).toBe("straight");
          expect(edge.poly.length, `${m.name} ${dir} ${edge.id}`).toBe(2);
        }
      }
  });

  // A picked state opens wide in place: only its box grows, not every box on the happy path beside it.
  test("a box that grows alone leaves the others in its column or lane their own width", () => {
    const m = (blog as unknown as Manifest[]).find((item) => item.name === "postEmail")!;
    for (const dir of ["horizontal", "vertical"] as const) {
      const plain = layout(m, {}, undefined, dir);
      const lay = layout(m, { contentSet: { w: 360, h: 200, alone: true } }, undefined, dir);
      expect(lay.boxes.contentSet.w, dir).toBe(360);
      for (const kind of lay.kinds.filter((kind) => kind !== "contentSet")) {
        expect(lay.boxes[kind].w, `${dir} ${kind}`).toBe(plain.boxes[kind].w);
        // Still centred where the others in its column or lane are.
        if (dir === "vertical" && lay.boxes[kind].lane === lay.boxes.contentSet.lane) expect(lay.boxes[kind].cx).toBeCloseTo(lay.boxes.contentSet.cx);
      }
    }
  });

  test.runIf(process.env.UPDATE_LAYOUT_BASELINE)("writes the baseline", () => {
    writeFileSync(FILE, `${JSON.stringify(now, null, 1)}\n`);
  });
});
