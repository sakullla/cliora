import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpPermissionCard, digitAnswers, digitShortcuts } from './AcpPermissionCard';
import { initialFormValues, normalizeElicitationCopy, type FormValue } from './composerModel';
import { collectBatchablePermissions, runBatchApproval, type BatchApprovalResult } from './acpBatchApproval';
import { accessTitleKey, displayPath, isAskUserItem, pendingRequest, previewText, visibleControls } from './acpView';
import acpStyles from './acp.module.css';
import styles from './acpComposer.module.css';

export type AcpAskUserItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>;
export type AcpActionDockItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' | 'access' }>;
export type AcpActionKind = 'permission' | 'access' | 'question' | 'elicitation';

export type AcpActionDockProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** Whether this conversation pane is currently visible/active (scopes window 1/2/3 shortcuts). */
  active?: boolean;
  /** Currently in-flight requestId for tool permissions or access approvals. */
  busyKey?: string;
  /**
   * When true, aggregates tool permissions and directory access approvals alongside
   * AskUser / Elicitation prompts in one unified bottom Action Dock.
   * Defaults to `true` on `AcpActionDock` and `Boolean(onAnswerAccess)` on `AcpAskUserDock`.
   */
  dockApprovals?: boolean;
  onAnswerPermission: (requestId: string, optionId: string | null) => void | Promise<void>;
  /** "Always allow this kind of action" from a card's secondary menu (ADR-9): saves the
   *  request's rule and allows it once. Offered only on cards that carry a rule. */
  onAllowAlways?: (requestId: string) => Promise<void>;
  /** Answers a pending host file/directory/command access approval. */
  onAnswerAccess?: (accessId: string, decision: AccessAnswer) => void | Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  /** Scrolls the timeline to the item's context anchor without closing the dock or dropping drafts. */
  onLocateContext?: (itemId: string) => void;
  /** External request to expand and focus one request; bumping the nonce repeats it. */
  focusRequestId?: string | null;
  focusNonce?: number;
  /** Reports whether the dock is currently expanded with live pending items (R9: hides duplicate waiting status pill). */
  onExpandedChange?: (expanded: boolean) => void;
};

export type AcpAskUserDockProps = AcpActionDockProps;

/** Collects live pending items for the bottom Action Dock in strict timeline order. */
export function pendingActionDockItems(
  snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>,
  options: { includeApprovals: boolean; includeAccess: boolean },
): AcpActionDockItem[] {
  if (snapshot.state === 'closed' || snapshot.state === 'failed') return [];
  const pending = new Set(snapshot.pending);
  if (!pending.size) return [];
  const items: AcpActionDockItem[] = [];
  for (const item of snapshot.timeline) {
    const request = pendingRequest(item);
    if (!request || !pending.has(request)) continue;
    if (isAskUserItem(item)) {
      items.push(item as AcpActionDockItem);
      continue;
    }
    if (!options.includeApprovals) continue;
    if (item.kind === 'tool' && item.permission) {
      items.push(item);
    } else if (item.kind === 'access' && options.includeAccess) {
      items.push(item);
    }
  }
  return items;
}

function requestIdOf(item: AcpActionDockItem): string {
  return pendingRequest(item) ?? item.id;
}

function actionKindOf(item: AcpActionDockItem): AcpActionKind {
  if (item.kind === 'access') return 'access';
  if (item.kind === 'elicitation') return 'elicitation';
  return item.permission?.userQuestion ? 'question' : 'permission';
}

function actionKindMeta(
  item: AcpActionDockItem,
  t: { (key: string): string; (key: string, opts: Record<string, unknown>): string },
): { icon: IconName; label: string } {
  if (item.kind === 'access') {
    return { icon: 'folder', label: t('sessions.acpCardAccess') };
  }
  if (item.kind === 'elicitation') {
    return item.mode === 'url'
      ? { icon: 'link', label: t('sessions.acpCardUrl') }
      : { icon: 'info', label: t('sessions.acpCardElicitation') };
  }
  if (item.permission?.userQuestion) {
    return { icon: 'user', label: t('sessions.taskNeedsAnswer') };
  }
  return { icon: 'shield', label: t(permissionActionKey(item.toolKind)) };
}

