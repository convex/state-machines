import { memberName, unwrap } from "./utils.js";

// `sendServer` and `createServer` skip a machine's role checks, and are the
// only way to send its `server` events (a pipeline's report, a webhook's
// result). So they belong in internal code: inside an internalMutation's
// handler, which clients can't call. This catches the mistake of using them
// in a public mutation, or in a helper either could call. It isn't security:
// that's what internal functions are. A helper that's only called from
// internal code says so with a disable and its reason.

const SERVER_METHODS = new Set(["sendServer", "createServer"]);

const calleeName = (call) => {
  const callee = unwrap(call.callee);
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" ? callee.property.name : null;
};

export default {
  meta: {
    type: "problem",
    docs: { description: "A machine's sendServer and createServer only inside an internalMutation." },
    schema: [],
    messages: {
      outside:
        "`{{method}}` skips the machine's role checks and sends its server events, so it belongs inside an internalMutation's handler, which clients can't call. A public mutation uses `{{instead}}`, which checks the caller's role first.",
    },
  },

  create(context) {
    return {
      CallExpression(call) {
        const callee = unwrap(call.callee);
        if (callee.type !== "MemberExpression" || !SERVER_METHODS.has(memberName(callee, context))) return;
        for (let node = call.parent; node; node = node.parent)
          if (node.type === "CallExpression" && /^internalMutation/.test(calleeName(node) ?? "")) return;
        const method = memberName(callee, context);
        context.report({ node: call, messageId: "outside", data: { method, instead: method === "sendServer" ? "send" : "create" } });
      },
    };
  },
};
