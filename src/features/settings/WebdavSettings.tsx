import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { native, nativeAvailable } from '../../lib/native';
import { confirmAction } from '../../lib/confirm';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon, type IconName } from '../../components/Icon';
import type { RestoreBlocker, SyncProgress, SyncStatus, SyncTransfer, WebdavSetup } from '../../types/portable';
import type { Project } from '../../types/launch';
import { Badge, Button, Card, StatusBadge, Switch } from '../../components/ui';
import styles from './Sync.module.css';
import { ConflictCenter } from './ConflictCenter';
import { SettingsSubView } from './SettingsLayout';
import { MIN_PASSPHRASE, Metric, Notice, PassphraseField, TextField, TransferList, endpointHost, relativeTime, useKindLabel, webdavAddressError } from './syncParts';
import { errorMessage } from '../../lib/feedback';

const PREVIEW_LIMIT = 4;
const PHASES = ['connect', 'compare', 'transfer', 'apply'] as const;

type Activity = { compared: number; uploaded: number; downloaded: number; transfers: SyncTransfer[] };
type SyncLine = { id: string; direction: string; label: string; kind: string; deleted: boolean };
type SyncRun = {
  open: boolean;
  running: boolean;
  dismissed: boolean;
  phase: string;
  detail: string;
  direction: string;
  kind: string;
  deleted: boolean;
  done: number;
  total: number;
  lines: SyncLine[];
  result: SyncStatus | null;
};

function activityOf(status: SyncStatus | null): Activity | null {
  if (!status) return null;
  if (status.receipt) {
    return {
      compared: status.receipt.compared,
      uploaded: status.receipt.uploaded,
      downloaded: status.receipt.downloaded,
      transfers: status.receipt.transfers ?? [],
    };
  }
  const transfers = status.transfers ?? [];
  if (transfers.length || status.compared || status.uploaded || status.downloaded) {
    return { compared: status.compared ?? 0, uploaded: status.uploaded, downloaded: status.downloaded, transfers };
  }
  return null;
}

function stepIndex(phase: string) {
  if (phase === 'compare') return 1;
  if (phase === 'transfer' || phase === 'save') return 2;
  if (phase === 'apply' || phase === 'done') return 3;
  return 0;
}

const emptySetup = (endpoint = '', enabled = true): WebdavSetup => ({
  endpoint, username: '', authPassword: '', encryptionPassword: '', previousEncryptionPassword: '', enabled,
});

function missingDirectoryPath(blocker: Pick<RestoreBlocker, 'detail' | 'missingPath' | 'code'> | string) {
  if (typeof blocker !== 'string') {
    const structured = blocker.missingPath?.trim();
    if (structured) return structured;
    if (blocker.code && blocker.code !== 'missing_directory') return '';
    blocker = blocker.detail;
  }
  const mark = '目录不存在：';
  const index = blocker.indexOf(mark);
  return index < 0 ? '' : blocker.slice(index + mark.length).trim();
}

const selectedDirectoryMark = '写入已选目录：';

function selectedDirectory(blocker: Pick<RestoreBlocker, 'detail' | 'selectedPath' | 'code'> | string) {
  if (typeof blocker !== 'string') {
    const structured = blocker.selectedPath?.trim();
    if (structured) return structured;
    if (blocker.code && blocker.code !== 'selected_directory_write_failed') return '';
    blocker = blocker.detail;
  }
  const index = blocker.indexOf(selectedDirectoryMark);
  return index < 0 ? '' : blocker.slice(index + selectedDirectoryMark.length).trim();
}

function blockerDetail(detail: string) {
  const index = detail.indexOf(`\n${selectedDirectoryMark}`);
  return index < 0 ? detail : detail.slice(0, index);
}

function sameDirectory(left: string, right: string) {
  const normalize = (value: string) => value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalize(left) === normalize(right);
}

function failureText(reason: unknown, fallback: string) {
  if (typeof reason === 'string') return reason.trim() || fallback;
  if (reason && typeof reason === 'object' && 'message' in reason && typeof reason.message === 'string') return errorMessage(reason).trim() || fallback;
  return fallback;
}

