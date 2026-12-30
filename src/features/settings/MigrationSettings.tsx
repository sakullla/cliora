import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import { native, nativeAvailable } from '../../lib/native';
import type { PortableItem, PortablePreview } from '../../types/portable';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { formatFailure } from '../../lib/feedback';
import { Badge, Button, Card } from '../../components/ui';
import styles from './Sync.module.css';
import { MIN_PASSPHRASE, Notice, PassphraseField, useKindLabel } from './syncParts';
import { SettingsSubView } from './SettingsLayout';
import { WebdavSettings } from './WebdavSettings';

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

export function MigrationSettings({ active, onImported, onWriting }: { active: boolean; onImported?: () => void; onWriting: (value: boolean) => void }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  const exportDescription = useId();
  const importDescription = useId();
  const [operation, setOperation] = useState<'export' | 'import' | 'webdav' | null>(null);
  const [items, setItems] = useState<PortableItem[]>([]);
  const [listReady, setListReady] = useState(false);
  const [listError, setListError] = useState('');
  const [exportPassword, setExportPassword] = useState('');
  const [importPassword, setImportPassword] = useState('');
  const [importFile, setImportFile] = useState('');
  const [importPreview, setImportPreview] = useState<PortablePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [needsAttention, setNeedsAttention] = useState(false);
  const [error, setError] = useState('');
  const [syncRevision, setSyncRevision] = useState(0);
  const mounted = useRef(true);
  const listRequest = useRef(0);
  const writing = busy && (operation === 'export' || operation === 'import');
  useLayoutEffect(() => {
    if (!writing) return;
    onWriting(true);
    return () => onWriting(false);
  }, [writing, onWriting]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [reading, setReading] = useState(false);
  const returnTo = useRef<'export' | 'import' | null>(null);
  const bundleActions = useRef<HTMLDivElement>(null);

  async function loadItems() {
    const request = ++listRequest.current;
    setReading(true);
    setListError('');
    try {
      const listed = await native.listPortableItems();
      if (listRequest.current !== request) return;
      setItems(listed);
      setListReady(true);
    } catch (reason) {
      if (listRequest.current !== request) return;
      setItems([]);
      setListReady(false);
      setListError(formatFailure(reason, t('settings.migration.listFailed'), t('settings.migration.listFailedNext')));
    } finally {
      if (listRequest.current === request) setReading(false);
    }
  }

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    void loadItems();
    return () => { listRequest.current += 1; };
  }, [active]);

  useEffect(() => {
    if (operation || busy || !active || !returnTo.current) return;
    const button = bundleActions.current?.querySelector<HTMLButtonElement>(`[data-bundle="${returnTo.current}"]`);
    if (!button) return;
    returnTo.current = null;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: 'nearest' });
  }, [operation, busy, active]);

  function setWebdavEditing(editing: boolean) {
    setOperation((current) => editing ? 'webdav' : current === 'webdav' ? null : current);
  }

  function openBundle(next: 'export' | 'import') {
    if (busy) return;
    returnTo.current = next;
    setError('');
    setMessage('');
    setNeedsAttention(false);
    setOperation(next);
  }

  function closeBundle() {
    setOperation(null);
    setImportPreview(null);
    setExportPassword('');
    setImportPassword('');
    setImportFile('');
    setError('');
  }

  async function exportBundle() {
    if (busy || !exportReady) return;
    setBusy(true);
    setError('');
    try {
      const destination = await save({
        title: t('settings.migration.saveTitle'),
        defaultPath: `cliora-${new Date().toISOString().slice(0, 10)}.cliora`,
        filters: [{ name: t('settings.migration.bundleName'), extensions: ['cliora'] }],
      });
      if (!destination || !mounted.current) return;
      const count = await native.exportPortableBundle(destination, exportPassword);
      setMessage(t('settings.migration.exported', { count }));
      closeBundle();
    } catch (reason) {
      setError(formatFailure(reason, t('settings.migration.exportFailed'), t('settings.migration.exportFailedNext')));
    } finally { setBusy(false); }
  }

  async function pickFile() {
    try {
      const source = await open({ title: t('settings.migration.openTitle'), multiple: false,
        filters: [{ name: t('settings.migration.bundleName'), extensions: ['cliora'] }] });
      if (typeof source !== 'string') return '';
      setImportFile(source);
      setError('');
      return source;
    } catch (reason) {
      setError(formatFailure(reason, t('settings.migration.pickerFailed'), t('settings.migration.pickerRetry')));
      return '';
    }
  }

  async function chooseFile() {
    if (busy) return;
    setBusy(true);
    try { await pickFile(); }
    finally { setBusy(false); }
  }

  async function applyPreview(next: PortablePreview) {
    const conflicts = next.items.some((item) => item.status === 'conflict');
    const report = await native.applyPortableBundle(next.previewId);
    closeBundle();
    const blocked = report.targets.filter(item => item.status === 'blocked' || item.status === 'failed').length;
    setNeedsAttention(!!blocked || conflicts);
    setMessage(blocked
      ? t('settings.migration.restoredPending', { count: report.imported, blocked })
      : conflicts
        ? t('settings.migration.restoredConflicts', { count: report.imported })
        : t('settings.migration.restored', { count: report.imported }));
    setSyncRevision((value) => value + 1);
    onImported?.();
    await loadItems();
  }

  async function cancelPreview() {
    if (busy) return;
    setBusy(true);
    await native.cancelPortablePreview().catch(() => {});
    setImportPreview(null);
    setBusy(false);
  }

  async function importBundle(preview?: PortablePreview) {
    if (busy || !importPassword) return;
    setBusy(true);
    setError('');
    try {
      if (preview) {
        await applyPreview(preview);
        return;
      }
      const source = importFile || await pickFile();
      if (!source || !mounted.current) return;
      const next = await native.previewPortableBundle(source, importPassword);
      if (!mounted.current) {
        await native.cancelPortablePreview().catch(() => {});
        return;
      }
      if (next.items.some((item) => item.status === 'conflict')) setImportPreview(next);
      else await applyPreview(next);
    } catch (reason) {
      setError(formatFailure(reason, t('settings.migration.importFailed'), t('settings.migration.importFailedNext')));
      setImportPreview(null);
      await native.cancelPortablePreview().catch(() => {});
    } finally { setBusy(false); }
  }

  const dialogOpen = operation === 'export' || operation === 'import';
  const exportReady = !reading && listReady && exportPassword.length >= MIN_PASSPHRASE && items.length > 0;
  const kinds = Object.entries(items.reduce<Record<string, number>>((acc, item) => ({ ...acc, [item.kind]: (acc[item.kind] ?? 0) + 1 }), {}));
  const inventory = <ul className={styles.chips}>{kinds.map(([kind, count]) => <li key={kind}>{kindLabel(kind, 'migration')}<span>{count}</span></li>)}</ul>;
  const listFeedback = listError
    ? <Notice tone="error"><div className={styles.retryLine}><span>{listError}</span>
      <Button size="sm" disabled={busy} onClick={() => void loadItems()}>{t('settings.migration.retryList')}</Button>
    </div></Notice>
    : reading && !listReady ? <p role="status" className={styles.footHint}>{t('settings.migration.loading')}</p> : null;

  return <div className={styles.page}>
    {dialogOpen ? <SettingsSubView title={operation === 'import' ? t('settings.migration.import') : t('settings.migration.export')} hint={operation === 'import' ? t('settings.migration.importHint') : t('settings.migration.exportKeep')}
      onBack={closeBundle} backDisabled={busy}>
      {operation === 'export' && <div className={`sync-dialog ${styles.dialogBody}`}>
        {listFeedback}
        {listReady && !listError && !items.length && <div className={styles.emptyBox}><span aria-hidden="true"><Icon name="package" size={22} /></span><p>{t('settings.migration.exportEmpty')}</p></div>}
        {listReady && !!items.length && <>
          <div className={styles.summaryBox}>
            <span className={styles.tileIcon} data-tone="accent" aria-hidden="true"><Icon name="package" size={18} /></span>
            <div><strong>{t('settings.migration.exportAll', { count: items.length })}</strong>{inventory}</div>
          </div>
          <PassphraseField disabled={busy} label={t('settings.migration.password')} value={exportPassword} autoComplete="new-password" placeholder={t('settings.migration.passwordPlaceholder')} meter autoFocus
            hint={exportPassword.length >= MIN_PASSPHRASE ? t('settings.migration.hintOk') : t('settings.migration.hintMore', { count: MIN_PASSPHRASE - exportPassword.length })}
            onChange={value => { setExportPassword(value); setError(''); }} onEnter={() => void exportBundle()} />
          <div className={`${styles.dialogFoot} ${styles.formFoot}`}>
            {error && <Notice tone="error">{error}</Notice>}
            <Button disabled={busy} onClick={closeBundle}>{t('common.dialog.cancel')}</Button>
            <Button variant="primary" data-dialog-save loading={busy} disabled={!nativeAvailable || busy || !exportReady} icon={<Icon name="download" size={14} />} onClick={() => void exportBundle()}>{t('settings.migration.exportBundle')}</Button>
          </div>
        </>}
      </div>}
      {operation === 'import' && <div className={`sync-dialog ${styles.dialogBody}`}>
        <div className={styles.callout} data-tone="info"><Icon name="info" size={16} /><span>{t('settings.migration.importNote')}</span></div>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>{t('settings.migration.file')}</span>
          <button type="button" className={styles.filePick} data-chosen={importFile ? '' : undefined} disabled={busy} title={importFile || undefined} onClick={() => void chooseFile()}>
            <span className={styles.tileIcon} data-tone={importFile ? 'accent' : undefined} aria-hidden="true"><Icon name={importFile ? 'check' : 'archive'} size={18} /></span>
            <span className={styles.tileBody}><strong>{importFile ? fileName(importFile) : t('settings.migration.chooseFile')}</strong><small>{importFile ? t('settings.migration.changeFile') : t('settings.migration.fileHint')}</small></span>
          </button>
        </div>
        <PassphraseField disabled={busy} label={t('settings.migration.password')} value={importPassword} autoComplete="current-password" placeholder={t('settings.migration.importPasswordPlaceholder')} autoFocus
          onChange={value => { setImportPassword(value); setError(''); }} onEnter={() => void importBundle()} />
        <div className={`${styles.dialogFoot} ${styles.formFoot}`}>
          {error && <Notice tone="error">{error}</Notice>}
          <Button disabled={busy} onClick={closeBundle}>{t('common.dialog.cancel')}</Button>
          <Button variant="primary" data-dialog-save disabled={!nativeAvailable || busy || !importPassword} icon={<Icon name="lock" size={14} />} onClick={() => void importBundle()}>{busy ? t('settings.migration.restoring') : t('settings.migration.unlockRestore')}</Button>
        </div>
      </div>}
    </SettingsSubView> : <div className={operation === 'webdav' ? `${styles.layout} ${styles.layoutSingle}` : styles.layout}>
      <WebdavSettings active={active} busy={busy} setBusy={setBusy} editing={operation === 'webdav'} onEdit={setWebdavEditing} revision={syncRevision} />
      {operation !== 'webdav' && <aside className={styles.aside}>
        <Card role="region" id="portable-bundle-section" className={styles.backup} aria-label={t('settings.migration.cardTitle')}>
          <header className={styles.backupHead}>
            <div><h2>{t('settings.migration.cardTitle')}</h2><p>{t('settings.migration.cardDetail')}</p></div>
          </header>
          {message && <Notice tone={needsAttention ? 'warning' : 'success'} onDismiss={() => setMessage('')}>{message}</Notice>}
          {listReady && items.length > 0 && <div className={styles.inventory}>
            <small>{t('settings.migration.inventory', { count: items.length })}</small>
            {inventory}
          </div>}
          {listFeedback}
          <div className={styles.tiles} ref={bundleActions}>
            <button type="button" className={styles.tile} aria-label={t('settings.migration.export')} data-bundle="export" disabled={busy} aria-describedby={exportDescription} onClick={() => openBundle('export')}>
              <Icon name="download" size={16} />
              <span className={styles.tileBody}><strong>{t('settings.migration.export')}</strong><small id={exportDescription}>{t('settings.migration.exportTile')}</small></span>
              <Icon name="chevronRight" size={16} />
            </button>
            <button type="button" className={styles.tile} aria-label={t('settings.migration.import')} data-bundle="import" disabled={busy} aria-describedby={importDescription} onClick={() => openBundle('import')}>
              <Icon name="upload" size={16} />
              <span className={styles.tileBody}><strong>{t('settings.migration.import')}</strong><small id={importDescription}>{t('settings.migration.importTile')}</small></span>
              <Icon name="chevronRight" size={16} />
            </button>
          </div>
          <ul className={styles.facts}>
            <li>{t('settings.migration.cardNote')}</li>
            <li>{t('settings.migration.cardLocal')}</li>
          </ul>
        </Card>
      </aside>}
    </div>}
    <GuideDialog
      wide
      open={!!importPreview}
      title={t('settings.migration.previewConflictTitle')}
      hint={importPreview ? t('settings.migration.previewConflictHint', {
        total: importPreview.items.length,
        conflicts: importPreview.items.filter((item) => item.status === 'conflict').length,
      }) : undefined}
      closeDisabled={busy}
      onClose={() => void cancelPreview()}
    >
      {importPreview && (() => {
        const conflicts = importPreview.items.filter((item) => item.status === 'conflict');
        const incoming = importPreview.items.filter((item) => item.status === 'new').length;
        const unchanged = importPreview.items.filter((item) => item.status === 'same').length;
        return <div className={styles.preview} data-bundle-import-preview="">
          <div className={styles.previewStats}>
            <Badge tone="warning">{t('settings.migration.previewStatConflicts', { count: conflicts.length })}</Badge>
            <Badge tone="accent">{t('settings.migration.previewStatNew', { count: incoming })}</Badge>
            {unchanged > 0 && <Badge tone="neutral">{t('settings.migration.previewStatSame', { count: unchanged })}</Badge>}
          </div>
          <div className={styles.previewConflicts}>
            {conflicts.map((item) => (
              <div key={item.key} className={styles.previewConflictItem}>
                {item.localPreview != null || item.incomingPreview != null ? (
                  <ConflictCompare
                    title={`${item.label} · ${kindLabel(item.kind, 'migration')}`}
                    currentContent={item.localPreview ?? ''}
                    nextContent={item.incomingPreview ?? ''}
                    format="text"
                    busy={busy}
                    actions={false}
                    labels={{ current: t('settings.webdav.localVersion'), next: t('settings.migration.previewIncoming') }}
                    onUseNext={() => undefined}
                    onKeepCurrent={() => undefined}
                  />
                ) : (
                  <div className={styles.previewConflictRow}>
                    <strong>{item.label}</strong>
                    <Badge tone="warning">{kindLabel(item.kind, 'migration')}</Badge>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="dialog-footer">
            <Button disabled={busy} onClick={() => void cancelPreview()}>{t('common.dialog.cancel')}</Button>
            <span className="dialog-footer-gap" />
            <Button variant="primary" data-dialog-save loading={busy} disabled={busy} icon={<Icon name="check" size={14} />} onClick={() => void importBundle(importPreview)}>
              {t('settings.migration.previewConfirmApply')}
            </Button>
          </div>
        </div>;
      })()}
    </GuideDialog>
  </div>;
}
