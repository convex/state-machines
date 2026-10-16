import rule from "./server-sends-in-internal.js";
import { syntaxTester } from "./testing.js";

// sendServer and createServer skip the role checks and send server events, so
// they go in an internalMutation's handler.

syntaxTester.run("server-sends-in-internal", rule, {
  valid: [
    `export const report = internalMutation({
      args: { versionId: v.id("versions"), event: version.events.server },
      handler: async (ctx, { versionId, event }) => await version.sendServer(ctx, versionId, event),
    });`,
    // Nested in the handler, and the generic builder the fixtures use.
    `export const seed = internalMutation({ handler: async (ctx) => { for (const id of ids) await project.sendServer(ctx, id, { type: "BUILD" }); } });`,
    `export const fire = internalMutationGeneric({ handler: async (ctx) => await job.createServer(ctx, fields, event) });`,
    // The caller's own methods are fine anywhere.
    `export const send = mutation({ handler: async (ctx, { id, event }) => await project.send(ctx, id, event) });`,
  ],
  invalid: [
    // A public endpoint that takes the pipeline's report.
    {
      code: `export const report = mutation({ handler: async (ctx, { versionId }) => await version.sendServer(ctx, versionId, { type: "SUCCEEDED" }) });`,
      errors: [
        {
          message:
            "`sendServer` skips the machine's role checks and sends its server events, so it belongs inside an internalMutation's handler, which clients can't call. A public mutation uses `send`, which checks the caller's role first.",
        },
      ],
    },
    // A helper either kind of mutation could call.
    {
      code: `async function finishBuild(ctx, id) { await version.sendServer(ctx, id, { type: "SUCCEEDED" }); }`,
      errors: [{ messageId: "outside" }],
    },
    {
      code: `export const createProject = mutation({ handler: async (ctx, args) => await project.createServer(ctx, args, { type: "CREATE" }) });`,
      errors: [{ messageId: "outside", data: { method: "createServer", instead: "create" } }],
    },
  ],
});
