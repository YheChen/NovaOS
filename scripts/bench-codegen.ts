/**
 * Code-generation benchmark.
 *
 * Compiles a fixed set of Toy C programs and reports two numbers for each:
 * how many instructions the compiler emitted (static size) and how many the
 * CPU actually executed (dynamic work). The program's output is printed too,
 * because a code generator that produces fewer instructions and the wrong
 * answer has not improved anything.
 *
 * Run with `pnpm bench:codegen`. To compare against another commit, run it on
 * both and diff the tables.
 */
import { compileToyC } from '../packages/compiler/src/compile';
import { createNovaRuntime } from '../packages/simulator/src/runtime';

interface Program {
  readonly name: string;
  readonly source: string;
}

const PROGRAMS: Program[] = [
  {
    name: 'arithmetic',
    source: 'int main() { int a = 5; int b = 10; int c = a * b + a - b; print(c); return 0; }',
  },
  {
    name: 'loop',
    source:
      'int main() { int s = 0; int i = 0; while (i < 50) { s = s + i * 2; i = i + 1; } print(s); return 0; }',
  },
  {
    name: 'nested-expr',
    source:
      'int main() { int a=1; int b=2; int c=3; int d=4; print(((a+b)*(c+d)) - ((a*c)+(b*d))); return 0; }',
  },
  {
    name: 'recursion',
    source:
      'int fib(int n) { if (n < 2) { return n; } return fib(n-1) + fib(n-2); } int main() { print(fib(12)); return 0; }',
  },
  {
    name: 'array',
    source:
      'int main() { int xs[10]; int i = 0; while (i < 10) { xs[i] = i * i; i = i + 1; } int s = 0; int j = 0; while (j < 10) { s = s + xs[j]; j = j + 1; } print(s); return 0; }',
  },
  {
    name: 'calls',
    source:
      'int add(int a, int b) { return a + b; } int main() { int t = 0; int i = 0; while (i < 20) { t = add(t, i); i = i + 1; } print(t); return 0; }',
  },
  {
    name: 'conditionals',
    source:
      'int main() { int i = 0; int c = 0; while (i < 40) { if (i % 3 == 0) { c = c + 1; } else { c = c + 2; } i = i + 1; } print(c); return 0; }',
  },
];

interface Row {
  readonly name: string;
  readonly staticCount: number;
  readonly dynamicCount: number;
  readonly output: string;
}

function measure(program: Program): Row {
  const compiled = compileToyC(program.source, { fileName: `${program.name}.c` });
  if (!compiled.bytecode) {
    const errors = compiled.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => d.message)
      .join('; ');
    throw new Error(`${program.name} failed to compile: ${errors}`);
  }

  const runtime = createNovaRuntime({ scheduler: 'fifo', maxSteps: 5_000_000 });
  runtime.boot();
  runtime.spawn(program.name, {
    code: compiled.bytecode.code,
    entryPoint: compiled.bytecode.entryPoint,
  });
  const result = runtime.run();

  return {
    name: program.name,
    staticCount: compiled.bytecode.instructions.length,
    dynamicCount: result.steps,
    output: runtime.getOutput().trim(),
  };
}

function main(): void {
  const rows = PROGRAMS.map(measure);
  const width = Math.max(...rows.map((r) => r.name.length), 'program'.length);

  const line = (name: string, a: string, b: string, c: string): string =>
    `${name.padEnd(width)}  ${a.padStart(8)}  ${b.padStart(9)}  ${c}`;

  console.log(line('program', 'static', 'executed', 'output'));
  console.log('-'.repeat(width + 2 + 8 + 2 + 9 + 2 + 6));
  for (const row of rows) {
    console.log(
      line(row.name, String(row.staticCount), String(row.dynamicCount), row.output || '(none)'),
    );
  }

  const totalStatic = rows.reduce((sum, r) => sum + r.staticCount, 0);
  const totalDynamic = rows.reduce((sum, r) => sum + r.dynamicCount, 0);
  console.log('-'.repeat(width + 2 + 8 + 2 + 9 + 2 + 6));
  console.log(line('total', String(totalStatic), String(totalDynamic), ''));
}

main();
