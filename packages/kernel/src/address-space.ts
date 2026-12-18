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
}
