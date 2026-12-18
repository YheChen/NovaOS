/**
 * Run the concurrency model checker over every model and report what it
 * decided.
 *
 * For each one it runs the search twice - once with partial-order reduction
 * and once without - so the saving is visible and the two can be seen to
 * agree. A reduction that changed a verdict would show up here immediately.
 *
 * Run with `pnpm check:concurrency`. Exits non-zero if the reduced and full
 * searches ever disagree, which would mean the reduction is unsound.
 */
import {
  checkModel,
  formatSchedule,
  type ModelProgram,
} from '../packages/concurrency/src/model-checker';
import {
  counterModel,
  mutualExclusion,
  noLostUpdates,
  permitBound,
  semaphoreModel,
  twoLockModel,
} from '../packages/concurrency/src/models';

interface Case {
  readonly name: string;
  // Each model carries its own state type; the runner only needs to check it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly program: ModelProgram<any>;
}

function lockedCounter(threads: number, increments: number): Case {
  const config = { threads, incrementsPerThread: increments, useLock: true };
  return {
    name: `locked counter, ${threads} threads x ${increments}`,
    program: { ...counterModel(config), invariants: [mutualExclusion, noLostUpdates(config)] },
  };
}

function racyCounter(threads: number, increments: number): Case {
  const config = { threads, incrementsPerThread: increments, useLock: false };
  return {
    name: `unlocked counter, ${threads} threads x ${increments}`,
    program: { ...counterModel(config), invariants: [noLostUpdates(config)] },
  };
}

const CASES: Case[] = [
  lockedCounter(2, 1),
  lockedCounter(2, 2),
  lockedCounter(3, 1),
  racyCounter(2, 1),
  racyCounter(3, 1),
  { name: 'two locks, opposite order', program: twoLockModel(false) },
  { name: 'two locks, same order', program: twoLockModel(true) },
  {
    name: 'semaphore, 4 threads / 2 permits',
    program: { ...semaphoreModel(4, 2, 2), invariants: [permitBound(2)] },
  },
  {
    name: 'semaphore, 3 threads / 1 permit',
    program: { ...semaphoreModel(3, 1, 2), invariants: [permitBound(1)] },
  },
];

function main(): void {
  const width = Math.max(...CASES.map((c) => c.name.length), 'model'.length);
  const header = `${'model'.padEnd(width)}  ${'full'.padStart(8)}  ${'reduced'.padStart(8)}  ${'saved'.padStart(6)}  verdict`;
  console.log(header);
  console.log('-'.repeat(header.length + 8));

  let disagreements = 0;
  const counterexamples: string[] = [];

  for (const testCase of CASES) {
    const reduced = checkModel(testCase.program);
    const full = checkModel(testCase.program, { partialOrderReduction: false });

    const agree =
      reduced.ok === full.ok &&
      (reduced.violation?.kind ?? null) === (full.violation?.kind ?? null);
    if (!agree) disagreements += 1;

    const saved =
      full.statesExplored > 0
        ? `${Math.round(100 * (1 - reduced.statesExplored / full.statesExplored))}%`
        : '-';
    const verdict = reduced.ok
      ? 'holds on every interleaving'
      : `${reduced.violation?.kind ?? 'unknown'}: ${reduced.violation?.name ?? ''}`;

    console.log(
      `${testCase.name.padEnd(width)}  ${String(full.statesExplored).padStart(8)}  ${String(
        reduced.statesExplored,
      ).padStart(
        8,
      )}  ${saved.padStart(6)}  ${verdict}${agree ? '' : '  << DISAGREES WITH FULL SEARCH'}`,
    );

    if (reduced.violation) {
      counterexamples.push(
        `${testCase.name}\n  ${reduced.violation.message}\n${formatSchedule(
          reduced.violation.schedule,
        )
          .split('\n')
          .map((l) => `  ${l}`)
          .join('\n')}`,
      );
    }
  }

  if (counterexamples.length > 0) {
    console.log('\nCounterexamples');
    console.log('='.repeat(header.length + 8));
    for (const text of counterexamples) console.log(`\n${text}`);
  }

  if (disagreements > 0) {
    console.error(
      `\n${disagreements} model(s) where the reduced search disagreed with the full one.`,
    );
    process.exit(1);
  }
}

main();
