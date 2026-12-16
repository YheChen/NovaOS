import { useState } from 'react';
import { MNEMONICS, isOpcode } from '@novaos/cpu';
import {
  formatIR,
  toInspectorSnapshot,
  type CompilationResult,
  type Token,
} from '@novaos/compiler';
import { CfgView } from './CfgView';

const STAGES = [
  'Diagnostics',
  'Tokens',
  'IR',
  'Optimized IR',
  'Optimizer',
  'CFG',
  'Assembly',
  'Bytecode',
  'Symbols',
] as const;
type Stage = (typeof STAGES)[number];

export interface OptimizeFlags {
  constantFolding: boolean;
  copyPropagation: boolean;
  deadCodeElimination: boolean;
}

const hex = (value: number, digits = 4): string =>
  `0x${(value >>> 0).toString(16).padStart(digits, '0')}`;

export function Inspector({
  compilation,
  optimize,
  onToggleOptimization,
}: {
  compilation: CompilationResult | null;
  optimize?: OptimizeFlags;
  onToggleOptimization?: (key: keyof OptimizeFlags) => void;
}) {
  const [stage, setStage] = useState<Stage>('Diagnostics');

  if (!compilation) {
    return (
      <div className="panel" style={{ flex: 1, minHeight: 0 }}>
        <div className="panel-title">Compiler inspector</div>
        <div className="panel-body is-empty">
          <div className="empty-state">
            <span className="glyph">{'{}'}</span>
            <span className="title">Nothing compiled yet</span>
            <span className="hint">
              Press Compile to stop the pipeline at every stage, from the token stream to the
              bytecode the VM will run.
            </span>
          </div>
        </div>
      </div>
    );
  }

  const snap = toInspectorSnapshot(compilation);
  const errors = compilation.diagnostics.filter((d) => d.severity === 'error').length;

  return (
    <div className="panel" style={{ flex: 1, minHeight: 0 }}>
      <div className="panel-title">
        Compiler inspector
        <span className="detail">
          {errors > 0
            ? `${errors} error${errors === 1 ? '' : 's'}`
            : `${compilation.bytecode?.instructions.length ?? 0} instructions`}
        </span>
      </div>
      <div className="tabs" role="tablist" aria-label="Compiler stage">
        {STAGES.map((s) => (
          <span
            key={s}
            role="tab"
            tabIndex={0}
            aria-selected={s === stage}
            className={`tab ${s === stage ? 'active' : ''}`}
            onClick={() => setStage(s)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setStage(s);
              }
            }}
          >
            {s}
          </span>
        ))}
      </div>
      <div className="panel-body" style={{ flex: 1 }}>
        {stage === 'Diagnostics' && <Diagnostics compilation={compilation} />}
        {stage === 'Tokens' && <Tokens tokens={snap.tokens} />}
        {stage === 'IR' &&
          (snap.ir ? (
            <pre>{formatIR(snap.ir)}</pre>
          ) : (
            <p className="empty">
              No IR yet. Fix the errors on the Diagnostics stage, then compile again.
            </p>
          ))}
        {stage === 'Optimized IR' &&
          (snap.optimizedIr ? (
            <pre>{formatIR(snap.optimizedIr)}</pre>
          ) : (
            <p className="empty">No optimized IR. The passes run only once the program compiles.</p>
          ))}
        {stage === 'Optimizer' && (
          <Optimizer
            compilation={compilation}
            optimize={optimize}
            onToggle={onToggleOptimization}
          />
        )}
        {stage === 'CFG' && <CfgView module={snap.optimizedIr ?? snap.ir} />}
        {stage === 'Assembly' &&
          (snap.assembly ? (
            <pre>{snap.assembly}</pre>
          ) : (
            <p className="empty">No assembly. The backend runs only once the program compiles.</p>
          ))}
        {stage === 'Bytecode' && <Bytecode compilation={compilation} />}
        {stage === 'Symbols' && <Symbols compilation={compilation} />}
      </div>
    </div>
  );
}

