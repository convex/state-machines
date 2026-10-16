// The Let's Build It example's numbers, shared by its two machines, the
// seed and the tests. The same as the v1 lab's (convex/lib/letsBuildIt.ts).

export const BUILD_COST = 9; // a new app, or a retry of one
export const EDIT_COST = 5;

// LBI's watchdog gives a build 30 minutes. This uses 20 seconds so you can
// watch one time out.
export const BUILD_TIMEOUT_MS = 20_000;

// The models a build tries, in order. TRY_FALLBACK moves to the next one.
// The one list: states.ts makes the validator from it, so the type follows.
export const MODELS = ["primary", "fallback", "last-resort"] as const;
export type Model = (typeof MODELS)[number];

// What the kid asks for in each edit, so the versions list reads like a real
// project. Version 2 is the first edit.
const EDIT_REQUESTS = [
  "Add lasers",
  "Make the cat purple",
  "Add a high score",
  "Add a boss level",
  "Make it faster",
  "Add sound effects",
];
export function editRequestFor(number: number) {
  return EDIT_REQUESTS[Math.max(0, number - 2) % EDIT_REQUESTS.length];
}
