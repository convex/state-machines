import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { internalMutation, mutation } from "./functions";
import { accountOf, project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Let's Build It's functions. Who's asking is the identity's account: the
// project machine's `owner` role checks it against the project's before any
// guard runs, and `inspect` answers only a caller with a role. Other reads
// are the app's to authorise, so each query here checks ownership itself.

// A project is born by its CREATE event, in the caller's own account.
export const createProject = mutation({
  args: { name: v.string() },
  returns: project.results.create,
  handler: async (ctx, { name }) => {
    const account = await accountOf(ctx);
    if (!account) throw new ConvexError({ code: "NOT_SIGNED_IN", message: "Sign in to make a project." });
    return await project.create(ctx, { accountId: account._id, name, nextNumber: 1 }, { type: "CREATE" });
  },
});

// Every event the kid can send to a project: the owner role's events that a
// project takes (not CREATE, which only makes one).
export const send = mutation({
  args: { projectId: v.id("projects"), event: project.events.owner },
  returns: project.results.send,
  handler: async (ctx, { projectId, event }) => await project.send(ctx, projectId, event),
});

// The generation pipeline reporting on one version's build, from its action.
// Its events are server events, so this is internal: its ctx carries the
// brand they need. Each report carries the pipeline's own ID: a retried call
// (the action timed out, but the mutation had committed) is dropped here,
// before the machine sees it twice. Only a report the version took is kept,
// so a refused one runs again if the pipeline retries it.
export const report = internalMutation({
  args: { versionId: v.id("versions"), event: version.events.server, reportId: v.string() },
  returns: v.union(version.results.send, v.object({ status: v.literal("duplicate") })),
  handler: async (ctx, { versionId, event, reportId }) => {
    const seen = await ctx.db
      .query("reports")
      .withIndex("by_version", (q) => q.eq("versionId", versionId).eq("reportId", reportId))
      .unique();
    if (seen) return { status: "duplicate" as const };
    const result = await version.send(ctx, versionId, event);
    if (result.status === "done") await ctx.db.insert("reports", { versionId, reportId });
    return result;
  },
});

// What the kid can do next, and why not, or null if it isn't their project.
// Reactive: it re-runs when the project, the account's credits or the
// versions its guards read change.
export const nextSteps = query({
  args: { projectId: v.id("projects") },
  returns: project.results.inspect,
  handler: async (ctx, { projectId }) => await project.inspect(ctx, projectId),
});

// Topping up is an ordinary app write, not a step in any machine: a payment
// provider's webhook would call it.
export const addCredits = internalMutation({
  args: { accountId: v.id("accounts"), credits: v.number() },
  returns: v.null(),
  handler: async (ctx, { accountId, credits }) => {
    const account = await ctx.db.get("accounts", accountId);
    if (!account) throw new ConvexError({ code: "NOT_FOUND", message: "No such account." });
    // Infinity passes `> 0`, and a finite top-up can still overflow the balance: no build could spend either down.
    const balance = account.credits + credits;
    if (!(credits > 0 && Number.isFinite(credits) && Number.isFinite(balance)))
      throw new ConvexError({ code: "INVALID_CREDITS", message: "Add a finite number of credits above 0, that keeps the balance finite." });
    await ctx.db.patch("accounts", accountId, { credits: balance });
    return null;
  },
});

// The project, if the caller owns it.
async function owned(ctx: QueryCtx, projectId: Id<"projects">) {
  const row = await ctx.db.get("projects", projectId);
  return row && row.accountId === (await accountOf(ctx))?._id ? row : null;
}

// One project with its account and versions, newest version first.
export const get = query({
  args: { projectId: v.id("projects") },
  returns: v.union(v.null(), v.object({ project: schema.doc("projects"), account: v.union(schema.doc("accounts"), v.null()), versions: v.array(schema.doc("versions")) })),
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

// The project's history, newest first: what happened and who did it, not
// the library's rows.
const fact = v.object({
  kind: v.union(v.literal("step"), v.literal("refused"), v.literal("ignored"), v.literal("purged")),
  event: v.string(),
  from: v.string(),
  to: v.string(),
  by: v.string(),
  at: v.number(),
});
export const history = query({
  args: { projectId: v.id("projects"), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(fact),
  handler: async (ctx, { projectId, paginationOpts }) => {
    if (!(await owned(ctx, projectId))) return { page: [], isDone: true, continueCursor: "" };
    const result = await ctx.db
      .query("machineHistory")
      .withIndex("by_subject", (q) => q.eq("machine", project.name).eq("subject", projectId))
      .order("desc")
      .paginate(paginationOpts);
    return { ...result, page: result.page.map(({ kind, event, from, to, by, _creationTime }) => ({ kind, event, from, to, by, at: _creationTime })) };
  },
});
