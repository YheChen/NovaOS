import type { DebuggerSnapshot } from '@novaos/debugger';

/**
 * A live memory view of the process stack: one row per 32-bit word from the top
 * of the stack down to the current SP, annotated with SP/BP and each frame's
 * saved-BP and return-address slots. Watch it grow and shrink as calls happen.
 */
export function StackView({
  snapshot,
  readWord,
}: {
  snapshot: DebuggerSnapshot;
  readWord: (address: number) => number | null;
}) {
  const sp = snapshot.registers.sp;
  const bp = snapshot.registers.bp;
  const frames = snapshot.callStack;
  const topBp = frames.reduce((max, f) => Math.max(max, f.basePointer), bp);
  const top = topBp + 8; // include the outermost frame's saved BP + return address
  const bottom = Math.min(sp, bp);

  /*
   * A process that has exited no longer has an address space, so there is
   * nothing to read and every row would come back empty. Say that instead of
   * listing blanks - the memory is genuinely gone, not merely unreadable.
   */
  const gone = snapshot.state === 'terminated';
  const rows: { addr: number; value: number | null }[] = [];
  if (!gone) {
    for (let a = top; a >= bottom && rows.length < 64; a -= 4) {
      rows.push({ addr: a, value: readWord(a) });
    }
    /*
     * `top` reaches two words past the outermost frame's base pointer, on the
     * assumption that every frame has a caller's saved BP and return address
     * sitting above it. The outermost one does not - its base pointer is the
     * top of the stack - so those words are past the end of the mapping and
     * read as nothing. Drop them rather than labelling unmapped addresses
     * "return addr".
     */
    while (rows.length > 0 && (rows[0] as (typeof rows)[number]).value === null) rows.shift();
  }

  const annotate = (addr: number): string => {
    const tags: string[] = [];
    if (addr === sp) tags.push('<- SP');
    if (addr === bp) tags.push('<- BP');
    for (const f of frames) {
      if (addr === f.basePointer) tags.push(`saved BP (${f.functionName})`);
      else if (addr === f.basePointer + 4) tags.push('return addr');
    }
    return tags.join(' ');
  };

  return (
    <>
      <h4 className="muted">Stack (memory)</h4>
      {rows.length === 0 ? (
        <div className="empty-state tight">
          <span className="glyph">∅</span>
          <span className="title">{gone ? 'The process has exited' : 'Nothing on the stack'}</span>
          <span className="hint">
            {gone
              ? 'Its memory was released with it. Step back to look at the stack again.'
              : 'Step into a call to watch its frame appear.'}
          </span>
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th className="num">Address</th>
              <th className="num">Word</th>
              <th>Note</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const hl = r.addr === sp || r.addr === bp;
              return (
                <tr key={r.addr} className={hl ? 'hl' : undefined}>
                  <td className="num muted">0x{r.addr.toString(16).padStart(4, '0')}</td>
                  <td className="num">
                    {r.value === null
                      ? 'n/a'
                      : `0x${(r.value >>> 0).toString(16).padStart(8, '0')}`}
                  </td>
                  <td className="muted">{annotate(r.addr)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
