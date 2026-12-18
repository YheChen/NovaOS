import { diagnostic, type Diagnostic, type SourceSpan } from '@novaos/shared';
import type { BinaryOperator } from './ast';
import type { IRFunction, IRInstruction, IRModule, IRTerminator } from './ir';
import { allocateRegisters, SCRATCH_A, SCRATCH_B } from './registers';

export interface CodegenResult {
  readonly asm: string;
  /** Source span for each generated assembly line (1 entry per line, may be null). */
  readonly lineSpans: (SourceSpan | null)[];
  readonly diagnostics: Diagnostic[];
}

const BINARY_OPCODE: Record<BinaryOperator, string> = {
  '+': 'ADD',
  '-': 'SUB',
  '*': 'MUL',
  '/': 'DIV',
  '%': 'MOD',
  '==': 'CEQ',
  '!=': 'CNE',
  '<': 'CLT',
  '<=': 'CLE',
  '>': 'CGT',
  '>=': 'CGE',
  '&&': 'AND',
  '||': 'OR',
  '&': 'BAND',
  '|': 'BOR',
  '^': 'BXOR',
  '<<': 'SHL',
  '>>': 'SHR',
};

const MAX_SLOTS = 32; // displacement must fit a signed byte: -4*(31+1) = -128

/** Lower an optimized IR module to NovaASM with line→source-span tracking. */
export function generateAssembly(module: IRModule): CodegenResult {
  const lines: string[] = [];
  const lineSpans: (SourceSpan | null)[] = [];
  const diagnostics: Diagnostic[] = [];

  const emit = (text: string, span: SourceSpan | null = null): void => {
    lines.push(text);
    lineSpans.push(span);
  };

  emit('.global _start');
  emit('');
  emit('_start:');
  emit('  CALL main');
  emit('  HALT');
  emit('');

  for (const fn of module.functions) {
    lowerFunction(fn, emit, diagnostics);
    emit('');
  }

  return { asm: lines.join('\n'), lineSpans, diagnostics };
}

type Emit = (text: string, span?: SourceSpan | null) => void;

/**
 * How a temporary is reached: either it lives in a register, or it has to be
 * moved through one.
 */
interface Values {
  /** A register holding the temporary's value, loading it into `scratch` if spilled. */
  read(temp: number, scratch: number, span: SourceSpan | null): string;
  /** The register to compute a result into: its own, or `scratch` to be stored after. */
  target(temp: number, scratch: number): string;
  /** Store a result back, when it was computed into a scratch register. */
  commit(temp: number, scratch: number, span: SourceSpan | null): void;
  /** Put a temporary into one specific register, for a syscall argument. */
  into(temp: number, register: number, span: SourceSpan | null): void;
  /** Move a specific register into a temporary's home, storing it if spilled. */
  from(temp: number, register: number, span: SourceSpan | null): void;
}

function lowerFunction(fn: IRFunction, emit: Emit, diagnostics: Diagnostic[]): void {
  // Lay out locals accounting for array sizes; each local starts at a slot equal
  // to the sum of the sizes of the locals before it.
  const slotStart: number[] = [];
  let localSlots = 0;
  for (const l of fn.locals) {
    slotStart[l.id] = localSlots;
    localSlots += l.size;
  }

  /*
   * Temporaries live in registers where one is free, and share stack slots
   * where none is. Only what spills costs a slot, so the frame is sized by the
   * values that could not be kept in the register file.
   */
  const allocation = allocateRegisters(fn);
  const slotCount = localSlots + allocation.slotCount;
  if (slotCount > MAX_SLOTS) {
    diagnostics.push(
      diagnostic({
        severity: 'error',
        code: 'codegen/frame-too-large',
        message: `Function \`${fn.name}\` needs ${slotCount} stack slots; the Version 1 frame supports at most ${MAX_SLOTS}.`,
        source: { line: fn.sourceSpan.start.line, column: fn.sourceSpan.start.column },
      }),
    );
    return;
  }

  const frameBytes = slotCount * 4;
  const off = (slot: number): number => -4 * (slot + 1);
  const localOff = (localId: number): number => off(slotStart[localId] ?? localId);
  const tempOff = (tempId: number): number => {
    const slot = allocation.slotOf[tempId];
    return off(localSlots + (slot !== undefined && slot >= 0 ? slot : 0));
  };
  const homeOf = (tempId: number): number => {
    const r = allocation.regOf[tempId];
    return r !== undefined && r >= 0 ? r : -1;
  };

  const values: Values = {
    read(temp, scratch, span) {
      const home = homeOf(temp);
      if (home >= 0) return `R${home}`;
      emit(`  LOAD R${scratch}, BP, ${tempOff(temp)}`, span);
      return `R${scratch}`;
    },
    target(temp, scratch) {
      const home = homeOf(temp);
      return `R${home >= 0 ? home : scratch}`;
    },
    commit(temp, scratch, span) {
      if (homeOf(temp) < 0) emit(`  STORE R${scratch}, BP, ${tempOff(temp)}`, span);
    },
    into(temp, register, span) {
      const home = homeOf(temp);
      if (home === register) return;
      if (home >= 0) emit(`  MOVR R${register}, R${home}`, span);
      else emit(`  LOAD R${register}, BP, ${tempOff(temp)}`, span);
    },
    from(temp, register, span) {
      const home = homeOf(temp);
      if (home === register) return;
      if (home >= 0) emit(`  MOVR R${home}, R${register}`, span);
      else emit(`  STORE R${register}, BP, ${tempOff(temp)}`, span);
    },
  };

  emit(`${fn.name}:`, fn.sourceSpan);
  // Prologue.
  emit('  PUSH BP');
  emit('  MOVR BP, SP');
  if (frameBytes > 0) {
    emit(`  LDI R${SCRATCH_A}, ${frameBytes}`);
    emit(`  SUB SP, SP, R${SCRATCH_A}`);
  }
  // Copy parameters from the caller frame into their local slots.
  for (let i = 0; i < fn.paramCount; i += 1) {
    emit(`  LOAD R${SCRATCH_A}, BP, ${8 + 4 * i}`);
    emit(`  STORE R${SCRATCH_A}, BP, ${localOff(i)}`);
  }

  for (const block of fn.blocks) {
    emit(`${block.label}:`);
    for (const ins of block.instructions) lowerInstruction(ins, emit, values, localOff);
    lowerTerminator(block.terminator, fn, emit, values);
  }
}

