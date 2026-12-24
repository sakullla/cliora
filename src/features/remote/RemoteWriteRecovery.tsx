import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native } from '../../lib/native';
import { EmptyState } from '../../components/EmptyState';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { SkeletonRows } from '../../components/Skeleton';
import { Badge, Button } from '../../components/ui';
import { StatusBanner } from '../../components/StatusBanner';
import { confirmAction } from '../../lib/confirm';
import type { RemoteTarget, RemoteWriteReceipt } from '../../types/remote';
import { beginWriteReceiptInspection, captureWriteReceiptVersions, clearWriteFault, rememberListedWriteReceipt, rememberWriteReceipt, unresolvedWrite, useWriteFaults, useWriteReceipts } from './writeReceipts';
import styles from './RemoteWriteRecovery.module.css';

const text = (error: unknown) => error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);

export function RemoteWriteRecovery({
  target,
  openRequest = null,
  listenGlobalEvents = true,
  onCloseRequest,
}: {
  target: RemoteTarget | null;
  openRequest?: { token: number } | null;
  listenGlobalEvents?: boolean;
  onCloseRequest?: () => void;
}) {
  const { t } = useTranslation();
  const receipts = useWriteReceipts();
  const faults = useWriteFaults();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const loading = useRef<AbortController | null>(null);
  const seenOpenToken = useRef<number | null>(null);
  const current = receipts.filter(item => item.targetId === target?.id);
  const fault = faults.find(item => item.targetId === target?.id);

  const load = useCallback(async (discover = false) => {
    if (!target) return;
    if (fault && fault.targetRevision !== target.updatedAt) { setError(t('common.remoteWrite.identityChanged')); return; }
    loading.current?.abort();
    const controller = new AbortController(); loading.current = controller;
    const version = ++generation.current;
    const receiptVersions = captureWriteReceiptVersions();
    setBusy(true); setError('');
    try {
      const values = await native.listRemoteWriteReceipts(target.id, { targetRevision: target.updatedAt, signal: controller.signal });
      if (Array.isArray(values)) {
        // Results retain their original host even if the visible target changed.
        for (const value of values) rememberListedWriteReceipt(value, receiptVersions);
        clearWriteFault(target.id, target.updatedAt);
        if (discover && generation.current === version && values.some(unresolvedWrite)) setOpen(true);
      }
    } catch (err) { if (generation.current === version) setError(text(err)); }
    finally { if (generation.current === version) setBusy(false); }
  }, [fault, target, t]);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!listenGlobalEvents) return;
    const onWrite = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      const receipt = detail?.error?.remote?.receipt as RemoteWriteReceipt | undefined;
      if (receipt) rememberWriteReceipt(receipt);
      if (detail?.targetId === target?.id && receipt && unresolvedWrite(receipt)) { setOpen(true); setError(text(detail.error)); }
    };
    window.addEventListener('cliora:remote-write', onWrite);
    return () => window.removeEventListener('cliora:remote-write', onWrite);
  }, [listenGlobalEvents, target?.id]);

  useEffect(() => {
    setOpen(false); setError(''); setBusy(false); generation.current++;
    return () => { generation.current++; loading.current?.abort(); };
  }, [target?.id, target?.updatedAt]);

  useEffect(() => {
    if (!listenGlobalEvents) return;
    if (fault && fault.targetRevision === target?.updatedAt) void loadRef.current(true);
    // Discovery is triggered only by a persisted write failure, never normal navigation.
  }, [listenGlobalEvents, fault, target?.id, target?.updatedAt]);

  useEffect(() => {
    if (!listenGlobalEvents) return;
    const onOpen = (event: Event) => {
      if ((event as CustomEvent).detail?.targetId !== target?.id) return;
      setOpen(true); void loadRef.current();
    };
    window.addEventListener('cliora:remote-write-recovery', onOpen);
    return () => window.removeEventListener('cliora:remote-write-recovery', onOpen);
  }, [listenGlobalEvents, target?.id]);

  useEffect(() => {
    if (!target || !openRequest || seenOpenToken.current === openRequest.token) return;
    seenOpenToken.current = openRequest.token;
    setOpen(true);
    void loadRef.current();
  }, [target, openRequest]);

  function handleClose() {
    setOpen(false);
    onCloseRequest?.();
  }

  async function inspect(receipt: RemoteWriteReceipt, rollback: boolean) {
    if (!target || target.updatedAt !== receipt.targetRevision) { setError(t('common.remoteWrite.identityChanged')); return; }
    if (rollback && !await confirmAction(t('common.remoteWrite.restoreConfirm'), undefined, {
      title: t('common.remoteWrite.restore'),
      confirmLabel: t('common.remoteWrite.restore'),
      destructive: true,
    })) return;
    const finish = beginWriteReceiptInspection(receipt.id);
    if (!finish) return;
    const version = ++generation.current; setBusy(true); setError('');
    try {
      // This targets the original host revision, even if the visible page changes.
      const value = await native.inspectRemoteWrite(receipt.targetId, receipt.id, rollback, { targetRevision: receipt.targetRevision }, receipt);
      rememberWriteReceipt(value);
    } catch (err) { if (generation.current === version) setError(text(err)); }
    finally { finish(); if (generation.current === version) setBusy(false); }
  }

  if (!target) return null;

  return <GuideDialog open={open} title={t('common.remoteWrite.title')} hint={t('common.remoteWrite.hint')} wide onClose={handleClose}>
    <div className={styles.root} data-remote-write-recovery="">
      <div className={styles.hostBar}>
        <div className={styles.hostInfo}>
          <span className={styles.hostGlyph} aria-hidden="true"><Icon name="server" size={16} /></span>
          <div className={styles.hostCopy}>
            <strong>{target.name}</strong>
            <code>{target.user}@{target.host}:{target.port}</code>
          </div>
        </div>
        <Button size="sm" variant="ghost" loading={busy} disabled={busy} icon={<Icon name="refresh" size={14} />} onClick={() => void load()}>
          {t('common.remoteWrite.refresh')}
        </Button>
      </div>

      {error && <StatusBanner tone="error" onDismiss={() => setError('')}>{error}</StatusBanner>}

      {busy && !current.length ? (
        <div role="status" aria-label={t('common.loading.note')}><SkeletonRows count={2} /></div>
      ) : !current.length ? (
        <EmptyState icon="records" title={t('common.remoteWrite.empty')} />
      ) : (
        <div className={styles.list}>
          {current.map((receipt) => {
            const unresolved = unresolvedWrite(receipt);
            const revisionMismatch = target.updatedAt !== receipt.targetRevision;
            const needsInspect = receipt.items.some((item) => !item.observed);
            const hasConflict = receipt.items.some((item) => item.observed === 'conflict');
            const notRollbackable = !unresolved && (receipt.outcome !== 'committed' || hasConflict);
            const restoreDisabled = busy || revisionMismatch || needsInspect || notRollbackable;
            const restoreReason = revisionMismatch
              ? t('common.remoteWrite.identityChanged')
              : needsInspect
                ? t('settings.remoteSsh.writeRecoveryNeedInspect')
                : notRollbackable
                  ? t('settings.remoteSsh.writeRecoveryUnavailable')
                  : '';
            return <article className={styles.receipt} key={receipt.id} data-write-receipt={receipt.id} data-unresolved={unresolved ? 'true' : undefined}>
              <header className={styles.receiptHead}>
                <div className={styles.receiptTitle}>
                  <Badge tone={unresolved ? 'warning' : 'success'} dot>
                    {t(`common.remoteWrite.outcomes.${receipt.outcome}`, { defaultValue: receipt.outcome })}
                  </Badge>
                  <span>{t('settings.remoteSsh.writeRecoveryFiles', { count: receipt.items.length })}</span>
                </div>
                <div className={styles.receiptMeta}>
                  <code title={receipt.id}>{receipt.id.slice(0, 12)}</code>
                  <span>{t('common.remoteWrite.revision', { revision: receipt.targetRevision })}</span>
                </div>
              </header>

              <ul className={styles.items}>
                {receipt.items.map((item) => <li key={item.path} className={styles.itemRow}>
                  <code className={styles.itemPath}>{item.path}</code>
                  <span className={styles.itemStatus}>
                    <Badge tone={item.observed === 'conflict' ? 'warning' : 'neutral'}>
                      {t(`common.remoteWrite.states.${item.state}`, { defaultValue: item.state })}
                    </Badge>
                    {item.observed && <span>{t(`common.remoteWrite.observed.${item.observed}`)}</span>}
                  </span>
                </li>)}
              </ul>

              {!unresolved && hasConflict && <p className={styles.note}><Icon name="alert" size={14} /><span>{t('common.remoteWrite.historicalChange')}</span></p>}
              {revisionMismatch && <p className={styles.note}><Icon name="alert" size={14} /><span>{t('common.remoteWrite.identityChanged')}</span></p>}

              <footer className={styles.receiptFoot}>
                {restoreReason && <p className={styles.reasonHint} data-restore-disabled-reason=""><Icon name="info" size={13} /><span>{restoreReason}</span></p>}
                <div className={styles.actions}>
                  <Button size="sm" disabled={busy || revisionMismatch} icon={<Icon name="search" size={13} />} onClick={() => void inspect(receipt, false)}>
                    {t('common.remoteWrite.inspect')}
                  </Button>
                  <Button size="sm" variant={restoreDisabled ? 'ghost' : 'danger'} disabled={restoreDisabled} title={restoreReason || undefined} icon={<Icon name="records" size={13} />} onClick={() => void inspect(receipt, true)}>
                    {t('common.remoteWrite.restore')}
                  </Button>
                </div>
              </footer>
            </article>;
          })}
        </div>
      )}
    </div>
  </GuideDialog>;
}
