import React, { useState } from 'react';
import { DatabaseBackup, Download, FolderOpen, ShieldCheck, Upload } from 'lucide-react';
import { DiagnosticRefresh, useDiagnostic } from './DiagnosticRefresh.jsx';
import { apiMutate, chooseArchiveExportPath, chooseArchiveImportPath, isDesktop, revealInExplorer } from './desktop-bridge.mjs';

export default function RecoveryPage() {
  const { data, error: loadError, loading, checked, failedAt, refresh } = useDiagnostic('/api/recovery');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [archivePath, setArchivePath] = useState('');
  const [archivePreview, setArchivePreview] = useState(null);
  const [transferStatus, setTransferStatus] = useState('');

  async function act(kind, snapshot) {
    setBusy(snapshot || kind);
    setError('');
    try {
      const result = await apiMutate('/api/recovery/' + kind, {
        method: 'POST',
        body: snapshot ? { snapshot } : {},
      });
      await refresh();
      if (result.success === false) setError(result.error || 'Restore check failed.');
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  }

  async function exportArchive() {
    setError(''); setTransferStatus(''); setBusy('archive-export');
    try {
      const choice = await chooseArchiveExportPath();
      if (!choice?.saved || !choice.path) return;
      const result = await apiMutate('/api/archive/export', { method: 'POST', body: { outputPath: choice.path } });
      setTransferStatus(`Exported ${result.entries.toLocaleString()} files to ${result.archivePath}.`);
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  }

  async function chooseArchive() {
    setError(''); setTransferStatus(''); setArchivePreview(null); setBusy('archive-preview');
    try {
      const choice = await chooseArchiveImportPath();
      if (!choice?.saved || !choice.path) return;
      const preview = await apiMutate('/api/archive/import/preview', { method: 'POST', body: { archivePath: choice.path } });
      setArchivePath(choice.path); setArchivePreview(preview);
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  }

  async function applyArchive() {
    if (!archivePath || !archivePreview) return;
    setError(''); setTransferStatus(''); setBusy('archive-import');
    try {
      const result = await apiMutate('/api/archive/import/apply', { method: 'POST', body: { archivePath, archiveSha256: archivePreview.archiveSha256, aiResolve: true } });
      await refresh();
      setTransferStatus(`Imported ${result.applied.toLocaleString()} files. AI resolved ${result.conflictsResolved.toLocaleString()} conflicting notes; ${result.skipped.toLocaleString()} identical files were skipped.`);
      setArchivePath(''); setArchivePreview(null);
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  }

  return (
    <>
      <div className="workspace-heading">
        <div>
          <p className="eyebrow">Safety / recovery</p>
          <h1>Backups &amp; recovery</h1>
          <p className="page-description">Local snapshots and deliberate restore checks.</p>
        </div>
        <div className="heading-actions">
          {isDesktop() && (
            <button type="button" className="button" onClick={() => revealInExplorer('backup')}>
              <FolderOpen size={17} aria-hidden="true" /> Open backups folder
            </button>
          )}
          <button className="button button-primary" disabled={!!busy} onClick={() => act('backup')}>
            <DatabaseBackup size={17} />
            {busy === 'backup' ? 'Creating snapshot…' : 'Create snapshot'}
          </button>
        </div>
      </div>
      {transferStatus && <p className="recovery-transfer-status" role="status">{transferStatus}</p>}
      <section className="panel recovery-transfer">
        <div>
          <h2>Transfer vault</h2>
          <p>Create one compressed file for a network transfer or USB drive. It contains canonical notes, attachments and portable workspace settings, but not Trash, history, caches or machine-specific project roots.</p>
          <p className="recovery-warning">Archives are not encrypted. Anyone with the file can read its notes; protect it like the vault.</p>
          {archivePreview && <div className="recovery-import-preview">
            <strong>{archivePreview.counts.entries.toLocaleString()} archived files</strong>
            <p>{archivePreview.counts.additions} will be added · {archivePreview.counts.identical} are identical · {archivePreview.counts.conflicts} will be merged by AI</p>
            {archivePreview.conflicts.length > 0 && <details><summary>Review conflict paths</summary><ul>{archivePreview.conflicts.map(conflict => <li key={conflict.path}><code>{conflict.path}</code> <span>({conflict.owner}, {conflict.kind})</span></li>)}</ul></details>}
            <p className="recovery-warning">Starting AI merge is explicit authority for Axiom to resolve every content conflict, including owner notes. A recovery snapshot is created before any live file changes.</p>
          </div>}
        </div>
        <div className="recovery-transfer-actions">
          <button type="button" className="button" disabled={!isDesktop() || !!busy} onClick={exportArchive}><Download size={16} />{busy === 'archive-export' ? 'Exporting…' : 'Export archive'}</button>
          <button type="button" className="button" disabled={!isDesktop() || !!busy} onClick={chooseArchive}><Upload size={16} />{busy === 'archive-preview' ? 'Checking…' : 'Choose archive'}</button>
          {archivePreview && <button type="button" className="button button-primary" disabled={!!busy} onClick={applyArchive}>{busy === 'archive-import' ? 'Resolving and importing…' : 'Resolve with AI & import'}</button>}
        </div>
        {!isDesktop() && <p className="muted">Use <code>axiom-memory archive-export</code> and <code>axiom-memory archive-import</code> from the CLI.</p>}
      </section>
      <p className="recovery-boundary">Local copies are not off-machine protection. Physical independence has not been verified; machine loss can affect both the vault and its backups.</p>
      <DiagnosticRefresh loading={loading} checked={checked} failedAt={failedAt} refresh={refresh} />
      {loadError && <p className="management-error" role="alert">{loadError}</p>}
      {error && <p className="management-error" role="alert">{error}</p>}
      {!data ? (!loadError && <p role="status">Loading backup history…</p>) : (
        <>
          <section className="panel recovery-summary">
            <h2>Backup location</h2>
            <code>{data.backupDir}</code>
            <p>Restore checks copy a snapshot into a separate temporary directory beside the backup folder, verify every restored checksum and captured workspace setting, load required owner policies, then remove that temporary copy. The live vault and its configuration are never replaced.</p>
          </section>
          <section className="panel recovery-history">
            <div className="panel-heading"><h2>Snapshots</h2><span className="muted">Latest {data.snapshots.length}</span></div>
            <div className="recovery-table">
              <table>
                <thead><tr><th>Snapshot</th><th>Files</th><th>Last check</th><th>Action</th></tr></thead>
                <tbody>
                  {data.snapshots.map(snapshot => {
                    const check = data.checks.find(item => item.snapshot === snapshot.id);
                    return (
                      <tr key={snapshot.id}>
                        <td>
                          <strong>{snapshot.created ? new Date(snapshot.created).toLocaleString() : 'Incomplete snapshot'}</strong>
                          <small>{snapshot.id}</small>
                          {snapshot.error && <small className="management-error">{snapshot.error}</small>}
                        </td>
                        <td>{snapshot.files ?? '-'}</td>
                        <td>
                          {check ? (
                            <>
                              <span>{check.success ? 'Verified' : 'Failed'}</span>
                              <small>{new Date(check.checkedAt).toLocaleString()}</small>
                              {check.success && <small>{check.workspaceSettingsVerified ? 'Files, policies & workspace settings' : 'Files & policies; legacy snapshot has no settings'}</small>}
                              {check.error && <small className="management-error">{check.error}</small>}
                            </>
                          ) : 'Not checked'}
                        </td>
                        <td>
                          <button className="button" disabled={!!busy || !snapshot.complete} onClick={() => act('check', snapshot.id)}>
                            <ShieldCheck size={16} />
                            {busy === snapshot.id ? 'Checking restore…' : 'Run restore check'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!data.snapshots.length && <p className="empty">No snapshots yet. Create one before running a restore check.</p>}
          </section>
        </>
      )}
    </>
  );
}
