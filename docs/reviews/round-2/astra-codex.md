## 1. Verdict, in three sentences

Yes, v4 removes several concrete v3 failure modes, but the deletion fix still permits the original damage and creation introduces a new timer-corruption path. I would not use it in production yet. It is not as simple as it could be because lifecycle operations, privileged commands, and link behavior still have separate rules that callers must remember.

## 2. Round-1 issues not fixed, or fixed badly

### Deleting a building version still strands the project and loses its refund

**Location:** [machine.ts:788](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:788), [letsBuildIt.test.ts:611](/Users/m5-mike/dev/me/convex-native-v4/convex/letsBuildIt.test.ts:611).

`remove()` cancels timers and deletes the row without running authorization, business effects, or links. You have moved the dangerous operation behind a library method without fixing its business consequences.

I reproduced:

```text
Before: credits 31, project building, version building
After version.remove():
  credits 31
  project building, referencing the deleted version
  version missing
  timers empty
```

The existing test explicitly permits this. It checks deletion, cancellation, and history, but never checks the project or credits.

**Fix:** Remove unrestricted `remove()` from the normal machine API. Business deletion must be a declared transition. Put physical purging behind an internal maintenance operation with explicit eligibility checks; being terminal alone does not establish that other rows no longer reference it.

### Authorization covers commands, but the example still exposes private reads

**Location:** [projects.ts:64](/Users/m5-mike/dev/me/convex-native-v4/convex/projects.ts:64), [projects.ts:82](/Users/m5-mike/dev/me/convex-native-v4/convex/projects.ts:82), [machine.ts:734](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:734).

An unauthenticated caller with a project ID can retrieve its account, credit balance, versions, and requests through `get`. I reproduced that. `history` also has no ownership check; `inspect` hides unauthorized events but still returns state and timer information.

**Fix:** Add an ownership check to each public query, resolving version ownership through its project where necessary. Document that event-role authorization does not authorize reads.

### The diagram still omits execution semantics

**Location:** [machine.ts:639](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:639), [mermaid.ts:50](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/mermaid.ts:50), [mermaid.ts:89](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/mermaid.ts:89).

Deleting groups removed one mismatch, but ordered branches remain visually unordered. For `[guardedTransition, fallbackTransition]`, the fallback arrow looks unconditional even though it runs only when earlier candidates fail.

Creation has another mismatch: `creates: "child"` does not declare the creation event. The linked diagram draws every start transition accepting an event from that parent, although the effect may always invoke just one.

**Fix:** Render branch priority and fallback explicitly. Declare the creation event alongside the machine and enforce it in `create()`, so the diagram draws the actual permitted creation paths.

## 3. New issues in v4, ranked

### 1. P1: Multi-machine creation can produce duplicate timers and incorrect history

**Location:** [machine.ts:569](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:569), [machine.ts:835](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:835).

`birth()` inserts all initial states, then calls `born()` separately for each machine. Each `born()` immediately delivers its links before the next machine has initialized its timers and history.

I reproduced this with two machines on one row:

1. Both initial states are inserted.
2. The first machine’s start link advances the second from `idle` to `active`, arming its active timer.
3. The second machine’s delayed `born()` then arms its obsolete idle timer.
4. Two timers exist for the same `(machine, subject, event)`.
5. `inspect()` throws because `.unique()` finds both.

History also records `idle → active` before `start → idle`.

**Fix:** Separate birth into phases: insert all states, initialize every machine’s timers and start history, then deliver start links. No start link should run while a sibling is only partially initialized.

### 2. P1: A refused notification prevents the watchdog from completing its refund

**Location:** [version.ts:38](/Users/m5-mike/dev/me/convex-native-v4/convex/version.ts:38), [machine.ts:725](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:725), [machine.ts:906](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:906).

`FAILED` and `TIMED_OUT` refund first, then notify the project using default rollback semantics. If the project refuses, the refund, terminal state, timer consumption, and history all roll back.

