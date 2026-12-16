import { useEffect, useRef, useState } from 'react';
import type { RegisterFileSnapshot } from '@novaos/cpu';
import { compileToyC, type CompilationResult } from '@novaos/compiler';
import { createProgramRunner, type ProgramRunner } from '@novaos/simulator';
import { EXAMPLES } from '@novaos/examples';
import {
  createDebugger,
  type DebugController,
  type DebuggerSnapshot,
  type DebugProgram,
} from '@novaos/debugger';
import { Inspector } from './components/Inspector';
import { DebuggerPanel, type DebugActions } from './components/DebuggerPanel';
import { CodeEditor } from './components/CodeEditor';
import { ConcurrencyLab } from './components/ConcurrencyLab';
import { SchedulerComparison } from './components/SchedulerComparison';
import { PagingVisualizer } from './components/PagingVisualizer';
import { FilesLab } from './components/FilesLab';
import { GuidedTutorials } from './components/GuidedTutorials';

const DEFAULT_SOURCE = `int main() {
  int a = 5;
  int b = 10;
  int c = a + b;
  print(c);
  return 0;
}
`;

type View = 'workspace' | 'concurrency' | 'scheduler' | 'paging' | 'files' | 'tutorials';

/** The workspace and the full-width labs, in the order they appear as tabs. */
const VIEWS = [
  { id: 'workspace', label: 'Workspace', testId: 'toggle-workspace' },
  { id: 'concurrency', label: 'Concurrency', testId: 'toggle-concurrency' },
  { id: 'scheduler', label: 'Scheduler', testId: 'toggle-scheduler' },
  { id: 'paging', label: 'Virtual memory', testId: 'toggle-paging' },
  { id: 'files', label: 'Files', testId: 'toggle-files' },
  { id: 'tutorials', label: 'Tutorials', testId: 'toggle-tutorials' },
] as const satisfies ReadonlyArray<{ id: View; label: string; testId: string }>;

const FILE = 'main.c';
const SHARE_PREFIX = 'src=';

function encodeSource(src: string): string {
  return btoa(encodeURIComponent(src));
}
function decodeSourceFromHash(): string | null {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash.startsWith(SHARE_PREFIX)) return null;
  try {
    return decodeURIComponent(atob(hash.slice(SHARE_PREFIX.length)));
  } catch {
    return null;
  }
}

const STORAGE_KEY = 'novaos.source';

// Initial program: a shared permalink wins, then the auto-saved local copy, then
// the default. Persistence uses localStorage (the spec's "local provider").
function loadInitialSource(): string {
  const shared = decodeSourceFromHash();
  if (shared !== null) return shared;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved !== null) return saved;
  } catch {
    // localStorage unavailable (e.g. private mode); fall through.
  }
  return DEFAULT_SOURCE;
}

function buildDebugProgram(compilation: CompilationResult): DebugProgram | null {
  if (!compilation.bytecode || !compilation.sourceMap) return null;
  const lineMap = compilation.sourceMap.entries
    .filter((e) => e.sourceLine !== null)
    .map((e) => ({ address: e.bytecodeAddress, line: e.sourceLine as number }));
  return { bytecode: compilation.bytecode, lineMap };
}

