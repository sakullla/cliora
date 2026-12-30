import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { mobileApi, normalizeCommandError } from '../../lib/mobileClient';
import {
  clearAllOfflineSessionCaches,
  getOfflineSessionCacheStats,
  isOfflineSessionCacheEnabled,
  setOfflineSessionCacheEnabled,
  subscribeOfflineSessionCache,
} from '../../lib/offlineSessionCache';
import { parseQuickReplies, quickReplies } from '../../models/quickReplies';
import type { ProfileBackupExportResult } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { copyTextToClipboard } from '../clipboard';
import type { SettingsScreenProps } from '../SettingsScreen';
import { Button, ListGroup, ListRow, Page, PageHeader, SwitchRow } from '../ui';
import styles from './settings.module.css';

type DevicePageProps = Pick<
  SettingsScreenProps,
  'identity' | 'onBack' | 'onUpdateDeviceName' | 'onBackupImported' | 'onOfflineCacheCleared' | 'onToast'
> & { storageRisk: 'memory' | 'evictable' | null };

const MIN_PASSPHRASE = 8;

export function DevicePage({
  identity, storageRisk, onBack, onUpdateDeviceName, onBackupImported, onOfflineCacheCleared, onToast,
}: DevicePageProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [name, setName] = useState(identity?.deviceName ?? '');
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState<'export' | 'restore' | null>(null);
  const [offlineEnabled, setOfflineEnabled] = useState(() => isOfflineSessionCacheEnabled());
  const [offlineStats, setOfflineStats] = useState(() => getOfflineSessionCacheStats());
  const changed = Boolean(name.trim()) && name.trim() !== identity?.deviceName;

  useEffect(() => setName(identity?.deviceName ?? ''), [identity?.deviceName]);
  useEffect(() => subscribeOfflineSessionCache(() => {
    setOfflineEnabled(isOfflineSessionCacheEnabled());
    setOfflineStats(getOfflineSessionCacheStats());
  }), []);

  const saveName = async () => {
    if (!changed || saving) return;
    setSaving(true);
    try {
      await onUpdateDeviceName(name.trim());
      onToast(t('settings.saved'));
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page header={<PageHeader title={t('settings.device')} onBack={onBack} backTestId="settings-back-btn" />}>
      {storageRisk && (
        <p
          className={styles.warning}
          data-testid={storageRisk === 'memory' ? 'storage-memory-warning' : 'storage-non-persistent-hint'}
        >
          {t(storageRisk === 'memory' ? 'settings.storageMemoryWarning' : 'settings.storageNonPersistentHint')}
        </p>
      )}
      {identity && (
        <>
          <form className={styles.nameForm} onSubmit={(event) => { event.preventDefault(); void saveName(); }}>
            <label className={styles.fieldLabel}>
              {t('settings.deviceName')}
              <input
                type="text"
                className={styles.field}
                value={name}
                onChange={(event) => setName(event.target.value)}
                data-testid="settings-device-name-input"
              />
            </label>
            {changed && (
              <Button type="submit" variant="primary" disabled={saving} data-testid="settings-device-name-save">
                {t('common.save')}
              </Button>
            )}
          </form>
          <ListGroup>
            <ListRow
              title={t('settings.fingerprint')}
              note={<span className={styles.mono}>{identity.fingerprint}</span>}
              wrapNote
            />
          </ListGroup>
        </>
      )}
      <ListGroup title={t('settings.offlineCacheTitle')} note={t('settings.offlineCacheDesc')} testId="settings-offline-cache-section">
        <SwitchRow
          title={t('settings.offlineCacheEnable')}
          checked={offlineEnabled}
          onChange={(next) => {
            setOfflineSessionCacheEnabled(next);
            if (!next) {
              onOfflineCacheCleared?.();
              onToast(t('settings.offlineCacheCleared'));
            }
          }}
          testId="settings-offline-cache-toggle"
        />
        <ListRow
          title={t('settings.offlineCacheClear')}
          note={offlineStats.sessionCount > 0
            ? t('settings.offlineCacheCount', { count: offlineStats.sessionCount })
            : t('settings.offlineCacheEmpty')}
          disabled={offlineStats.hostCount === 0}
          onClick={() => {
            clearAllOfflineSessionCaches();
            onOfflineCacheCleared?.();
            onToast(t('settings.offlineCacheCleared'));
          }}
          testId="settings-offline-cache-clear"
        />
      </ListGroup>
      <ListGroup title={t('settings.backupTitle')} note={t('settings.backupDesc')} testId="settings-backup-section">
        <ListRow title={t('settings.backupExport')} onClick={() => setSheet('export')} testId="settings-backup-export" />
        <ListRow title={t('settings.backupImport')} onClick={() => setSheet('restore')} testId="settings-backup-restore" />
      </ListGroup>

      <BottomSheet
        open={sheet === 'export'}
        onClose={() => setSheet(null)}
        title={t('settings.backupExport')}
        testId="backup-export-sheet"
      >
        <ExportForm onToast={onToast} />
      </BottomSheet>
      <BottomSheet
        open={sheet === 'restore'}
        onClose={() => setSheet(null)}
        title={t('settings.backupImport')}
        testId="backup-restore-sheet"
      >
        <RestoreForm
          onRestored={async (result) => {
            // A backup of an earlier version has none, and those of this phone stay.
            const replies = parseQuickReplies(result.preferences?.quickReplies);
            if (replies) quickReplies.set(replies);
            await onBackupImported?.(result);
            setSheet(null);
            onToast(t('settings.backupImported', { count: result.importedHostCount }));
          }}
        />
      </BottomSheet>
    </Page>
  );
}

function PassphraseField({ value, onChange, fresh }: { value: string; onChange: (value: string) => void; fresh?: boolean }) {
  const { t } = useMobileI18n();
  return (
    <label className={styles.fieldLabel}>
      {t('settings.backupPassphrase')}
      <input
        type="password"
        className={styles.field}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t('settings.backupPassphrasePlaceholder')}
        autoComplete={fresh ? 'new-password' : 'off'}
        data-testid="backup-passphrase-input"
      />
    </label>
  );
}

