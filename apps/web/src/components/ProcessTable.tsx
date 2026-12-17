import type { ProcessView } from '@novaos/debugger';

/** The kernel process table + scheduler ready queue during a debug run. */
export function ProcessTable({ view }: { view: ProcessView }) {
  return (
    <>
      <h4 className="muted">
        Processes · {view.algorithm}
        {view.quantumTicks !== null ? ` · quantum ${view.quantumTicks}` : ''}
      </h4>
      <table>
        <thead>
          <tr>
            <th className="num">PID</th>
            <th>Name</th>
            <th>State</th>
            <th className="num">Instructions</th>
          </tr>
        </thead>
        <tbody>
          {view.processes.map((p) => (
            <tr key={p.pid} className={p.pid === view.runningPid ? 'hl' : undefined}>
              <td className="num">{p.pid}</td>
              <td>{p.name}</td>
              <td className="muted">{p.state}</td>
              <td className="num">{p.instructionsExecuted}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted proc-queue">
        Ready queue:{' '}
        {view.readyQueue.length ? (
          <span className="mem-mono">{view.readyQueue.map((p) => `#${p}`).join(', ')}</span>
        ) : (
          'empty'
        )}
      </p>
    </>
  );
}
