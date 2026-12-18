import { useMemo, useState } from 'react';
import {
  compareSchedulers,
  PRESET_WORKLOADS,
  presetById,
  type AlgorithmRun,
  type ComparisonResult,
} from '@novaos/scheduler';

/** One hue per job, taken from the palette so the chart matches the rest of the app. */
const COLORS = [
  'var(--accent)',
  'var(--green)',
  'var(--yellow)',
  'var(--violet)',
  'var(--red)',
  'var(--text-dim)',
];
const colorFor = (pid: number): string => COLORS[pid % COLORS.length] as string;

/** An idle CPU is a gap in the chart, so it reads as a surface rather than a job. */
const IDLE_COLOR = 'var(--surface-3)';

/** Where the shared x-axis is labelled, as a fraction of the total run. */
const AXIS_STOPS = [0, 0.25, 0.5, 0.75, 1];

/** Best value per column drives the "best" highlight; lower is better except throughput. */
function bests(runs: readonly AlgorithmRun[]) {
  /*
   * A column where every algorithm ties has no winner worth marking. Throughput
   * ties across all seven on most workloads, and highlighting every row there
   * reads as a selected column rather than as a result.
   */
  const best = (pick: (r: AlgorithmRun) => number, choose: (v: number[]) => number) => {
    const values = runs.map(pick);
    if (values.length === 0) return null;
    const winner = choose(values);
    return values.every((v) => v === winner) ? null : winner;
  };
  const min = (pick: (r: AlgorithmRun) => number) => best(pick, (v) => Math.min(...v));
  const max = (pick: (r: AlgorithmRun) => number) => best(pick, (v) => Math.max(...v));
  return {
    turnaround: min((r) => r.metrics.avgTurnaround),
    waiting: min((r) => r.metrics.avgWaiting),
    response: min((r) => r.metrics.avgResponse),
    throughput: max((r) => r.metrics.throughput),
    switches: min((r) => r.metrics.contextSwitches),
  };
}

/** Measurements sit in a right-aligned column; the winner of that column is emphasised. */
const numCls = (isBest: boolean): string => (isBest ? 'num best' : 'num');

