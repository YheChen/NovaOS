import { ok, err, novaError, asAddress, type ProcessId, type Result } from '@novaos/shared';
import type { SimulationClock, DeterministicRandom } from '@novaos/shared';
import type {
  AddressSpaceManager,
  VirtualLayout,
  ProcessMemoryMap,
  SharedRegion,
} from '@novaos/kernel';
import type { MemorySegment } from '@novaos/memory';
import type { MemoryPort } from '@novaos/cpu';
import {
  createMmu,
  asVirtualAddress,
  asVpn,
  asPfn,
  type Mmu,
  type Vpn,
  type AccessKind,
  type PagePermissions,
} from '@novaos/mmu';

/**
 * Real address spaces: every process is built at the same virtual layout, and
 * the MMU points those addresses at the frames that process actually owns.
 *
 * The kernel still reserves and loads physical segments exactly as before, so
 * the memory map stays honest about where the bytes really are. What changes
 * is the CPU's view: it is handed virtual addresses, and nothing it can name
 * reaches another process's memory. Two processes read virtual address 0x1000
 * and get different bytes.
 *
 * This works because the programs here are position independent: jumps are
 * PC-relative and Toy C has no globals, so no absolute address is baked into
 * an image at build time.
 *
 * Shared memory is the single, deliberate hole in this. The kernel's shared
 * region is mapped into every process at the same virtual base, so the same
 * physical frames appear in every page table - which is the whole of what
 * `shared(i)` promises. Everything else a process can name is its own.
 */

/** Where each segment sits in every process's virtual address space. */
export interface VirtualMapLayout {
  readonly codeBase: number;
  readonly dataBase: number;
  readonly heapBase: number;
  readonly stackBase: number;
  /** Where the kernel's shared region appears, identically in every process. */
  readonly sharedBase: number;
}

export interface AddressSpaceConfig {
  readonly ramBytes: number;
  /** Page size in bytes (power of two). Defaults to 256. */
  readonly pageSizeBytes?: number;
  readonly tlb?: { enabled: boolean; capacity: number };
  readonly seed?: number;
  readonly layout?: Partial<VirtualMapLayout>;
}

export interface AddressSpaceDeps {
  readonly clock: SimulationClock;
  readonly random?: DeterministicRandom;
}

export interface AddressSpaces extends AddressSpaceManager {
  /** Translates one address for a process; the CPU's memory view calls this. */
  translate(pid: ProcessId, address: number, kind: AccessKind): Result<number>;
  readonly layout: VirtualMapLayout;
  readonly mmu: Mmu;
  /** The virtual ranges a process may legally touch, for tests and the UI. */
  rangesOf(pid: ProcessId): readonly VirtualRange[];
}

export interface VirtualRange {
  readonly kind: 'code' | 'data' | 'heap' | 'stack' | 'shared';
  readonly base: number;
  readonly size: number;
  /** The physical address `base` maps to; the two differ by a fixed offset. */
  readonly physicalBase: number;
  readonly permissions: PagePermissions;
}

/**
 * Page 0 is deliberately left unmapped, so a null dereference has nowhere to
 * land.
 *
 * These are where each range would like to start, not where it must. A
 * process's segments are packed in order and a range that would run into the
 * next one pushes it up, so a program whose code is larger than the gap still
 * maps - see `rangesFor`.
 *
 * The shared window is the exception: it sits below the segments, on the
 * first mapped page, precisely because it cannot move. It has to land at the
 * same virtual base in every process for `shared(i)` to name the same word to
 * all of them, and anything above the segments would shift with their sizes.
 */
const DEFAULT_LAYOUT: VirtualMapLayout = {
  codeBase: 0x1000,
  dataBase: 0x2000,
  heapBase: 0x3000,
  stackBase: 0x4000,
  sharedBase: 0x100,
};

const RW: PagePermissions = { read: true, write: true, execute: false };
const RX: PagePermissions = { read: true, write: false, execute: true };
/** Anything the process never mapped. Every access to it is a protection fault. */
const NONE: PagePermissions = { read: false, write: false, execute: false };

