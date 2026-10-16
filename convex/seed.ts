import { internalMutation } from "./functions";
import { project } from "./project";
import { version } from "./version";

// Mia, with 40 credits and two projects the server made for her: "Space cat
// game" and "Maths quiz", neither built yet. It's internal code with no
// identity, so it can't act as Mia: it creates the projects by the server's
// start event, IMPORT, and history says the server did. Building one is
// Mia's to do (the README shows how, with her identity).
//   npx convex run seed:seed
export const seed = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (await ctx.db.query("accounts").first()) return null;
    const accountId = await ctx.db.insert("accounts", { name: "Mia", credits: 40 });
    const projects: Record<string, string> = {};
    for (const name of ["Space cat game", "Maths quiz"]) {
      const result = await project.create(ctx, { accountId, name, nextNumber: 1 }, { type: "IMPORT" });
      if (result.status !== "done") throw new Error(`Couldn't import ${name}: ${result.reasons.join(" ")}`);
      projects[name] = result.id;
    }
    return { accountId, projects };
  },
});

// Removes every row, through the machines, so pending timers are cancelled.
// History stays, ending with each row's purge. Local use only.
export const reset = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const row of await ctx.db.query("versions").take(500)) await version.purge(ctx, row._id, { force: true });
    for (const row of await ctx.db.query("projects").take(500)) await project.purge(ctx, row._id, { force: true });
    for (const row of await ctx.db.query("accounts").take(500)) await ctx.db.delete("accounts", row._id);
    for (const row of await ctx.db.query("reports").take(500)) await ctx.db.delete("reports", row._id);
    return null;
  },
});
