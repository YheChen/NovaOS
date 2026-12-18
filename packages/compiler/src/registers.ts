/**
 * Register allocation for IR temporaries.
 *
 * Code generation treated the register file as scratch: every temporary lived
 * in a stack slot, so `a + b` became load, load, add, store - four
 * instructions and three memory accesses to add two numbers that were very
 * likely already in registers.
 *
 * This hands out real registers using the same liveness and interference
 * machinery the stack-slot allocator uses; only the resource being coloured
 * changes, and the number of colours is now finite. A temporary that cannot
 * get one spills to a stack slot and is generated exactly as before, so the
 * fallback is the path that was already proven correct.
 *
 * Two registers are held back as scratch. Spilled values have to be reloaded
 * somewhere, and several lowerings (a 32-bit constant, indexing an array) need
 * a working register or two of their own.
 */
import type { IRFunction, IRValueId } from './ir';
import { buildInterferenceGraph } from './slots';

/** R0 and R1 are scratch; temporaries are handed R2-R7. */
export const FIRST_ALLOCATABLE = 2;
export const LAST_ALLOCATABLE = 7;
export const SCRATCH_A = 0;
export const SCRATCH_B = 1;

const ALLOCATABLE: number[] = [];
for (let r = FIRST_ALLOCATABLE; r <= LAST_ALLOCATABLE; r += 1) ALLOCATABLE.push(r);

export interface RegisterAllocation {
  /** Physical register per temporary, or -1 when it lives in memory. */
  readonly regOf: readonly number[];
  /** Stack slot per spilled temporary, or -1 when it lives in a register. */
  readonly slotOf: readonly number[];
  /** Distinct stack slots the spilled temporaries occupy. */
  readonly slotCount: number;
  /** How many temporaries got a register, and how many did not. */
  readonly inRegisters: number;
  readonly spilled: number;
}

/**
 * Assign each temporary of `fn` a register where one is available, and a stack
 * slot where it is not.
 */
export function allocateRegisters(fn: IRFunction): RegisterAllocation {
  const { interference, referenced, liveAcrossCall } = buildInterferenceGraph(fn);

  const size = Math.max(fn.tempCount, 0);
  const regOf: number[] = new Array<number>(size).fill(-1);
  const slotOf: number[] = new Array<number>(size).fill(-1);
  const grow = (target: number[], index: number): void => {
    while (target.length <= index) target.push(-1);
  };

  const degree = (value: IRValueId): number => interference.get(value)?.size ?? 0;
  const mostConstrainedFirst = (a: IRValueId, b: IRValueId): number =>
    degree(b) - degree(a) || a - b;

  /*
   * A value that has to survive a call cannot live in a register, because the
   * callee is free to use every one of them. Those go straight to memory
   * rather than competing for a colour they could not keep.
   */
  const candidates = [...referenced].filter((v) => !liveAcrossCall.has(v));
  candidates.sort(mostConstrainedFirst);

  for (const value of candidates) {
    const taken = new Set<number>();
    for (const neighbour of interference.get(value) ?? []) {
      grow(regOf, neighbour);
      const assigned = regOf[neighbour];
      if (assigned !== undefined && assigned >= 0) taken.add(assigned);
    }
    const free = ALLOCATABLE.find((r) => !taken.has(r));
    if (free === undefined) continue; // Out of colours: this one spills.
    grow(regOf, value);
    regOf[value] = free;
  }

  // Everything that did not get a register shares stack slots on the same
  // terms as before: two spilled values may share a slot unless they overlap.
  const spilledValues = [...referenced].filter((v) => {
    grow(regOf, v);
    return (regOf[v] ?? -1) < 0;
  });
  spilledValues.sort(mostConstrainedFirst);

  let slotCount = 0;
  for (const value of spilledValues) {
    const taken = new Set<number>();
    for (const neighbour of interference.get(value) ?? []) {
      grow(slotOf, neighbour);
      const assigned = slotOf[neighbour];
      if (assigned !== undefined && assigned >= 0) taken.add(assigned);
    }
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    grow(slotOf, value);
    slotOf[value] = slot;
    slotCount = Math.max(slotCount, slot + 1);
  }

  return {
    regOf,
    slotOf,
    slotCount,
    inRegisters: referenced.size - spilledValues.length,
    spilled: spilledValues.length,
  };
}
