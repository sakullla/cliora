import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { StatusBanner } from '../../components/StatusBanner';
import { Badge, Button, Segmented, StatePanel } from '../../components/ui';
import { native } from '../../lib/native';
import type {
  GitHubSkillDiscovery,
  PublicSkillEntry,
  PublicSkillSearchResult,
  RemoteSkillEntry,
  SkillFileChange,
  SkillImportPreview,
  SkillPackage,
  SkillUpdateCheck,
} from '../../types/resources';
import { SkillManifestView, isSkillManifest } from './SkillManifestView';
import styles from './SkillRemoteDialog.module.css';

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  return fallback;
}

/** Shared per-file text diff & binary SHA-256 comparison list for remote import & updates (R7). */
export function SkillDiffList({
  changes,
  afterLabel,
}: {
  changes: SkillFileChange[];
  afterLabel?: string;
}) {
  const { t } = useTranslation();
  const nextLabel = afterLabel ?? t('tools.skills.importAfterLabel');

  if (!changes.length) return null;
  return (
    <div className={styles.diffList}>
      {changes.map((file) => {
        const added = file.before === null && file.beforeSize === null;
        const removed = file.after === null && file.afterSize === null;
        return (
          <details key={file.path} className={styles.fileChange} open={changes.length <= 3}>
            <summary className={styles.fileSummary}>
              <code className={styles.filePath}>{file.path}</code>
              {added && <Badge tone="success">{t('tools.skillRemote.fileAdded')}</Badge>}
              {removed && <Badge tone="danger">{t('tools.skillRemote.fileRemoved')}</Badge>}
            </summary>
            <div className={styles.fileDiff}>
              <div className={styles.diffCol}>
                <strong>{t('tools.skills.currentLabel')}</strong>
                {file.before !== null ? (
                  <pre className={styles.diffPre}>{file.before}</pre>
                ) : (
                  <small className={styles.diffMeta}>
                    {file.beforeSize === null
                      ? t('tools.skills.notExists')
                      : t('tools.skillRemote.binaryMeta', {
                          size: file.beforeSize,
                          digest: (file.beforeDigest ?? '').slice(0, 16),
                        })}
                  </small>
                )}
              </div>
              <div className={styles.diffCol}>
                <strong>{nextLabel}</strong>
                {file.after !== null ? (
                  <pre className={styles.diffPre}>{file.after}</pre>
                ) : (
                  <small className={styles.diffMeta}>
                    {file.afterSize === null
                      ? t('tools.agents.delete')
                      : t('tools.skillRemote.binaryMeta', {
                          size: file.afterSize,
                          digest: (file.afterDigest ?? '').slice(0, 16),
                        })}
                  </small>
                )}
              </div>
            </div>
          </details>
        );
      })}
    </div>
  );
}

