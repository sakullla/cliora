import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpPermissionCard } from './AcpPermissionCard';
import { initialFormValues, normalizeElicitationCopy, type FormValue } from './composerModel';
import { pendingAskUserItems, pendingRequest, previewText, visibleControls } from './acpView';
import styles from './acpComposer.module.css';

export type AcpAskUserItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>;

export type AcpAskUserDockProps = {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** Currently in-flight requestId for tool-based userQuestion permissions. */
  busyKey?: string;
  onAnswerPermission: (requestId: string, optionId: string | null) => void | Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  /** Scrolls the timeline to the item's context anchor without closing the dock or dropping drafts. */
  onLocateContext?: (itemId: string) => void;
  /** External request (e.g. clicking "去回答" on a timeline anchor) to expand and focus one request. */
  focusRequestId?: string | null;
  focusNonce?: number;
};

function requestIdOf(item: AcpAskUserItem): string {
  return pendingRequest(item) ?? item.id;
}

function summarizeAskItem(item: AcpAskUserItem, fallback: string): string {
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
  return previewText(candidate) || fallback;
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

/**
 * Non-blocking bottom-docked AskUser panel above AcpComposer (R7):
 * - Holds all live pending AskUser requests (form/url elicitations & userQuestion permissions).
 * - Never replaces or locks the composer or Stop button, and never scrolls away with streaming output.
 * - One-click minimize / Esc-to-minimize (never cancels/declines), bounded scrollable height.
 * - Isolates per-requestId form drafts across concurrent questions, tab switches, and background chunks.
 * - Cleans up drafts and shows a lightweight notice if a question expires or is withdrawn asynchronously.
 */
export function AcpAskUserDock({
  snapshot,
  toolName,
  busyKey = '',
  onAnswerPermission,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLocateContext,
  focusRequestId = null,
  focusNonce = 0,
}: AcpAskUserDockProps) {
  const { t } = useTranslation();
  const liveItems = useMemo(() => pendingAskUserItems(snapshot), [snapshot]);
  const liveIds = useMemo(() => liveItems.map(requestIdOf), [liveItems]);
  const liveIdKey = liveIds.join('\u0000');

  const [activeRequestId, setActiveRequestId] = useState<string | null>(() => liveIds[0] ?? null);
  const [minimized, setMinimized] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Record<string, FormValue>>>({});
  const [expiredNotice, setExpiredNotice] = useState('');

  const prevLiveIdsRef = useRef<string[]>(liveIds);
  const submittedRef = useRef(new Set<string>());
  const dockRef = useRef<HTMLElement | null>(null);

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
      if (anyAsyncExpired) {
        setExpiredNotice(t('sessions.acpAskDockExpired'));
      }
    }

    if (prevIds.length === 0 && liveIds.length > 0) {
      // Fresh wave of questions opens expanded so the user sees it right away.
      setMinimized(false);
      setExpiredNotice('');
    }

    setActiveRequestId((current) => {
      if (current && liveSet.has(current)) return current;
      return liveIds[0] ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveIdKey]);

  // Auto-dismiss standalone expiry toast after a short pause when no live questions remain.
  useEffect(() => {
    if (!expiredNotice || liveIds.length > 0) return undefined;
    const timer = window.setTimeout(() => setExpiredNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [expiredNotice, liveIds.length]);

  // External focus trigger (e.g. clicking "去回答" on a timeline or subagent anchor).
  useEffect(() => {
    if (!focusNonce || !focusRequestId) return;
    if (liveIds.includes(focusRequestId)) {
      setActiveRequestId(focusRequestId);
      setMinimized(false);
      setExpiredNotice('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequestId, focusNonce]);

  if (!liveItems.length) {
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

  const activeIndex = Math.max(0, liveItems.findIndex((item) => requestIdOf(item) === activeRequestId));
  const activeItem = liveItems[activeIndex] ?? liveItems[0];
  const activeId = requestIdOf(activeItem);
  const summaryFallback = t('sessions.acpAskDockLabel');
  const activeSummary = summarizeAskItem(activeItem, summaryFallback);
  const subagentName = subagentDisplayName(snapshot.timeline, activeItem.subagent);
  const sourceLabel = subagentName
    ? t('sessions.acpAskDockFromSubagent', { name: subagentName })
    : t('sessions.acpAskDockFromMain');
  const answerable = acpCardAnswerable(snapshot, activeId);

  function selectByOffset(delta: number) {
    if (liveItems.length < 2) return;
    const next = (activeIndex + delta + liveItems.length) % liveItems.length;
    setActiveRequestId(requestIdOf(liveItems[next]));
    setExpiredNotice('');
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

  function handleAnswerPermission(requestId: string, optionId: string | null) {
    submittedRef.current.add(requestId);
    setExpiredNotice('');
    try {
      const result = onAnswerPermission(requestId, optionId);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {
          submittedRef.current.delete(requestId);
        });
      }
    } catch {
      submittedRef.current.delete(requestId);
    }
  }

  if (minimized) {
    return <section
      ref={dockRef}
      className={styles.askDockMinimized}
      data-acp-ask-dock="minimized"
      data-ask-count={liveItems.length}
      data-active-request-id={activeId}
      aria-label={t('sessions.acpAskDockLabel')}
    >
      <span className={styles.askMinBadge}>
        <Icon name="bell" size={12} />
        <span>{t('sessions.acpAskDockCount', { count: liveItems.length })}</span>
      </span>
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
          aria-expanded="false"
          onClick={() => setMinimized(false)}
        >
          <Icon name="chevronDown" size={11} className={styles.askExpandChevron} />
          <span>{t('sessions.acpAskDockExpand')}</span>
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
    data-ask-count={liveItems.length}
    data-active-request-id={activeId}
    aria-label={t('sessions.acpAskDockLabel')}
    onKeyDown={handleDockKeyDown}
  >
    <div className={styles.askDockHead}>
      <div className={styles.askDockHeadLeft}>
        <span className={styles.askDockBadge}>
          <Icon name="bell" size={12} />
          <span>{t('sessions.acpAskDockCount', { count: liveItems.length })}</span>
        </span>
        <span className={styles.askSourceTag} data-ask-source={subagentName ? 'subagent' : 'main'} title={sourceLabel}>
          {visibleControls(sourceLabel)}
        </span>
      </div>
      <div className={styles.askDockHeadRight}>
        {liveItems.length > 1 && <div className={styles.askPager} role="group" aria-label={t('sessions.acpAskDockLabel')}>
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
          {t('sessions.acpAskDockViewContext')}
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

    {liveItems.length > 1 && <div className={styles.askTabs} role="tablist" aria-label={t('sessions.acpAskDockLabel')}>
      {liveItems.map((item, index) => {
        const id = requestIdOf(item);
        const selected = id === activeId;
        const tabSummary = summarizeAskItem(item, `${index + 1}`);
        const draft = drafts[id];
        const dirty = !!draft && Object.values(draft).some((val) => (Array.isArray(val) ? val.length > 0 : typeof val === 'string' ? val.trim().length > 0 : val === true));
        return <button
          key={id}
          type="button"
          role="tab"
          aria-selected={selected}
          className={styles.askTab}
          data-ask-tab={id}
          data-dirty={dirty || undefined}
          title={tabSummary}
          onClick={() => { setActiveRequestId(id); setExpiredNotice(''); }}
        >
          <span className={styles.askTabNum}>{index + 1}</span>
          <span className={styles.askTabLabel}>{visibleControls(tabSummary)}</span>
          {dirty && <span className={styles.askTabDot} aria-hidden="true" />}
        </button>;
      })}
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

    <div className={styles.askDockBody} data-acp-ask-body="">
      {activeItem.kind === 'elicitation' ? <AcpElicitationForm
        key={activeId}
        item={activeItem}
        toolName={toolName}
        answerable={answerable}
        docked
        precedingAgentText={precedingAgentText}
        draftValues={activeDraft}
        onDraftChange={(next) => setDrafts((current) => ({ ...current, [activeId]: next }))}
        onRespond={handleRespondElicitation}
        onRespondUrl={onRespondUrlElicitation ? handleRespondUrl : undefined}
        onOpenUrl={onOpenUrlElicitation}
      /> : activeItem.permission ? <AcpPermissionCard
        key={activeId}
        title={activeItem.title || activeItem.callId}
        itemId={activeItem.id}
        request={activeItem.permission}
        busy={busyKey === activeId}
        docked
        onAnswer={handleAnswerPermission}
      /> : null}
    </div>
  </section>;
}
