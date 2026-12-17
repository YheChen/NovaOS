import { useEffect, useMemo, useRef, useState } from 'react';
import { processId, createSimulationClock } from '@novaos/shared';
import {
  createMmu,
  asVirtualAddress,
  type Mmu,
  type MmuConfig,
  type MmuSnapshot,
  type AccessKind,
  type ReplacementPolicyId,
  type TlbEvictionId,
} from '@novaos/mmu';

const PID = processId(1);
const PAGE_SIZES = [16, 64, 256];

interface Config {
  pageSize: number;
  replacementId: ReplacementPolicyId;
  tlbEnabled: boolean;
  tlbCapacity: number;
  tlbEviction: TlbEvictionId;
  seed: number;
}

/** Derive a small, always-valid geometry: 16 virtual pages, 4 physical frames. */
function toMmuConfig(c: Config): MmuConfig {
  const offset = Math.round(Math.log2(c.pageSize));
  return {
    address: {
      pageSizeBytes: c.pageSize,
      virtualAddressBits: offset + 4, // 16 pages
      physicalAddressBits: offset + 2, // 4 frames
    },
    replacementId: c.replacementId,
    tlb: { enabled: c.tlbEnabled, capacity: c.tlbCapacity, evictionId: c.tlbEviction },
    seed: c.seed,
  };
}

const rwx = (p: { read: boolean; write: boolean; execute: boolean }): string =>
  `${p.read ? 'R' : '-'}${p.write ? 'W' : '-'}${p.execute ? 'X' : '-'}`;

/** A page-table flag, drawn as a mark so a column of them reads as a column. */
function Flag({ on, tone }: { on: boolean; tone?: 'dirty' | 'referenced' }) {
  return <span className={on ? `flag on${tone ? ` ${tone}` : ''}` : 'flag'}>{on ? '●' : '·'}</span>;
}

