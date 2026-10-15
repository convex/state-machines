import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// What the machine library (convex/lib/machine.ts) keeps outside
// the app's tables. The machine's state isn't here: it's the union in
// the app's own rows, and nothing in this component reads it.
export default defineSchema({
  // Append-only, one row per committed step. Also the receipt log for
  // request IDs. Payloads are not stored unless the chart's `history.record`
  // picks fields, so a door code never lands here.
  history: defineTable({
    machine: v.string(), // the machine's id, e.g. "buildProject"
    subject: v.string(), // the app row's ID, opaque to the component
    rev: v.number(), // the field's rev after this step
    requestId: v.optional(v.string()),
    event: v.string(), // the event's type; a timer's is "$after"
    // Only what `history.record` chose to keep.
    payload: v.optional(v.record(v.string(), v.any())),
    // Hash of the whole event, to spot a request ID reused with another payload.
    payloadHash: v.string(),
    from: v.string(),
    to: v.string(),
    effects: v.array(v.string()), // named effects that ran, in order
    actor: v.optional(v.string()), // opaque app label, e.g. "kid", "timer"
    version: v.string(), // the machine version that took the step
  })
    .index("by_subject_rev", ["machine", "subject", "rev"])
    .index("by_subject_request", ["machine", "subject", "requestId"]),

  // One row per machine and version, so the diagram for any version in the
  // history can still be drawn after the code has moved on.
  manifests: defineTable({
    machine: v.string(),
    version: v.string(), // the definition's hash (`Machine.version`)
    manifest: v.any(), // the diagram data, read off the definition
  }).index("by_machine_and_version", ["machine", "version"]),
});