I reproduced the refused timeout: credits remained at 31, the version remained building, and its timer remained. Rearming cannot fix a permanently obsolete receiver relationship.

**Fix:** Declare these refund notifications with `onRefused: "ignore"`. Keep malformed payloads and thrown receiver effects fatal; an expected receiver refusal should not revoke the version’s own obligation to refund.

### 3. P1: “Rollback” only works if the exception escapes the enclosing mutation

**Location:** [machine.ts:708](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:708), [machine.ts:725](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:725), [functions.ts:19](/Users/m5-mike/dev/me/convex-native-v4/convex/functions.ts:19).

A machine step is an ordinary helper inside the caller’s transaction. Catching `LINK_REFUSED` does not undo its writes:

```ts
try {
  return await version.sendServer(ctx, id, event);
} catch (error) {
  return { status: "failed" };
}
```

I reproduced a caught refusal committing the refund and failed version state while leaving the project building. The timer was gone.

This follows Convex’s transaction behavior; its own trigger documentation warns about the same caught-error problem. [Convex’s explanation](https://stack.convex.dev/triggers#warning-beware-error-catching).

**Fix:** State the enclosing-mutation requirement explicitly. For the promised agent safety, have the guarded mutation wrapper track a failed machine operation and throw before returning, even if application code caught the original exception. Do not advertise per-step rollback without an actual transaction boundary.

### 4. P1: The server-only boundary disappears under ordinary refactoring

**Location:** [machine.ts:360](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:360), [machine.ts:801](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:801), [server-sends-in-internal.js:34](/Users/m5-mike/dev/me/convex-native-v4/eslint-rules/server-sends-in-internal.js:34).

Public and internal contexts are accepted equally by `sendServer`. The lint rule checks member calls and the spelling of an enclosing function.

Both of these passed the rule in my probes:

```ts
const { sendServer } = version;
// Calling sendServer inside a public mutation is missed.
```

```ts
import { mutation as internalMutation } from "./functions";
// This is public, but its spelling satisfies the rule.
```

The first is a normal refactor, requiring no cast or suppression.

**Fix:** Have the internal mutation builder supply a private capability, checked by `sendServer` and represented in its context type. Public builders must not supply it. Lint can supplement that boundary, but should not establish it.

### 5. P2: Link identity conflates destination with behavior and discards receiver types

**Location:** [machine.ts:147](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:147), [machine.ts:211](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:211), [machine.ts:713](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:713).

Every transition sending the same machine/event pair must share one resolver. Different routing behavior therefore becomes branching inside that resolver, outside the transition definition.

Meanwhile, targets are arbitrary strings and payloads are `Record<string, Value>`. A wrong-table target or wrong payload compiles and fails only when that path executes.

**Fix:** Give delivery behaviors their own names and typed receiver contracts. Separate event contracts from machine implementations to avoid circular imports. Each contract should constrain the target ID and payload; different transitions should be able to use different resolvers for the same event.

### 6. P2: Failed-timer recovery assumes someone already knows the affected row

**Location:** [machine.ts:31](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:31), [machine.ts:759](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:759), [machine.ts:913](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:913).

`inspect()` and `rearmTimer()` require a known subject. The timer table has no due-time index for finding overdue deliveries across the application.

Also, failed job details are not permanent: Convex retains completed scheduled-function results for seven days. After that, inspection reports `"missing"`. [Convex scheduling documentation](https://docs.convex.dev/scheduling/scheduled-functions).

**Fix:** Add a due-time index and a bounded internal query that finds overdue timers and classifies their jobs. Treat `"missing"` as requiring investigation. Keep one-delivery scheduling; restoring automatic retries would not solve discovery.

### 7. P2: `inspect()` does not apply the event validation that `send()` applies

**Location:** [machine.ts:745](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:745), [machine.ts:806](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:806).

I supplied `{ type: "EDIT", prompt: 123 }`:

```text
inspect: allowed true, to editing
send:    INVALID_EVENT
```

Sharing `decide()` does not make the two entry points equivalent when validation happens outside it.

**Fix:** Validate supplied inspection events through the same validator before running guards. Also narrow the documentation: inspection predicts local authorization and transition selection, not whether effects and downstream links will succeed.

## 4. What to delete or merge next

- **Delete ordinary `remove()`.** Replace it with declared business deletion and a restricted maintenance purge.
- **Delete `"machine.EVENT"` as the identity of link implementation code.** Use named, typed delivery behaviors so two transitions can route the same event differently.
- **Remove the silent role-event bypass from `sendServer`.** Server events and overriding a caller’s permissions are different operations. Give intentional system authority an explicit API or declared sender.
- **Split `finish()` internally.** Recording a step and recursively delivering links cannot remain inseparable while multi-machine birth needs an initialization barrier.
- **Reduce `linkedDiagram()` to a machine-level dependency overview**, or label it clearly as an overview. Its unlabelled, deduplicated state edges do not communicate executable transition semantics.

I would leave the fixed schema preferences alone. None of these findings requires abandoning the `kind` union, adding bookkeeping to app rows, or removing the optional-field lint rule.

## 5. The author’s three doubts

### (a) Refused links roll back the sender, including timers

**Keep rollback as the default, but change this example’s refund links.**

Required coordination should fail atomically. A timeout refund must also survive the project having moved on. Those are different obligations, and `onRefused` already provides the necessary distinction.

Set `FAILED` and `TIMED_OUT` notifications to ignore refusal and record it. Keep `SUCCEEDED` required unless the product explicitly allows completed versions that their project no longer adopts.

### (b) Separate links map, runtime-only payload checking, and `from`

**Change the link model; keeping code in a separate implementation argument is acceptable.**

The problem is not merely distance between declaration and callback. It is forced resolver sharing and missing receiver types. A staged definition or typed event-contract helper can preserve inference without forcing all callbacks inline.

Use `from` as the authoritative sender identity. At [project.ts:92](/Users/m5-mike/dev/me/convex-native-v4/convex/project.ts:92), the guard checks `event.version` but ignores `from.id`. At minimum, require both to agree with `state.building`; preferably type `from.id` from the sender contract and remove the redundant payload field.

A typed ID in the payload proves its table, not that it identifies the sender.

### (c) `sendServer` skips roles, with only lexical lint enforcement

**Change it before adoption.**

Internal function visibility protects an internal endpoint. It does not protect a privileged helper accidentally called from a public endpoint.

Use an internal context capability, and stop making one method mean both “deliver a server event” and “impersonate any role.”

## 6. History is now always on. Agree with making it optional?

**Yes. Make ordinary transition history optional per machine.**

[finish():708](/Users/m5-mike/dev/me/convex-native-v4/convex/lib/machine.ts:708) writes history even when the state is unchanged. The README’s “changes nothing writes nothing” claim is therefore only true of the application row.

Keep the implementation small:

- One per-machine setting, with history enabled by default.
- Skip routine audit rows when disabled.
- Preserve exceptional diagnostics for ignored links and refused timers, documenting that distinction.
- Keep timers, stale checks, and delivery correctness independent of history.

Also provide bounded history pruning through a library maintenance API. The recommended guarded `internalMutation` cannot directly delete history because the write guard forbids it.

## 7. The single change that would most improve it

**Make each outgoing operation a typed executable declaration that the runtime and diagram both consume.**

It should identify the receiver, event, resolver, and refusal policy; creation should identify its start event too. That addresses the central product promise while removing resolver collisions, runtime-only payload mistakes, and speculative creation arrows.

Verification: all **63 core tests**, **114 lint/schema tests**, type checks, ESLint, and diagram freshness checks passed. The additional failures above were reproduced in memory; I changed no files and ignored both scenario directories.

Next pass: turn the deletion, multi-machine birth, and caught-refusal reproductions into regression tests before reshaping the API.

Nothing needed from you right now. The review is finished.

