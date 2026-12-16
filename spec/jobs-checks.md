# What survives a failed job?

A background job can run too early and still leave an empty ledger if a link refuses the step. The [jobs oracle](../src/client/jobs.oracle.test.ts) records handler calls separately from the writes that commit. Its [fixture](../src/client/fixtures/oracle.jobs.fixture.ts) passes the attempt number back with each completion. Checking that number is up to the app.

The oracle covers 55 histories. One checks what a second start job can see, ten cover linked sends, and fourteen throw after a nested write. Three exercise timer delivery through two failures and recovery. The remaining 27 try every pair of past, current and future replies on attempts one through three.

## Rerun

From the repo root, after installing dependencies, run the seven [deliberate changes](jobs-mutants/jobs.json) with the oracle suite.

```sh
npx oracle-gaps --package . --config vitest.oracle.config.ts \
  --source src/client/machine.ts,src/component/lib.ts --seed 20261210 \
  --mutants spec/jobs-mutants --contexts 1 \
  --only authored:start,authored:ignore,authored:rollback,authored:timer,authored:stale,authored:swallow,authored:backoff
```

Against the library at `9ad9bed`, limiting the config to the jobs file, all 70 checks passed, including the reach, determinism and calibration checks. Each law rejected its corrupted observation. The oracle caught all seven changes. Two broke linked sends and two broke expiry or backoff. The others dropped a start job, swallowed an exception or accepted a stale reply. This check covers those seven changes only.
