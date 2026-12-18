import { describe, it, expect } from 'vitest';
import { checkModel, formatSchedule } from './model-checker';
import {
  counterModel,
  mutualExclusion,
  noLostUpdates,
  permitBound,
  semaphoreModel,
  twoLockModel,
  type CounterState,
} from './models';
import type { ModelProgram } from './model-checker';

const withInvariants = <S>(
  program: ModelProgram<S>,
  invariants: ModelProgram<S>['invariants'],
): ModelProgram<S> => ({ ...program, invariants });

describe('mutual exclusion', () => {
  it('holds on every interleaving of a locked counter', () => {
    const config = { threads: 2, incrementsPerThread: 2, useLock: true };
    const result = checkModel(withInvariants(counterModel(config), [mutualExclusion]));

    expect(result.violation).toBeNull();
    expect(result.ok).toBe(true);
    // A proof is only a proof if the search actually finished.
    expect(result.exhausted).toBe(true);
    expect(result.statesExplored).toBeGreaterThan(1);
  });

  it('holds for three threads too', () => {
    const config = { threads: 3, incrementsPerThread: 1, useLock: true };
    const result = checkModel(withInvariants(counterModel(config), [mutualExclusion]));
    expect(result.ok).toBe(true);
  });
});

describe('lost updates', () => {
  it('finds a schedule that loses an increment when there is no lock', () => {
    const config = { threads: 2, incrementsPerThread: 1, useLock: false };
    const result = checkModel(withInvariants(counterModel(config), [noLostUpdates(config)]));

    expect(result.ok).toBe(false);
    expect(result.violation?.kind).toBe('invariant');
    expect(result.violation?.name).toBe('no lost updates');

    // The counterexample must be a real schedule, not an empty one.
    const schedule = result.violation?.schedule ?? [];
    expect(schedule.length).toBeGreaterThan(0);

    // Replaying it must actually reproduce the violation: a counterexample you
    // cannot replay is not evidence of anything.
    const program = counterModel(config);
    let state = program.initial;
    const pcs = program.threads.map(() => 0);
    for (const step of schedule) {
      const action = program.threads[step.thread]?.actions[pcs[step.thread] ?? 0];
      expect(action?.label).toBe(step.action);
      if (!action) break;
      state = action.apply(state);
      pcs[step.thread] = (pcs[step.thread] ?? 0) + 1;
    }
    const final = state as CounterState;
    expect(final.completed).toBe(config.threads);
    expect(final.counter).toBeLessThan(config.threads * config.incrementsPerThread);
  });

  it('never loses one when the increment is locked', () => {
    const config = { threads: 2, incrementsPerThread: 2, useLock: true };
    const result = checkModel(
      withInvariants(counterModel(config), [mutualExclusion, noLostUpdates(config)]),
    );
    expect(result.ok).toBe(true);
    expect(result.exhausted).toBe(true);
  });
});

describe('deadlock', () => {
  it('finds the schedule where two locks are taken in opposite orders', () => {
    const result = checkModel(twoLockModel(false));

    expect(result.ok).toBe(false);
    expect(result.violation?.kind).toBe('deadlock');
    expect(result.violation?.message).toContain('Deadlock');

    // A deadlock needs both threads to have taken their first lock.
    const schedule = result.violation?.schedule ?? [];
    expect(schedule.map((s) => s.action)).toContain('lock x');
    expect(schedule.map((s) => s.action)).toContain('lock y');
  });

  it('proves there is none when both take the locks in the same order', () => {
    const result = checkModel(twoLockModel(true));
    expect(result.ok).toBe(true);
    expect(result.violation).toBeNull();
    expect(result.terminalStates).toBeGreaterThan(0);
  });
});

