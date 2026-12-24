import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { modLabel } from '../../../lib/shortcut';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { pendingApprovalItems } from './acpView';
import styles from './acp.module.css';

/**
 * "N items wait for you", above the composer for non-docked approvals (normal
 * permissions and out-of-directory access cards; AskUser questions dock in
 * AcpAskUserDock so they are never double-counted, R7). Each click brings the
 * next waiting card into view (cycling), so a card far up the timeline is never missed.
 * While every waiting card is already in sight (`offscreen` is 0) the bar is not shown:
 * it would only point at what the reader sees (R3). The wording still counts them all.
 */
export function AcpPendingBar({ count, offscreen, snapshot, onLocate }: {
  count?: number;
  /** How many of them are out of sight; omitted means all of them. */
  offscreen?: number;
  snapshot?: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>;
  onLocate: () => void;
}) {
  const { t } = useTranslation();
  const effectiveCount = count ?? (snapshot ? pendingApprovalItems(snapshot).length : 0);
  if (effectiveCount <= 0 || offscreen === 0) return null;
  const shortcutTitle = t('sessions.acpPendingLocateShortcut', { key: `${modLabel}+.` });
  return <div className={styles.pendingBar} data-acp-pending="" data-pending-count={effectiveCount} data-pending-offscreen={offscreen ?? effectiveCount}>
    <Icon name="bell" size={13} />
    <span className={styles.pendingText}>{t('sessions.acpPendingCount', { count: effectiveCount })}</span>
    <button type="button" className={styles.pendingLocate} title={shortcutTitle} onClick={onLocate}>{t('sessions.acpPendingLocate')}</button>
  </div>;
}
