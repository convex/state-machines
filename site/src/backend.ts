import { ConvexHttpClient } from "convex/browser";
import { ConvexReactClient } from "convex/react";

const url = import.meta.env.VITE_CONVEX_URL as string | undefined;
// The chapter's live example and the full playground share one connection.
export const playgroundClient = url ? new ConvexReactClient(url) : null;
// The playground's buttons call over plain HTTP: each call ends, answered or failed, rather than
// waiting in the socket's queue for a connection that may not come back.
export const playgroundHttp = url ? new ConvexHttpClient(url) : null;
