import type { TransitionRule } from "../../../convex/lib/machine";

// A local workaround, not part of the library: guarded alternatives for one
// event (`FAILED: oneOf({ guard: "retriesLeft", to: "retrying" }, { to: "failed" })`).
//
// The library runs a list of transitions in order at runtime, and its loose
// type allows one, but its compile-time check rejects every list, even one
// with a single item: "not assignable to type 'never'". `OnCheck` maps over
// `On[E]`, which isn't a bare type parameter, so the mapped type isn't
// homomorphic on the tuple. It maps `length` and the array's methods as if
// they were transitions, and `length: 2` meets a string reason, which
// collapses the whole intersection to never.
//
// This hands the check the union of the items instead of the tuple, so each
// alternative is still checked (a wrong effect is still an error, and effects
// still get their states narrowed), while the value stays the array the
// runtime expects. The library fix is one line: map over a type parameter,
// `type CheckList<..., L extends readonly unknown[]> = { [I in keyof L]: TransitionCheck<..., L[I], ...> }`.
export const oneOf = <const T extends readonly TransitionRule[]>(...alternatives: T) =>
  alternatives as unknown as T[number];
