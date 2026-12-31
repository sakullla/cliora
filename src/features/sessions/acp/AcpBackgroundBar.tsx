import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpBackground, AcpBackgroundItem, AcpTerminal, AcpTimelineItem } from '../../../types/acp';
import { visibleControls } from './acpView';
import { useComposerPopover } from './useComposerPopover';
import styles from './acp.module.css';
import { errorMessage } from '../../../lib/feedback';

const SETTLED_STATES = new Set([
  'completed',
  'complete',
  'done',
  'ended',
  'closed',
  'cancelled',
  'canceled',
  'failed',
  'error',
  'errored',
  'exited',
  'idle',
  'stopped',
  'shutdown',
  'not_found',
  'notfound',
]);

function isBackgroundRunning(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  if (!normalized) return true;
  return !SETTLED_STATES.has(normalized);
}

function isBackgroundFailed(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return normalized === 'failed' || normalized === 'error' || normalized === 'errored';
}

function subagentIdTail(value: string): string | null {
  const idx = value.lastIndexOf(':subagent:');
  if (idx < 0) return null;
  const tail = value.slice(idx + ':subagent:'.length).trim();
  return tail || null;
}

function matchesSubagentId(candidate: string, target: string | null | undefined): boolean {
  const cleanTarget = target?.trim();
  if (!candidate || !cleanTarget) return false;
  if (candidate === cleanTarget) return true;
  const candTail = subagentIdTail(candidate);
  const targetTail = subagentIdTail(cleanTarget);
  return candTail === cleanTarget || targetTail === candidate || (candTail !== null && candTail === targetTail);
}

function backgroundKindIcon(kind: AcpBackgroundItem['kind']): IconName {
  switch (kind) {
    case 'terminal': return 'terminal';
    case 'session': return 'branch';
    case 'tool': return 'command';
    default: return 'clock';
  }
}