/** The dock names a permission by what it would do ("运行命令"), so the command itself
 *  reads once, in the card body (D6). */
function permissionActionKey(kind: string | null | undefined): string {
  switch (kind) {
    case 'execute': return 'sessions.acpActionKindExecute';
    case 'edit': return 'sessions.acpActionKindEdit';
    case 'read': return 'sessions.acpActionKindRead';
    case 'delete': return 'sessions.acpActionKindDelete';
    case 'move': return 'sessions.acpActionKindMove';
    case 'search': return 'sessions.acpActionKindSearch';
    case 'fetch': return 'sessions.acpActionKindFetch';
    case 'switch_mode': return 'sessions.acpActionKindSwitchMode';
    default: return 'sessions.acpCardPermission';
  }
}

function summarizeDockItem(
  item: AcpActionDockItem,
  directory: string | undefined,
  t: { (key: string): string; (key: string, opts: Record<string, unknown>): string },
  fallback: string,
): string {
  if (item.kind === 'access') {
    const title = t(accessTitleKey(item.accessKind));
    const shownPath = displayPath(directory, item.path);
    return previewText(shownPath ? `${title} · ${shownPath}` : title) || fallback;
  }
  if (item.kind === 'elicitation') {
    const copy = normalizeElicitationCopy(item.message, item.requestedSchema);
    const cleaned = previewText(copy.message);
    if (cleaned) return cleaned;
    const firstField = Object.entries(item.requestedSchema?.properties ?? {})[0];
    if (firstField) {
      const title = previewText(firstField[1].title || firstField[0]);
      if (title) return title;
    }
    if (item.site) return item.site;
    return fallback;
  }
  const candidate = item.permission?.subject || item.permission?.description || item.title || item.callId;
  const summary = previewText(candidate) || fallback;
  // The strip names the tool that asks, so a minimised request is not just its prose:
  // "写入 src/a.ts · 需要确认" reads as one request, not as a free-floating sentence.
  const toolTitle = previewText(item.title ?? '');
  if (toolTitle && !summary.startsWith(toolTitle)) {
    return previewText(`${toolTitle} · ${summary}`) || fallback;
  }
  return summary;
}

function findPrecedingAgentText(timeline: readonly AcpTimelineItem[], targetItemId: string, subagent: string | null): string | null {
  const index = timeline.findIndex((entry) => entry.id === targetItemId);
  if (index <= 0) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (entry.kind !== 'message') continue;
    if ((entry.subagent ?? null) !== (subagent ?? null)) continue;
    if (entry.role === 'user') return null;
    if (entry.role === 'agent' && entry.text.trim()) return entry.text;
  }
  return null;
}

function subagentDisplayName(timeline: readonly AcpTimelineItem[], subagentId: string | null): string | null {
  if (!subagentId) return null;
  for (const item of timeline) {
    if (item.kind === 'subagent' && item.sessionId === subagentId) {
      const title = item.title?.trim();
      if (title) return title;
      break;
    }
  }
  return subagentId;
}

function isEditableOrOverlayTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : null;
  if (!element) return false;
  return Boolean(element.closest(
    'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"], [role="listbox"]',
  ));
}

/**
 * Unified non-blocking bottom Action Dock above AcpComposer:
 * - Aggregates pending tool permissions, directory/host access approvals, and AskUser /
 *   Elicitation forms into one focused decision surface so approvals never scatter across
 *   long timelines or block the composer / Stop button.
 * - Multi-item tab & pager switching with per-requestId draft isolation.
 * - `1/2/3` quick approval for one-off options when focus is outside text inputs; a
 *   lasting option ("allow always" / "allow session") has a digit that only focuses it.
 * - `Esc` minimizes the dock and NEVER denies/cancels a pending request.
 * - One-click "View context" scrolls the timeline to the corresponding step/anchor.
 */
