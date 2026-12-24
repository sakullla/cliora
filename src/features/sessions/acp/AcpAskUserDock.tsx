import { confirmAction } from '../../../lib/confirm';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpPermissionCard, digitAnswers, digitShortcuts } from './AcpPermissionCard';
import { askUserCopy, formatBatchAskSummary } from './askUserCopy';
import {
  askRequestIdOf,
  buildAskUserSteps,
  computeAskUserProgress,
  countSubmittableRequests,
  partitionActionDockItems,
  resolveActiveStepKey,
  runBatchAskUserSubmit,
  shouldAutoAdvanceOnSingleSelect,
  validateAskUserSteps,
  type AskUserStep,
  type BatchAskUserResult,
} from './askUserModel';
import { fieldAllowsOther, fieldChoices, initialFormValues, normalizeElicitationCopy, type FormErrors, type FormValue } from './composerModel';
import { collectBatchablePermissions, runBatchApproval, type BatchApprovalResult } from './acpBatchApproval';
import { accessTitleKey, displayPath, isAskUserItem, pendingRequest, previewText, toolKindOf, toolKindView, visibleControls } from './acpView';
import acpStyles from './acp.module.css';
import styles from './acpComposer.module.css';

export type AcpAskUserItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>;
export type AcpActionDockItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' | 'access' }>;
export type AcpActionKind = 'permission' | 'access' | 'question' | 'elicitation';

export type AcpActionDockProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** Whether this conversation pane is currently visible/active (scopes window 1–9 shortcuts). */
  active?: boolean;
  /** Currently in-flight requestId for tool permissions or access approvals. */
  busyKey?: string;
  /**
   * When true, aggregates tool permissions and directory access approvals alongside
   * AskUser / Elicitation prompts in one unified bottom Action Dock.
   * Defaults to `true` on `AcpActionDock` and `Boolean(onAnswerAccess)` on `AcpAskUserDock`.
   */
  dockApprovals?: boolean;
  onAnswerPermission: (requestId: string, optionId: string | null, batch?: boolean) => void | Promise<void>;
  onRefreshSession?: () => Promise<AcpSessionSnapshot>;
  readCurrentSession?: () => AcpSessionSnapshot | undefined;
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
  return askRequestIdOf(item);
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
 * - AskUser single-question & batch Q&A (multi-field forms + concurrent pending questions)
 *   rendered in an adaptive large card (`max-height: min(62vh, 560px)`) with a top
 *   step-number progress bar, strict top-down reading hierarchy, draft preservation across
 *   minimize/step jumps, smooth single-choice advance, and unified serial batch submission (R9).
 * - Tool permissions & out-of-workspace access approvals stay cleanly separated when mixed
 *   with AskUser, preserving batch one-time approval (`acpBatchApproval.ts`), always-allow
 *   rule menu, and `1/2/3` approval shortcuts.
 * - `Esc` minimizes the dock and NEVER drops drafts or denies/cancels any pending request.
 */
