/**
 * The concurrent programs worth checking: the ones whose correctness is not
 * obvious by reading them.
 *
 * Each is a `ModelProgram` the checker can explore exhaustively, so the claims
 * they make - a lock really does exclude, an unlocked counter really does lose
 * updates, taking two locks in opposite orders really does deadlock - are
 * decided rather than demonstrated once.
 */
import type { Invariant, ModelAction, ModelProgram, ModelThread } from './model-checker';

// ---------------------------------------------------------------------------
// A shared counter, incremented with and without a lock.
// ---------------------------------------------------------------------------

export interface CounterState {
  readonly counter: number;
  /** Each thread's private register, mid-increment. */
  readonly registers: readonly number[];
  readonly lockOwner: number | null;
  /** How many threads are inside the critical section right now. */
  readonly inCritical: number;
  /** How many threads have run to completion. */
  readonly completed: number;
}

export interface CounterConfig {
  readonly threads: number;
  readonly incrementsPerThread: number;
  readonly useLock: boolean;
}

const withRegister = (state: CounterState, thread: number, value: number): CounterState => {
  const registers = [...state.registers];
  registers[thread] = value;
  return { ...state, registers };
};

/**
 * `counter = counter + 1`, spelled out as the three steps it really is.
 *
 * Read and write both touch the counter, so the checker may interleave them
 * with another thread's read and write. `add` is private arithmetic on a
 * register and touches nothing, which is exactly why it can be reordered
 * freely - and why the reduction is worth having.
 */
function incrementActions(thread: number, useLock: boolean): ModelAction<CounterState>[] {
  const lock: ModelAction<CounterState> = {
    label: 'lock',
    touches: ['lock'],
    enabled: (s) => s.lockOwner === null,
    apply: (s) => ({ ...s, lockOwner: thread, inCritical: s.inCritical + 1 }),
  };
  const read: ModelAction<CounterState> = {
    label: 'read',
    touches: ['counter'],
    apply: (s) => withRegister(s, thread, s.counter),
  };
  const add: ModelAction<CounterState> = {
    label: 'add',
    touches: [],
    apply: (s) => withRegister(s, thread, (s.registers[thread] ?? 0) + 1),
  };
  const write: ModelAction<CounterState> = {
    label: 'write',
    touches: ['counter'],
    apply: (s) => ({ ...s, counter: s.registers[thread] ?? 0 }),
  };
  const unlock: ModelAction<CounterState> = {
    label: 'unlock',
    touches: ['lock'],
    apply: (s) => ({ ...s, lockOwner: null, inCritical: s.inCritical - 1 }),
  };

  return useLock ? [lock, read, add, write, unlock] : [read, add, write];
}

const finish = (): ModelAction<CounterState> => ({
  label: 'done',
  touches: [],
  apply: (s) => ({ ...s, completed: s.completed + 1 }),
});

export function counterModel(config: CounterConfig): ModelProgram<CounterState> {
  const threads: ModelThread<CounterState>[] = [];
  for (let t = 0; t < config.threads; t += 1) {
    const actions: ModelAction<CounterState>[] = [];
    for (let i = 0; i < config.incrementsPerThread; i += 1) {
      actions.push(...incrementActions(t, config.useLock));
    }
    actions.push(finish());
    threads.push({ name: `T${t}`, actions });
  }

  return {
    initial: {
      counter: 0,
      registers: new Array<number>(config.threads).fill(0),
      lockOwner: null,
      inCritical: 0,
      completed: 0,
    },
    threads,
    key: (s) =>
      `${s.counter}|${s.registers.join(',')}|${s.lockOwner ?? '-'}|${s.inCritical}|${s.completed}`,
  };
}

/** At most one thread may be inside the critical section at a time. */
export const mutualExclusion: Invariant<CounterState> = {
  name: 'mutual exclusion',
  holds: (s) => s.inCritical <= 1,
};

/**
 * Once every thread has finished, the counter must equal the number of
 * increments that were attempted. Nothing is claimed before that: mid-run the
 * counter is legitimately behind.
 */
export function noLostUpdates(config: CounterConfig): Invariant<CounterState> {
  const expected = config.threads * config.incrementsPerThread;
  return {
    name: 'no lost updates',
    holds: (s) => s.completed < config.threads || s.counter === expected,
  };
}

// ---------------------------------------------------------------------------
// Two locks, taken in opposite orders.
// ---------------------------------------------------------------------------

export interface TwoLockState {
  readonly x: number | null;
  readonly y: number | null;
}

const take = (name: 'x' | 'y', thread: number): ModelAction<TwoLockState> => ({
  label: `lock ${name}`,
  touches: [name],
  enabled: (s) => s[name] === null,
  apply: (s) => ({ ...s, [name]: thread }),
});

const give = (name: 'x' | 'y'): ModelAction<TwoLockState> => ({
  label: `unlock ${name}`,
  touches: [name],
  apply: (s) => ({ ...s, [name]: null }),
});

/**
 * The textbook deadlock: one thread takes x then y, the other takes y then x.
 * With `sameOrder`, both take x then y, and it cannot deadlock.
 */
export function twoLockModel(sameOrder: boolean): ModelProgram<TwoLockState> {
  const first: ModelThread<TwoLockState> = {
    name: 'A',
    actions: [take('x', 0), take('y', 0), give('y'), give('x')],
  };
  const second: ModelThread<TwoLockState> = sameOrder
    ? { name: 'B', actions: [take('x', 1), take('y', 1), give('y'), give('x')] }
    : { name: 'B', actions: [take('y', 1), take('x', 1), give('x'), give('y')] };

  return {
    initial: { x: null, y: null },
    threads: [first, second],
    key: (s) => `${s.x ?? '-'}|${s.y ?? '-'}`,
  };
}

// ---------------------------------------------------------------------------
// A counting semaphore.
// ---------------------------------------------------------------------------

export interface SemaphoreState {
  readonly available: number;
  readonly held: number;
}

/** `threads` contenders, each acquiring and releasing `rounds` times. */
export function semaphoreModel(
  threads: number,
  permits: number,
  rounds = 1,
): ModelProgram<SemaphoreState> {
  const acquire: ModelAction<SemaphoreState> = {
    label: 'acquire',
    touches: ['semaphore'],
    enabled: (s) => s.available > 0,
    apply: (s) => ({ available: s.available - 1, held: s.held + 1 }),
  };
  const release: ModelAction<SemaphoreState> = {
    label: 'release',
    touches: ['semaphore'],
    apply: (s) => ({ available: s.available + 1, held: s.held - 1 }),
  };

  const built: ModelThread<SemaphoreState>[] = [];
  for (let t = 0; t < threads; t += 1) {
    const actions: ModelAction<SemaphoreState>[] = [];
    for (let i = 0; i < rounds; i += 1) actions.push(acquire, release);
    built.push({ name: `T${t}`, actions });
  }

  return {
    initial: { available: permits, held: 0 },
    threads: built,
    key: (s) => `${s.available}|${s.held}`,
  };
}

/** The number of permit holders never exceeds the permit count. */
export function permitBound(permits: number): Invariant<SemaphoreState> {
  return {
    name: `at most ${permits} permit holder${permits === 1 ? '' : 's'}`,
    holds: (s) => s.held <= permits && s.available >= 0,
  };
}
