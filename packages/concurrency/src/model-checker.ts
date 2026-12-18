/**
 * An explicit-state model checker for small concurrent programs.
 *
 * The race demo picks one interleaving with a seeded PRNG and shows you what
 * happened. That is enough to witness a race, but it is not enough to conclude
 * anything: a run that comes out right proves only that this schedule was
 * lucky. A lock that is wrong one time in a thousand looks correct all day.
 *
 * This explores every interleaving instead, and reports one of two things: the
 * property holds on all of them, or here is the exact schedule that breaks it.
 *
 * Three things keep the search finite and fast:
 *
 *   - Programs are bounded. Each thread is a fixed list of atomic actions, so
 *     the state space is finite by construction.
 *   - States are deduplicated. Two interleavings that arrive at the same state
 *     have the same future, so the second one is not explored again.
 *   - Independent actions are not reordered. If two threads' next actions touch
 *     no common resource, running them in either order reaches the same state,
 *     so only one order is explored. This is partial-order reduction, and it is
 *     where most of the saving comes from.
 */

/** One atomic step of a thread. */
export interface ModelAction<S> {
  readonly label: string;
  /**
   * The shared resources this action reads or writes.
   *
   * Two actions are independent when these sets are disjoint, which is what
   * licenses the reduction. An action that touches nothing is private to its
   * thread. Name a resource here whenever leaving it out would be a lie - an
   * action that reads the counter must say so even if it only reads.
   */
  readonly touches: readonly string[];
  /** Whether the action can run now. A blocked action (a held lock) returns false. */
  readonly enabled?: (state: S) => boolean;
  /** Produce the next state. Must not mutate `state`. */
  readonly apply: (state: S) => S;
}

export interface ModelThread<S> {
  readonly name: string;
  readonly actions: readonly ModelAction<S>[];
}

export interface Invariant<S> {
  readonly name: string;
  /** Must hold in every reachable state. */
  readonly holds: (state: S) => boolean;
}

export interface ModelProgram<S> {
  readonly initial: S;
  readonly threads: readonly ModelThread<S>[];
  /**
   * A canonical string for a state. Two states with the same key must have the
   * same future, so everything that affects behaviour belongs in it.
   */
  readonly key: (state: S) => string;
  readonly invariants?: readonly Invariant<S>[];
}

export interface ScheduleStep {
  readonly thread: number;
  readonly threadName: string;
  readonly action: string;
}

export type ViolationKind = 'invariant' | 'deadlock';

export interface Violation {
  readonly kind: ViolationKind;
  /** The invariant's name, or `deadlock`. */
  readonly name: string;
  readonly message: string;
  /** The exact sequence of steps that reaches the violation, from the start. */
  readonly schedule: readonly ScheduleStep[];
}

export interface CheckOptions {
  /** Stop after this many distinct states. Defaults to 200_000. */
  readonly maxStates?: number;
  /** Turn partial-order reduction off, to measure it or to cross-check it. */
  readonly partialOrderReduction?: boolean;
}

export interface CheckResult {
  /** True when every reachable state satisfied every property. */
  readonly ok: boolean;
  /** Distinct states visited. */
  readonly statesExplored: number;
  /** Transitions taken. */
  readonly transitions: number;
  /** Complete runs in which every thread finished. */
  readonly terminalStates: number;
  /** The first violation found, or null. */
  readonly violation: Violation | null;
  /**
   * False when the search stopped at `maxStates` rather than running out of
   * states. A result that is not exhausted proves nothing about the states it
   * never reached, so it is never reported as a proof.
   */
  readonly exhausted: boolean;
}

interface Frame {
  readonly pcs: readonly number[];
  readonly schedule: readonly ScheduleStep[];
}

/** Do two actions touch a common resource? */
function conflicts<S>(a: ModelAction<S>, b: ModelAction<S>): boolean {
  for (const resource of a.touches) {
    if (b.touches.includes(resource)) return true;
  }
  return false;
}