/* Both forms live in their sheet: closing it forgets the passphrase. */

function ExportForm({ onToast }: { onToast: (message: string) => void }) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [passphrase, setPassphrase] = useState('');
  const [backup, setBackup] = useState<ProfileBackupExportResult | null>(null);
  const [byHand, setByHand] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    if (passphrase.trim().length < MIN_PASSPHRASE) return setError(t('settings.backupPassphraseTooShort'));
    setBusy(true);
    try {
      setBackup(await mobileApi.exportProfileBackup(passphrase, { quickReplies: quickReplies.read() }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!backup) {
    return (
      <form className={styles.stack} onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <p className={styles.text}>{t('settings.backupPassphraseHint')}</p>
        <PassphraseField fresh value={passphrase} onChange={(next) => { setPassphrase(next); setError(null); }} />
        {error && <p className={styles.error} role="alert" data-testid="backup-error">{error}</p>}
        <Button type="submit" variant="primary" block disabled={busy || !passphrase} data-testid="backup-export-btn">
          {t('settings.backupCreate')}
        </Button>
      </form>
    );
  }

  const download = () => {
    const url = URL.createObjectURL(new Blob([backup.payload], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `cliora-mobile-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };
  const copy = async () => {
    const copied = await copyTextToClipboard(backup.payload);
    setByHand(!copied);
    onToast(t(copied ? 'common.copied' : 'common.copyFailed'));
  };

  return (
    <div className={styles.stack}>
      <p className={styles.text} data-testid="backup-export-done">
        {t('settings.backupExported', { count: backup.hostCount })}
      </p>
      {byHand && (
        <textarea
          readOnly
          className={styles.field}
          value={backup.payload}
          onFocus={(event) => event.currentTarget.select()}
          aria-label={t('settings.backupTitle')}
          data-testid="backup-export-output"
        />
      )}
      <div className={styles.actions}>
        <Button onClick={() => void copy()} data-testid="backup-copy-btn">{t('common.copy')}</Button>
        <Button variant="primary" onClick={download} data-testid="backup-download-btn">
          {t('settings.backupDownload')}
        </Button>
      </div>
    </div>
  );
}

function RestoreForm({
  onRestored,
}: { onRestored: (result: Awaited<ReturnType<typeof mobileApi.importProfileBackup>>) => Promise<void> }) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const fileInput = useRef<HTMLInputElement>(null);
  const [payload, setPayload] = useState('');
  const [fileName, setFileName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const restore = async () => {
    if (passphrase.trim().length < MIN_PASSPHRASE) return setError(t('settings.backupPassphraseTooShort'));
    setBusy(true);
    try {
      await onRestored(await mobileApi.importProfileBackup(payload.trim(), passphrase));
    } catch (err) {
      const { code, message } = normalizeCommandError(err);
      setError(/passphrase|decrypt|corrupt|invalid|auth/i.test(`${code} ${message}`)
        ? t('settings.backupWrongPassphrase')
        : errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className={styles.stack} onSubmit={(event) => { event.preventDefault(); void restore(); }}>
      <p className={styles.text}>{t('settings.backupRestoreHint')}</p>
      <Button onClick={() => fileInput.current?.click()} data-testid="backup-choose-file-btn">
        {fileName || t('settings.backupChooseFile')}
      </Button>
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        className={styles.hidden}
        data-testid="backup-file-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          void file.text().then((text) => {
            setPayload(text);
            setFileName(file.name);
            setError(null);
          }, () => setError(t('settings.backupFileUnreadable')));
        }}
      />
      {!fileName && (
        <textarea
          className={styles.field}
          value={payload}
          onChange={(event) => { setPayload(event.target.value); setError(null); }}
          placeholder={t('settings.backupPayloadPlaceholder')}
          aria-label={t('settings.backupPayloadPlaceholder')}
          data-testid="backup-import-input"
        />
      )}
      <PassphraseField value={passphrase} onChange={(next) => { setPassphrase(next); setError(null); }} />
      {error && <p className={styles.error} role="alert" data-testid="backup-error">{error}</p>}
      <Button
        type="submit"
        variant="primary"
        block
        disabled={busy || !payload.trim() || !passphrase}
        data-testid="backup-import-btn"
      >
        {t('settings.backupRestore')}
      </Button>
    </form>
  );
}