export function createAddressSpaces(
  config: AddressSpaceConfig,
  deps: AddressSpaceDeps,
): Result<AddressSpaces> {
  const pageSizeBytes = config.pageSizeBytes ?? 256;
  const layout: VirtualMapLayout = { ...DEFAULT_LAYOUT, ...(config.layout ?? {}) };
  const bits = Math.max(1, Math.ceil(Math.log2(Math.max(2, config.ramBytes))));

  const mmuResult = createMmu(
    {
      address: { pageSizeBytes, virtualAddressBits: bits, physicalAddressBits: bits },
      replacementId: 'fifo',
      tlb: {
        enabled: config.tlb?.enabled ?? true,
        capacity: Math.max(1, config.tlb?.capacity ?? 16),
        evictionId: 'lru',
      },
      seed: config.seed ?? 1,
    },
    deps.random ? { clock: deps.clock, random: deps.random } : { clock: deps.clock },
  );
  if (!mmuResult.ok) return mmuResult;
  const mmu = mmuResult.value;

  const spaces = new Map<number, VirtualRange[]>();
  /** The kernel's shared region, once it has declared one. */
  let shared: SharedRegion | null = null;

  const alignUp = (n: number): number => Math.ceil(n / pageSizeBytes) * pageSizeBytes;

  /*
   * Where the process's own segments begin: above the shared window, which is
   * pinned to the first mapped page and so is the one thing already placed.
   */
  const segmentsBase = (): number =>
    shared ? Math.max(layout.codeBase, alignUp(sharedBase() + shared.size)) : layout.codeBase;

  const sharedBase = (): number => alignUp(Math.max(layout.sharedBase, pageSizeBytes));

  const rangesFor = (map: ProcessMemoryMap): VirtualRange[] => {
    const out: VirtualRange[] = [];
    /*
     * Every other range is private: the same virtual address in two processes
     * points at different frames. This one is the exception, and deliberately
     * so - the same physical frames at the same virtual base in every process
     * is what makes `shared(i)` name the same word to both of them.
     */
    if (shared) {
      out.push({
        kind: 'shared',
        base: sharedBase(),
        size: shared.size,
        physicalBase: shared.base,
        permissions: RW,
      });
    }

    const planned: Array<[MemorySegment | null, VirtualRange['kind'], number, PagePermissions]> = [
      [map.code, 'code', layout.codeBase, RX],
      [map.data, 'data', layout.dataBase, RW],
      [map.heap, 'heap', layout.heapBase, RW],
      [map.stack, 'stack', layout.stackBase, RW],
    ];
    /*
     * The layout's bases are preferences, not promises. A program whose code
     * is bigger than the gap to the data base would otherwise be mapped over
     * itself, so each range starts at its preferred base or at the end of the
     * one before it, whichever is higher. Two processes running the same
     * program have the same segment sizes and so get the same layout, which is
     * what isolation is demonstrated against.
     */
    let next = segmentsBase();
    for (const [segment, kind, preferred, permissions] of planned) {
      if (!segment) continue;
      const base = Math.max(preferred, next);
      out.push({ kind, base, size: segment.size, physicalBase: segment.base, permissions });
      next = alignUp(base + segment.size);
    }
    return out;
  };

  /**
   * The permissions a VPN carries before anything maps it.
   *
   * This is what makes the isolation real. The MMU demand-pages any page the
   * access is permitted to touch, so if an unmapped page defaulted to
   * read/write - as a bare page table does - a stray pointer would quietly be
   * handed a fresh frame instead of faulting. Denying everything outside the
   * process's own ranges turns that into the protection fault it should be.
   */
  const permissionsFactory =
    (ranges: readonly VirtualRange[]) =>
    (vpn: Vpn): PagePermissions => {
      const address = (vpn as number) * pageSizeBytes;
      for (const r of ranges) {
        if (address >= r.base && address < r.base + r.size) return r.permissions;
      }
      return NONE;
    };

  function install(pid: ProcessId, map: ProcessMemoryMap): Result<VirtualLayout> {
    const ranges = rangesFor(map);

    /*
     * A segment that does not start on a page boundary would need its frames
     * offset within the page, which a VPN-to-PFN mapping cannot express. The
     * kernel's allocator is first-fit over raw bytes, so this is a real
     * possibility rather than a theoretical one: say so instead of mapping the
     * wrong bytes.
     */
    for (const range of ranges) {
      if (range.physicalBase % pageSizeBytes !== 0) {
        return err(
          novaError({
            code: 'address-space/unaligned-segment',
            severity: 'recoverable',
            message:
              `The ${range.kind} range is backed by physical 0x${range.physicalBase.toString(16)}, ` +
              `which is not a multiple of the ${pageSizeBytes}-byte page size, so it cannot be mapped.`,
          }),
        );
      }
    }

    /*
     * An assertion, not a code path anybody should reach: `rangesFor` packs
     * each range above the one before it and keeps the shared window below
     * them all, so no two can share a page. It stays because the failure it
     * catches is silent - the second `table.map` would quietly replace the
     * first, and the process would read one of its own segments through a
     * pointer that looks perfectly right. A future change to the layout gets
     * an error instead of corruption.
     */
    for (let i = 0; i < ranges.length; i += 1) {
      for (let j = i + 1; j < ranges.length; j += 1) {
        const a = ranges[i] as VirtualRange;
        const b = ranges[j] as VirtualRange;
        const aEnd = a.base + Math.ceil(a.size / pageSizeBytes) * pageSizeBytes;
        const bEnd = b.base + Math.ceil(b.size / pageSizeBytes) * pageSizeBytes;
        if (a.base < bEnd && b.base < aEnd) {
          return err(
            novaError({
              code: 'address-space/overlapping-ranges',
              severity: 'recoverable',
              message:
                `The ${a.kind} range (0x${a.base.toString(16)}, ${a.size} bytes) and the ` +
                `${b.kind} range (0x${b.base.toString(16)}, ${b.size} bytes) share a page, so ` +
                `one would be mapped over the other.`,
            }),
          );
        }
      }
    }

    // The factory has to be installed with the table, on the first call for
    // this pid, because that is when the page table is created.
    const table = mmu.addressSpace(pid, permissionsFactory(ranges));

    for (const range of ranges) {
      const pages = Math.ceil(range.size / pageSizeBytes);
      for (let i = 0; i < pages; i += 1) {
        const vpn = asVpn(Math.floor(range.base / pageSizeBytes) + i);
        const pfn = asPfn(Math.floor(range.physicalBase / pageSizeBytes) + i);
        table.map(vpn, pfn, range.permissions);
      }
    }

    spaces.set(pid as number, ranges);

    const code = ranges.find((r) => r.kind === 'code');
    const stack = ranges.find((r) => r.kind === 'stack');
    return ok({
      entry: code ? code.base : segmentsBase(),
      stackTop: stack ? stack.base + stack.size : layout.stackBase,
    });
  }

  function installShared(region: SharedRegion): void {
    shared = region;
  }

  const rangesOf = (pid: ProcessId): readonly VirtualRange[] => spaces.get(pid as number) ?? [];

  /*
   * A range maps a contiguous run of physical bytes at a contiguous run of
   * virtual ones, so within a range the two differ by a fixed offset and the
   * translation is arithmetic rather than a page-table walk. That is what lets
   * the kernel hand a process an address it can actually dereference without
   * the kernel itself knowing anything about pages.
   */
  function toVirtual(pid: ProcessId, physical: number): number | null {
    for (const r of rangesOf(pid)) {
      if (physical >= r.physicalBase && physical < r.physicalBase + r.size) {
        return r.base + (physical - r.physicalBase);
      }
    }
    return null;
  }

  function toPhysical(pid: ProcessId, virtual: number): number | null {
    for (const r of rangesOf(pid)) {
      if (virtual >= r.base && virtual < r.base + r.size) {
        return r.physicalBase + (virtual - r.base);
      }
    }
    return null;
  }

  function drop(pid: ProcessId): void {
    mmu.dropAddressSpace(pid);
    spaces.delete(pid as number);
  }

  function translate(pid: ProcessId, address: number, kind: AccessKind): Result<number> {
    const result = mmu.translate({ pid, address: asVirtualAddress(address), kind });
    if (!result.ok) return result;
    return ok(result.value.physicalAddress as number);
  }

  return ok({
    install,
    drop,
    installShared,
    toVirtual,
    toPhysical,
    translate,
    rangesOf,
    layout,
    mmu,
    pageSizeBytes,
  });
}

