import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { LocalRemoteAgentInfo } from '../../types/remote';
import styles from './RemoteAgentRecovery.module.css';

export const REMOTE_AGENTS_CHANGED_EVENT = 'cliora:remote-agents-changed';

export function notifyRemoteAgentsChanged(agent?: LocalRemoteAgentInfo) {
  window.dispatchEvent(new CustomEvent(REMOTE_AGENTS_CHANGED_EVENT, { detail: agent ?? null }));
}

export async function pickAndImportLocalRemoteAgent(
  title: string,
  filterName: string,
): Promise<LocalRemoteAgentInfo | null> {
  if (!nativeAvailable) return null;
  const picked = await open({
    directory: false,
    multiple: false,
    title,
    filters: [{ name: filterName, extensions: ['gz', 'tgz', 'zip'] }],
  });
  if (typeof picked !== 'string' || !picked.trim()) return null;
  const imported = await native.importLocalRemoteAgent(picked);
  notifyRemoteAgentsChanged(imported);
  return imported;
}

export function RemoteAgentRecovery({
  error,
  onRetry,
  onImported,
  onDismiss,
  busy = false,
  compact = false,
}: {
  error: unknown;
  onRetry?: () => void;
  onImported?: (agent: LocalRemoteAgentInfo) => void;
  onDismiss?: () => void;
  busy?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [importNotice, setImportNotice] = useState('');
  const failure = extractRemoteAgentFailure(error);
  if (!failure) return null;

  const isDownloadFailed = failure.stage === 'agent_download_failed';
  const isVerifyFailed = failure.stage === 'agent_verify_failed';
  const showImport = nativeAvailable && (isDownloadFailed || isVerifyFailed);
  const showRetry = Boolean(onRetry) && failure.stage !== 'agent_unsupported_platform';
  const showRelease = Boolean(failure.releaseUrl) && nativeAvailable && (isDownloadFailed || isVerifyFailed);
  const title = t(`common.remoteAgent.stages.${failure.stage}.title`);
  const guide = t(`common.remoteAgent.stages.${failure.stage}.guide`);

  async function importLocalAgent() {
    if (importing || busy) return;
    setImporting(true);
    setImportError('');
    setImportNotice('');
    try {
      const imported = await pickAndImportLocalRemoteAgent(
        t('common.remoteAgent.pickArchiveTitle'),
        t('common.remoteAgent.archiveFilter'),
      );
      if (!imported) return;
      setImportNotice(t('common.remoteAgent.importedNotice', { target: imported.target, version: imported.version }));
      onImported?.(imported);
      if (onRetry) onRetry();
    } catch (value) {
      setImportError(formatFailure(value, t('common.remoteAgent.importFailed'), t('common.remoteAgent.importFailedNext')));
    } finally {
      setImporting(false);
    }
  }

  async function openReleasePage() {
    if (!failure?.releaseUrl || !nativeAvailable) return;
    setImportError('');
    try {
      await native.openExternalUrl(failure.releaseUrl);
    } catch (value) {
      setImportError(formatFailure(value, t('common.remoteAgent.openReleaseFailed'), t('common.nativeError.checkAndRetry')));
    }
  }

  return (
    <section
      className={styles.banner}
      data-agent-recovery={failure.stage}
      data-compact={compact ? 'true' : undefined}
      role="alert"
      aria-label={t('common.remoteAgent.ariaLabel')}
    >
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="alert" size={16} />
          </span>
          <div className={styles.titleCopy}>
            <strong className={styles.title}>{title}</strong>
            <p className={styles.guide}>{guide}</p>
            {failure.message && (
              <p className={styles.detail}>
                {failure.message}
                {failure.action && !failure.message.includes(failure.action) ? ` · ${failure.action}` : ''}
              </p>
            )}
          </div>
        </div>
        {onDismiss && (
          <IconButton
            size="sm"
            aria-label={t('common.dismiss')}
            title={t('common.dismiss')}
            icon={<Icon name="close" size={14} />}
            onClick={onDismiss}
          />
        )}
      </div>

      {failure.agentTarget && (
        <div className={styles.meta}>
          <span>{t('common.remoteAgent.targetLabel')}</span>
          <code>{failure.agentTarget}</code>
        </div>
      )}

      {(showRetry || showImport || showRelease) && (
        <div className={styles.actions}>
          {showRetry && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy || importing}
              icon={<Icon name="refresh" size={14} />}
              onClick={onRetry}
            >
              {isDownloadFailed ? t('common.remoteAgent.retryDownload') : t('common.remoteAgent.retry')}
            </Button>
          )}
          {showImport && (
            <Button
              size="sm"
              disabled={busy || importing}
              loading={importing}
              icon={<Icon name="upload" size={14} />}
              onClick={() => void importLocalAgent()}
            >
              {importing ? t('common.remoteAgent.importing') : t('common.remoteAgent.importLocal')}
            </Button>
          )}
          {showRelease && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || importing}
              icon={<Icon name="arrowUpRight" size={14} />}
              onClick={() => void openReleasePage()}
            >
              {t('common.remoteAgent.openRelease')}
            </Button>
          )}
        </div>
      )}

      {importNotice && <p className={styles.importSuccess} role="status">{importNotice}</p>}
      {importError && <p className={styles.importError} role="alert">{importError}</p>}
      <p className={styles.note}>{t('common.remoteAgent.noFallbackNote')}</p>
    </section>
  );
}

export function RemoteRevalidatingNotice({ active }: { active: boolean }) {
  const { t } = useTranslation();
  if (!active) return null;
  return (
    <p className={styles.revalidating} role="status" data-remote-revalidating="true">
      <Icon name="refresh" size={13} />
      <span>{t('common.remoteRead.revalidating')}</span>
    </p>
  );
}
