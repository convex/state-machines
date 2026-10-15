import type { Id } from "./_generated/dataModel";
import { components } from "./_generated/api";
import { mutation, type MutationCtx } from "./functions";
import { editRequestFor } from "./lib/letsBuildIt";
import { project } from "./project";
import { version } from "./version";

// The v1 lab's starting point: Mia has 40 credits, "Space cat game" is built
// and has been edited once (versions 1 and 2, 14 credits spent), and "Maths
// quiz" hasn't been built yet. Every step goes through the machines, the
// pipeline's reports included, so the rows are what real use leaves.
// `npx convex run seed:seed`.
export const seed = mutation({
  args: {},
  handler: async (ctx) => {
    if (await ctx.db.query("accounts").first()) return { seeded: false };
    const actor = { id: "seed" };
    const accountId = await ctx.db.insert("accounts", { name: "Mia", credits: 40 });
    await project.create(ctx, { accountId, name: "Maths quiz", nextNumber: 1 });
    const cat = await project.create(ctx, { accountId, name: "Space cat game", nextNumber: 1 });

    await project.send(ctx, cat, { type: "CREATE" }, { requestId: crypto.randomUUID(), actor });
    await finishBuild(ctx, cat);
    await project.send(ctx, cat, { type: "EDIT", prompt: editRequestFor(2) }, {
      requestId: crypto.randomUUID(),
      actor,
    });
    await finishBuild(ctx, cat);
    return { seeded: true };
  },
});

// The pipeline's report for the version the project is building.
async function finishBuild(ctx: MutationCtx, projectId: Id<"projects">) {
  const row = (await ctx.db.get("projects", projectId))!;
  if (row.stage.status !== "building" && row.stage.status !== "editing")
    throw new Error(`${row.name} isn't building.`);
  await version.send(ctx, row.stage.building, { type: "SUCCEEDED" }, { actor: { id: "pipeline" } });
}

// Removes everything: each project's history in the component, its versions'
// pending timers, then the rows. Local use only.
export const reset = mutation({
  args: {},
  handler: async (ctx) => {
    for (const row of await ctx.db.query("versions").take(500)) {
      if (row.build.status === "building" && row.build.timer.job) {
        const job = await ctx.db.system.get("_scheduled_functions", row.build.timer.job);
        if (job?.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
      await ctx.db.delete("versions", row._id);
    }
    for (const row of await ctx.db.query("projects").take(500)) {
      await ctx.runMutation(components.machineHistory.lib.removeSubject, {
        machine: project.id,
        subject: row._id,
      });
      await ctx.db.delete("projects", row._id);
    }
    for (const row of await ctx.db.query("accounts").take(500))
      await ctx.db.delete("accounts", row._id);
    return null;
  },
});
