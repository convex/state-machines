# Deadline timers: a Quint model

`timers.qnt` models the deadline-timer protocol (a deadline field on a row, one Batch Worker loop that
delivers due rows and otherwise sleeps until it is needed) as `src/client/machine.ts` has it ("Deadline
timers", `wake`, `fire`, `findDueTimers`, `deliverDueTimers`, `wakeTimerLoop`), on Batch Worker 0.3.7's `loop.ts` and
`kick.ts`. It checks the design, not the TypeScript.

## What's in it

- 2 rows (3 in the `*Large` modules), one timer each. A row is in the timed state with a deadline, or out.
- A clock in ticks. 1 tick = Batch Worker's `RUNNING_THRESHOLD_MS` (1 s). The scheduler is urgent: the
  clock can't pass a scheduled loop run without the run happening.
- The worker: registered or not, `idle`/`running`, `nextRun` (the scheduled loop run, or none: fully idle).
- `MAX_SLEEP`: the longest single sleep (7 days in the library), 3 ticks in the main modules, so deadlines
  further ahead need more than one sleep.
- Failure records (one per row) with `dueAt`, `retryAt`, `attempts`; backoff `RETRY` ticks, then `5 * RETRY`.
  A failure at a different deadline starts again at one attempt, even if that deadline is already due.
  See [how the retry checks catch the old delay](retry-checks.md).
- `buggy` per row: its delivery throws until a `fix`.
- `snaps`: the states the loop's snapshot read may return.
- Ghosts: `covered` per row (when its current deadline was covered, see below), delivery records, and
  `events` for the witnesses.

Each step is one atomic transaction (Convex mutations are serializable):

- `enter` / `move`: a library write of a deadline, any distance ahead, with a ping.
- `leave`: no ping.
- `migrate`: a raw write of a deadline, past or future, no ping.
- `migrate + wakeTimerLoop`: the raw write and a ping in one step (the migration's mutation calls
  `wakeTimerLoop` at its end).
- `wakeTimerLoop`: a bare ping on its own, at any later time (registers the worker if it never was).
- `break` / `fix`, `tick`.
- `loopRun`: the work query on the snapshot; deliver each item against the real rows, skipping moved or
  left rows, recording a failure for a buggy row, otherwise the row leaves or sets a later deadline
  (without a ping), then run again at once. With nothing due: confirm with a real read; then sleep until
  the earliest next deadline or retry the snapshot gives, at most `MAX_SLEEP` (staying `running` if that is
  1 tick or less, else `idle`), or, with neither, go fully idle: `idle` with no run scheduled (`goIdle`).

`ping` is `kick.ts`'s: register and run now; no-op while `running`; while `idle`, sleeping or fully idle,
run now.

A row's deadline is **covered** from the first ping or loop run at or after its write. A library write is
covered at once (its own ping), and so is a deadline the loop's delivery sets. A raw write is covered by a
same-step `wakeTimerLoop`, a later `wakeTimerLoop`, any later library write's ping, or the next loop run. Until
then nothing promises to deliver it: with the worker fully idle, an unpinged raw write waits for the next
ping, however long that is.

Variants (modules at the bottom of `timers.qnt`):

| Module | Snapshot | Sleep time and going idle from |
|---|---|---|
| `fresh` | true rows at the loop step | snapshot (= real) |
| `stale` | any state since the previous loop run's commit | snapshot |
| `staleConfirm` | as `stale` | the confirming (real) read: the proposed Batch Worker change |
| `staleSinceSchedule` | as `stale`, but never older than the step whose ping scheduled this run | snapshot |
| `*Small` | same four, smaller for TLC: offsets {1,3}, migration offsets {-1,1,3}, `MAX_SLEEP` 2, clock 0..5, 2 writes per row, no trace ghosts | |
| `*Large` | `fresh`, `stale`, `staleConfirm` with 3 rows, offsets 1..9, `MAX_SLEEP` 4, `RETRY` 3, clock 0..14, for simulation | |

The main modules: offsets 1..5, migration offsets -2..5, `MAX_SLEEP` 3, `RETRY` 2, clock 0..8, `SLACK` 1.

## Properties

| Name | Meaning |
|---|---|
| `p1_notEarly` | nothing delivered before its deadline |
| `p2_notStale` | nothing delivered for a row that left or whose deadline moved |
| `p3_atMostOnce` | a given deadline write delivered successfully at most once |
| `p4_noOrphan` | every covered row has a loop run scheduled by what it is owed (its deadline, or its retry time while failing), or by now if that is past; while `running`, by now + 1 tick |
| `p4s_noOrphanStrict` | 4 without the `running` allowance (expected to fail, see below) |
| `p5_idleOnlyWhenNothingOwed` | registered with no run scheduled implies no covered row in the state |
| `p6_onTime` | a covered deadline, not failing, is attempted by max(deadline, covered) + 1 tick, however far ahead |
| `p7_failingDoesntDelay` | while a row is failing, every other row still meets 6's bound |
| `p8_retryOnTime` | a covered failing row is retried by its retry time + 1 tick |
| `allSafety` | 1-3 |
| `allProps` | 1-8 without 4s |
| `w_*` | witnesses, expected to be violated, showing the scenarios are reachable |

"Attempted" means the loop ran the row's delivery (it may then fail and be recorded). The sleep cap is
covered by 4, 6 and 8 holding where `MAX_SLEEP` is below the longest offsets.

Witnesses: `w_noIdleAfterDelivery` (fully idle after a delivery), `w_noPingCutsSleep` (a library write's
ping wakes a loop sleeping until later than the new deadline), `w_noUnpingedPastRaw` (a raw deadline past
due, not attempted, worker fully idle, nothing pinged since: why `wakeTimerLoop` exists),
`w_noMigWakeDelivered` (a `migrate + wakeTimerLoop` deadline delivered), `w_noCappedSleep` (a sleep cut short
by `MAX_SLEEP`), `w_noFailureWhileOtherPending` (7 is not vacuous). The `events`-based ones need `TRACE`.

## How to run

Every run below is one at a time, at background priority, bounded in time. `run-checks.sh` wraps them and
writes `logs/` (not kept in git). The simulations take seconds to minutes. The `verify` runs are heavy:
give Apalache and TLC a capped heap and a few cores (`JAVA_TOOL_OPTIONS="-Xmx4g -XX:ActiveProcessorCount=3"`)
and run them on a machine nobody is using. `python3 -I trace.py logs/<file>.itf.json` prints a trace one
line per step.

```sh
cd spec
Q="npx -y @informalsystems/quint@0.35.0"
taskpolicy -b $Q typecheck timers.qnt
# bounded model checking (Apalache 0.62+ needs Java 21, so pin 0.61.0 for Java 17)
taskpolicy -b timeout 590 $Q verify timers.qnt --apalache-version=0.61.0 --main=stale --invariant=p6_onTime --max-steps=6
taskpolicy -b timeout 590 $Q verify timers.qnt --apalache-version=0.61.0 --main=fresh --invariant=allProps --max-steps=7
# exhaustive breadth-first state search with TLC (stops at the time limit; logs show the depth reached)
taskpolicy -b timeout 300 $Q verify timers.qnt --backend=tlc --apalache-version=0.61.0 --main=freshSmall --invariant=allProps
# random simulation
taskpolicy -b timeout 590 $Q run timers.qnt --main=staleConfirm --invariant=allProps --max-samples=50000 --max-steps=40 --seed=7
# or: ./run-checks.sh "apa stale p6_onTime 6" "tlc staleSmall p6_onTime 300" "sim fresh allProps 50000 40"
```

## Results

Raw output in `logs/`. "Apalache N" = every behaviour of up to N steps checked (bounded model checking).
"TLC depth N" = every state reachable in N steps or fewer checked, breadth first, on the `*Small`
instance, before the 300 s limit. "Sim" = no violation found in that many random runs of 40 steps, not a
proof. A failure's step count is the shortest counterexample (Apalache and TLC both find shortest ones).
Every bounded result is bounded: nothing here is a proof for all lengths.

| Property | fresh | staleConfirm | stale | staleSinceSchedule |
|---|---|---|---|---|
| 1-3 safety | holds: Apalache 7, TLC depth 11, sim 100k + 100k (`freshLarge`) | holds: Apalache 6, TLC depth 7, sim 100k + 100k (`staleConfirmLarge`) | holds: Apalache 6, sim 50k | holds: Apalache 6, sim 50k |
| 4 no orphan | holds: same as above | holds: same | **fails**, 2 steps | **fails**, 3 steps |
| 4s strict | fails (the 1-tick `running` allowance, sim) | fails, same | | |
| 5 idle only when nothing owed | holds: same | holds: same | **fails**, 2 steps | fails (sim) |
| 6 on time | holds: same | holds: same | **fails**, 5 steps (TLC: 5 too) | **fails**, 6 steps |
| 7 failing doesn't delay | holds: same | holds: same | no violation: Apalache 8 (9 not finished in 590 s), TLC depth 7, sim 550k | no violation: sim 50k |
| 8 retry on time | holds: same | holds: same | no violation: Apalache 6, sim 50k | no violation: sim 50k |

`fresh` to 8 steps did not finish in 590 s; 7 steps took 273 s. TLC on `freshSmall` reached depth 12
(complete through 11), on `staleConfirmSmall` and `staleSmall` (property 7) depth 8 (complete through 7).
All witnesses are violated (reachable) in simulation in all four main modules.

`stale`'s shortest failures: a ping registers the worker (or wakes it) and schedules a run; the run's
stale snapshot is from before that ping's write, shows nothing, the confirming read finds nothing due
yet, and the loop goes fully idle with the deadline in the table. Nothing bounds the lateness but the next
ping: the deadline waits for some later library write, `wakeTimerLoop` or migration that pings. If the stale
snapshot still holds some other deadline or a retry, the loop sleeps for that instead and the next run
(whose snapshot is at or after this run's commit) sees the missed row, so the lateness is then at most
until that wake, itself at most `MAX_SLEEP`. While any row is failing the loop is never fully idle, so the
lateness property 7 asks about is bounded by `MAX_SLEEP`. Worked by hand (not machine-checked), a
violation of 7 needs the second failure's long retry (`5 * RETRY` > `MAX_SLEEP`): break and enter `a`,
let it fail twice (retry at 13), enter `b` 1 tick ahead while the loop is `running` after the second
failure, and the next run's stale snapshot sleeps to the cap, 1 tick past `b`'s bound. That is 14 steps,
deeper than any check above reached.

`staleSinceSchedule` fails the same way: the run is scheduled by an earlier ping, and a later write
whose ping no-ops (the loop is `running`) is missing from its snapshot.

## What the model leaves out or simplifies

- The monitor, scheduler lag, a loop run that throws, `stop`/`start`/`kick`: the scheduler is urgent and
  delivery never throws out of the batch.
- Batch size (25), the 50-failure cap per timer, `retryFailingTimers`, scan order and starvation, links and history.
- OCC retries: each mutation is one atomic step in some serial order, which is what a retry produces; the
  mechanism (which transaction retries, how many times) isn't modelled.
- Cooldown: with `cooldownMs: 0` the cooldown branch in `loop.ts` is never taken, so it's left out.
- `wake` keeping a pending run only if it is due within `max(debounceMs, 1 s)`: with debounce 0 and 1-tick
  resolution this is "run now".
- Time is 1 tick = 1 s. While the loop is `running` with a run under a tick ahead (a sleep of 1 s or less,
  when pings no-op), a deadline set less than a tick ahead can't be expressed; the model only has the
  whole-tick version, where a covered row may wait for the run already scheduled 1 tick ahead.
  `p4s_noOrphanStrict`'s violation is that allowance showing, and `p4_noOrphan` states it.
- `MAX_SLEEP` (2 to 4 ticks), `RETRY` and the deadline offsets are tiny next to the library's 7 days and
  1 minute; the clock bound (5, 8 or 14 ticks) cuts every run short, so "eventually" is only checked within it.
- One timer per row; the failure key is per row. `STILL_DUE` and a refused guard count as a throwing delivery.
- The success outcome is a free choice: leave, or a new deadline any library offset ahead.
- "Covered" counts the next loop run for a raw write even when a stale snapshot doesn't show the row to
  that run; the `stale` failures include that case.
- `stale` lets the snapshot be any state since the previous loop commit, including before the ping that
  scheduled the current run; `staleSinceSchedule` forbids that only for the step whose ping scheduled the
  run, not for later steps whose pings no-op while the loop is `running`.
