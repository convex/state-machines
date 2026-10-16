import { internalMutation } from "./functions";
import { editRequestFor } from "./lib/letsBuildIt";
import { project } from "./project";
import { version } from "./version";

// The v1 lab's starting point: Mia has 40 credits, "Space cat game" is built
// and has been edited once (versions 1 and 2, 14 credits spent), and "Maths
// quiz" hasn't been built yet. Every step goes through the machines, the
// pipeline's reports included, so the rows are what real use leaves. It's
// internal code with no identity, so it sends with sendServer and
// createServer, which skip the owner check: `npx convex run seed:seed`.
export const seed = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (await ctx.db.query("accounts").first()) return { seeded: false };
    const accountId = await ctx.db.insert("accounts", { name: "Mia", credits: 40 });
    const start = { accountId, nextNumber: 1 };
    await project.createServer(ctx, { ...start, name: "Maths quiz" }, { type: "CREATE" });
    const cat = await project.createServer(ctx, { ...start, name: "Space cat game" }, { type: "CREATE" });
    if (cat.status !== "done") throw new Error("Couldn't create the cat game.");
    for (const event of [{ type: "BUILD" }, { type: "EDIT", prompt: editRequestFor(2) }] as const) {
      await project.sendServer(ctx, cat.id, event);
      const { state } = (await ctx.db.get("projects", cat.id))!;
      if (state.kind !== "building" && state.kind !== "editing") throw new Error(`The cat game is ${state.kind}, not building.`);
      // The pipeline's report for the version it's building.
      await version.sendServer(ctx, state.building, { type: "SUCCEEDED" });
    }
    return { seeded: true };
  },
});

// Removes every row, through the machines, so pending timers are cancelled.
// History stays, ending with each row's removal. Local use only.
export const reset = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const row of await ctx.db.query("versions").take(500)) await version.remove(ctx, row._id);
    for (const row of await ctx.db.query("projects").take(500)) await project.remove(ctx, row._id);
    for (const row of await ctx.db.query("accounts").take(500)) await ctx.db.delete("accounts", row._id);
    for (const row of await ctx.db.query("reports").take(500)) await ctx.db.delete("reports", row._id);
    return null;
  },
});