export function App() {
  const [view, setView] = useState<View>('workspace');
  const [source, setSource] = useState<string>(loadInitialSource);
  const [compilation, setCompilation] = useState<CompilationResult | null>(null);
  const [output, setOutput] = useState('');
  const [runStatus, setRunStatus] = useState('');
  const [dbgSnapshot, setDbgSnapshot] = useState<DebuggerSnapshot | null>(null);
  const [prevRegisters, setPrevRegisters] = useState<RegisterFileSnapshot | null>(null);
  const [breakpointLines, setBreakpointLines] = useState<number[]>([]);
  const [optimize, setOptimize] = useState({
    constantFolding: true,
    copyPropagation: true,
    deadCodeElimination: true,
  });

  // Auto-save the program so it survives a refresh.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, source);
    } catch {
      // ignore quota / private-mode errors
    }
  }, [source]);

  const runnerRef = useRef<ProgramRunner>(createProgramRunner());
  const dbgRef = useRef<DebugController | null>(null);
  const snapRef = useRef<DebuggerSnapshot | null>(null);
  const bpIdsRef = useRef<Map<number, number>>(new Map());

  // Publish a new debugger snapshot, remembering the prior registers so the UI
  // can highlight what changed on the last step.
  const applySnapshot = (next: DebuggerSnapshot) => {
    setPrevRegisters(snapRef.current ? snapRef.current.registers : null);
    snapRef.current = next;
    setDbgSnapshot(next);
  };

  const compile = (): CompilationResult => {
    const result = compileToyC(source, { fileName: FILE, optimize });
    setCompilation(result);
    return result;
  };

  const toggleOptimization = (key: keyof typeof optimize) => {
    const next = { ...optimize, [key]: !optimize[key] };
    setOptimize(next);
    setCompilation(compileToyC(source, { fileName: FILE, optimize: next }));
  };

  const run = () => {
    const result = compile();
    const report = runnerRef.current.run(FILE, source);
    setOutput(report.output);
    setRunStatus(
      report.ok
        ? `exit ${report.exitCode ?? 0}`
        : `compile error: ${report.diagnostics.length} diagnostic(s)`,
    );
    void result;
  };

  const startDebug = () => {
    const result = compile();
    const program = buildDebugProgram(result);
    if (!program) {
      dbgRef.current = null;
      snapRef.current = null;
      setPrevRegisters(null);
      setDbgSnapshot(null);
      setRunStatus('Cannot debug: fix compile errors first.');
      return;
    }
    const controller = createDebugger(program);
    dbgRef.current = controller;
    // Apply the gutter breakpoints to the fresh session.
    bpIdsRef.current = new Map();
    for (const line of breakpointLines) {
      bpIdsRef.current.set(line, controller.addLineBreakpoint(line));
    }
    snapRef.current = null;
    applySnapshot(controller.getSnapshot());
    setRunStatus('Debug session started (paused at entry).');
  };

  const toggleBreakpoint = (line: number) => {
    setBreakpointLines((lines) => {
      const has = lines.includes(line);
      const controller = dbgRef.current;
      if (has) {
        const id = bpIdsRef.current.get(line);
        if (controller && id !== undefined) controller.removeBreakpoint(id);
        bpIdsRef.current.delete(line);
        return lines.filter((l) => l !== line);
      }
      if (controller) bpIdsRef.current.set(line, controller.addLineBreakpoint(line));
      return [...lines, line].sort((a, b) => a - b);
    });
  };

  const withController = (fn: (c: DebugController) => DebuggerSnapshot) => () => {
    const controller = dbgRef.current;
    if (controller) applySnapshot(fn(controller));
  };

  const loadExample = (id: string) => {
    const ex = EXAMPLES.find((e) => e.id === id);
    if (!ex) return;
    setSource(ex.source);
    setCompilation(null);
    setOutput('');
    setRunStatus(`Loaded example: ${ex.title}`);
    dbgRef.current = null;
    snapRef.current = null;
    setDbgSnapshot(null);
    setPrevRegisters(null);
  };

  const share = () => {
    const url = `${window.location.origin}${window.location.pathname}#${SHARE_PREFIX}${encodeSource(source)}`;
    window.history.replaceState(null, '', url);
    void navigator.clipboard?.writeText(url);
    setRunStatus('Shareable link copied to clipboard.');
  };

  const actions: DebugActions = {
    stepInstruction: withController((c) => c.stepInstruction()),
    stepLine: withController((c) => c.stepLine()),
    stepInto: withController((c) => c.stepInto()),
    stepOut: withController((c) => c.stepOut()),
    continueExecution: withController((c) => c.continueExecution()),
    stepBack: withController((c) => c.stepBack()),
    restart: withController((c) => c.restart()),
    jumpToStep: (step) => withController((c) => c.jumpToStep(step))(),
    addWatch: (expression) =>
      withController((c) => {
        c.addWatch(expression);
        return c.getSnapshot();
      })(),
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>NovaOS</h1>
          <span className="tag">deterministic OS laboratory</span>
        </div>
        <div className="toolbar">
          <select
            className="gallery"
            value=""
            onChange={(e) => loadExample(e.target.value)}
            data-testid="gallery"
            aria-label="Load an example program"
          >
            <option value="" disabled>
              Load example
            </option>
            {EXAMPLES.filter((e) => e.language === 'toy-c').map((e) => (
              <option key={e.id} value={e.id}>
                {e.title}
              </option>
            ))}
          </select>
          <span className="rule" aria-hidden="true" />
          <button className="primary" onClick={compile} data-testid="compile">
            Compile
          </button>
          <button onClick={run} data-testid="run">
            Run
          </button>
          <button onClick={startDebug} data-testid="debug">
            Debug
          </button>
          <button className="ghost" onClick={share} data-testid="share">
            Share
          </button>
        </div>
      </header>

      {/*
        Where you are belongs on its own line. These used to be five more
        buttons in the toolbar, identical to the four verbs beside them, and
        the row wrapped onto a second line at anything under a wide window.
      */}
      <nav className="viewtabs" role="tablist" aria-label="Workspace and labs">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            role="tab"
            className="viewtab"
            aria-selected={view === v.id}
            data-testid={v.testId}
            onClick={() => setView(v.id)}
          >
            {v.label}
          </button>
        ))}
      </nav>

      {view === 'concurrency' && <ConcurrencyLab />}
      {view === 'scheduler' && <SchedulerComparison />}
      {view === 'paging' && <PagingVisualizer />}
      {view === 'files' && <FilesLab />}
      {view === 'tutorials' && (
        <GuidedTutorials
          onLoadStep={(src) => {
            setSource(src);
            setView('workspace');
          }}
        />
      )}

      <div className="layout" style={view !== 'workspace' ? { display: 'none' } : undefined}>
        <div className="column">
          <div className="panel" style={{ flex: 1, minHeight: 0 }}>
            <div className="panel-title">
              Editor
              <span className="detail">{FILE}</span>
            </div>
            <div style={{ flex: 1, minHeight: 0 }} data-testid="editor">
              <CodeEditor
                value={source}
                onChange={setSource}
                diagnostics={compilation?.diagnostics ?? []}
                currentLine={dbgSnapshot?.currentLocation?.sourceLine ?? null}
                breakpointLines={breakpointLines}
                onToggleBreakpoint={toggleBreakpoint}
              />
            </div>
          </div>
          <div className="panel">
            <div className="panel-title">
              Output
              {runStatus ? <span className="detail">{runStatus}</span> : null}
            </div>
            {/*
              Program output is machine-produced, so it keeps the monospace
              terminal. An empty run is not output, so it does not pretend to
              be: it says what will land here and how to make it happen.
            */}
            {output ? (
              <div className="terminal" data-testid="output">
                {output}
              </div>
            ) : (
              <div className="panel-body is-empty" data-testid="output">
                <div className="empty-state">
                  <span className="glyph">›</span>
                  <span className="title">Nothing printed yet</span>
                  <span className="hint">
                    Press Run. Whatever the program writes appears here, exactly as the VM emits it.
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="column">
          <Inspector
            compilation={compilation}
            optimize={optimize}
            onToggleOptimization={toggleOptimization}
          />
        </div>

        <div className="column">
          <DebuggerPanel
            snapshot={dbgSnapshot}
            previousRegisters={prevRegisters}
            totalSteps={dbgRef.current?.getTotalSteps() ?? 0}
            readWord={(a) => dbgRef.current?.readWord(a) ?? null}
            processView={dbgSnapshot ? (dbgRef.current?.getProcessView() ?? null) : null}
            heapView={dbgSnapshot ? (dbgRef.current?.getHeapView() ?? null) : null}
            source={source}
            actions={actions}
          />
        </div>
      </div>
    </div>
  );
}
