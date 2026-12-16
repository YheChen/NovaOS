import { useState } from 'react';
import type { RegisterFileSnapshot } from '@novaos/cpu';
import type { DebuggerSnapshot, ProcessView, HeapView as HeapViewData } from '@novaos/debugger';
import { StackView } from './StackView';
import { ProcessTable } from './ProcessTable';
import { HeapView } from './HeapView';

export interface DebugActions {
  stepInstruction: () => void;
  stepLine: () => void;
  stepInto: () => void;
  stepOut: () => void;
  continueExecution: () => void;
  stepBack: () => void;
  restart: () => void;
  jumpToStep: (step: number) => void;
  addWatch: (expression: string) => void;
}

const REG_KEYS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'pc', 'sp', 'bp', 'ir'] as const;

/** Why the session is sitting where it is, said in words rather than in a tag. */
const PAUSE_REASONS: Record<DebuggerSnapshot['pauseReason'], string> = {
  entry: 'paused at the entry point',
  step: 'paused after a step',
  breakpoint: 'stopped at a breakpoint',
  exception: 'stopped by an exception',
  paused: 'paused',
  terminated: 'the program has exited',
};

export function DebuggerPanel({
  snapshot,
  previousRegisters,
  totalSteps = 0,
  readWord,
  processView,
  heapView,
  source,
  actions,
}: {
  snapshot: DebuggerSnapshot | null;
  previousRegisters?: RegisterFileSnapshot | null;
  totalSteps?: number;
  readWord?: (address: number) => number | null;
  processView?: ProcessView | null;
  heapView?: HeapViewData | null;
  source: string;
  actions: DebugActions;
}) {
  const [watchInput, setWatchInput] = useState('');

  if (!snapshot) {
    return (
      <div className="panel" style={{ flex: 1, minHeight: 0 }}>
        <div className="panel-title">Debugger</div>
        <div className="panel-body is-empty">
          <div className="empty-state">
            <span className="glyph">▸</span>
            <span className="title">No debug session</span>
            <span className="hint">
              Press Debug to pause the program at its entry point, then walk it one step at a time.
            </span>
          </div>
        </div>
      </div>
    );
  }

  const done = snapshot.state === 'terminated';
  const line = snapshot.currentLocation?.sourceLine ?? null;

  return (
    <div className="panel" style={{ flex: 1, minHeight: 0 }}>
      <div className="panel-title">
        Debugger
        <span className={`statebadge ${snapshot.state}`}>{snapshot.state}</span>
        <span className="detail">{PAUSE_REASONS[snapshot.pauseReason]}</span>
      </div>
      <div className="panel-body" style={{ flex: 1 }}>
        <div className="debug-controls">
          <button onClick={actions.stepInstruction} disabled={done}>
            Step instruction
          </button>
          <button onClick={actions.stepLine} disabled={done}>
            Step over
          </button>
          <button onClick={actions.stepInto} disabled={done}>
            Step into
          </button>
          <button onClick={actions.stepOut} disabled={done}>
            Step out
          </button>
          <button onClick={actions.continueExecution} disabled={done}>
            Continue
          </button>
          <button onClick={actions.stepBack}>Step back</button>
          <button onClick={actions.restart}>Restart</button>
        </div>

        <SourceView source={source} currentLine={line} />

        <h4 className="muted">Registers</h4>
        <table>
          <tbody>
            {REG_KEYS.map((k) => {
              const changed = previousRegisters
                ? previousRegisters[k] !== snapshot.registers[k]
                : false;
              return (
                <tr key={k} className={changed ? 'reg-changed' : undefined}>
                  <th>{k.toUpperCase()}</th>
                  <td className="num">{snapshot.registers[k]}</td>
                  <td className="num muted">
                    0x{(snapshot.registers[k] >>> 0).toString(16).padStart(8, '0')}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <h4 className="muted">Call stack</h4>
        {snapshot.callStack.length === 0 ? (
          <p className="empty">No frames yet.</p>
        ) : (
          <table>
            <tbody>
              {snapshot.callStack.map((f) => (
                <tr key={f.index}>
                  <td className="muted">#{f.index}</td>
                  <td>{f.functionName}</td>
                  <td className="muted">line {f.sourceLine ?? '?'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {readWord && <StackView snapshot={snapshot} readWord={readWord} />}

        {processView && <ProcessTable view={processView} />}

        {heapView && <HeapView view={heapView} />}

        <h4 className="muted">Watches</h4>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (watchInput.trim()) {
              actions.addWatch(watchInput.trim());
              setWatchInput('');
            }
          }}
        >
          <input
            type="text"
            className="watch-input"
            value={watchInput}
            onChange={(e) => setWatchInput(e.target.value)}
            placeholder="e.g. R0, mem[SP], BP - SP"
            aria-label="Add a watch expression"
          />
        </form>
        {snapshot.watches.length > 0 && (
          <table>
            <tbody>
              {snapshot.watches.map((w) => (
                <tr key={w.expression}>
                  <td>{w.expression}</td>
                  <td className="num">{w.available ? w.value : 'n/a'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <h4 className="muted">Timeline</h4>
        <p className="muted">
          Step <span className="val">{snapshot.timeline.cursor}</span>
          {totalSteps > 0 && (
            <>
              {' of '}
              <span className="val">{totalSteps}</span>
            </>
          )}
          {' · '}
          <span className="val">{snapshot.timeline.eventCount}</span> events recorded
        </p>
        {totalSteps > 0 && (
          <input
            type="range"
            className="scrubber"
            min={0}
            max={totalSteps}
            value={Math.min(snapshot.timeline.cursor, totalSteps)}
            onChange={(e) => actions.jumpToStep(Number(e.target.value))}
            aria-label="Scrub execution timeline"
          />
        )}
        {snapshot.output.trim() && (
          <>
            <h4 className="muted">Output</h4>
            <div className="terminal">{snapshot.output}</div>
          </>
        )}
      </div>
    </div>
  );
}

function SourceView({ source, currentLine }: { source: string; currentLine: number | null }) {
  const lines = source.split('\n');
  return (
    <pre className="source-view">
      {lines.map((text, i) => {
        const n = i + 1;
        return (
          <span key={n} className={`codeline ${n === currentLine ? 'current' : ''}`}>
            {String(n).padStart(2, ' ')} {text || ' '}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}