export function WebdavSettings({ active, editing, onEdit, busy, setBusy, revision = 0 }: {
  active: boolean;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  revision?: number;
}) {
  const { t, i18n } = useTranslation();
  const kindLabel = useKindLabel();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [setup, setSetup] = useState<WebdavSetup>(emptySetup());
  const [center, setCenter] = useState<{ open: boolean; focusKey: string | null }>({ open: false, focusKey: null });
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [run, setRun] = useState<SyncRun | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [localOnlyExpanded, setLocalOnlyExpanded] = useState(false);
  const issuePanel = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [readError, setReadError] = useState('');
  const [projectError, setProjectError] = useState('');
  const [projectsLoading, setProjectsLoading] = useState(false);
  const statusGeneration = useRef(0);
  const projectGeneration = useRef(0);
  const editorTrigger = useRef<HTMLButtonElement>(null);
  const focusTrigger = useRef(false);

  async function loadProjects() {
    const request = ++projectGeneration.current;
    setProjectsLoading(true);
    setProjectError('');
    try {
      const next = await native.listProjects();
      if (projectGeneration.current !== request) return;
      setProjects(next);
      setProjectsLoaded(true);
    } catch {
      if (projectGeneration.current !== request) return;
      setProjectsLoaded(false);
      setProjects([]);
      setProjectError(t('settings.webdav.projectsFailed'));
    } finally {
      if (projectGeneration.current === request) setProjectsLoading(false);
    }
  }

  async function refreshStatus() {
    const request = ++statusGeneration.current;
    try {
      const next = await native.getWebdavStatus();
      if (statusGeneration.current !== request) return;
      setReadError('');
      setStatus(next);
    } catch (reason) {
      if (statusGeneration.current === request) setReadError(failureText(reason, t('settings.webdav.statusFailed')));
    }
  }

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    void refreshStatus();
    void loadProjects();
    return () => {
      statusGeneration.current += 1;
      projectGeneration.current += 1;
    };
  }, [active, revision]);

  useEffect(() => {
    if (!editing && active && focusTrigger.current && !busy && !run?.open) {
      focusTrigger.current = false;
      editorTrigger.current?.focus();
    }
  }, [editing, active, busy, run?.open]);

  function beginAction() {
    statusGeneration.current += 1;
    setBusy(true);
    setReadError('');
    setError('');
    setMessage('');
  }

  function editSetup() {
    if (busy || !status) return;
    setSetup(emptySetup(status.endpoint ?? '', status.configured ? status.enabled : true));
    setError('');
    setMessage('');
    onEdit(true);
  }

  function cancelSetup() {
    if (busy) return;
    setSetup(emptySetup());
    setError('');
    focusTrigger.current = true;
    onEdit(false);
  }

  function updateSetup(patch: Partial<WebdavSetup>) {
    setError('');
    setSetup((current) => ({ ...current, ...patch }));
  }

  async function configure() {
    if (!canSave) return;
    beginAction();
    try {
      // An empty encryption password tells the engine to use the connection password.
      const request = { ...setup, endpoint: setup.endpoint.trim(), username: setup.username.trim(), encryptionPassword: '', previousEncryptionPassword: '' };
      let next = await native.configureWebdav(request);
      if ('replacementSpaceId' in next) {
        const accepted = await confirmAction(t('settings.webdav.replaceSpaceDetail', { endpoint: request.endpoint }), () => mounted.current, {
          title: t('settings.webdav.replaceSpaceTitle'), confirmLabel: t('settings.webdav.useSpace'),
        });
        if (!accepted) return;
        next = await native.configureWebdav({ ...request, confirmedSpaceId: next.replacementSpaceId });
        if ('replacementSpaceId' in next) throw new Error(t('settings.webdav.configureFailed'));
      }
      setStatus(next); setReadError(''); onEdit(false);
      setSetup(emptySetup(next.endpoint ?? '', next.enabled));
      setMessage(t('settings.webdav.configured'));
      if (next.enabled) await executeSync();
    } catch (reason) { setError(failureText(reason, t('settings.webdav.configureFailed'))); }
    finally { setBusy(false); }
  }

  async function toggleEnabled() {
    if (busy || !status) return;
    beginAction();
    try { setStatus(await native.setWebdavEnabled(!status.enabled)); }
    catch (reason) { setError(failureText(reason, t('settings.webdav.toggleFailed'))); }
    finally { setBusy(false); }
  }

  async function executeSync() {
    setReceiptOpen(false);
    setRun({ open: true, running: true, dismissed: false, phase: 'connect', detail: '', direction: '', kind: '', deleted: false, done: 0, total: 0, lines: [], result: null });
    let stop: (() => void) | undefined;
    try {
      stop = await listen<SyncProgress>('cliora:sync-progress', (event) => {
        const payload = event.payload;
        if (!payload) return;
        setRun((current) => {
          if (!current?.running) return current;
          const lines = payload.direction
            ? [...current.lines, { id: `${payload.direction}:${payload.key}:${current.lines.length}`, direction: payload.direction, label: payload.detail, kind: payload.kind, deleted: payload.deleted }].slice(-8)
            : current.lines;
          return { ...current, phase: payload.phase || current.phase, detail: payload.detail, direction: payload.direction, kind: payload.kind, deleted: payload.deleted, done: payload.done, total: payload.total, lines };
        });
      }).catch(() => undefined);
      const next = await native.syncWebdavNow();
      if (!mounted.current) return next;
      setStatus(next);
      setRun((current) => {
        if (!current || current.dismissed) return null;
        return { ...current, running: false, result: next, phase: 'done' };
      });
      return next;
    } catch (reason) {
      if (mounted.current) {
        setError(failureText(reason, t('settings.webdav.syncFailed')));
        setRun(null);
        await refreshStatus();
      }
      return null;
    } finally { stop?.(); }
  }

  async function syncNow() {
    if (busy) return;
    beginAction();
    try { await executeSync(); }
    finally { if (mounted.current) setBusy(false); }
  }

  function closeRun() {
    setRun((current) => {
      if (!current) return current;
      if (current.running) return { ...current, open: false, dismissed: true };
      return null;
    });
  }

  async function resolve(key: string, versionId: string | null, deleted: boolean, options: { announce?: boolean } = {}): Promise<boolean> {
    if (busy) return false;
    if (deleted && !await confirmAction(t('settings.webdav.confirmDelete'), () => mounted.current, { title: t('settings.webdav.confirmDeleteTitle'), confirmLabel: t('settings.webdav.deleteLocal'), destructive: true })) return false;
    const label = status?.conflicts.find(item => item.key === key)?.label ?? '';
    beginAction();
    try {
      setStatus(await native.resolveWebdavConflict(key, versionId));
      if (options.announce !== false) setMessage(deleted ? t('settings.webdav.acceptedDelete', { label }) : versionId ? t('settings.webdav.usedRemote', { label }) : t('settings.webdav.keptLocal', { label }));
      return true;
    }
    catch (reason) {
      await refreshStatus();
      throw new Error(failureText(reason, t('settings.webdav.resolveFailed')));
    }
    finally { setBusy(false); }
  }

  async function chooseDirectory(project: Project) {
    if (busy) return;
    beginAction();
    try {
      const picked = await open({ title: t('settings.webdav.chooseDirectoryTitle'), directory: true, multiple: false });
      if (typeof picked !== 'string' || !mounted.current) return;
      const updated = await native.relinkProject(project.id, picked);
      setProjects((current) => current.map((item) => item.id === updated.id ? updated : item));
      setMessage(t('settings.webdav.directoryLinked', { name: updated.name }));
      await refreshStatus();
    } catch (reason) {
      setError(failureText(reason, t('settings.webdav.relinkFailed')));
      await refreshStatus();
    } finally { setBusy(false); }
  }

  function blockerCleared(next: SyncStatus | null | undefined, key: string) {
    return !!next && Array.isArray(next.blockers) && !next.blockers.some((item) => item.key === key);
  }

  async function retryStatus() {
    if (busy) return;
    beginAction();
    try { await refreshStatus(); }
    finally { if (mounted.current) setBusy(false); }
  }

  async function retryNative(blocker: RestoreBlocker) {
    if (busy) return;
    beginAction();
    try {
      const next = await native.retryRestoreBlocker(blocker.key);
      if (blockerCleared(next, blocker.key)) {
        setStatus(next);
        setMessage(t('settings.webdav.nativeReady', { label: blocker.label }));
        return;
      }
      if (next) setStatus(next);
      const detail = blockerDetail(next?.blockers?.find((item) => item.key === blocker.key)?.detail || blocker.detail);
      if (blocker.action === 'install') setMessage(t('settings.webdav.installHint', { label: blocker.label, detail }));
      else setError(detail || t('settings.webdav.writeFailed'));
    } catch (reason) {
      const detail = blockerDetail(errorMessage(reason, '') || blocker.detail);
      await refreshStatus();
      if (blocker.action === 'install') setMessage(t('settings.webdav.installHint', { label: blocker.label, detail }));
      else setError(detail || t('settings.webdav.writeFailed'));
    } finally { setBusy(false); }
  }

  async function acceptLogin(blocker: RestoreBlocker) {
    const next = await native.retryRestoreBlocker(blocker.key);
    if (blockerCleared(next, blocker.key)) {
      setStatus(next);
      setMessage(t('settings.webdav.nativeReady', { label: blocker.label }));
      return true;
    }
    if (next) setStatus(next);
    return false;
  }

  async function relogin(blocker: RestoreBlocker) {
    if (busy) return;
    const id = blocker.key.startsWith('account:') ? blocker.key.slice('account:'.length) : '';
    beginAction();
    try {
      const accounts = await native.listAccounts();
      const account = accounts.find((item) => item.id === id);
      const capabilities = await native.accountCapabilities();
      const method = capabilities.find((item) => item.toolId === account?.toolId)?.methods[0];
      if (account?.state === 'signed_in' && !account.pendingLogin) {
        try {
          if (await acceptLogin(blocker)) return;
        } catch { /* The saved sign-in was not accepted. Start the login again. */ }
      }
      if (!account || !method) {
        setError(blocker.detail || t('settings.webdav.reloginFailed'));
        return;
      }
      const started = await native.startAccountLogin(account.id, account.version, method);
      if (started.state === 'signed_in' && !started.pendingLogin) {
        if (await acceptLogin(blocker)) return;
      }
      setMessage(t('settings.webdav.reloginStarted'));
    } catch (reason) {
      setError(failureText(reason, t('settings.webdav.reloginFailed')));
      await refreshStatus();
    } finally { setBusy(false); }
  }

  async function writeChosenDirectory(blocker: RestoreBlocker) {
    if (busy) return;
    const path = selectedDirectory(blocker);
    const project = projects.find((item) => item.path && sameDirectory(item.path, path));
    if (!project?.path) {
      setError(t('settings.webdav.writeFailed'));
      return;
    }
    beginAction();
    try {
      const updated = await native.relinkProject(project.id, project.path);
      setProjects((current) => current.map((item) => item.id === updated.id ? updated : item));
      await refreshStatus();
      setMessage(t('settings.webdav.directoryWritten', { label: blocker.label }));
    } catch (reason) {
      setError(failureText(reason, t('settings.webdav.writeFailed')));
      await refreshStatus();
    } finally { setBusy(false); }
  }

  async function runBlocker(blocker: RestoreBlocker) {
    if (selectedDirectory(blocker)) {
      await writeChosenDirectory(blocker);
      return;
    }
    if (blocker.action === 'relink') {
      const path = missingDirectoryPath(blocker);
      const project = projects.find((item) => item.path && sameDirectory(item.path, path));
      if (project) { await chooseDirectory(project); return; }
      setError(blocker.detail);
      return;
    }
    if (blocker.action === 'install' || blocker.action === 'retry') {
      await retryNative(blocker);
      return;
    }
    if (blocker.action === 'relogin') {
      await relogin(blocker);
      return;
    }
    await syncNow();
  }

  function itemIcon(action: string, chosen: boolean): IconName {
    if (chosen || action === 'relink') return 'folder';
    if (action === 'install') return 'download';
    if (action === 'relogin') return 'user';
    return 'refresh';
  }

  function blockerTag(action: string, chosen: boolean) {
    if (chosen || action === 'relink') return t('settings.webdav.tagDirectory');
    if (action === 'install') return t('settings.webdav.tagInstall');
    if (action === 'relogin') return t('settings.webdav.tagLogin');
    return t('settings.webdav.tagWrite');
  }

  function summary(activity: Activity, conflictCount: number, localOnlyCount = 0) {
    const moved = Math.max(activity.uploaded + activity.downloaded, activity.transfers.length);
    if (moved === 0 && applyCount + conflictCount > 0) return {
      moved,
      headline: conflictCount ? t('settings.webdav.conflictsLeft', { count: conflictCount }) : t('settings.webdav.blockerOnly', { count: applyCount }),
      detail: t('settings.webdav.conflictOnly', { count: activity.compared }),
    };
    const headline = moved === 0 ? t('settings.webdav.alreadyAligned') : t('settings.webdav.syncedSome', { count: moved });
    const detail = moved === 0
      ? (activity.compared > 0 ? t('settings.webdav.alreadyAlignedDetail', { count: activity.compared }) : t('settings.webdav.emptyTransfer'))
      : t('settings.webdav.syncedSomeDetail', { downloaded: activity.downloaded, uploaded: activity.uploaded });
    if (localOnlyCount > 0) return {
      moved,
      headline: t('settings.webdav.syncLimited', { count: localOnlyCount }),
      detail: t('settings.webdav.syncLimitedDetail', { count: localOnlyCount, downloaded: activity.downloaded, uploaded: activity.uploaded }),
    };
    return { moved, headline, detail };
  }

  function progressText(current: SyncRun) {
    if (current.phase === 'connect') return t('settings.webdav.progressConnect');
    if (current.phase === 'read') return t('settings.webdav.progressRead');
    if (current.phase === 'compare') return current.detail ? t('settings.webdav.progressCompareItem', { name: current.detail }) : t('settings.webdav.progressCompare');
    if (current.phase === 'save') return t('settings.webdav.progressSave');
    if (current.phase === 'apply' || current.phase === 'done') return t('settings.webdav.progressApply');
    if (current.phase === 'transfer') {
      const name = current.deleted || !current.detail ? t('settings.webdav.deletedItem', { kind: kindLabel(current.kind) }) : current.detail;
      return current.direction === 'download' ? t('settings.webdav.liveReceived', { name }) : t('settings.webdav.liveUploaded', { name });
    }
    return t('settings.webdav.progressWait');
  }

  function metrics(activity: Activity) {
    return <div className={styles.metrics}>
      <Metric icon="search" tone="muted" label={t('settings.webdav.metricCompared')} value={activity.compared} />
      <Metric icon="arrowDown" tone="info" label={t('settings.webdav.metricReceived')} value={activity.downloaded} />
      <Metric icon="upload" tone="accent" label={t('settings.webdav.metricUploaded')} value={activity.uploaded} />
    </div>;
  }

  function resultActions(onClose: () => void) {
    return <>
      {itemIssues && <Button onClick={onClose}>{t('settings.webdav.progressClose')}</Button>}
      <Button variant="primary" data-dialog-save onClick={() => {
        onClose();
        if (conflicts.length) setCenter({ open: true, focusKey: conflicts[0].key });
        else if (applyCount) requestAnimationFrame(() => {
          issuePanel.current?.focus({ preventScroll: true });
          issuePanel.current?.scrollIntoView({ block: 'start' });
        });
      }}>{t(conflicts.length ? 'settings.webdav.showConflicts' : applyCount ? 'settings.webdav.actionNext' : 'settings.webdav.progressClose')}</Button>
    </>;
  }

  function resultView(activity: Activity | null, headline: string, detail: string, conflictCount: number, moved: number) {
    const received = activity?.transfers.filter((item) => item.direction === 'download') ?? [];
    const sent = activity?.transfers.filter((item) => item.direction !== 'download') ?? [];
    return <div className={`sync-dialog sync-activity ${styles.dialogBody}`}>
      <div className={styles.result}>
        <span className={styles.resultMark} data-tone={itemIssues ? 'warn' : undefined} aria-hidden="true"><Icon name={itemIssues ? 'alert' : 'check'} size={24} /></span>
        <div className={styles.resultCopy}>
          <p className={styles.headline}>{headline}</p>
          <p className={styles.detail}>{detail}</p>
        </div>
      </div>
      {activity && metrics(activity)}
      {conflictCount > 0 && moved > 0 && <p className={styles.note}><Icon name="alert" size={14} />{t('settings.webdav.conflictsLeft', { count: conflictCount })}</p>}
      {!!received.length && <div className={styles.group}><h3><span>{t('settings.webdav.receivedTitle')}</span><Badge>{received.length}</Badge></h3><TransferList items={received} /></div>}
      {!!sent.length && <div className={styles.group}><h3><span>{t('settings.webdav.uploadedTitle')}</span><Badge>{sent.length}</Badge></h3><TransferList items={sent} /></div>}
      {applyCount > 0 && (moved > 0 || conflictCount > 0) && <p className={styles.note}>{t('settings.webdav.blockerOnly', { count: applyCount })}</p>}
    </div>;
  }

  const relinkPaths = new Set(status?.blockers?.filter((item) => item.action === 'relink').map((item) => missingDirectoryPath(item)));
  const missingProjects = projects.filter((project) => !project.available && !!project.path && relinkPaths.has(project.path));
  const blockers = (status?.blockers ?? []).filter((blocker) => {
    if (blocker.action !== 'relink') return true;
    const path = missingDirectoryPath(blocker);
    if (!projectsLoaded || !path) return true;
    if (missingProjects.some((project) => project.path === path)) return false;
    if (projects.some((project) => project.path === path && project.available)) return false;
    return true;
  });
  const conflicts = status?.conflicts ?? [];
  const localOnly = status?.localOnly ?? [];
  const visibleLocalOnly = localOnlyExpanded ? localOnly : localOnly.slice(0, PREVIEW_LIMIT);
  const applyCount = missingProjects.length + blockers.length;
  const itemIssues = applyCount + conflicts.length > 0;
  const issueWhy = conflicts.length && applyCount
    ? t('settings.webdav.issueWhyBoth', { conflicts: conflicts.length, apply: applyCount })
    : conflicts.length
      ? t('settings.webdav.issueWhyConflicts', { count: conflicts.length })
      : t('settings.webdav.issueWhyApply', { count: applyCount });
  const passwordShort = setup.authPassword.length < MIN_PASSPHRASE;
  const addressError = webdavAddressError(setup.endpoint);
  const canSave = nativeAvailable && !busy && !!setup.endpoint.trim() && !addressError && !!setup.username.trim() && !passwordShort;
  const last = status?.lastSuccess ? relativeTime(status.lastSuccess, i18n.language) : null;
  const host = endpointHost(status?.endpoint);
  const activity = activityOf(status);
  const activitySummary = activity ? summary(activity, conflicts.length, localOnly.length) : null;
  const hiddenTransfers = Math.max(0, (activity?.transfers.length ?? 0) - PREVIEW_LIMIT);
  const receiptAt = status?.receipt?.at ? relativeTime(status.receipt.at, i18n.language) : null;
  const resultActivity = run?.result ? activityOf(run.result) ?? { compared: 0, uploaded: 0, downloaded: 0, transfers: [] } : null;
  const resultSummary = resultActivity ? summary(resultActivity, run?.result?.conflicts.length ?? 0, run?.result?.localOnly?.length ?? 0) : null;
  const phaseLabels = [t('settings.webdav.phaseConnect'), t('settings.webdav.phaseCompare'), t('settings.webdav.phaseTransfer'), t('settings.webdav.phaseApply')];
  const tone = !status?.configured ? 'idle' : status.lastError ? 'danger' : !status.enabled ? 'paused' : itemIssues ? 'warning' : 'ok';
  const syncing = !!run?.running;

  const readiness = <span className={styles.ready} data-partial={itemIssues ? '' : undefined}>
    <span>{itemIssues ? t('settings.webdav.partialReady') : t('settings.webdav.readyNow')}</span>
  </span>;

  return <section className={styles.column} id="webdav-sync-section" aria-label={t('settings.webdav.title')}>
    {editing ? <SettingsSubView title={status?.configured ? t('settings.webdav.editTitle') : t('settings.webdav.configure')} hint={t('settings.webdav.securityNote')}
      onBack={cancelSetup} backDisabled={busy}>
      <form className={`sync-dialog ${styles.dialogBody}`} onSubmit={(event) => { event.preventDefault(); if (canSave) void configure(); }}>
        <TextField disabled={busy} aria-invalid={!!addressError} label={t('settings.webdav.endpoint')} icon="globe" type="url" value={setup.endpoint} placeholder="https://dav.example.com/cliora/" autoComplete="url" hint={addressError ? t(addressError) : t('settings.webdav.endpointHint')} autoFocus={!setup.endpoint} onChange={(event) => updateSetup({ endpoint: event.target.value })} />
        <div className={styles.userFields}>
          <TextField disabled={busy} label={t('settings.webdav.username')} icon="user" value={setup.username} autoComplete="username" autoFocus={!!setup.endpoint} onChange={(event) => updateSetup({ username: event.target.value })} />
          <PassphraseField disabled={busy} label={t('settings.webdav.password')} value={setup.authPassword} autoComplete="new-password" placeholder={t('settings.webdav.passwordPlaceholder')} meter
            hint={passwordShort ? t('settings.webdav.passwordMore', { count: Math.max(0, MIN_PASSPHRASE - setup.authPassword.length) }) : t('settings.webdav.passwordOk')}
            onChange={(value) => updateSetup({ authPassword: value })} />
        </div>
        <div className={`${styles.dialogFoot} ${styles.formFoot}`}>
          {error && <Notice tone="error">{error}</Notice>}
          <Button disabled={busy} onClick={cancelSetup}>{t('common.dialog.cancel')}</Button>
          <Button type="submit" variant="primary" data-dialog-save disabled={!canSave}>{busy ? t('settings.webdav.verifying') : t('settings.webdav.save')}</Button>
        </div>
      </form>
    </SettingsSubView> : <>
    {status?.configured ? <Card className={styles.hero} data-tone={tone}>
      <div className={styles.heroTop}>
        <div className={styles.heroCopy}>
          <div className={styles.heroTitle}><h2>{t('settings.webdav.title')}</h2><StatusBadge dot domain="sync" state={status.lastError ? 'error' : status.enabled ? 'on' : 'off'} />{!status.lastError && readiness}</div>
          <p className={styles.heroMeta}>
            <span title={last?.absolute}>{last ? t('settings.webdav.lastSuccess', { time: last.text }) : t('settings.webdav.neverSynced')}</span>
            {host && <span title={t('settings.webdav.serverTitle')}>{host}</span>}
          </p>
        </div>
        {syncing ? <Button variant="primary" icon={<span className={styles.spin} data-active><Icon name="refresh" size={14} /></span>}
          onClick={() => setRun(current => current && { ...current, open: true, dismissed: false })}>{t('settings.webdav.showRun')}</Button> : !status.lastError && <span className={styles.actions}>
          <Button disabled={busy} ref={editorTrigger} onClick={editSetup}>{t('settings.webdav.editConnection')}</Button>
          <Button variant="primary" disabled={busy} icon={<Icon name="refresh" size={14} />} onClick={() => void syncNow()}>{t('settings.webdav.syncNow')}</Button>
        </span>}
      </div>
      {!status.enabled && !status.lastError && <p className={styles.heroNote}>{t('settings.webdav.pausedNote')}</p>}
      {status.lastError && !syncing && <div className={styles.heroError}>
        <Icon name="alert" size={16} />
        <span className={styles.heroErrorText}>{t('settings.webdav.syncFailureDetail', { error: status.lastError })}</span>
        <span className={styles.actions}>
          <Button disabled={busy} icon={<Icon name="refresh" size={14} />} onClick={() => void syncNow()}>{t('settings.webdav.retry')}</Button>
          <Button disabled={busy} ref={editorTrigger} onClick={editSetup}>{t('settings.webdav.editConnection')}</Button>
        </span>
      </div>}
      {syncing && run && <span className={styles.runHint} role="status">{progressText(run)}</span>}
      {!!status.pendingChanges && <p className={styles.heroNote}>{t('settings.webdav.pendingUpload', { count: status.pendingChanges })}</p>}
      <Switch className={styles.autoSync} checked={status.enabled} disabled={busy} onChange={() => void toggleEnabled()} title={t('settings.webdav.autoSyncHint')}
        label={<span className={styles.switchText}><strong>{t('settings.webdav.autoSync')}</strong><small>{t('settings.webdav.autoSyncHint')}</small></span>} />
      <p className={styles.heroNote}>{t('settings.webdav.localProjectsNote')}</p>
      {/* Diagnostics stay folded: the raw values are only needed when something looks wrong. */}
      <details className={styles.diagnostics}>
        <summary>{t('settings.webdav.diagnostics')}</summary>
        <p className={styles.diagnosticsHint}>{t('settings.webdav.diagnosticsHint')}</p>
        <dl>
          <div><dt>{t('settings.webdav.diagServer')}</dt><dd>{host || t('settings.webdav.diagNone')}</dd></div>
          <div><dt>{t('settings.webdav.diagLastSuccessAt')}</dt><dd title={last?.absolute}>{last ? last.absolute : t('settings.webdav.diagNone')}</dd></div>
          <div><dt>{t('settings.webdav.diagPending')}</dt><dd>{status.pendingChanges ?? 0}</dd></div>
          <div><dt>{t('settings.webdav.diagReceipt')}</dt><dd>{status.receipt ? t('settings.webdav.diagReceiptValue', { compared: status.receipt.compared, downloaded: status.receipt.downloaded, uploaded: status.receipt.uploaded }) : t('settings.webdav.diagReceiptNone')}</dd></div>
        </dl>
      </details>
    </Card> : status ? <Card className={styles.hero} data-tone="idle" data-intro="">
      <div className={styles.heroTop}>
        <div className={styles.heroCopy}>
          <div className={styles.heroTitle}><h2>{t('settings.webdav.title')}</h2><StatusBadge dot domain="sync" state="not_connected" /></div>
          <p className={styles.heroLead}>{t('settings.webdav.description')}</p>
        </div>
      </div>
      <ul className={styles.features}>
        <li><Icon name="shield" size={16} /><span><strong>{t('settings.webdav.featureEncrypt')}</strong><small>{t('settings.webdav.featureEncryptDetail')}</small></span></li>
        <li><Icon name="refresh" size={16} /><span><strong>{t('settings.webdav.featureAuto')}</strong><small>{t('settings.webdav.featureAutoDetail')}</small></span></li>
        <li><Icon name="check" size={16} /><span><strong>{t('settings.webdav.featureConflict')}</strong><small>{t('settings.webdav.featureConflictDetail')}</small></span></li>
      </ul>
      <div className={styles.heroFoot}>
        {itemIssues ? readiness : <small className={styles.footHint}>{t('settings.webdav.notConnectedHint')}</small>}
        <span className={styles.actions}><Button variant="primary" disabled={busy} icon={<Icon name="link" size={14} />} ref={editorTrigger} onClick={editSetup}>{t('settings.webdav.configure')}</Button></span>
      </div>
    </Card> : <Card className={styles.hero} data-tone={readError ? 'danger' : 'idle'}>
      <div className={styles.heroTop}>
        <div className={styles.heroCopy}>
          <div className={styles.heroTitle}><h2>{t('settings.webdav.title')}</h2><Badge tone={readError ? 'danger' : 'neutral'}>{readError ? t('settings.webdav.statusFailed') : t('settings.webdav.statusLoading')}</Badge></div>
          <p className={styles.heroLead}>{readError ? t('settings.webdav.statusUnknownHint') : t('settings.webdav.statusLoading')}</p>
        </div>
      </div>
      {readError && <div className={styles.heroFoot}><span className={styles.footHint} role="alert">{readError}</span><Button variant="primary" loading={busy} icon={<Icon name="refresh" size={14} />} onClick={() => void retryStatus()}>{t('settings.webdav.retry')}</Button></div>}
    </Card>}

    {status && readError && <Notice tone="error"><div className={styles.retryLine}><span>{readError}</span>
      <Button size="sm" disabled={busy} onClick={() => void retryStatus()}>{t('settings.webdav.retry')}</Button>
    </div></Notice>}
    {error && (!status?.configured || error !== status.lastError) &&
      <Notice tone="error" onDismiss={() => setError('')}>{error}</Notice>}
    {message && <Notice tone="success" onDismiss={() => setMessage('')}>{message}</Notice>}

    {(applyCount > 0 || conflicts.length > 0) && <Card className={styles.card} data-tone="warning">
      <header className={styles.cardHead}>
        <div><h3><span>{t('settings.webdav.actionsTitle')}</span><span className={styles.countText}>{applyCount + conflicts.length}</span></h3><p>{issueWhy}</p></div>
      </header>
      {!!conflicts.length && <section className={styles.issueGroup}>
        <h4><span>{t('settings.webdav.sectionConflicts')}</span><span className={styles.countText}>{conflicts.length}</span></h4>
        <ul className={styles.issues}>
          {conflicts.slice(0, PREVIEW_LIMIT).map((conflict) => <li className={styles.issue} data-kind="conflict" key={conflict.key}>
            <span className={styles.issueIcon} data-tone="conflict" aria-hidden="true"><Icon name="copy" size={16} /></span>
            <span className={styles.issueBody}>
              <span className={styles.issueTitle}><strong>{conflict.label}</strong><span className={styles.issueKind}>{kindLabel(conflict.key.split(':')[0])}</span>{conflict.remoteDeleted && <Badge tone="danger">{t('settings.webdav.remoteDeletedBadge')}</Badge>}</span>
              <small>{t('settings.webdav.conflictRowHint', { count: Math.max(conflict.remoteVersions, conflict.versions.length) })}</small>
            </span>
            <Button disabled={busy} onClick={() => setCenter({ open: true, focusKey: conflict.key })}>{t('settings.webdav.openConflictCenter')}</Button>
          </li>)}
        </ul>
        {conflicts.length > PREVIEW_LIMIT && <Button variant="ghost" disabled={busy}
          onClick={() => setCenter({ open: true, focusKey: conflicts[PREVIEW_LIMIT].key })}>{t('settings.webdav.allConflicts', { count: conflicts.length })}</Button>}
      </section>}
      {applyCount > 0 && <section ref={issuePanel} tabIndex={-1} className={styles.issueGroup}>
        <h4><span>{t('settings.webdav.sectionApply')}</span><span className={styles.countText}>{applyCount}</span></h4>
        {projectError && blockers.some((item) => item.action === 'relink' || selectedDirectory(item)) && <Notice tone="error">
          <div className={styles.retryLine}><span>{projectError}</span>
            <Button size="sm" disabled={busy} onClick={() => void loadProjects()}>{t('settings.webdav.retryProjects')}</Button>
          </div>
        </Notice>}
        <ul className={styles.issues}>
          {missingProjects.map((project) => <li className={styles.issue} key={project.id}>
            <span className={styles.issueIcon} aria-hidden="true"><Icon name="folder" size={16} /></span>
            <span className={styles.issueBody}><span className={styles.issueTitle}><strong>{project.name}</strong><span className={styles.issueKind}>{t('settings.webdav.tagDirectory')}</span></span><small>{project.path ? t('settings.webdav.missingDirectory', { path: project.path }) : t('settings.webdav.missingDirectoryUnknown')}</small></span>
            <Button disabled={busy} onClick={() => void chooseDirectory(project)}>{t('settings.webdav.chooseDirectory')}</Button>
          </li>)}
          {blockers.map((blocker) => {
            const chosen = !!selectedDirectory(blocker);
            return <li className={styles.issue} key={blocker.key}>
              <span className={styles.issueIcon} aria-hidden="true"><Icon name={itemIcon(blocker.action, chosen)} size={16} /></span>
              <span className={styles.issueBody}><span className={styles.issueTitle}><strong>{blocker.label}</strong><span className={styles.issueKind}>{blockerTag(blocker.action, chosen)}</span></span><small>{blockerDetail(blocker.detail)}</small></span>
              <Button disabled={busy || ((chosen || blocker.action === 'relink') && (projectsLoading || !!projectError))} onClick={() => void runBlocker(blocker)}>{chosen ? t('settings.webdav.writeChosenDirectory') : blocker.action === 'install' ? t('settings.webdav.installCli') : blocker.action === 'relogin' ? t('settings.webdav.relogin') : blocker.action === 'relink' ? t('settings.webdav.chooseDirectory') : t('settings.webdav.retry')}</Button>
            </li>;
          })}
        </ul>
      </section>}
    </Card>}

    {!!localOnly.length && <Card className={styles.card} data-local-only>
      <header className={styles.cardHead}>
        <div><h3>{t('settings.webdav.localOnlyTitle')} <span className={styles.countText}>{localOnly.length}</span></h3><p>{t('settings.webdav.localOnlyHint', { count: localOnly.length })}</p></div>
      </header>
      <ul className={styles.issues}>{visibleLocalOnly.map((item) => <li className={styles.issue} key={item.key}>
        <span className={styles.issueIcon} aria-hidden="true"><Icon name="folder" size={16} /></span>
        <span className={styles.issueBody}><span className={styles.issueTitle}><strong>{item.label}</strong><span className={styles.issueKind}>{kindLabel(item.kind)}</span></span><small>{item.reason}</small></span>
      </li>)}</ul>
      {localOnly.length > PREVIEW_LIMIT && <Button variant="ghost" onClick={() => setLocalOnlyExpanded((value) => !value)}>{localOnlyExpanded ? t('settings.webdav.localOnlyLess') : t('settings.webdav.localOnlyMore', { count: localOnly.length - PREVIEW_LIMIT })}</Button>}
    </Card>}

    <ConflictCenter open={center.open} conflicts={conflicts} focusKey={center.focusKey}
      onClose={() => setCenter((current) => ({ ...current, open: false }))}
      onResolve={(key, versionId, deleted, options) => resolve(key, versionId, deleted, options)}
      onBulkDone={(count) => setMessage(t('settings.webdav.keepAllLocalDone', { count }))} />

    {status?.configured && <Card className={styles.card}>
      <header className={styles.cardHead}>
        <div><h3>{t('settings.webdav.activityTitle')}</h3>{receiptAt && <p title={receiptAt.absolute}>{receiptAt.text}</p>}</div>
        {activity && (hiddenTransfers > 0 || activity.transfers.length > 0) && <Button variant="ghost" size="sm" onClick={() => setReceiptOpen(true)}>{hiddenTransfers > 0 ? t('settings.webdav.moreTransfers', { count: hiddenTransfers }) : t('settings.webdav.viewReceipt')}<Icon name="chevronRight" size={14} /></Button>}
      </header>
      {activitySummary && activity ? <div className={styles.activity}>
        <p className={styles.headline}><span>{activitySummary.headline}</span><span className={styles.detail}>{activitySummary.detail}</span></p>
        {metrics(activity)}
        {conflicts.length > 0 && activitySummary.moved > 0 && <p className={styles.note}><Icon name="alert" size={14} />{t('settings.webdav.conflictsLeft', { count: conflicts.length })}</p>}
        {!!activity.transfers.length && <TransferList items={activity.transfers} limit={PREVIEW_LIMIT} />}
      </div> : <div className={styles.emptyActivity}>
        <p className={styles.headline}>{status.lastSuccess ? t('settings.webdav.noReceipt') : t('settings.webdav.noActivity')}</p>
        <p className={styles.detail}>{status.lastSuccess ? t('settings.webdav.noReceiptDetail') : t('settings.webdav.noActivityDetail')}</p>
      </div>}
    </Card>}
    </>}

    <GuideDialog open={!!run?.open} footer={run && !run.running ? resultActions(closeRun) : undefined} title={run?.running ? t('settings.webdav.progressTitle') : t('settings.webdav.progressDoneTitle')} onClose={closeRun}>
      {run && run.running && <div className={`sync-dialog sync-activity ${styles.dialogBody}`}>
        <div className={styles.runHead}>
          <span className={styles.runGlyph} aria-hidden="true" />
          <div className={styles.runCopy}><strong>{progressText(run)}</strong>{run.total > 0 && <small>{t('settings.webdav.progressCount', { done: Math.min(run.done, run.total), total: run.total })}</small>}</div>
        </div>
        <ol className={styles.steps} aria-label={t('settings.webdav.progressTitle')}>{PHASES.map((id, index) => {
          const current = stepIndex(run.phase);
          const state = index < current ? 'done' : index === current ? 'current' : 'wait';
          return <li key={id} data-state={state}><span className={styles.stepMark}>{state === 'done' ? <Icon name="check" size={12} /> : index + 1}</span><span>{phaseLabels[index]}</span></li>;
        })}</ol>
        <div className={styles.track} role="progressbar" aria-valuemin={0} aria-valuemax={run.total > 0 ? run.total : undefined} aria-valuenow={run.total > 0 ? Math.min(run.done, run.total) : undefined} aria-valuetext={progressText(run)} data-indeterminate={run.total > 0 ? undefined : ''}>
          <span style={run.total > 0 ? { width: `${Math.min(100, Math.round((run.done / run.total) * 100))}%` } : undefined} />
        </div>
        {!!run.lines.length && <TransferList items={run.lines.map((line) => ({ ...line, key: line.id }))} live />}
        <p className={styles.runHint}>{t('settings.webdav.progressBackground')}</p>
      </div>}
      {run && !run.running && resultView(resultActivity, resultSummary?.headline ?? t('settings.webdav.emptyTransfer'), resultSummary?.detail ?? t('settings.webdav.emptyTransfer'), run.result?.conflicts.length ?? 0, resultSummary?.moved ?? 0)}
    </GuideDialog>
    <GuideDialog open={receiptOpen && !run?.open} footer={resultActions(() => setReceiptOpen(false))} title={t('settings.webdav.progressDoneTitle')} hint={receiptAt ? receiptAt.absolute : undefined} onClose={() => setReceiptOpen(false)}>
      {activitySummary && activity && resultView(activity, activitySummary.headline, activitySummary.detail, conflicts.length, activitySummary.moved)}
    </GuideDialog>
  </section>;
}
