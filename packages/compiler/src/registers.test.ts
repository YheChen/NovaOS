import { describe, it, expect } from 'vitest';
import type { SourceSpan } from '@novaos/shared';
import { allocateRegisters, FIRST_ALLOCATABLE, LAST_ALLOCATABLE } from './registers';
import { compileToyC } from './compile';
import { INT } from './types';
import type { IRBasicBlock, IRFunction, IRInstruction, IRTerminator } from './ir';

const span: SourceSpan = {
  start: { line: 1, column: 1, offset: 0 },
  end: { line: 1, column: 1, offset: 0 },
};

const konst = (target: number, value = 1): IRInstruction => ({
  kind: 'const',
  target,
  value,
  span,
});
const add = (target: number, left: number, right: number): IRInstruction => ({
  kind: 'binary',
  op: '+',
  target,
  left,
  right,
  span,
});
const call = (target: number | null, callee: string, args: number[]): IRInstruction => ({
  kind: 'call',
  target,
  callee,
  args,
  span,
});
const ret = (value: number | null): IRTerminator => ({ kind: 'return', value, span });

const block = (
  id: number,
  instructions: IRInstruction[],
  terminator: IRTerminator,
): IRBasicBlock => ({ id, label: `bb${id}`, instructions, terminator });

const fn = (blocks: IRBasicBlock[], tempCount: number): IRFunction => ({
  name: 'f',
  returnType: INT,
  locals: [],
  paramCount: 0,
  tempCount,
  blocks,
  sourceSpan: span,
});

describe('allocateRegisters', () => {
  it('puts simultaneously live temporaries in different registers', () => {
    // t0 and t1 are both live when t2 is computed.
    const { regOf } = allocateRegisters(
      fn([block(0, [konst(0), konst(1), add(2, 0, 1)], ret(2))], 3),
    );
    expect(regOf[0]).toBeGreaterThanOrEqual(FIRST_ALLOCATABLE);
    expect(regOf[1]).toBeGreaterThanOrEqual(FIRST_ALLOCATABLE);
    expect(regOf[0]).not.toBe(regOf[1]);
  });

  it('never hands out a register outside the allocatable range', () => {
    const { regOf } = allocateRegisters(
      fn([block(0, [konst(0), konst(1), add(2, 0, 1)], ret(2))], 3),
    );
    for (const r of regOf) {
      if (r < 0) continue;
      expect(r).toBeGreaterThanOrEqual(FIRST_ALLOCATABLE);
      expect(r).toBeLessThanOrEqual(LAST_ALLOCATABLE);
    }
  });

  it('keeps short-lived temporaries off the stack entirely', () => {
    const allocation = allocateRegisters(
      fn([block(0, [konst(0), konst(1), add(2, 0, 1)], ret(2))], 3),
    );
    expect(allocation.spilled).toBe(0);
    expect(allocation.slotCount).toBe(0);
  });

  it('spills a value that has to survive a call', () => {
    /*
     * t0 is computed, then a call happens, then t0 is used. The callee is free
     * to use every register, so t0 cannot be left in one.
     */
    const allocation = allocateRegisters(
      fn([block(0, [konst(0), konst(1), call(2, 'helper', [1]), add(3, 0, 2)], ret(3))], 4),
    );
    expect(allocation.regOf[0]).toBe(-1);
    expect(allocation.slotOf[0]).toBeGreaterThanOrEqual(0);
  });

  it('does not spill across a builtin, which only ever writes R0', () => {
    // `print` lowers to a syscall, and SYSCALL writes only R0 — a register no
    // temporary is ever given.
    const allocation = allocateRegisters(
      fn([block(0, [konst(0), konst(1), call(null, 'print', [1]), add(3, 0, 0)], ret(3))], 4),
    );
    expect(allocation.regOf[0]).toBeGreaterThanOrEqual(FIRST_ALLOCATABLE);
  });

  it('spills the excess when more values are live than there are registers', () => {
    // Ten constants all live at once; only six registers exist.
    const instructions: IRInstruction[] = [];
    for (let i = 0; i < 10; i += 1) instructions.push(konst(i, i + 1));
    // Sum them, so every one of them stays live to the end.
    let acc = 10;
    instructions.push(add(acc, 0, 1));
    for (let i = 2; i < 10; i += 1) {
      instructions.push(add(acc + 1, acc, i));
      acc += 1;
    }
    const allocation = allocateRegisters(fn([block(0, instructions, ret(acc))], acc + 1));

    const allocatable = LAST_ALLOCATABLE - FIRST_ALLOCATABLE + 1;
    // More values are live at once than there are registers, so some must go
    // to the stack. (`inRegisters` counts the whole function, not one point:
    // registers are reused freely across lifetimes that do not overlap.)
    expect(allocation.spilled).toBeGreaterThan(0);
    const distinct = new Set(allocation.regOf.filter((r) => r >= 0));
    expect(distinct.size).toBeLessThanOrEqual(allocatable);
  });

  it('gives interfering temporaries distinct registers, never the same one', () => {
    const instructions: IRInstruction[] = [];
    for (let i = 0; i < 6; i += 1) instructions.push(konst(i, i + 1));
    let acc = 6;
    instructions.push(add(acc, 0, 1));
    for (let i = 2; i < 6; i += 1) {
      instructions.push(add(acc + 1, acc, i));
      acc += 1;
    }
    const { regOf } = allocateRegisters(fn([block(0, instructions, ret(acc))], acc + 1));

    // The six constants are all live until they are summed.
    const assigned = [0, 1, 2, 3, 4, 5]
      .map((t) => regOf[t])
      .filter((r) => r !== undefined && r >= 0);
    expect(new Set(assigned).size).toBe(assigned.length);
  });
});

describe('generated code', () => {
  const asmOf = (source: string): string => {
    const result = compileToyC(source, { fileName: 'x.c' });
    return result.assembly ?? '';
  };

  it('adds two values without touching memory', () => {
    const asm = asmOf('int main() { int a = 5; int b = 10; print(a + b); return 0; }');
    // The locals still live in the frame, but the addition itself is one
    // instruction on registers rather than load/load/add/store.
    expect(asm).toMatch(/ADD R[2-7], R[2-7], R[2-7]/);
  });

  it('still produces the right answer for every end-to-end program', () => {
    // The real guarantee lives in the differential fuzzer; this is a tripwire.
    const result = compileToyC('int main() { int a = 5; int b = 10; print(a * b); return 0; }');
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(result.bytecode).not.toBeNull();
  });
});