function MetricsTable({ result }: { result: ComparisonResult }) {
  const b = bests(result.runs);
  return (
    <table className="sched-table sched-metrics reflow" data-testid="metrics-table">
      <thead>
        <tr>
          <th>Algorithm</th>
          <th className="num">
            Avg turnaround<span className="sched-unit">ticks</span>
          </th>
          <th className="num">
            Avg waiting<span className="sched-unit">ticks</span>
          </th>
          <th className="num">
            Avg response<span className="sched-unit">ticks</span>
          </th>
          <th className="num">
            Throughput<span className="sched-unit">jobs / tick</span>
          </th>
          <th className="num">
            Ctx switches<span className="sched-unit">count</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {result.runs.map(({ metrics: m }) => (
          <tr key={m.algorithm} data-testid={`metrics-row-${m.algorithm}`}>
            <td className="record-name">{m.displayName}</td>
            <td data-label="Avg turnaround" className={numCls(m.avgTurnaround === b.turnaround)}>
              {m.avgTurnaround.toFixed(2)}
            </td>
            <td data-label="Avg waiting" className={numCls(m.avgWaiting === b.waiting)}>
              {m.avgWaiting.toFixed(2)}
            </td>
            <td data-label="Avg response" className={numCls(m.avgResponse === b.response)}>
              {m.avgResponse.toFixed(2)}
            </td>
            <td data-label="Throughput" className={numCls(m.throughput === b.throughput)}>
              {m.throughput.toFixed(3)}
            </td>
            <td data-label="Ctx switches" className={numCls(m.contextSwitches === b.switches)}>
              {m.contextSwitches}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GanttStrip({ run, totalTicks }: { run: AlgorithmRun; totalTicks: number }) {
  const width = Math.max(1, totalTicks);
  return (
    <div className="gantt-strip">
      <span className="gantt-name">{run.metrics.displayName}</span>
      <div className="gantt-track">
        <svg
          viewBox={`0 0 ${width} 24`}
          width="100%"
          height="24"
          preserveAspectRatio="none"
          role="img"
          aria-label={`${run.metrics.displayName} timeline`}
          data-testid={`gantt-${run.metrics.algorithm}`}
        >
          {run.timeline.map((seg, i) => (
            <rect
              key={i}
              x={seg.start}
              y="2"
              width={seg.end - seg.start}
              height="20"
              style={{
                fill: seg.pid === null ? IDLE_COLOR : colorFor(Number(seg.pid)),
                stroke: 'var(--bg)',
                strokeWidth: 0.1,
              }}
            >
              <title>{`${seg.label}: ${seg.start}–${seg.end}`}</title>
            </rect>
          ))}
        </svg>
      </div>
    </div>
  );
}

export function SchedulerComparison() {
  const [workloadName, setWorkloadName] = useState(PRESET_WORKLOADS[0]?.name ?? '');
  const [quantum, setQuantum] = useState(4);

  const workload = useMemo(() => presetById(workloadName) ?? PRESET_WORKLOADS[0], [workloadName]);
  const result = useMemo(
    () => (workload ? compareSchedulers(workload, { quantumTicks: quantum }) : null),
    [workload, quantum],
  );

  if (!workload || !result) {
    return (
      <div className="empty-state">
        <span className="glyph">∅</span>
        <span className="title">No workloads to compare</span>
        <span className="hint">The scheduler package ships no preset workloads.</span>
      </div>
    );
  }

  return (
    <div className="sched-lab" data-testid="scheduler-lab">
      <header className="lab-header">
        <h2>Scheduler lab</h2>
        <p>
          One workload, seven algorithms, a single deterministic CPU: FIFO, round robin, priority,
          lottery, SJF, SRTF and MLFQ all run the same jobs. Lottery draws from a seeded PRNG, so
          every comparison is reproducible.
        </p>
      </header>

      <div className="sched-controls">
        <label className="sched-control">
          <span className="sched-control-label">Workload</span>
          <select
            className="gallery"
            value={workloadName}
            data-testid="workload-select"
            aria-label="Select a workload"
            onChange={(e) => setWorkloadName(e.target.value)}
          >
            {PRESET_WORKLOADS.map((w) => (
              <option key={w.name} value={w.name}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label className="sched-control">
          <span className="sched-control-label">Quantum</span>
          <input
            type="range"
            min={1}
            max={8}
            value={quantum}
            className="scrubber"
            data-testid="quantum-input"
            aria-label="Round-robin / lottery / MLFQ base quantum"
            onChange={(e) => setQuantum(Number(e.target.value))}
          />
          <span className="sched-readout">
            <span className="sched-readout-value">{quantum}</span> ticks
          </span>
        </label>
      </div>

      <div className="sched-scroll">
        <section className="panel">
          <div className="panel-title">
            Jobs <span className="detail">{workload.jobs.length} of them, shared by every run</span>
          </div>
          <div className="panel-body">
            <table className="sched-table sched-jobs reflow">
              <thead>
                <tr>
                  <th>Job</th>
                  <th className="num">
                    Arrival<span className="sched-unit">tick</span>
                  </th>
                  <th className="num">
                    Burst<span className="sched-unit">ticks</span>
                  </th>
                  <th className="num">
                    Priority<span className="sched-unit">0 runs first</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {workload.jobs.map((j) => (
                  <tr key={Number(j.pid)}>
                    <td className="record-name">
                      <span
                        className="thread-dot"
                        style={{ background: colorFor(Number(j.pid)) }}
                      />
                      {j.label}
                    </td>
                    <td data-label="Arrival" className="num">
                      {j.arrival}
                    </td>
                    <td data-label="Burst" className="num">
                      {j.burst}
                    </td>
                    <td data-label="Priority" className="num">
                      {j.priority}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">
            Metrics{' '}
            <span className="detail">
              best in each column is marked; lower is better, except throughput
            </span>
          </div>
          <div className="panel-body">
            <MetricsTable result={result} />
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">
            Timeline{' '}
            <span className="detail">every algorithm on one {result.totalTicks}-tick axis</span>
          </div>
          <div className="panel-body">
            <div data-testid="gantt">
              {result.runs.map((run) => (
                <GanttStrip key={run.metrics.algorithm} run={run} totalTicks={result.totalTicks} />
              ))}
              <div className="gantt-strip sched-axis" aria-hidden="true">
                <span className="gantt-name" />
                <div className="sched-axis-track">
                  {AXIS_STOPS.map((stop) => (
                    <span key={stop}>{Math.round(stop * result.totalTicks)}</span>
                  ))}
                </div>
              </div>
            </div>
            <div className="gantt-legend">
              <span className="sched-legend-title">Jobs</span>
              {workload.jobs.map((j) => (
                <span key={Number(j.pid)}>
                  <span className="legend-dot" style={{ background: colorFor(Number(j.pid)) }} />
                  {j.label}
                </span>
              ))}
              <span>
                <span className="legend-dot" style={{ background: IDLE_COLOR }} />
                idle
              </span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
