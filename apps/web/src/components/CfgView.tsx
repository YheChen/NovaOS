import type { IRModule, IRBasicBlock, IRFunction } from '@novaos/compiler';

/** A lightweight control-flow graph: basic blocks and their successor edges. */
export function CfgView({ module }: { module: IRModule | null }) {
  if (!module || module.functions.length === 0) {
    return (
      <div className="empty-state">
        <div className="glyph">→</div>
        <div className="title">No control-flow graph yet</div>
        <div className="hint">
          Compile a program to see its basic blocks and the edges between them.
        </div>
      </div>
    );
  }
  return (
    <div>
      {module.functions.map((fn) => (
        <FunctionCfg key={fn.name} fn={fn} />
      ))}
    </div>
  );
}

function FunctionCfg({ fn }: { fn: IRFunction }) {
  const labelOf = (id: number): string => fn.blocks.find((b) => b.id === id)?.label ?? `bb${id}`;
  const params = fn.locals
    .filter((l) => l.isParam)
    .map((l) => l.name)
    .join(', ');
  return (
    <section className="cfg-function">
      <h4 className="cfg-func">
        {fn.name}
        <span className="params">({params})</span>
      </h4>
      {fn.blocks.map((block) => (
        <div key={block.id} className="cfg-block">
          <div className="cfg-block-head">
            <span className="cfg-block-label">{block.label}</span>
            <span className="cfg-block-count">
              {block.instructions.length}{' '}
              {block.instructions.length === 1 ? 'instruction' : 'instructions'}
            </span>
          </div>
          <div className="cfg-edges">{edges(block, labelOf)}</div>
        </div>
      ))}
    </section>
  );
}

function edges(block: IRBasicBlock, labelOf: (id: number) => string): string {
  const t = block.terminator;
  switch (t.kind) {
    case 'return':
      return t.value === null ? 'return → exit' : 'return value → exit';
    case 'jump':
      return `→ ${labelOf(t.target)}`;
    case 'branch':
      return `true → ${labelOf(t.thenBlock)} · false → ${labelOf(t.elseBlock)}`;
  }
}
