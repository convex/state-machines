import { v } from "convex/values";
import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { paginator } from "convex-helpers/server/pagination";
import { internal } from "./_generated/api";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import schema from "./schema";

// The component stores generic data only: history rows and manifests, keyed
// by a machine id and an opaque subject ID. It has no machine definitions and
// no app code, so it can't check a step. The library decides each step in the
// app's own mutation and calls `receipt` and `record` from inside it, so they
// commit or roll back with that mutation.

const historyDoc = schema.tables.history.validator.extend({
  _id: v.id("history"),
  _creationTime: v.number(),
});

async function rowAt(
  ctx: QueryCtx,
  machine: string,
  subject: string,
  rev: number,
) {
  return await ctx.db
    .query("history")
    .withIndex("by_subject_rev", (q) =>
      q.eq("machine", machine).eq("subject", subject).eq("rev", rev),
    )
    .unique();
}
async function manifestRow(ctx: QueryCtx, machine: string, version: string) {
  return await ctx.db
    .query("manifests")
    .withIndex("by_machine_and_version", (q) =>
      q.eq("machine", machine).eq("version", version),
    )
    .unique();
}

// Key-order-insensitive JSON, so the same manifest with its properties in
// another order doesn't count as a change.
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// ---------------------------------------------------------------- Queries

// What the step a request ID was first used for did, so a retry can return
// it instead of running again.
export const receipt = query({
  args: { machine: v.string(), subject: v.string(), requestId: v.string() },
  returns: v.union(
    v.object({
      payloadHash: v.string(),
      rev: v.number(),
      from: v.string(),
      to: v.string(),
    }),
    v.null(),
  ),
  handler: async (ctx, { machine, subject, requestId }) => {
    const row = await ctx.db
      .query("history")
      .withIndex("by_subject_request", (q) =>
        q
          .eq("machine", machine)
          .eq("subject", subject)
          .eq("requestId", requestId),
      )
      .unique();
    return (
      row && {
        payloadHash: row.payloadHash,
        rev: row.rev,
        from: row.from,
        to: row.to,
      }
    );
  },
});

export const history = query({
  args: {
    machine: v.string(),
    subject: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(historyDoc),
  handler: async (ctx, { machine, subject, paginationOpts }) =>
    // Built-in .paginate() is app-only (PaginationUnsupportedInComponents), so
    // components page with convex-helpers' paginator over the same index.
    await paginator(ctx.db, schema)
      .query("history")
      .withIndex("by_subject_rev", (q) =>
        q.eq("machine", machine).eq("subject", subject),
      )
      .order("desc")
      .paginate(paginationOpts),
});

export const manifest = query({
  args: { machine: v.string(), version: v.string() },
  returns: v.union(
    v.object({ version: v.string(), manifest: v.any() }),
    v.null(),
  ),
  handler: async (ctx, { machine, version }) => {
    const row = await manifestRow(ctx, machine, version);
    return row && { version: row.version, manifest: row.manifest };
  },
});

const VERSIONS_LIMIT = 100;

// Newest first. A version is stored when the first subject on it starts.
export const versions = query({
  args: { machine: v.string() },
  returns: v.array(v.object({ version: v.string(), storedAt: v.number() })),
  handler: async (ctx, { machine }) =>
    (
      await ctx.db
        .query("manifests")
        .withIndex("by_machine_and_version", (q) => q.eq("machine", machine))
        .take(VERSIONS_LIMIT)
    )
      .map((row) => ({ version: row.version, storedAt: row._creationTime }))
      .sort((a, b) => b.storedAt - a.storedAt),
});

// -------------------------------------------------------------- Mutations

// One committed step's row. With `keep`, the row `keep` revs back goes, and
// its receipt with it, so a subject never has more than `keep` rows.
export const record = mutation({
  args: {
    ...schema.tables.history.validator.fields,
    keep: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { keep, ...row }) => {
    await ctx.db.insert("history", row);
    if (keep !== undefined && row.rev - keep > 0) {
      const old = await rowAt(ctx, row.machine, row.subject, row.rev - keep);
      if (old) await ctx.db.delete("history", old._id);
    }
    return null;
  },
});

// Idempotent, so the library can call it each time a subject starts. The
// version is a hash of the definition, so a stored manifest never needs to
// change; a different one under the same version replaces it.
export const registerManifest = mutation({
  args: { machine: v.string(), version: v.string(), manifest: v.any() },
  returns: v.object({ created: v.boolean() }),
  handler: async (ctx, args) => {
    const existing = await manifestRow(ctx, args.machine, args.version);
    if (!existing) {
      await ctx.db.insert("manifests", args);
      return { created: true };
    }
    // Reads only, when nothing changed: every start reads this row, and a
    // write would make concurrent starts conflict.
    if (stableStringify(existing.manifest) !== stableStringify(args.manifest))
      await ctx.db.patch("manifests", existing._id, {
        manifest: args.manifest,
      });
    return { created: false };
  },
});

const REMOVE_INLINE = 100;
const REMOVE_BATCH = 500;

async function deleteHistory(
  ctx: MutationCtx,
  machine: string,
  subject: string,
  limit: number,
) {
  const rows = await ctx.db
    .query("history")
    .withIndex("by_subject_rev", (q) =>
      q.eq("machine", machine).eq("subject", subject),
    )
    .take(limit + 1);
  for (const row of rows.slice(0, limit))
    await ctx.db.delete("history", row._id);
  return { removed: Math.min(rows.length, limit), more: rows.length > limit };
}

// Removes a subject's history: up to REMOVE_INLINE rows now, and the rest in
// scheduled batches (`more`), so no one transaction deletes too much. The
// app removes its own row; manifests are per machine, so they stay.
export const removeSubject = mutation({
  args: { machine: v.string(), subject: v.string() },
  returns: v.object({ removed: v.number(), more: v.boolean() }),
  handler: async (ctx, { machine, subject }) => {
    const result = await deleteHistory(ctx, machine, subject, REMOVE_INLINE);
    if (result.more)
      await ctx.scheduler.runAfter(0, internal.lib.removeHistoryBatch, {
        machine,
        subject,
      });
    return result;
  },
});

export const removeHistoryBatch = internalMutation({
  args: { machine: v.string(), subject: v.string() },
  returns: v.null(),
  handler: async (ctx, { machine, subject }) => {
    if ((await deleteHistory(ctx, machine, subject, REMOVE_BATCH)).more)
      await ctx.scheduler.runAfter(0, internal.lib.removeHistoryBatch, {
        machine,
        subject,
      });
    return null;
  },
});