function lowerInstruction(
  ins: IRInstruction,
  emit: Emit,
  v: Values,
  localOff: (l: number) => number,
): void {
  const s = ins.span;
  switch (ins.kind) {
    case 'const': {
      const dest = v.target(ins.target, SCRATCH_A);
      if (ins.value <= 255) {
        emit(`  MOV ${dest}, ${ins.value}`, s);
      } else if (ins.value <= 0xffff) {
        emit(`  LDI ${dest}, ${ins.value}`, s);
      } else {
        // Compose a full 32-bit constant: dest = (high << 16) + low.
        emit(`  LDI R${SCRATCH_B}, ${ins.value & 0xffff}`, s);
        emit(`  LDIH ${dest}, ${(ins.value >>> 16) & 0xffff}`, s);
        emit(`  ADD ${dest}, ${dest}, R${SCRATCH_B}`, s);
      }
      v.commit(ins.target, SCRATCH_A, s);
      break;
    }
    case 'load': {
      const dest = v.target(ins.target, SCRATCH_A);
      emit(`  LOAD ${dest}, BP, ${localOff(ins.local)}`, s);
      v.commit(ins.target, SCRATCH_A, s);
      break;
    }
    case 'store': {
      const src = v.read(ins.value, SCRATCH_A, s);
      emit(`  STORE ${src}, BP, ${localOff(ins.local)}`, s);
      break;
    }
    case 'binary': {
      const left = v.read(ins.left, SCRATCH_A, s);
      const right = v.read(ins.right, SCRATCH_B, s);
      // Both sources are read before the destination is written, so a
      // destination that reuses one of them is safe.
      const dest = v.target(ins.target, SCRATCH_A);
      emit(`  ${BINARY_OPCODE[ins.op]} ${dest}, ${left}, ${right}`, s);
      v.commit(ins.target, SCRATCH_A, s);
      break;
    }
    case 'unary': {
      const operand = v.read(ins.operand, SCRATCH_A, s);
      const dest = v.target(ins.target, SCRATCH_A);
      emit(ins.op === '-' ? `  NEG ${dest}, ${operand}` : `  NOT ${dest}, ${operand}`, s);
      v.commit(ins.target, SCRATCH_A, s);
      break;
    }
    case 'call': {
      lowerCall(ins, emit, v, localOff);
      break;
    }
    case 'loadElem': {
      const index = v.read(ins.index, SCRATCH_A, s);
      emit(`  MOV R${SCRATCH_B}, 2`, s);
      emit(`  SHL R${SCRATCH_B}, ${index}, R${SCRATCH_B}`, s); // scratch B = index * 4
      emit(`  MOVR R${SCRATCH_A}, BP`, s);
      emit(`  SUB R${SCRATCH_A}, R${SCRATCH_A}, R${SCRATCH_B}`, s); // A = BP - index*4
      // Scratch B is free again: its value was consumed by the subtraction.
      const dest = v.target(ins.target, SCRATCH_B);
      emit(`  LOAD ${dest}, R${SCRATCH_A}, ${localOff(ins.local)}`, s);
      v.commit(ins.target, SCRATCH_B, s);
      break;
    }
    case 'storeElem': {
      const index = v.read(ins.index, SCRATCH_A, s);
      emit(`  MOV R${SCRATCH_B}, 2`, s);
      emit(`  SHL R${SCRATCH_B}, ${index}, R${SCRATCH_B}`, s);
      emit(`  MOVR R${SCRATCH_A}, BP`, s);
      emit(`  SUB R${SCRATCH_A}, R${SCRATCH_A}, R${SCRATCH_B}`, s);
      const value = v.read(ins.value, SCRATCH_B, s);
      emit(`  STORE ${value}, R${SCRATCH_A}, ${localOff(ins.local)}`, s);
      break;
    }
    case 'print': {
      v.into(ins.value, SCRATCH_A, s);
      emit('  SYSCALL 0', s);
      break;
    }
  }
}