function Diagnostics({ compilation }: { compilation: CompilationResult }) {
  if (compilation.diagnostics.length === 0) {
    return (
      <div className="empty-state">
        <span className={`glyph ${compilation.success ? 'ok' : ''}`}>
          {compilation.success ? '✓' : '·'}
        </span>
        <span className="title">No diagnostics</span>
        <span className="hint">
          {compilation.success
            ? 'The program compiled cleanly. Pick a stage above to see what each phase produced.'
            : 'The compiler stopped without reporting anything. Pick a stage above to see how far it got.'}
        </span>
      </div>
    );
  }
  return (
    <div>
      {compilation.diagnostics.map((d, i) => (
        <div key={i} className={`diag ${d.severity}`}>
          <strong>{d.severity}</strong> {d.code}
          {d.source ? ` · line ${d.source.line}` : ''}
          <div>{d.message}</div>
          {d.hint ? <div className="muted">hint: {d.hint}</div> : null}
        </div>
      ))}
    </div>
  );
}

/** The token stream, one row per token, in the order the lexer produced them. */
function Tokens({ tokens }: { tokens: readonly Token[] }) {
  if (tokens.length === 0) return <p className="empty">No tokens. The file is empty.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th className="num">line</th>
          <th>kind</th>
          <th>lexeme</th>
        </tr>
      </thead>
      <tbody>
        {tokens.map((t, i) => (
          <tr key={i}>
            <td className="num muted">{t.span.start.line}</td>
            <td className="muted">{t.kind}</td>
            <td>{t.lexeme}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Bytecode({ compilation }: { compilation: CompilationResult }) {
  const bc = compilation.bytecode;
  if (!bc) {
    return <p className="empty">No bytecode. The assembler runs only once the program compiles.</p>;
  }
  return (
    <table>
      <thead>
        <tr>
          <th>addr</th>
          <th>opcode</th>
          <th className="num">a</th>
          <th className="num">b</th>
          <th className="num">c</th>
        </tr>
      </thead>
      <tbody>
        {bc.instructions.map((ins, i) => (
          <tr key={i}>
            <td className="muted">{hex(ins.address)}</td>
            <td>{isOpcode(ins.opcode) ? MNEMONICS[ins.opcode] : ins.opcode}</td>
            <td className="num">{ins.operandA}</td>
            <td className="num">{ins.operandB}</td>
            <td className="num">{ins.operandC}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const PASS_LABELS: { key: keyof OptimizeFlags; label: string }[] = [
  { key: 'constantFolding', label: 'Constant folding' },
  { key: 'copyPropagation', label: 'Copy propagation' },
  { key: 'deadCodeElimination', label: 'Dead code elimination' },
];

function Optimizer({
  compilation,
  optimize,
  onToggle,
}: {
  compilation: CompilationResult | null;
  optimize?: OptimizeFlags;
  onToggle?: (key: keyof OptimizeFlags) => void;
}) {
  if (!optimize || !onToggle) return <p className="empty">Optimizer controls are unavailable.</p>;
  return (
    <div>
      <p className="muted">
        Switch a pass off and the program recompiles, so you can read the difference in the IR.
      </p>
      {PASS_LABELS.map(({ key, label }) => (
        <label key={key} style={{ display: 'block', margin: '3px 0', cursor: 'pointer' }}>
          <input type="checkbox" checked={optimize[key]} onChange={() => onToggle(key)} /> {label}
        </label>
      ))}
      <h4 className="muted">Applied this compile</h4>
      {!compilation || compilation.optimizationPasses.length === 0 ? (
        <p className="empty">No passes ran on this compile.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>pass</th>
              <th className="num">changes</th>
            </tr>
          </thead>
          <tbody>
            {compilation.optimizationPasses.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td className="num">{p.changes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Symbols({ compilation }: { compilation: CompilationResult }) {
  const syms = compilation.bytecode?.symbols.symbols ?? [];
  if (syms.length === 0) {
    return <p className="empty">No symbols. The table is written once the program compiles.</p>;
  }
  return (
    <table>
      <thead>
        <tr>
          <th>name</th>
          <th className="num">address</th>
          <th>global</th>
        </tr>
      </thead>
      <tbody>
        {syms.map((s) => (
          <tr key={s.name}>
            <td>{s.name}</td>
            <td className="num muted">{hex(s.address)}</td>
            <td>{s.global ? '✓' : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
