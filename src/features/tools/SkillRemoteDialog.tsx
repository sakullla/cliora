import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlowGap, FlowPanel, FlowProgress, FlowRow, FlowRows, type FlowStep } from '../../components/FlowPanel';
import type { FocusFallback } from '../../components/useModalSurface';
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
  SkillImportOutcome,
  SkillPackage,
} from '../../types/resources';
import { SkillManifestView, isSkillManifest } from './SkillManifestView';
import styles from './SkillRemoteDialog.module.css';
import { errorMessage } from '../../lib/feedback';
import { runQueue, type QueueStop } from '../../lib/taskQueue';
import { holdDuplicates, importable, importItem, withPreview, type ImportItem, type ImportSource } from './skillImportModel';

function failureText(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error;
  return errorMessage(error, fallback);
}

/** Shared per-file text diff & binary SHA-256 comparison list for remote import & updates (R7). */
export function SkillDiffList({
  changes,
  afterLabel,
  nested = false,
}: {
  changes: SkillFileChange[];
  afterLabel?: string;
  nested?: boolean;
}) {
  const { t } = useTranslation();
  const nextLabel = afterLabel ?? t('tools.skills.importAfterLabel');

  if (!changes.length) return null;
  return (
    <div className={styles.diffList} data-nested={nested || undefined}>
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

type RemoteTab = 'github' | 'directory';
export function hasSkillUpstream(pkg: SkillPackage) {
  return !!pkg.upstreamRepo || pkg.sourceKind === 'https_zip';
}

/** What a preview contains: the counts, the digest, the manifest with its issues, and every changed file. */
export function SkillPreview({ preview, nested = false }: { preview: SkillImportPreview; nested?: boolean }) {
  const { t } = useTranslation();
  return <div className={styles.stack} data-skill-preview={preview.name} data-nested={nested || undefined}>
    <div className={styles.metaRow}>
      <Badge>{t('tools.skillRemote.previewFiles', { count: preview.fileCount })}</Badge>
      <Badge title={preview.digest}>{t('tools.skillRemote.previewDigest', { digest: preview.digest.slice(0, 12) })}</Badge>
      <span className={styles.muted}>{preview.source}</span>
    </div>
    {isSkillManifest(preview.manifest) && <SkillManifestView manifest={preview.manifest} directory={preview.name} />}
    <SkillDiffList changes={preview.changes} nested={nested} />
  </div>;
}

/**
 * Imports Skills from GitHub or a public directory in a side panel. Every item is read, approved and
 * imported on its own: one that fails names its reason and never holds back or repeats the others.
 */
export function SkillRemoteDialog({
  open,
  onClose,
  onImported,
  onOpen,
  fallbackFocus,
}: {
  open: boolean;
  onClose: () => void;
  /** After each import, with the packages it stored. */
  onImported: (packages: SkillPackage[]) => void;
  /** Shows an imported package in the library. */
  onOpen: (pkg: SkillPackage) => void;
  fallbackFocus?: FocusFallback;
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
  const [error, setError] = useState('');
  const [step, setStep] = useState<FlowStep>('source');
  const [items, setItems] = useState<ImportItem[]>([]);
  const [viewed, setViewed] = useState<string | null>(null);
  const [reading, setReading] = useState<{ keys: string[]; stopping: boolean } | null>(null);
  const [importing, setImporting] = useState(false);

  const generation = useRef(0);
  const writing = useRef(false);
  const readStop = useRef<QueueStop | null>(null);

  // What was typed, found and selected stays for the next visit; previews are read again.
  useLayoutEffect(() => {
    if (!open) {
      setLoading(false);
      setError('');
      setStep('source');
      setItems([]);
      setViewed(null);
      setReading(null);
    }
    return () => { generation.current++; if (readStop.current) readStop.current.stopped = true; };
  }, [open]);

  async function read<T>(load: () => Promise<T>, apply: (result: T) => void) {
    if (loading || !open) return;
    const started = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const result = await load();
      if (generation.current === started) apply(result);
    } catch (err) {
      if (generation.current === started) setError(failureText(err, t('tools.workspace.operationFailed')));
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

  const update = (key: string, change: (item: ImportItem) => ImportItem) => setItems(current => current.map(item => item.key === key ? change(item) : item));

  /** Reads previews one by one. Each has its own outcome; stopping leaves the rest unread. */
  async function readEach(list: ImportItem[], started: number) {
    const stop: QueueStop = { stopped: false };
    readStop.current = stop;
    setReading({ keys: list.map(item => item.key), stopping: false });
    const live = () => generation.current === started;
    await runQueue(list, 1, stop, async ({ key, source, subpath, sourceKind }) => {
      update(key, item => ({ ...item, state: 'reading', error: '' }));
      try {
        const preview = await native.previewGithubSkill(source, subpath, sourceKind);
        if (live()) setItems(current => holdDuplicates(current.map(item => item.key === key ? withPreview(item, preview) : item)));
      } catch (err) {
        // An older preview no longer stands for what the source holds now.
        if (live()) update(key, item => ({ ...item, state: 'unread', error: failureText(err, t('tools.workspace.operationFailed')) }));
      }
    }, () => {});
    if (readStop.current === stop) readStop.current = null;
    if (live()) setReading(null);
  }

  async function openPreviews(sources: ImportSource[]) {
    if (!sources.length || loading) return;
    const started = ++generation.current;
    const list = sources.map(importItem);
    setItems(list);
    setViewed(list.length === 1 ? list[0].key : null);
    setError('');
    setStep('preview');
    if (list.length > 1) {
      setReading({ keys: list.map(item => item.key), stopping: false });
      setItems(list.map(item => ({ ...item, state: 'reading' })));
      try {
        // One download for the whole selection. It fails as a whole, so only then is each read by itself.
        const previews = await native.previewGithubSelection(list[0].source, list.map(item => item.subpath ?? ''));
        if (generation.current !== started) return;
        if (previews.length === list.length) {
          setItems(holdDuplicates(list.map((item, index) => withPreview(item, previews[index]))));
          setReading(null);
          return;
        }
      } catch { /* The single reads below name the reason of each one. */ }
      if (generation.current !== started) return;
      setItems(list);
    }
    await readEach(list, started);
  }

  function previewGithubSelection() {
    if (!discovery) return;
    const source = scannedSource || discovery.repo;
    return openPreviews(discovery.skills.filter(skill => selectedSubpaths.has(skill.subpath))
      .map(skill => ({ source, subpath: skill.subpath, sourceKind: 'github', label: skill.name })));
  }

  function previewPublicEntry(entry: PublicSkillEntry) {
    // @ref keeps slashes in branch names separate from the selected subdirectory.
    const source = entry.gitRef ? entry.repo + '@' + entry.gitRef : entry.repo;
    return openPreviews([{ source, subpath: entry.subpath ?? null, sourceKind: 'public_index', label: entry.name }]);
  }

  /** Reads one item again. New content comes back as a preview to review, never as an import. */
  function readAgain(item: ImportItem) {
    if (reading || importing) return;
    setStep('preview');
    setViewed(item.key);
    void readEach([item], generation.current);
  }

  function stopReading() {
    if (!readStop.current) {
      // The whole selection comes as one download. Its answer no longer counts, and each item can be read by itself.
      generation.current++;
      setReading(null);
      setItems(current => current.map(item => item.state === 'reading' ? { ...item, state: 'unread' } : item));
      return;
    }
    readStop.current.stopped = true;
    setReading(current => current && { ...current, stopping: true });
  }

  /** Imports exactly the digests on screen; the native side refuses anything that changed since. */
  async function importItems(list: ImportItem[]) {
    const approved = list.flatMap(item => item.preview ? [{ item, preview: item.preview }] : []);
    if (!approved.length || writing.current || reading) return;
    writing.current = true;
    setImporting(true);
    setStep('confirm');
    const keys = new Set(approved.map(({ item }) => item.key));
    setItems(current => current.map(item => keys.has(item.key) ? { ...item, state: 'importing', error: '' } : item));
    const settle = (key: string, pkg: SkillPackage | null | undefined, reason?: string | null) => update(key, item => pkg
      ? { ...item, state: 'imported', imported: pkg, error: '' }
      : { ...item, state: 'failed', error: reason || t('tools.workspace.operationFailed') });
    const stored: SkillPackage[] = [];
    try {
      let outcomes: SkillImportOutcome[] | null = null;
      if (approved.length > 1) {
        const selections = approved.map(({ item, preview }) => ({ subpath: item.subpath ?? '', expectedNew: preview.digest, expectedExisting: preview.existingDigest }));
        // Refused as a whole, nothing was stored: each is then imported by itself.
        outcomes = await native.importGithubSelection(approved[0].item.source, selections).catch(() => null);
      }
      if (outcomes?.length === approved.length) {
        outcomes.forEach((outcome, index) => {
          if (outcome.package) stored.push(outcome.package);
          settle(approved[index].item.key, outcome.package, outcome.error);
        });
      } else for (const { item, preview } of approved) {
        try {
          const pkg = await native.importGithubSkill(item.source, item.subpath, item.sourceKind, preview.digest, preview.existingDigest);
          stored.push(pkg);
          settle(item.key, pkg);
        } catch (err) { settle(item.key, null, failureText(err, t('tools.workspace.operationFailed'))); }
      }
    } finally {
      writing.current = false;
      setImporting(false);
      setStep('result');
      if (stored.length) onImported(stored);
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
    setSelectedSubpaths(new Set(selectedSubpaths.size === discovery.skills.length ? [] : discovery.skills.map((skill) => skill.subpath)));
  }

  function backToSource() {
    generation.current++;
    if (readStop.current) readStop.current.stopped = true;
    setReading(null);
    setItems([]);
    setStep('source');
  }

  const ready = importable(items);
  const imported = items.filter(item => item.state === 'imported').length;
  const readDone = reading ? items.filter(item => reading.keys.includes(item.key) && item.state !== 'reading' && (item.preview || item.error)).length : 0;
  const idle = !reading && !importing;

  function row(item: ImportItem) {
    const name = item.preview?.name ?? item.label;
    const { preview } = item;
    const replaces = !!preview?.existingDigest && preview.existingDigest !== preview.digest;
    const same = !!preview?.existingDigest && preview.existingDigest === preview.digest;
    const viewable = !!preview && step !== 'result' && (item.state === 'ready' || item.state === 'duplicate' || item.state === 'failed');
    const shown = viewable && viewed === item.key;
    const tone = item.state === 'imported' ? 'ok' : item.state === 'failed' || item.error ? 'failed' : item.state === 'reading' || item.state === 'importing' ? 'running' : item.state === 'ready' ? replaces || item.changed ? 'warning' : 'ok' : item.state === 'duplicate' ? 'warning' : 'skipped';
    const status = item.state === 'ready' ? t(replaces ? 'tools.skillRemote.itemReplaces' : same ? 'tools.skillRemote.itemSame' : 'tools.skillRemote.itemNew')
      : item.state === 'unread' && item.error ? t('tools.skillRemote.itemUnreadable') : t(`tools.skillRemote.itemState.${item.state}`);
    return <FlowRow key={item.key} data-skill-import={name} state={tone} status={status} title={name} meta={item.subpath || undefined}
      reason={item.error || (item.state === 'duplicate' ? t('tools.skillRemote.duplicateReason') : item.changed && item.state === 'ready' ? t('tools.skillRemote.changedReason') : undefined)}
      actions={<>
        {viewable && items.length > 1 && <Button size="sm" variant="ghost" aria-expanded={shown} aria-label={`${t('tools.skillRemote.viewChanges')} · ${name}`} onClick={() => setViewed(shown ? null : item.key)}>{t('tools.skillRemote.viewChanges')}</Button>}
        {idle && item.state === 'failed' && preview && <Button size="sm" aria-label={`${t('tools.skillRemote.retryImport')} · ${name}`} onClick={() => void importItems([item])}>{t('tools.skillRemote.retryImport')}</Button>}
        {idle && (item.state === 'failed' || item.state === 'unread' || item.state === 'duplicate') && <Button size="sm" aria-label={`${t('tools.skillRemote.readAgain')} · ${name}`} onClick={() => readAgain(item)}>{t('tools.skillRemote.readAgain')}</Button>}
        {item.imported && <Button size="sm" disabled={!idle} aria-label={`${t('common.flow.open')} · ${name}`} onClick={() => { onClose(); onOpen(item.imported!); }}>{t('common.flow.open')}</Button>}
      </>}>
      {shown && preview && <SkillPreview preview={preview} nested />}
    </FlowRow>;
  }

  const footer = step === 'source' ? <>
    <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
    <FlowGap />
    {tab === 'github' && discovery && <Button variant="primary" loading={loading} disabled={loading || selectedSubpaths.size === 0} onClick={() => void previewGithubSelection()}>
      {t('tools.skillRemote.githubPreviewSelected', { count: selectedSubpaths.size })}
    </Button>}
  </> : step === 'preview' ? <>
    <Button onClick={backToSource}>{t('tools.skillRemote.previewBack')}</Button>
    <FlowGap />
    <Button variant="primary" disabled={!idle || !ready.length} onClick={() => void importItems(ready)}>
      {ready.length > 1 ? t('tools.skillRemote.previewConfirmBatch', { count: ready.length }) : t('tools.skillRemote.previewConfirm')}
    </Button>
  </> : step === 'confirm' ? <Button variant="primary" loading>{t('tools.skillRemote.importing')}</Button> : <>
    {ready.length > 0 && <Button onClick={() => setStep('preview')}>{t('tools.skillRemote.reviewRest', { count: ready.length })}</Button>}
    <FlowGap />
    <Button variant="primary" onClick={onClose}>{t('common.flow.done')}</Button>
  </>;

  const showingDiff = step !== 'source' && step !== 'result' && (
    (viewed !== null && !!items.find(item => item.key === viewed)?.preview)
    || items.some(item => !!item.preview?.existingDigest && item.preview.existingDigest !== item.preview.digest)
  );

  return (
    <FlowPanel
      open={open}
      step={step}
      size={showingDiff ? 'wide' : 'medium'}
      title={items.length === 1 ? t('tools.skillRemote.previewTitle', { name: items[0].preview?.name ?? items[0].label }) : t('tools.skillRemote.dialogTitle')}
      hint={t('tools.skillRemote.dialogHint')}
      busy={importing}
      fallbackFocus={fallbackFocus}
      onClose={onClose}
      footer={footer}
    >
      {step === 'source' ? <>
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
      </> : <>
        {reading && <FlowProgress done={readDone} total={reading.keys.length} names={items.filter(item => item.state === 'reading').map(item => item.label)}
          stopping={reading.stopping} onStop={stopReading} />}
        {step === 'result' && <p className={styles.muted} role="status">{t('tools.skillRemote.importSummary', { ok: imported, rest: items.length - imported })}</p>}
        <FlowRows label={t('tools.skillRemote.importList')}>{items.map(row)}</FlowRows>
      </>}
    </FlowPanel>
  );
}
