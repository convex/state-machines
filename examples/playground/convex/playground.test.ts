import { advanceTime, register } from "@convex-dev/state-machines/test";
import { defineTestApp } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import * as demo from "./demo";
import * as machines from "./machines";
import * as playground from "./playground";
import schema from "./schema";
import * as seed from "./seed";
import * as viewer from "./viewer";

// Use just the modules shipped with the docs. The tea example also exports
// shop mutations that this app doesn't need.
const app = defineTestApp({ schema }).defineModules({ demo, machines, playground, seed, viewer });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test("the hosted controls and viewer share the shop, including timer delivery and the hourly reset", async () => {
  vi.useFakeTimers();
  vi.stubEnv("DEMO_RESET", "1");
  vi.stubEnv("MACHINES_VIEWER", "1");
  vi.stubEnv("MACHINES_VIEWER_SEND", "1");
  vi.stubEnv("MACHINES_VIEWER_MAX_ROWS", "200");
  const t = app.createTest();
  register(t);
  const countOrders = () => t.query(app.api.viewer.countRowsByState, { machine: "order" });
  expect(await t.mutation(app.api.playground.startAgain, {})).toMatchObject({ ok: true });
  await advanceTime(t, 0);
  const before = await countOrders();
  expect(before?.counts.waiting).toBe(2);
  const { orderId } = await t.mutation(app.api.playground.place, {});
  expect(orderId).toBeDefined();
  expect((await countOrders())?.counts.waiting).toBe(3);
  expect(await t.mutation(app.api.playground.skipWait, { orderId })).toMatchObject({ ok: true });
  await advanceTime(t, 1_000);
  expect((await countOrders())?.counts.refunded).toBe(3);
  await t.mutation(app.internal.demo.refresh, {});
  await advanceTime(t, 11_000);
  expect((await countOrders())?.counts).toEqual(before?.counts);
});