/**
 * Calls, in three flavours: builtins that become a syscall, builtins that
 * become direct memory access, and real calls into compiled code.
 */
function lowerCall(
  ins: Extract<IRInstruction, { kind: 'call' }>,
  emit: Emit,
  v: Values,
  localOff: (l: number) => number,
): void {
  const s = ins.span;
  const arg = (i: number): number => ins.args[i] as number;

  // A syscall reads its arguments from R0 (and R1), and writes only R0.
  const syscall = (id: number, argCount: number): void => {
    if (argCount > 0) v.into(arg(0), SCRATCH_A, s);
    if (argCount > 1) v.into(arg(1), SCRATCH_B, s);
    emit(`  SYSCALL ${id}`, s);
    if (ins.target !== null) v.from(ins.target, SCRATCH_A, s);
  };

  switch (ins.callee) {
    case 'malloc':
      return syscall(1, 1);
    case 'free':
      return syscall(2, 1);
    case 'sleep':
      return syscall(5, 1);
    case 'yield':
      return syscall(6, 0);
    case 'lock':
      return syscall(7, 1);
    case 'unlock':
      return syscall(8, 1);
    case 'shared':
      return syscall(9, 1);
    case 'send':
      return syscall(10, 2);
    case 'receive':
      return syscall(11, 1);
    case 'peek': {
      const address = v.read(arg(0), SCRATCH_B, s);
      const dest = v.target(ins.target as number, SCRATCH_A);
      emit(`  LOAD ${dest}, ${address}, 0`, s);
      if (ins.target !== null) v.commit(ins.target, SCRATCH_A, s);
      return;
    }
    case 'poke': {
      const address = v.read(arg(0), SCRATCH_B, s);
      const value = v.read(arg(1), SCRATCH_A, s);
      emit(`  STORE ${value}, ${address}, 0`, s);
      return;
    }
    default:
      break;
  }

  /*
   * A real call. Arguments go right-to-left; argument i is read by the callee
   * at [BP+8+4i]. Nothing live past this point is in a register - the
   * allocator spills anything that has to survive a call - so the callee is
   * free to use the whole register file.
   */
  for (let i = ins.args.length - 1; i >= 0; i -= 1) {
    const value = v.read(arg(i), SCRATCH_A, s);
    emit(`  PUSH ${value}`, s);
  }
  emit(`  CALL ${ins.callee}`, s);
  if (ins.args.length > 0) {
    emit(`  LDI R${SCRATCH_B}, ${ins.args.length * 4}`, s);
    emit(`  ADD SP, SP, R${SCRATCH_B}`, s);
  }
  if (ins.target !== null) v.from(ins.target, SCRATCH_A, s);
  void localOff;
}

function lowerTerminator(term: IRTerminator, fn: IRFunction, emit: Emit, v: Values): void {
  const labelOf = (id: number): string =>
    fn.blocks.find((b) => b.id === id)?.label ?? `${fn.name}_bb${id}`;
  switch (term.kind) {
    case 'return':
      if (term.value !== null) v.into(term.value, SCRATCH_A, term.span);
      else emit(`  MOV R${SCRATCH_A}, 0`, term.span);
      emit('  MOVR SP, BP', term.span);
      emit('  POP BP', term.span);
      emit('  RET', term.span);
      break;
    case 'jump':
      emit(`  JMP ${labelOf(term.target)}`, term.span);
      break;
    case 'branch': {
      const condition = v.read(term.condition, SCRATCH_A, term.span);
      emit(`  JZ ${condition}, ${labelOf(term.elseBlock)}`, term.span);
      emit(`  JMP ${labelOf(term.thenBlock)}`, term.span);
      break;
    }
  }
}
