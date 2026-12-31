import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { displayPath } from '../../../lib/paths';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { RowMenu } from '../../../components/RowMenu';
import { SearchField } from '../../../components/SearchField';
import { Button } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import type { AcpNativeSession, AcpNativeSessionPage, AcpSessionSnapshot } from '../../../types/acp';
import { ACP_SUMMARY_MAX_CHARS, buildAcpConversationSummary } from './acpSummary';
import { visibleControls } from './acpView';
import { useImeGuard } from '../../../lib/useImeGuard';
import styles from './acpComposer.module.css';
import { errorMessage } from '../../../lib/feedback';

const HISTORY_FILTER_FROM = 3;

function errorText(value: unknown): string {
  return errorMessage(value);
}

/** Compute dates once per page, so marking another row never reformats the list. */
function historyTimes(sessions: AcpNativeSession[], locale: string) {
  const times = new Map<string, { short: string; full: string }>();
  if (!sessions.length) return times;
  const today = new Date();
  const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
  const recent = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dated = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' });
  for (const { nativeId, updatedAt } of sessions) {
    if (!updatedAt) continue;
    const date = new Date(updatedAt);
    if (Number.isNaN(date.getTime())) {
      times.set(nativeId, { short: visibleControls(updatedAt), full: visibleControls(updatedAt) });
      continue;
    }
    const format = date.getFullYear() !== today.getFullYear() ? dated
      : date.getMonth() === today.getMonth() && date.getDate() === today.getDate() ? clock : recent;
    times.set(nativeId, { short: format.format(date), full: full.format(date) });
  }
  return times;
}

/** The sessions by directory, each directory where its first session stands. */
function byDirectory(sessions: AcpNativeSession[]): Array<{ path: string; sessions: AcpNativeSession[] }> {
  const groups = new Map<string, AcpNativeSession[]>();
  for (const item of sessions) {
    const full = displayPath(item.cwd ?? '');
    // "C:/work/" and "C:/work" are one place; a bare root keeps its separator.
    const path = full.replace(/(?<=[^\\/:])[\\/]+$/, '');
    const group = groups.get(path);
    if (group) group.push(item); else groups.set(path, [item]);
  }
  return [...groups].map(([path, items]) => ({ path, sessions: items }));
}

/**
 * The agent's own session history for this directory, read through the open
 * conversation. Resuming opens the chosen session in a new pane; deleting asks
 * once more before anything is sent. An agent that did not declare listing gets
 * its reason instead of a list, and the way forward: a new conversation.
 *
 * Reading says which agent and which host it is reading from, and shows rows shaped
 * like the list that is coming instead of a bare "loading" line. A slow read can be
 * cancelled (the current conversation is never touched by it) and a failed one says
 * why and can be retried. Closing the dialog while it reads cancels the read too, so
 * the conversation behind it stays usable (R21).
 */
