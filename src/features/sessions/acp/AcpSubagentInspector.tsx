import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpPlanEntry, AcpSubagentHistory, AcpTimelineItem } from '../../../types/acp';
import { acpCardAnswerable } from '../acpSession';
import { AcpAccessCard, type AccessAnswer } from './AcpAccessCard';
import { AcpDuration } from './AcpDuration';
import { AcpElicitationForm, type ElicitationAction } from './AcpElicitationForm';
import { AcpMessage } from './AcpMessage';
import { AcpPermissionCard } from './AcpPermissionCard';
import { AcpPlan } from './AcpPlan';
import { AcpStep } from './AcpStep';
import type { AcpTimelineRowState } from './acpRenderCache';
import {
  abnormalStopReasonKey,
  displayPath,
  elicitationDecisionKey,
  elicitationResolvedSummary,
  elicitationResolvedTitleKey,
  fileChipParts,
  formatTokens,
  previewText,
  resolveSubagentOutcome,
  subagentOutcomeLabelKey,
  visibleControls,
} from './acpView';
import { diffChangeLetter, extractChangedFiles, type ChangedFileEntry } from './changedFilesModel';
import { SubagentRawSummary } from './AcpSubagentCard';
import { subagentSummaryParts, subagentTitle } from './subagentGroupModel';
import { findSubagentInTree, type SubagentSegment } from './timelineModel';
import acpStyles from './acp.module.css';
import styles from './AcpInspector.module.css';

const SUBAGENT_INSPECTOR_HISTORY_PAGE = 30;

function sameWorkspaceDir(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return Boolean(a && b && norm(a) === norm(b));
}

function visualStateOf(segment: SubagentSegment, turnOpen: boolean) {
  return resolveSubagentOutcome(segment.item, turnOpen);
}

/**
 * Right-hand Inspector deep view for a subagent (R3, R4, R6):
 * displays full child trajectory, lazy-loaded paginated history with retry,
 * metadata (role/type/model/workspace/dispatch brief), isolated child Plan,
 * child changed files (clicking opens Diff), and multi-level `parent` tree navigation.
 */
