import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { editRequestFor } from "./lib/letsBuildIt";
import type { MutationCtx } from "./machines";
import { project } from "./project";
import { version } from "./version";

// The v1 lab's starting point: Mia has 40 credits, "Space cat game" is built
// and has been edited once (versions 1 and 2, 14 credits spent), and "Maths
// quiz" hasn't been built yet. Every step goes through the machines, the
// pipeline's reports included, so the rows are what real use leaves.
// Internal, because the pipeline's reports are server events:
// `npx convex run seed:seed`.
export const seed = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (await ctx.db.query("accounts").first()) return { seeded: false };
    const accountId = await ctx.db.insert("accounts", { name: "Mia", credits: 40 });
    const start = { accountId, nextNumber: 1, state: { kind: "noApp" } } as const;
    await project.create(ctx, { ...start, name: "Maths quiz" });
    const cat = await project.create(ctx, { ...start, name: "Space cat game" });

    await project.send(ctx, cat, { type: "CREATE" }, { requestId: crypto.randomUUID() });
    await finishBuild(ctx, cat);
    await project.send(ctx, cat, { type: "EDIT", prompt: editRequestFor(2) }, { requestId: crypto.randomUUID() });
    await finishBuild(ctx, cat);
    return { seeded: true };
  },
});

// The pipeline's report for the version the project is building.
async function finishBuild(ctx: Parameters<typeof version.send>[0] & MutationCtx, projectId: Id<"projects">) {
  const { state, name } = (await ctx.db.get("projects", projectId))!;
  if (state.kind !== "building" && state.kind !== "editing") throw new Error(`${name} isn't building.`);
  await version.send(ctx, state.building, { type: "SUCCEEDED" });
}

// Removes everything, through the machines, so each row's pending timers are
// cancelled and its history goes too. Local use only.
export const reset = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const row of await ctx.db.query("versions").take(500)) await version.remove(ctx, row._id);
    for (const row of await ctx.db.query("projects").take(500)) await project.remove(ctx, row._id);
    for (const row of await ctx.db.query("accounts").take(500)) await ctx.db.delete("accounts", row._id);
    return null;
  },
});
