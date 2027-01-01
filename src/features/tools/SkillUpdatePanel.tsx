import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlowGap, FlowPanel, FlowProgress, FlowRow, FlowRows, type FlowStep } from '../../components/FlowPanel';
import type { FocusFallback } from '../../components/useModalSurface';
import { Button } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { errorMessage } from '../../lib/feedback';
import { native } from '../../lib/native';
import { runQueue, type QueueStop } from '../../lib/taskQueue';
import type { SkillPackage, SkillUpdateCheck } from '../../types/resources';
import { SkillPreview } from './SkillRemoteDialog';
import styles from './SkillRemoteDialog.module.css';

type Row = { id: string; name: string; state: 'waiting' | 'checking' | 'current' | 'available' | 'unsupported' | 'failed' | 'skipped' | 'updated'; check: SkillUpdateCheck | null; error: string };
const TONES = { waiting: 'waiting', checking: 'running', current: 'ok', available: 'warning', unsupported: 'skipped', failed: 'failed', skipped: 'skipped', updated: 'ok' } as const;

/** What to check: every package given, one after the other, or one whose check is already known. */
export type SkillUpdateRequest = { packages: Pick<SkillPackage, 'id' | 'name'>[]; known?: SkillUpdateCheck };

function rowOf(check: SkillUpdateCheck, fallback: string): Row {
  const base = { id: check.packageId, name: check.name, check, error: '' };
  if (check.status === 'up_to_date') return { ...base, state: 'current' };
  if (check.status === 'unsupported_source') return { ...base, state: 'unsupported' };
  // An update without its differences cannot be reviewed, so it counts as not checked.
  if (check.status === 'update_available' && check.preview) return { ...base, state: 'available' };
  return { ...base, state: 'failed', error: check.error || fallback };
}

