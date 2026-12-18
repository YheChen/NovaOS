import { describe, it, expect } from 'vitest';
import { createRegisterFile } from '@novaos/cpu';
import { compileToyC } from '@novaos/compiler';
import { evaluateExpression } from './watch';
import { createDebugger } from './controller';
import type { DebugProgram } from './types';

function programFrom(src: string): DebugProgram {
  const r = compileToyC(src, { fileName: 'p.c' });
  if (!r.success || !r.bytecode || !r.sourceMap) {
    throw new Error(`compile failed: ${r.diagnostics.map((d) => d.message).join('; ')}`);
  }
  const lineMap = r.sourceMap.entries
    .filter((e) => e.sourceLine !== null)
    .map((e) => ({ address: e.bytecodeAddress, line: e.sourceLine as number }));
  return { bytecode: r.bytecode, lineMap };
}

describe('watch expression evaluator (no eval)', () => {
  const regs = (() => {
    const rf = createRegisterFile();
    rf.set('r0', 5);
    rf.set('r1', 10);
    rf.set('sp', 0x1000);
    return rf.snapshot();
  })();
  const ctx = { registers: regs, readWord: (addr: number) => (addr === 0x1000 ? 42 : null) };

  it('reads registers and does arithmetic', () => {
    expect(evaluateExpression('R0 + R1 * 2', ctx)).toEqual({ ok: true, value: 25 });
  });
  it('reads memory', () => {
    expect(evaluateExpression('mem[SP]', ctx)).toEqual({ ok: true, value: 42 });
  });
  it('evaluates comparisons to 0/1', () => {
    expect(evaluateExpression('R0 < R1', ctx)).toEqual({ ok: true, value: 1 });
    expect(evaluateExpression('R0 == 10', ctx)).toEqual({ ok: true, value: 0 });
  });
  it('reports errors instead of throwing', () => {
    expect(evaluateExpression('foo + 1', ctx).ok).toBe(false);
    expect(evaluateExpression('1 / 0', ctx).ok).toBe(false);
    expect(evaluateExpression('mem[999]', ctx).ok).toBe(false);
  });
});

const LINEAR = `int main() {
  int x = 0;
  x = 7;
  print(x);
  return 0;
}
`;

describe('debugger run control + breakpoints', () => {
  it('loads paused at entry and runs to completion', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    expect(dbg.getState()).toBe('loaded');
    const snap = dbg.continueExecution();
    expect(snap.state).toBe('terminated');
    expect(snap.output.trim()).toBe('7');
  });

  it('single-steps instruction by instruction', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    dbg.stepInstruction();
    expect(dbg.getSnapshot().timeline.cursor).toBe(1);
    dbg.stepInstruction();
    expect(dbg.getSnapshot().timeline.cursor).toBe(2);
  });

  it('stops at a line breakpoint before executing that line', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    dbg.addLineBreakpoint(4); // print(x);
    const snap = dbg.continueExecution();
    expect(snap.state).toBe('paused');
    expect(snap.pauseReason).toBe('breakpoint');
    expect(snap.currentLocation?.sourceLine).toBe(4);
    expect(snap.output.trim()).toBe(''); // print not executed yet
    const done = dbg.continueExecution();
    expect(done.output.trim()).toBe('7');
  });

  it('supports an instruction breakpoint at an address', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    const addr = dbg.addressesForLine(4)[0] as number;
    dbg.addInstructionBreakpoint(addr);
    const snap = dbg.continueExecution();
    expect(snap.currentLocation?.address).toBe(addr);
  });

  it('supports a conditional breakpoint', () => {
    // pause at the print line only when SP is below the initial top (always true here)
    const dbg = createDebugger(programFrom(LINEAR));
    dbg.addConditionalBreakpoint(4, 'SP < 100000');
    const snap = dbg.continueExecution();
    expect(snap.state).toBe('paused');
    expect(snap.currentLocation?.sourceLine).toBe(4);
  });

  it('pauses with an exception reason on a fault (divide by zero)', () => {
    const dbg = createDebugger(
      programFrom('int main() { int a = 1; int z = a / 0; print(z); return 0; }'),
    );
    dbg.addExceptionBreakpoint();
    const snap = dbg.continueExecution();
    expect(snap.pauseReason).toBe('exception');
  });

  it('keeps watches available and numeric while paused', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    dbg.addWatch('SP');
    dbg.addWatch('BP - SP');
    dbg.addLineBreakpoint(4);
    const snap = dbg.continueExecution();
    expect(snap.watches.every((w) => w.available)).toBe(true);
  });
});

const CALLS = `int add(int a, int b) {
  return a + b;
}
int main() {
  int x = add(2, 3);
  print(x);
  return 0;
}
`;