export function AcpActionDock({
  snapshot,
  toolName,
  active = true,
  busyKey = '',
  dockApprovals = true,
  onAnswerPermission,
  onRefreshSession,
  readCurrentSession,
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
  const { t, i18n } = useTranslation();
  const uiCopy = askUserCopy(i18n.resolvedLanguage ?? i18n.language);

  const liveItems = useMemo(
    () => pendingActionDockItems(snapshot, {
      includeApprovals: dockApprovals,
      includeAccess: dockApprovals && !!onAnswerAccess,
    }),
    [snapshot, dockApprovals, onAnswerAccess],
  );
  const { askItems, approvalItems } = useMemo(() => partitionActionDockItems(liveItems), [liveItems]);
  const askSteps = useMemo(() => buildAskUserSteps(askItems, snapshot.timeline), [askItems, snapshot.timeline]);

  const liveIds = useMemo(() => liveItems.map(requestIdOf), [liveItems]);
  const liveIdKey = liveIds.join('\u0000');
  const askStepKeys = useMemo(() => askSteps.map((step) => step.stepKey).join('\u0000'), [askSteps]);
  const approvalIds = useMemo(() => approvalItems.map(requestIdOf), [approvalItems]);
  const approvalIdKey = approvalIds.join('\u0000');

  const [activeSection, setActiveSection] = useState<'ask' | 'approvals'>(() => (
    liveItems[0] && isAskUserItem(liveItems[0]) ? 'ask' : 'approvals'
  ));
  const [activeStepKey, setActiveStepKey] = useState<string | null>(() => askSteps[0]?.stepKey ?? null);
  const [activeApprovalId, setActiveApprovalId] = useState<string | null>(() => approvalIds[0] ?? null);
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
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [touchedFields, setTouchedFields] = useState<Record<string, Set<string>>>({});
  const [errorsByRequest, setErrorsByRequest] = useState<Record<string, FormErrors>>({});
  const [missingQuestionIds, setMissingQuestionIds] = useState<Set<string>>(() => new Set());
  const [missingBannerCount, setMissingBannerCount] = useState(0);
  const [expiredNotice, setExpiredNotice] = useState('');
  const [askSubmitError, setAskSubmitError] = useState('');
  const [askBatchRunning, setAskBatchRunning] = useState(false);
  const [askBatchResult, setAskBatchResult] = useState<{ summary: string; result: BatchAskUserResult } | null>(null);
  const [urlBusy, setUrlBusy] = useState('');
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
  const askBatchRunningRef = useRef(false);
  const prevLiveIdsRef = useRef<string[]>(liveIds);
  const prevAskIndexRef = useRef(0);
  const submittedRef = useRef(new Set<string>());
  const dockRef = useRef<HTMLElement | null>(null);
  const pendingStepFocusRef = useRef(false);
  // One id prefix per dock, so two split panes never claim the same tab/panel pair.
  const dockId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stepRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // A successful reply may arrive before the corresponding timeline update.
  // Keep that request locked independently of the dismissible batch summary.
  const [batchLocks, setBatchLocks] = useState<Map<string, 'succeeded' | 'unknown'>>(() => new Map());
  const batchPlan = useMemo(() => collectBatchablePermissions(
    approvalItems.filter(item => !batchLocks.has(requestIdOf(item))),
  ), [approvalItems, batchLocks]);

  async function locateBatchItem(id: string) {
    if (batchLocks.get(id) === 'unknown') {
      const fresh = await onRefreshSession?.().catch(() => null);
      if (!fresh) { setExpiredNotice(t('sessions.acpCheckDeliveryFailed')); return; }
      if (!fresh.pending.includes(id) || !mountedRef.current) return;
      setBatchLocks(current => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
    }
    setActiveSection('approvals');
    setActiveApprovalId(id);
    setExpiredNotice('');
  }

  // Sync active items, prune drafts only for requests that left liveIds, and detect async expiry.
  useEffect(() => {
    const prevIds = prevLiveIdsRef.current;
    prevLiveIdsRef.current = liveIds;
    const liveSet = new Set(liveIds);
    const removed = prevIds.filter((id) => !liveSet.has(id));

    if (removed.length > 0) {
      setBatchLocks(current => current.size ? new Map([...current].filter(([id]) => liveSet.has(id))) : current);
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
      setQuestionDrafts((current) => {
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
      setTouchedFields((current) => {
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
      setErrorsByRequest((current) => {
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
      setMissingQuestionIds((current) => {
        if (!current.size) return current;
        let changed = false;
        const next = new Set(current);
        for (const id of removed) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : current;
      });
      if (anyAsyncExpired && !batchRunningRef.current && !askBatchRunningRef.current) {
        setExpiredNotice(t('sessions.acpAskDockExpired'));
      }
    }

    if (prevIds.length === 0 && liveIds.length > 0) {
      // Fresh wave of pending actions opens expanded so the user sees it right away.
      setMinimized(false);
      setExpiredNotice('');
      setAskSubmitError('');
      setMissingBannerCount(0);
      setBatchResult(null);
      setAskBatchResult(null);
      setActiveSection(isAskUserItem(liveItems[0]) ? 'ask' : 'approvals');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveIdKey]);

  // Keep activeStepKey valid when steps arrive or expire.
  useEffect(() => {
    setActiveStepKey((current) => resolveActiveStepKey(askSteps, current, prevAskIndexRef.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askStepKeys]);

  // Preserve keyboard focus inside the AskUser card when step transitions unmount the previous step's controls.
  useEffect(() => {
    if (!pendingStepFocusRef.current || minimized) return;
    pendingStepFocusRef.current = false;
    const dock = dockRef.current;
    if (!dock) return;
    const target = dock.querySelector<HTMLElement>(
      '[data-acp-ask-body] [role="radio"][tabindex="0"]:not(:disabled), [data-acp-ask-body] [data-choice-value]:not(:disabled), [data-acp-ask-body] input:not(:disabled), [data-acp-ask-body] textarea:not(:disabled), [data-acp-ask-body] button:not(:disabled)',
    );
    target?.focus({ preventScroll: true });
  }, [activeStepKey, minimized]);

  // Keep activeApprovalId valid when approvals arrive or expire.
  useEffect(() => {
    setActiveApprovalId((current) => {
      if (current && approvalIds.includes(current)) return current;
      return approvalIds[0] ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalIdKey]);

  // Auto-dismiss standalone expiry toast after a short pause when no live items remain.
  useEffect(() => {
    if (!expiredNotice || liveIds.length > 0) return undefined;
    const timer = window.setTimeout(() => setExpiredNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [expiredNotice, liveIds.length]);

  // Auto-dismiss standalone batch completion summary when no live items remain.
  useEffect(() => {
    if ((!batchResult && !askBatchResult) || liveIds.length > 0) return undefined;
    const timer = window.setTimeout(() => {
      setBatchResult(null);
      setAskBatchResult(null);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [batchResult, askBatchResult, liveIds.length]);

  // External focus trigger: expands and focuses the requested live item or AskUser step.
  useEffect(() => {
    if (!focusNonce || !focusRequestId) return;
    const matchingStep = askSteps.find((step) => step.requestId === focusRequestId);
    if (matchingStep) {
      setActiveSection('ask');
      setActiveStepKey(matchingStep.stepKey);
      setMinimized(false);
      setExpiredNotice('');
      return;
    }
    if (approvalIds.includes(focusRequestId)) {
      setActiveSection('approvals');
      setActiveApprovalId(focusRequestId);
      setMinimized(false);
      setExpiredNotice('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequestId, focusNonce]);

  const hasAsk = askSteps.length > 0;
  const hasApprovals = approvalItems.length > 0;
  const hasMixedSections = hasAsk && hasApprovals;
  const effectiveSection: 'ask' | 'approvals' = hasAsk && (activeSection === 'ask' || !hasApprovals)
    ? 'ask'
    : 'approvals';

  // Keep activeSection synchronized whenever only one section remains so newly arriving
  // requests in the other section never hijack focus or misroute 1–9 shortcuts.
  useEffect(() => {
    if (hasAsk && !hasApprovals && activeSection !== 'ask') {
      setActiveSection('ask');
    } else if (!hasAsk && hasApprovals && activeSection !== 'approvals') {
      setActiveSection('approvals');
    }
  }, [hasAsk, hasApprovals, activeSection]);

  const activeAskIndex = askSteps.length
    ? Math.max(0, askSteps.findIndex((step) => step.stepKey === activeStepKey))
    : 0;
  prevAskIndexRef.current = activeAskIndex;
  const activeAskStep: AskUserStep | null = askSteps[activeAskIndex] ?? askSteps[0] ?? null;

  const activeApprovalIndex = approvalItems.length
    ? Math.max(0, approvalItems.findIndex((item) => requestIdOf(item) === activeApprovalId))
    : 0;
  const activeApprovalItem = approvalItems[activeApprovalIndex] ?? approvalItems[0] ?? null;

  const activeItem: AcpActionDockItem | null = effectiveSection === 'ask'
    ? (activeAskStep?.item ?? null)
    : activeApprovalItem;
  const activeId = activeItem ? requestIdOf(activeItem) : '';
  const activeKind = activeItem ? actionKindOf(activeItem) : null;
  const activeAnswerable = activeId ? !batchLocks.has(activeId) && acpCardAnswerable(snapshot, activeId) : false;

  const askProgress = useMemo(
    () => computeAskUserProgress(
      askSteps,
      activeAskStep?.stepKey ?? null,
      drafts,
      questionDrafts,
      errorsByRequest,
      missingQuestionIds,
      touchedFields,
    ),
    [askSteps, activeAskStep?.stepKey, drafts, questionDrafts, errorsByRequest, missingQuestionIds, touchedFields],
  );

  const submittableRequestCount = useMemo(() => countSubmittableRequests(askSteps), [askSteps]);
  const distinctAskRequestCount = useMemo(
    () => new Set(askSteps.map((step) => step.requestId)).size,
    [askSteps],
  );
  const isMultiAskStep = askSteps.length > 1;
  const isLastAskStep = askSteps.length <= 1 || activeAskIndex >= askSteps.length - 1;
  const isControlledQuestion = Boolean(
    activeAskStep?.kind === 'question'
    && (isMultiAskStep || Boolean(questionDrafts[activeAskStep.requestId])),
  );

  function clearFieldError(requestId: string, fieldName: string) {
    setErrorsByRequest((current) => {
      const reqErr = current[requestId];
      if (!reqErr || !reqErr[fieldName]) return current;
      const cleaned = { ...reqErr };
      delete cleaned[fieldName];
      const next = { ...current };
      if (Object.keys(cleaned).length === 0) delete next[requestId];
      else next[requestId] = cleaned;
      return next;
    });
    setMissingBannerCount(0);
    setAskSubmitError('');
  }

  function markFieldTouched(requestId: string, fieldName: string) {
    setTouchedFields((current) => {
      const existing = current[requestId];
      if (existing?.has(fieldName)) return current;
      const nextSet = new Set(existing);
      nextSet.add(fieldName);
      return { ...current, [requestId]: nextSet };
    });
  }

  function jumpToStepIndex(nextIndex: number, options?: { focusBody?: boolean }) {
    if (!askSteps.length) return;
    const clamped = Math.max(0, Math.min(askSteps.length - 1, nextIndex));
    if (options?.focusBody) {
      pendingStepFocusRef.current = true;
    }
    setActiveStepKey(askSteps[clamped].stepKey);
    setExpiredNotice('');
    setAskSubmitError('');
  }

  function advanceAskStep() {
    if (activeAskIndex < askSteps.length - 1) {
      jumpToStepIndex(activeAskIndex + 1, { focusBody: true });
    }
  }

  function handleFormSingleChoiceSelect(
    step: Extract<AskUserStep, { kind: 'form-field' }>,
    stepIndex: number,
    fieldName: string,
    choiceValue: string,
  ) {
    const schema = step.item.requestedSchema ?? { properties: {} };
    setDrafts((current) => {
      const prevValues = current[step.requestId] ?? initialFormValues(schema);
      return {
        ...current,
        [step.requestId]: { ...prevValues, [fieldName]: choiceValue },
      };
    });
    markFieldTouched(step.requestId, fieldName);
    clearFieldError(step.requestId, fieldName);
    if (shouldAutoAdvanceOnSingleSelect(step, stepIndex, askSteps.length)) {
      jumpToStepIndex(stepIndex + 1, { focusBody: true });
    }
  }

  function handleBatchQuestionSelect(
    step: Extract<AskUserStep, { kind: 'question' }>,
    stepIndex: number,
    optionId: string,
  ) {
    setQuestionDrafts((current) => ({ ...current, [step.requestId]: optionId }));
    setMissingQuestionIds((current) => {
      if (!current.has(step.requestId)) return current;
      const next = new Set(current);
      next.delete(step.requestId);
      return next;
    });
    setMissingBannerCount(0);
    setAskSubmitError('');
    if (shouldAutoAdvanceOnSingleSelect(step, stepIndex, askSteps.length)) {
      jumpToStepIndex(stepIndex + 1, { focusBody: true });
    }
  }

  function trackAnswerPermission(requestId: string, optionId: string | null) {
    if (batchLocks.has(requestId) || batchRunningRef.current || askBatchRunningRef.current) return;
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
    if (batchLocks.has(requestId) || batchRunningRef.current || !onAllowAlways) return Promise.resolve();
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
    const unknown = result.entries.filter(item => item.outcome === 'unknown').length;
    if (result.failed > unknown) parts.push(t('sessions.acpBatchResultFailed', { count: result.failed - unknown }));
    if (unknown) parts.push(t('sessions.acpBatchUnknown', { count: unknown }));
    if (!parts.length) parts.push(t('sessions.acpBatchResultSucceeded', { count: 0 }));
    return `${t('sessions.acpBatchResultPrefix')}${parts.join(' · ')}`;
  }

  function reviewRequest(current: AcpSessionSnapshot, id: string, option: string, mode: 'allow' | 'reject') {
    if (!acpCardAnswerable(current, id)) return null;
    const tool = current.timeline.find(item => item.kind === 'tool' && item.permission?.requestId === id);
    if (tool?.kind !== 'tool' || tool.permission?.userQuestion
      || !tool.permission?.options.some(item => item.optionId === option && item.kind === mode + '_once')) return null;
    const details = [tool.permission.subject, tool.permission.description, tool.rawInput,
      ...tool.locations.map(item => item.path + (item.line ? '#' + item.line : ''))].filter(Boolean);
    if (!details.length) return null;
    // The display deliberately omits the full diff. Freeze the actual protocol
    // values separately so edits to content, grants or target revoke consent.
    const key = JSON.stringify([tool, option, mode, current.id, current.toolId, current.nativeSessionId,
      current.directory, current.projectId, current.transport, current.connection?.generation, current.mode,
      current.permissionProfile, current.permissionProfileLocked, current.autoApprove, current.grants]);
    return { key, line: visibleControls([tool.title || tool.callId, t(toolKindView(toolKindOf(tool)).key), ...details].join('\n')) };
  }

  async function handleBatchApproval(mode: 'allow' | 'reject') {
    if (batchRunningRef.current || shortcutCtxRef.current.busyKey) return;
    const plan = mode === 'allow' ? batchPlan.allowOnce : batchPlan.rejectOnce;
    if (plan.length < 2) return;
    const zh = i18n.language.startsWith('zh');
    const reviews = plan.map(item => reviewRequest(snapshot, item.requestId, item.optionId, mode));
    if (reviews.some(review => !review)) {
      setExpiredNotice(zh ? '部分请求缺少目标信息，请逐项核对。' : 'Some targets are missing. Review each request separately.');
      return;
    }
    const current = () => mountedRef.current && snapshotRef.current.id === snapshot.id && !shortcutCtxRef.current.busyKey
      && snapshotRef.current.directory === snapshot.directory && snapshotRef.current.projectId === snapshot.projectId
      && snapshotRef.current.nativeSessionId === snapshot.nativeSessionId && snapshotRef.current.transport?.generation === snapshot.transport?.generation;
    const valid = (index: number) => {
      const latest = readCurrentSession ? readCurrentSession() : snapshotRef.current;
      return !!latest && current() && reviews[index]?.key ===
        reviewRequest(latest, plan[index].requestId, plan[index].optionId, mode)?.key;
    };
    const label = t(mode === 'allow' ? 'sessions.acpBatchAllowOnce' : 'sessions.acpBatchRejectOnce', { count: plan.length });
    const target = [snapshot.transport?.host, snapshot.directory].filter(Boolean).join(' · ');
    if (!await confirmAction([visibleControls(target), ...reviews.map((review, i) => (i + 1) + '. ' + review?.line)].join('\n\n'), current,
      { title: t('sessions.acpBatchApprovalLabel'), confirmLabel: label })) return;
    if (!plan.every((_, i) => valid(i))) {
      setExpiredNotice(zh ? '请求已变化，请重新核对。' : 'Requests changed. Review again.');
      return;
    }
    batchRunningRef.current = true;
    setBatchRunning(true);
    setExpiredNotice('');
    setBatchResult(null);
    try {
      const result = await runBatchApproval(plan, {
        isStillPending: (requestId) => {
          const index = plan.findIndex(item => item.requestId === requestId);
          return index >= 0 && valid(index);
        },
        isCancelled: () => !mountedRef.current,
        onBeforeSubmit: (requestId) => { submittedRef.current.add(requestId); },
        onSubmitFailed: (requestId) => { submittedRef.current.delete(requestId); },
        answer: (requestId, optionId) => shortcutCtxRef.current.onAnswerPermission(requestId, optionId, true),
      });
      if (mountedRef.current) {
        setExpiredNotice('');
        const live = new Set(snapshotRef.current.pending);
        setBatchLocks(current => {
          const next = new Map(current);
          for (const { requestId, outcome } of result.entries) {
            if (live.has(requestId) && (outcome === 'succeeded' || outcome === 'unknown')) next.set(requestId, outcome);
          }
          return next;
        });
        setBatchResult({ summary: formatBatchResultSummary(result), result });
      }
    } finally {
      batchRunningRef.current = false;
      if (mountedRef.current) {
        setBatchRunning(false);
      }
    }
  }

  async function handleRespondElicitation(
    requestId: string,
    action: ElicitationAction,
    content: Record<string, unknown> | null,
  ) {
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    setAskSubmitError('');
    try {
      await onRespondElicitation(requestId, action, content);
    } catch (error) {
      submittedRef.current.delete(requestId);
      throw error;
    }
  }

  async function handleRespondUrl(requestId: string, action: ElicitationAction) {
    if (!onRespondUrlElicitation || urlBusy) return;
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    setAskSubmitError('');
    setUrlBusy(action);
    try {
      await onRespondUrlElicitation(requestId, action);
    } catch (error) {
      submittedRef.current.delete(requestId);
      if (mountedRef.current) {
        setAskSubmitError(String((error as { message?: string })?.message ?? error));
      }
    } finally {
      if (mountedRef.current) setUrlBusy('');
    }
  }

  async function handleReopenUrl(elicitationId: string) {
    if (!onOpenUrlElicitation || urlBusy) return;
    setAskSubmitError('');
    setUrlBusy('open');
    try {
      await onOpenUrlElicitation(elicitationId);
    } catch (error) {
      if (mountedRef.current) {
        setAskSubmitError(String((error as { message?: string })?.message ?? error));
      }
    } finally {
      if (mountedRef.current) setUrlBusy('');
    }
  }

  async function handleSubmitAskSteps(override?: { requestId: string; values: Record<string, FormValue> }) {
    if (askBatchRunningRef.current || batchRunningRef.current) return;
    const effectiveDrafts = override
      ? { ...drafts, [override.requestId]: override.values }
      : drafts;
    const validation = validateAskUserSteps(askSteps, effectiveDrafts, questionDrafts);

    setErrorsByRequest(validation.errorsByRequest);
    setMissingQuestionIds(new Set(validation.missingQuestionIds));
    setMissingBannerCount(validation.missingStepCount);
    setAskSubmitError('');
    setExpiredNotice('');

    if (!validation.valid) {
      if (validation.firstMissingStepKey) {
        pendingStepFocusRef.current = true;
        setActiveStepKey(validation.firstMissingStepKey);
      }
      return;
    }

    askBatchRunningRef.current = true;
    setAskBatchRunning(true);
    setAskBatchResult(null);
    try {
      const result = await runBatchAskUserSubmit(validation.plan, {
        isStillPending: (requestId) => snapshotRef.current.pending.includes(requestId),
        isCancelled: () => !mountedRef.current,
        onBeforeSubmit: (requestId) => { submittedRef.current.add(requestId); },
        onSubmitFailed: (requestId) => { submittedRef.current.delete(requestId); },
        respondElicitation: (requestId, action, content) => onRespondElicitation(requestId, action, content),
        answerQuestion: (requestId, optionId) => onAnswerPermission(requestId, optionId),
      });
      if (!mountedRef.current) return;

      if (validation.plan.length > 1 || result.expired > 0) {
        const summary = formatBatchAskSummary(uiCopy, result);
        setAskBatchResult({ summary, result });
      }
      if (result.failed === 1 && validation.plan.length === 1 && result.failedErrors[0]) {
        setAskSubmitError(result.failedErrors[0]);
      }
      if (result.failedIds.length > 0) {
        const firstFailedStep = askSteps.find((step) => step.requestId === result.failedIds[0]);
        if (firstFailedStep) setActiveStepKey(firstFailedStep.stepKey);
      }
    } finally {
      askBatchRunningRef.current = false;
      if (mountedRef.current) {
        setAskBatchRunning(false);
      }
    }
  }

  async function handleSkipActiveAskStep() {
    if (!activeAskStep || askBatchRunningRef.current || batchRunningRef.current) return;
    if (activeAskStep.kind === 'url') {
      await handleRespondUrl(activeAskStep.requestId, 'decline');
      return;
    }
    if (activeAskStep.kind === 'question') {
      trackAnswerPermission(activeAskStep.requestId, null);
      return;
    }
    askBatchRunningRef.current = true;
    setAskBatchRunning(true);
    setAskSubmitError('');
    try {
      await handleRespondElicitation(activeAskStep.requestId, 'cancel', null);
    } catch (error) {
      if (mountedRef.current) {
        setAskSubmitError(String((error as { message?: string })?.message ?? error));
      }
    } finally {
      askBatchRunningRef.current = false;
      if (mountedRef.current) setAskBatchRunning(false);
    }
  }

  const shortcutCtxRef = useRef({
    effectiveSection,
    activeItem,
    activeId,
    activeKind,
    activeAnswerable,
    activeAskStep,
    activeAskIndex,
    askStepsLength: askSteps.length,
    isMultiAskStep,
    isControlledQuestion,
    busyKey,
    drafts,
    onAnswerPermission,
    onAnswerAccess,
    handleFormSingleChoiceSelect,
    handleBatchQuestionSelect,
    markFieldTouched,
    clearFieldError,
  });
  shortcutCtxRef.current = {
    effectiveSection,
    activeItem,
    activeId,
    activeKind,
    activeAnswerable,
    activeAskStep,
    activeAskIndex,
    askStepsLength: askSteps.length,
    isMultiAskStep,
    isControlledQuestion,
    busyKey,
    drafts,
    onAnswerPermission,
    onAnswerAccess,
    handleFormSingleChoiceSelect,
    handleBatchQuestionSelect,
    markFieldTouched,
    clearFieldError,
  };

  // Scoped 1–9 keyboard shortcuts when focus is outside inputs/dialogs while
  // this pane's Action Dock is expanded:
  // - Ordinary permissions: immediate for one-off choices; focus-only for lasting choices.
  // - Access cards: 1 once, 2 deny.
  // - AskUser elicitation single-choice & multi-choice, and userQuestion single/batch.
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

      const ctx = shortcutCtxRef.current;
      if (batchRunningRef.current || askBatchRunningRef.current) return;
      if (!ctx.activeItem || !ctx.activeId || !ctx.activeAnswerable) return;
      if (ctx.busyKey && ctx.busyKey === ctx.activeId) return;

      const digit = Number(event.key);

      if (ctx.effectiveSection === 'approvals') {
        if (ctx.activeKind === 'permission' && ctx.activeItem.kind === 'tool' && ctx.activeItem.permission && !ctx.activeItem.permission.userQuestion) {
          const digits = digitShortcuts(ctx.activeItem.permission.options);
          const index = digits.indexOf(digit);
          if (index < 0) return;
          event.preventDefault();
          // A lasting choice ("always") is only reached by its digit; Enter confirms it.
          if (!digitAnswers(ctx.activeItem.permission.options[index])) {
            dock.querySelector<HTMLButtonElement>(`[data-card="permission"] [data-shortcut="${digit}"]`)?.focus();
            return;
          }
          trackAnswerPermission(ctx.activeItem.permission.requestId, ctx.activeItem.permission.options[index].optionId);
          return;
        }
        if (ctx.activeKind === 'access' && ctx.activeItem.kind === 'access' && ctx.activeItem.requestId && ctx.onAnswerAccess) {
          const byUser = ctx.activeItem.userPath != null;
          if (digit === 1) {
            event.preventDefault();
            trackAnswerAccess(ctx.activeItem.requestId, 'once');
          } else if (!byUser && digit === 2) {
            // Lasting session grant: focus only so Enter remains the deliberate confirmation.
            event.preventDefault();
            dock.querySelector<HTMLButtonElement>('[data-card="access"] [data-shortcut="2"]')?.focus();
          } else if ((byUser && digit === 2) || (!byUser && digit === 3)) {
            event.preventDefault();
            trackAnswerAccess(ctx.activeItem.requestId, 'deny');
          }
        }
        return;
      }

      // AskUser section shortcuts (1–9)
      const step = ctx.activeAskStep;
      if (!step) return;
      if (step.kind === 'form-field' && step.primaryField) {
        if (step.primaryField.inputKind === 'single') {
          const choices = fieldChoices(step.primaryField.field);
          const allowsOther = fieldAllowsOther(step.primaryField.field).allowed;
          const index = digit - 1;
          if (allowsOther && index === choices.length) {
            event.preventDefault();
            dock.querySelector<HTMLButtonElement>('[data-choice-mode="single"] [data-choice-other]')?.click();
            return;
          }
          if (index < 0 || index >= choices.length) return;
          event.preventDefault();
          const radios = dock.querySelectorAll<HTMLButtonElement>('[data-choice-mode="single"] [role="radio"]');
          if (radios[index] && !radios[index].disabled) {
            radios[index].click();
            if (!shouldAutoAdvanceOnSingleSelect(step, ctx.activeAskIndex, ctx.askStepsLength)) {
              radios[index].focus();
            }
            return;
          }
          ctx.handleFormSingleChoiceSelect(step, ctx.activeAskIndex, step.primaryField.name, choices[index].value);
          if (!shouldAutoAdvanceOnSingleSelect(step, ctx.activeAskIndex, ctx.askStepsLength)) {
            radios[index]?.focus();
          }
          return;
        }
        if (step.primaryField.inputKind === 'multi') {
          const choices = fieldChoices(step.primaryField.field.items ?? {});
          const allowsOther = fieldAllowsOther(step.primaryField.field.items).allowed;
          const index = digit - 1;
          if (allowsOther && index === choices.length) {
            event.preventDefault();
            dock.querySelector<HTMLInputElement>('[data-choice-mode="multi"] [data-choice-other] input[type="checkbox"]')?.click();
            return;
          }
          if (index < 0 || index >= choices.length) return;
          event.preventDefault();
          const checkboxes = dock.querySelectorAll<HTMLInputElement>('[data-choice-mode="multi"] [data-choice-value] input[type="checkbox"]');
          if (checkboxes[index] && !checkboxes[index].disabled) {
            checkboxes[index].click();
            return;
          }
          const fieldName = step.primaryField.name;
          const choiceValue = choices[index].value;
          const schema = step.item.requestedSchema ?? { properties: {} };
          setDrafts((current) => {
            const prevValues = current[step.requestId] ?? initialFormValues(schema);
            const list = Array.isArray(prevValues[fieldName]) ? (prevValues[fieldName] as string[]) : [];
            const nextList = list.includes(choiceValue)
              ? list.filter((entry) => entry !== choiceValue)
              : [...list, choiceValue];
            return {
              ...current,
              [step.requestId]: { ...prevValues, [fieldName]: nextList },
            };
          });
          ctx.markFieldTouched(step.requestId, fieldName);
          ctx.clearFieldError(step.requestId, fieldName);
          return;
        }
      }

      if (step.kind === 'question') {
        const options = step.item.permission.options;
        const index = digit - 1;
        if (index < 0 || index >= options.length) return;
        event.preventDefault();
        if (ctx.isControlledQuestion) {
          ctx.handleBatchQuestionSelect(step, ctx.activeAskIndex, options[index].optionId);
          if (!shouldAutoAdvanceOnSingleSelect(step, ctx.activeAskIndex, ctx.askStepsLength)) {
            const optionBtn = dock.querySelectorAll<HTMLButtonElement>('[data-choice-mode="question"] [data-choice-value]')[index];
            optionBtn?.focus();
          }
          return;
        }
        // Single userQuestion: digit selects & focuses the option; Enter submits it.
        const optionBtn = dock.querySelectorAll<HTMLButtonElement>('[data-choice-mode="question"] [data-choice-value]')[index];
        optionBtn?.focus();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [active, minimized, liveItems.length]);

  const pendingToggleFocusRef = useRef<'minimize' | 'expand' | null>(null);
  function toggleMinimized(next: boolean) {
    pendingToggleFocusRef.current = next ? 'minimize' : 'expand';
    setMinimized(next);
  }
  useEffect(() => {
    const mode = pendingToggleFocusRef.current;
    if (!mode) return;
    pendingToggleFocusRef.current = null;
    const frame = requestAnimationFrame(() => {
      const dock = dockRef.current;
      if (!dock) return;
      if (mode === 'minimize') {
        dock.querySelector<HTMLButtonElement>('[data-acp-ask-expand]')?.focus({ preventScroll: true });
      } else {
        const body = dock.querySelector<HTMLElement>('[data-acp-ask-body]') ?? dock;
        body.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled), select:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [minimized]);

  if (!liveItems.length || !activeItem) {
    if (askBatchResult) {
      const hasIssues = askBatchResult.result.expired > 0 || askBatchResult.result.failed > 0;
      return <div
        className={acpStyles.batchResultBanner}
        role="status"
        data-acp-ask-batch-result=""
        data-has-issues={hasIssues ? 'true' : undefined}
        data-batch-succeeded={askBatchResult.result.succeeded}
        data-batch-expired={askBatchResult.result.expired}
        data-batch-failed={askBatchResult.result.failed}
      >
        <Icon name={hasIssues ? 'alert' : 'check'} size={12} />
        <span>{askBatchResult.summary}</span>
        <button
          type="button"
          className={styles.trayRemove}
          aria-label={t('sessions.acpNoticeDismiss')}
          title={t('sessions.acpNoticeDismiss')}
          onClick={() => setAskBatchResult(null)}
        >
          <Icon name="close" size={10} />
        </button>
      </div>;
    }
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

  const dockLabel = hasApprovals && effectiveSection === 'approvals'
    ? t('sessions.acpActionDockLabel', { defaultValue: '待处理行动' })
    : t('sessions.acpAskDockLabel');
  const dockCountLabel = effectiveSection === 'ask'
    ? (isMultiAskStep
      ? t('sessions.acpAskDockCount', { count: askSteps.length })
      : t('sessions.acpAskDockLabel'))
    : (hasApprovals
      ? t('sessions.acpActionDockCount', { count: approvalItems.length, defaultValue: '待处理（{{count}}）' })
      : t('sessions.acpAskDockCount', { count: liveItems.length }));

  const kindMeta = actionKindMeta(activeItem, t);
  const activeSummary = effectiveSection === 'ask' && activeAskStep?.title
    ? previewText(activeAskStep.title) || summarizeDockItem(activeItem, snapshot.directory, t, dockLabel)
    : summarizeDockItem(activeItem, snapshot.directory, t, dockLabel);
  const subagentName = subagentDisplayName(snapshot.timeline, activeItem.subagent);
  const sourceLabel = subagentName
    ? t('sessions.acpAskDockFromSubagent', { name: subagentName })
    : t('sessions.acpAskDockFromMain');

  function selectApprovalByOffset(delta: number) {
    if (approvalItems.length < 2) return;
    const next = (activeApprovalIndex + delta + approvalItems.length) % approvalItems.length;
    setActiveApprovalId(requestIdOf(approvalItems[next]));
    setExpiredNotice('');
  }

  function handleApprovalTabsKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (approvalItems.length < 2) return;
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (activeApprovalIndex + 1) % approvalItems.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (activeApprovalIndex - 1 + approvalItems.length) % approvalItems.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = approvalItems.length - 1;
    if (next < 0) return;
    event.preventDefault();
    setActiveApprovalId(requestIdOf(approvalItems[next]));
    setExpiredNotice('');
    tabRefs.current[next]?.focus();
  }

  function handleStepBarKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (askSteps.length < 2) return;
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (activeAskIndex + 1) % askSteps.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (activeAskIndex - 1 + askSteps.length) % askSteps.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = askSteps.length - 1;
    if (next < 0) return;
    event.preventDefault();
    jumpToStepIndex(next);
    stepRefs.current[next]?.focus();
  }

  function handleDockKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      toggleMinimized(true);
      return;
    }
    if (
      effectiveSection === 'ask'
      && event.key === 'Enter'
      && (event.ctrlKey || event.metaKey)
      && activeAskStep
      && activeAskStep.kind !== 'url'
    ) {
      event.preventDefault();
      void handleSubmitAskSteps();
    }
  }

  if (minimized) {
    const minBadgeText = effectiveSection === 'ask' && isMultiAskStep
      ? uiCopy.minimizedProgress(askProgress.answered, askProgress.total)
      : (hasApprovals && effectiveSection === 'approvals'
        ? t('sessions.acpActionDockCount', { count: liveItems.length, defaultValue: '待处理（{{count}}）' })
        : dockCountLabel);
    return <section
      ref={dockRef}
      className={styles.askDockMinimized}
      data-acp-ask-dock="minimized"
      data-acp-action-dock="minimized"
      data-ask-surface={effectiveSection === 'ask' ? 'ask' : 'approval'}
      data-action-kind={activeKind ?? undefined}
      data-ask-count={liveItems.length}
      data-active-request-id={activeId}
      aria-label={dockLabel}
    >
      <span className={styles.askMinBadge}>
        <Icon name={kindMeta.icon} size={12} />
        <span>{minBadgeText}</span>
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
          onClick={() => toggleMinimized(false)}
        >
          <Icon name="chevronDown" size={11} className={styles.askExpandChevron} />
          <span>{hasApprovals && effectiveSection === 'approvals' ? t('sessions.acpActionDockExpand', { defaultValue: '展开处理' }) : t('sessions.acpAskDockExpand')}</span>
        </button>
      </div>
    </section>;
  }

  const activeFormId = `${dockId}-ask-form`;
  const activeFormDraft = activeAskStep?.kind === 'form-field'
    ? (drafts[activeAskStep.requestId] ?? initialFormValues(activeAskStep.item.requestedSchema ?? { properties: {} }))
    : undefined;
  const askBusy = askBatchRunning || batchRunning || Boolean(urlBusy) || (Boolean(busyKey) && busyKey === activeId);
  const askShortcutHint = activeAskStep?.kind === 'question'
    ? (isMultiAskStep ? uiCopy.shortcutQuestionBatch : uiCopy.shortcutQuestionSingle)
    : isMultiAskStep
      ? uiCopy.shortcutMultiStep
      : activeAskStep?.kind === 'form-field' && activeAskStep.primaryField && (activeAskStep.primaryField.inputKind === 'single' || activeAskStep.primaryField.inputKind === 'multi')
        ? uiCopy.shortcutSingleChoice
        : uiCopy.shortcutSingleForm;

  const submitButtonLabel = askBatchRunning
    ? uiCopy.submitting
    : (submittableRequestCount > 1 ? uiCopy.submitAll(submittableRequestCount) : uiCopy.submitSingle);
  const skipButtonLabel = distinctAskRequestCount > 1 ? uiCopy.skipCurrent : uiCopy.skipCancel;

  return <section
    ref={dockRef}
    className={styles.askDock}
    data-acp-ask-dock="expanded"
    data-acp-action-dock="expanded"
    data-ask-surface={effectiveSection === 'ask' ? 'ask' : 'approval'}
    data-action-kind={activeKind ?? undefined}
    data-ask-count={liveItems.length}
    data-ask-step-count={effectiveSection === 'ask' ? askSteps.length : undefined}
    data-ask-step-index={effectiveSection === 'ask' ? activeAskIndex : undefined}
    data-active-request-id={activeId}
    aria-label={dockLabel}
    onKeyDown={handleDockKeyDown}
  >
    {/* Fixed Header */}
    <div className={styles.askDockHead}>
      <div className={styles.askDockHeadLeft}>
        <span className={styles.askDockBadge}>
          <span className={styles.actionDockPulse} aria-hidden="true" />
          <Icon name={kindMeta.icon} size={12} />
          <span>{dockCountLabel}</span>
        </span>
        {effectiveSection === 'approvals' && hasApprovals && (
          <span className={styles.actionKindPill} data-kind={activeKind ?? undefined}>{kindMeta.label}</span>
        )}
        {hasMixedSections && <div className={styles.askSectionSwitch} role="group" aria-label={uiCopy.sectionSwitcherLabel} data-acp-dock-sections="">
          <button
            type="button"
            className={styles.askSectionBtn}
            data-dock-section="ask"
            aria-pressed={effectiveSection === 'ask'}
            onClick={() => { setActiveSection('ask'); setExpiredNotice(''); }}
          >
            <span>{uiCopy.sectionAsk}</span>
            <span className={styles.askSectionCount}>{askSteps.length}</span>
          </button>
          <button
            type="button"
            className={styles.askSectionBtn}
            data-dock-section="approvals"
            aria-pressed={effectiveSection === 'approvals'}
            onClick={() => { setActiveSection('approvals'); setExpiredNotice(''); }}
          >
            <span>{uiCopy.sectionApprovals}</span>
            <span className={styles.askSectionCount}>{approvalItems.length}</span>
          </button>
        </div>}
        {subagentName && <span className={styles.askSourceTag} data-ask-source="subagent" title={sourceLabel}>
          {visibleControls(sourceLabel)}
        </span>}
      </div>
      <div className={styles.askDockHeadRight}>
        {effectiveSection === 'approvals' && approvalItems.length > 1 && <div className={styles.askPager} role="group" aria-label={dockLabel}>
          <button
            type="button"
            className={styles.askIconAction}
            data-acp-ask-prev=""
            aria-label={t('sessions.acpAskDockPrev')}
            title={t('sessions.acpAskDockPrev')}
            onClick={() => selectApprovalByOffset(-1)}
          >
            <Icon name="chevronLeft" size={12} />
          </button>
          <span className={styles.askPagerIndex} data-acp-ask-index="">
            {t('sessions.acpAskDockIndex', { current: activeApprovalIndex + 1, total: approvalItems.length })}
          </span>
          <button
            type="button"
            className={styles.askIconAction}
            data-acp-ask-next=""
            aria-label={t('sessions.acpAskDockNext')}
            title={t('sessions.acpAskDockNext')}
            onClick={() => selectApprovalByOffset(1)}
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
          onClick={() => toggleMinimized(true)}
        >
          <Icon name="chevronDown" size={13} />
        </button>
      </div>
    </div>

    {/* AskUser Multi-Step Numbered Progress Bar (Fixed) */}
    {effectiveSection === 'ask' && isMultiAskStep && <div
      className={styles.askStepBar}
      data-acp-ask-progress-bar=""
      role="tablist"
      aria-label={uiCopy.progressBarLabel}
      onKeyDown={handleStepBarKeyDown}
    >
      <span
        className={styles.askStepProgressText}
        data-acp-ask-progress=""
        data-answered={askProgress.answered}
        data-total={askProgress.total}
      >
        {uiCopy.progressCount(askProgress.answered, askProgress.total)}
      </span>
      <div className={styles.askStepChips}>
        {askSteps.map((step, index) => {
          const status = askProgress.steps[index];
          const statusText = status.missing
            ? uiCopy.statusMissing
            : status.answered
              ? uiCopy.statusAnswered
              : status.current
                ? uiCopy.statusCurrent
                : uiCopy.statusUnanswered;
          const label = previewText(step.title || uiCopy.emptyStepFallbackTitle);
          return <button
            key={step.stepKey}
            ref={(node) => { stepRefs.current[index] = node; }}
            id={`${dockId}-step-${index}`}
            type="button"
            role="tab"
            aria-selected={status.current}
            aria-current={status.current ? 'step' : undefined}
            aria-controls={`${dockId}-ask-panel`}
            aria-label={uiCopy.stepAria(index, askSteps.length, label, statusText)}
            tabIndex={status.current ? 0 : -1}
            className={styles.askStepChip}
            data-ask-step={index}
            data-step-key={step.stepKey}
            data-step-request-id={step.requestId}
            data-step-state={status.state}
            data-current={status.current ? 'true' : undefined}
            title={`${index + 1}. ${label} (${statusText})`}
            onClick={() => jumpToStepIndex(index)}
          >
            <span className={styles.askStepNum}>{index + 1}</span>
            {status.state === 'answered' && <Icon name="check" size={10} className={styles.askStepMark} />}
            {status.state === 'missing' && <span className={styles.askStepAlert} aria-hidden="true">!</span>}
          </button>;
        })}
      </div>
    </div>}

    {/* Ordinary Tool Permission Batch Approval Bar */}
    {effectiveSection === 'approvals' && (batchPlan.hasBatchActions || batchRunning) && <div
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
          data-variant="secondary"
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

    {/* Approval Item Tabs (when > 1 approval items) */}
    {effectiveSection === 'approvals' && approvalItems.length > 1 && <div className={styles.askTabs} role="tablist" aria-label={dockLabel} onKeyDown={handleApprovalTabsKeyDown}>
      {approvalItems.map((item, index) => {
        const id = requestIdOf(item);
        const selected = id === activeId;
        const itemKind = actionKindOf(item);
        const itemMeta = actionKindMeta(item, t);
        const tabSummary = summarizeDockItem(item, snapshot.directory, t, `${index + 1}`);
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
          title={tabSummary}
          onClick={() => { setActiveApprovalId(id); setExpiredNotice(''); }}
        >
          <span className={styles.askTabNum}>{index + 1}</span>
          <Icon name={itemMeta.icon} size={11} className={styles.askTabIcon} />
          <span className={styles.askTabLabel} data-selected={selected || undefined}>{visibleControls(tabSummary)}</span>
        </button>;
      })}
    </div>}

    {/* Inline Status / Validation / Batch Result Banners */}
    {effectiveSection === 'ask' && missingBannerCount > 0 && <div className={styles.askMissingBanner} role="alert" data-acp-ask-missing="">
      <Icon name="alert" size={12} />
      <span>{uiCopy.missingRequiredBanner(missingBannerCount)}</span>
    </div>}

    {effectiveSection === 'ask' && askSubmitError && <div className={styles.askMissingBanner} role="alert" data-acp-ask-error="">
      <Icon name="alert" size={12} />
      <span>{askSubmitError}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => setAskSubmitError('')}
      >
        <Icon name="close" size={10} />
      </button>
    </div>}

    {askBatchResult && <div
      className={acpStyles.batchResultInline}
      role="status"
      data-acp-ask-batch-result=""
      data-has-issues={askBatchResult.result.expired > 0 || askBatchResult.result.failed > 0 ? 'true' : undefined}
      data-batch-succeeded={askBatchResult.result.succeeded}
      data-batch-expired={askBatchResult.result.expired}
      data-batch-failed={askBatchResult.result.failed}
    >
      <Icon name={askBatchResult.result.expired > 0 || askBatchResult.result.failed > 0 ? 'alert' : 'check'} size={12} />
      <span>{askBatchResult.summary}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => setAskBatchResult(null)}
      >
        <Icon name="close" size={10} />
      </button>
    </div>}

    {batchLocks.get(activeId) === 'unknown' && !batchResult?.result.entries.some(item => item.requestId === activeId) && <div
      className={acpStyles.batchResultInline} role="status">
      <span>{t('sessions.acpBatchCheckItem')}</span>
      <button type="button" className={acpStyles.linkAction} data-acp-batch-locate={activeId}
        onClick={() => void locateBatchItem(activeId)}>{t('sessions.acpBatchInspect')}</button>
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
      <span>
        {batchResult.summary}
        {batchResult.result.entries.filter(item => item.outcome !== 'succeeded').map(item => {
          const pending = approvalIds.includes(item.requestId);
          const unknown = item.outcome === 'unknown';
          const label = t(!pending || item.outcome === 'expired' ? 'sessions.acpBatchExpiredItem'
            : unknown ? 'sessions.acpBatchCheckItem'
            : item.reason === 'denied' ? 'sessions.acpBatchDenied'
            : item.reason === 'busy' ? 'sessions.acpBatchBusy'
            : item.reason === 'expired' ? 'sessions.acpBatchExpiredItem' : 'sessions.acpBatchFailedItem');
          return <span key={item.requestId} className={acpStyles.batchIssue}>
            <span>{visibleControls(item.title)} · {label}</span>
            {pending && item.outcome !== 'expired' && <button type="button" className={acpStyles.linkAction}
              data-acp-batch-locate={item.requestId}
              onClick={() => void locateBatchItem(item.requestId)}>{t('sessions.acpBatchInspect')}</button>}
          </span>;
        })}
      </span>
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

    {/* Adaptive Scrollable Body */}
    <div
      className={styles.askDockBody}
      data-acp-ask-body=""
      data-ask-surface={effectiveSection === 'ask' ? 'ask' : 'approval'}
      role={effectiveSection === 'ask'
        ? (isMultiAskStep ? 'tabpanel' : undefined)
        : (approvalItems.length > 1 ? 'tabpanel' : undefined)}
      id={effectiveSection === 'ask'
        ? (isMultiAskStep ? `${dockId}-ask-panel` : undefined)
        : (approvalItems.length > 1 ? `${dockId}-panel` : undefined)}
      aria-labelledby={effectiveSection === 'ask'
        ? (isMultiAskStep ? `${dockId}-step-${activeAskIndex}` : undefined)
        : (approvalItems.length > 1 ? `${dockId}-tab-${activeApprovalIndex}` : undefined)}
    >
      {effectiveSection === 'ask' && activeAskStep ? (
        activeAskStep.kind === 'form-field' ? <AcpElicitationForm
          key={activeAskStep.stepKey}
          item={activeAskStep.item}
          toolName={toolName}
          answerable={activeAnswerable}
          docked
          hideFooter
          formId={activeFormId}
          step={activeAskStep}
          isMultiStep={isMultiAskStep}
          isLastStep={isLastAskStep}
          externalBusy={askBusy}
          draftValues={activeFormDraft}
          externalErrors={errorsByRequest[activeAskStep.requestId] ?? {}}
          onDraftChange={(next) => setDrafts((current) => ({ ...current, [activeAskStep.requestId]: next }))}
          onClearFieldError={(fieldName) => clearFieldError(activeAskStep.requestId, fieldName)}
          onFieldTouched={(fieldName) => markFieldTouched(activeAskStep.requestId, fieldName)}
          onSingleChoiceSelect={(fieldName, choiceValue) => {
            handleFormSingleChoiceSelect(activeAskStep, activeAskIndex, fieldName, choiceValue);
          }}
          onAdvanceStep={advanceAskStep}
          onSubmitRequest={(overrideValues) => handleSubmitAskSteps(
            overrideValues ? { requestId: activeAskStep.requestId, values: overrideValues } : undefined,
          )}
          onRespond={handleRespondElicitation}
          onRespondUrl={onRespondUrlElicitation ? handleRespondUrl : undefined}
          onOpenUrl={onOpenUrlElicitation}
        /> : activeAskStep.kind === 'url' ? <AcpElicitationForm
          key={activeAskStep.stepKey}
          item={activeAskStep.item}
          toolName={toolName}
          answerable={activeAnswerable}
          docked
          hideFooter
          externalBusy={askBusy}
          onRespond={handleRespondElicitation}
          onRespondUrl={onRespondUrlElicitation ? handleRespondUrl : undefined}
          onOpenUrl={onOpenUrlElicitation}
        /> : <AcpPermissionCard
          key={activeAskStep.stepKey}
          title={activeAskStep.item.title || activeAskStep.item.callId}
          itemId={activeAskStep.itemId}
          request={activeAskStep.item.permission}
          toolKind={activeAskStep.item.toolKind}
          locations={activeAskStep.item.locations}
          rawInput={activeAskStep.item.rawInput}
          content={activeAskStep.item.content}
          directory={snapshot.directory}
          busy={askBusy}
          docked
          hideFooter
          isLastStep={isLastAskStep}
          selectedOptionId={isControlledQuestion ? (questionDrafts[activeAskStep.requestId] ?? null) : undefined}
          onSelectOption={isControlledQuestion
            ? (optionId) => handleBatchQuestionSelect(activeAskStep, activeAskIndex, optionId)
            : undefined}
          onSubmitSelected={isControlledQuestion ? () => void handleSubmitAskSteps() : undefined}
          validationError={missingQuestionIds.has(activeAskStep.requestId) ? uiCopy.questionRequiredError : null}
          onAnswer={trackAnswerPermission}
        />
      ) : activeApprovalItem ? (
        activeApprovalItem.kind === 'access' ? <AcpAccessCard
          key={activeId}
          access={activeApprovalItem}
          toolName={toolName}
          answerable={activeAnswerable}
          busy={batchRunning || busyKey === activeId}
          directory={snapshot.directory}
          docked
          onAnswer={trackAnswerAccess}
        /> : activeApprovalItem.kind === 'tool' && activeApprovalItem.permission ? <AcpPermissionCard
          key={activeId}
          title={activeApprovalItem.title || activeApprovalItem.callId}
          itemId={activeApprovalItem.id}
          request={activeApprovalItem.permission}
          toolKind={activeApprovalItem.toolKind}
          locations={activeApprovalItem.locations}
          rawInput={activeApprovalItem.rawInput}
          content={activeApprovalItem.content}
          directory={snapshot.directory}
          busy={batchRunning || busyKey === activeId || batchLocks.has(activeId)}
          docked
          onAnswer={trackAnswerPermission}
          onAllowAlways={onAllowAlways ? trackAllowAlways : undefined}
        /> : null
      ) : null}
    </div>

    {/* Fixed Bottom Action Bar for AskUser Surface (outside scrollable body) */}
    {effectiveSection === 'ask' && activeAskStep && <div className={styles.askDockFooter} data-acp-ask-footer="">
      <div className={styles.askActions}>
        {isMultiAskStep && <button
          type="button"
          className={styles.button}
          data-acp-ask-prev=""
          disabled={askBusy || activeAskIndex === 0}
          onClick={() => jumpToStepIndex(activeAskIndex - 1)}
        >
          {uiCopy.prevStep}
        </button>}

        {activeAskStep.kind === 'url' ? <>
          {activeAskStep.item.decision === 'pending' && activeAnswerable && activeAskStep.item.requestId && <>
            <button
              type="button"
              className={styles.button}
              data-variant="primary"
              data-acp-url-accept=""
              disabled={askBusy}
              onClick={() => void handleRespondUrl(activeAskStep.requestId, 'accept')}
            >
              {uiCopy.urlAccept}
            </button>
            <button
              type="button"
              className={styles.button}
              data-variant="quiet"
              data-acp-url-decline=""
              disabled={askBusy}
              onClick={() => void handleRespondUrl(activeAskStep.requestId, 'decline')}
            >
              {uiCopy.urlDecline}
            </button>
          </>}
          {activeAskStep.item.decision === 'open_failed' && onOpenUrlElicitation && activeAskStep.item.elicitationId && (
            <button
              type="button"
              className={styles.button}
              disabled={askBusy}
              onClick={() => void handleReopenUrl(activeAskStep.item.elicitationId!)}
            >
              {t('sessions.acpUrlReopen')}
            </button>
          )}
          {isMultiAskStep && !isLastAskStep && <button
            type="button"
            className={styles.button}
            data-acp-ask-next=""
            disabled={askBusy}
            onClick={() => jumpToStepIndex(activeAskIndex + 1)}
          >
            {uiCopy.nextStep}
          </button>}
          {isMultiAskStep && submittableRequestCount > 0 && isLastAskStep && <button
            type="button"
            className={styles.button}
            data-variant="primary"
            data-acp-ask-submit=""
            disabled={askBusy}
            onClick={() => void handleSubmitAskSteps()}
          >
            {submitButtonLabel}
          </button>}
        </> : isMultiAskStep && !isLastAskStep ? <>
          <button
            key="ask-next"
            type="button"
            className={styles.button}
            data-variant="primary"
            data-acp-ask-next=""
            disabled={askBusy}
            onClick={() => jumpToStepIndex(activeAskIndex + 1)}
          >
            {uiCopy.nextStep}
          </button>
          {askProgress.allAnswered && submittableRequestCount > 0 && <button
            key="ask-submit-mid"
            type="button"
            className={styles.button}
            data-acp-ask-submit=""
            disabled={askBusy || !activeAnswerable}
            onClick={() => void handleSubmitAskSteps()}
          >
            {submitButtonLabel}
          </button>}
          <button
            key="ask-skip"
            type="button"
            className={styles.button}
            data-variant="quiet"
            data-acp-ask-skip=""
            disabled={askBusy || !activeAnswerable}
            onClick={() => void handleSkipActiveAskStep()}
          >
            {skipButtonLabel}
          </button>
        </> : <>
          {(activeAskStep.kind === 'form-field' || isMultiAskStep || isControlledQuestion) && <button
            key="ask-submit-final"
            type={activeAskStep.kind === 'form-field' ? 'submit' : 'button'}
            form={activeAskStep.kind === 'form-field' ? activeFormId : undefined}
            className={styles.button}
            data-variant="primary"
            data-acp-ask-submit=""
            disabled={askBusy || !activeAnswerable}
            onClick={activeAskStep.kind === 'form-field' ? undefined : () => void handleSubmitAskSteps()}
          >
            {submitButtonLabel}
          </button>}
          <button
            key="ask-skip"
            type="button"
            className={styles.button}
            data-variant="quiet"
            data-acp-ask-skip=""
            disabled={askBusy || !activeAnswerable}
            onClick={() => void handleSkipActiveAskStep()}
          >
            {skipButtonLabel}
          </button>
        </>}
      </div>
      <span className={styles.askShortcutHint}>{askShortcutHint}</span>
    </div>}
  </section>;
}

/** Backwards-compatible alias for `AcpActionDock`. Defaults `dockApprovals` to
 *  `Boolean(onAnswerAccess)` so callers that only pass AskUser handlers keep their
 *  original behavior until opted into unified approval docking. */
export function AcpAskUserDock(props: AcpAskUserDockProps) {
  return <AcpActionDock {...props} dockApprovals={props.dockApprovals ?? Boolean(props.onAnswerAccess)} />;
}
