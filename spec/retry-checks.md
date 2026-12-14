# Does a new deadline inherit the last failure?

A row fails four times. Someone moves its deadline to a time that's already passed, and the next delivery fails too. The next retry should be a minute away. Counting it as the fifth failure would leave the row waiting six hours.

[The timer oracle](../src/client/timers.oracle.test.ts) checks both directions of a move, including a raw write, and the timing on either side of the one-minute boundary. It also checks that repeated failures at the same deadline keep increasing the delay. [The schema](../src/component/schema.ts) defines a failure by the deadline the row held when delivery failed.

## Rerun

The [CI workflow](../.github/workflows/test.yml) runs the example tests and oracles with `npm test` on pull requests and pushes to main. The timer oracle runs fixed histories and a random campaign. To check the tests themselves after changing retry behaviour, run this from the repo root after installing dependencies and building the library.

```sh
npx oracle-gaps --package . --config vitest.oracle.config.ts \
  --source src/component/lib.ts --seed 20261210 --mutants spec/retry-mutants
```

Look for all four authored changes in the results. Each should fail the delivery law. A change that no longer applies after a refactor needs updating before it can test anything.

## What the check caught

With the [updated oracle](../src/client/timers.oracle.test.ts) and the component from `c693985`, 7 of 111 timer checks failed. With [the retry change](https://github.com/convex/state-machines/pull/21) applied locally at `9f20d0d`, all 111 passed.

The oracle caught all three generated changes to the attempt calculation and all four [deliberately wrong versions](retry-mutants/retries.json). Those four carry the count across deadlines, always start at one, or reset only in one direction.

Across the whole component file, the oracles caught 153 of 183 changes. The other 30 cover validator declarations and null returns (28), clearing a failure when its record is missing, and scanning more rows for a filtered retry. This run only mutated the component file. The [Quint model](timers.qnt) also passed 1,000 simulated traces of the fresh-snapshot case, up to 32 steps each. That simulation doesn't check the TypeScript.
