import { useMemo, useState } from 'react';
import { visibleControls } from '@cliora/features/sessions/acp/acpView';
import type { AcpBackgroundItem, AcpSessionSnapshot } from '@cliora/types/acp';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import type { CapabilitySet } from '../../models/companionModels';
import { BottomSheet } from '../BottomSheet';
import type { InspectedStep } from './StepDetail';
import styles from './BackgroundLine.module.css';

const SETTLED_STATES = new Set([
  'completed', 'complete', 'done', 'ended', 'closed', 'cancelled', 'canceled',
  'failed', 'error', 'errored', 'exited', 'idle', 'stopped', 'shutdown', 'not_found', 'notfound',
]);

function isRunningState(state: string): boolean {
  const normalized = state.trim().toLowerCase();
  return !normalized || !SETTLED_STATES.has(normalized);
}

function isFailedState(state: string): boolean {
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

function findLinkedStep(
  entry: AcpBackgroundItem,
  snapshot: AcpSessionSnapshot,
): { step: InspectedStep | null; canCancel: boolean; resolvedTitle: string | null; resolvedState: string | null } {
  const id = entry.id.trim();
  const session = entry.session?.trim() ?? '';
  const timeline = snapshot.timeline ?? [];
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
          step: { kind: 'subagent', segment: { kind: 'subagent', id: item.id, item, children: [] } },
          canCancel: Boolean(item.capabilities?.includes('cancel')),
          resolvedTitle,
          resolvedState: item.state?.trim() || null,
        };
      }
    }
    if (item.kind === 'tool') {
      if (entry.kind === 'tool' && (item.callId === id || item.id === id)) {
        return {
          step: { kind: 'tool', item },
          canCancel: Boolean(item.capabilities?.includes('cancel')),
          resolvedTitle: item.title?.trim() || null,
          resolvedState: item.status?.trim() || null,
        };
      }
      if (entry.kind === 'terminal') {
        for (const content of item.content ?? []) {
          if (content.type === 'terminal' && content.terminalId === id) {
            return { step: { kind: 'tool', item }, canCancel: false, resolvedTitle: null, resolvedState: null };
          }
        }
      }
    }
  }
  return { step: null, canCancel: false, resolvedTitle: null, resolvedState: null };
}

/**
 * One-line summary of protocol-reported `snapshot.background` tasks (background commands, tools,
 * and subagents). Renders nothing when the agent reports no background tasks.
 */
export function BackgroundLine({
  hostId,
  snapshot,
  capabilities,
  onInspect,
  onActionDone,
  onToast,
}: {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  capabilities: CapabilitySet;
  onInspect: (step: InspectedStep) => void;
  onActionDone: () => Promise<unknown>;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [open, setOpen] = useState(false);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);

  const items = snapshot.background?.items ?? [];
  const terminalMap = useMemo(() => {
    const map = new Map<string, NonNullable<AcpSessionSnapshot['terminals']>[number]>();
    for (const term of snapshot.terminals ?? []) map.set(term.terminalId, term);
    return map;
  }, [snapshot.terminals]);

  const resolvedItems = useMemo(
    () => items.map((item) => {
      const linked = findLinkedStep(item, snapshot);
      const effectiveState = linked.resolvedState && !isRunningState(linked.resolvedState)
        ? linked.resolvedState
        : item.state;
      const rawTitle = item.title?.trim() ?? '';
      const displayTitle = (!rawTitle || rawTitle === item.id || subagentIdTail(rawTitle) !== null) && linked.resolvedTitle
        ? linked.resolvedTitle
        : (rawTitle || item.id);
      return { item, linked, effectiveState, displayTitle };
    }),
    [items, snapshot],
  );

  const { runningCount, failedCount } = useMemo(() => {
    let running = 0;
    let failed = 0;
    for (const entry of resolvedItems) {
      if (isFailedState(entry.effectiveState)) failed += 1;
      else if (isRunningState(entry.effectiveState)) running += 1;
    }
    return { runningCount: running, failedCount: failed };
  }, [resolvedItems]);

  if (items.length === 0) return null;

  const stopItem = async (item: AcpBackgroundItem, key: string) => {
    if (stoppingKey || !capabilities.canWriteSession || item.kind === 'other') return;
    setStoppingKey(key);
    try {
      const term = item.kind === 'terminal' ? terminalMap.get(item.id) : undefined;
      if (item.kind === 'terminal' && term && !term.agentOwned) {
        await remoteRpc.acpKillTerminal(snapshot.id, term.terminalId, hostId);
        onToast(t('chat.step.terminalKilled'));
      } else {
        await remoteRpc.acpCancelWorkItem(snapshot.id, item.kind, item.id, item.session ?? null, hostId);
        onToast(t('chat.step.workItemCancelled'));
      }
      await onActionDone();
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setStoppingKey(null);
    }
  };

  const title = t('chat.background.title', { count: items.length });

  return (
    <>
      <button
        type="button"
        className={styles.line}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        data-testid="chat-background-line"
      >
        {runningCount > 0 && <span className={styles.dot} aria-hidden="true" />}
        <span className={styles.title}>{title}</span>
        {runningCount > 0 && <span className={styles.running}>{t('chat.background.running', { count: runningCount })}</span>}
        {failedCount > 0 && <span className={styles.failed}>{t('chat.background.failed', { count: failedCount })}</span>}
        {runningCount === 0 && failedCount === 0 && <span className={styles.muted}>{t('chat.background.done')}</span>}
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} title={title} testId="chat-background-sheet">
        <div className={styles.list}>
          {resolvedItems.map(({ item, linked, effectiveState, displayTitle }) => {
            const key = `${item.kind}:${item.session ?? ''}:${item.id}`;
            const name = visibleControls(displayTitle);
            const running = isRunningState(effectiveState);
            const failed = isFailedState(effectiveState);
            const term = item.kind === 'terminal' ? terminalMap.get(item.id) : undefined;
            const canKillTerm = Boolean(term && !term.released && !term.exitStatus && !term.agentOwned);
            const canCancelTerm = Boolean(term && !term.released && !term.exitStatus && term.agentOwned && term.cancel);
            const canStop = Boolean(
              running
              && capabilities.canWriteSession
              && item.kind !== 'other'
              && (linked.canCancel || canKillTerm || canCancelTerm),
            );
            const tone = failed ? 'failed' : running ? 'running' : 'done';
            const stateLabel = failed
              ? t('chat.background.failedState')
              : running
                ? t('chat.background.runningState')
                : t('chat.background.done');
            return (
              <div key={key} className={styles.row} data-testid={`bg-item-${item.id}`}>
                <div className={styles.info}>
                  <span className={styles.name}>{name}</span>
                  <span className={styles.state} data-tone={tone}>{stateLabel}</span>
                </div>
                <div className={styles.actions}>
                  {linked.step && (
                    <button
                      type="button"
                      className={styles.action}
                      onClick={() => {
                        setOpen(false);
                        onInspect(linked.step!);
                      }}
                      data-testid={`bg-inspect-${item.id}`}
                    >
                      {t('chat.background.inspect')}
                    </button>
                  )}
                  {canStop && (
                    <button
                      type="button"
                      className={styles.stop}
                      disabled={stoppingKey !== null}
                      onClick={() => void stopItem(item, key)}
                      data-testid={`bg-stop-${item.id}`}
                    >
                      {t('chat.background.stop')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </BottomSheet>
    </>
  );
}
