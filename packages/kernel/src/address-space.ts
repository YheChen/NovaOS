import type { ProcessId, Result } from '@novaos/shared';
import type { ProcessMemoryMap } from './pcb';

/**
 * Where a process's own addresses live.
 *
 * Without an address space a process runs on physical addresses: its program
 * counter is the physical base of its code segment, and two processes are only
 * kept apart by the fact that the allocator handed them different bases. That
 * is separation by politeness, not isolation - nothing stops a stray pointer
 * from landing in another process's stack.
 *
 * With one, every process is built at the same virtual layout and the hardware
 * maps those addresses onto whichever physical frames that process actually
 * owns. Two processes read the same virtual address and get different bytes,
 * and an address outside the mapping has nowhere to go, so it faults.
 *
 * The kernel declares the port; it does not implement it. Translation belongs
 * to the MMU, and `@novaos/kernel` does not depend on `@novaos/mmu` - the
 * runtime that owns both supplies the implementation.
 */
export interface VirtualLayout {
  /** Virtual address of the process's entry point. */
  readonly entry: number;
  /** Virtual address one past the top of the stack, where SP starts. */
  readonly stackTop: number;
}

/** The kernel's shared-memory region, in the physical addresses it reserved. */
export interface SharedRegion {
  readonly base: number;
  readonly size: number;
}

export interface AddressSpaceManager {
  /**
   * Allocation granularity. A segment that straddles a page boundary cannot be
   * described by a page-table entry, so the kernel reserves whole pages.
   */
  readonly pageSizeBytes: number;
  /**
   * Builds the mapping for a newly created process, given the physical
   * segments the kernel reserved and loaded for it, and returns the virtual
   * addresses the process should start with.
   */
  install(pid: ProcessId, map: ProcessMemoryMap): Result<VirtualLayout>;
  /** Releases the mapping when the process is gone. */
  drop(pid: ProcessId): void;
  /**
   * Declares the shared-memory region, which is mapped into every address
   * space at one fixed virtual base.
   *
   * Shared memory is the one place where two processes are meant to see the
   * same bytes, so it is the one region that is not private: the same physical
   * frames appear in every process's page table. It belongs to the kernel
   * rather than to any process, so the kernel declares it - once, at boot,
   * before the first process is created.
   */
  installShared(region: SharedRegion): void;
  /**
   * The address a process would use for one of its own physical addresses, or
   * null when nothing in that process's space maps it.
   *
   * A syscall that hands a process an address has to hand it one the process
   * can actually dereference. `malloc` allocates inside the physical heap
   * segment and `shared` names a word in the physical shared region; both are
   * addresses the kernel can see and the process cannot. This turns one into
   * the process's own.
   */
  toVirtual(pid: ProcessId, physical: number): number | null;
  /**
   * The inverse: what one of a process's addresses really points at, or null
   * when the process's space does not map it. `free` needs this, because the
   * pointer it is given came back through `toVirtual` and the allocator only
   * knows physical addresses.
   */
  toPhysical(pid: ProcessId, virtual: number): number | null;
}
