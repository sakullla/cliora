import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChildSession, HistoryDetail, HistoryMessage } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { MatchedText } from '../../components/MatchedText';
import { historyQuestion, needsOriginal } from '../../adapters/historyPrompts';
import { Icon } from '../../components/Icon';
import { Button, FilterChip, FoldButton, IconButton } from '../../components/ui';
import { writeClipboard } from '../../lib/clipboard';
import { nativeAvailable } from '../../lib/native';
import { contextExcerpt, redactContextText, safeTruncatePreservingSecrets } from '../../lib/contextText';
import type { SavedAsset } from '../../lib/savedAsset';
import { SessionDistillDialog, type SessionDistillKind as DistillKind, type SessionDistillRequest } from '../sessions/SessionDistillDialog';
import MessageMarkdown from './MessageMarkdown';
import { ChildCluster } from './SessionAssociation';
import { isInjected, isQuestion } from './messageKind';
import { readAgentNotice } from './agentNotice';
import { continuesRun, timelineRows, type RunHead } from './sessionTimeline';
import { parsePromptDisplay } from './promptPreview';
import { BlockHeightIndex, type VirtualRange } from './virtualBlocks';
import type { ReadingSettings } from './readingContext';
import i18n from '../../i18n';
import styles from './SessionReader.module.css';