export function AcpActionDock({
  snapshot,
  toolName,
  active = true,
  busyKey = '',
  dockApprovals = true,
  onAnswerPermission,
  onAllowAlways,
  onAnswerAccess,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLocateContext,
  focusRequestId = null,
  focusNonce = 0,
  onExpandedChange,
}: AcpActionDockProps) {
  const { t } = useTranslation();
  const liveItems = useMemo(
    () => pendingActionDockItems(snapshot, {
      includeApprovals: dockApprovals,
      includeAccess: dockApprovals && !!onAnswerAccess,
    }),
    [snapshot, dockApprovals, onAnswerAccess],
  );
  const liveIds = useMemo(() => liveItems.map(requestIdOf), [liveItems]);
  const liveIdKey = liveIds.join('\u0000');

  const [activeRequestId, setActiveRequestId] = useState<string | null>(() => liveIds[0] ?? null);
  const [minimized, setMinimized] = useState(false);
  const isExpanded = liveItems.length > 0 && !minimized;
  const onExpandedChangeRef = useRef(onExpandedChange);
  onExpandedChangeRef.current = onExpandedChange;
  useEffect(() => {
    onExpandedChangeRef.current?.(isExpanded);
  }, [isExpanded]);
  useEffect(() => () => {
    onExpandedChangeRef.current?.(false);
  }, []);
  const [drafts, setDrafts] = useState<Record<string, Record<string, FormValue>>>({});
  const [expiredNotice, setExpiredNotice] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchResult, setBatchResult] = useState<{ summary: string; result: BatchApprovalResult } | null>(null);

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const batchRunningRef = useRef(false);
  const prevLiveIdsRef = useRef<string[]>(liveIds);
  const submittedRef = useRef(new Set<string>());
  const dockRef = useRef<HTMLElement | null>(null);
  // One id prefix per dock, so two split panes never claim the same tab/panel pair.
  const dockId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const batchPlan = useMemo(() => collectBatchablePermissions(liveItems), [liveItems]);

  // Sync active request, clean expired drafts, and detect asynchronous withdrawals/expirations.
  useEffect(() => {
    const prevIds = prevLiveIdsRef.current;
    prevLiveIdsRef.current = liveIds;
    const liveSet = new Set(liveIds);
    const removed = prevIds.filter((id) => !liveSet.has(id));

    if (removed.length > 0) {
      let anyAsyncExpired = false;
      for (const id of removed) {
        if (submittedRef.current.has(id)) {
          submittedRef.current.delete(id);
        } else {
          anyAsyncExpired = true;
        }
      }
      setDrafts((current) => {
        let changed = false;
        const next = { ...current };
        for (const id of removed) {
          if (Object.hasOwn(next, id)) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      if (anyAsyncExpired && !batchRunningRef.current) {
        setExpiredNotice(t('sessions.acpAskDockExpired'));
      }
    }

    if (prevIds.length === 0 && liveIds.length > 0) {
      // Fresh wave of pending actions opens expanded so the user sees it right away.
      setMinimized(false);
      setExpiredNotice('');
      setBatchResult(null);
    }

    setActiveRequestId((current) => {
      if (current && liveSet.has(current)) return current;
      return liveIds[0] ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveIdKey]);

  // Auto-dismiss standalone expiry toast after a short pause when no live items remain.
  useEffect(() => {
    if (!expiredNotice || liveIds.length > 0) return undefined;
    const timer = window.setTimeout(() => setExpiredNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [expiredNotice, liveIds.length]);

  // Auto-dismiss standalone batch completion summary when no live items remain.
  useEffect(() => {
    if (!batchResult || liveIds.length > 0) return undefined;
    const timer = window.setTimeout(() => setBatchResult(null), 8000);
    return () => window.clearTimeout(timer);
  }, [batchResult, liveIds.length]);

  // External focus trigger: expands and focuses the requested live item.
  useEffect(() => {
    if (!focusNonce || !focusRequestId) return;
    if (liveIds.includes(focusRequestId)) {
      setActiveRequestId(focusRequestId);
      setMinimized(false);
      setExpiredNotice('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequestId, focusNonce]);

  const activeIndex = liveItems.length
    ? Math.max(0, liveItems.findIndex((item) => requestIdOf(item) === activeRequestId))
    : 0;
  const activeItem = liveItems[activeIndex] ?? liveItems[0] ?? null;
  const activeId = activeItem ? requestIdOf(activeItem) : '';
  const activeKind = activeItem ? actionKindOf(activeItem) : null;
  const activeAnswerable = activeId ? acpCardAnswerable(snapshot, activeId) : false;

  const shortcutCtxRef = useRef({
    activeItem,
    activeId,
    activeKind,
    activeAnswerable,
    busyKey,
    onAnswerPermission,
    onAnswerAccess,
  });
  shortcutCtxRef.current = {
    activeItem,
    activeId,
    activeKind,
    activeAnswerable,
    busyKey,
    onAnswerPermission,
    onAnswerAccess,
  };

  function trackAnswerPermission(requestId: string, optionId: string | null) {
    if (batchRunningRef.current) return;
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    setBatchResult(null);
    try {
      const result = shortcutCtxRef.current.onAnswerPermission(requestId, optionId);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {
          submittedRef.current.delete(requestId);
        });
      }
    } catch {
      submittedRef.current.delete(requestId);
    }
  }

  function trackAllowAlways(requestId: string) {
    if (batchRunningRef.current || !onAllowAlways) return Promise.resolve();
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    setBatchResult(null);
    return onAllowAlways(requestId).catch((reason) => {
      submittedRef.current.delete(requestId);
      throw reason;
    });
  }

  function trackAnswerAccess(requestId: string, decision: AccessAnswer) {
    if (batchRunningRef.current) return;
    const handler = shortcutCtxRef.current.onAnswerAccess;
    if (!handler) return;
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    setBatchResult(null);
    try {
      const result = handler(requestId, decision);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {
          submittedRef.current.delete(requestId);
        });
      }
    } catch {
      submittedRef.current.delete(requestId);
    }
  }

  function formatBatchResultSummary(result: BatchApprovalResult): string {
    const parts: string[] = [];
    if (result.succeeded > 0) parts.push(t('sessions.acpBatchResultSucceeded', { count: result.succeeded }));
    if (result.expired > 0) parts.push(t('sessions.acpBatchResultExpired', { count: result.expired }));
    if (result.failed > 0) parts.push(t('sessions.acpBatchResultFailed', { count: result.failed }));
    if (!parts.length) parts.push(t('sessions.acpBatchResultSucceeded', { count: 0 }));
    return `${t('sessions.acpBatchResultPrefix')}${parts.join(' · ')}`;
  }

  async function handleBatchApproval(mode: 'allow' | 'reject') {
    if (batchRunningRef.current || shortcutCtxRef.current.busyKey) return;
    const plan = mode === 'allow' ? batchPlan.allowOnce : batchPlan.rejectOnce;
    if (plan.length < 2) return;
    batchRunningRef.current = true;
    setBatchRunning(true);
    setExpiredNotice('');
    setBatchResult(null);
    try {
      const result = await runBatchApproval(plan, {
        isStillPending: (requestId) => snapshotRef.current.pending.includes(requestId),
        isCancelled: () => !mountedRef.current,
        onBeforeSubmit: (requestId) => { submittedRef.current.add(requestId); },
        onSubmitFailed: (requestId) => { submittedRef.current.delete(requestId); },
        answer: (requestId, optionId) => shortcutCtxRef.current.onAnswerPermission(requestId, optionId),
      });
      if (mountedRef.current) {
        setExpiredNotice('');
        setBatchResult({ summary: formatBatchResultSummary(result), result });
      }
    } finally {
      batchRunningRef.current = false;
      if (mountedRef.current) {
        setBatchRunning(false);
      }
    }
  }

  // Scoped 1/2/3 quick-approval listener when focus is outside inputs/dialogs while
  // this pane's Action Dock is expanded. Never binds lasting options ("always"/"session").
  useEffect(() => {
    if (!active || minimized || !liveItems.length) return undefined;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (!/^[1-9]$/.test(event.key)) return;
      const dock = dockRef.current;
      if (!dock || dock.offsetParent === null) return;
      const target = event.target as HTMLElement | null;
      if (isEditableOrOverlayTarget(target)) return;
      // In split view, only act for the focused pane (or when focus is already inside this dock).
      const pane = dock.closest<HTMLElement>('[data-pane-session]');
      if (pane && !pane.hasAttribute('data-focused') && (!target || !dock.contains(target))) return;

      const { activeItem: item, activeId: reqId, activeKind: kind, activeAnswerable: canAnswer, busyKey: busy } = shortcutCtxRef.current;
      if (batchRunningRef.current || !item || !reqId || !canAnswer || (busy && busy === reqId)) return;

      const digit = Number(event.key);
      if (kind === 'permission' && item.kind === 'tool' && item.permission && !item.permission.userQuestion) {
        const digits = digitShortcuts(item.permission.options);
        const index = digits.indexOf(digit);
        if (index < 0) return;
        event.preventDefault();
        // A lasting choice ("always") is only reached by its digit; Enter confirms it.
        if (!digitAnswers(item.permission.options[index])) {
          dock.querySelector<HTMLButtonElement>(`[data-card="permission"] [data-shortcut="${digit}"]`)?.focus();
          return;
        }
        trackAnswerPermission(item.permission.requestId, item.permission.options[index].optionId);
        return;
      }
      if (kind === 'question' && item.kind === 'tool' && item.permission?.userQuestion) {
        // A question's digit selects its option and hands over the keyboard; Enter answers,
        // exactly as the hint on the card promises. It never answers by itself.
        const index = digit - 1;
        if (index < 0 || index >= item.permission.options.length) return;
        const option = dock.querySelectorAll<HTMLButtonElement>('[data-choice-mode="question"] [data-choice-value]')[index];
        if (!option) return;
        event.preventDefault();
        option.focus();
        return;
      }
      if (kind === 'access' && item.kind === 'access' && item.requestId && shortcutCtxRef.current.onAnswerAccess) {
        if (digit === 1) {
          event.preventDefault();
          trackAnswerAccess(item.requestId, 'once');
        } else if (digit === 2) {
          event.preventDefault();
          trackAnswerAccess(item.requestId, 'deny');
        }
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [active, minimized, liveItems.length]);

  if (!liveItems.length || !activeItem) {
    if (batchResult) {
      const hasIssues = batchResult.result.expired > 0 || batchResult.result.failed > 0;
      return <div
        className={acpStyles.batchResultBanner}
        role="status"
        data-acp-batch-result=""
        data-has-issues={hasIssues ? 'true' : undefined}
        data-batch-succeeded={batchResult.result.succeeded}
        data-batch-expired={batchResult.result.expired}
        data-batch-failed={batchResult.result.failed}
      >
        <Icon name={hasIssues ? 'alert' : 'check'} size={12} />
        <span>{batchResult.summary}</span>
        <button
          type="button"
          className={styles.trayRemove}
          aria-label={t('sessions.acpNoticeDismiss')}
          title={t('sessions.acpNoticeDismiss')}
          onClick={() => setBatchResult(null)}
        >
          <Icon name="close" size={10} />
        </button>
      </div>;
    }
    if (!expiredNotice) return null;
    return <div className={styles.askExpiredBanner} role="status" data-acp-ask-expired="">
      <Icon name="info" size={12} />
      <span>{expiredNotice}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => setExpiredNotice('')}
      >
        <Icon name="close" size={10} />
      </button>
    </div>;
  }

  const hasApprovals = liveItems.some((item) => {
    const kind = actionKindOf(item);
    return kind === 'permission' || kind === 'access';
  });
  const dockLabel = hasApprovals
    ? t('sessions.acpActionDockLabel', { defaultValue: '待处理行动' })
    : t('sessions.acpAskDockLabel');
  const dockCountLabel = hasApprovals
    ? t('sessions.acpActionDockCount', { count: liveItems.length, defaultValue: '待处理（{{count}}）' })
    : t('sessions.acpAskDockCount', { count: liveItems.length });

  const kindMeta = actionKindMeta(activeItem, t);
  const activeSummary = summarizeDockItem(activeItem, snapshot.directory, t, dockLabel);
  const subagentName = subagentDisplayName(snapshot.timeline, activeItem.subagent);
  const sourceLabel = subagentName
    ? t('sessions.acpAskDockFromSubagent', { name: subagentName })
    : t('sessions.acpAskDockFromMain');

  function selectByOffset(delta: number) {
    if (liveItems.length < 2) return;
    const next = (activeIndex + delta + liveItems.length) % liveItems.length;
    setActiveRequestId(requestIdOf(liveItems[next]));
    setExpiredNotice('');
  }

  // The request strip is a real tablist: arrows move between requests and the panel
  // below belongs to the selected tab, so a screen reader can reach what it controls.
  function handleTabsKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (liveItems.length < 2) return;
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (activeIndex + 1) % liveItems.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (activeIndex - 1 + liveItems.length) % liveItems.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = liveItems.length - 1;
    if (next < 0) return;
    event.preventDefault();
    setActiveRequestId(requestIdOf(liveItems[next]));
    setExpiredNotice('');
    tabRefs.current[next]?.focus();
  }

  function handleDockKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      setMinimized(true);
    }
  }

  async function handleRespondElicitation(requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) {
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    try {
      await onRespondElicitation(requestId, action, content);
    } catch (error) {
      submittedRef.current.delete(requestId);
      throw error;
    }
  }

  async function handleRespondUrl(requestId: string, action: ElicitationAction) {
    if (!onRespondUrlElicitation) return;
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    try {
      await onRespondUrlElicitation(requestId, action);
    } catch (error) {
      submittedRef.current.delete(requestId);
      throw error;
    }
  }

  if (minimized) {
    return <section
      ref={dockRef}
      className={styles.askDockMinimized}
      data-acp-ask-dock="minimized"
      data-acp-action-dock="minimized"
      data-action-kind={activeKind ?? undefined}
      data-ask-count={liveItems.length}
      data-active-request-id={activeId}
      aria-label={dockLabel}
    >
      <span className={styles.askMinBadge}>
        <Icon name={kindMeta.icon} size={12} />
        <span>{dockCountLabel}</span>
      </span>
      <span className={styles.actionKindPill} data-kind={activeKind ?? undefined}>{kindMeta.label}</span>
      <span className={styles.askMinSummary} title={activeSummary}>{visibleControls(activeSummary)}</span>
      {subagentName && <span className={styles.askSourceTag} title={sourceLabel}>{visibleControls(sourceLabel)}</span>}
      <div className={styles.askMinActions}>
        {onLocateContext && <button
          type="button"
          className={styles.askHeadAction}
          data-acp-ask-context=""
          onClick={() => onLocateContext(activeItem.id)}
        >
          {t('sessions.acpAskDockViewContext')}
        </button>}
        <button
          type="button"
          className={styles.askExpandButton}
          data-acp-ask-expand=""
          data-acp-ask-toggle=""
          aria-expanded="false"
          onClick={() => setMinimized(false)}
        >
          <Icon name="chevronDown" size={11} className={styles.askExpandChevron} />
          <span>{hasApprovals ? t('sessions.acpActionDockExpand', { defaultValue: '展开处理' }) : t('sessions.acpAskDockExpand')}</span>
        </button>
      </div>
    </section>;
  }

  const precedingAgentText = activeItem.kind === 'elicitation'
    ? findPrecedingAgentText(snapshot.timeline, activeItem.id, activeItem.subagent)
    : null;
  const activeDraft = activeItem.kind === 'elicitation' && activeItem.mode !== 'url'
    ? (drafts[activeId] ?? initialFormValues(activeItem.requestedSchema ?? { properties: {} }))
    : undefined;

  return <section
    ref={dockRef}
    className={styles.askDock}
    data-acp-ask-dock="expanded"
    data-acp-action-dock="expanded"
    data-action-kind={activeKind ?? undefined}
    data-ask-count={liveItems.length}
    data-active-request-id={activeId}
    aria-label={dockLabel}
    onKeyDown={handleDockKeyDown}
  >
    <div className={styles.askDockHead}>
      <div className={styles.askDockHeadLeft}>
        <span className={styles.askDockBadge}>
          <span className={styles.actionDockPulse} aria-hidden="true" />
          <Icon name={kindMeta.icon} size={12} />
          <span>{dockCountLabel}</span>
        </span>
        {hasApprovals && <span className={styles.actionKindPill} data-kind={activeKind ?? undefined}>{kindMeta.label}</span>}
        {subagentName && <span className={styles.askSourceTag} data-ask-source="subagent" title={sourceLabel}>
          {visibleControls(sourceLabel)}
        </span>}
      </div>
      <div className={styles.askDockHeadRight}>
        {liveItems.length > 1 && <div className={styles.askPager} role="group" aria-label={dockLabel}>
          <button
            type="button"
            className={styles.askIconAction}
            data-acp-ask-prev=""
            aria-label={t('sessions.acpAskDockPrev')}
            title={t('sessions.acpAskDockPrev')}
            onClick={() => selectByOffset(-1)}
          >
            <Icon name="chevronLeft" size={12} />
          </button>
          <span className={styles.askPagerIndex} data-acp-ask-index="">
            {t('sessions.acpAskDockIndex', { current: activeIndex + 1, total: liveItems.length })}
          </span>
          <button
            type="button"
            className={styles.askIconAction}
            data-acp-ask-next=""
            aria-label={t('sessions.acpAskDockNext')}
            title={t('sessions.acpAskDockNext')}
            onClick={() => selectByOffset(1)}
          >
            <Icon name="chevronRight" size={12} />
          </button>
        </div>}
        {onLocateContext && <button
          type="button"
          className={styles.askHeadAction}
          data-acp-ask-context=""
          onClick={() => onLocateContext(activeItem.id)}
        >
          <Icon name="arrowUpRight" size={11} />
          <span>{t('sessions.acpAskDockViewContext')}</span>
        </button>}
        <button
          type="button"
          className={styles.askIconAction}
          data-acp-ask-minimize=""
          aria-expanded="true"
          aria-label={t('sessions.acpAskDockMinimize')}
          title={t('sessions.acpAskDockMinimize')}
          onClick={() => setMinimized(true)}
        >
          <Icon name="chevronDown" size={13} />
        </button>
      </div>
    </div>

    {(batchPlan.hasBatchActions || batchRunning) && <div
      className={acpStyles.batchBar}
      role="group"
      aria-label={t('sessions.acpBatchApprovalLabel')}
      data-acp-batch-bar=""
      data-batch-count={batchPlan.eligibleCount}
      aria-busy={batchRunning || undefined}
    >
      <span className={acpStyles.batchSummary} data-acp-batch-summary="">
        <Icon name="shield" size={12} />
        <span>
          {batchRunning
            ? t('sessions.acpBatchRunning')
            : t('sessions.acpBatchApprovalSummary', { count: batchPlan.eligibleCount })}
        </span>
      </span>
      <div className={acpStyles.batchActions}>
        {batchPlan.canBatchAllow && <button
          type="button"
          className={`${acpStyles.action} ${acpStyles.batchButton}`}
          data-variant="primary"
          data-acp-batch-allow=""
          disabled={batchRunning || Boolean(busyKey)}
          onClick={() => void handleBatchApproval('allow')}
        >
          {t('sessions.acpBatchAllowOnce', { count: batchPlan.allowOnce.length })}
        </button>}
        {batchPlan.canBatchReject && <button
          type="button"
          className={`${acpStyles.action} ${acpStyles.batchButton}`}
          data-variant="quiet"
          data-acp-batch-reject=""
          disabled={batchRunning || Boolean(busyKey)}
          onClick={() => void handleBatchApproval('reject')}
        >
          {t('sessions.acpBatchRejectOnce', { count: batchPlan.rejectOnce.length })}
        </button>}
      </div>
    </div>}

    {liveItems.length > 1 && <div className={styles.askTabs} role="tablist" aria-label={dockLabel} onKeyDown={handleTabsKeyDown}>
      {liveItems.map((item, index) => {
        const id = requestIdOf(item);
        const selected = id === activeId;
        const itemKind = actionKindOf(item);
        const itemMeta = actionKindMeta(item, t);
        const tabSummary = summarizeDockItem(item, snapshot.directory, t, `${index + 1}`);
        const draft = drafts[id];
        const dirty = !!draft && Object.values(draft).some((val) => (Array.isArray(val) ? val.length > 0 : typeof val === 'string' ? val.trim().length > 0 : val === true));
        return <button
          key={id}
          ref={(node) => { tabRefs.current[index] = node; }}
          id={`${dockId}-tab-${index}`}
          type="button"
          role="tab"
          aria-selected={selected}
          aria-controls={`${dockId}-panel`}
          tabIndex={selected ? 0 : -1}
          className={styles.askTab}
          data-ask-tab={id}
          data-action-kind={itemKind}
          data-dirty={dirty || undefined}
          title={tabSummary}
          onClick={() => { setActiveRequestId(id); setExpiredNotice(''); }}
        >
          <span className={styles.askTabNum}>{index + 1}</span>
          <Icon name={itemMeta.icon} size={11} className={styles.askTabIcon} />
          {/* The selected request's text is the card below; its tab keeps only the
              number and kind in sight so the command is not read twice (D6). */}
          <span className={styles.askTabLabel} data-selected={selected || undefined}>{visibleControls(tabSummary)}</span>
          {dirty && <span className={styles.askTabDot} aria-hidden="true" />}
        </button>;
      })}
    </div>}

    {batchResult && <div
      className={acpStyles.batchResultInline}
      role="status"
      data-acp-batch-result=""
      data-has-issues={batchResult.result.expired > 0 || batchResult.result.failed > 0 ? 'true' : undefined}
      data-batch-succeeded={batchResult.result.succeeded}
      data-batch-expired={batchResult.result.expired}
      data-batch-failed={batchResult.result.failed}
    >
      <Icon name={batchResult.result.expired > 0 || batchResult.result.failed > 0 ? 'alert' : 'check'} size={12} />
      <span>{batchResult.summary}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => setBatchResult(null)}
      >
        <Icon name="close" size={10} />
      </button>
    </div>}

    {expiredNotice && <div className={styles.askExpiredInline} role="status" data-acp-ask-expired="">
      <Icon name="info" size={12} />
      <span>{expiredNotice}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => setExpiredNotice('')}
      >
        <Icon name="close" size={10} />
      </button>
    </div>}

    <div
      className={styles.askDockBody}
      data-acp-ask-body=""
      role={liveItems.length > 1 ? 'tabpanel' : undefined}
      id={liveItems.length > 1 ? `${dockId}-panel` : undefined}
      aria-labelledby={liveItems.length > 1 ? `${dockId}-tab-${activeIndex}` : undefined}
    >
      {activeItem.kind === 'elicitation' ? <AcpElicitationForm
        key={activeId}
        item={activeItem}
        toolName={toolName}
        answerable={activeAnswerable}
        docked
        precedingAgentText={precedingAgentText}
        draftValues={activeDraft}
        onDraftChange={(next) => setDrafts((current) => ({ ...current, [activeId]: next }))}
        onRespond={handleRespondElicitation}
        onRespondUrl={onRespondUrlElicitation ? handleRespondUrl : undefined}
        onOpenUrl={onOpenUrlElicitation}
      /> : activeItem.kind === 'access' ? <AcpAccessCard
        key={activeId}
        access={activeItem}
        toolName={toolName}
        answerable={activeAnswerable}
        busy={batchRunning || busyKey === activeId}
        directory={snapshot.directory}
        docked
        onAnswer={trackAnswerAccess}
      /> : activeItem.permission ? <AcpPermissionCard
        key={activeId}
        title={activeItem.title || activeItem.callId}
        itemId={activeItem.id}
        request={activeItem.permission}
        toolKind={activeItem.toolKind}
        locations={activeItem.locations}
        rawInput={activeItem.rawInput}
        content={activeItem.content}
        directory={snapshot.directory}
        busy={batchRunning || busyKey === activeId}
        docked
        onAnswer={trackAnswerPermission}
        onAllowAlways={onAllowAlways ? trackAllowAlways : undefined}
      /> : null}
    </div>
  </section>;
}

/** Backwards-compatible alias for `AcpActionDock`. Defaults `dockApprovals` to
 *  `Boolean(onAnswerAccess)` so callers that only pass AskUser handlers keep their
 *  original behavior until opted into unified approval docking. */
export function AcpAskUserDock(props: AcpAskUserDockProps) {
  return <AcpActionDock {...props} dockApprovals={props.dockApprovals ?? Boolean(props.onAnswerAccess)} />;
}
