import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Keyed by a machine's name and an opaque subject (the app row's ID).
export default defineSchema({
  // One row per step, in order (`seq` counts a subject's steps). Also the
  // receipts for request IDs. A payload is kept only if the machine picks
  // fields from it, so a door code never lands here.
  history: defineTable({
    machine: v.string(),
    subject: v.string(),
    seq: v.number(),
    event: v.string(),
    from: v.string(),
    to: v.string(),
    requestId: v.optional(v.string()),
    // A hash of the whole event, to spot a request ID reused for another one.
    payloadHash: v.optional(v.string()),
    payload: v.optional(v.record(v.string(), v.any())),
    // "timer", or the machine and row a link came from ("version:j97...").
    by: v.optional(v.string()),
    // A link this machine refused, and why. Nothing changed.
    refused: v.optional(v.string()),
  })
    .index("by_subject", ["machine", "subject", "seq"])
    .index("by_request", ["machine", "subject", "requestId"]),

  // A subject's pending timers: at most one per timer event. A timer with no
  // job gave up after its retries (stuck), and stays until the state is left.
  timers: defineTable({
    machine: v.string(),
    subject: v.string(),
    event: v.string(),
    dueAt: v.number(),
    // The app's scheduled function, so the app can cancel it.
    job: v.optional(v.string()),
    attempt: v.number(),
    error: v.optional(v.string()),
  }).index("by_subject", ["machine", "subject", "event"]),
});
