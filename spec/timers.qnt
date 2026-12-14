// Deadline timers delivered by one Batch Worker loop: a model of the protocol, not the TypeScript.
//
// Each user mutation (with its ping), each migration and each loop run is ONE atomic step, as
// Convex mutations are serializable. The only non-atomic thing is the snapshot the loop's work
// query reads (`useStaleSnapshot: true` in batch-worker's loop.ts), modelled three ways:
//   fresh        the snapshot is the true rows at the loop step
//   stale        the snapshot is any rows state since the previous loop run's commit
//   staleConfirm stale, but the loop takes its sleep time (and whether to go fully idle) from the
//                confirming (real) read
//
// The loop sleeps until it is needed: with nothing due it sleeps until the earliest of the next
// deadline and the next retry, at most MAX_SLEEP ticks, and with neither it goes fully idle (no run
// scheduled) until a ping. Every library step that sets a deadline pings; a raw write (a migration)
// does not, and `wakeTimerLoop` is a bare ping a migration can call.
//
// Time is in abstract ticks. RUN_THRESHOLD = 1 tick stands for Batch Worker's 1 s
// RUNNING_THRESHOLD_MS. The scheduler is urgent: the clock can't pass a scheduled loop run without
// the run happening (no scheduler lag, no monitor).
module timers {
  const MAX_SLEEP: int            // longest single sleep, in ticks (library: 7 days)
  const RETRY: int                // first retry delay after a failed delivery, in ticks (library: 1 min)
  const STALE: bool               // the work query may read an old snapshot
  const SLEEP_FROM_CONFIRM: bool  // proposed Batch Worker change: sleep time from the confirming read
  const SNAP_FROM_SCHEDULE: bool  // stale snapshot is never older than the step that scheduled this run
  const MAX_TIME: int             // clock bound
  const SLACK: int                // the "small bound" in the timeliness properties
  const ROWS: Set[str]
  const TRACE: bool               // record lastAction and events (off for TLC: they only multiply states)
  const OFFSETS: Set[int]         // how far ahead a library write can set a deadline
  const MIG_OFFSETS: Set[int]     // where a migration can put a deadline, relative to now (negative: past)
  const MAX_WRITES: int           // bound on deadline writes per row (keeps the state space finite for TLC)

  pure val RUN_THRESHOLD = 1      // sleeps at or below this keep status "running" (pings no-op)
  // Library backoff: RETRY, then 5 * RETRY (then 25 * RETRY...).
  pure def backoff(attempts: int): int = if (attempts <= 1) RETRY else 5 * RETRY
  pure def max(a: int, b: int): int = if (a > b) a else b

  type Row = {
    inState: bool,   // in the timed state, with a deadline
    due: int,        // the deadline
    ver: int,        // ghost: bumped on every deadline write, to tell writes apart
    via: str,        // ghost: "lib" (user step or a delivery's re-arm), "mig" (raw), "migWake" (raw + wakeTimerLoop)
    attempted: bool, // ghost: this deadline has had a delivery attempt (ok or failed)
  }
  type Failure = { has: bool, dueAt: int, retryAt: int, attempts: int }

  pure val NO_ROW: Row = { inState: false, due: 0, ver: 0, via: "", attempted: false }
  pure val NO_FAILURE: Failure = { has: false, dueAt: 0, retryAt: 0, attempts: 0 }

  // ---- state
  var now: int
  var rows: str -> Row
  var buggy: str -> bool              // a delivery for this row throws, until fixed
  var failures: str -> Failure        // the component's failures table, one per row (one timer per row)
  var registered: bool                // the `workers` doc exists
  var status: str                     // "idle" | "running"
  var nextRun: int                    // when the loop run is scheduled (-1: none, fully idle)
  var snaps: Set[str -> Row]          // states the work query's snapshot may be: since the last loop commit
  // ghosts for the properties and for readable traces
  var covered: str -> int             // when the row's current deadline was covered: the first ping or
                                      // loop run at or after its write (-1: not yet, or not in the state)
  var okVers: str -> Set[int]         // versions delivered successfully, per row
  var dupOk: bool                     // some version was delivered successfully twice
  var deliveredEarly: bool            // some delivery ran before its deadline (sticky)
  var deliveredStale: bool            // some delivery ran for a row that had left or moved its deadline (sticky)
  var events: Set[str]                // scenarios seen so far, for witnesses (only with TRACE)
  var lastAction: (str, str)          // (what happened, which row)

