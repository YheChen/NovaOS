import { describe, it, expect } from 'vitest';
import { createSimulationClock, processId, type ProcessId } from '@novaos/shared';
import { compileToyC } from '@novaos/compiler';
import { createAddressSpaces } from './address-space';
import { createNovaRuntime } from './runtime';
import { createProgramRunner } from './runner';
import type { ProgramImage } from './program';
import type { ProcessMemoryMap } from '@novaos/kernel';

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

  it('translates a heap address both ways, so a syscall can hand one back', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    // mapOf puts the heap 512 bytes into the process's physical memory.
    spaces.install(pid, mapOf(4096));

    /*
     * The allocator works in physical addresses; the process only ever sees
     * virtual ones. Within a range the two differ by a fixed offset, so the
     * sixteenth byte of the heap is the sixteenth byte either way round.
     */
    expect(spaces.toVirtual(pid, 4096 + 512 + 16)).toBe(0x3000 + 16);
    expect(spaces.toPhysical(pid, 0x3000 + 16)).toBe(4096 + 512 + 16);
  });

  it('refuses to translate an address the process does not own', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    const pid = processId(1);
    spaces.install(pid, mapOf(4096));

    // Another process's memory, and an address this one never mapped.
    expect(spaces.toVirtual(pid, 8192)).toBeNull();
    expect(spaces.toPhysical(pid, 0x0)).toBeNull();
    expect(spaces.toPhysical(pid, 0x9999)).toBeNull();
  });

  it('maps the shared region into every process at one virtual base', () => {
    const built = createAddressSpaces(
      { ramBytes: 65536, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;
    spaces.installShared({ base: 1024, size: 256 });

    const p1 = processId(1);
    const p2 = processId(2);
    expect(spaces.install(p1, mapOf(4096)).ok).toBe(true);
    expect(spaces.install(p2, mapOf(8192)).ok).toBe(true);

    // Everything else at a given virtual address is private to the process...
    expect(spaces.translate(p1, 0x1000, 'read')).toEqual(spaces.translate(p1, 0x1000, 'read'));
    expect(spaces.translate(p1, 0x1000, 'read')).not.toEqual(spaces.translate(p2, 0x1000, 'read'));

    // ...but this one region is deliberately the same memory in both, which is
    // the whole content of the word "shared".
    const window = spaces.rangesOf(p1).find((r) => r.kind === 'shared');
    if (!window) throw new Error('the shared window was not mapped');
    const a = spaces.translate(p1, window.base, 'write');
    const b = spaces.translate(p2, window.base, 'write');
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value).toBe(1024);
    expect(b.value).toBe(1024);

    // And both processes name it by the same virtual address, not the kernel's.
    expect(spaces.toVirtual(p1, 1024)).toBe(window.base);
    expect(spaces.toVirtual(p2, 1024)).toBe(window.base);

    /*
     * The two processes have different-sized segments, so the window is only
     * at one address in both because it is placed below them. Pin that: if it
     * ever drifted above the segments it would move with their sizes, and
     * `shared` would quietly name different words to the two of them.
     */
    const lowest = (pid: ProcessId): number =>
      Math.min(
        ...spaces
          .rangesOf(pid)
          .filter((r) => r.kind !== 'shared')
          .map((r) => r.base),
      );
    expect(window.base).toBeLessThan(lowest(p1));
    expect(window.base).toBeLessThan(lowest(p2));
  });

  it('grows the layout for a program too big for the default gaps', () => {
    /*
     * The gap between the default bases is 4 KB, and nothing says a program's
     * code is smaller than that. Packing each range above the one before it is
     * what keeps a big program mappable; before that it was mapped over itself.
     */
    const built = createAddressSpaces(
      { ramBytes: 1 << 20, pageSizeBytes: 256 },
      { clock: createSimulationClock() },
    );
    if (!built.ok) throw new Error('setup failed');
    const spaces = built.value;

    const big = {
      code: { id: 'code#1', base: 0, size: 8192 },
      data: { id: 'data#1', base: 8192, size: 256 },
      heap: { id: 'heap#1', base: 8448, size: 256 },
      stack: { id: 'stack#1', base: 8704, size: 256 },
    } as unknown as ProcessMemoryMap;

    const installed = spaces.install(processId(1), big);
    expect(installed.ok).toBe(true);

    // No two ranges share a page, which is the property the layout owes the
    // process however big its code is.
    const ranges = [...spaces.rangesOf(processId(1))].sort((x, y) => x.base - y.base);
    for (let i = 1; i < ranges.length; i += 1) {
      const prev = ranges[i - 1] as (typeof ranges)[number];
      const cur = ranges[i] as (typeof ranges)[number];
      expect(cur.base).toBeGreaterThanOrEqual(prev.base + prev.size);
    }
  });

  it('never lets two ranges share a page, at any code size', () => {
    /*
     * The packing is what makes the overlap check in `install` unreachable, so
     * it is worth holding to across sizes rather than at one. Each of these
     * crosses a page boundary somewhere the fixed layout used to break on.
     */
    for (const codeSize of [256, 3840, 4096, 4352, 9000, 16384]) {
      const built = createAddressSpaces(
        { ramBytes: 1 << 20, pageSizeBytes: 256 },
        { clock: createSimulationClock() },
      );
      if (!built.ok) throw new Error('setup failed');
      const spaces = built.value;
      spaces.installShared({ base: 0, size: 64 });

      const pid = processId(1);
      const installed = spaces.install(pid, {
        code: { id: 'code#1', base: 1 << 16, size: codeSize },
        data: { id: 'data#1', base: (1 << 16) + 32768, size: 256 },
        heap: { id: 'heap#1', base: (1 << 16) + 33024, size: 512 },
        stack: { id: 'stack#1', base: (1 << 16) + 33536, size: 1024 },
      } as unknown as ProcessMemoryMap);
      expect(installed.ok, `code size ${codeSize}`).toBe(true);

      const ranges = [...spaces.rangesOf(pid)].sort((x, y) => x.base - y.base);
      expect(ranges).toHaveLength(5);
      for (let i = 1; i < ranges.length; i += 1) {
        const prev = ranges[i - 1] as (typeof ranges)[number];
        const cur = ranges[i] as (typeof ranges)[number];
        const prevEnd = prev.base + Math.ceil(prev.size / 256) * 256;
        expect(
          cur.base,
          `code size ${codeSize}: ${prev.kind} into ${cur.kind}`,
        ).toBeGreaterThanOrEqual(prevEnd);
      }
    }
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

/**
 * A syscall that returns an address is only useful if the process can
 * dereference what it gets back. `malloc` and `shared` both name memory the
 * kernel reserved, in addresses only the kernel can see, so both have to be
 * translated into the caller's own address space on the way out.
 */
describe('the addresses the kernel hands a process', () => {
  /** Runs two programs together under isolated paging, with a fixed quantum. */
  function runPair(sourceA: string, sourceB: string) {
    const rt = createNovaRuntime({
      scheduler: 'round-robin',
      quantumTicks: 8,
      maxSteps: 400_000,
      paging: { mode: 'isolated' },
    });
    rt.boot();
    const a = rt.spawn('a', compile(sourceA));
    const b = rt.spawn('b', compile(sourceB));
    rt.run();
    return { rt, a, b, lines: rt.getOutputLines() };
  }

  it('gives each process a heap pointer it can use and its neighbour cannot reach', () => {
    /*
     * Both processes malloc before either reads, so both are holding the same
     * virtual pointer at the same time. The pipe pins down the order: `a`
     * writes and parks on `receive`, `b` writes the very same address, then
     * wakes `a` to read it back.
     */
    const { rt, a, b, lines } = runPair(
      `int main() {
  int p = malloc(4);
  poke(p, 111);
  print(p);
  receive(0);
  print(peek(p));
  return 0;
}`,
      `int main() {
  int q = malloc(4);
  poke(q, 222);
  print(q);
  send(0, 1);
  return 0;
}`,
    );

    expect(lines).toHaveLength(3);
    const [pointerA, pointerB, readBack] = lines;

    // One address, handed to both, and it is the virtual heap base rather than
    // either process's physical heap segment.
    expect(pointerA).toBe(pointerB);
    expect(Number(pointerA)).toBe(0x3000);

    const kernel = rt.getKernel();
    const heapA = kernel.getProcess(a)?.memoryMap.heap;
    const heapB = kernel.getProcess(b)?.memoryMap.heap;
    expect(heapA?.base).toBeDefined();
    expect(heapA?.base).not.toBe(heapB?.base);
    expect(Number(pointerA)).not.toBe(heapA?.base);

    /*
     * This is the isolation. `b` wrote 222 through a pointer numerically equal
     * to `a`'s, and `a` still reads its own 111 - because that pointer means
     * `b`'s heap when `b` uses it. A pointer is not a capability here; there is
     * no address `b` can name that reaches `a`.
     */
    expect(readBack).toBe('111');
  });

  it('lets two processes meet in shared memory, which is the one region they share', () => {
    const { rt, lines } = runPair(
      `int main() {
  print(shared(0));
  poke(shared(0), 7);
  send(0, 1);
  receive(1);
  print(peek(shared(0)));
  return 0;
}`,
      `int main() {
  receive(0);
  print(peek(shared(0)));
  poke(shared(0), peek(shared(0)) + 1);
  send(1, 1);
  return 0;
}`,
    );

    expect(lines).toHaveLength(3);
    const [address, seenByB, seenByA] = lines;

    // The address is where the region is mapped in the caller, not where the
    // kernel reserved it.
    expect(Number(address)).toBe(0x100);
    expect(Number(address)).not.toBe(rt.getKernel().getSharedBase());

    // `b` read what `a` wrote, and `a` read `b`'s increment: the window works
    // in both directions, which is exactly what the heap must not do.
    expect(seenByB).toBe('7');
    expect(seenByA).toBe('8');
  });

  it('frees a block through the virtual pointer it handed out', () => {
    const report = createProgramRunner().run(
      'free.c',
      `int main() {
  int p = malloc(8);
  free(p);
  int q = malloc(8);
  print(q - p);
  return 0;
}`,
    );

    /*
     * The freed block came back, so `free` resolved the pointer to the
     * physical address the allocator knows. Had it passed the virtual address
     * straight through, the free would have failed silently and `q` would sit
     * after `p` instead of on top of it.
     */
    expect(report.ok).toBe(true);
    expect(report.output.trim()).toBe('0');
  });

  it('ignores a free of an address the process does not own', () => {
    const report = createProgramRunner().run(
      'bogus.c',
      `int main() {
  int p = malloc(8);
  free(p + 100000);
  int q = malloc(8);
  print(q - p);
  return 0;
}`,
    );

    // Nothing was freed, so the next block sits after the first one.
    expect(report.ok).toBe(true);
    expect(report.output.trim()).toBe('8');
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
