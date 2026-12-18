import { createCpu } from '@novaos/cpu';
import type {
  CpuStepResult,
  RegisterFileSnapshot,
  SyscallTrap,
  VmExecutionContext,
} from '@novaos/cpu';
import { createMemory, DEFAULT_RAM_BYTES } from '@novaos/memory';
import type { MemoryMapSnapshot } from '@novaos/memory';
import { createEventBus, createEventRecorder } from '@novaos/events';
import type { DomainEvent } from '@novaos/events';
import {
  createSimulationClock,
  createSeededRandom,
  asAddress,
  type ProcessId,
} from '@novaos/shared';
import {
  createFifoScheduler,
  createRoundRobinScheduler,
  createPriorityScheduler,
  createLotteryScheduler,
  createSjfScheduler,
  createSrtfScheduler,
  createMlfqScheduler,
} from '@novaos/scheduler';
import type { Scheduler, SchedulerSnapshot } from '@novaos/scheduler';
import { createKernel } from '@novaos/kernel';
import type {
  Kernel,
  KernelStatus,
  ProcessTableSnapshot,
  KernelSnapshot,
  RegisterPort,
} from '@novaos/kernel';
import {
  createIdentityPaging,
  createDemandPager,
  createTranslatingMemory,
  type AddressTranslator,
  type TranslationStats,
} from './paging';
import { createAddressSpaces, createIsolatedMemory, type AddressSpaces } from './address-space';
import { createBufferedOutput } from './output';
import type { ProgramImage } from './program';
import * as runtimeEvents from './events';

export type SchedulerChoice =
  'fifo' | 'round-robin' | 'priority' | 'lottery' | 'sjf' | 'srtf' | 'mlfq';

export interface PagingRuntimeOptions {
  /**
   * `identity` pre-maps all pages (no faults); `demand` faults pages in per
   * process but still maps frame N to page N; `isolated` gives each process
   * its own page table over a shared virtual layout, so the same virtual
   * address in two processes resolves to different physical memory.
   *
   * `isolated` is the default, and the only mode in which the word "isolated"
   * means anything: under the other two a stray pointer still lands in
   * another process's memory. The other modes exist because the labs
   * demonstrate them - identity mapping and demand paging are worth seeing on
   * their own before the two are combined into real address spaces.
   */
  readonly mode?: 'identity' | 'demand' | 'isolated';
  readonly pageSizeBytes?: number;
  readonly tlbCapacity?: number;
}

export interface NovaRuntimeOptions {
  readonly ramBytes?: number;
  readonly scheduler?: SchedulerChoice;
  readonly quantumTicks?: number;
  readonly seed?: number;
  readonly maxSteps?: number;
  /** Per-process stack size. Defaults to 4 KB — enough for deep Toy C recursion. */
  readonly stackBytes?: number;
  /**
   * Route every CPU fetch/load/store through an (identity-mapped) MMU so
   * accesses walk a page table + TLB. Transparent to results; exposes
   * translation stats via `getTranslationStats()`. Off by default.
   */
  readonly paging?: boolean | PagingRuntimeOptions;
}

const DEFAULT_STACK_BYTES = 4096;

export interface SpawnOptions {
  readonly parentPid?: ProcessId | null;
  readonly priority?: number;
}

export interface RuntimeRunResult {
  readonly steps: number;
  readonly status: KernelStatus;
}

export interface NovaRuntime {
  boot(): void;
  spawn(name: string, program: ProgramImage, options?: SpawnOptions): ProcessId;
  step(): CpuStepResult | null;
  run(): RuntimeRunResult;
  getKernel(): Kernel;
  getStatus(): KernelStatus;
  /** Live CPU register snapshot (read-only; for the debugger). */
  getRegisters(): RegisterFileSnapshot;
  /**
   * Read a 32-bit word of physical memory (read-only; for the debugger). Null
   * if out of bounds. This is what RAM holds, which under isolation is not
   * what any process sees - `readWordFor` is usually what a debugger wants.
   */
  readWord(address: number): number | null;
  /**
   * Read a 32-bit word at an address as process `pid` sees it.
   *
   * With address spaces this resolves the address through that process's
   * mapping; without them a process's addresses are already physical, so it
   * reads straight through. Null when the process's space does not map the
   * address - which is the honest answer, since the process could not read it
   * either.
   *
   * The translation deliberately does not go through the MMU. Inspecting a
   * program must not change it: a debugger read that went through `translate`
   * would fill the TLB, set referenced bits, and count faults, so the act of
   * looking would alter the statistics being looked at.
   */
  readWordFor(pid: ProcessId, address: number): number | null;
  getOutput(): string;
  getOutputLines(): string[];
  getEvents(): readonly DomainEvent[];
  getProcessTable(): ProcessTableSnapshot;
  getSchedulerSnapshot(): SchedulerSnapshot;
  getMemoryMap(): MemoryMapSnapshot;
  getSnapshot(): { kernel: KernelSnapshot; clock: number };
  /** MMU translation stats when paging is enabled; `null` otherwise. */
  getTranslationStats(): TranslationStats | null;
}

