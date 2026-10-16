import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { project } from "./project";
import { projectState } from "./states";
import { version } from "./version";

// Let's Build It's functions. Who's asking is the identity's subject, an
// account's ID: the project machine's `owner` role checks it against the
// project's account before any guard runs. That check is for events. Reads
// are the app's to authorise, so every query here checks ownership itself.

// A project is born by its CREATE event, after the owner check.
export const createProject = mutation({
  args: { accountId: v.id("accounts"), name: v.string() },
  handler: async (ctx, { accountId, name }) => await project.create(ctx, { accountId, name, nextNumber: 1 }, { type: "CREATE" }),
});

// Every event the kid can send to a project: the owner role's events that a
// project takes (not CREATE, which only makes one). `expectedState` is the
// state the page last showed.
export const send = mutation({
  args: { projectId: v.id("projects"), event: project.events.owner, expectedState: v.optional(projectState) },
  handler: async (ctx, { projectId, event, expectedState }) => await project.send(ctx, projectId, event, { expectedState }),
});

// The generation pipeline reporting on one version's build, from its action.
// Its events are server events, so this is internal: its ctx carries the
// brand they need. Each report carries the pipeline's own ID: a retried call
// (the action timed out, but the mutation had committed) is dropped here,
// before the machine sees it twice.
export const report = internalMutation({
  args: { versionId: v.id("versions"), event: version.events.server, reportId: v.string() },
  handler: async (ctx, { versionId, event, reportId }) => {
    if (await ctx.db.query("reports").withIndex("by_reportId", (q) => q.eq("reportId", reportId)).unique()) return { status: "duplicate" as const };
    await ctx.db.insert("reports", { reportId });
    return await version.send(ctx, versionId, event);
  },
});

// The project, if the caller owns it.
async function owned(ctx: QueryCtx, projectId: Id<"projects">) {
  const row = await ctx.db.get("projects", projectId);
  return row && (await ctx.auth.getUserIdentity())?.subject === row.accountId ? row : null;
}

// What the kid can do next, and why not. Reactive: it re-runs when the
// project, the account's credits or the versions its guards read change.
export const nextSteps = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => ((await owned(ctx, projectId)) ? await project.inspect(ctx, projectId) : null),
});

// A version's pending timer, and whether its delivery failed.
export const versionSteps = query({
  args: { versionId: v.id("versions") },
  handler: async (ctx, { versionId }) => {
    const row = await ctx.db.get("versions", versionId);
    return row && (await owned(ctx, row.projectId)) ? await version.inspect(ctx, versionId) : null;
  },
});

// Topping up is an ordinary app write, not a step in any machine: a payment
// provider's webhook would call it.
export const addCredits = internalMutation({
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
    const row = await owned(ctx, projectId);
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

// The project's steps, newest first, from the library's history table.
export const history = query({
  args: { projectId: v.id("projects"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { projectId, paginationOpts }) => {
    if (!(await owned(ctx, projectId))) return { page: [], isDone: true, continueCursor: "" };
    return await ctx.db
      .query("machineHistory")
      .withIndex("by_subject", (q) => q.eq("machine", project.name).eq("subject", projectId))
      .order("desc")
      .paginate(paginationOpts);
  },
});