/** Unified upstream skill update diff & SHA-256 confirmation dialog (R7). */
export function SkillUpdateConfirmDialog({
  update,
  onClose,
  onUpdated,
}: {
  update: SkillUpdateCheck | null;
  onClose: () => void;
  onUpdated: (pkg: SkillPackage) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
    setBusy(false);
  }, [update?.packageId, update?.upstreamDigest]);

  async function confirm() {
    if (!update?.preview || busy) return;
    setBusy(true);
    setError('');
    try {
      const updated = await native.applySkillUpdate(
        update.packageId,
        update.preview.digest,
        update.currentDigest,
      );
      onUpdated(updated);
      onClose();
    } catch (err) {
      setError(errorMessage(err, t('tools.workspace.operationFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <GuideDialog
      wide
      open={!!update && !!update.preview}
      title={update ? t('tools.skillRemote.updateDialogTitle', { name: update.name }) : ''}
      hint={t('tools.skillRemote.updateDialogHint')}
      onClose={() => { if (!busy) onClose(); }}
    >
      {update?.preview && (
        <div className={styles.stack}>
          <div className={styles.metaRow}>
            <Badge>{t('tools.skillRemote.previewFiles', { count: update.preview.fileCount })}</Badge>
            <Badge>{t('tools.skillRemote.previewDigest', { digest: update.preview.digest.slice(0, 12) })}</Badge>
            <span className={styles.muted}>{update.preview.source}</span>
          </div>
          {isSkillManifest(update.preview.manifest) && (
            <SkillManifestView manifest={update.preview.manifest} directory={update.preview.name} />
          )}
          <SkillDiffList changes={update.preview.changes} />
          {error && <StatusBanner tone="error">{error}</StatusBanner>}
          <div className="dialog-footer">
            <Button disabled={busy} onClick={onClose}>{t('common.dialog.cancel')}</Button>
            <span className="dialog-footer-gap" />
            <Button variant="primary" loading={busy} disabled={busy} onClick={() => void confirm()}>
              {busy ? t('tools.skillRemote.updating') : t('tools.skillRemote.confirmUpdate')}
            </Button>
          </div>
        </div>
      )}
    </GuideDialog>
  );
}

type RemoteTab = 'github' | 'directory';
export function hasSkillUpstream(pkg: SkillPackage) {
  return !!pkg.upstreamRepo || pkg.sourceKind === 'https_zip';
}

type PreviewQueueItem = {
  source: string;
  subpath: string | null;
  sourceKind: 'github' | 'public_index';
  preview: SkillImportPreview;
};

/** Multi-source remote skill discovery & verified import dialog (GitHub + public index) (R7). */
export function SkillRemoteDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (packages: SkillPackage[]) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<RemoteTab>('github');
  const [githubInput, setGithubInput] = useState('');
  const [scannedSource, setScannedSource] = useState('');
  const [discovery, setDiscovery] = useState<GitHubSkillDiscovery | null>(null);
  const [selectedSubpaths, setSelectedSubpaths] = useState<Set<string>>(() => new Set());
  const [dirQuery, setDirQuery] = useState('');
  const [customIndexUrl, setCustomIndexUrl] = useState('');
  const [showCustomIndex, setShowCustomIndex] = useState(false);
  const [dirResult, setDirResult] = useState<PublicSkillSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [previewQueue, setPreviewQueue] = useState<PreviewQueueItem[] | null>(null);
  const [activePreviewIndex, setActivePreviewIndex] = useState(0);

  const generation = useRef(0);
  const writing = useRef(false);

  useLayoutEffect(() => {
    if (!open) {
      setLoading(false);
      setError('');
      setPreviewQueue(null);
      setActivePreviewIndex(0);
    }
    return () => { generation.current++; };
  }, [open]);

  async function read<T>(load: () => Promise<T>, apply: (result: T) => void) {
    if (loading || importing || !open) return;
    const started = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const result = await load();
      if (generation.current === started) apply(result);
    } catch (err) {
      if (generation.current === started) setError(errorMessage(err, t('tools.workspace.operationFailed')));
    } finally {
      if (generation.current === started) setLoading(false);
    }
  }

  function scanGithub() {
    const source = githubInput.trim();
    if (!source || loading) return;
    setDiscovery(null);
    setScannedSource('');
    setSelectedSubpaths(new Set());
    return read(() => native.inspectGithubSkills(source), result => {
      setDiscovery(result);
      setScannedSource(source);
      if (result.skills.length === 1) setSelectedSubpaths(new Set([result.skills[0].subpath]));
    });
  }

  function searchDirectory() {
    setDirResult(null);
    return read(() => native.searchPublicSkillIndex(dirQuery.trim(), customIndexUrl.trim() || null), setDirResult);
  }

  function previewGithubSelection() {
    if (!discovery || !selectedSubpaths.size || loading) return;
    const paths = discovery.skills.filter(item => selectedSubpaths.has(item.subpath)).map(item => item.subpath);
    const source = scannedSource || discovery.repo;
    return read(async () => paths.length === 1
      ? [await native.previewGithubSkill(source, paths[0], 'github')]
      : native.previewGithubSelection(source, paths), previews => {
      if (previews.length !== paths.length) throw new Error(t('tools.workspace.operationFailed'));
      setPreviewQueue(previews.map((preview, i) => ({ source, subpath: paths[i], sourceKind: 'github', preview })));
      setActivePreviewIndex(0);
    });
  }

  function previewPublicEntry(entry: PublicSkillEntry) {
    // @ref keeps slashes in branch names separate from the selected subdirectory.
    const source = entry.gitRef ? entry.repo + '@' + entry.gitRef : entry.repo;
    const subpath = entry.subpath ?? null;
    return read(() => native.previewGithubSkill(source, subpath, 'public_index'), preview => {
      setPreviewQueue([{ source, subpath, sourceKind: 'public_index', preview }]);
      setActivePreviewIndex(0);
    });
  }

  async function confirmImport() {
    if (!previewQueue?.length || writing.current) return;
    writing.current = true;
    setImporting(true);
    setError('');
    try {
      const [first] = previewQueue;
      const results = previewQueue.length === 1
        ? [{ package: await native.importGithubSkill(first.source, first.subpath, first.sourceKind,
          first.preview.digest, first.preview.existingDigest), error: null }]
        : await native.importGithubSelection(first.source, previewQueue.map(item => ({
          subpath: item.subpath ?? '', expectedNew: item.preview.digest, expectedExisting: item.preview.existingDigest,
        })));
      if (results.length !== previewQueue.length) throw new Error(t('tools.workspace.operationFailed'));
      const imported = results.flatMap(item => item.package ? [item.package] : []);
      if (imported.length) onImported(imported);
      const failed = previewQueue.filter((_, index) => !results[index].package);
      if (failed.length) {
        setPreviewQueue(failed);
        setActivePreviewIndex(0);
        setSelectedSubpaths(new Set(failed.map(item => item.subpath ?? '')));
        setError(results.flatMap((item, i) => item.package ? [] : [
          previewQueue[i].preview.name + ' · ' + (item.error || t('tools.workspace.operationFailed')),
        ]).join(' · '));
      } else {
        setPreviewQueue(null);
        onClose();
      }
    } catch (err) {
      setError(errorMessage(err, t('tools.workspace.operationFailed')));
    } finally {
      writing.current = false;
      setImporting(false);
    }
  }

  function toggleSkill(entry: RemoteSkillEntry) {
    setSelectedSubpaths((current) => {
      const next = new Set(current);
      if (next.has(entry.subpath)) next.delete(entry.subpath);
      else next.add(entry.subpath);
      return next;
    });
  }

  function selectAllGithub() {
    if (!discovery) return;
    if (selectedSubpaths.size === discovery.skills.length) {
      setSelectedSubpaths(new Set());
    } else {
      setSelectedSubpaths(new Set(discovery.skills.map((skill) => skill.subpath)));
    }
  }

  const activePreview = previewQueue?.[activePreviewIndex] ?? null;

  return (
    <GuideDialog
      wide
      open={open}
      title={activePreview ? t('tools.skillRemote.previewTitle', { name: activePreview.preview.name }) : t('tools.skillRemote.dialogTitle')}
      hint={t('tools.skillRemote.dialogHint')}
      onClose={() => { if (!importing) onClose(); }}
    >
      <div className={styles.stack}>
        {previewQueue && activePreview ? (
          <>
            {previewQueue.length > 1 && (
              <div className={styles.previewTabs} role="tablist">
                {previewQueue.map((item, idx) => (
                  <button
                    key={`${item.source}:${item.subpath ?? ''}`}
                    type="button"
                    role="tab"
                    aria-selected={idx === activePreviewIndex}
                    className={styles.previewTab}
                    onClick={() => setActivePreviewIndex(idx)}
                  >
                    {item.preview.name}
                  </button>
                ))}
              </div>
            )}
            <div className={styles.metaRow}>
              <Badge>{t('tools.skillRemote.previewFiles', { count: activePreview.preview.fileCount })}</Badge>
              <Badge>{t('tools.skillRemote.previewDigest', { digest: activePreview.preview.digest.slice(0, 12) })}</Badge>
              <span className={styles.muted}>{activePreview.preview.source}</span>
            </div>
            {isSkillManifest(activePreview.preview.manifest) && (
              <SkillManifestView manifest={activePreview.preview.manifest} directory={activePreview.preview.name} />
            )}
            <SkillDiffList changes={activePreview.preview.changes} />
            {error && <StatusBanner tone="error">{error}</StatusBanner>}
            <div className="dialog-footer">
              <Button disabled={importing} onClick={() => { setPreviewQueue(null); setError(''); }}>
                {t('tools.skillRemote.previewBack')}
              </Button>
              <span className="dialog-footer-gap" />
              <Button variant="primary" loading={importing} disabled={importing} onClick={() => void confirmImport()}>
                {importing
                  ? t('tools.skillRemote.importing')
                  : previewQueue.length > 1
                    ? t('tools.skillRemote.previewConfirmBatch', { count: previewQueue.length })
                    : t('tools.skillRemote.previewConfirm')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <Segmented<RemoteTab>
              label={t('tools.skillRemote.dialogTitle')}
              value={tab}
              onChange={(next) => { generation.current++; setLoading(false); setTab(next); setError(''); }}
              options={[
                { value: 'github', label: t('tools.skillRemote.tabGithub') },
                { value: 'directory', label: t('tools.skillRemote.tabDirectory') },
              ]}
            />

            {tab === 'github' ? (
              <div className={styles.section}>
                <label className={styles.field}>
                  <span>{t('tools.skillRemote.githubLabel')}</span>
                  <div className={styles.inputRow}>
                    <input
                      type="text"
                      value={githubInput}
                      disabled={loading}
                      placeholder={t('tools.skillRemote.githubPlaceholder')}
                      onChange={(event) => {
                        const next = event.target.value;
                        setGithubInput(next);
                        if (discovery && next.trim() !== scannedSource) {
                          setDiscovery(null);
                          setScannedSource('');
                          setSelectedSubpaths(new Set());
                        }
                      }}
                      onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void scanGithub(); } }}
                    />
                    <Button variant={discovery ? 'secondary' : 'primary'} loading={loading} disabled={loading || !githubInput.trim()} onClick={() => void scanGithub()}>
                      {loading ? t('tools.skillRemote.githubScanning') : t('tools.skillRemote.githubScan')}
                    </Button>
                  </div>
                </label>

                {error && <StatusBanner tone="error">{error}</StatusBanner>}

                {!discovery && !loading && (
                  <p className={styles.muted}>{t('tools.skillRemote.githubEmpty')}</p>
                )}

                {discovery && (
                  <div className={styles.results}>
                    <div className={styles.resultsHead}>
                      <strong>{t('tools.skillRemote.githubFound', { count: discovery.skills.length, repo: discovery.repo, ref: discovery.gitRef })}</strong>
                      {discovery.skills.length > 1 && (
                        <Button size="sm" variant="ghost" onClick={selectAllGithub}>
                          {t('tools.skillRemote.githubSelectAll')}
                        </Button>
                      )}
                    </div>
                    <ul className={styles.list}>
                      {discovery.skills.map((skill) => {
                        const checked = selectedSubpaths.has(skill.subpath);
                        return (
                          <li key={skill.subpath || skill.name} className={styles.item}>
                            <label className={styles.checkRow}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={loading}
                                onChange={() => toggleSkill(skill)}
                              />
                              <div className={styles.itemCopy}>
                                <div className={styles.itemTitleRow}>
                                  <strong>{skill.name}</strong>
                                  <Badge>{t('tools.skillRemote.previewFiles', { count: skill.fileCount })}</Badge>
                                  {skill.issues.length > 0 && <Badge tone="warning">{t('tools.skills.specIssues')}</Badge>}
                                </div>
                                {skill.description && <p className={styles.itemDesc}>{skill.description}</p>}
                                {skill.subpath && <code className={styles.itemPath}>{skill.subpath}</code>}
                              </div>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                    <div className="dialog-footer">
                      <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
                      <span className="dialog-footer-gap" />
                      <Button
                        variant="primary"
                        loading={loading}
                        disabled={loading || selectedSubpaths.size === 0}
                        onClick={() => void previewGithubSelection()}
                      >
                        {t('tools.skillRemote.githubPreviewSelected', { count: selectedSubpaths.size })}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className={styles.section}>
                <label className={styles.field}>
                  <span>{t('tools.skillRemote.directoryLabel')}</span>
                  <div className={styles.inputRow}>
                    <input
                      type="search"
                      value={dirQuery}
                      disabled={loading}
                      placeholder={t('tools.skillRemote.directoryPlaceholder')}
                      onChange={(event) => { setDirResult(null); setDirQuery(event.target.value); }}
                      onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void searchDirectory(); } }}
                    />
                    <Button variant="primary" loading={loading} disabled={loading} onClick={() => void searchDirectory()}>
                      {loading ? t('tools.skillRemote.directorySearching') : t('tools.skillRemote.directorySearch')}
                    </Button>
                  </div>
                </label>

                <details className={styles.advancedIndex} open={showCustomIndex} onToggle={(event) => setShowCustomIndex(event.currentTarget.open)}>
                  <summary>{t('tools.skillRemote.directoryIndexLabel')}</summary>
                  <input
                    type="url"
                    value={customIndexUrl}
                    disabled={loading}
                    placeholder={t('tools.skillRemote.directoryIndexPlaceholder')}
                    onChange={(event) => { setDirResult(null); setCustomIndexUrl(event.target.value); }}
                  />
                </details>

                {error && <StatusBanner tone="error">{error}</StatusBanner>}

                {dirResult?.degraded && (
                  <StatusBanner tone="warning">
                    {dirResult.notice || t('tools.skillRemote.directoryDegraded')}
                  </StatusBanner>
                )}

                {dirResult && !dirResult.entries.length && !dirResult.degraded && (
                  <StatePanel layout="inline" state="no-results" title={t('tools.skillRemote.directoryEmpty')} />
                )}

                {dirResult && dirResult.entries.length > 0 && (
                  <ul className={styles.list}>
                    {dirResult.entries.map((entry) => (
                      <li key={entry.id} className={styles.dirRow}>
                        <div className={styles.itemCopy}>
                          <div className={styles.itemTitleRow}>
                            <strong>{entry.name}</strong>
                            {typeof entry.installs === 'number' && entry.installs > 0 && (
                              <Badge>{t('tools.skillRemote.directoryInstalls', { count: entry.installs })}</Badge>
                            )}
                          </div>
                          {entry.description && <p className={styles.itemDesc}>{entry.description}</p>}
                          <code className={styles.itemPath}>
                            {entry.repo}{entry.subpath ? `/${entry.subpath}` : ''}
                          </code>
                        </div>
                        <Button
                          size="sm"
                          disabled={loading}
                          icon={<Icon name="download" size={13} />}
                          onClick={() => void previewPublicEntry(entry)}
                        >
                          {t('tools.skillRemote.previewAction')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </GuideDialog>
  );
}
