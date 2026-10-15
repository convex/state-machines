import type { TransitionRule } from "../../convex/lib/machine";

// Local workarounds for what the library's types or exports don't cover.
// Each is recorded as a finding in ../README.md, with the library change.

/**
 * A guarded choice: the first transition whose guards pass. The library runs
 * a list (`EVENT: [a, b]`), but its type check maps the list to `never`: it
 * maps over `On[E]`, an indexed access, and that mapped type isn't
 * homomorphic, so a tuple doesn't stay a tuple. Typed as a union of its
 * members instead, every check distributes over them, so each one is still
 * checked (and its effect and guards still narrowed) as if it stood alone.
 * The fix in the library: map through a helper whose parameter is the list,
 * `type ListCheck<L> = { [I in keyof L]: TransitionCheck<..., L[I], ...> }`.
 */
export function choice<const T extends readonly TransitionRule[]>(...transitions: T): T[number] {
  return transitions as unknown as T[number];
}
