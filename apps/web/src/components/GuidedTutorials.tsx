import { useMemo, useRef, useState } from 'react';
import { createProgramRunner, type ProgramRunner } from '@novaos/simulator';
import {
  TUTORIALS,
  tutorialById,
  verifyCheckpoint,
  type CheckpointResult,
  type TutorialStep,
} from '@novaos/tutorials';

export interface GuidedTutorialsProps {
  /** Seed the workspace editor with a step's starter program and switch to it. */
  onLoadStep: (source: string, language: 'toy-c' | 'assembly') => void;
}

export function GuidedTutorials({ onLoadStep }: GuidedTutorialsProps) {
  const runnerRef = useRef<ProgramRunner>(createProgramRunner());
  const [tutorialId, setTutorialId] = useState(TUTORIALS[0]?.id ?? '');
  const [stepIndex, setStepIndex] = useState(0);
  const [results, setResults] = useState<Record<string, CheckpointResult>>({});
  const [doneSteps, setDoneSteps] = useState<Set<string>>(new Set());
  const [showHints, setShowHints] = useState(false);

  const tutorial = useMemo(() => tutorialById(tutorialId), [tutorialId]);
  const step: TutorialStep | undefined = tutorial?.steps[stepIndex];

  if (!tutorial || !step) {
    return (
      <div className="conc-lab" data-testid="tutorials-view">
        <div className="empty-state">
          <div className="glyph">·</div>
          <div className="title">No tutorials available</div>
          <div className="hint">
            The catalogue shipped empty, so there is nothing to walk through.
          </div>
        </div>
      </div>
    );
  }

  const selectTutorial = (id: string) => {
    setTutorialId(id);
    setStepIndex(0);
    setResults({});
    setDoneSteps(new Set());
    setShowHints(false);
  };

  const goTo = (index: number) => {
    setStepIndex(index);
    setResults({});
    setShowHints(false);
  };

  const check = () => {
    const next: Record<string, CheckpointResult> = {};
    for (const cp of step.checkpoints) {
      next[cp.id] = verifyCheckpoint(cp, {
        runner: runnerRef.current,
        fileName: step.starterProgram?.fileName,
        source: step.starterProgram?.source,
      });
    }
    setResults(next);
    const allPassed = step.checkpoints.every((cp) => next[cp.id]?.passed);
    if (allPassed) setDoneSteps((prev) => new Set(prev).add(step.id));
  };

  const doneCount = tutorial.steps.filter((s) => doneSteps.has(s.id)).length;
  const donePercent = Math.round((doneCount / tutorial.steps.length) * 100);

  return (
    <div className="conc-lab" data-testid="tutorials-view">
      <header className="lab-header">
        <h2>Guided tutorials</h2>
        <p>
          A walkthrough of the whole lab. Each step carries a starter program and checkpoints the
          runner verifies for you, so you can tell a working answer from a plausible one.
        </p>
      </header>
      <div className="panel-body tutorial-grid">
        <aside className="tutorial-sidebar">
          <select
            className="gallery"
            value={tutorialId}
            data-testid="tutorial-picker"
            aria-label="Select a tutorial"
            onChange={(e) => selectTutorial(e.target.value)}
          >
            {TUTORIALS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </select>
          <p className="tutorial-summary">{tutorial.summary}</p>

          <div className="tutorial-progress">
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${donePercent}%` }} />
            </div>
            <span data-testid="tutorial-progress">
              {doneCount} / {tutorial.steps.length} steps
            </span>{' '}
            · about {tutorial.estimatedMinutes} min
          </div>

          <h3 className="lab-section">Steps</h3>
          <ol className="tutorial-steps">
            {tutorial.steps.map((s, i) => {
              const state = doneSteps.has(s.id) ? 'done' : i === stepIndex ? 'active' : 'todo';
              return (
                <li key={s.id}>
                  <button
                    className={`tutorial-step-link ${state}`}
                    aria-current={i === stepIndex}
                    onClick={() => goTo(i)}
                  >
                    <span className={`statebadge ${state === 'done' ? 'loaded' : ''}`}>
                      {state === 'done' ? '✓' : i + 1}
                    </span>
                    <span className="tutorial-step-title">{s.title}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </aside>

        <section className="tutorial-viewer">
          <p className="tutorial-eyebrow">
            Step {stepIndex + 1} of {tutorial.steps.length}
          </p>
          <h3>{step.title}</h3>
          <p className="tutorial-explanation">{step.explanation}</p>

          <div className="tutorial-actions">
            {step.starterProgram && (
              <button
                className="primary"
                data-testid="tutorial-load-step"
                onClick={() =>
                  step.starterProgram &&
                  onLoadStep(step.starterProgram.source, step.starterProgram.language)
                }
              >
                Load into editor
              </button>
            )}
            <button data-testid="tutorial-check" onClick={check}>
              Check answers
            </button>
            <div className="tutorial-step-nav">
              <button
                className="ghost"
                data-testid="tutorial-prev"
                disabled={stepIndex === 0}
                onClick={() => goTo(stepIndex - 1)}
              >
                ← Previous
              </button>
              <button
                className="ghost"
                data-testid="tutorial-next"
                disabled={stepIndex >= tutorial.steps.length - 1}
                onClick={() => goTo(stepIndex + 1)}
              >
                Next →
              </button>
            </div>
          </div>

          {step.starterProgram && (
            <figure className="lab-figure">
              <figcaption className="panel-title">
                Starter program<span className="detail">{step.starterProgram.fileName}</span>
              </figcaption>
              <pre className="tutorial-source">{step.starterProgram.source}</pre>
            </figure>
          )}

          <h3 className="lab-section">
            Checkpoints
            <span className="detail">
              {step.checkpoints.length === 0
                ? 'none on this step'
                : `${step.checkpoints.length} verified by the runner`}
            </span>
          </h3>
          {step.checkpoints.length === 0 ? (
            <p className="lab-note">
              An informational step: read it, then move on. Nothing here needs verifying.
            </p>
          ) : (
            <ul className="tutorial-checkpoints">
              {step.checkpoints.map((cp) => {
                const r = results[cp.id];
                const cls = r
                  ? r.passed
                    ? 'statebadge loaded'
                    : 'statebadge fault'
                  : 'statebadge';
                return (
                  <li key={cp.id} data-testid={`checkpoint-${cp.id}`}>
                    <span className={cls}>{r ? (r.passed ? 'pass' : 'fail') : '—'}</span>
                    <span className="checkpoint-body">
                      {cp.description}
                      {r && <span className="checkpoint-detail">{r.detail}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          {step.hints && step.hints.length > 0 && (
            <div className="tutorial-hint-toggle">
              <button className="ghost" onClick={() => setShowHints((h) => !h)}>
                {showHints ? 'Hide hints' : `Show hints (${step.hints.length})`}
              </button>
            </div>
          )}
          {showHints && step.hints && (
            <ul className="tutorial-hints">
              {step.hints.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