const readerLocale = () => (i18n.language || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';

const CLAMP_LENGTH = 1800;
const VIRTUAL_THRESHOLD = 100;
const VIRTUAL_OVERSCAN_PX = 1100;
const noChildren: readonly ChildSession[] = [];

type DisplayBlock =
  | { kind: 'message'; item: HistoryMessage; continued: boolean; at: number | null; changedDay: boolean; date: string }
  | { kind: 'children'; items: ChildSession[]; at: number | null; changedDay: boolean; date: string };

function estimateBlockHeight(block: DisplayBlock): number {
  const dayHeight = block.changedDay ? 42 : 0;
  if (block.kind === 'children') return dayHeight + 88;
  const item = block.item;
  if (isInjected(item)) return dayHeight + 44;
  const clampedChars = Math.min(item.text.length, CLAMP_LENGTH);
  if (item.role === 'user') {
    return dayHeight + 68 + Math.min(260, Math.ceil(clampedChars / 44) * 24);
  }
  return dayHeight + 64 + Math.min(360, Math.ceil(clampedChars / 52) * 24);
}

const contextLabel = (item: HistoryMessage) => i18n.t(item.skillName ? 'records.reader.contextSkill' : item.kind === 'project_context' ? 'records.reader.contextProject' : item.kind === 'environment_context' ? 'records.reader.contextEnv' : 'records.reader.contextAgent');
const noticeStates = ['completed', 'errored', 'running', 'interrupted', 'shutdown'];
const noticeState = (state: string) => noticeStates.includes(state) ? i18n.t(`records.reader.noticeState.${state}`) : state;

function MessageTime({ item }: { item: HistoryMessage }) {
  const { t } = useTranslation();
  if (item.timestamp === null) return <time title={t('records.format.timeUnknown')}>{t('records.format.timeUnknown')}</time>;
  const approximate = item.timestampSource !== 'native';
  const source = item.timestampSource === 'turn' ? t('records.reader.timeTurn') : item.timestampSource === 'session' ? t('records.reader.timeSession') : t('records.reader.timeUnknown');
  return <time title={`${new Date(item.timestamp).toLocaleString(readerLocale())}${approximate ? ` · ${source}` : ''}`}>{approximate ? t('records.reader.approxPrefix') : ''}{new Date(item.timestamp).toLocaleTimeString(readerLocale(), { hour: '2-digit', minute: '2-digit' })}</time>;
}

function CopyMessage({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState('');
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(''), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <button type="button" className={styles.copyMessage} aria-label={copied || t('records.reader.copy')} title={t('records.reader.copy')} onClick={() => void writeClipboard(text).then((ok) => setCopied(ok ? t('records.reader.copied') : t('records.reader.copyFailed')))}>
    <Icon name={copied === t('records.reader.copied') ? 'check' : 'copy'} size={14} />{copied && <span role="status">{copied}</span>}
  </button>;
}

/** Text a program put into the conversation: one line that says what it is and opens in place. */
function InjectedMessage({ item, raw, query }: { item: HistoryMessage; raw: boolean; query: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const notice = useMemo(() => item.kind === 'agent_notification' ? readAgentNotice(item.text) : null, [item]);
  const lines = useMemo(() => item.text.trim().split('\n').length, [item]);
  // The raw view and a match need the text itself on the page; a search that misses it leaves it folded.
  const matchedBody = query && notice?.body.toLowerCase().includes(query.toLowerCase());
  const forced = raw || !!query;
  const shown = expanded || forced;
  const detail = [...(notice ? [notice.source.split(/[\\/]/).filter(Boolean).pop(), noticeState(notice.state)] : [item.skillName, t('records.reader.contextLines', { count: lines.toLocaleString() })])].filter(Boolean).join(' · ');
  return <>
    <div className={styles.contextRow}>
      <button type="button" className={styles.contextToggle} aria-expanded={shown} disabled={forced} onClick={() => setExpanded(!expanded)}>
        <Icon name={shown ? 'chevronDown' : 'chevronRight'} size={14} /><span>{contextLabel(item)}</span>{detail && <span className={styles.contextDetail} title={notice?.source || item.skillName || undefined}>{detail}</span>}{!forced && <span className="sr-only">{t(shown ? 'records.reader.collapse' : 'records.reader.expand')}</span>}
      </button>
      <CopyMessage text={item.text} />
      <MessageTime item={item} />
    </div>
    {shown && <div className={`${styles.prose} ${styles.contextProse}`}>
      {notice && !raw && (!query || matchedBody) ? <>
        <dl className={styles.noticeFacts}>{notice.source && <><dt>{t('records.reader.noticeSource')}</dt><dd><code>{notice.source}</code></dd></>}<dt>{t('records.reader.noticeStatus')}</dt><dd>{noticeState(notice.state)}</dd></dl>
        {notice.body && <MessageMarkdown text={notice.body} query={query} />}
      </> : <p className={styles.raw}><MatchedText text={item.text} query={query} literal /></p>}
    </div>}
  </>;
}

// Read only the first goal and recent non-injected conversation turns.
// A long response often carries its conclusion at the end.
function buildSessionExcerpt(detail: HistoryDetail): string {
  const recent: HistoryMessage[] = [];
  for (let index = detail.messages.length - 1; index >= 0 && recent.length < 8; index--) {
    const item = detail.messages[index];
    if (!isInjected(item) && (item.role === 'user' || item.role === 'assistant')) recent.push(item);
  }
  const goal = detail.messages.find(item => item.role === 'user' && !isInjected(item));
  if (goal && !recent.includes(goal)) recent[recent.length - 1] = goal;
  return recent.reverse()
    .map(item => `### ${item.role === 'user' ? 'User' : 'Assistant'}\n${contextExcerpt(redactContextText(item.text.trim()), 1200)}`)
    .join('\n\n');
}

const Message = memo(function Message({ item, toolId, toolName, raw, query, current, continued, renderMarkdown, questionNumber, onDistill }: {
  item: HistoryMessage; toolId: string; toolName: string; raw: boolean; query: string; current: boolean;
  /** Goes on where the message above stopped: same speaker, a few minutes later at most. */
  continued: boolean; renderMarkdown: boolean;
  /** 1-based prompt index across the full conversation (shown subtly beside user turns). */
  questionNumber?: number;
  onDistill?: (kind: DistillKind, content: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const user = item.role === 'user';
  const injected = isInjected(item);
  const named = !user && item.role !== 'assistant';
  const role = user ? t('records.reader.you') : item.role === 'assistant' ? toolName : (item.role === 'system' ? t('records.reader.roleSystem') : item.role === 'tool' ? t('records.reader.roleTool') : item.role);
  const [showOriginal, setShowOriginal] = useState(false);
  const question = useMemo(() => user && !injected ? historyQuestion(toolId, item.text) : null, [toolId, user, injected, item.text]);
  const contextHit = needsOriginal(item.text, question, query);
  const original = raw || contextHit || (question && showOriginal);
  const content = question && !original ? question : item.text;
  const foldable = content.length > CLAMP_LENGTH && !query && !original;
  const clamped = foldable && !expanded;
  const text = clamped ? content.slice(0, CLAMP_LENGTH) : content;
  const parsedUser = useMemo(() => (user && !injected && !raw) ? parsePromptDisplay(text) : null, [user, injected, raw, text]);
  const showAttachments = parsedUser && parsedUser.attachments.length > 0
    && (!query || parsedUser.text.toLowerCase().includes(query.toLowerCase()));
  return <article className={styles.message} data-message-id={item.id} data-role={item.role} data-context={injected || undefined} data-continued={continued || undefined} data-current-match={current || undefined}>
    {injected ? <InjectedMessage item={item} raw={raw} query={query} /> : <div className={user ? styles.userColumn : styles.messageContent}>
      {/* The side of the page tells the two speakers apart; only another role is written out. The time and
          the copy button show while the message is pointed at or focused, and always without hover. */}
      <header className={styles.messageHead} data-named={named || undefined}>
        {named && <Icon name={item.role === 'tool' ? 'terminal' : 'info'} size={14} />}
        <strong className={named ? undefined : 'sr-only'}>{role}</strong>
        {questionNumber !== undefined && <span className={styles.turnIndex} aria-hidden="true">#{questionNumber.toLocaleString()}</span>}
        <MessageTime item={item} />
        <CopyMessage text={content} />
        {onDistill && <span className={styles.distillActions}>
          <button type="button" className={styles.distillBtn} data-distill-action="prompt" aria-label={t('records.reader.distillPrompt')} title={t('records.reader.distillPrompt')} onClick={() => onDistill('prompt', content)}><Icon name="file" size={13} /></button>
          <button type="button" className={styles.distillBtn} data-distill-action="memory" aria-label={t('records.reader.distillMemory')} title={t('records.reader.distillMemory')} onClick={() => onDistill('memory', content)}><Icon name="archive" size={13} /></button>
          <button type="button" className={styles.distillBtn} data-distill-action="skill" aria-label={t('records.reader.distillSkill')} title={t('records.reader.distillSkill')} onClick={() => onDistill('skill', content)}><Icon name="package" size={13} /></button>
        </span>}
      </header>
      {question && !raw && <button type="button" className={styles.promptContext}
        data-prompt-original="" aria-expanded={!!original} disabled={contextHit}
        onClick={() => setShowOriginal(!showOriginal)}>
        <Icon name={original ? 'chevronDown' : 'chevronRight'} size={13} />
        {contextHit ? t('records.reader.contextHit') : showOriginal ? t('records.reader.questionOnly')
          : t('records.reader.originalWithContext', { count: item.text.length.toLocaleString() })}
      </button>}
      <div className={`${styles.prose} ${user ? styles.userBubble : ''} ${clamped ? styles.clamped : ''}`}>
        {showAttachments ? (
          <>
            <div className={styles.promptAttachments}>
              {parsedUser.attachments.map((att, idx) => (
                <span key={`${att.label}-${idx}`} className={styles.promptChip} title={att.path ?? att.label}>
                  <Icon name="image" size={12} />
                  <span>{att.label}</span>
                </span>
              ))}
            </div>
            {parsedUser.text && <p className={styles.raw}><MatchedText text={parsedUser.text} query={query} literal /></p>}
          </>
        ) : raw || user || !renderMarkdown || (!!query && text.length > 32_000) ? <p className={styles.raw}><MatchedText text={text} query={query} literal /></p>
          : <MessageMarkdown text={text} query={query} />}
      </div>
      {foldable && <FoldButton className={styles.expand} expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t('records.reader.collapseLong') : t('records.reader.expandFull', { count: content.length.toLocaleString() })}</FoldButton>}
    </div>}
  </article>;
});

/** What the reader adds to the bar of the page around it. */
export type ReaderTools = {
  /** How many messages are shown, for the line under the title. */
  count: ReactNode;
  find: ReactNode;
  /** The reading entries of the More menu. */
  reading: ReactNode;
};

export function SessionReader({ detail, toolName, children = noChildren, onOpenChild, visit, context, onContextChange, head, intro, notice, jumpRef, onActiveQuestion, outline, moreRef, distillEnabled = true, tools: adapterTools, onOpenSaved }: {
  detail: HistoryDetail;
  toolName: string;
  children?: readonly ChildSession[];
  onOpenChild?: (key: string) => void;
  /** Reading settings saved when this conversation was last read; restored on mount only. */
  context?: ReadingSettings;
  /** Entered from a record search result. Its position is kept apart from normal reading. */
  visit?: { query: string; current: number; onReturn: () => void };
  onContextChange?: (settings: ReadingSettings) => void;
  /** Title, main action and More menu of the conversation: the sticky bar, in view at any place. */
  head: (tools: ReaderTools) => ReactNode;
  /** What is known about the conversation, above its first message. It scrolls away with the text. */
  intro?: ReactNode;
  /** Feedback about the shown conversation, kept in the sticky bar. */
  notice?: ReactNode;
  /** Receives the jump to one message, for an outline outside the reader. */
  jumpRef?: RefObject<((id: string) => void) | null>;
  /** Reports the active prompt ID in O(log N) so external outlines never scan thousands of DOM nodes. */
  onActiveQuestion?: (id: string | null) => void;
  /** The question outline for the More menu, where it has no column of its own. */
  outline?: ReactNode;
  /** The More menu that `head` draws; an entry that leads into the text closes it. */
  moreRef: RefObject<HTMLDetailsElement | null>;
  /** Whether local knowledge distillation actions (Prompt/Memory/Skill) are available. */
  distillEnabled?: boolean;
  /** Known CLI adapters for Memory distillation targets; loaded lazily if omitted. */
  tools?: AdapterDescriptor[];
  /** Opens a prompt, memory or Skill that was just saved from this session. */
  onOpenSaved?: (asset: SavedAsset) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(context?.query ?? visit?.query ?? '');
  const [findOpen, setFindOpen] = useState(context?.findOpen ?? !!visit);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  // Only a find the reader opens takes focus; a restored find stays where it was.
  const focusFind = useRef(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [onlyQuestions, setOnlyQuestions] = useState(context?.onlyQuestions ?? false);
  const [raw, setRaw] = useState(context?.raw ?? false);
  const [current, setCurrent] = useState(context?.current ?? visit?.current ?? 0);
  const initialVisit = useRef(!!visit && !context);
  const initialSearch = findOpen ? query.trim() : '';
  const findKey = useRef(`${initialSearch}\u0000${context?.onlyQuestions ?? false}`);
  const contextChange = useRef(onContextChange); contextChange.current = onContextChange;
  const activeQuestionCallback = useRef(onActiveQuestion); activeQuestionCallback.current = onActiveQuestion;
  const lastReportedActive = useRef<string | null | undefined>(undefined);
  const reportActive = useCallback((id: string | null) => {
    if (lastReportedActive.current === id) return;
    lastReportedActive.current = id;
    activeQuestionCallback.current?.(id);
  }, []);

  useEffect(() => { contextChange.current?.({ query, findOpen, onlyQuestions, raw, current }); }, [query, findOpen, onlyQuestions, raw, current]);
  useEffect(() => {
    if (!findOpen || !focusFind.current) return;
    focusFind.current = false;
    findInput.current?.focus();
    findInput.current?.select();
  }, [findOpen]);
  useEffect(() => {
    const element = toolbarRef.current;
    if (!element) return;
    const measure = () => setToolbarHeight(element.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const root = useRef<HTMLDivElement>(null);
  const canDistill = distillEnabled && nativeAvailable;
  const [distill, setDistill] = useState<SessionDistillRequest | null>(null);
  useEffect(() => { setDistill(null); }, [detail.session.id, canDistill]);
  const openDistill = useCallback((kind: DistillKind, fallbackText?: string) => {
    const selection = window.getSelection();
    const selected = selection?.rangeCount && messagesRef.current?.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.toString().trim() : '';
    const content = selected || fallbackText?.trim() || buildSessionExcerpt(detail);
    const title = detail.session.title || content.split(/\r?\n/, 1)[0] || toolName;
    setDistill({
      kind, content, fromSelection: Boolean(selected),
      title: safeTruncatePreservingSecrets(redactContextText(title.trim()), 120),
      sourceToolId: detail.session.toolId, tags: toolName,
      projectPath: detail.effectiveCwd ?? detail.session.cwd ?? null,
    });
  }, [detail, toolName]);

  const handleMessageDistill = useCallback((kind: DistillKind, content: string) => {
    openDistill(kind, content);
  }, [openDistill]);

  const steppedPrompt = useRef<{ index: number; scrollTop: number } | null>(null);
  const [rendered, setRendered] = useState(() => new Set(detail.messages.slice(0, 8).map((item) => item.id)));
  const search = findOpen ? query.trim() : '';

  // Map every user question across the full conversation to its 1-based turn index (#1..#N).
  const questionNumberById = useMemo(() => {
    const map = new Map<string, number>();
    let n = 0;
    for (const item of detail.messages) {
      if (isQuestion(item)) {
        n += 1;
        map.set(item.id, n);
      }
    }
    return map;
  }, [detail.messages]);
  const showTurnNumbers = questionNumberById.size > 1;

  const visible = useMemo(() => detail.messages.filter((item) => !onlyQuestions || isQuestion(item)), [detail.messages, onlyQuestions]);
  const userPromptIds = useMemo(
    () => visible.filter(isQuestion).map((item) => item.id),
    [visible],
  );
  const rows = useMemo(() => timelineRows(visible, onlyQuestions ? [] : children), [visible, children, onlyQuestions]);
  const displayBlocks = useMemo<DisplayBlock[]>(() => {
    const blocks: DisplayBlock[] = [];
    let head: RunHead | null = null;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const stamp = row.at;
      const previous = index === 0 ? undefined : rows[index - 1];
      const previousStamp = previous?.at;
      const changedDay = previousStamp === undefined || (previousStamp === null ? 'unknown' : new Date(previousStamp).toDateString()) !== (stamp === null ? 'unknown' : new Date(stamp).toDateString());
      const date = !changedDay ? '' : stamp === null ? t('records.reader.dateUnknown') : new Date(stamp).toLocaleDateString(readerLocale(), { year: 'numeric', month: 'long', day: 'numeric' });
      if (row.kind === 'child') {
        head = null;
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'children' && !changedDay) {
          last.items.push(row.child);
        } else {
          blocks.push({ kind: 'children', items: [row.child], at: stamp, changedDay, date });
        }
      } else {
        const continued = !changedDay && continuesRun(head, row.item);
        if (!continued) head = isInjected(row.item) ? null : { role: row.item.role, at: row.item.timestamp };
        blocks.push({ kind: 'message', item: row.item, continued, at: stamp, changedDay, date });
      }
    }
    return blocks;
  }, [rows, t]);

  const blockIndexById = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < displayBlocks.length; i++) {
      const block = displayBlocks[i];
      if (block.kind === 'message') map.set(block.item.id, i);
    }
    return map;
  }, [displayBlocks]);

  const questionBlocks = useMemo(() => {
    const list: Array<{ id: string; blockIndex: number }> = [];
    for (let i = 0; i < displayBlocks.length; i++) {
      const block = displayBlocks[i];
      if (block.kind === 'message' && isQuestion(block.item)) {
        list.push({ id: block.item.id, blockIndex: i });
      }
    }
    return list;
  }, [displayBlocks]);

  const virtualized = displayBlocks.length > VIRTUAL_THRESHOLD;
  const heightIndex = useMemo(
    () => virtualized ? new BlockHeightIndex(displayBlocks.map(estimateBlockHeight)) : null,
    [virtualized, displayBlocks],
  );
  const pinnedIndexRef = useRef(-1);
  const settlingJumpRef = useRef<{ id: string; align: 'start' | 'center' | 'end'; focusMark: boolean; until: number } | null>(null);
  const [virtualRange, setVirtualRange] = useState<VirtualRange>(() =>
    heightIndex ? heightIndex.rangeForViewport(0, 800, VIRTUAL_OVERSCAN_PX) : { start: 0, end: displayBlocks.length - 1, topPad: 0, bottomPad: 0, totalHeight: 0 },
  );

  // Keep virtualRange synchronized whenever displayBlocks/heightIndex changes.
  useLayoutEffect(() => {
    if (!heightIndex) return;
    const scroller = root.current?.parentElement;
    const listTop = messagesRef.current?.offsetTop ?? 0;
    const relScroll = Math.max(0, (scroller?.scrollTop ?? 0) - listTop);
    const viewH = scroller?.clientHeight || 800;
    setVirtualRange(heightIndex.rangeForViewport(relScroll, viewH, VIRTUAL_OVERSCAN_PX, pinnedIndexRef.current));
  }, [heightIndex]);

  // Compute the active question ID efficiently (binary search in virtual mode, small scan otherwise).
  const computeActiveQuestion = useCallback((): string | null => {
    const scroller = root.current?.parentElement;
    if (!scroller || !questionBlocks.length) return null;
    if (settlingJumpRef.current && performance.now() <= settlingJumpRef.current.until) {
      if (userPromptIds.includes(settlingJumpRef.current.id)) return settlingJumpRef.current.id;
    }
    if (steppedPrompt.current && Math.abs(steppedPrompt.current.scrollTop - scroller.scrollTop) <= 4) {
      return userPromptIds[steppedPrompt.current.index] ?? questionBlocks[0].id;
    }
    const liveToolbarHeight = toolbarRef.current?.offsetHeight ?? toolbarHeight;
    const anchorOffset = liveToolbarHeight > 0 ? liveToolbarHeight + 24 : 152;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const edge = scrollerTop + anchorOffset;

    if (virtualized && heightIndex) {
      const listTop = messagesRef.current?.offsetTop ?? 0;
      const targetRel = scroller.scrollTop - listTop + anchorOffset;
      let lo = 0;
      let hi = questionBlocks.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const off = heightIndex.offsetOf(questionBlocks[mid].blockIndex);
        if (off <= targetRel) { best = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      // Refine using mounted question nodes near `best` for pixel-accurate tracking.
      const mounted = root.current?.querySelectorAll<HTMLElement>('[data-message-id][data-role="user"]:not([data-context])');
      if (mounted && mounted.length) {
        let matched: string | null = null;
        for (const node of mounted) {
          if (node.getBoundingClientRect().top <= edge) matched = node.dataset.messageId ?? null;
          else break;
        }
        if (matched) return matched;
      }
      return questionBlocks[best]?.id ?? questionBlocks[0].id;
    }

    const questions = root.current?.querySelectorAll<HTMLElement>('[data-message-id][data-role="user"]:not([data-context])');
    if (!questions?.length) return questionBlocks[0].id;
    let active = questions[0];
    for (const q of questions) {
      if (q.getBoundingClientRect().top > edge) break;
      active = q;
    }
    return active.dataset.messageId ?? null;
  }, [questionBlocks, userPromptIds, toolbarHeight, virtualized, heightIndex]);

  // Drive virtual window + active question tracking on scroll in one rAF pass.
  useEffect(() => {
    const scroller = root.current?.parentElement;
    if (!scroller) return;
    let frame = 0;
    const sync = () => {
      frame = 0;
      if (virtualized && heightIndex) {
        const listTop = messagesRef.current?.offsetTop ?? 0;
        const relScroll = Math.max(0, scroller.scrollTop - listTop);
        const viewH = scroller.clientHeight || 800;
        const next = heightIndex.rangeForViewport(relScroll, viewH, VIRTUAL_OVERSCAN_PX, pinnedIndexRef.current);
        setVirtualRange((prev) =>
          prev.start === next.start && prev.end === next.end && Math.abs(prev.topPad - next.topPad) < 1 && Math.abs(prev.bottomPad - next.bottomPad) < 1
            ? prev
            : next,
        );
      }
      reportActive(computeActiveQuestion());
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const stopSettling = () => { settlingJumpRef.current = null; };
    for (const eventName of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) {
      scroller.addEventListener(eventName, stopSettling, { passive: true });
    }
    schedule();
    scroller.addEventListener('scroll', schedule, { passive: true });
    let resizeObserver: ResizeObserver | undefined;
    if (virtualized && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(schedule);
      resizeObserver.observe(scroller);
    }
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      for (const eventName of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) {
        scroller.removeEventListener(eventName, stopSettling);
      }
      resizeObserver?.disconnect();
    };
  }, [virtualized, heightIndex, computeActiveQuestion, reportActive]);

  // Measure mounted virtual blocks via ResizeObserver with scroll-anchor compensation for blocks above viewport.
  useEffect(() => {
    if (!virtualized || !heightIndex || !messagesRef.current || typeof ResizeObserver === 'undefined') return;
    const container = messagesRef.current;
    let patchFrame = 0;
    const schedulePatch = () => {
      if (patchFrame) return;
      patchFrame = requestAnimationFrame(() => {
        patchFrame = 0;
        const scroller = root.current?.parentElement;
        if (!scroller) return;
        const listTop = container.offsetTop;
        const relScroll = Math.max(0, scroller.scrollTop - listTop);
        const viewH = scroller.clientHeight || 800;
        setVirtualRange(heightIndex.rangeForViewport(relScroll, viewH, VIRTUAL_OVERSCAN_PX, pinnedIndexRef.current));
      });
    };
    const observer = new ResizeObserver((entries) => {
      const scroller = root.current?.parentElement;
      const listTop = container.offsetTop;
      let scrollDelta = 0;
      let changed = false;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const idx = Number(el.dataset.blockIndex);
        if (!Number.isInteger(idx)) continue;
        const measured = el.getBoundingClientRect().height;
        if (measured <= 0) continue;
        const blockTop = listTop + heightIndex.offsetOf(idx);
        const delta = heightIndex.setHeight(idx, measured);
        if (delta !== 0) {
          changed = true;
          if (scroller && blockTop < scroller.scrollTop - 1) {
            scrollDelta += delta;
          }
        }
      }
      const settling = settlingJumpRef.current;
      if (settling && performance.now() <= settling.until) {
        const jumpNode = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(settling.id)}"]`);
        if (jumpNode) {
          const target = settling.focusMark ? (jumpNode.querySelector('mark') ?? jumpNode) : jumpNode;
          target.scrollIntoView({ block: settling.align, behavior: 'instant' });
          if (userPromptIds.includes(settling.id)) {
            steppedPrompt.current = { index: userPromptIds.indexOf(settling.id), scrollTop: scroller?.scrollTop ?? 0 };
          }
        }
      } else if (scroller && Math.abs(scrollDelta) >= 1) {
        scroller.scrollTop += scrollDelta;
      }
      if (changed) schedulePatch();
    });
    container.querySelectorAll<HTMLElement>('[data-block-index]').forEach((el) => observer.observe(el));
    return () => {
      cancelAnimationFrame(patchFrame);
      observer.disconnect();
    };
  }, [virtualized, heightIndex, virtualRange.start, virtualRange.end]);

  const matches = useMemo(() => {
    if (!search) return [];
    const lower = search.toLowerCase();
    return visible.filter(item => item.text.toLowerCase().includes(lower)).map(item => ({ item }));
  }, [visible, search]);
  // A restored match index is clamped when the conversation now has fewer matches.
  const selected = matches.length ? Math.min(current, matches.length - 1) : 0;

  // Deferred Markdown observer for non-virtualized (small) sessions; virtualized sessions render mounted rows directly.
  useEffect(() => {
    if (virtualized) return;
    const observer = new IntersectionObserver((entries) => {
      const ids = entries.filter((entry) => entry.isIntersecting).map((entry) => {
        observer.unobserve(entry.target);
        return (entry.target as HTMLElement).dataset.messageId!;
      });
      if (ids.length) setRendered((old) => new Set([...old, ...ids]));
    }, { root: root.current?.parentElement, rootMargin: '600px 0px' });
    root.current?.querySelectorAll('[data-role="assistant"]').forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [virtualized, detail.messages, onlyQuestions]);

  const scrollToMessageId = useCallback((id: string, align: 'start' | 'center' | 'end', focusMark = false, onSettled?: () => void) => {
    const blockIdx = blockIndexById.get(id);
    if (blockIdx === undefined) return;
    const scroller = root.current?.parentElement;
    if (!virtualized || !heightIndex || !scroller) {
      const node = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      const target = focusMark ? (node?.querySelector('mark') ?? node) : node;
      target?.scrollIntoView({ block: align, behavior: 'instant' });
      onSettled?.();
      return;
    }
    pinnedIndexRef.current = blockIdx;
    settlingJumpRef.current = { id, align, focusMark, until: performance.now() + 320 };
    const listTop = messagesRef.current?.offsetTop ?? 0;
    const liveToolbar = (toolbarRef.current?.offsetHeight ?? toolbarHeight) + 16;
    const blockTop = listTop + heightIndex.offsetOf(blockIdx);
    const blockH = heightIndex.heightOf(blockIdx);
    const viewH = scroller.clientHeight || 800;
    const targetScrollTop = align === 'center'
      ? Math.max(0, blockTop - Math.max(liveToolbar, (viewH - blockH) / 2))
      : align === 'end'
        ? Math.max(0, blockTop + blockH - viewH + 24)
        : Math.max(0, blockTop - liveToolbar);
    scroller.scrollTop = targetScrollTop;
    const relScroll = Math.max(0, targetScrollTop - listTop);
    setVirtualRange(heightIndex.rangeForViewport(relScroll, viewH, VIRTUAL_OVERSCAN_PX, blockIdx));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const node = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        const target = focusMark ? (node?.querySelector('mark') ?? node) : node;
        target?.scrollIntoView({ block: align, behavior: 'instant' });
        pinnedIndexRef.current = -1;
        onSettled?.();
      });
    });
  }, [blockIndexById, virtualized, heightIndex, toolbarHeight]);

  function revealMatch(id: string) {
    scrollToMessageId(id, 'center', true);
  }
  function jump(index: number) {
    if (!matches.length) return;
    const next = (index + matches.length) % matches.length;
    setCurrent(next);
    revealMatch(matches[next].item.id);
  }
  function jumpFirst() {
    const first = visible[0];
    if (!first) return;
    steppedPrompt.current = null;
    const scroller = root.current?.parentElement;
    if (scroller) scroller.scrollTo({ top: 0, behavior: 'instant' });
    else scrollToMessageId(first.id, 'start');
    reportActive(userPromptIds[0] ?? null);
  }
  function jumpLatest() {
    const latest = visible[visible.length - 1];
    if (!latest) return;
    steppedPrompt.current = null;
    if (!virtualized) setRendered((old) => new Set([...old, latest.id]));
    scrollToMessageId(latest.id, 'end', false, () => {
      reportActive(userPromptIds[userPromptIds.length - 1] ?? null);
    });
  }
  function revealQuestionById(id: string) {
    const targetIndex = userPromptIds.indexOf(id);
    if (!virtualized) {
      const messageIndex = detail.messages.findIndex((item) => item.id === id);
      const nextReply = messageIndex >= 0 ? detail.messages[messageIndex + 1] : undefined;
      if (nextReply?.role === 'assistant') setRendered((old) => old.has(nextReply.id) ? old : new Set([...old, nextReply.id]));
    }
    reportActive(id);
    scrollToMessageId(id, 'start', false, () => {
      if (targetIndex >= 0) {
        steppedPrompt.current = { index: targetIndex, scrollTop: root.current?.parentElement?.scrollTop ?? 0 };
      }
    });
  }
  function stepQuestion(direction: -1 | 1) {
    if (userPromptIds.length < 2 || !root.current) return;
    const scroller = root.current.parentElement;
    const lastStep = steppedPrompt.current;
    let targetIndex: number;
    if (lastStep && lastStep.index < userPromptIds.length && Math.abs((scroller?.scrollTop ?? 0) - lastStep.scrollTop) <= 4) {
      targetIndex = (lastStep.index + direction + userPromptIds.length) % userPromptIds.length;
    } else {
      const activeId = computeActiveQuestion();
      const activeIndex = activeId ? userPromptIds.indexOf(activeId) : 0;
      const base = activeIndex >= 0 ? activeIndex : 0;
      targetIndex = (base + direction + userPromptIds.length) % userPromptIds.length;
    }
    revealQuestionById(userPromptIds[targetIndex]);
  }
  useEffect(() => {
    if (!jumpRef) return;
    jumpRef.current = (id) => {
      if (userPromptIds.includes(id)) revealQuestionById(id);
      else scrollToMessageId(id, 'start');
    };
    return () => { jumpRef.current = null; };
  });
  useEffect(() => {
    // The restored match and scroll place belong to the page; only a changed find or filter
    // starts again from the first match.
    const key = `${search}\u0000${onlyQuestions}`;
    if (initialVisit.current) {
      initialVisit.current = false;
      if (matches[selected]) revealMatch(matches[selected].item.id);
      return;
    }
    if (findKey.current === key) return;
    findKey.current = key;
    setCurrent(0);
    if (search && matches.length) revealMatch(matches[0].item.id);
  }, [search, onlyQuestions]);

  const currentMatch = matches[selected]?.item.id;
  const matchingIds = useMemo(() => new Set(matches.map(({ item }) => item.id)), [matches]);
  const renderStart = virtualized ? virtualRange.start : 0;
  const renderEnd = virtualized ? Math.min(displayBlocks.length - 1, virtualRange.end) : displayBlocks.length - 1;

  // The bar changes with the page around it; the transcript only with what it shows.
  const transcript = useMemo(() => {
    const nodes: ReactNode[] = [];
    for (let index = renderStart; index <= renderEnd; index++) {
      const block = displayBlocks[index];
      if (!block) continue;
      const divider = block.changedDay && <div className={styles.dayDivider}><span>{block.date}</span></div>;
      if (block.kind === 'children') {
        nodes.push(
          <div key={`children:${block.items[0].key}:${index}`} className={styles.blockWrap} data-block-index={virtualized ? index : undefined}>
            {divider}
            {onOpenChild && <ChildCluster items={block.items} onOpen={onOpenChild} />}
          </div>,
        );
      } else {
        const { item } = block;
        const qNum = showTurnNumbers ? questionNumberById.get(item.id) : undefined;
        nodes.push(
          <div key={item.id} className={styles.blockWrap} data-block-index={virtualized ? index : undefined}>
            {divider}
            <Message
              item={item}
              toolId={detail.session.toolId}
              toolName={toolName}
              raw={raw}
              query={matchingIds.has(item.id) ? search : ''}
              current={currentMatch === item.id}
              continued={block.continued}
              renderMarkdown={virtualized || rendered.has(item.id)}
              questionNumber={qNum}
              onDistill={canDistill ? handleMessageDistill : undefined}
            />
          </div>,
        );
      }
    }
    return nodes;
  }, [displayBlocks, renderStart, renderEnd, virtualized, onOpenChild, detail.session.toolId, toolName, raw, search, matchingIds, currentMatch, rendered, showTurnNumbers, questionNumberById, canDistill, handleMessageDistill]);

  const closeOptions = () => {
    const menu = moreRef.current;
    if (!menu) return;
    menu.querySelector('summary')?.focus({ preventScroll: true });
    menu.open = false;
  };
  const indexed = detail.session.messageCount > detail.messages.length;
  function closeFind() {
    if (visit) { visit.onReturn(); return; }
    setFindOpen(false);
    findButton.current?.focus({ preventScroll: true });
  }
  const tools: ReaderTools = {
    count: <span title={indexed ? t('records.reader.indexedTitle') : undefined}>{t('records.reader.messageCount', { count: visible.length.toLocaleString() })}{indexed ? ` · ${t('records.reader.indexed', { count: detail.session.messageCount.toLocaleString() })}` : ''}</span>,
    find: <IconButton ref={findButton} size="sm" variant="ghost" data-reader-find="" aria-label={t('records.reader.findAria')} title={t('records.reader.findAria')} aria-expanded={findOpen} icon={<Icon name="search" size={16} />} onClick={() => { if (findOpen) closeFind(); else { focusFind.current = true; setFindOpen(true); } }} />,
    reading: <div className={styles.readingMenu} role="group" aria-label={t('records.reader.options')}>
      {outline && <>
        <button type="button" aria-expanded={outlineOpen} onClick={() => setOutlineOpen((open) => !open)}><Icon name="list" size={14} />{t('records.outline.title')}<Icon name={outlineOpen ? 'chevronDown' : 'chevronRight'} size={14} /></button>
        {outlineOpen && <div className={styles.menuOutline}>{outline}</div>}
      </>}
      {/* Steps keep the menu open: the next question is one more click away. */}
      {!onlyQuestions && userPromptIds.length > 1 && <div className={styles.menuPair}>
        <button type="button" title={t('records.reader.prevQuestionTitle')} onClick={() => stepQuestion(-1)}><Icon name="arrowUp" size={14} />{t('records.reader.prevQuestion')}</button>
        <button type="button" title={t('records.reader.nextQuestionTitle')} onClick={() => stepQuestion(1)}><Icon name="arrowDown" size={14} />{t('records.reader.nextQuestion')}</button>
      </div>}
      <div className={styles.menuPair}><button type="button" title={t('records.reader.firstTitle')} onClick={() => { closeOptions(); jumpFirst(); }}><Icon name="chevronUp" size={14} />{t('records.reader.first')}</button>
      <button type="button" title={t('records.reader.latestTitle')} onClick={() => { closeOptions(); jumpLatest(); }}><Icon name="chevronDown" size={14} />{t('records.reader.latest')}</button></div>
      <label><input type="checkbox" checked={onlyQuestions} onChange={(event) => setOnlyQuestions(event.target.checked)} />{t('records.reader.onlyQuestions')}</label>
      <label><input type="checkbox" checked={raw} onChange={(event) => setRaw(event.target.checked)} />{t('records.reader.showRaw')}</label>
      {canDistill && <div className={styles.menuDivider}>
        <div className={styles.menuGroupTitle}>{t('records.reader.distillGroup')}</div>
        <button type="button" data-reader-distill="prompt" onClick={() => { closeOptions(); openDistill('prompt'); }}><Icon name="file" size={14} />{t('records.reader.distillPrompt')}</button>
        <button type="button" data-reader-distill="memory" onClick={() => { closeOptions(); openDistill('memory'); }}><Icon name="archive" size={14} />{t('records.reader.distillMemory')}</button>
        <button type="button" data-reader-distill="skill" onClick={() => { closeOptions(); openDistill('skill'); }}><Icon name="package" size={14} />{t('records.reader.distillSkill')}</button>
      </div>}
    </div>,
  };

  return <div className={styles.reader} data-reader-root="" data-virtual={virtualized || undefined} aria-label={t('records.reader.label')} ref={root} style={toolbarHeight > 0 ? { '--reader-toolbar-h': `${toolbarHeight + 16}px` } as CSSProperties : undefined}>
    <div ref={toolbarRef} className={styles.readerToolbar} data-reader-bar="">
      {head(tools)}
      {(onlyQuestions || raw) && <div className={styles.readerState}>
        {onlyQuestions && <FilterChip size="sm" active title={t('records.page.chipTitle')} onClick={() => setOnlyQuestions(false)}><span>{t('records.reader.onlyQuestions')}</span><Icon name="close" size={12} /></FilterChip>}
        {raw && <FilterChip size="sm" active title={t('records.page.chipTitle')} onClick={() => setRaw(false)}><span>{t('records.reader.showRaw')}</span><Icon name="close" size={12} /></FilterChip>}
      </div>}
      {findOpen && <div className={styles.findRow}>
        <div className={styles.find} data-field-frame="">
        <Icon name="search" size={14} /><input ref={findInput} data-reader-query="" title={t('records.reader.findHint')} aria-label={t('records.reader.findAria')} placeholder={t('records.reader.findPlaceholder')} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') { event.preventDefault(); jump(selected + (event.shiftKey ? -1 : 1)); }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); }
        }} />
        {search && <><span role="status">{matches.length ? t('records.reader.matchCount', { current: selected + 1, total: matches.length }) : t('records.reader.noMatch')}</span><button type="button" disabled={!matches.length} aria-label={t('records.reader.prevMatch')} title={`${t('records.reader.prevMatch')} (Shift+Enter)`} onClick={() => jump(selected - 1)}><Icon name="arrowUp" size={14} /></button><button type="button" disabled={!matches.length} aria-label={t('records.reader.nextMatch')} title={`${t('records.reader.nextMatch')} (Enter)`} onClick={() => jump(selected + 1)}><Icon name="arrowDown" size={14} /></button><button type="button" className={styles.findClear} aria-label={t('records.reader.clearFind')} title={t('records.reader.clearFind')} onClick={() => { setQuery(''); findInput.current?.focus(); }}><Icon name="close" size={16} /></button></>}
        </div>
        {visit && <Button variant="ghost" size="sm" onClick={closeFind} icon={<Icon name="arrowLeft" size={14} />}
          aria-label={t('records.reader.returnToReading')} title={t('records.reader.returnToReading')}>
          <span className={styles.visitLabel}>{t('records.reader.returnToReading')}</span>
          <span className={styles.visitShort}>{t('records.reader.returnShort')}</span>
        </Button>}
      </div>}
      {notice}
    </div>
    {intro}
    <div className={styles.messages} ref={messagesRef}>
      {virtualized && virtualRange.topPad > 0 && <div className={styles.virtualSpacer} aria-hidden="true" style={{ height: virtualRange.topPad }} />}
      {transcript}
      {virtualized && virtualRange.bottomPad > 0 && <div className={styles.virtualSpacer} aria-hidden="true" style={{ height: virtualRange.bottomPad }} />}
      {!visible.length && <div className={styles.empty}><Icon name="records" size={24} /><h3>{onlyQuestions ? t('records.reader.emptyQuestions') : t('records.reader.emptyTitle')}</h3><p>{onlyQuestions ? t('records.reader.emptyQuestionsHint') : t('records.reader.emptyHint')}</p>{onlyQuestions && <Button size="sm" onClick={() => setOnlyQuestions(false)}>{t('records.reader.viewAll')}</Button>}</div>}
    </div>
    {canDistill && distill && <SessionDistillDialog
      request={distill}
      tools={adapterTools}
      onOpenSaved={onOpenSaved}
      fallbackFocus={() => root.current?.querySelector<HTMLElement>('[data-reader-more] > summary') ?? null}
      onClose={() => setDistill(null)}
    />}
  </div>;
}