export const AcpSubagentInspector = memo(function AcpSubagentInspector({
  subagents,
  selectedSessionId,
  onSelectSubagent,
  onCloseSubagent,
  snapshot,
  toolName,
  streamingId = null,
  busyKey = '',
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenExternal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onLoadSubagentHistory,
  onOpenDiff,
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
}: {
  subagents: readonly SubagentSegment[];
  selectedSessionId: string | null;
  onSelectSubagent: (sessionId: string) => void;
  onCloseSubagent: () => void;
  snapshot: AcpTimelineRowState;
  toolName: string;
  streamingId?: string | null;
  busyKey?: string;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
}) {
  const { t } = useTranslation();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [loadedItems, setLoadedItems] = useState<AcpTimelineItem[]>([]);
  const [loadedTotal, setLoadedTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'loading_more' | 'loaded' | 'error'>('idle');
  const [historyError, setHistoryError] = useState('');
  const historySeqRef = useRef(0);

  const resolved = useMemo(() => {
    if (selectedSessionId) {
      const found = findSubagentInTree(subagents, selectedSessionId);
      if (found) return found;
    }
    if (subagents.length > 0) {
      return { segment: subagents[0], ancestors: [] as SubagentSegment[] };
    }
    return null;
  }, [subagents, selectedSessionId]);

  const selected = resolved?.segment ?? null;
  const ancestors = resolved?.ancestors ?? [];
  const referenceSessionId = (selected?.item.referenceSessionId ?? '').trim() || null;
  const selectedId = selected?.item.sessionId ?? null;

  useEffect(() => {
    historySeqRef.current += 1;
    setLoadedItems([]);
    setLoadedTotal(0);
    setNextOffset(null);
    setHistoryTruncated(false);
    setHistoryState('idle');
    setHistoryError('');
    setStopError('');
  }, [selectedId, referenceSessionId, snapshot.id]);

  const loadHistoryPage = useCallback(async (offset: number, append: boolean) => {
    if (!referenceSessionId || !onLoadSubagentHistory) return;
    const seq = (historySeqRef.current += 1);
    setHistoryError('');
    setHistoryState(append ? 'loading_more' : 'loading');
    try {
      const page = await onLoadSubagentHistory(referenceSessionId, offset, SUBAGENT_INSPECTOR_HISTORY_PAGE);
      if (historySeqRef.current !== seq) return;
      if (page.error) {
        setHistoryError(page.error);
        setHistoryState('error');
        return;
      }
      setLoadedItems((current) => {
        if (!append) return page.items ?? [];
        const seen = new Set(current.map((entry) => entry.id));
        const merged = [...current];
        for (const entry of page.items ?? []) {
          if (!seen.has(entry.id)) {
            seen.add(entry.id);
            merged.push(entry);
          }
        }
        return merged;
      });
      setLoadedTotal(page.totalItems ?? (page.items?.length ?? 0));
      setNextOffset(page.nextOffset ?? null);
      setHistoryTruncated(Boolean(page.truncated));
      setHistoryState('loaded');
    } catch (error) {
      if (historySeqRef.current !== seq) return;
      setHistoryError(String((error as { message?: string })?.message ?? error ?? ''));
      setHistoryState('error');
    }
  }, [referenceSessionId, onLoadSubagentHistory]);

  const inlineChildrenCount = selected?.children.length ?? 0;
  useEffect(() => {
    if (!selected || !referenceSessionId || !onLoadSubagentHistory || inlineChildrenCount > 0 || historyState !== 'idle') return;
    void loadHistoryPage(0, false);
  }, [selected, referenceSessionId, onLoadSubagentHistory, inlineChildrenCount, historyState, loadHistoryPage]);

  if (!selected) {
    return <div className={styles.body} data-acp-subagent-inspector="">
      <div className={styles.emptyState}>
        <Icon name="branch" size={18} />
        <p>{t('sessions.acpSubagentInspectorEmpty')}</p>
      </div>
    </div>;
  }

  const { item, children, dispatch, nestedSubagents = [] } = selected;
  const usingLazyHistory = children.length === 0;
  const effectiveChildren = usingLazyHistory ? loadedItems : children;
  const summary = subagentSummaryParts(item.summary);
  const turnOpen = snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission';
  const visualState = visualStateOf(selected, turnOpen);
  const running = visualState === 'running';
  const needsAction = visualState === 'action';
  const title = subagentTitle(selected) || t('sessions.acpSubagentFallback');
  const childToolName = item.title || item.role || toolName;
  const stateKey = subagentOutcomeLabelKey(visualState, item.state);
  const stateLabel = stateKey === 'sessions.acpSubagentUnknown' ? '' : t(stateKey);
  const abnormalStopKey = abnormalStopReasonKey(item.stopReason);
  const stopper = onCancelWorkItem && (running || needsAction) && (item.capabilities ?? []).includes('cancel') ? onCancelWorkItem : null;

  // Gather subagent's own Plan (isolated from main timeline, R4).
  const childPlanEntries: AcpPlanEntry[] = (() => {
    for (let i = effectiveChildren.length - 1; i >= 0; i -= 1) {
      const child = effectiveChildren[i];
      if (child.kind === 'plan' && child.entries.length > 0) return child.entries;
    }
    return item.plan ?? [];
  })();

  const workspaceText = (item.workspace || item.cwd || '').trim();
  const facts: Array<{ id: 'role' | 'type' | 'model' | 'workspace'; label: string; value: string; title?: string }> = [];
  if (item.role?.trim()) facts.push({ id: 'role', label: t('sessions.acpSubagentRole'), value: item.role.trim() });
  if (item.agentType?.trim()) facts.push({ id: 'type', label: t('sessions.acpSubagentType'), value: item.agentType.trim() });
  if (item.model?.trim()) facts.push({ id: 'model', label: t('sessions.acpSubagentModel'), value: item.model.trim() });
  if (workspaceText && !sameWorkspaceDir(workspaceText, snapshot.directory)) {
    facts.push({
      id: 'workspace',
      label: t('sessions.acpSubagentWorkspace'),
      value: displayPath(snapshot.directory, workspaceText),
      title: workspaceText,
    });
  }

  const changedFiles = extractChangedFiles(effectiveChildren);
  const transcriptChildren = effectiveChildren.filter((child) => child.kind !== 'plan');

  function renderChild(child: AcpTimelineItem, index: number) {
    switch (child.kind) {
      case 'tool': {
        const request = child.permission;
        const answerable = !!request && acpCardAnswerable(snapshot, request.requestId);
        if (answerable) {
          if (dockedAskUser && request.userQuestion) {
            return <p key={child.id} className={`${acpStyles.turn} ${acpStyles.askAnchor}`} data-item-id={child.id} data-acp-ask-anchor={request.requestId}>
              <Icon name="user" size={12} className={acpStyles.dockReceiptIcon} />
              <span className={acpStyles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: child.title || child.callId })}</span>
              {onFocusActionDock && <button
                type="button"
                className={acpStyles.dockReceiptAction}
                data-acp-receipt-focus=""
                onClick={() => onFocusActionDock(request.requestId)}
              >
                {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
              </button>}
            </p>;
          }
          if (dockedApprovals) {
            return <p key={child.id} className={`${acpStyles.turn} ${acpStyles.askAnchor}`} data-item-id={child.id} data-acp-approval-receipt={request.requestId}>
              <Icon name="shield" size={12} className={acpStyles.dockReceiptIcon} />
              <span className={acpStyles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: child.title || child.callId })}</span>
              {onFocusActionDock && <button
                type="button"
                className={acpStyles.dockReceiptAction}
                data-acp-receipt-focus=""
                onClick={() => onFocusActionDock(request.requestId)}
              >
                {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
              </button>}
            </p>;
          }
          return <AcpPermissionCard
            key={child.id}
            title={child.title || child.callId}
            itemId={child.id}
            request={request}
            toolKind={child.toolKind}
            locations={child.locations}
            rawInput={child.rawInput}
            content={child.content}
            directory={snapshot.directory}
            busy={busyKey === request.requestId}
            onAnswer={onAnswer}
          />;
        }
        return <AcpStep
          key={child.id}
          item={child}
          snapshot={snapshot}
          latest={running && index === transcriptChildren.length - 1}
          ended={!running}
          streaming={streamingId === child.id}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
        />;
      }
      case 'message':
        if (child.role === 'thought') {
          return <AcpStep
            key={child.id}
            item={child}
            snapshot={snapshot}
            latest={running && index === transcriptChildren.length - 1}
            ended={!running}
            streaming={streamingId === child.id}
            onKillTerminal={onKillTerminal}
            onCancelWorkItem={onCancelWorkItem}
            onOpenPath={onOpenPath}
          />;
        }
        return <AcpMessage
          key={child.id}
          message={child}
          toolName={childToolName}
          head={false}
          streaming={streamingId === child.id && child.role !== 'user'}
          renderMarkdown
          onOpenPath={onOpenPath}
          onOpenExternal={onOpenExternal}
          media={snapshot.media}
        />;
      case 'notice':
        return <AcpStep
          key={child.id}
          item={child}
          snapshot={snapshot}
          ended={!running}
          onKillTerminal={onKillTerminal}
          onCancelWorkItem={onCancelWorkItem}
          onOpenPath={onOpenPath}
        />;
      case 'access':
        return <AcpAccessCard
          key={child.id}
          access={child}
          toolName={childToolName}
          answerable={!!child.requestId && acpCardAnswerable(snapshot, child.requestId)}
          busy={!!busyKey}
          onAnswer={onAnswerAccess}
          directory={snapshot.directory}
          onOpenPath={onOpenPath}
          dockedReceipt={dockedApprovals}
          onFocusDock={child.requestId && onFocusActionDock ? () => onFocusActionDock(child.requestId!) : undefined}
        />;
      case 'elicitation': {
        const live = child.decision === 'pending' && !!child.requestId && snapshot.pending.includes(child.requestId);
        if (dockedAskUser && live && child.requestId) {
          const reqId = child.requestId;
          return <p key={child.id} className={`${acpStyles.turn} ${acpStyles.askAnchor}`} data-item-id={child.id} data-acp-ask-anchor={reqId}>
            <Icon name={child.mode === 'url' ? 'link' : 'info'} size={12} className={acpStyles.dockReceiptIcon} />
            <span className={acpStyles.askAnchorText}>{t('sessions.acpAskAnchorWaiting', { summary: previewText(child.message) || t('sessions.acpCardElicitation') })}</span>
            {onFocusActionDock && <button
              type="button"
              className={acpStyles.dockReceiptAction}
              data-acp-receipt-focus=""
              onClick={() => onFocusActionDock(reqId)}
            >
              {t('sessions.acpDockedHandleNow', { defaultValue: '去处理' })}
            </button>}
          </p>;
        }
        if (live || child.mode === 'url') {
          return <div key={child.id} className={acpStyles.elicitationWrap}>
            <AcpElicitationForm
              item={child}
              toolName={childToolName}
              answerable={!!child.requestId && acpCardAnswerable(snapshot, child.requestId)}
              onRespond={onRespondElicitation}
              onRespondUrl={onRespondUrlElicitation}
              onOpenUrl={onOpenUrlElicitation}
            />
          </div>;
        }
        const resolvedSummary = elicitationResolvedSummary(child);
        return <p key={child.id} className={acpStyles.elicitationStepRow} data-item-id={child.id} data-decision={child.decision}>
          <Icon name={child.decision === 'accepted' ? 'check' : 'info'} size={12} />
          <span className={acpStyles.elicitationStepLabel}>{t(elicitationResolvedTitleKey(child.decision))}</span>
          {resolvedSummary && <span className={acpStyles.elicitationStepSummary} title={resolvedSummary}>{visibleControls(resolvedSummary)}</span>}
          {child.decision !== 'accepted' && <span className={acpStyles.note}>{t(elicitationDecisionKey(child.decision))}</span>}
        </p>;
      }
      default:
        return null;
    }
  }

  return <div
    className={`${styles.body} ${styles.subagentInspector}`}
    data-acp-subagent-inspector=""
    data-selected-subagent={item.sessionId}
  >
    {/* Sibling switcher when multiple top-level subagents exist */}
    {subagents.length > 1 && <div className={styles.subagentSwitcher} data-acp-subagent-switcher="">
      {subagents.map((sub, index) => {
        const subTitle = subagentTitle(sub) || `${t('sessions.acpSubagentFallback')} ${index + 1}`;
        const subState = visualStateOf(sub, turnOpen);
        const active = sub.item.sessionId === item.sessionId || ancestors.some((anc) => anc.item.sessionId === sub.item.sessionId);
        return <button
          key={sub.id}
          type="button"
          className={styles.subagentChip}
          data-active={active || undefined}
          data-state={subState}
          data-acp-subagent-switch={sub.item.sessionId}
          title={subTitle}
          onClick={() => onSelectSubagent(sub.item.sessionId)}
        >
          <span className={styles.subagentChipDot} data-state={subState} aria-hidden="true" />
          <span className={styles.subagentChipLabel}>{visibleControls(subTitle)}</span>
        </button>;
      })}
    </div>}

    {/* Multi-level parent breadcrumb when viewing a nested child subagent */}
    {ancestors.length > 0 && <nav className={styles.subagentBreadcrumb} aria-label={t('sessions.acpSubagentTab')} data-acp-subagent-breadcrumb="">
      {ancestors.map((anc) => {
        const ancTitle = subagentTitle(anc) || t('sessions.acpSubagentFallback');
        return <span key={anc.id} className={styles.subagentCrumbWrap}>
          <button
            type="button"
            className={styles.subagentCrumbBtn}
            data-acp-subagent-crumb={anc.item.sessionId}
            onClick={() => onSelectSubagent(anc.item.sessionId)}
          >
            {visibleControls(ancTitle)}
          </button>
          <Icon name="chevronRight" size={10} className={styles.subagentCrumbSep} />
        </span>;
      })}
      <span className={styles.subagentCrumbCurrent}>{visibleControls(title)}</span>
    </nav>}

    {/* Subagent header card */}
    <div className={styles.subagentDetailHead}>
      <div className={styles.subagentDetailTitleRow}>
        <Icon name="branch" size={13} className={acpStyles.subagentBranchIcon} />
        <strong className={styles.subagentDetailTitle}>{visibleControls(title)}</strong>
        {stateLabel && <span className={acpStyles.subagentState} data-state={visualState}>{stateLabel}</span>}
      </div>
      <div className={styles.subagentDetailMetaRow}>
        <AcpDuration sessionId={snapshot.id} id={item.id} running={running} kind="card" />
        {item.usage && item.usage.used > 0 && (
          <span className={acpStyles.subagentMetric} title={t('sessions.acpSubagentTokens', { value: formatTokens(item.usage.used) })}>
            {formatTokens(item.usage.used)}
          </span>
        )}
        <div className={styles.subagentDetailActions}>
          {stopper && <button
            type="button"
            className={acpStyles.subagentStopBtn}
            disabled={stopping}
            data-work-cancel="session"
            onClick={() => {
              setStopping(true);
              setStopError('');
              void stopper('session', item.sessionId, null)
                .catch((value) => setStopError(String((value as { message?: string })?.message ?? value)))
                .finally(() => setStopping(false));
            }}
          >
            {t('sessions.acpCancelItem')}
          </button>}
          <button
            type="button"
            className={styles.miniIconBtn}
            data-acp-subagent-inspector-close=""
            aria-label={t('sessions.acpSubagentInspectorClose')}
            title={t('sessions.acpSubagentInspectorClose')}
            onClick={onCloseSubagent}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      </div>
      {stopError && <p className={acpStyles.error} role="alert">{stopError}</p>}
    </div>

    {/* Metadata facts */}
    {facts.length > 0 && <div className={acpStyles.subagentFacts} data-acp-subagent-facts="">
      {facts.map((fact) => <span key={fact.id} className={acpStyles.subagentFact} data-acp-subagent-fact={fact.id} title={fact.title ?? fact.value}>
        <span className={acpStyles.subagentFactLabel}>{fact.label}</span>
        <span className={acpStyles.subagentFactValue}>{visibleControls(fact.value)}</span>
      </span>)}
    </div>}

    {/* Task brief & summary */}
    {dispatch && dispatch.text.trim() && <div className={acpStyles.subagentDispatch} data-acp-subagent-dispatch={dispatch.id}>
      <span className={acpStyles.subagentDispatchLabel}>{t('sessions.acpSubagentDispatchLabel')}</span>
      <p className={acpStyles.subagentDispatchBody}>{visibleControls(dispatch.text)}</p>
    </div>}
    {item.description && <p className={acpStyles.subagentDesc}>{visibleControls(item.description)}</p>}
    {summary.text && <p className={acpStyles.subagentSummary}>{visibleControls(summary.text)}</p>}
    {summary.raw && <SubagentRawSummary key={item.id} id={item.id} text={summary.text} raw={summary.raw} />}

    {/* Isolated child Plan (R4) */}
    {childPlanEntries.length > 0 && <div className={styles.subagentSection} data-acp-subagent-plan="">
      <AcpPlan entries={childPlanEntries} onOpenExternal={onOpenExternal} />
    </div>}

    {/* Nested child subagent tree (R3) */}
    {nestedSubagents.length > 0 && <div className={styles.subagentSection} data-acp-subagent-tree="">
      <div className={styles.subagentSectionHead}>
        <span>{t('sessions.acpSubagentNestedHeading', { count: nestedSubagents.length })}</span>
      </div>
      <div className={styles.subagentTreeList}>
        {nestedSubagents.map((nested, index) => {
          const nestedTitle = subagentTitle(nested) || `${t('sessions.acpSubagentFallback')} ${index + 1}`;
          const nestedState = visualStateOf(nested, turnOpen);
          const nestedSteps = nested.children.filter((c) => c.kind === 'tool' || (c.kind === 'message' && c.role === 'thought')).length;
          return <button
            key={nested.id}
            type="button"
            className={styles.subagentTreeRow}
            data-acp-subagent-tree-item={nested.item.sessionId}
            onClick={() => onSelectSubagent(nested.item.sessionId)}
          >
            <span className={styles.subagentChipDot} data-state={nestedState} aria-hidden="true" />
            <span className={styles.subagentTreeTitle}>{visibleControls(nestedTitle)}</span>
            {nestedSteps > 0 && <span className={acpStyles.subagentMetric}>{t('sessions.acpSubagentSteps', { count: nestedSteps })}</span>}
            {(nested.nestedSubagents?.length ?? 0) > 0 && (
              <span className={acpStyles.subagentMetric}>{t('sessions.acpSubagentNestedCount', { count: nested.nestedSubagents!.length })}</span>
            )}
            <Icon name="chevronRight" size={11} />
          </button>;
        })}
      </div>
    </div>}

    {/* Changed files owned by this subagent (R3, R6) */}
    {changedFiles.length > 0 && <div className={styles.subagentSection} data-acp-subagent-files="">
      <div className={styles.subagentSectionHead}>
        <span>{t('sessions.acpSubagentChangedFilesHeading', { count: changedFiles.length })}</span>
      </div>
      <div className={styles.fileList}>
        {changedFiles.map((entry) => {
          const { name, folder } = fileChipParts(snapshot.directory, entry.path);
          const statusLetter = diffChangeLetter(entry.change, false);
          return <div key={entry.path} className={styles.fileRow} data-acp-subagent-file={entry.path}>
            <button
              type="button"
              className={styles.fileMainBtn}
              title={entry.path}
              onClick={() => onOpenDiff?.(changedFiles, entry.path, selected.id)}
            >
              <span className={styles.diffStatusMark} data-change={entry.change} aria-hidden="true">
                <span className={styles.fileDot} data-change={entry.change} />
                <span className={styles.diffStatusLetter}>{statusLetter}</span>
              </span>
              <span className={styles.fileCopy}>
                <span className={styles.fileName}>{name}</span>
                {folder && <span className={styles.fileFolder}>{folder}</span>}
              </span>
              {(entry.added > 0 || entry.removed > 0) && (
                <span className={styles.fileDelta}>
                  {entry.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
                  {entry.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
                </span>
              )}
            </button>
          </div>;
        })}
      </div>
    </div>}

    {/* Full child trajectory + lazy history loading */}
    <div className={styles.subagentSection} data-acp-subagent-transcript="">
      <div className={styles.subagentSectionHead}>
        <span>{t('sessions.acpSubagentTranscriptHeading')}</span>
      </div>
      {usingLazyHistory && historyState === 'loading' && !loadedItems.length && (
        <p className={acpStyles.subagentHistoryStatus} data-acp-subagent-history-loading="">
          <Icon name="refresh" size={11} />
          <span>{t('sessions.acpSubagentLoadingHistory')}</span>
        </p>
      )}
      {usingLazyHistory && historyState === 'error' && (
        <div className={acpStyles.subagentHistoryError} role="alert" data-acp-subagent-history-error="">
          <Icon name="alert" size={12} />
          <span>{t('sessions.acpSubagentHistoryFailed', { reason: historyError })}</span>
          <button
            type="button"
            className={acpStyles.action}
            data-variant="quiet"
            data-acp-subagent-history-retry=""
            onClick={() => void loadHistoryPage(nextOffset ?? loadedItems.length, loadedItems.length > 0)}
          >
            {t('sessions.acpSubagentHistoryRetry')}
          </button>
        </div>
      )}
      {transcriptChildren.length > 0
        ? <div className={acpStyles.subagentChildren} data-acp-subagent-children="">
            {transcriptChildren.map(renderChild)}
          </div>
        : historyState !== 'loading' && historyState !== 'error' && (
          <p className={acpStyles.note}>{t('sessions.acpSubagentEmpty')}</p>
        )}
      {usingLazyHistory && historyTruncated && (
        <p className={acpStyles.subagentHistoryStatus} data-acp-subagent-history-truncated="">
          <Icon name="info" size={11} />
          <span>{t('sessions.acpSubagentHistoryTruncated')}</span>
        </p>
      )}
      {usingLazyHistory && nextOffset != null && referenceSessionId && onLoadSubagentHistory && (
        <div className={acpStyles.subagentHistoryStatus}>
          <button
            type="button"
            className={acpStyles.action}
            data-variant="quiet"
            data-acp-subagent-load-more=""
            disabled={historyState === 'loading_more'}
            onClick={() => void loadHistoryPage(nextOffset, true)}
          >
            {historyState === 'loading_more'
              ? t('sessions.acpSubagentLoadingHistory')
              : t('sessions.acpSubagentHistoryLoadMore', { loaded: loadedItems.length, total: Math.max(loadedTotal, loadedItems.length) })}
          </button>
        </div>
      )}
      {abnormalStopKey && <p className={acpStyles.subagentStopNote} data-acp-subagent-stop-reason="">{t(abnormalStopKey)}</p>}
    </div>
  </div>;
});
