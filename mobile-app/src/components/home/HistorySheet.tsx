import { useEffect, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import { extractDirectoryBasename, normalizeHistoryRole } from '../../models/companionModels';
import type { HistoryDetail, HistorySession } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button } from '../ui';
import styles from './SearchScreen.module.css';

type HistorySheetProps = {
  item: HistorySession | null;
  hostId: string;
  online: boolean;
  canResume: boolean;
  toolName: string;
  onClose: () => void;
  onResume: (item: HistorySession) => void;
};

/** A saved conversation to read, and the way to continue it. */
export function HistorySheet({ item, hostId, online, canResume, toolName, onClose, onResume }: HistorySheetProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [detail, setDetail] = useState<HistoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const id = item?.id ?? null;

  useEffect(() => {
    setDetail(null);
    setError(null);
    if (!id || !online) return;
    let alive = true;
    // A source other than "local" would be read as an SSH target; these records come from the desktop itself.
    remoteRpc.overviewHistoryDetail(id, null, hostId).then(
      (next) => { if (alive) setDetail(next); },
      (err) => { if (alive) setError(errorText(err)); },
    );
    return () => { alive = false; };
  }, [id, hostId, online, attempt]);

  const blocked = !online ? t('search.resumeOffline')
    : !canResume ? t('search.resumeReadonly')
      : item && !item.nativeId ? t('search.resumeNoId') : null;

  return (
    <BottomSheet
      open={Boolean(item)}
      onClose={onClose}
      title={item?.title || t('search.history')}
      subtitle={[toolName, extractDirectoryBasename(item?.cwd, '')].filter(Boolean).join(' · ')}
      tall
      testId="history-detail-sheet"
    >
      {detail && detail.messages.length > 0 ? (
        <div className={styles.messages} data-testid="history-messages">
          {detail.messages.map((message) => (
            <div key={message.id} className={styles.message}>
              <span>{t(`search.role.${normalizeHistoryRole(message.role)}`)}</span>
              <p>{message.text}</p>
            </div>
          ))}
        </div>
      ) : error ? (
        <div className={styles.failed} role="alert">
          <span>{error}</span>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t('common.retry')}</Button>
        </div>
      ) : online && (
        <p className={styles.empty} role="status">{detail ? t('search.noMessages') : t('common.loading')}</p>
      )}
      <div className={styles.action}>
        {blocked ? <p className={styles.note} data-testid="history-restore-blocked">{blocked}</p> : (
          <Button
            variant="primary"
            block
            onClick={() => {
              if (!item) return;
              onClose();
              onResume(item);
            }}
            data-testid="history-restore-btn"
          >
            {t('search.resume')}
          </Button>
        )}
      </div>
    </BottomSheet>
  );
}
