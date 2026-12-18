import { useEffect, useRef, useState } from 'react';
import { createSimulationClock } from '@novaos/shared';
import {
  createFileSystem,
  fsContext,
  absolutePath,
  type FileSystem,
  type DirectoryEntry,
} from '@novaos/filesystem';
import { createBrowserFsStorageProvider } from '../persistence/indexeddb-fs-provider';
import { createAutosave, type AutosaveHandle } from '../persistence/autosave';

const ctx = fsContext(absolutePath('/'));

export function FilesLab() {
  const fsRef = useRef<FileSystem | null>(null);
  const providerRef = useRef(createBrowserFsStorageProvider());
  const autosaveRef = useRef<AutosaveHandle | null>(null);
  const [ready, setReady] = useState(false);
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [name, setName] = useState('notes.txt');
  const [content, setContent] = useState('hello from NovaOS');
  const [status, setStatus] = useState('');
  const [viewing, setViewing] = useState<{ name: string; text: string } | null>(null);

  if (fsRef.current === null) {
    fsRef.current = createFileSystem({ clock: createSimulationClock() });
  }

  const refresh = () => {
    const res = fsRef.current?.list('/', ctx);
    setEntries(res && res.ok ? res.value : []);
  };

  // Boot: load the persisted filesystem from IndexedDB, then start autosave.
  useEffect(() => {
    let cancelled = false;
    const fs = fsRef.current;
    const provider = providerRef.current;
    if (!fs) return;
    void (async () => {
      const loaded = await provider.load();
      if (cancelled) return;
      if (loaded.ok && loaded.value) {
        const restored = fs.restore(loaded.value);
        if (!restored.ok) await provider.clear(); // drop an incompatible document
      }
      if (cancelled) return;
      autosaveRef.current = createAutosave(fs, provider, { debounceMs: 400 });
      refresh();
      setReady(true);
    })();
    return () => {
      cancelled = true;
      autosaveRef.current?.dispose();
    };
  }, []);

  // Flush on tab hide so the last edit survives a close.
  useEffect(() => {
    const onHide = () => void autosaveRef.current?.flush();
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  const afterMutation = async (label: string, okFlag: boolean, message?: string) => {
    if (!okFlag) {
      setStatus(message ?? 'error');
      return;
    }
    refresh();
    await autosaveRef.current?.flush(); // persist immediately so a reload sees it
    setStatus(`${label} · saved`);
  };

  const createFile = async () => {
    const r = fsRef.current?.writeText(`/${name}`, content, ctx);
    await afterMutation(`wrote /${name}`, !!r?.ok, r && !r.ok ? r.error.message : undefined);
  };
  const createFolder = async () => {
    const r = fsRef.current?.createDirectory(`/${name}`, { recursive: true }, ctx);
    await afterMutation(`created /${name}/`, !!r?.ok, r && !r.ok ? r.error.message : undefined);
  };
  const remove = async (entryName: string) => {
    const r = fsRef.current?.remove(`/${entryName}`, { recursive: true, force: true }, ctx);
    if (viewing?.name === entryName) setViewing(null);
    await afterMutation(`removed /${entryName}`, !!r?.ok, r && !r.ok ? r.error.message : undefined);
  };
  const view = (entryName: string) => {
    const r = fsRef.current?.readText(`/${entryName}`, ctx);
    if (r?.ok) setViewing({ name: entryName, text: r.value });
    else if (r && !r.ok) setStatus(r.error.message);
  };

  return (
    <div className="conc-lab files-lab" data-testid="files-lab">
      <header className="lab-header">
        <h2>Files</h2>
        <p>
          An in-memory virtual filesystem, persisted to IndexedDB as a snapshot envelope. Create
          files and folders, then reload the page: the tree comes back from durable storage.
        </p>
      </header>
      <div className="panel-body">
        {!ready ? (
          <div className="empty-state">
            <div className="glyph">/</div>
            <div className="title">Restoring the filesystem</div>
            <div className="hint">Reading the last snapshot back out of IndexedDB.</div>
          </div>
        ) : (
          <>
            <div className="conc-controls">
              <label>
                Name
                <input
                  type="text"
                  value={name}
                  data-testid="files-name"
                  aria-label="File or folder name"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <button className="primary" data-testid="files-create" onClick={createFile}>
                Create file
              </button>
              <button data-testid="files-mkdir" onClick={createFolder}>
                New folder
              </button>
            </div>
            <textarea
              className="file-content"
              value={content}
              data-testid="files-content"
              aria-label="File content"
              onChange={(e) => setContent(e.target.value)}
            />

            {status && (
              <figure className="lab-figure">
                <figcaption className="panel-title">
                  Last operation<span className="detail">autosaved to IndexedDB</span>
                </figcaption>
                <div className="terminal" data-testid="files-status">
                  {status}
                </div>
              </figure>
            )}

            <h3 className="lab-section">
              Contents of <code>/</code>
              <span className="detail">
                {entries.length} {entries.length === 1 ? 'entry' : 'entries'}
              </span>
            </h3>
            <table className="reflow" data-testid="files-listing">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Kind</th>
                  <th className="num">Size</th>
                  <th className="actions" aria-label="Row actions" />
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.name}>
                    <td className="entry-name record-name">
                      {e.name}
                      {e.kind === 'directory' ? '/' : ''}
                    </td>
                    <td data-label="Kind" className="muted">
                      {e.kind}
                    </td>
                    <td data-label="Size" className="num muted">
                      {e.sizeBytes}
                    </td>
                    <td className="actions">
                      <div className="row-actions">
                        {e.kind === 'file' && (
                          <button
                            className="ghost"
                            onClick={() => view(e.name)}
                            aria-label={`View ${e.name}`}
                          >
                            View
                          </button>
                        )}
                        <button
                          className="ghost"
                          onClick={() => remove(e.name)}
                          aria-label={`Delete ${e.name}`}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {entries.length === 0 && (
                  <tr>
                    <td colSpan={4}>
                      <div className="empty-state">
                        <div className="glyph">/</div>
                        <div className="title">The root directory is empty</div>
                        <div className="hint">
                          Name a file above and create it; it is written to the VFS and saved
                          straight away.
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>

            {viewing && (
              <figure className="lab-figure">
                <figcaption className="panel-title">
                  File contents<span className="detail">/{viewing.name}</span>
                </figcaption>
                <div className="terminal">{viewing.text}</div>
              </figure>
            )}
          </>
        )}
      </div>
    </div>
  );
}
