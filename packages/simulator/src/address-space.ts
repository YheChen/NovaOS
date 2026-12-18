import { ok, err, novaError, asAddress, type ProcessId, type Result } from '@novaos/shared';
import type { SimulationClock, DeterministicRandom } from '@novaos/shared';
import type { AddressSpaceManager, VirtualLayout, ProcessMemoryMap } from '@novaos/kernel';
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
 */

/** Where each segment sits in every process's virtual address space. */
export interface VirtualMapLayout {
  readonly codeBase: number;
  readonly dataBase: number;
  readonly heapBase: number;
  readonly stackBase: number;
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
  readonly kind: 'code' | 'data' | 'heap' | 'stack';
  readonly base: number;
  readonly size: number;
  readonly permissions: PagePermissions;
}

/** Page 0 is deliberately left unmapped, so a null dereference has nowhere to land. */
const DEFAULT_LAYOUT: VirtualMapLayout = {
  codeBase: 0x1000,
  dataBase: 0x2000,
  heapBase: 0x3000,
  stackBase: 0x4000,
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

  const rangesFor = (map: ProcessMemoryMap): VirtualRange[] => {
    const planned: Array<[MemorySegment | null, VirtualRange['kind'], number, PagePermissions]> = [
      [map.code, 'code', layout.codeBase, RX],
      [map.data, 'data', layout.dataBase, RW],
      [map.heap, 'heap', layout.heapBase, RW],
      [map.stack, 'stack', layout.stackBase, RW],
    ];
    const out: VirtualRange[] = [];
    for (const [segment, kind, base, permissions] of planned) {
      if (segment) out.push({ kind, base, size: segment.size, permissions });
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
    const segments: Array<[MemorySegment, VirtualRange]> = [];
    const pairs: Array<[MemorySegment | null, VirtualRange['kind']]> = [
      [map.code, 'code'],
      [map.data, 'data'],
      [map.heap, 'heap'],
      [map.stack, 'stack'],
    ];
    for (const [segment, kind] of pairs) {
      const range = ranges.find((r) => r.kind === kind);
      if (segment && range) segments.push([segment, range]);
    }

    /*
     * A segment that does not start on a page boundary would need its frames
     * offset within the page, which a VPN-to-PFN mapping cannot express. The
     * kernel's allocator is first-fit over raw bytes, so this is a real
     * possibility rather than a theoretical one: say so instead of mapping the
     * wrong bytes.
     */
    for (const [segment] of segments) {
      if (segment.base % pageSizeBytes !== 0) {
        return err(
          novaError({
            code: 'address-space/unaligned-segment',
            severity: 'recoverable',
            message:
              `Segment "${segment.label}" starts at 0x${segment.base.toString(16)}, which is not a ` +
              `multiple of the ${pageSizeBytes}-byte page size, so it cannot be mapped.`,
          }),
        );
      }
    }

    // The factory has to be installed with the table, on the first call for
    // this pid, because that is when the page table is created.
    const table = mmu.addressSpace(pid, permissionsFactory(ranges));

    for (const [segment, range] of segments) {
      const pages = Math.ceil(segment.size / pageSizeBytes);
      for (let i = 0; i < pages; i += 1) {
        const vpn = asVpn(Math.floor(range.base / pageSizeBytes) + i);
        const pfn = asPfn(Math.floor(segment.base / pageSizeBytes) + i);
        table.map(vpn, pfn, range.permissions);
      }
    }

    spaces.set(pid as number, ranges);

    const stack = ranges.find((r) => r.kind === 'stack');
    return ok({
      entry: layout.codeBase,
      stackTop: stack ? stack.base + stack.size : layout.stackBase,
    });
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

  const rangesOf = (pid: ProcessId): readonly VirtualRange[] => spaces.get(pid as number) ?? [];

  return ok({ install, drop, translate, rangesOf, layout, mmu, pageSizeBytes });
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