export function checkModel<S>(program: ModelProgram<S>, options: CheckOptions = {}): CheckResult {
  const maxStates = options.maxStates ?? 200_000;
  const usePor = options.partialOrderReduction ?? true;
  const threads = program.threads;
  const invariants = program.invariants ?? [];

  const pending = (pcs: readonly number[], t: number): ModelAction<S> | null => {
    const thread = threads[t];
    if (!thread) return null;
    const pc = pcs[t] ?? 0;
    return pc < thread.actions.length ? (thread.actions[pc] ?? null) : null;
  };

  const isEnabled = (action: ModelAction<S>, state: S): boolean =>
    action.enabled ? action.enabled(state) : true;

  /**
   * A persistent set: a subset of the enabled threads that is safe to explore
   * on its own, because nothing outside it can interfere with anything inside.
   *
   * It starts with one enabled thread and closes over conflicts. The closure
   * deliberately considers threads whose next action is *blocked* as well as
   * runnable ones: a blocked action still competes for the resource it is
   * waiting on, and ignoring it would let the search miss the interleaving
   * that unblocks it.
   *
   * It needs no state of its own - which resources an action touches is a
   * static property of the action, not of where the program has got to.
   */
  const persistentSet = (pcs: readonly number[], enabled: number[]): number[] => {
    const first = enabled[0];
    if (!usePor || enabled.length <= 1 || first === undefined) return enabled;

    const chosen = new Set<number>([first]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of [...chosen]) {
        const action = pending(pcs, t);
        if (!action) continue;
        for (let other = 0; other < threads.length; other += 1) {
          if (chosen.has(other)) continue;
          const otherAction = pending(pcs, other);
          if (!otherAction) continue;
          if (conflicts(action, otherAction)) {
            chosen.add(other);
            changed = true;
          }
        }
      }
    }

    // Only runnable threads can actually be explored. If the closure pulled in
    // nothing runnable beyond the seed, fall back to the full enabled set
    // rather than risk pruning a reachable interleaving.
    const runnable = enabled.filter((t) => chosen.has(t));
    return runnable.length > 0 ? runnable : enabled;
  };

  const visited = new Set<string>();
  let statesExplored = 0;
  let transitions = 0;
  let terminalStates = 0;
  let violation: Violation | null = null;
  let exhausted = true;

  /** Depth-first, iterative, so a deep model cannot blow the JS stack. */
  const stack: Array<{ frame: Frame; state: S }> = [
    { frame: { pcs: threads.map(() => 0), schedule: [] }, state: program.initial },
  ];

  while (stack.length > 0) {
    const top = stack.pop();
    if (!top) break;
    const { frame, state } = top;

    const stateKey = `${frame.pcs.join(',')}|${program.key(state)}`;
    if (visited.has(stateKey)) continue;
    visited.add(stateKey);
    statesExplored += 1;

    if (statesExplored > maxStates) {
      exhausted = false;
      break;
    }

    for (const invariant of invariants) {
      if (!invariant.holds(state)) {
        violation = {
          kind: 'invariant',
          name: invariant.name,
          message: `Invariant "${invariant.name}" does not hold after ${frame.schedule.length} steps.`,
          schedule: frame.schedule,
        };
        break;
      }
    }
    if (violation) break;

    const enabled: number[] = [];
    let anyPending = false;
    for (let t = 0; t < threads.length; t += 1) {
      const action = pending(frame.pcs, t);
      if (!action) continue;
      anyPending = true;
      if (isEnabled(action, state)) enabled.push(t);
    }

    if (!anyPending) {
      terminalStates += 1;
      continue;
    }

    if (enabled.length === 0) {
      // Something is still to do and nothing can do it.
      const stuck = threads
        .map((thread, t) => ({ thread, action: pending(frame.pcs, t) }))
        .filter((entry) => entry.action !== null)
        .map((entry) => `${entry.thread.name} at ${entry.action?.label}`)
        .join(', ');
      violation = {
        kind: 'deadlock',
        name: 'deadlock',
        message: `Deadlock after ${frame.schedule.length} steps: ${stuck}.`,
        schedule: frame.schedule,
      };
      break;
    }

    const toExplore = persistentSet(frame.pcs, enabled);
    // Pushed in reverse so the lowest-numbered thread is explored first, which
    // makes the counterexample the search reports stable run to run.
    for (let i = toExplore.length - 1; i >= 0; i -= 1) {
      const t = toExplore[i];
      if (t === undefined) continue;
      const action = pending(frame.pcs, t);
      const thread = threads[t];
      if (!action || !thread) continue;

      const nextPcs = [...frame.pcs];
      nextPcs[t] = (nextPcs[t] ?? 0) + 1;
      transitions += 1;
      stack.push({
        frame: {
          pcs: nextPcs,
          schedule: [
            ...frame.schedule,
            { thread: t, threadName: thread.name, action: action.label },
          ],
        },
        state: action.apply(state),
      });
    }
  }

  return {
    ok: violation === null && exhausted,
    statesExplored,
    transitions,
    terminalStates,
    violation,
    exhausted,
  };
}

/** Render a counterexample schedule as numbered lines, for a report or a test. */
export function formatSchedule(schedule: readonly ScheduleStep[]): string {
  return schedule
    .map((step, i) => `${String(i + 1).padStart(3)}. ${step.threadName}: ${step.action}`)
    .join('\n');
}