  // ---- the work query (findDueTimers), on some view of the rows
  pure def workOf(view: str -> Row, fails: str -> Failure, t: int): Set[str] =
    ROWS.filter(r => view.get(r).inState and view.get(r).due <= t and
      not(fails.get(r).has and fails.get(r).dueAt == view.get(r).due and fails.get(r).retryAt > t))
  // Failures whose row (in this view) no longer has that deadline: also "work", to clear them.
  pure def staleOf(view: str -> Row, fails: str -> Failure, items: Set[str]): Set[str] =
    ROWS.filter(r => fails.get(r).has and not(items.contains(r)) and
      not(view.get(r).inState and view.get(r).due == fails.get(r).dueAt))
  // With nothing due: the times the loop must wake for, the next deadlines and retries.
  pure def wakeTimesOf(view: str -> Row, fails: str -> Failure, t: int): Set[int] =
    val dues = ROWS.filter(r => view.get(r).inState and view.get(r).due > t).map(r => view.get(r).due)
    val retries = ROWS.filter(r => fails.get(r).has and view.get(r).inState and view.get(r).due == fails.get(r).dueAt)
                      .map(r => fails.get(r).retryAt)
    dues.union(retries)
  // When to wake: the earliest of those, at most MAX_SLEEP ahead; -1 (go fully idle) if there are none.
  pure def wakeAtOf(times: Set[int], t: int): int =
    if (times == Set()) -1 else times.fold(t + MAX_SLEEP, (a, x) => if (x < a) x else a)