describe('semaphore permits', () => {
  it('proves the permit count is never exceeded', () => {
    const result = checkModel(withInvariants(semaphoreModel(4, 2, 2), [permitBound(2)]));
    expect(result.ok).toBe(true);
    expect(result.exhausted).toBe(true);
  });

  it('proves a one-permit semaphore excludes, like a mutex', () => {
    const result = checkModel(withInvariants(semaphoreModel(3, 1, 2), [permitBound(1)]));
    expect(result.ok).toBe(true);
  });
});

describe('partial-order reduction', () => {
  /*
   * The reduction is the part most likely to be subtly wrong: prune one
   * interleaving too many and the checker starts reporting proofs it has not
   * earned. These compare it against the full search on the same models.
   */
  const cases: Array<
    [string, () => ReturnType<typeof checkModel>, () => ReturnType<typeof checkModel>]
  > = [
    [
      'locked counter',
      () =>
        checkModel(
          withInvariants(counterModel({ threads: 2, incrementsPerThread: 2, useLock: true }), [
            mutualExclusion,
          ]),
        ),
      () =>
        checkModel(
          withInvariants(counterModel({ threads: 2, incrementsPerThread: 2, useLock: true }), [
            mutualExclusion,
          ]),
          { partialOrderReduction: false },
        ),
    ],
    [
      'racy counter',
      () => {
        const config = { threads: 2, incrementsPerThread: 1, useLock: false };
        return checkModel(withInvariants(counterModel(config), [noLostUpdates(config)]));
      },
      () => {
        const config = { threads: 2, incrementsPerThread: 1, useLock: false };
        return checkModel(withInvariants(counterModel(config), [noLostUpdates(config)]), {
          partialOrderReduction: false,
        });
      },
    ],
    [
      'deadlocking locks',
      () => checkModel(twoLockModel(false)),
      () => checkModel(twoLockModel(false), { partialOrderReduction: false }),
    ],
    [
      'ordered locks',
      () => checkModel(twoLockModel(true)),
      () => checkModel(twoLockModel(true), { partialOrderReduction: false }),
    ],
    [
      'semaphore',
      () => checkModel(withInvariants(semaphoreModel(3, 2, 1), [permitBound(2)])),
      () =>
        checkModel(withInvariants(semaphoreModel(3, 2, 1), [permitBound(2)]), {
          partialOrderReduction: false,
        }),
    ],
  ];

  for (const [name, reduced, full] of cases) {
    it(`reaches the same verdict as the full search on the ${name}`, () => {
      const a = reduced();
      const b = full();
      expect(a.ok).toBe(b.ok);
      expect(a.violation?.kind ?? null).toBe(b.violation?.kind ?? null);
      expect(a.violation?.name ?? null).toBe(b.violation?.name ?? null);
    });
  }

  it('explores fewer states than the full search when actions are independent', () => {
    // `add` is private arithmetic, so it commutes with everything.
    const config = { threads: 3, incrementsPerThread: 1, useLock: true };
    const program = withInvariants(counterModel(config), [mutualExclusion]);
    const reduced = checkModel(program);
    const full = checkModel(program, { partialOrderReduction: false });

    expect(reduced.ok).toBe(true);
    expect(full.ok).toBe(true);
    expect(reduced.statesExplored).toBeLessThan(full.statesExplored);
  });
});

describe('search bounds', () => {
  it('refuses to call a truncated search a proof', () => {
    const config = { threads: 3, incrementsPerThread: 3, useLock: false };
    const result = checkModel(withInvariants(counterModel(config), [mutualExclusion]), {
      maxStates: 50,
    });

    // It found no violation, but it did not finish, so it is not ok.
    expect(result.exhausted).toBe(false);
    expect(result.ok).toBe(false);
  });
});

describe('formatSchedule', () => {
  it('numbers the steps and names the thread', () => {
    const result = checkModel(twoLockModel(false));
    const text = formatSchedule(result.violation?.schedule ?? []);
    expect(text).toMatch(/^\s*1\. [AB]: lock [xy]$/m);
  });
});