const DEFAULT_MAX_STEPS = 1_000_000;
const DEFAULT_QUANTUM = 4;

function makeScheduler(choice: SchedulerChoice, quantumTicks: number): Scheduler {
  switch (choice) {
    case 'round-robin':
      return createRoundRobinScheduler({ quantumTicks });
    case 'priority':
      return createPriorityScheduler();
    case 'lottery':
      return createLotteryScheduler({ quantumTicks });
    case 'sjf':
      return createSjfScheduler();
    case 'srtf':
      return createSrtfScheduler();
    case 'mlfq':
      return createMlfqScheduler();
    default:
      return createFifoScheduler();
  }
}

/**
 * The kernel-driven runtime (Milestone 2). Wires the CPU, memory, scheduler, and
 * kernel together: the kernel owns policy (processes, scheduling, syscalls,
 * context switches); this runtime owns the loop (clock, stepping, timer).
 */
export function createNovaRuntime(options: NovaRuntimeOptions = {}): NovaRuntime {
  const ramBytes = options.ramBytes ?? DEFAULT_RAM_BYTES;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const quantumTicks = options.quantumTicks ?? DEFAULT_QUANTUM;

  const memory = createMemory(ramBytes);
  const bus = createEventBus();
  const recorder = createEventRecorder();
  recorder.attach(bus);
  const clock = createSimulationClock();
  const output = createBufferedOutput();
  const random = createSeededRandom(options.seed ?? 1);

  const cpu = createCpu();
  const registerPort: RegisterPort = {
    capture: () => cpu.getRegisters(),
    load: (snapshot) => cpu.restoreSnapshot({ registers: snapshot }),
  };

  const scheduler = makeScheduler(options.scheduler ?? 'round-robin', quantumTicks);
  /*
   * Isolated paging has to exist before the kernel, because the kernel asks it
   * where a new process's virtual addresses live. The other two modes only
   * wrap the CPU's memory afterwards.
   */
  const pagingOption = options.paging;
  const pagingOptions = typeof pagingOption === 'object' ? pagingOption : {};
  /*
   * Processes run in their own address spaces unless something asks otherwise.
   * `paging: false` turns translation off entirely and puts them back on raw
   * physical addresses; `paging: true` still means the identity mapping the
   * labs demonstrate.
   */
  const mode =
    pagingOption === false
      ? null
      : pagingOption === undefined
        ? 'isolated'
        : pagingOption === true
          ? 'identity'
          : (pagingOptions.mode ?? 'identity');

  let spaces: AddressSpaces | null = null;
  if (mode === 'isolated') {
    const built = createAddressSpaces(
      {
        ramBytes,
        ...(pagingOptions.pageSizeBytes !== undefined
          ? { pageSizeBytes: pagingOptions.pageSizeBytes }
          : {}),
        ...(pagingOptions.tlbCapacity !== undefined
          ? { tlb: { enabled: pagingOptions.tlbCapacity > 0, capacity: pagingOptions.tlbCapacity } }
          : {}),
        seed: options.seed ?? 1,
      },
      { clock, random },
    );
    if (!built.ok) throw new Error(`Cannot build address spaces: ${built.error.message}`);
    spaces = built.value;
  }

  const kernel = createKernel({
    bus,
    clock,
    memory,
    scheduler,
    registerPort,
    output,
    random,
    ...(spaces ? { addressSpace: spaces } : {}),
    config: { defaultStackBytes: options.stackBytes ?? DEFAULT_STACK_BYTES },
  });

  // Optionally route the CPU's memory accesses through an identity-mapped MMU.
  // The kernel keeps the real (physical) memory for setup; only the CPU's view
  // is translated, so behavior is unchanged while accesses walk a page table.
  const pagingConfig = { ramBytes, ...pagingOptions };
  const translator: AddressTranslator | null =
    mode === 'demand'
      ? createDemandPager(pagingConfig, () => {
          const pid = kernel.getCurrentPid();
          return pid === null ? null : Number(pid);
        })
      : mode === 'identity'
        ? createIdentityPaging(pagingConfig)
        : null;
  const cpuMemory = spaces
    ? createIsolatedMemory(memory, spaces, () => kernel.getCurrentPid())
    : translator
      ? createTranslatingMemory(memory, translator)
      : memory;

  const syscallTrap: SyscallTrap = { invoke: (request) => kernel.handleSyscall(request) };
  const ctx: VmExecutionContext = { memory: cpuMemory, bus, clock, output, syscallTrap };

  function step(): CpuStepResult | null {
    // Wake anything whose sleep timer has elapsed before choosing what to run.
    kernel.wakeSleepers(Number(clock.now()));

    // If nothing is ready but processes are sleeping, idle-advance the clock to
    // the earliest wake time (the CPU has no work until then).
    if (kernel.getCurrentPid() === null && !kernel.hasRunnable()) {
      const next = kernel.nextWakeTick();
      if (next === null) return null;
      const now = Number(clock.now());
      if (next > now) clock.tick(next - now);
      kernel.wakeSleepers(Number(clock.now()));
      if (!kernel.hasRunnable()) return null;
    }

    if (kernel.getCurrentPid() === null) {
      const dispatched = kernel.dispatch();
      if (dispatched === null) return null;
    }

    const result = cpu.step(ctx);
    clock.tick(result.cycles);
    kernel.recordInstruction(result.cycles);

    if (result.status === 'halted') {
      const exited = result.syscall != null && result.syscall.outcome.kind === 'exit';
      const code = exited && result.syscall ? result.syscall.outcome.code : 0;
      kernel.terminateCurrent(exited ? 'exited' : 'halted', code >>> 0);
    } else if (result.status === 'fault') {
      kernel.faultCurrent({
        code: result.fault?.code ?? 'fault',
        message: result.fault?.message ?? 'CPU fault',
        tick: clock.now(),
      });
    } else if (result.status === 'blocked') {
      // A blocking syscall (sleep) or yield descheduled the process.
      kernel.commitDeschedule();
    } else if (kernel.shouldPreempt()) {
      kernel.handleTimerInterrupt();
    }

    return result;
  }

  return {
    boot() {
      kernel.boot();
    },

    spawn(name, program, spawnOptions = {}) {
      const created = kernel.createProcess({
        name,
        image: { code: program.code, entryOffset: program.entryPoint },
        admit: true,
        parentPid: spawnOptions.parentPid ?? null,
        priority: spawnOptions.priority ?? 0,
      });
      if (!created.ok) {
        throw new Error(`Failed to spawn "${name}": ${created.error.message}`);
      }
      return created.value;
    },

    step,

    run() {
      let steps = 0;
      // Keep running while anything is runnable OR sleeping (a sleeper will wake).
      while (steps < maxSteps && (kernel.hasRunnable() || kernel.hasSleepers())) {
        const result = step();
        if (result === null) break;
        steps += 1;
      }
      if (steps >= maxSteps && kernel.hasRunnable()) {
        bus.publish(runtimeEvents.stepLimitEvent(clock.now(), steps));
      }
      return { steps, status: kernel.getStatus() };
    },

    getKernel: () => kernel,
    getStatus: () => kernel.getStatus(),
    getRegisters: () => cpu.getRegisters(),
    readWord: (address) => {
      const result = memory.readWord(asAddress(address));
      return result.ok ? result.value : null;
    },
    readWordFor: (pid, address) => {
      const physical = spaces ? spaces.toPhysical(pid, address) : address;
      if (physical === null) return null;
      const result = memory.readWord(asAddress(physical));
      return result.ok ? result.value : null;
    },
    getOutput: () => output.getText(),
    getOutputLines: () => output.getLines(),
    getEvents: () => recorder.getEvents(),
    getProcessTable: () => kernel.getProcessTable(),
    getSchedulerSnapshot: () => kernel.getSchedulerSnapshot(),
    getMemoryMap: () => kernel.getMemoryMap(),
    getSnapshot: () => ({ kernel: kernel.getSnapshot(), clock: clock.now() }),
    getTranslationStats: () => {
      if (spaces) {
        const tlb = spaces.mmu.tlb().stats();
        const frames = spaces.mmu.frames().snapshot();
        return {
          translations: tlb.hits + tlb.misses,
          tlbHits: tlb.hits,
          tlbMisses: tlb.misses,
          faults: frames.frames.filter((f) => f.occupant !== null).length,
        };
      }
      return translator?.stats() ?? null;
    },
  };
}