  // ---- ping, as kick.ts: first ping registers and runs now; "running" no-ops; "idle" (sleeping or
  // fully idle) wakes now. (wake keeps a pending run only if it's due within max(debounce 0,
  // threshold), i.e. now.)
  action ping = all {
    registered' = true,
    status' = "running",
    nextRun' = if (registered and status == "running") nextRun else now,
  }
  action noPing = all { registered' = registered, status' = status, nextRun' = nextRun }
  // Whether a ping in this step schedules a loop run (registers, or wakes an idle loop).
  def pingSchedules: bool = not(registered and status == "running")

  // A ping covers every row in the state whose deadline isn't covered yet.
  pure def coverAll(newRows: str -> Row, cov: str -> int, t: int): str -> int =
    ROWS.mapBy(x => if (not(newRows.get(x).inState)) -1 else if (cov.get(x) < 0) t else cov.get(x))

  action unchangedGhosts = all { okVers' = okVers, dupOk' = dupOk, deliveredEarly' = deliveredEarly, deliveredStale' = deliveredStale }
  action noEvent(label: str): bool = all {
    events' = events,
    lastAction' = if (TRACE) (label, "") else ("", ""),
  }

  // A step that writes rows: the snapshot may later be this state or any earlier since the loop's
  // commit. With SNAP_FROM_SCHEDULE, a step that schedules the run also bounds how old its snapshot is.
  action writeRows(newRows: str -> Row, schedules: bool): bool = all {
    rows' = newRows,
    snaps' = if (not(STALE) or (SNAP_FROM_SCHEDULE and schedules)) Set(newRows) else snaps.union(Set(newRows)),
  }

  def libRow(r: str, due: int): Row =
    { inState: true, due: due, ver: rows.get(r).ver + 1, via: "lib", attempted: false }

  // A library write (enter or move): sets the deadline and pings, whatever the deadline.
  action libWrite(r: str, due: int, label: str): bool = {
    val newRows = rows.set(r, libRow(r, due))
    all {
      rows.get(r).ver < MAX_WRITES,
      writeRows(newRows, pingSchedules),
      ping,
      covered' = coverAll(newRows, covered.set(r, -1), now),
      buggy' = buggy, failures' = failures, now' = now, unchangedGhosts,
      // witness: the loop was sleeping for a later time and this ping wakes it for an earlier deadline
      events' = if (TRACE and registered and status == "idle" and nextRun > due) events.union(Set("pingCutSleep")) else events,
      lastAction' = if (TRACE) (label, r) else ("", ""),
    }
  }

  // ---- user mutations (each with its ping, atomic)
  action enter(r: str, off: int): bool = all {
    not(rows.get(r).inState),
    libWrite(r, now + off, "enter"),
  }
  action move(r: str, off: int): bool = all {
    rows.get(r).inState,
    rows.get(r).due != now + off,   // same deadline: no change, no ping (setDeadlines)
    libWrite(r, now + off, "move"),
  }
  action leave(r: str): bool = all {
    rows.get(r).inState,
    writeRows(rows.set(r, { ...rows.get(r), inState: false }), false),
    noPing,
    covered' = covered.set(r, -1),
    buggy' = buggy, failures' = failures, now' = now, unchangedGhosts,
    events' = events,
    lastAction' = if (TRACE) ("leave", r) else ("", ""),
  }
  // A migration writes a deadline with the raw db: past or future, no ping.
  action migrate(r: str, due: int): bool = all {
    rows.get(r).ver < MAX_WRITES,
    writeRows(rows.set(r, { inState: true, due: due, ver: rows.get(r).ver + 1, via: "mig", attempted: false }), false),
    noPing,
    covered' = covered.set(r, -1),
    buggy' = buggy, failures' = failures, now' = now, unchangedGhosts,
    events' = events,
    lastAction' = if (TRACE) ("migrate", r) else ("", ""),
  }
  // A migration whose mutation calls `wakeTimerLoop` at its end: the raw write and the ping in one step.
  action migrateWake(r: str, due: int): bool = {
    val newRows = rows.set(r, { inState: true, due: due, ver: rows.get(r).ver + 1, via: "migWake", attempted: false })
    all {
      rows.get(r).ver < MAX_WRITES,
      writeRows(newRows, pingSchedules),
      ping,
      covered' = coverAll(newRows, covered.set(r, -1), now),
      buggy' = buggy, failures' = failures, now' = now, unchangedGhosts,
      events' = events,
      lastAction' = if (TRACE) ("migrate + wakeTimerLoop", r) else ("", ""),
    }
  }
  // `wakeTimerLoop` on its own: a bare ping (registers the worker if it never was).
  action wakeTimerLoop = all {
    writeRows(rows, pingSchedules),
    ping,
    covered' = coverAll(rows, covered, now),
    buggy' = buggy, failures' = failures, now' = now, unchangedGhosts,
    noEvent("wakeTimerLoop"),
  }
  action setBuggy(r: str, b: bool): bool = all {
    buggy.get(r) != b,
    buggy' = buggy.set(r, b),
    rows' = rows, snaps' = snaps, failures' = failures, now' = now, noPing, covered' = covered, unchangedGhosts,
    events' = events,
    lastAction' = if (TRACE) (if (b) "break" else "fix", r) else ("", ""),
  }
  action tick = all {
    now < MAX_TIME,
    nextRun < 0 or now < nextRun,   // urgent scheduler: a due loop run happens before time moves on
    now' = now + 1,
    rows' = rows, snaps' = snaps, buggy' = buggy, failures' = failures, noPing, covered' = covered, unchangedGhosts,
    noEvent("tick"),
  }

  // ---- one loop run (loop.ts with cooldownMs 0), atomic
  // outcome per row on a successful delivery: 0 = leaves the state, k > 0 = new deadline now + k
  action loopRun = {
    nondet snap = (if (STALE) snaps else Set(rows)).oneOf()
    nondet outcome = ROWS.setOfMaps(Set(0).union(OFFSETS)).oneOf()
    val items = workOf(snap, failures, now)
    val stl = staleOf(snap, failures, items)
    val hasWork = items.union(stl) != Set()
    // delivery against the real rows (deliver / fire in machine.ts)
    val matches = ROWS.filter(r => rows.get(r).inState and rows.get(r).due == snap.get(r).due)
    val tried = items.intersect(matches)
    val failed = tried.filter(r => buggy.get(r))
    val ok = tried.exclude(failed)
    val newRows = ROWS.mapBy(r =>
      if (ok.contains(r))
        (if (outcome.get(r) == 0 or rows.get(r).ver >= MAX_WRITES) { ...rows.get(r), inState: false }
         else { inState: true, due: now + outcome.get(r), ver: rows.get(r).ver + 1, via: "lib", attempted: false })
      else if (failed.contains(r)) { ...rows.get(r), attempted: true }
      else rows.get(r))
    val newFailures = ROWS.mapBy(r =>
      if (failed.contains(r))
        (val prior = failures.get(r)
         val attempts = if (prior.has and prior.dueAt == snap.get(r).due) prior.attempts + 1 else 1
         { has: true, dueAt: snap.get(r).due, retryAt: now + backoff(attempts), attempts: attempts })
      // success, a skipped item that was failing (`failed` flag), or a stale failure: resolved
      else if (ok.contains(r) or items.contains(r) or stl.contains(r)) NO_FAILURE
      else failures.get(r))
    // no work: confirm with a real read, then sleep until the time the snapshot (or the real read)
    // gives, or go fully idle if it gives none
    val realItems = workOf(rows, failures, now)
    val realWork = realItems.union(staleOf(rows, failures, realItems)) != Set()
    val times = wakeTimesOf(if (SLEEP_FROM_CONFIRM) rows else snap, failures, now)
    val wakeAt = wakeAtOf(times, now)
    // this run covers every row in the state (a deadline the delivery re-armed is covered at once)
    val newCovered = ROWS.mapBy(r =>
      if (not(newRows.get(r).inState)) -1
      else if (ok.contains(r) or covered.get(r) < 0) now
      else covered.get(r))
    all {
      registered,
      nextRun == now,
      if (hasWork) all {
        rows' = newRows,
        failures' = newFailures,
        snaps' = Set(newRows),
        covered' = newCovered,
        status' = "running",
        nextRun' = now,
        okVers' = ROWS.mapBy(r => if (ok.contains(r)) okVers.get(r).union(Set(rows.get(r).ver)) else okVers.get(r)),
        dupOk' = (dupOk or ok.exists(r => okVers.get(r).contains(rows.get(r).ver))),
        deliveredEarly' = (deliveredEarly or tried.exists(r => now < snap.get(r).due)),
        deliveredStale' = (deliveredStale or tried.exists(r => not(rows.get(r).inState and rows.get(r).due == snap.get(r).due))),
        events' = if (TRACE and ok.exists(r => rows.get(r).via == "migWake")) events.union(Set("migWakeDelivered")) else events,
        lastAction' = if (TRACE) ("loop: deliver", "") else ("", ""),
      } else if (realWork) all {
        rows' = rows, failures' = failures, snaps' = Set(rows), covered' = newCovered,
        status' = "running", nextRun' = now,
        unchangedGhosts,
        noEvent("loop: snapshot empty, confirm found work"),
      } else if (wakeAt < 0) all {
        // goIdle: no run scheduled until a ping
        rows' = rows, failures' = failures, snaps' = Set(rows), covered' = newCovered,
        status' = "idle", nextRun' = -1,
        unchangedGhosts,
        noEvent("loop: fully idle"),
      } else all {
        rows' = rows, failures' = failures, snaps' = Set(rows), covered' = newCovered,
        status' = if (wakeAt - now <= RUN_THRESHOLD) "running" else "idle",
        nextRun' = wakeAt,
        unchangedGhosts,
        events' = if (TRACE and times.forall(x => x > now + MAX_SLEEP)) events.union(Set("sleepCapped")) else events,
        lastAction' = if (TRACE) ("loop: sleep", "") else ("", ""),
      },
      registered' = registered,
      buggy' = buggy,
      now' = now,
    }
  }

  action init = all {
    now' = 0,
    rows' = ROWS.mapBy(_ => NO_ROW),
    buggy' = ROWS.mapBy(_ => false),
    failures' = ROWS.mapBy(_ => NO_FAILURE),
    registered' = false,
    status' = "idle",
    nextRun' = -1,
    snaps' = Set(ROWS.mapBy(_ => NO_ROW)),
    covered' = ROWS.mapBy(_ => -1),
    okVers' = ROWS.mapBy(_ => Set()),
    dupOk' = false,
    deliveredEarly' = false,
    deliveredStale' = false,
    events' = Set(),
    lastAction' = if (TRACE) ("init", "") else ("", ""),
  }

  action step = {
    nondet r = ROWS.oneOf()
    nondet off = OFFSETS.oneOf()
    nondet mrel = MIG_OFFSETS.oneOf()
    any {
      enter(r, off),
      move(r, off),
      leave(r),
      all { now + mrel >= 0, migrate(r, now + mrel) },
      all { now + mrel >= 0, migrateWake(r, now + mrel) },
      wakeTimerLoop,
      setBuggy(r, true),
      setBuggy(r, false),
      loopRun,
      tick,
    }
  }

  // ---- properties
  def failingOn(r: str): bool =
    failures.get(r).has and rows.get(r).inState and failures.get(r).dueAt == rows.get(r).due
  def isCovered(r: str): bool = rows.get(r).inState and covered.get(r) >= 0
  def pending(r: str): bool = rows.get(r).inState and not(rows.get(r).attempted)
  // What the loop owes a covered row: its deadline, or its retry time while it is failing.
  def owedAt(r: str): int = if (failingOn(r)) failures.get(r).retryAt else rows.get(r).due
  // A loop run is scheduled no later than t. While "running" a ping is a no-op, so the run already
  // scheduled (at most RUN_THRESHOLD ahead) is the one that will pick the row up.
  def runBy(t: int): bool =
    nextRun >= 0 and nextRun <= max(t, now + (if (status == "running") RUN_THRESHOLD else 0))
  def onTimeBound(r: str): int = max(rows.get(r).due, covered.get(r)) + SLACK

  // 1. Nothing is delivered before its deadline.
  val p1_notEarly = not(deliveredEarly)
  // 2. Nothing is delivered for a row that left the state or whose deadline moved.
  val p2_notStale = not(deliveredStale)
  // 3. A given deadline (write) on a row is delivered successfully at most once.
  val p3_atMostOnce = not(dupOk)
  // 4. No orphan: every covered row has a loop run scheduled by what it is owed (its deadline, or its
  //    retry time while failing), or by now if that is past.
  val p4_noOrphan = ROWS.forall(r => isCovered(r) implies runBy(owedAt(r)))
  // 4, without the running-threshold allowance: by max(owed, now) exactly.
  val p4s_noOrphanStrict = ROWS.forall(r => isCovered(r) implies
    (nextRun >= 0 and nextRun <= max(owedAt(r), now)))
  // 5. Idle only when nothing is owed: registered with no run scheduled implies no covered row.
  val p5_idleOnlyWhenNothingOwed = (registered and nextRun < 0) implies ROWS.forall(r => not(isCovered(r)))
  // 6. On time: a covered deadline, not failing, is attempted by max(deadline, covered) + SLACK,
  //    however far ahead it was set.
  val p6_onTime = ROWS.forall(r =>
    (isCovered(r) and pending(r) and not(failingOn(r))) implies now <= onTimeBound(r))
  // 7. While a row is failing, every other row still meets 6's bound.
  val p7_failingDoesntDelay = ROWS.forall(f => failingOn(f) implies ROWS.forall(r =>
    (r != f and isCovered(r) and pending(r) and not(failingOn(r))) implies now <= onTimeBound(r)))
  // 8. A covered failing row is retried by its retry time + SLACK.
  val p8_retryOnTime = ROWS.forall(r => (isCovered(r) and failingOn(r)) implies now <= failures.get(r).retryAt + SLACK)

  val allSafety = p1_notEarly and p2_notStale and p3_atMostOnce
  val allProps = allSafety and p4_noOrphan and p5_idleOnlyWhenNothingOwed and p6_onTime and
    p7_failingDoesntDelay and p8_retryOnTime

  // Witnesses: each SHOULD be violated, showing the scenario is reachable (properties not vacuous).
  // The worker goes fully idle after having delivered something.
  val w_noIdleAfterDelivery = not(registered and nextRun < 0 and ROWS.exists(r => okVers.get(r) != Set()))
  // A library write's ping wakes a loop that was sleeping until later than the new deadline (TRACE only).
  val w_noPingCutsSleep = not(events.contains("pingCutSleep"))
  // A raw-written deadline is past due and not attempted, the worker is fully idle, and nothing has
  // pinged since the write: why `wakeTimerLoop` exists.
  val w_noUnpingedPastRaw = not(registered and nextRun < 0 and ROWS.exists(r =>
    pending(r) and covered.get(r) < 0 and rows.get(r).due < now))
  // A migration made in one step with `wakeTimerLoop` is delivered (TRACE only).
  val w_noMigWakeDelivered = not(events.contains("migWakeDelivered"))
  // A sleep is cut short by the cap: every wake time was further than MAX_SLEEP (TRACE only).
  val w_noCappedSleep = not(events.contains("sleepCapped"))
  // A row is failing while another is pending (property 7 is not vacuous).
  val w_noFailureWhileOtherPending = not(ROWS.exists(f => failingOn(f) and ROWS.exists(r => r != f and pending(r))))
}

// MAX_SLEEP is below the largest offsets, so long deadlines need more than one sleep.
module fresh {
  import timers(MAX_SLEEP = 3, RETRY = 2, STALE = false, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 8, SLACK = 1, ROWS = Set("a", "b"), TRACE = true, OFFSETS = 1.to(5), MIG_OFFSETS = (-2).to(5), MAX_WRITES = 100).*
}
module stale {
  import timers(MAX_SLEEP = 3, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 8, SLACK = 1, ROWS = Set("a", "b"), TRACE = true, OFFSETS = 1.to(5), MIG_OFFSETS = (-2).to(5), MAX_WRITES = 100).*
}
module staleConfirm {
  import timers(MAX_SLEEP = 3, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = true, SNAP_FROM_SCHEDULE = false, MAX_TIME = 8, SLACK = 1, ROWS = Set("a", "b"), TRACE = true, OFFSETS = 1.to(5), MIG_OFFSETS = (-2).to(5), MAX_WRITES = 100).*
}
module staleSinceSchedule {
  import timers(MAX_SLEEP = 3, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = true, MAX_TIME = 8, SLACK = 1, ROWS = Set("a", "b"), TRACE = true, OFFSETS = 1.to(5), MIG_OFFSETS = (-2).to(5), MAX_WRITES = 100).*
}
// Small finite instances for exhaustive TLC runs: each row's deadline written at most twice.
module freshSmall {
  import timers(MAX_SLEEP = 2, RETRY = 2, STALE = false, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 5, SLACK = 1, ROWS = Set("a", "b"), TRACE = false, OFFSETS = Set(1, 3), MIG_OFFSETS = Set(-1, 1, 3), MAX_WRITES = 2).*
}
module staleSmall {
  import timers(MAX_SLEEP = 2, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 5, SLACK = 1, ROWS = Set("a", "b"), TRACE = false, OFFSETS = Set(1, 3), MIG_OFFSETS = Set(-1, 1, 3), MAX_WRITES = 2).*
}
module staleConfirmSmall {
  import timers(MAX_SLEEP = 2, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = true, SNAP_FROM_SCHEDULE = false, MAX_TIME = 5, SLACK = 1, ROWS = Set("a", "b"), TRACE = false, OFFSETS = Set(1, 3), MIG_OFFSETS = Set(-1, 1, 3), MAX_WRITES = 2).*
}
module staleSinceScheduleSmall {
  import timers(MAX_SLEEP = 2, RETRY = 2, STALE = true, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = true, MAX_TIME = 5, SLACK = 1, ROWS = Set("a", "b"), TRACE = false, OFFSETS = Set(1, 3), MIG_OFFSETS = Set(-1, 1, 3), MAX_WRITES = 2).*
}
// Three rows, a longer clock and longer offsets, for simulation.
module freshLarge {
  import timers(MAX_SLEEP = 4, RETRY = 3, STALE = false, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 14, SLACK = 1, ROWS = Set("a", "b", "c"), TRACE = true, OFFSETS = 1.to(9), MIG_OFFSETS = (-2).to(9), MAX_WRITES = 100).*
}
module staleLarge {
  import timers(MAX_SLEEP = 4, RETRY = 3, STALE = true, SLEEP_FROM_CONFIRM = false, SNAP_FROM_SCHEDULE = false, MAX_TIME = 14, SLACK = 1, ROWS = Set("a", "b", "c"), TRACE = true, OFFSETS = 1.to(9), MIG_OFFSETS = (-2).to(9), MAX_WRITES = 100).*
}
module staleConfirmLarge {
  import timers(MAX_SLEEP = 4, RETRY = 3, STALE = true, SLEEP_FROM_CONFIRM = true, SNAP_FROM_SCHEDULE = false, MAX_TIME = 14, SLACK = 1, ROWS = Set("a", "b", "c"), TRACE = true, OFFSETS = 1.to(9), MIG_OFFSETS = (-2).to(9), MAX_WRITES = 100).*
}
