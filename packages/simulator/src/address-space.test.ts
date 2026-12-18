import { describe, it, expect } from 'vitest';
import { createSimulationClock, processId } from '@novaos/shared';
import { compileToyC } from '@novaos/compiler';
import { createAddressSpaces } from './address-space';
import { createNovaRuntime } from './runtime';
import { createProgramRunner } from './runner';
import type { ProgramImage } from './program';

const HELLO = `int main() {
  int a = 5;
  int b = 10;
  print(a + b);
  return 0;
}`;

function compile(source: string): ProgramImage {
  const result = compileToyC(source, { fileName: 'hello.c' });
  if (!result.bytecode) throw new Error('compile failed');
  return { code: result.bytecode.code, entryPoint: result.bytecode.entryPoint };
}

/** A page-aligned stand-in for what the kernel's allocator hands back. */
function segment(id: number, kind: string, base: number, size: number) {
  return {
    id: `seg-${id}` as never,
    ownerPid: processId(1),
    kind: kind as never,
    base,
    size,
    label: `${kind}#${id}`,
    permissions: { read: true, write: true, execute: true },
  };
}

function mapOf(base: number) {
  return {
    code: segment(1, 'code', base, 256),
    data: segment(2, 'data', base + 256, 256),
    heap: segment(3, 'heap', base + 512, 256),
    stack: segment(4, 'stack', base + 768, 256),
  } as never;
}

describe('address spaces', () => {
  it('maps the same virtual address in two processes to different physical memory', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const spaces = built.value;

    const p1 = processId(1);
    const p2 = processId(2);
    // Two processes, each loaded at a different physical base.
    expect(spaces.install(p1, mapOf(4096)).ok).toBe(true);
    expect(spaces.install(p2, mapOf(8192)).ok).toBe(true);

    // The same virtual address in each.
    const a = spaces.translate(p1, 0x1000, 'read');
    const b = spaces.translate(p2, 0x1000, 'read');
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    // This is the whole point: one virtual address, two different bytes.
    expect(a.value).toBe(4096);
    expect(b.value).toBe(8192);
    expect(a.value).not.toBe(b.value);
  });

  it('starts every process at the same entry and stack top', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;

    const one = spaces.install(processId(1), mapOf(4096));
    const two = spaces.install(processId(2), mapOf(8192));
    expect(one.ok && two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect(one.value).toEqual(two.value);
    expect(one.value.entry).toBe(0x1000);
  });

  it('faults on a null dereference instead of handing out a fresh page', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    spaces.install(pid, mapOf(4096));

    /*
     * The MMU demand-pages anything the access is permitted to touch, so an
     * unmapped page that defaulted to read/write would quietly be given a
     * frame. Page 0 is outside every range, so it must be refused.
     */
    const r = spaces.translate(pid, 0x0, 'read');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('mmu/protection-fault');
  });

  it('refuses a write to a code page', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    spaces.install(pid, mapOf(4096));

    expect(spaces.translate(pid, 0x1000, 'read').ok).toBe(true);
    const write = spaces.translate(pid, 0x1000, 'write');
    expect(write.ok).toBe(false);
    if (!write.ok) expect(write.error.code).toBe('mmu/protection-fault');
  });

  it('refuses an address past the end of every mapping', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    spaces.install(pid, mapOf(4096));

    const r = spaces.translate(pid, 0x9999, 'read');
    expect(r.ok).toBe(false);
  });

  it('forgets a process address space when it is dropped', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    spaces.install(pid, mapOf(4096));
    expect(spaces.rangesOf(pid)).toHaveLength(4);

    spaces.drop(pid);
    expect(spaces.rangesOf(pid)).toHaveLength(0);
  });
});

describe('a process running in its own address space', () => {
  it('produces the same output as it does on physical addresses', () => {
    const image = compile(HELLO);

    const plain = createNovaRuntime({ scheduler: 'fifo', maxSteps: 200_000 });
    plain.boot();
    plain.spawn('hello', image);
    plain.run();

    const isolated = createNovaRuntime({
      scheduler: 'fifo',
      maxSteps: 200_000,
      paging: { mode: 'isolated' },
    });
    isolated.boot();
    isolated.spawn('hello', image);
    isolated.run();

    expect(isolated.getOutput()).toBe('15\n');
    expect(isolated.getOutput()).toBe(plain.getOutput());
  });

  it('runs two copies of the same program without them treading on each other', () => {
    const image = compile(HELLO);
    const rt = createNovaRuntime({
      scheduler: 'round-robin',
      quantumTicks: 8,
      maxSteps: 400_000,
      paging: { mode: 'isolated' },
    });
    rt.boot();
    rt.spawn('a', image);
    rt.spawn('b', image);
    rt.run();

    // Both run at identical virtual addresses, interleaved, and both are right.
    expect(rt.getOutputLines().filter((l) => l === '15')).toHaveLength(2);
  });
});

describe('a process that faults', () => {
  it('reports a divide by zero instead of dying silently', () => {
    const report = createProgramRunner().run(
      'divide.c',
      'int main() { int a = 5; int b = 0; print(a / b); return 0; }',
    );

    /*
     * The kernel always recorded this on the PCB; nothing read it. A program
     * that divided by zero used to report ok with no output and no reason.
     */
    expect(report.ok).toBe(false);
    expect(report.fault).not.toBeNull();
    expect(report.fault?.message).toContain('Division by zero');
  });

  it('reports a clean run as a clean run', () => {
    const report = createProgramRunner().run('ok.c', 'int main() { print(7); return 0; }');
    expect(report.ok).toBe(true);
    expect(report.fault).toBeNull();
    expect(report.output).toBe('7\n');
  });

  it('kills the process that used a wild pointer and leaves its neighbour alone', () => {
    // Address 100 is in page 0, which no process maps, so this is a pointer
    // that looks plausible and belongs to nobody.
    const wild = compile('int main() { poke(100, 7); print(111); return 0; }');
    const bystander = compile('int main() { print(222); return 0; }');

    const rt = createNovaRuntime({
      scheduler: 'round-robin',
      quantumTicks: 4,
      maxSteps: 400_000,
      paging: { mode: 'isolated' },
    });
    rt.boot();
    const bad = rt.spawn('wild', wild);
    const good = rt.spawn('bystander', bystander);
    rt.run();

    const kernel = rt.getKernel();
    expect(kernel.getProcess(bad)?.fault?.message).toContain('violates page permissions');
    expect(kernel.getProcess(good)?.fault).toBeNull();

    // The wild write never landed, so the bystander ran to completion and the
    // faulting process never reached its own print.
    expect(rt.getOutput()).toBe('222\n');
  });
});
