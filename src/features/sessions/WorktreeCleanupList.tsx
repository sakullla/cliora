import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { displayPath } from '../../lib/paths';
import {
  isOwnSoleRunningSession,
  type WorktreeCleanupHandle,
  type WorktreeCleanupPlanItem,
  type WorktreeCleanupResult,
  type WorktreeCleanupState,
} from './worktreeCleanup';
import styles from './compare/CompareWorkspace.module.css';

const DEFAULT_BLOCKED_KEYS: Readonly<Record<string, string>> = {
  unmanaged_worktree: 'sessions.compareCleanupUnmanaged',
  other_sessions_running: 'sessions.compareCleanupBlocked',
  adopted_worktree: 'sessions.compareCleanupShared',
  protected_worktree: 'sessions.compareCleanupShared',
};

function dataAttr(prefix: string, name: string, value: string = ''): Record<string, string> {
  return { [`data-${prefix}-${name}`]: value };
}

export type WorktreeCleanupListProps = {
  plan: readonly WorktreeCleanupPlanItem[];
  cleanup: WorktreeCleanupState;
  kept: readonly string[];
  busy: boolean;
  confirmed: ReadonlySet<string>;
  checked: (id: string) => boolean;
  onKeep: (id: string, keep: boolean) => void;
  onConfirm: (id: string, checked: boolean) => void;
  onRetry: (item: WorktreeCleanupPlanItem) => Promise<void> | void;
  onCloseSession: (item: WorktreeCleanupPlanItem) => Promise<void> | void;
  /** Prefix for `data-<prefix>-*` test/automation attributes (e.g. `'compare'` or `'team'`). */
  dataPrefix?: string;
  /** Optional custom i18n text overrides per blocked reason code. */
  blockedLabels?: Readonly<Record<string, string>>;
  /** Optional custom empty state message when neither pending nor removed items exist. */
  emptyText?: string;
};

/**
 * Shared safe worktree cleanup checklist rendered inside `CompareFinish` and `TeamCleanupPanel`.
 * Displays dirty files, unmerged commits, running-session blockers, and explicit force-confirm checkboxes.
 */
export function WorktreeCleanupList({
  plan,
  cleanup,
  kept,
  busy,
  confirmed,
  checked,
  onKeep,
  onConfirm,
  onRetry,
  onCloseSession,
  dataPrefix = 'worktree',
  blockedLabels,
  emptyText,
}: WorktreeCleanupListProps) {
  const { t } = useTranslation();
  const removed = Object.entries(cleanup.results).filter(([, item]) => item.outcome === 'removed');

  return (
    <div className={styles.cleanup} {...dataAttr(dataPrefix, 'cleanup-section')}>
      {removed.length > 0 && (
        <div role="status" {...dataAttr(dataPrefix, 'cleanup-done')}>
          {removed.map(([id, item]) => (
            <p key={id} className={styles.removed}>
              <Icon name="check" size={12} />
              {t('sessions.compareCleanupRemoved', { name: item.label })}
              <code>{displayPath(item.path)}</code>
            </p>
          ))}
        </div>
      )}
      {plan.map((item) => (
        <WorktreeCleanupRow
          key={item.id}
          item={item}
          result={cleanup.results[item.id]}
          kept={kept.includes(item.id)}
          busy={busy}
          confirmed={confirmed.has(item.id)}
          read={checked(item.id)}
          dataPrefix={dataPrefix}
          blockedLabels={blockedLabels}
          onKeep={onKeep}
          onConfirm={onConfirm}
          onRetry={onRetry}
          onCloseSession={onCloseSession}
        />
      ))}
      {!plan.length && !removed.length && (
        <p className={styles.quiet}>{emptyText ?? t('sessions.compareCleanupNothing')}</p>
      )}
      {cleanup.error && (
        <p className={styles.failure} role="alert" {...dataAttr(dataPrefix, 'cleanup-error')}>
          {cleanup.error}
        </p>
      )}
    </div>
  );
}

/** Convenience adapter to pass a `WorktreeCleanupHandle` directly into `WorktreeCleanupList`. */
export function cleanupListPropsFromHandle(handle: WorktreeCleanupHandle) {
  return {
    plan: handle.plan,
    cleanup: handle.state,
    busy: handle.busy,
    confirmed: handle.confirmed,
    checked: handle.checked,
    onConfirm: handle.confirm,
    onRetry: handle.retry,
    onCloseSession: handle.closeSession,
  };
}

