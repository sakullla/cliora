import { lazy, memo, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { MarkdownFileLinks } from '../../../components/MarkdownView';
import { ToolIcon } from '../../../components/ToolIcon';
import { isFileLinkHref, splitAnchor } from '../../../lib/markdownLinks';
import { isUnclosedMermaidFence } from '../../../lib/mathGuard';
import type { AcpMediaRecord, AcpMessage as Message } from '../../../types/acp';
import { findTerminalLinks, oscTerminalLink } from '../terminalLinkDetection';
import { AcpCodeBlock } from './AcpCodeBlock';
import { AcpCopyButton } from './AcpCopyButton';
import { useAcpContextTarget } from './acpContextTarget';
import { AcpInboundImages, AcpUserImages } from './AcpImagePreview';
import { AcpDetailContext } from './acpDetailContext';
import { AcpSessionContext, AcpToolContext, imageFileName } from './acpImageCache';
import { mediaFailure, readAcpMedia, useAcpMedia } from './acpMediaCache';
import { TimelineFollowContext, useRevealOnce, useViewMemory } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { acpCanForkAt } from './acpSummary';
import { toggleBookmark, useMessageBookmarked } from './bookmarksModel';
import { AcpRewindContext, rewindableMessage } from './rewindModel';
import { AcpSessionIdChip } from './AcpToolBody';
import { classifyAcpMessage, computeFoldAnchorScrollTop, hasNonEmptySelectionIn, inlineRuns, parseSessionMessageMeta, previewText, visibleControls, visibleMessageText, type SessionMetaKind } from './acpView';
import styles from './acp.module.css';

// Memoized: a reply re-renders its Markdown only when its text, the find query or the
// code renderer changes, never because another item of the conversation did.
const MarkdownView = lazy(() => import('../../../components/MarkdownView').then((module) => ({ default: memo(module.default) })));

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

function renderInline(text: string, query: string, caseSensitive: boolean) {
  // Keep raw punctuation intact only if the user is literally searching for markdown delimiters.
  if (/[`*_]/.test(query)) return renderRuns(text, query, caseSensitive);
  return inlineRuns(text).map((run, index) => run.kind === 'strong'
    ? <strong key={index}>{renderRuns(run.text, query, caseSensitive)}</strong>
    : run.kind === 'code'
      ? <code key={index} className={styles.inlineCode}>{renderRuns(run.text, query, caseSensitive)}</code>
      : <span key={index}>{renderRuns(run.text, query, caseSensitive)}</span>);
}

/** The agent's icon in front of its name, so a reply reads as that CLI's at a glance
 *  (the same mark as the pane header and the session list). Without a known CLI the
 *  name keeps its accent dot. */
export const AcpAgentMark = memo(function AcpAgentMark() {
  const toolId = useContext(AcpToolContext);
  if (!toolId) return <span className={styles.agentDot} aria-hidden="true" />;
  return <span className={styles.agentMark} data-acp-agent-mark="" aria-hidden="true"><ToolIcon toolId={toolId} size={16} /></span>;
});

/**
 * Throttle Markdown re-parsing while an agent reply is actively streaming so a
 * long growing message does not re-run remark/react-markdown at 60 FPS and stall
 * input or session switching. Non-streaming replies always render synchronously.
 */
function useStreamingMarkdownText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(text);
  const lastFlushRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    // Short answers are the common case: throttle them too, so a 40-chunk reply does
    // not re-parse the whole document 40 times.
    if (!streaming || text.length < 64) {
      lastFlushRef.current = performance.now();
      setShown(text);
      return undefined;
    }
    const interval = text.length > 8000 ? 140 : text.length > 2000 ? 90 : 48;
    const elapsed = performance.now() - lastFlushRef.current;
    if (elapsed >= interval) {
      lastFlushRef.current = performance.now();
      setShown(text);
      return undefined;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      lastFlushRef.current = performance.now();
      setShown(text);
    }, interval - elapsed);
    return () => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    };
  }, [text, streaming]);

  return streaming ? shown : text;
}

/** A reply that has received nothing for this long is no longer typing: its cursor goes
 *  and the run status line below says what the turn waits for instead. */
export const ACP_QUIET_STREAM_MS = 10_000;

/** True once a streaming reply has been quiet for ACP_QUIET_STREAM_MS; every new chunk
 *  (a longer text) restarts the wait. One timer, only for the reply that streams. */
function useQuietStream(length: number, streaming: boolean): boolean {
  const [quietAt, setQuietAt] = useState(-1);
  useEffect(() => {
    if (!streaming) return undefined;
    const timer = window.setTimeout(() => setQuietAt(length), ACP_QUIET_STREAM_MS);
    return () => window.clearTimeout(timer);
  }, [length, streaming]);
  return streaming && quietAt === length;
}

/** A body as plain text: what a reply shows while the Markdown renderer is still loading.
 *  It is a component, not an element built on every render, so a streaming reply does not
 *  scan its whole text again on each chunk for a body that is never drawn. */
const PlainBody = memo(function PlainBody({ text, query, caseSensitive }: { text: string; query: string; caseSensitive: boolean }) {
  return <p className={styles.plainText}>{renderRuns(text, query, caseSensitive)}</p>;
});

function containsQuery(text: string, query: string, caseSensitive: boolean): boolean {
  const trimmed = query.trim();
  if (!trimmed || !text) return false;
  const hay = visibleControls(text);
  return caseSensitive ? hay.includes(trimmed) : hay.toLowerCase().includes(trimmed.toLowerCase());
}

function safeDecodeUri(value: string): string {
  try { return decodeURI(value); } catch { return value; }
}

function extractReferencedMediaIds(text: string, media: readonly AcpMediaRecord[]): string[] {
  if (!text || !media.length || (!text.includes('cliora-media:') && !text.includes('media:'))) return [];
  const validIds = new Set<string>();
  for (const record of media) {
    if (record.kind === 'image' && !mediaFailure(record)) validIds.add(record.id);
  }
  if (!validIds.size) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/(?:cliora-media|media):([A-Za-z0-9._-]+)/g)) {
    const id = match[1];
    if (validIds.has(id) && !seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

/** Subscribes one Markdown-referenced media record to `acpMediaStore` and requests it on demand. */
const AcpMarkdownMediaBridge = memo(function AcpMarkdownMediaBridge({
  sessionId,
  mediaId,
  onUrl,
}: {
  sessionId: string;
  mediaId: string;
  onUrl: (mediaId: string, url: string | null) => void;
}) {
  const view = useAcpMedia(sessionId, mediaId, true);
  const url = view?.status === 'ready' ? view.url : null;
  useEffect(() => {
    onUrl(mediaId, url);
    return () => onUrl(mediaId, null);
  }, [mediaId, url, onUrl]);
  return null;
});

/**
 * Resolves a Markdown link target or inline-code path from an ACP reply into the
 * path string accepted by `open_workbench_path` (matching terminal link semantics).
 */
function resolveAcpMarkdownPath(target: string, source: 'link' | 'code' = 'link'): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const { file } = splitAnchor(trimmed);
  if (!file) return undefined;
  if (/^file:\/\//i.test(file)) {
    return oscTerminalLink(file)?.kind === 'path' ? file : undefined;
  }
  const plain = safeDecodeUri(file);
  if (source === 'link') {
    if (!isFileLinkHref(plain) || plain.startsWith('//')) return undefined;
    return plain;
  }
  // Inline code uses the terminal path detector so identifiers like `window.open`
  // or `Node.js` remain plain code while real paths like `src/App.tsx:42` open.
  const matches = findTerminalLinks(plain);
  return matches.length === 1 && matches[0].kind === 'path' && matches[0].start === 0 && matches[0].end === plain.length
    ? matches[0].value
    : undefined;
}

/** A user message being edited in place before it is resent on a fork (ADR-4). The
 *  conversation owns it so a find, a scroll or a failed fork never loses the text:
 *  `draft` follows every keystroke without re-rendering the timeline. */
export type AcpMessageEdit = {
  messageId: string;
  /** The text the editor opened with. */
  text: string;
  /** What will not be sent again (lost attachments), told before sending. */
  notice: string;
  /** Why the last fork failed; the edited text stays. */
  error: string;
  busy: boolean;
  draft: { current: string };
};

/** The in-place editor of a user message: Enter forks and sends, Shift+Enter breaks the
 *  line, Esc cancels (ADR-4). */
function AcpMessageEditor({ edit, onSubmit, onCancel }: {
  edit: AcpMessageEdit;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(() => edit.draft.current || edit.text);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const hintId = useId();
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);
  return <div className={styles.messageEditor} data-acp-edit-resend-editor="" data-busy={edit.busy || undefined}>
    <textarea
      ref={inputRef}
      className={styles.messageEditorInput}
      data-acp-edit-input=""
      aria-label={t('sessions.acpEditResendInput')}
      aria-describedby={hintId}
      aria-busy={edit.busy || undefined}
      readOnly={edit.busy}
      value={value}
      rows={2}
      onChange={(event) => {
        setValue(event.target.value);
        edit.draft.current = event.target.value;
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!edit.busy) onCancel();
          return;
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault();
          if (!edit.busy && value.trim()) onSubmit(value);
        }
      }}
    />
    {edit.notice && <p className={styles.messageEditorNotice} data-acp-edit-notice="">{edit.notice}</p>}
    {edit.error && <p className={styles.error} role="alert" data-acp-edit-error="">{edit.error}</p>}
    <span id={hintId} className={styles.messageEditorHint}>
      {edit.busy ? t('sessions.acpEditResendSending') : t('sessions.acpEditResendKeys')}
    </span>
  </div>;
}

/** Hover labels of the chips a session message carries. */
const META_LABEL: Record<SessionMetaKind, string> = {
  role: 'sessions.acpMessageMetaRole',
  verdict: 'sessions.acpMessageMetaVerdict',
  status: 'sessions.acpMessageMetaStatus',
  concerns: 'sessions.acpMessageMetaConcerns',
};

/**
 * One message of the timeline (R1, R4, R6, R9, R10).
 * - Agent replies render clean flat Markdown with bottom hover actions (never overlapping
 *   top-aligned code block headers).
 * - Thoughts fold by default and provide a clickable left collapse rail when expanded.
 * - `role === 'session'` dispatches and long `/command` / Skill envelopes fold into structured
 *   summary cards with sender/recipient route or command/skill badges.
 * - Short user `/command` / `/$skill` invocations carry a structured command/skill badge inside
 *   the user bubble.
 */
export const AcpMessage = memo(function AcpMessage({
  message: storedMessage,
  toolName,
  head = true,
  streaming,
  renderMarkdown,
  canReuse = false,
  onReuse,
  canBranch = false,
  branchDisabled = false,
  branchTitle,
  onBranch,
  editResend = false,
  editResendTitle,
  onEditResend,
  editing = null,
  onEditSubmit,
  onEditCancel,
  onQuote,
  onOpenPath,
  onOpenExternal,
  resolveImage,
  forceOpen = false,
  forceOpenRevision,
  searchQuery = '',
  searchCase = false,
  findActive = false,
  located = false,
  media = [],
}: {
  message: Message;
  toolName: string;
  /** Show the agent's name above a reply: the first agent content of its round. */
  head?: boolean;
  streaming: boolean;
  renderMarkdown: boolean;
  /** Whether the conversation is live and accepts refilling user messages into the composer. */
  canReuse?: boolean;
  onReuse?: (text: string) => void;
  /** Whether main-conversation user messages expose the "Branch from here" action (R3). */
  canBranch?: boolean;
  /** Disables the "Branch from here" button while keeping it visible with a reason tooltip. */
  branchDisabled?: boolean;
  /** Tooltip explaining the branch action or why it is currently disabled. */
  branchTitle?: string;
  onBranch?: (message: Message) => void;
  /** The conversation can fork: a prompt the agent named itself offers "edit and resend"
   *  in the branch slot instead of "branch" (ADR-4). */
  editResend?: boolean;
  /** Tooltip of the edit-and-resend action, or why it is unavailable now. */
  editResendTitle?: string;
  onEditResend?: (message: Message) => void;
  /** This message is being edited in place. */
  editing?: AcpMessageEdit | null;
  onEditSubmit?: (message: Message, text: string) => void;
  onEditCancel?: () => void;
  /** Quote an agent reply directly into the composer draft. */
  onQuote?: (text: string) => void;
  /** Open a local file link or inline-code path in the reply, similar to terminal links. */
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  /** Open an external http(s) URL from the reply in the default browser. */
  onOpenExternal?: (url: string) => Promise<void>;
  /** Optional controlled image resolver for safe local/session Markdown image references (R7). */
  resolveImage?: (src: string) => string | null;
  /** Automatically opens folded thought or structured cards when targeted by find or locate. */
  forceOpen?: boolean;
  /** Identifies one deliberate reveal; it is applied once per session, not once per mount. */
  forceOpenRevision?: string;
  searchQuery?: string;
  searchCase?: boolean;
  findActive?: boolean;
  located?: boolean;
  /** The conversation's media records, so a picture this window did not send (a
   *  restore or a replay) still shows with the message it arrived with, and a picture
   *  the agent sent back shows under the reply it belongs to (R9/R25). */
  media?: readonly AcpMediaRecord[];
}) {
  const { t } = useTranslation();
  const message = useMemo(() => {
    const text = visibleMessageText(storedMessage);
    return text === storedMessage.text ? storedMessage : { ...storedMessage, text };
  }, [storedMessage]);
  const structuredBodyId = useId();
  const messageRef = useRef<HTMLDivElement | null>(null);
  const thoughtSummaryRef = useRef<HTMLElement | null>(null);
  const pendingThoughtAnchor = useRef(false);
  const structuredHeadRef = useRef<HTMLButtonElement | null>(null);
  // A thought folds unless the detailed process is shown (ADR-4) or the reader chose.
  const detail = useContext(AcpDetailContext);
  const suspendFollow = useContext(TimelineFollowContext);
  const [thoughtChoice, setThoughtOpen] = useViewMemory<boolean | null>(`thought:${message.id}`, null);
  const thoughtOpen = thoughtChoice ?? detail;

  useLayoutEffect(() => {
    if (thoughtOpen || !pendingThoughtAnchor.current) return;
    pendingThoughtAnchor.current = false;
    const head = thoughtSummaryRef.current;
    const scroller = head?.closest<HTMLElement>('[role="log"]');
    if (!head || !scroller) return;
    const nextTop = computeFoldAnchorScrollTop({
      headTop: head.getBoundingClientRect().top,
      scrollerTop: scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    if (nextTop != null) {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event('scroll'));
    }
  }, [thoughtOpen]);
  const [structuredOpen, setStructuredOpen] = useViewMemory(`msg-fold:${message.id}`, false);
  const [userOpen, setUserOpen] = useViewMemory(`user-fold:${message.id}`, false);
  const [openError, setOpenError] = useState('');
  // A long user message folds only when its text really runs past the folded height
  // (9em), so a wide window never shows a fade and a toggle that change nothing.
  const userTextRef = useRef<HTMLDivElement | null>(null);
  const userFoldCandidate = message.role === 'user'
    && (message.text.length > 640 || message.text.split(/\r?\n/).length > 10);
  const [userOverflows, setUserOverflows] = useState(true);
  useLayoutEffect(() => {
    const node = userTextRef.current;
    if (!userFoldCandidate || !node) return undefined;
    const measure = () => {
      // A hidden pane has no layout yet: keep the last answer until it shows.
      if (!node.clientWidth) return;
      const folded = Number.parseFloat(getComputedStyle(node).fontSize) * 9;
      setUserOverflows(node.scrollHeight > folded + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [userFoldCandidate, message.text]);
  // A message opens once per reveal; with a revision (find/locate) the applied reveal is
  // remembered for the session, so a remount keeps what the reader folded since.
  const revisioned = forceOpenRevision !== undefined;
  const forceRevision = forceOpen ? (forceOpenRevision ?? 'forced') : '';
  if (useRevealOnce(`force:${message.id}`, forceRevision, revisioned)) {
    setThoughtOpen(true);
    setStructuredOpen(true);
    setUserOpen(true);
  }

  // Called on every render, before the per-role returns below, so the hook order
  // never depends on the message's role.
  const sessionId = useContext(AcpSessionContext);
  // ADR-6/7: "回到此处" on the person's prompts, and a local bookmark on any message.
  const rewind = useContext(AcpRewindContext);
  const bookmarked = useMessageBookmarked(sessionId, message.id);
  const classification = useMemo(() => classifyAcpMessage(message), [message]);
  // A session-to-session message reads by its role and decision, not its raw ids (R7).
  const sessionMeta = useMemo(
    () => (message.role === 'session' ? parseSessionMessageMeta(message.text, message.sender, message.recipient) : null),
    [message.role, message.text, message.sender, message.recipient],
  );
  // A right-click on a message copies or quotes it; a session dispatch is an agent entry
  // that also copies its whole session id (ADR-6). A code block or a path inside it
  // answers for itself.
  const contextRef = useAcpContextTarget<HTMLElement>(() => {
    const agentEntry = classification.category === 'session';
    const structured = agentEntry || (classification.collapsible && (classification.category === 'command' || classification.category === 'skill'));
    const open = message.role === 'thought'
      ? { on: thoughtOpen, toggle: () => setThoughtOpen(!thoughtOpen) }
      : structured
        ? { on: structuredOpen, toggle: () => setStructuredOpen(!structuredOpen) }
        : message.role === 'user' && userFoldCandidate && userOverflows
          ? { on: userOpen, toggle: () => setUserOpen(!userOpen) }
          : undefined;
    return {
      kind: agentEntry ? 'agent' : 'message',
      text: message.text || undefined,
      id: agentEntry ? (sessionMeta?.sender?.full ?? sessionMeta?.recipient?.full ?? undefined) : undefined,
      open,
    };
  });
  const agentRootRef = useCallback((node: HTMLDivElement | null) => {
    messageRef.current = node;
    const release = contextRef(node);
    return () => {
      messageRef.current = null;
      release?.();
    };
  }, [contextRef]);
  const markdownText = useStreamingMarkdownText(message.text, streaming && renderMarkdown && message.role === 'agent');
  const quiet = useQuietStream(message.text.length, streaming);
  const markdownHighlight = useMemo(
    () => (searchQuery.trim() ? { query: searchQuery, caseSensitive: searchCase } : undefined),
    [searchQuery, searchCase],
  );
  const streamingMarkdown = streaming ? markdownText : '';
  const renderCode = useMemo(
    () => (code: string, language: string | null) => {
      const mermaidPending = streaming
        && language?.trim().toLowerCase() === 'mermaid'
        && isUnclosedMermaidFence(streamingMarkdown, code);
      return (
        <AcpCodeBlock
          code={code}
          language={language}
          searchQuery={searchQuery}
          searchCase={searchCase}
          streaming={mermaidPending}
        />
      );
    },
    [searchQuery, searchCase, streaming, streamingMarkdown],
  );
  const markdownFiles = useMemo<MarkdownFileLinks | undefined>(
    () => (onOpenPath ? {
      acceptAbsolute: true,
      resolve: (target, source) => resolveAcpMarkdownPath(target, source),
      open: (path) => {
        setOpenError('');
        void onOpenPath(path, { allowOutside: true }).catch((value) => {
          setOpenError(String((value as { message?: string })?.message ?? value));
        });
      },
    } : undefined),
    [onOpenPath],
  );
  const openExternal = useMemo(
    () => (onOpenExternal ? (url: string) => {
      setOpenError('');
      void onOpenExternal(url).catch((value) => {
        setOpenError(String((value as { message?: string })?.message ?? value));
      });
    } : undefined),
    [onOpenExternal],
  );
  const hasSessionImageMedia = media.some((record) => record.kind === 'image');
  const [resolvedMediaUrls, setResolvedMediaUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const handleMediaUrl = useCallback((mediaId: string, url: string | null) => {
    setResolvedMediaUrls((current) => {
      const existing = current.get(mediaId);
      if (url === null) {
        if (existing === undefined) return current;
        const next = new Map(current);
        next.delete(mediaId);
        return next;
      }
      if (existing === url) return current;
      const next = new Map(current);
      next.set(mediaId, url);
      return next;
    });
  }, []);
  const referencedMediaIds = useMemo(
    () => (renderMarkdown && sessionId ? extractReferencedMediaIds(markdownText, media) : []),
    [renderMarkdown, sessionId, markdownText, media],
  );
  const markdownResolveImage = useMemo(
    () => (resolveImage || hasSessionImageMedia
      ? (src: string): string | null => {
        const trimmed = src.trim();
        const mediaMatch = /^(?:cliora-media|media):([A-Za-z0-9._-]+)$/.exec(trimmed);
        if (mediaMatch && sessionId) {
          const mediaId = mediaMatch[1];
          const record = media.find((entry) => entry.kind === 'image' && entry.id === mediaId);
          if (record) {
            if (mediaFailure(record)) return null;
            const readyUrl = resolvedMediaUrls.get(mediaId);
            if (readyUrl) return readyUrl;
            const view = readAcpMedia(sessionId, mediaId);
            return view?.status === 'ready' ? view.url : null;
          }
        }
        return resolveImage ? resolveImage(trimmed) : null;
      }
      : undefined),
    [resolveImage, hasSessionImageMedia, media, sessionId, resolvedMediaUrls],
  );

  const role = message.role;
  const roleLabel = role === 'user' ? t('sessions.acpRoleUser')
    : role === 'thought' ? t('sessions.acpRoleThought')
      : role === 'session' ? t('sessions.acpRoleSession')
        : t('sessions.acpRoleAgent', { tool: toolName });
  const truncated = message.truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>;
  const cursor = streaming && !quiet && <span className={styles.cursor} role="img" aria-label={t('sessions.acpStreaming')}>
    <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
  </span>;
  const copy = message.text ? <AcpCopyButton text={message.text} label={t('sessions.acpCopyMessage')} className={styles.messageCopy} /> : null;
  const hasMatch = findActive || containsQuery(message.text, searchQuery, searchCase);
  const findState = findActive ? 'active' : hasMatch ? 'match' : undefined;

  if (role === 'thought') {
    const preview = previewText(message.text);
    const collapseThoughtFromRail = (event: MouseEvent<HTMLButtonElement>) => {
      const head = thoughtSummaryRef.current;
      const scroller = head?.closest<HTMLElement>('[role="log"]');
      if (head && scroller) {
        const headOffset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (headOffset < 16) {
          suspendFollow();
          pendingThoughtAnchor.current = true;
        }
      }
      if (event.detail === 0 || document.activeElement === event.currentTarget) {
        head?.focus({ preventScroll: true });
      }
      setThoughtOpen(false);
    };
    return <details
      ref={contextRef}
      data-acp-ctx="message"
      className={styles.thought}
      open={thoughtOpen}
      data-item-id={message.id}
      data-role={role}
      data-subagent={message.subagent ?? undefined}
      data-streaming={streaming || undefined}
      data-find-hit={findState}
      data-located={located || undefined}
      onToggle={(event) => {
        if (event.currentTarget.open !== thoughtOpen) setThoughtOpen(event.currentTarget.open);
      }}
    >
      <summary
        ref={thoughtSummaryRef}
        className={styles.thoughtSummary}
        onClick={(event) => {
          if (hasNonEmptySelectionIn(event.currentTarget)) event.preventDefault();
        }}
      >
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        <Icon name="sparkle" size={12} />
        <span className={styles.thoughtLabel}>{roleLabel}</span>
        {streaming && <span className={styles.thinking} role="status">
          <span className={styles.thoughtPulse} aria-hidden="true" />
          {t('sessions.acpThinking')}
        </span>}
        {!thoughtOpen && preview && <span className={styles.thoughtPreview} data-acp-thought-preview="">
          {renderRuns(preview, searchQuery, searchCase)}
        </span>}
      </summary>
      {thoughtOpen && <div className={styles.thoughtBodyWrap}>
        <button
          type="button"
          className={`${styles.collapseRail} ${styles.thoughtCollapseRail}`}
          data-acp-fold-rail="thought"
          aria-label={t('sessions.acpCollapseSection', { label: t('sessions.acpRoleThought') })}
          title={t('sessions.acpCollapseRail')}
          onClick={collapseThoughtFromRail}
        />
        <p className={styles.thoughtBody}>{renderInline(message.text, searchQuery, searchCase)}{truncated}</p>
        {message.text && <AcpCopyButton text={message.text} label={t('sessions.acpCopyThought')} className={styles.thoughtCopy} />}
      </div>}
    </details>;
  }

  // In-place edit of a prompt about to be resent on a fork (ADR-4): the bubble holds the
  // editor, whatever card the message would otherwise read as.
  if (role === 'user' && editing && editing.messageId === message.id && onEditSubmit && onEditCancel) {
    return <div className={styles.message} data-item-id={message.id} data-role={role} data-editing="" data-located={located || undefined}>
      <div className={`${styles.userBubble} ${styles.userBubbleEditing}`}>
        <span className={styles.srOnly}>{roleLabel}</span>
        <AcpMessageEditor edit={editing} onSubmit={(text) => onEditSubmit(storedMessage, text)} onCancel={onEditCancel} />
      </div>
    </div>;
  }
  // "Edit and resend" takes the branch slot on a prompt a fork can branch at.
  const forkable = role === 'user' && editResend && !!onEditResend && acpCanForkAt(message);
  const editResendButton = (className: string) => <button
    type="button"
    className={className}
    data-acp-edit-resend=""
    disabled={branchDisabled}
    aria-label={t('sessions.acpEditResend')}
    title={editResendTitle || t('sessions.acpEditResend')}
    onClick={() => onEditResend?.(storedMessage)}
  >
    <Icon name="branch" size={12} />
  </button>;
  // Per prompt: shown only when its code or its conversation can go back (ADR-6).
  const showRewind = !!rewind && rewindableMessage(message) && rewind.offered(storedMessage);
  const rewindButton = (className: string) => (showRewind ? <button
    type="button"
    className={className}
    data-acp-rewind=""
    disabled={!!rewind.disabledReason}
    aria-label={t('sessions.acpRewind')}
    title={rewind.disabledReason || t('sessions.acpRewind')}
    onClick={() => rewind.open(storedMessage)}
  >
    <Icon name="records" size={12} />
  </button> : null);
  const bookmarkButton = (className: string) => (sessionId && (role === 'user' || role === 'agent') ? <button
    type="button"
    className={className}
    data-acp-bookmark=""
    aria-pressed={bookmarked}
    aria-label={t(bookmarked ? 'sessions.acpBookmarkRemove' : 'sessions.acpBookmarkAdd')}
    title={t(bookmarked ? 'sessions.acpBookmarkRemove' : 'sessions.acpBookmarkAdd')}
    onClick={() => toggleBookmark(sessionId, message.id)}
  >
    <Icon name="star" size={12} />
  </button> : null);

  // Structured collapsible card for `role === 'session'` dispatches or long command/skill envelopes (R6).
  if (classification.category === 'session' || (classification.collapsible && (classification.category === 'command' || classification.category === 'skill'))) {
    const isSession = classification.category === 'session';
    const badgeText = isSession
      ? t('sessions.acpMessageBadgeSession')
      : classification.category === 'skill'
        ? t('sessions.acpMessageBadgeSkill')
        : t('sessions.acpMessageBadgeCommand');
    // The route reads as short ids that copy whole; the original text stays in the body.
    const senderId = sessionMeta?.sender ?? null;
    const recipientId = sessionMeta?.recipient ?? null;
    const route = senderId && recipientId
      ? <><AcpSessionIdChip id={senderId} /><span className={styles.structuredRouteArrow} aria-hidden="true"> → </span><AcpSessionIdChip id={recipientId} /></>
      : senderId
        ? <>{t('sessions.acpMessageFrom', { sender: '' }).trim()} <AcpSessionIdChip id={senderId} /></>
        : recipientId
          ? <>{t('sessions.acpMessageTo', { recipient: '' }).trim()} <AcpSessionIdChip id={recipientId} /></>
          : null;
    const metaChips = sessionMeta?.chips ?? [];
    const headSummary = sessionMeta ? sessionMeta.summary : classification.summary;
    const showReuse = role === 'user' && canReuse && !!onReuse && message.text.trim().length > 0;
    const showBranch = role === 'user' && !message.subagent && canBranch && !!onBranch && !forkable;
    const imageAttachments = role === 'user' ? (message.attachments?.filter((attachment) => attachment.type === 'image') ?? []) : [];
    const imageCount = imageAttachments.length;
    const userMediaRecords = role === 'user' ? media.filter((record) => record.kind === 'image' && record.messageId === message.id) : [];
    const files = role === 'user' ? (message.attachments?.filter((attachment) => attachment.type !== 'image') ?? []) : [];
    const hasUserMedia = role === 'user' && (imageCount > 0 || userMediaRecords.length > 0 || files.length > 0);
    const plain = <PlainBody text={message.text} query={searchQuery} caseSensitive={searchCase} />;
    return <section
      ref={contextRef}
      data-acp-ctx={isSession ? 'agent' : 'message'}
      className={styles.structuredMessage}
      data-item-id={message.id}
      data-role={role}
      data-message-category={classification.category}
      data-subagent={message.subagent ?? undefined}
      data-open={structuredOpen || undefined}
      data-find-hit={findState}
      data-located={located || undefined}
      aria-label={badgeText}
    >
      <div className={styles.structuredMessageBar}>
        <button
          ref={structuredHeadRef}
          type="button"
          className={styles.structuredMessageToggle}
          aria-expanded={structuredOpen}
          aria-controls={structuredBodyId}
          onClick={() => setStructuredOpen(!structuredOpen)}
        >
          <Icon name="chevronRight" size={12} className={styles.disclosure} />
          <span className={styles.structuredBadge} data-category={classification.category}>
            <Icon name={isSession ? 'branch' : classification.category === 'skill' ? 'sparkle' : 'command'} size={11} />
            {badgeText}
          </span>
          {classification.token && <code className={styles.structuredToken}>{classification.token}</code>}
          {metaChips.map((chip) => <span
            key={chip.kind}
            className={styles.metaChip}
            data-acp-meta-chip={chip.kind}
            data-tone={chip.tone}
            title={`${t(META_LABEL[chip.kind])}: ${chip.value}`}
          >
            {chip.kind === 'concerns' && <span className={styles.metaChipKey}>{t(META_LABEL[chip.kind])}</span>}
            {renderRuns(chip.value, searchQuery, searchCase)}
          </span>)}
          {!structuredOpen && headSummary && <span className={styles.structuredSummary}>
            {renderRuns(headSummary, searchQuery, searchCase)}
          </span>}
        </button>
        {route && <span className={styles.structuredRoute} data-acp-message-route="">{route}</span>}
        <div className={styles.structuredActions}>
          {showReuse && <button
            type="button"
            className={styles.iconAction}
            data-acp-reuse=""
            aria-label={t('sessions.acpRefillMessage')}
            title={t('sessions.acpRefillMessage')}
            onClick={() => onReuse(message.text)}
          >
            <Icon name="pencil" size={12} />
          </button>}
          {showBranch && <button
            type="button"
            className={styles.iconAction}
            data-acp-branch=""
            disabled={branchDisabled}
            aria-label={t('sessions.acpBranchFromHere')}
            title={branchTitle || t('sessions.acpBranchFromHere')}
            onClick={() => onBranch(message)}
          >
            <Icon name="branch" size={12} />
          </button>}
          {forkable && editResendButton(styles.iconAction)}
          {role === 'user' && rewindButton(styles.iconAction)}
          {bookmarkButton(styles.iconAction)}
          {message.text && <AcpCopyButton text={message.text} label={t('sessions.acpCopyMessage')} />}
        </div>
      </div>
      {hasUserMedia && <div className={styles.structuredMessageMedia}>
        <AcpUserImages messageId={message.id} count={imageCount} media={media} names={imageAttachments.map((attachment) => imageFileName(attachment.name))} />
        {files.length > 0 && <ul className={styles.attachments} aria-label={t('sessions.acpAttachments')}>
          {files.map((attachment, index) => <li key={index} className={styles.attachment} data-type={attachment.type}>
            <Icon name="file" size={12} />
            <span className={styles.attachmentName}>{renderRuns(attachment.name, searchQuery, searchCase)}</span>
            {attachment.delivery && <span className={styles.attachmentNote}>{t(attachment.delivery === 'embedded' ? 'sessions.acpAttachmentEmbedded' : 'sessions.acpAttachmentLink')}</span>}
          </li>)}
        </ul>}
      </div>}
      {structuredOpen && <div id={structuredBodyId} className={styles.structuredMessageBody}>
        {role === 'user'
          ? <p className={styles.plainText}>{renderRuns(message.text, searchQuery, searchCase)}{truncated}</p>
          : <div className={styles.agentBody}>
              {renderMarkdown && message.text
                ? <>
                    {referencedMediaIds.map((mediaId) => <AcpMarkdownMediaBridge key={`${sessionId}:${mediaId}`} sessionId={sessionId} mediaId={mediaId} onUrl={handleMediaUrl} />)}
                    <Suspense fallback={plain}><MarkdownView text={message.text} tone="chat" files={markdownFiles} onOpenExternal={openExternal} resolveImage={markdownResolveImage} codeBlock={renderCode} highlight={markdownHighlight} /></Suspense>
                  </>
                : plain}
              {truncated}
              <AcpInboundImages messageId={message.id} media={media} />
              {openError && <p className={styles.error} role="alert">{openError}</p>}
            </div>}
      </div>}
    </section>;
  }

  if (role === 'user') {
    const showReuse = canReuse && !!onReuse && message.text.trim().length > 0;
    const showBranch = !message.subagent && canBranch && !!onBranch && !forkable;
    const longMessage = userFoldCandidate && userOverflows;
    const userTextId = `${structuredBodyId}-user`;
    const imageAttachments = message.attachments?.filter((attachment) => attachment.type === 'image') ?? [];
    const imageCount = imageAttachments.length;
    const files = message.attachments?.filter((attachment) => attachment.type !== 'image') ?? [];
    const hasInlineBadge = classification.category === 'command' || classification.category === 'skill';
    return <div
      ref={contextRef}
      data-acp-ctx="message"
      className={styles.message}
      data-item-id={message.id}
      data-role={role}
      data-message-category={classification.category !== 'plain' ? classification.category : undefined}
      data-subagent={message.subagent ?? undefined}
      data-find-hit={findState}
      data-located={located || undefined}
    >
      <div className={styles.userBubble}>
        <span className={styles.srOnly}>{roleLabel}</span>
        {hasInlineBadge && <div className={styles.userCommandHead}>
          <span className={styles.structuredBadge} data-category={classification.category}>
            <Icon name={classification.category === 'skill' ? 'sparkle' : 'command'} size={11} />
            {classification.category === 'skill' ? t('sessions.acpMessageBadgeSkill') : t('sessions.acpMessageBadgeCommand')}
          </span>
          {classification.token && <code className={styles.structuredToken}>{classification.token}</code>}
        </div>}
        <div ref={userTextRef} id={userTextId} className={styles.userMessageText} data-acp-user-text="" data-collapsed={longMessage && !userOpen ? '' : undefined}>
          {(() => {
            // The badge above names the command: the body says only what follows it.
            const token = hasInlineBadge ? classification.token : null;
            const lead = message.text.trimStart();
            const findsToken = !!token && !!searchQuery.trim() && (searchCase ? token.includes(searchQuery.trim()) : token.toLowerCase().includes(searchQuery.trim().toLowerCase()));
            const body = token && !findsToken && lead.startsWith(token) ? lead.slice(token.length).replace(/^[ \t]*\r?\n?/, '').replace(/^[ \t]+/, '') : message.text;
            if (token && !body && !truncated) return null;
            return <p className={styles.plainText}>{body ? renderRuns(body, searchQuery, searchCase) : ' '}{truncated}</p>;
          })()}
        </div>
        {longMessage && <button
          type="button"
          className={styles.userMessageExpand}
          data-acp-user-expand=""
          aria-expanded={userOpen}
          aria-controls={userTextId}
          onClick={() => setUserOpen(!userOpen)}
        >
          <Icon name="chevronRight" size={11} className={styles.userMessageChevron} />
          <span>{t(userOpen ? 'sessions.acpMessageCollapse' : 'sessions.acpMessageExpand')}</span>
        </button>}
        <AcpUserImages messageId={message.id} count={imageCount} media={media} names={imageAttachments.map((attachment) => imageFileName(attachment.name))} />
        {files.length > 0 && <ul className={styles.attachments} aria-label={t('sessions.acpAttachments')}>
          {files.map((attachment, index) => <li key={index} className={styles.attachment} data-type={attachment.type}>
            <Icon name="file" size={12} />
            <span className={styles.attachmentName}>{renderRuns(attachment.name, searchQuery, searchCase)}</span>
            {attachment.delivery && <span className={styles.attachmentNote}>{t(attachment.delivery === 'embedded' ? 'sessions.acpAttachmentEmbedded' : 'sessions.acpAttachmentLink')}</span>}
          </li>)}
        </ul>}
      </div>
      {(copy || showReuse || showBranch || forkable || showRewind || sessionId) && <div className={styles.messageTools}>
        {showReuse && <button
          type="button"
          className={`${styles.iconAction} ${styles.messageAction}`}
          data-acp-reuse=""
          aria-label={t('sessions.acpRefillMessage')}
          title={t('sessions.acpRefillMessage')}
          onClick={() => onReuse(message.text)}
        >
          <Icon name="pencil" size={12} />
        </button>}
        {showBranch && <button
          type="button"
          className={`${styles.iconAction} ${styles.messageAction}`}
          data-acp-branch=""
          disabled={branchDisabled}
          aria-label={t('sessions.acpBranchFromHere')}
          title={branchTitle || t('sessions.acpBranchFromHere')}
          onClick={() => onBranch(message)}
        >
          <Icon name="branch" size={12} />
        </button>}
        {forkable && editResendButton(`${styles.iconAction} ${styles.messageAction}`)}
        {rewindButton(`${styles.iconAction} ${styles.messageAction}`)}
        {bookmarkButton(`${styles.iconAction} ${styles.messageAction}`)}
        {copy}
      </div>}
    </div>;
  }

  const showQuote = role === 'agent' && canReuse && !!onQuote && !streaming && message.text.trim().length > 0;
  function handleQuoteClick() {
    if (!onQuote) return;
    // If the user highlighted a passage inside this reply, quote only that excerpt.
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    const container = messageRef.current;
    if (sel && !sel.isCollapsed && container && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (container.contains(range.commonAncestorContainer)) {
        const picked = sel.toString().trim();
        if (picked) {
          onQuote(picked);
          return;
        }
      }
    }
    onQuote(message.text);
  }
  const quote = showQuote ? <button
    type="button"
    className={`${styles.iconAction} ${styles.messageAction}`}
    data-acp-quote=""
    aria-label={t('sessions.acpQuoteSelection')}
    title={t('sessions.acpQuoteSelection')}
    onMouseDown={(event) => event.preventDefault()}
    onClick={handleQuoteClick}
  >
    <Icon name="quote" size={12} />
  </button> : null;
  const bookmark = role === 'agent' && !streaming ? bookmarkButton(`${styles.iconAction} ${styles.messageAction}`) : null;
  const replyTools = (copy || quote || bookmark) ? <>{quote}{bookmark}{copy}</> : null;

  const plain = <PlainBody text={message.text} query={searchQuery} caseSensitive={searchCase} />;
  return <div
    ref={agentRootRef}
    data-acp-ctx="message"
    className={styles.message}
    data-item-id={message.id}
    data-role={role}
    data-subagent={message.subagent ?? undefined}
    data-streaming={streaming || undefined}
    data-find-hit={findState}
    data-located={located || undefined}
    data-head={head || undefined}
  >
    {head && <div className={styles.messageHead}>
      <span className={styles.roleLabel} data-acp-agent-head={role === 'agent' ? '' : undefined}>{role === 'agent' && <AcpAgentMark />}{roleLabel}</span>
      {replyTools && <span className={styles.messageHeadTools}>{replyTools}</span>}
    </div>}
    <div className={styles.agentBody} data-typing={(!!cursor && renderMarkdown && !!markdownText) || undefined}>
      {renderMarkdown && markdownText ? <>
        {referencedMediaIds.map((mediaId) => <AcpMarkdownMediaBridge key={`${sessionId}:${mediaId}`} sessionId={sessionId} mediaId={mediaId} onUrl={handleMediaUrl} />)}
        <Suspense fallback={plain}><MarkdownView text={markdownText} tone="chat" files={markdownFiles} onOpenExternal={openExternal} resolveImage={markdownResolveImage} codeBlock={renderCode} highlight={markdownHighlight} /></Suspense>
      </> : null}
      {truncated}
      {cursor}
      <AcpInboundImages messageId={message.id} media={media} />
      {openError && <p className={styles.error} role="alert">{openError}</p>}
    </div>
    {!head && replyTools && <div className={styles.messageFooterTools} data-acp-message-actions="" data-bookmarked={(bookmark && bookmarked) || undefined}>{replyTools}</div>}
  </div>;
});