describe('stepping into/over and call stack', () => {
  it('step into enters the callee; step over does not', () => {
    const into = createDebugger(programFrom(CALLS));
    const intoBp = into.addLineBreakpoint(5); // int x = add(2, 3);
    into.continueExecution();
    into.removeBreakpoint(intoBp); // positioned; now step purely
    const afterInto = into.stepInto();
    expect(afterInto.callStack.some((f) => f.functionName === 'add')).toBe(true);

    const over = createDebugger(programFrom(CALLS));
    const overBp = over.addLineBreakpoint(5);
    over.continueExecution();
    over.removeBreakpoint(overBp);
    const afterOver = over.stepLine();
    expect(afterOver.currentLocation?.sourceLine).toBe(6); // moved past the call
    expect(afterOver.callStack.some((f) => f.functionName === 'add')).toBe(false);
  });

  it('reconstructs a recursive call stack', () => {
    const FACT = `int fact(int n) {
  if (n <= 1) {
    return 1;
  }
  return n * fact(n - 1);
}
int main() {
  print(fact(5));
  return 0;
}
`;
    const dbg = createDebugger(programFrom(FACT));
    dbg.addLineBreakpoint(3); // return 1; (base case)
    const snap = dbg.continueExecution();
    const factFrames = snap.callStack.filter((f) => f.functionName === 'fact').length;
    expect(factFrames).toBeGreaterThanOrEqual(4);
    expect(snap.callStack.some((f) => f.functionName === 'main')).toBe(true);
  });
});

describe('time-travel replay', () => {
  it('rewinds and jumps deterministically', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    const end = dbg.continueExecution();
    expect(end.output.trim()).toBe('7');
    const total = end.timeline.cursor;

    const back = dbg.stepBack();
    expect(back.timeline.cursor).toBe(total - 1);

    const start = dbg.jumpToStep(0);
    expect(start.timeline.cursor).toBe(0);
    expect(start.output.trim()).toBe('');

    // replay forward from the start is identical
    const replay = dbg.continueExecution();
    expect(replay.output.trim()).toBe('7');
  });

  it('reports a total step count that matches the terminated cursor', () => {
    const dbg = createDebugger(programFrom(LINEAR));
    const total = dbg.getTotalSteps();
    expect(total).toBeGreaterThan(0);
    expect(dbg.continueExecution().timeline.cursor).toBe(total);
  });

  it('is deterministic across two independent sessions', () => {
    const a = createDebugger(programFrom(LINEAR)).continueExecution();
    const b = createDebugger(programFrom(LINEAR)).continueExecution();
    expect(a.timeline.cursor).toBe(b.timeline.cursor);
    expect(a.output).toBe(b.output);
  });
});

describe('the debugger reads the debuggee\u2019s memory, not the machine\u2019s', () => {
  /*
   * The debuggee runs in its own address space, so every address the debugger
   * is handed - a frame pointer out of a register, a `malloc` pointer, an
   * address typed into a watch - is one of its virtual addresses. Reading
   * physical memory with one of those shows whatever happens to sit at that
   * number in RAM, which belongs to somebody else.
   */
  const HEAP = `int main() {
  int p = malloc(16);
  poke(p, 99);
  int v = peek(p);
  print(v);
  return 0;
}`;

  it('shows the heap at the address the program was given', () => {
    const dbg = createDebugger(programFrom(HEAP));
    dbg.addLineBreakpoint(4); // after the poke
    expect(dbg.continueExecution().pauseReason).toBe('breakpoint');

    const allocated = dbg.getHeapView().blocks.filter((b) => !b.free);
    expect(allocated).toHaveLength(1);
    const block = allocated[0] as (typeof allocated)[number];

    // The block is labelled with the pointer `malloc` handed the program, and
    // reading there finds what the program poked through it.
    expect(dbg.readWord(block.start)).toBe(99);
  });

  it('reads a local through the frame pointer', () => {
    const dbg = createDebugger(
      programFrom(`int helper(int x) {
  int y = x * 2;
  return y + 1;
}
int main() { print(helper(7)); return 0; }`),
    );
    dbg.addLineBreakpoint(3); // inside helper, after y is assigned
    const snap = dbg.continueExecution();
    expect(snap.pauseReason).toBe('breakpoint');

    // y = 7 * 2, sitting in helper's frame.
    expect(dbg.readWord(snap.registers.sp)).toBe(14);
    expect(
      evaluateExpression('mem[SP]', { registers: snap.registers, readWord: dbg.readWord }),
    ).toEqual({ ok: true, value: 14 });
  });

  it('walks the call stack through saved frame pointers', () => {
    const dbg = createDebugger(
      programFrom(`int inner(int x) { return x + 1; }
int outer(int x) { return inner(x) + 1; }
int main() { print(outer(1)); return 0; }`),
    );
    dbg.addLineBreakpoint(1);
    const snap = dbg.continueExecution();

    expect(snap.callStack.map((f) => f.functionName)).toEqual(['inner', 'outer', 'main', '_start']);
    // Each frame's saved BP is readable and points at the caller's, which is
    // only true if the walk is reading the debuggee's stack.
    for (const frame of snap.callStack.slice(0, -1)) {
      expect(dbg.readWord(frame.basePointer)).toBeGreaterThan(frame.basePointer);
    }
  });

  it('reads nothing at an address the process cannot reach', () => {
    const dbg = createDebugger(programFrom(HEAP));
    dbg.addLineBreakpoint(4);
    dbg.continueExecution();

    // Page zero is deliberately unmapped, and nothing is mapped far above the
    // program. A debugger that read RAM directly would hand back bytes here.
    expect(dbg.readWord(0)).toBeNull();
    expect(dbg.readWord(64)).toBeNull();
    expect(dbg.readWord(0x7fff0)).toBeNull();
  });
});
