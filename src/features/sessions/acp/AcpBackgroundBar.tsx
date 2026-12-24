import { memo, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpBackground, AcpBackgroundItem, AcpTerminal, AcpTimelineItem } from '../../../types/acp';
import { visibleControls } from './acpView';
import styles from './acp.module.css';

const SETTLED_STATES = new Set([
  'completed',
  'done',
  'ended',
  'closed',
  'cancelled',
  'canceled',
  'failed',
  'error',
  'exited',
  'idle',
  'stopped',
]);

function isBackgroundRunning(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  if (!normalized) return true;
  return !SETTLED_STATES.has(normalized);
}

function isBackgroundFailed(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return normalized === 'failed' || normalized === 'error';
}

function backgroundKindIcon(kind: AcpBackgroundItem['kind']): IconName {
  switch (kind) {
    case 'terminal': return 'terminal';
    case 'session': return 'branch';
    case 'tool': return 'command';
    default: return 'clock';
  }
}

function findLinkedTimelineItemId(
  entry: AcpBackgroundItem,
  timeline: readonly AcpTimelineItem[],
): { itemId: string | null; canCancel: boolean } {
  const id = entry.id.trim();
  const session = entry.session?.trim() ?? '';
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i];
    if (entry.kind === 'session' && item.kind === 'subagent') {
      if (item.sessionId === id || item.id === id || (session && item.sessionId === session)) {
        return {
          itemId: item.id,
          canCancel: (item.capabilities ?? []).includes('cancel'),
        };
      }
    }
    if (item.kind === 'tool') {
      if (entry.kind === 'tool' && (item.callId === id || item.id === id)) {
        return {
          itemId: item.id,
          canCancel: (item.capabilities ?? []).includes('cancel'),
        };
      }
      if (entry.kind === 'terminal') {
        for (const content of item.content ?? []) {
          if (content.type === 'terminal' && content.terminalId === id) {
            return { itemId: item.id, canCancel: false };
          }
        }
      }
    }
  }
  return { itemId: null, canCancel: false };
}

/**
 * Lightweight collapsible bar for protocol-reported `snapshot.background` work items (R4).
 * Renders nothing (zero DOM footprint) when the agent reports no background items.
 */
export const AcpBackgroundBar = memo(function AcpBackgroundBar({
  background,
  timeline,
  terminals = [],
  onLocateItem,
  onCancelWorkItem,
}: {
  background?: AcpBackground | null;
  timeline: readonly AcpTimelineItem[];
  terminals?: readonly AcpTerminal[];
  onLocateItem?: (itemId: string) => void;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const items = background?.items ?? [];
  const terminalCancelById = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const term of terminals) {
      map.set(term.terminalId, Boolean(term.cancel && !term.released && term.exitStatus == null));
    }
    return map;
  }, [terminals]);

  const { runningCount, doneCount } = useMemo(() => {
    let running = 0;
    let done = 0;
    for (const item of items) {
      if (isBackgroundRunning(item.state)) running += 1;
      else done += 1;
    }
    return { runningCount: running, doneCount: done };
  }, [items]);

  if (!items.length) return null;

  return <div
    className={styles.backgroundBar}
    data-acp-background-bar=""
    data-count={items.length}
    data-running={runningCount}
    data-open={open || undefined}
  >
    <button
      type="button"
      className={styles.backgroundToggle}
      data-acp-background-toggle=""
      aria-expanded={open}
      aria-controls={listId}
      aria-label={open ? t('sessions.acpBackgroundCollapse') : t('sessions.acpBackgroundExpand')}
      onClick={() => setOpen((current) => !current)}
    >
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      {runningCount > 0 && <span className={styles.backgroundPulse} aria-hidden="true" />}
      <Icon name="clock" size={12} className={styles.backgroundIcon} />
      <span className={styles.backgroundTitle}>{t('sessions.acpBackgroundTasks', { count: items.length })}</span>
      <span className={styles.backgroundCounts}>
        {runningCount > 0 && <span className={styles.backgroundCountRunning}>{t('sessions.acpBackgroundRunningCount', { count: runningCount })}</span>}
        {doneCount > 0 && <span className={styles.backgroundCountDone}>{t('sessions.acpBackgroundDoneCount', { count: doneCount })}</span>}
      </span>
    </button>

    {open && <div id={listId} className={styles.backgroundList} data-acp-background-list="">
      {items.map((item) => {
        const running = isBackgroundRunning(item.state);
        const failed = isBackgroundFailed(item.state);
        const linked = findLinkedTimelineItemId(item, timeline);
        const canCancelTerminal = item.kind === 'terminal' && (terminalCancelById.get(item.id) ?? false);
        const canStop = Boolean(
          running
          && onCancelWorkItem
          && item.kind !== 'other'
          && (linked.canCancel || canCancelTerminal),
        );
        const tone = failed ? 'failed' : running ? 'running' : 'done';
        const stateText = failed
          ? t('sessions.acpSubagentFailed')
          : running
            ? t('sessions.acpBackgroundRunning')
            : t('sessions.acpBackgroundDone');

        return <div
          key={`${item.kind}:${item.id}`}
          className={styles.backgroundRow}
          data-acp-background-item={item.id}
          data-kind={item.kind}
          data-state={tone}
        >
          <span className={styles.backgroundRowIcon} aria-hidden="true">
            <Icon name={backgroundKindIcon(item.kind)} size={12} />
          </span>
          <span className={styles.backgroundRowTitle} title={item.title || item.id}>
            {visibleControls(item.title || item.id)}
          </span>
          <span className={styles.backgroundRowState} data-state={tone}>{stateText}</span>
          <span className={styles.backgroundRowActions}>
            {linked.itemId && onLocateItem && <button
              type="button"
              className={styles.backgroundActionBtn}
              data-acp-background-locate={item.id}
              title={t('sessions.acpBackgroundLocate')}
              aria-label={t('sessions.acpBackgroundLocate')}
              onClick={() => onLocateItem(linked.itemId!)}
            >
              <Icon name="arrowUpRight" size={11} />
            </button>}
            {canStop && item.kind !== 'other' && (() => {
              const cancelKind: 'tool' | 'terminal' | 'session' = item.kind;
              return <button
                type="button"
                className={styles.backgroundActionBtn}
                data-acp-background-cancel={item.id}
                data-tone="danger"
                disabled={stoppingId === item.id}
                title={t('sessions.acpBackgroundStop')}
                onClick={() => {
                  setStoppingId(item.id);
                  setError('');
                  void onCancelWorkItem!(cancelKind, item.id, item.session)
                    .catch((value) => setError(String((value as { message?: string })?.message ?? value ?? '')))
                    .finally(() => setStoppingId((curr) => (curr === item.id ? null : curr)));
                }}
              >
                {t('sessions.acpBackgroundStop')}
              </button>;
            })()}
          </span>
        </div>;
      })}
      {error && <p className={styles.error} role="alert">{error}</p>}
    </div>}
  </div>;
});