export function PagingVisualizer() {
  const [config, setConfig] = useState<Config>({
    pageSize: 16,
    replacementId: 'fifo',
    tlbEnabled: true,
    tlbCapacity: 4,
    tlbEviction: 'lru',
    seed: 1,
  });
  const [addr, setAddr] = useState('0x1A');
  const [kind, setKind] = useState<AccessKind>('read');
  const [snapshot, setSnapshot] = useState<MmuSnapshot | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const mmuRef = useRef<Mmu | null>(null);

  const mmuConfig = useMemo(() => toMmuConfig(config), [config]);

  // Rebuild the MMU whenever the configuration changes (also the Reset action).
  useEffect(() => {
    const built = createMmu(mmuConfig, { clock: createSimulationClock() });
    if (!built.ok) {
      mmuRef.current = null;
      setStatus({ ok: false, text: built.error.message });
      setSnapshot(null);
      return;
    }
    built.value.addressSpace(PID);
    mmuRef.current = built.value;
    setSnapshot(built.value.snapshot());
    setStatus(null);
  }, [mmuConfig]);

  const translate = () => {
    const mmu = mmuRef.current;
    if (!mmu) return;
    const parsed = addr.trim().toLowerCase().startsWith('0x')
      ? parseInt(addr.trim(), 16)
      : Number(addr.trim());
    if (!Number.isFinite(parsed)) {
      setStatus({ ok: false, text: `Not a number: ${addr}` });
      return;
    }
    const result = mmu.translate({ pid: PID, address: asVirtualAddress(parsed), kind });
    if (result.ok) {
      const { virtualAddress, physicalAddress } = result.value.trace;
      setStatus({
        ok: true,
        text: `VA 0x${virtualAddress.toString(16)} → PA 0x${(physicalAddress ?? 0).toString(16)}`,
      });
    } else {
      setStatus({ ok: false, text: result.error.message });
    }
    setSnapshot(mmu.snapshot());
  };

  const set = <K extends keyof Config>(key: K, value: Config[K]) =>
    setConfig((c) => ({ ...c, [key]: value }));

  const pageTable = snapshot?.pageTables[0];
  const entries = pageTable?.entries ?? [];
  const frames = snapshot?.frames.frames ?? [];
  const tlb = snapshot?.tlb;
  const trace = snapshot?.lastTranslation;

  return (
    <div className="conc-lab" data-testid="paging-lab">
      <div className="lab-header">
        <h2>Virtual memory</h2>
        <p>
          A standalone MMU with its own {frames.length} physical frames. Translating an address
          walks VA → VPN + offset → page table → (fault?) → frame → physical address, under demand
          paging with {config.replacementId === 'clock' ? 'Clock (second-chance)' : 'FIFO'}{' '}
          replacement and a fully deterministic seed.
        </p>
      </div>

      <div className="panel-body">
        <div className="mmu-controls">
          <label className="mmu-field">
            <span className="caption">Page size</span>
            <select
              className="gallery"
              value={config.pageSize}
              data-testid="mmu-pagesize"
              aria-label="Page size in bytes"
              onChange={(e) => set('pageSize', Number(e.target.value))}
            >
              {PAGE_SIZES.map((s) => (
                <option key={s} value={s}>
                  {s} B
                </option>
              ))}
            </select>
          </label>

          <div className="mmu-field">
            <span className="caption">Replacement</span>
            <button
              className="mmu-toggle"
              data-testid="mmu-policy"
              aria-pressed={config.replacementId === 'fifo'}
              onClick={() =>
                set('replacementId', config.replacementId === 'fifo' ? 'clock' : 'fifo')
              }
            >
              {config.replacementId === 'fifo' ? 'FIFO' : 'Clock'}
            </button>
          </div>

          <label className="mmu-check">
            <input
              type="checkbox"
              checked={config.tlbEnabled}
              aria-label="Enable TLB"
              onChange={(e) => set('tlbEnabled', e.target.checked)}
            />
            TLB{' '}
            <span className="detail">
              {config.tlbEnabled
                ? `(${config.tlbEviction.toUpperCase()}, cap ${config.tlbCapacity})`
                : 'off'}
            </span>
          </label>

          <label className="mmu-field">
            <span className="caption">Seed</span>
            <input
              type="number"
              value={config.seed}
              className="seed-input"
              aria-label="Random seed"
              onChange={(e) => set('seed', Number(e.target.value) || 0)}
            />
          </label>

          <div className="mmu-rule" aria-hidden="true" />

          <label className="mmu-field">
            <span className="caption">Virtual address</span>
            <input
              type="text"
              value={addr}
              className="seed-input mmu-address"
              data-testid="mmu-address"
              aria-label="Virtual address to translate"
              onChange={(e) => setAddr(e.target.value)}
            />
          </label>

          <label className="mmu-field">
            <span className="caption">Access</span>
            <select
              className="gallery"
              value={kind}
              aria-label="Access kind"
              onChange={(e) => setKind(e.target.value as AccessKind)}
            >
              <option value="read">read</option>
              <option value="write">write</option>
              <option value="execute">execute</option>
            </select>
          </label>

          <button className="primary" data-testid="mmu-translate" onClick={translate}>
            Translate
          </button>
        </div>

        {status && (
          <div className={`mmu-status ${status.ok ? 'ok' : 'err'}`} data-testid="mmu-status">
            {status.text}
          </div>
        )}

        <div className="race-grid mmu-grid">
          <div className="race-card mmu-card" data-testid="mmu-page-table">
            <div className="race-card-head">
              <span>Page table</span>
              <span className="detail">PID 1</span>
            </div>
            {entries.length === 0 ? (
              <div className="empty-state tight">
                <span className="glyph">∅</span>
                <span className="title">No pages mapped</span>
                <span className="hint">Translate an address to fault the first page in.</span>
              </div>
            ) : (
              <table className="reflow">
                <thead>
                  <tr>
                    <th className="num">VPN</th>
                    <th className="flag-col">Present</th>
                    <th className="num">Frame</th>
                    <th>Perms</th>
                    <th className="flag-col">Dirty</th>
                    <th className="flag-col">Ref</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((e) => (
                    <tr
                      key={Number(e.vpn)}
                      className={trace && trace.vpn === Number(e.vpn) ? 'hl' : undefined}
                    >
                      <td className="record-name">VPN {Number(e.vpn)}</td>
                      <td data-label="Present" className="flag-col">
                        <Flag on={e.present} />
                      </td>
                      <td data-label="Frame" className="num">
                        {e.frame === null ? '—' : Number(e.frame)}
                      </td>
                      <td data-label="Perms">{rwx(e.permissions)}</td>
                      <td data-label="Dirty" className="flag-col">
                        <Flag on={e.dirty} tone="dirty" />
                      </td>
                      <td data-label="Ref" className="flag-col">
                        <Flag on={e.referenced} tone="referenced" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="race-card mmu-card" data-testid="mmu-frames">
            <div className="race-card-head">
              <span>Physical frames</span>
            </div>
            <div className="mmu-card-pad">
              <div className="heap-bar">
                {frames.map((f) => (
                  <div
                    key={Number(f.index)}
                    className={`heap-block ${f.occupant ? 'used' : 'free'}`}
                    style={{ flex: 1 }}
                    title={
                      f.occupant
                        ? `frame ${Number(f.index)}: P${Number(f.occupant.pid)}:V${Number(f.occupant.vpn)}`
                        : `frame ${Number(f.index)}: free`
                    }
                  />
                ))}
              </div>
            </div>
            <table>
              <thead>
                <tr>
                  <th className="num">Frame</th>
                  <th>Holds</th>
                </tr>
              </thead>
              <tbody>
                {frames.map((f) => (
                  <tr key={Number(f.index)}>
                    <td className="num">{Number(f.index)}</td>
                    <td className={f.occupant ? undefined : 'muted'}>
                      {f.occupant
                        ? `PID ${Number(f.occupant.pid)}, VPN ${Number(f.occupant.vpn)}`
                        : 'free'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="race-card mmu-card" data-testid="mmu-tlb">
            <div className="race-card-head">
              <span>TLB</span>
              {tlb && (
                <span className="detail">
                  {tlb.stats.hits}h / {tlb.stats.misses}m / {tlb.stats.evictions}e
                </span>
              )}
            </div>
            {!tlb?.enabled ? (
              <div className="empty-state tight">
                <span className="glyph">×</span>
                <span className="title">TLB off</span>
                <span className="hint">Every access walks the page table.</span>
              </div>
            ) : tlb.entries.length === 0 ? (
              <div className="empty-state tight">
                <span className="glyph">∅</span>
                <span className="title">Nothing cached</span>
                <span className="hint">The first translation fills an entry.</span>
              </div>
            ) : (
              <table className="reflow">
                <thead>
                  <tr>
                    <th className="num">PID</th>
                    <th className="num">VPN</th>
                    <th className="num">Frame</th>
                    <th className="num">Inserted</th>
                  </tr>
                </thead>
                <tbody>
                  {tlb.entries.map((e, i) => (
                    <tr key={i}>
                      <td className="record-name">PID {e.pid}</td>
                      <td data-label="VPN" className="num">
                        {Number(e.vpn)}
                      </td>
                      <td data-label="Frame" className="num">
                        {Number(e.frame)}
                      </td>
                      <td data-label="Inserted" className="num muted">
                        {e.insertedAtTick}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="race-card mmu-card" data-testid="mmu-walkthrough">
            <div className="race-card-head">
              <span>Translation walkthrough</span>
            </div>
            {trace ? (
              <div className="mmu-card-pad">
                <ol className="mmu-steps">
                  {trace.steps.map((s, i) => (
                    <li key={i}>
                      <span className="statebadge">{s.stage}</span> {s.label}
                    </li>
                  ))}
                </ol>
              </div>
            ) : (
              <div className="empty-state tight">
                <span className="glyph">→</span>
                <span className="title">No translation yet</span>
                <span className="hint">Press Translate to walk an address.</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