/** Checks upstream updates in a side panel. Each update shows its differences and is confirmed by itself. */
export function SkillUpdatePanel({ request, onClose, onChecked, onUpdated, onOpen, fallbackFocus }: {
  request: SkillUpdateRequest | null;
  onClose: () => void;
  onChecked?: (check: SkillUpdateCheck) => void;
  onUpdated: (pkg: SkillPackage) => void;
  /** Shows an updated package in the library. */
  onOpen: (pkg: SkillPackage) => void;
  fallbackFocus?: FocusFallback;
}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[]>([]);
  const [viewed, setViewed] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState<Record<string, SkillPackage>>({});
  const stop = useRef<QueueStop | null>(null);
  const live = useRef<SkillUpdateRequest | null>(null);
  const writing = useRef(false);

  useEffect(() => {
    live.current = request;
    setError(''); setUpdated({}); setRunning(false); setStopping(false);
    if (!request) { setRows([]); setViewed(null); return; }
    if (request.known) {
      const row = rowOf(request.known, t('tools.workspace.operationFailed'));
      setRows([row]);
      setViewed(row.state === 'available' ? row.id : null);
    } else {
      setRows(request.packages.map(({ id, name }) => ({ id, name, state: 'waiting', check: null, error: '' })));
      setViewed(null);
      void check(request.packages);
    }
    return () => { live.current = null; if (stop.current) stop.current.stopped = true; stop.current = null; };
  }, [request]);

  const put = (id: string, change: Partial<Row>) => setRows(current => current.map(row => row.id === id ? { ...row, ...change } : row));

  async function check(list: { id: string; name: string }[]) {
    if (stop.current) return;
    const owner = live.current;
    const current = () => owner !== null && live.current === owner;
    const token: QueueStop = { stopped: false };
    stop.current = token;
    setRunning(true); setStopping(false);
    await runQueue(list, 1, token, async ({ id }) => {
      if (!current()) return;
      put(id, { state: 'checking', error: '' });
      try {
        const result = await native.checkSkillUpdates(id);
        if (!current()) return;
        put(id, rowOf(result, t('tools.workspace.operationFailed')));
        onChecked?.(result);
      } catch (value) {
        if (current()) put(id, { state: 'failed', check: null, error: errorMessage(value, t('tools.workspace.operationFailed')) });
      }
    }, ({ id }) => { if (current()) put(id, { state: 'skipped' }); });
    if (stop.current === token) stop.current = null;
    if (current()) { setRunning(false); setStopping(false); }
  }

  const row = rows.find(item => item.id === viewed) ?? null;
  const preview = row?.check?.preview ?? null;

  async function apply() {
    if (!row?.check || !preview || writing.current) return;
    writing.current = true;
    setApplying(true); setError('');
    try {
      const pkg = await native.applySkillUpdate(row.id, preview.digest, row.check.currentDigest);
      put(row.id, { state: 'updated', check: null });
      setUpdated(current => ({ ...current, [row.id]: pkg }));
      setViewed(null);
      onUpdated(pkg);
    } catch (value) { setError(errorMessage(value, t('tools.workspace.operationFailed'))); }
    finally { writing.current = false; setApplying(false); }
  }
  /** Reads the upstream again. What comes back is a new difference to review and confirm. */
  async function recheck() {
    if (!row) return;
    setError('');
    await check([row]);
  }

  const reviewing = !!row && (row.state === 'available' || row.state === 'checking' && !!preview);
  const done = rows.filter(item => item.state !== 'waiting' && item.state !== 'checking').length;
  const count = (state: Row['state']) => rows.filter(item => item.state === state).length;
  const step: FlowStep = applying ? 'confirm' : reviewing ? 'preview' : count('updated') ? 'result' : 'source';

  return <FlowPanel
    open={!!request}
    step={step}
    size={reviewing ? 'wide' : 'medium'}
    title={reviewing ? t('tools.skillRemote.updateDialogTitle', { name: row.name }) : t('tools.skillRemote.updatesTitle')}
    hint={t(reviewing ? 'tools.skillRemote.updateDialogHint' : 'tools.skillRemote.updatesHint')}
    busy={applying}
    fallbackFocus={fallbackFocus}
    onClose={onClose}
    footer={reviewing ? <>
      <Button disabled={applying} onClick={() => { setViewed(null); setError(''); }}>{t('tools.skillRemote.updatesBack')}</Button>
      <FlowGap />
      {error && <Button disabled={applying || running} loading={row.state === 'checking'} onClick={() => void recheck()}>{t('tools.skillRemote.checkAgain')}</Button>}
      <Button variant="primary" loading={applying} disabled={row.state !== 'available'} onClick={() => void apply()}>{applying ? t('tools.skillRemote.updating') : t('tools.skillRemote.confirmUpdate')}</Button>
    </> : <><FlowGap /><Button variant={running ? 'secondary' : 'primary'} onClick={onClose}>{t(running ? 'common.dialog.close' : 'common.flow.done')}</Button></>}
  >
    {reviewing && preview ? <>
      {error && <StatusBanner tone="error">{error}</StatusBanner>}
      <SkillPreview key={preview.digest} preview={preview} />
    </> : <>
      {running
        ? <FlowProgress done={done} total={rows.length} names={rows.filter(item => item.state === 'checking').map(item => item.name)} stopping={stopping}
          onStop={() => { if (stop.current) { stop.current.stopped = true; setStopping(true); } }} />
        : <p className={styles.muted} role="status">{t('tools.skillRemote.updatesSummary', { available: count('available'), current: count('current') + count('updated'), failed: count('failed') })}</p>}
      <FlowRows label={t('tools.skillRemote.updatesList')}>
        {rows.map(item => <FlowRow key={item.id} data-skill-update={item.name} state={TONES[item.state]} status={t(`tools.skillRemote.updateState.${item.state}`)} title={item.name}
          reason={item.error || (item.state === 'updated' ? t('tools.skillRemote.updatedNotice', { name: item.name }) : undefined)}
          actions={<>
            {item.state === 'available' && <Button size="sm" aria-label={`${t('tools.skillRemote.viewChanges')} · ${item.name}`} onClick={() => { setError(''); setViewed(item.id); }}>{t('tools.skillRemote.viewChanges')}</Button>}
            {!running && (item.state === 'failed' || item.state === 'skipped') && <Button size="sm" aria-label={`${t('tools.skillRemote.checkAgain')} · ${item.name}`} onClick={() => void check([item])}>{t('tools.skillRemote.checkAgain')}</Button>}
            {updated[item.id] && <Button size="sm" aria-label={`${t('common.flow.open')} · ${item.name}`} onClick={() => { onClose(); onOpen(updated[item.id]); }}>{t('common.flow.open')}</Button>}
          </>} />)}
      </FlowRows>
    </>}
  </FlowPanel>;
}