export function AcpHistoryDialog({
  open,
  snapshot,
  toolName,
  openNativeIds,
  onClose,
  onList,
  onDelete,
  onResume,
  onNewConversation,
  onFork,
  onNewWithSummary,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** Native session ids currently open in other live ACP panes of the same host/tool (R8). */
  openNativeIds?: ReadonlySet<string>;
  onClose: () => void;
  onList: (cursor: string | null) => Promise<AcpNativeSessionPage>;
  onDelete: (nativeId: string) => Promise<void>;
  onResume: (nativeId: string) => Promise<void>;
  /** Starts a new conversation in the same directory. */
  onNewConversation?: () => Promise<void>;
  /** Native protocol `session/fork` (invoked ONLY when `sessionCapabilities.fork === true`). */
  onFork?: (sourceNativeId: string) => Promise<void>;
  /** Explicit fallback when `session/fork` is unsupported: opens a new conversation pre-filled with editable summary text. */
  onNewWithSummary?: (summaryPrompt: string) => Promise<void> | void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh');
  const capabilities = snapshot.agent?.sessionCapabilities;
  const listable = !!capabilities?.list;
  const deletable = !!capabilities?.delete;
  const supportsFork = !!capabilities?.fork;
  const [sessions, setSessions] = useState<AcpNativeSession[]>([]);
  const times = useMemo(() => historyTimes(sessions, i18n.language), [sessions, i18n.language]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [rowError, setRowError] = useState('');
  const [filter, setFilter] = useState('');
  /** The row Enter resumes, by native id: pages, filters and deletions move rows around. */
  const [activeId, setActiveId] = useState<string | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const ime = useImeGuard();
  const generation = useRef(0);
  const copyTimer = useRef<number | undefined>(undefined);
  const idCopyTimer = useRef<number | undefined>(undefined);
  const transport = snapshot.transport;
  const host = transport && transport.target !== 'local'
    ? transport.host ?? transport.name ?? t('sessions.acpHistoryHostLocal')
    : t('sessions.acpHistoryHostLocal');

  useEffect(() => () => {
    window.clearTimeout(copyTimer.current);
    window.clearTimeout(idCopyTimer.current);
  }, []);

  async function load(from: string | null) {
    const id = generation.current;
    setLoading(true);
    setCancelled(false);
    setLoadError('');
    try {
      const page = await onList(from);
      if (generation.current !== id) return;
      setSessions((current) => {
        const known = new Set(from ? current.map((item) => item.nativeId) : []);
        const fresh = (page.sessions ?? []).filter((item) => !known.has(item.nativeId));
        return from ? [...current, ...fresh] : fresh;
      });
      setCursor(page.nextCursor ?? null);
    } catch (value) {
      if (generation.current === id) setLoadError(errorText(value));
    } finally {
      if (generation.current === id) setLoading(false);
    }
  }

  /**
   * Stops waiting for the list: the answer still on its way is ignored, nothing is
   * deleted or resumed, and the conversation this dialog was opened from is untouched.
   */
  function cancelRead() {
    generation.current += 1;
    setLoading(false);
    setCancelled(true);
  }

  useEffect(() => {
    generation.current += 1;
    ime.reset();
    setSessions([]);
    setCursor(null);
    setConfirm(null);
    setActiveId(null);
    setRowError('');
    setLoadError('');
    setCancelled(false);
    setFilter('');
    setSummaryOpen(false);
    setSummaryDraft('');
    setSummaryCopied(false);
    setCopiedId(null);
    if (open && listable) void load(null);
    // A fresh list each time the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, listable]);

  /** Closing mid-read cancels it, so no answer arrives for a dialog that is gone. */
  function close() {
    if (loading) cancelRead();
    onClose();
  }

  async function remove(item: AcpNativeSession) {
    if (busy) return;
    setBusy(`delete:${item.nativeId}`);
    setRowError('');
    try {
      await onDelete(item.nativeId);
      setSessions((current) => current.filter((entry) => entry.nativeId !== item.nativeId));
      setConfirm(null);
      focusList();
    } catch (value) {
      setRowError(t('sessions.acpHistoryDeleteFailed', { reason: errorText(value) }));
    } finally { setBusy(''); }
  }

  // The row menu that asked is gone with its trigger: the keyboard goes to the safe answer.
  useEffect(() => {
    if (!confirm) return undefined;
    const frame = requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[data-acp-history-keep]')?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [confirm]);

  function cancelRemove(item: AcpNativeSession) {
    setConfirm(null);
    requestAnimationFrame(() => listRef.current
      ?.querySelector<HTMLElement>(`[data-native-id="${CSS.escape(item.nativeId)}"] [aria-haspopup="menu"]`)?.focus({ preventScroll: true }));
  }

  async function startNew() {
    if (busy || !onNewConversation) return;
    setBusy('new');
    setRowError('');
    try {
      await onNewConversation();
      onClose();
    } catch (value) {
      setRowError(errorText(value));
    } finally { setBusy(''); }
  }

  async function resume(item: AcpNativeSession) {
    if (busy) return;
    setBusy(`resume:${item.nativeId}`);
    setRowError('');
    try {
      await onResume(item.nativeId);
      onClose();
    } catch (value) {
      setRowError(errorText(value));
    } finally { setBusy(''); }
  }

  async function fork(item: AcpNativeSession) {
    if (busy || !supportsFork || !onFork) return;
    setBusy(`fork:${item.nativeId}`);
    setRowError('');
    try {
      await onFork(item.nativeId);
      onClose();
    } catch (value) {
      setRowError(errorText(value));
    } finally { setBusy(''); }
  }

  function openSummaryFallback() {
    const generated = buildAcpConversationSummary(snapshot, {
      toolName,
      locale: isZh ? 'zh' : 'en',
    });
    setSummaryDraft(generated);
    setSummaryOpen(true);
    setRowError('');
  }

  async function submitSummaryNew() {
    if (busy || !onNewWithSummary) return;
    const text = summaryDraft.trim();
    if (!text) return;
    setBusy('summary');
    setRowError('');
    try {
      await onNewWithSummary(text);
      onClose();
    } catch (value) {
      setRowError(errorText(value));
    } finally { setBusy(''); }
  }

  const skeleton = loading && !sessions.length;
  const filterable = sessions.length >= HISTORY_FILTER_FROM;
  const trimmedFilter = filter.trim().toLowerCase();
  const matchingSessions = filterable && trimmedFilter
    ? sessions.filter((item) => {
      const title = (item.title ?? '').toLowerCase();
      const cwd = (item.cwd ?? '').toLowerCase();
      const nativeId = (item.nativeId ?? '').toLowerCase();
      return title.includes(trimmedFilter) || cwd.includes(trimmedFilter) || nativeId.includes(trimmedFilter);
    })
    : sessions;
  const groups = byDirectory(matchingSessions);
  // The arrows walk the rows in the order they stand on screen.
  const visibleSessions = groups.flatMap((group) => group.sessions);
  const activeGone = activeId !== null && !visibleSessions.some((item) => item.nativeId === activeId);
  const hasSessions = sessions.length > 0;

  /** The keyboard's place in the list: the search box, or the list itself when it is short. */
  function focusList() {
    (filterRef.current ?? rootRef.current)?.focus({ preventScroll: true });
  }

  // A search box removed in the middle of a composition never says that it ended.
  useLayoutEffect(() => {
    if (!filterable) ime.reset();
  }, [filterable, ime.reset]);

  useEffect(() => {
    if (open && hasSessions) requestAnimationFrame(focusList);
  }, [open, hasSessions, filterable]);

  // A marked row that left the list takes the mark with it, also if it comes back later.
  useEffect(() => {
    if (activeGone) setActiveId(null);
  }, [activeGone]);

  // So does a delete question, unless its answer is already on the way to the agent.
  // Before paint, so the very next key already finds the list free.
  const confirmGone = confirm !== null && busy !== `delete:${confirm}` && !visibleSessions.some((item) => item.nativeId === confirm);
  useLayoutEffect(() => {
    if (!confirmGone) return;
    setConfirm(null);
    // The focused answer may have left with the row; focus placed elsewhere is not taken.
    if (document.activeElement?.matches('body, dialog')) focusList();
  }, [confirmGone]);

  /**
   * Keys an input method is using stop here, before the search box and the list see them.
   * Escape is also prevented, or the browser would go on to close the dialog.
   */
  function guardImeKeys(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!ime.isImeEvent(event)) return;
    event.stopPropagation();
    if (event.key === 'Escape') event.preventDefault();
  }

  function handleHistoryKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    // A row menu's keys reach here through its portal, already handled.
    if (event.defaultPrevented || summaryOpen || event.target instanceof HTMLTextAreaElement) return;
    const onButton = event.target instanceof HTMLElement && !!event.target.closest('button, [role="menu"]');
    if (!visibleSessions.length || busy || confirm) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // Enter then belongs to the marked row, not to the button the keyboard was on.
      if (onButton) focusList();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const from = visibleSessions.findIndex((item) => item.nativeId === activeId);
      const next = from < 0
        ? (step > 0 ? 0 : visibleSessions.length - 1)
        : (from + step + visibleSessions.length) % visibleSessions.length;
      setActiveId(visibleSessions[next].nativeId);
      listRef.current?.querySelectorAll<HTMLElement>('[data-native-id]')[next]?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.key === 'Enter' && !onButton) {
      const chosen = visibleSessions.find((item) => item.nativeId === activeId);
      if (chosen && !chosen.current) {
        event.preventDefault();
        void resume(chosen);
      }
    }
  }

  function renderRow(item: AcpNativeSession) {
    const title = item.title ? visibleControls(item.title) : t('sessions.acpHistoryUntitled');
    const updated = times.get(item.nativeId);
    const timestamp = updated ? t('sessions.acpHistoryUpdated', { time: updated.full }) : undefined;
    const asking = confirm === item.nativeId;
    const isCurrent = Boolean(item.current);
    const isOpenElsewhere = !isCurrent && Boolean(item.nativeId && openNativeIds?.has(item.nativeId));
    const isCopied = copiedId === item.nativeId;
    const canFork = supportsFork && !!onFork;
    const canDelete = deletable && !isCurrent && !isOpenElsewhere;
    const action = isOpenElsewhere ? t('sessions.acpHistorySwitchTo') : t('sessions.acpHistoryResume');
    const resuming = busy === `resume:${item.nativeId}`;
    const heading = <>
      <strong className={styles.historyTitle} title={title}>{title}</strong>
      {isCurrent && <span className={styles.historyState}>{t('sessions.acpHistoryCurrent')}</span>}
      {isOpenElsewhere && <span className={styles.historyState} data-acp-history-open-badge="">{t('sessions.acpHistoryOpenElsewhere')}</span>}
    </>;
    return <li
      key={item.nativeId}
      className={styles.historyRow}
      data-native-id={item.nativeId}
      data-acp-history-native-id={item.nativeId || undefined}
      data-current={isCurrent || undefined}
      data-open-elsewhere={isOpenElsewhere || undefined}
      data-active={item.nativeId === activeId || undefined}
      data-asking={asking || undefined}
      // Rows moving under a resting pointer also send mouse moves, without any movement.
      onMouseMove={(event) => { if (event.movementX || event.movementY) setActiveId(item.nativeId); }}
    >
      {asking ? <span className={styles.historyAsk} role="status">{t('sessions.acpHistoryDeleteAsk', { title })}</span> : <>
        {isCurrent ? <div className={styles.historyMain} aria-current="true">{heading}</div> : <button
          type="button"
          className={styles.historyMain}
          aria-label={`${action} ${title}`}
          aria-description={timestamp}
          title={timestamp}
          aria-busy={resuming || undefined}
          disabled={!!busy}
          data-acp-history-action={isOpenElsewhere ? 'switch' : 'resume'}
          onClick={() => void resume(item)}
        >{heading}</button>}
        {updated && <span className={styles.historyTime} title={timestamp}>{updated.short}</span>}
      </>}
      <div className={styles.historyActions}>
        {asking ? <>
          <Button size="sm" variant="danger" disabled={!!busy} onClick={() => void remove(item)}>{t('sessions.acpHistoryDeleteConfirm')}</Button>
          <Button size="sm" variant="ghost" data-acp-history-keep="" disabled={!!busy} onClick={() => cancelRemove(item)}>{t('sessions.acpHistoryDeleteCancel')}</Button>
        </> : <>
          {!isCurrent && busy !== `fork:${item.nativeId}` && <span className={styles.historyCue} aria-hidden="true">{resuming ? t('sessions.acpEndpointResuming') : action}</span>}
          {item.nativeId && <button
            type="button"
            className={styles.historyCopyIdBtn}
            data-acp-history-copy-id={item.nativeId}
            data-copied={isCopied || undefined}
            aria-label={t('sessions.acpHistoryCopyIdAria', { id: item.nativeId })}
            title={isCopied ? t('sessions.acpCopied') : `${t('sessions.acpHistoryCopyId')} (${item.nativeId})`}
            onClick={(event) => {
              event.stopPropagation();
              void writeClipboard(item.nativeId).then((ok) => {
                if (!ok) return;
                setCopiedId(item.nativeId);
                window.clearTimeout(idCopyTimer.current);
                idCopyTimer.current = window.setTimeout(() => setCopiedId(null), 1600);
              });
            }}
          >
            <Icon name={isCopied ? 'check' : 'copy'} size={12} aria-hidden="true" />
          </button>}
          {busy === `fork:${item.nativeId}` && <span className={styles.historyCue} role="status">{t('sessions.acpHistoryForking')}</span>}
          {(canFork || canDelete) && <RowMenu label={t('sessions.acpHistoryRowMenu', { title })} className={styles.historyMenuBtn}>
            {canFork && <button type="button" role="menuitem" disabled={!!busy} data-acp-history-fork="" onClick={() => void fork(item)}><Icon name="branch" size={14} /><span>{t('sessions.acpHistoryFork')}</span></button>}
            {canDelete && <button type="button" role="menuitem" data-danger="true" disabled={!!busy} onClick={() => setConfirm(item.nativeId)}><Icon name="trash" size={14} /><span>{t('sessions.acpHistoryDelete')}</span></button>}
          </RowMenu>}
        </>}
      </div>
    </li>;
  }

  const forkFallbackSection = !supportsFork && onNewWithSummary ? (
    <div className={styles.historyFallback} data-acp-fork-unsupported="">
      <div className={styles.historyFallbackHead}>
        <span className={styles.historyFallbackNote}>
          <Icon name="info" size={13} />
          <span>
            {isZh
              ? `${toolName} 未声明协议分叉（session/fork）能力；可通过带可编辑摘要的方式新建独立对话。`
              : `${toolName} did not declare protocol fork (session/fork) capability. You can start a new conversation with an editable summary instead.`}
          </span>
        </span>
        {!summaryOpen && <Button
          size="sm"
          variant="secondary"
          disabled={!!busy}
          data-acp-history-summary-new=""
          icon={<Icon name="plus" size={12} />}
          onClick={openSummaryFallback}
        >
          {isZh ? '带摘要新建会话' : 'New conversation with editable summary'}
        </Button>}
      </div>
      {summaryOpen && <div className={styles.historySummaryBox} data-acp-summary-panel="">
        <div className={styles.historySummaryLabel}>
          <strong>{isZh ? '新建独立对话 · 可编辑上下文摘要（非协议分叉）' : 'New conversation · Editable summary (not native fork)'}</strong>
          <span className={styles.historySummaryCount}>
            {summaryDraft.length} / {ACP_SUMMARY_MAX_CHARS}
          </span>
        </div>
        <textarea
          className={styles.historySummaryEditor}
          data-acp-summary-editor=""
          rows={7}
          maxLength={ACP_SUMMARY_MAX_CHARS}
          value={summaryDraft}
          disabled={busy === 'summary'}
          aria-label={isZh ? '可编辑会话摘要' : 'Editable conversation summary'}
          onChange={(event) => setSummaryDraft(event.currentTarget.value)}
        />
        <div className={styles.historySummaryFoot}>
          <div className={styles.historySummaryActions}>
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              icon={<Icon name="refresh" size={12} />}
              onClick={openSummaryFallback}
            >
              {isZh ? '重新生成' : 'Regenerate'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!summaryDraft.trim()}
              icon={<Icon name={summaryCopied ? 'check' : 'copy'} size={12} />}
              onClick={() => {
                void writeClipboard(summaryDraft).then((ok) => {
                  if (!ok) return;
                  setSummaryCopied(true);
                  window.clearTimeout(copyTimer.current);
                  copyTimer.current = window.setTimeout(() => setSummaryCopied(false), 1600);
                });
              }}
            >
              {summaryCopied ? t('sessions.acpCopied') : (isZh ? '复制摘要' : 'Copy summary')}
            </Button>
          </div>
          <div className={styles.historySummaryActions}>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy === 'summary'}
              onClick={() => setSummaryOpen(false)}
            >
              {t('sessions.acpHistoryDeleteCancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!!busy || !summaryDraft.trim()}
              data-acp-summary-confirm=""
              icon={<Icon name="plus" size={12} />}
              onClick={() => void submitSummaryNew()}
            >
              {busy === 'summary'
                ? (isZh ? '正在创建…' : 'Starting…')
                : (isZh ? '用摘要新建会话' : 'Start new conversation')}
            </Button>
          </div>
        </div>
      </div>}
    </div>
  ) : null;

  return <GuideDialog open={open} title={t('sessions.acpHistoryTitle', { tool: toolName })} hint={listable ? t('sessions.acpHistoryHint') : undefined} closeDisabled={busy.startsWith('resume:') || busy.startsWith('fork:') || busy === 'new' || busy === 'summary'} onClose={close}>
    <div
      ref={rootRef}
      className={styles.history}
      data-acp-history=""
      tabIndex={-1}
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
      onBlur={ime.reset}
      onKeyDownCapture={guardImeKeys}
      onKeyDown={handleHistoryKeyDown}
    >
      {!listable ? <>
        <div className={styles.historyNote} role="status" data-acp-history-unsupported="">
          <span>{t('sessions.acpHistoryUnsupported', { tool: toolName })}</span>
          {onNewConversation && <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void startNew()} icon={<Icon name="plus" size={12} />}>{t('sessions.acpNewConversation')}</Button>}
        </div>
        {forkFallbackSection}
        {rowError && <div className={styles.historyErrorBanner} role="alert" data-acp-history-error="">
          <Icon name="alert" size={13} aria-hidden="true" />
          <span>{rowError}</span>
        </div>}
      </> : <>
        {loadError && <div className={styles.historyNote} role="alert">
          <span>{t('sessions.acpHistoryFailed', { reason: loadError })}</span>
          <Button size="sm" variant="secondary" onClick={() => void load(sessions.length ? cursor : null)}>{t('sessions.acpHistoryRetry')}</Button>
        </div>}
        {cancelled && !loadError && <div className={styles.historyNote} role="status" data-acp-history-cancelled="">
          <span>{t('sessions.acpHistoryCancelled')}</span>
          <Button size="sm" variant="secondary" onClick={() => void load(sessions.length ? cursor : null)}>{t('sessions.acpHistoryRetry')}</Button>
        </div>}
        {rowError && <div className={styles.historyErrorBanner} role="alert" data-acp-history-error="">
          <Icon name="alert" size={13} aria-hidden="true" />
          <span>{rowError}</span>
        </div>}
        {!loadError && !loading && !cancelled && !sessions.length && <div className={styles.historyEmpty} role="status">
          <p className={styles.historyEmptyText}>{t('sessions.acpHistoryEmpty')}</p>
          {onNewConversation && <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void startNew()} icon={<Icon name="plus" size={12} />}>{t('sessions.acpNewConversation')}</Button>}
        </div>}
        {(loading || skeleton) && <div className={styles.historyNote} role="status" data-acp-history-reading="">
          <span>{t('sessions.acpHistoryLoadingFor', { tool: toolName, host })}</span>
          <Button size="sm" variant="secondary" data-acp-history-cancel="" onClick={cancelRead}>{t('sessions.acpHistoryCancel')}</Button>
        </div>}
        {/* Rows shaped like the list that is coming, so the dialog does not jump from
            one line of text to a full list when the answer arrives. */}
        {skeleton && <ul className={styles.historyList} aria-hidden="true" data-acp-history-skeleton="">
          {[0, 1, 2].map((index) => <li key={index} className={styles.historyRow}>
            <span className={`${styles.skeletonBar} ${styles.skeletonTitle}`} />
            <span className={styles.skeletonButton} />
          </li>)}
        </ul>}
        {filterable && <div className={styles.historyFilterRow} data-acp-history-filter="">
          <SearchField
            inputRef={filterRef}
            className={styles.historyFilter}
            size="sm"
            label={t('sessions.acpHistoryFilterPlaceholder')}
            placeholder={t('sessions.acpHistoryFilterPlaceholder')}
            value={filter}
            onChange={(value) => {
              setFilter(value);
              if (!value) filterRef.current?.focus();
            }}
          />
          {trimmedFilter && <span className={styles.historyFilterCount} data-acp-history-filter-count="">
            {t('sessions.acpHistoryFilterCount', { matched: visibleSessions.length, total: sessions.length })}
          </span>}
        </div>}
        {sessions.length > 0 && visibleSessions.length === 0 && <p className={styles.historyNote} role="status" data-acp-history-filter-empty="">{t('sessions.acpHistoryFilterEmpty')}</p>}
        {visibleSessions.length > 0 && <div ref={listRef} className={styles.historyScroll} data-acp-history-list="">
          {groups.map((group) => <section key={group.path} className={styles.historyGroup}>
            {(group.path || groups.length > 1) && <h3 className={styles.historyGroupPath} title={group.path || undefined}>
              <Icon name="folder" size={12} aria-hidden="true" />
              <span>{group.path || t('sessions.acpHistoryNoDirectory')}</span>
            </h3>}
            <ul className={styles.historyList} aria-label={group.path || t('sessions.acpHistory')}>{group.sessions.map(renderRow)}</ul>
          </section>)}
        </div>}
        <div className={styles.historyFoot}>
        {/* One footer: the next page, and a fresh read of the whole list without closing
            and reopening the dialog (the agent's history may have grown since it opened). */}
        {!loading && (sessions.length > 0 || (cursor && !loadError)) && <div className={styles.historyMore}>
          {visibleSessions.length > 0 && <span className={styles.historyKeyHint} aria-hidden="true">
            {t('sessions.acpHistoryKeyHint', { defaultValue: '↑↓ 选择 · Enter 恢复' })}
          </span>}
          <div className={styles.historyMoreActions}>
            {cursor && !loadError && <Button size="sm" variant="ghost" onClick={() => void load(cursor)}>{t('sessions.acpHistoryMore')}</Button>}
            {sessions.length > 0 && <Button size="sm" variant="ghost" data-acp-history-retry="" disabled={!!busy} onClick={() => void load(null)} icon={<Icon name="refresh" size={12} />}>{t('sessions.acpHistoryRefresh')}</Button>}
          </div>
        </div>}
        {forkFallbackSection}
        </div>
      </>}
    </div>
  </GuideDialog>;
}