/**
 * The CPU's view of memory when processes run in their own address spaces.
 *
 * Every access is translated for whichever process is currently on the CPU, so
 * a context switch changes what the same address means without the CPU knowing
 * anything about it. An access made while no process is scheduled is a kernel
 * bug rather than a process fault, and says so.
 *
 * The CPU's port cannot tell an instruction fetch from a data read, so reads
 * ask for `read` permission. Code pages are readable, so fetching works, while
 * a write to a code page is still refused.
 */
export function createIsolatedMemory(
  memory: MemoryPort,
  spaces: AddressSpaces,
  currentPid: () => ProcessId | null,
): MemoryPort {
  const forward = (address: number, kind: AccessKind): Result<number> => {
    const pid = currentPid();
    if (pid === null) {
      return err(
        novaError({
          code: 'address-space/no-current-process',
          severity: 'fatal',
          message: `Memory access at 0x${address.toString(16)} with no process scheduled.`,
        }),
      );
    }
    return spaces.translate(pid, address, kind);
  };

  return {
    readByte(address) {
      const t = forward(address as number, 'read');
      return t.ok ? memory.readByte(asAddress(t.value)) : t;
    },
    readWord(address) {
      const t = forward(address as number, 'read');
      return t.ok ? memory.readWord(asAddress(t.value)) : t;
    },
    writeWord(address, value) {
      const t = forward(address as number, 'write');
      return t.ok ? memory.writeWord(asAddress(t.value), value) : t;
    },
  };
}
