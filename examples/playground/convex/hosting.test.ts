import hosting from "@convex-dev/static-hosting/test";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";

test("Static Hosting serves the guide and playground on a direct visit", async () => {
  const t = convexTest(hosting.schema, hosting.modules);
  const html = "<title>Docs</title>";
  await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob([html], { type: "text/html" }));
    await ctx.db.insert("staticAssets", { path: "/index.html", storageId, contentType: "text/html", deploymentId: "docs" });
  });
  for (const route of ["/", "/guide/rules", "/playground", "/examples/order", "/patterns"]) {
    const res = await t.fetch(route);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(html);
  }
  expect((await t.fetch("/missing.js")).status).toBe(404);
});
