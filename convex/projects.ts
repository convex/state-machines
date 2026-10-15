import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { components } from "./_generated/api";
import { query } from "./_generated/server";
import { mutation } from "./functions";
import { project } from "./project";
import { version } from "./version";

// Let's Build It's functions. Like the v1 lab's endpoints these don't
// authenticate: a real app checks who's asking, and whether it's their
// project, before either machine is asked anything.

export const createProject = mutation({
  args: { accountId: v.id("accounts"), name: v.string() },
  handler: async (ctx, { accountId, name }) =>
    await project.create(ctx, { accountId, name, nextNumber: 1 }),
});

// Every event a person can send to a project, validated by the machine's own
// event union (BUILD_SUCCEEDED and BUILD_FAILED aren't in it: only a
// version's declared links can send those).
export const send = mutation({
  args: {
    projectId: v.id("projects"),
    event: project.eventValidator,
    requestId: v.optional(v.string()),
    expectedRev: v.optional(v.number()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, { projectId, event, actor, ...options }) =>
    await project.send(ctx, projectId, event, {
      ...options,
      actor: actor === undefined ? undefined : { id: actor },
    }),
});

// The generation pipeline reporting on one version's build. A build that
// ends tells its project in the same transaction.
export const report = mutation({
  args: { versionId: v.id("versions"), event: version.eventValidator },
  handler: async (ctx, { versionId, event }) =>
    await version.send(ctx, versionId, event, { actor: { id: "pipeline" } }),
});

// What can happen next, and why not. Reactive: it re-runs when the project,
// the account's credits or the versions its guards read change.
export const nextSteps = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => await project.inspect(ctx, projectId),
});

export const versionSteps = query({
  args: { versionId: v.id("versions") },
  handler: async (ctx, { versionId }) => await version.inspect(ctx, versionId),
});

// Topping up is an ordinary app write, not a step in any machine.
export const addCredits = mutation({
  args: { accountId: v.id("accounts"), credits: v.number() },
  handler: async (ctx, { accountId, credits }) => {
    const account = await ctx.db.get("accounts", accountId);
    if (!account) throw new ConvexError({ code: "NOT_FOUND", message: "No such account." });
    await ctx.db.patch("accounts", accountId, { credits: account.credits + credits });
  },
});

// One project with its account and versions, newest version first.
export const get = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => {
    const row = await ctx.db.get("projects", projectId);
    if (!row) return null;
    return {
      project: row,
      account: await ctx.db.get("accounts", row.accountId),
      versions: await ctx.db
        .query("versions")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .order("desc")
        .take(50),
    };
  },
});

// The project's steps, newest first, from the machineHistory component.
export const history = query({
  args: { projectId: v.id("projects"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { projectId, paginationOpts }) =>
    await ctx.runQuery(components.machineHistory.lib.history, {
      machine: project.id,
      subject: projectId,
      paginationOpts,
    }),
});
