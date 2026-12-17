import { useMemo, useState } from 'react';
import { runRace, firstRacingSeed, runSemaphoreDemo, type RaceResult } from '@novaos/concurrency';

/** A categorical scale drawn from the palette, ordered most-distinct first. */
const THREAD_COLORS: readonly string[] = [
  'var(--accent)',
  'var(--green)',
  'var(--violet)',
  'var(--yellow)',
  'var(--red)',
  'var(--text-dim)',
];
const threadColor = (t: number): string => THREAD_COLORS[t % THREAD_COLORS.length] as string;

/**
 * One half of the before/after pair. Both cards carry the same three rows in
 * the same order, so the only things that move between them are the numbers.
 */
function ResultCard({ result, tone }: { result: RaceResult; tone: 'bad' | 'good' }) {
  const correct = !result.raced;
  return (
    <section
      className={`race-card ${correct ? 'is-correct' : 'is-faulted'}`}
      data-testid={tone === 'bad' ? 'race-unlocked' : 'race-locked'}
    >
      <header className="race-card-head">
        <h4>
          {tone === 'bad' ? 'No lock' : 'Mutex'}
          <span className="detail">{tone === 'bad' ? 'data race' : 'critical section'}</span>
        </h4>
        <span className={correct ? 'statebadge loaded' : 'statebadge fault'}>
          {correct ? 'correct' : 'RACE'}
        </span>
      </header>
      <dl className="race-stats">
        <div className="stat lead">
          <dt className="stat-label">Final counter</dt>
          <dd className={`stat-value ${correct ? 'is-good' : 'is-bad'}`}>{result.finalCounter}</dd>
        </div>
        <div className="stat">
          <dt className="stat-label">Expected</dt>
          <dd className="stat-value">{result.expected}</dd>
        </div>
        <div className="stat">
          <dt className="stat-label">Lost updates</dt>
          <dd className={`stat-value ${result.lostUpdates > 0 ? 'is-bad' : ''}`}>
            {result.lostUpdates}
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** A compact, replayable interleaving trace for one run. */
function Trace({ result }: { result: RaceResult }) {
  // Flag "stale writes": a write that did not advance the counter past what it
  // was when this thread last read — the visible signature of a lost update.
  const staleWrite = (index: number): boolean => {
    const step = result.steps[index];
    if (!step || step.action !== 'write') return false;
    const prev = index > 0 ? result.steps[index - 1] : undefined;
    return prev !== undefined && step.counter <= prev.counter;
  };
  return (
    <div className="race-trace">
      <table>
        <thead>
          <tr>
            <th className="num">Step</th>
            <th>Thread</th>
            <th>Action</th>
            <th className="num">Counter</th>
            <th className="num">Register</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {result.steps.map((s, i) => {
            const stale = staleWrite(i);
            return (
              <tr key={s.index} className={stale ? 'stale-write' : undefined}>
                <td className="num muted">{s.index}</td>
                <td>
                  <span className="thread-dot" style={{ background: threadColor(s.thread) }} />T
                  {s.thread}
                </td>
                <td>{s.action}</td>
                <td className="num">{s.counter}</td>
                <td className="num muted">{s.register}</td>
                <td className="trace-note">{stale ? 'lost update' : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ConcurrencyLab() {
  const [threads, setThreads] = useState(3);
  const [increments, setIncrements] = useState(8);

  const { unlocked, locked, seed, sem } = useMemo(() => {
    const base = { threads, incrementsPerThread: increments };
    const racingSeed = firstRacingSeed(base) ?? 0;
    return {
      seed: racingSeed,
      unlocked: runRace({ ...base, useLock: false, seed: racingSeed }),
      locked: runRace({ ...base, useLock: true, seed: racingSeed }),
      sem: runSemaphoreDemo({ workers: threads + 2, permits: 2, rounds: 3, seed: racingSeed }),
    };
  }, [threads, increments]);

  return (
    <div className="conc-lab" data-testid="concurrency-lab">
      <header className="lab-header">
        <h2>Shared-counter race</h2>
        <p>
          {threads} threads each increment one shared counter {increments} times as{' '}
          <code>read → add → write</code>. The interleaving comes from a seeded PRNG (seed{' '}
          <code>{seed}</code>), so every race below replays exactly.
        </p>
      </header>
      <div className="panel-body">
        <div className="conc-controls">
          <label>
            Threads
            <input
              type="range"
              min={2}
              max={6}
              value={threads}
              className="scrubber"
              data-testid="conc-threads"
              onChange={(e) => setThreads(Number(e.target.value))}
            />
            <span className="mono">{threads}</span>
          </label>
          <label>
            Increments per thread
            <input
              type="range"
              min={2}
              max={20}
              value={increments}
              className="scrubber"
              data-testid="conc-increments"
              onChange={(e) => setIncrements(Number(e.target.value))}
            />
            <span className="mono">{increments}</span>
          </label>
        </div>

        <div className="race-grid">
          <ResultCard result={unlocked} tone="bad" />
          <ResultCard result={locked} tone="good" />
        </div>

        <h3 className="lab-section">
          Interleaving trace
          <span className="detail">no lock · {unlocked.steps.length} steps</span>
        </h3>
        <p className="lab-note">
          A stale write stores a register that another thread has already overwritten. Those rows
          are marked, and each one is an increment the counter never saw.
        </p>
        <Trace result={unlocked} />

        <h3 className="lab-section">
          Counting semaphore
          <span className="detail">bounded resource</span>
        </h3>
        <p className="lab-note">
          {sem.config.workers} workers share {sem.permits} permits. Peak concurrent holders reached{' '}
          <code>{sem.maxConcurrent}</code>, never above the permit count
          {sem.contended ? ', and at least one worker had to wait for a permit' : ''}.
        </p>
      </div>
    </div>
  );
}