function findLinkedTimelineItem(
  entry: AcpBackgroundItem,
  timeline: readonly AcpTimelineItem[],
): { itemId: string | null; canCancel: boolean; resolvedTitle: string | null; resolvedState: string | null } {
  const id = entry.id.trim();
  const session = entry.session?.trim() ?? '';
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const item = timeline[i];
    if (entry.kind === 'session' && item.kind === 'subagent') {
      const matched =
        matchesSubagentId(id, item.sessionId)
        || matchesSubagentId(id, item.id)
        || matchesSubagentId(id, item.referenceSessionId)
        || (session
          && (matchesSubagentId(session, item.sessionId)
            || matchesSubagentId(session, item.referenceSessionId)));
      if (matched) {
        const resolvedTitle = [item.title, item.role, item.agentType, item.description]
          .map((value) => value?.trim())
          .find((value) => Boolean(value)) ?? null;
        return {
          itemId: item.id,
          canCancel: (item.capabilities ?? []).includes('cancel'),
          resolvedTitle,
          resolvedState: item.state?.trim() || null,
        };
      }
    }
    if (item.kind === 'tool') {
      if (entry.kind === 'tool' && (item.callId === id || item.id === id)) {
        return {
          itemId: item.id,
          canCancel: (item.capabilities ?? []).includes('cancel'),
          resolvedTitle: item.title?.trim() || null,
          resolvedState: item.status?.trim() || null,
        };
      }
      if (entry.kind === 'terminal') {
        for (const content of item.content ?? []) {
          if (content.type === 'terminal' && content.terminalId === id) {
            return { itemId: item.id, canCancel: false, resolvedTitle: null, resolvedState: null };
          }
        }
      }
    }
  }
  return { itemId: null, canCancel: false, resolvedTitle: null, resolvedState: null };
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
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listStyle = useComposerPopover(open, listRef, () => toggleRef.current?.getBoundingClientRect(), 440, 320, 'end', true);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);

  const items = background?.items ?? [];
  const terminalCancelById = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const term of terminals) {
      map.set(term.terminalId, Boolean(term.cancel && !term.released && term.exitStatus == null));
    }
    return map;
  }, [terminals]);

  const resolvedItems = useMemo(
    () => items.map((item) => {
      const linked = findLinkedTimelineItem(item, timeline);
      const effectiveState = linked.resolvedState && !isBackgroundRunning(linked.resolvedState)
        ? linked.resolvedState
        : item.state;
      const rawTitle = item.title?.trim() ?? '';
      const displayTitle = (!rawTitle || rawTitle === item.id || subagentIdTail(rawTitle) !== null) && linked.resolvedTitle
        ? linked.resolvedTitle
        : (rawTitle || item.id);
      return { item, linked, effectiveState, displayTitle };
    }),
    [items, timeline],
  );

  const { runningCount, failedCount } = useMemo(() => {
    let runningCount = 0;
    let failedCount = 0;
    for (const entry of resolvedItems) {
      if (isBackgroundFailed(entry.effectiveState)) failedCount += 1;
      else if (isBackgroundRunning(entry.effectiveState)) runningCount += 1;
    }
    return { runningCount, failedCount };
  }, [resolvedItems]);

  if (!items.length) return null;

  const title = t('sessions.acpBackgroundTasks', { count: items.length });
  const runningLabel = t('sessions.acpBackgroundRunningCount', { count: runningCount });
  const failedLabel = t('sessions.acpSubagentGroupFailed', { count: failedCount });
  const doneCount = items.length - runningCount - failedCount;
  const doneLabel = t('sessions.acpBackgroundDoneCount', { count: doneCount });
  const summary = [title, runningCount && runningLabel, failedCount && failedLabel, doneCount && doneLabel].filter(Boolean).join(' · ');

  return <div
    ref={rootRef}
    onKeyDown={(event) => {
      if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      toggleRef.current?.focus({ preventScroll: true });
    }}
    className={styles.backgroundBar}
    data-acp-background-bar=""
    data-count={items.length}
    data-running={runningCount}
    data-open={open || undefined}
  >
    <button
      type="button"
      ref={toggleRef}
      className={styles.backgroundToggle}
      title={summary}
      aria-description={summary}
      data-acp-background-toggle=""
      aria-expanded={open}
      aria-controls={listId}
      aria-label={open ? t('sessions.acpBackgroundCollapse') : t('sessions.acpBackgroundExpand')}
      onClick={() => setOpen((current) => !current)}
    >
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      <span className={styles.backgroundTitle}>{title}</span>
      {runningCount > 0 && <span className={styles.backgroundCountRunning}>{runningLabel}</span>}
      {failedCount > 0 && <span className={styles.backgroundCountFailed}>{failedLabel}</span>}
      {!runningCount && !failedCount && <span>{doneLabel}</span>}
    </button>

    {open && <div ref={listRef} style={listStyle} id={listId} className={styles.backgroundList}
      role="region" aria-label={title} tabIndex={0} data-acp-background-list="">
      {error && <p className={styles.error} role="alert">{error}</p>}
      {resolvedItems.map(({ item, linked, effectiveState, displayTitle }) => {
        const key = JSON.stringify([item.kind, item.session, item.id]);
        const name = visibleControls(displayTitle);
        const running = isBackgroundRunning(effectiveState);
        const failed = isBackgroundFailed(effectiveState);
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
          key={key}
          className={styles.backgroundRow}
          data-acp-background-item={item.id}
          data-kind={item.kind}
          data-state={tone}
        >
          <span className={styles.backgroundRowIcon} aria-hidden="true">
            <Icon name={backgroundKindIcon(item.kind)} size={12} />
          </span>
          <span className={styles.backgroundRowTitle} title={name}>{name}</span>
          <span className={styles.backgroundRowState} data-state={tone}>{stateText}</span>
          <span className={styles.backgroundRowActions}>
            {linked.itemId && onLocateItem && <button
              type="button"
              className={styles.backgroundActionBtn}
              data-acp-background-locate={item.id}
              title={t('sessions.acpBackgroundLocate')}
              aria-label={t('sessions.acpBackgroundLocate')}
              aria-description={name}
              onClick={() => {
                setOpen(false);
                toggleRef.current?.focus({ preventScroll: true });
                onLocateItem(linked.itemId!);
              }}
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
                disabled={stopping.has(key)}
                aria-label={t('sessions.acpBackgroundStop')}
                aria-description={name}
                title={t('sessions.acpBackgroundStop')}
                onClick={() => {
                  setStopping((current) => new Set(current).add(key));
                  setError('');
                  void onCancelWorkItem!(cancelKind, item.id, item.session)
                    .catch((value) => {
                      setError(`${name} · ${errorMessage(value)}`);
                      if (listRef.current) listRef.current.scrollTop = 0;
                    })
                    .finally(() => setStopping((current) => {
                      const next = new Set(current);
                      next.delete(key);
                      return next;
                    }));
                }}
              >
                <Icon name="square" size={12} />
              </button>;
            })()}
          </span>
        </div>;
      })}
    </div>}
  </div>;
});