function WorktreeCleanupRow({
  item,
  result,
  kept,
  busy,
  confirmed,
  read,
  dataPrefix,
  blockedLabels,
  onKeep,
  onConfirm,
  onRetry,
  onCloseSession,
}: {
  item: WorktreeCleanupPlanItem;
  result?: WorktreeCleanupResult;
  kept: boolean;
  busy: boolean;
  confirmed: boolean;
  read: boolean;
  dataPrefix: string;
  blockedLabels?: Readonly<Record<string, string>>;
  onKeep: (id: string, keep: boolean) => void;
  onConfirm: (id: string, checked: boolean) => void;
  onRetry: (item: WorktreeCleanupPlanItem) => Promise<void> | void;
  onCloseSession: (item: WorktreeCleanupPlanItem) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const { inspection, blockedReason, id } = item;
  const files = inspection?.dirtyFiles ?? [];
  const commits = inspection?.unmergedCommits ?? [];
  const ownSession = isOwnSoleRunningSession(item);
  const failed = result && result.outcome !== 'removed';
  const blockedMessage = blockedReason
    ? blockedLabels?.[blockedReason]
      ?? t(DEFAULT_BLOCKED_KEYS[blockedReason] ?? (read ? 'sessions.compareCheckFailed' : 'sessions.compareChecking'))
    : '';

  return (
    <div className={styles.cleanupRow} {...dataAttr(dataPrefix, 'cleanup-row', id)}>
      <div className={styles.cleanupHead}>
        <label>
          <input
            type="checkbox"
            checked={!kept && !blockedReason}
            disabled={!!blockedReason || busy}
            onChange={(event) => onKeep(id, !event.target.checked)}
          />
          <strong>{item.label}</strong>
        </label>
        {ownSession && item.sessionId && (
          <Button
            size="sm"
            disabled={busy}
            {...dataAttr(dataPrefix, 'close-session', item.sessionId)}
            onClick={() => void onCloseSession(item)}
          >
            {t('sessions.compareCloseSession')}
          </Button>
        )}
        {(failed || (blockedReason === 'inspection_unavailable' && read)) && (
          <Button
            size="sm"
            {...dataAttr(dataPrefix, 'cleanup-retry', id)}
            disabled={busy}
            icon={<Icon name="refresh" size={13} />}
            onClick={() => void onRetry(item)}
          >
            {t('sessions.acpDiffErrorRetry')}
          </Button>
        )}
      </div>
      <dl className={styles.losses} {...dataAttr(dataPrefix, 'cleanup-losses')}>
        <dt>{t('sessions.compareLossFolder')}</dt>
        <dd><code>{displayPath(item.worktreePath)}</code></dd>
        {(inspection?.branch || item.branch) && (
          <>
            <dt>{t('sessions.compareLossBranch')}</dt>
            <dd><code>{inspection?.branch || item.branch}</code></dd>
          </>
        )}
        {files.length > 0 && (
          <>
            <dt>{t('sessions.worktreeCloseDirtyFiles', { count: files.length })}</dt>
            <dd tabIndex={0}>
              <ul>
                {files.map((file, index) => (
                  <li key={index}><code>{file}</code></li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {commits.length > 0 && (
          <>
            <dt>{t('sessions.worktreeCloseUnmergedCommits', { count: commits.length })}</dt>
            <dd tabIndex={0}>
              <ul>
                {commits.map((commit, index) => (
                  <li key={index}><code>{commit}</code></li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {(files.length >= 40 || commits.length >= 9) && (
        <p className={styles.quiet}>{t('sessions.worktreeLimited')}</p>
      )}
      {blockedReason ? (
        <p className={styles.warn}>{blockedMessage}</p>
      ) : !item.requiresForceConfirm ? (
        <p className={styles.quiet}>{t('sessions.compareCleanupClean')}</p>
      ) : !kept && (
        <label className={styles.consent}>
          <input
            type="checkbox"
            {...dataAttr(dataPrefix, 'confirm-dirty', id)}
            checked={confirmed}
            disabled={busy}
            onChange={(event) => onConfirm(id, event.target.checked)}
          />
          <span>{t('sessions.compareCleanupConfirmDirty')}</span>
        </label>
      )}
      {failed && (
        <p
          className={result.outcome === 'failed' ? styles.failure : styles.warn}
          role="alert"
          {...dataAttr(dataPrefix, 'cleanup-item-error', id)}
        >
          {result.outcome === 'failed'
            ? t('sessions.compareCleanupFailed', { reason: result.detail })
            : t('sessions.compareCleanupSkipped')}
        </p>
      )}
    </div>
  );
}
