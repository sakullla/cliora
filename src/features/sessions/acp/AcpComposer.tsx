import { scrollStripWithWheel } from '../../../lib/horizontalWheel';
import { reviewReceipt, reconcileReviewQueue } from './diffCommentsModel';
import { deliveryUncertain } from './acpBatchApproval';
import { useRunningSend } from '../../../components/RunningSend';
import type { TurnAction } from '../../../lib/acpSendPolicy';
import { forwardRef, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { displayPath, distinctPaths } from '../../../lib/paths';
import { createPortal } from 'react-dom';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { MatchedText } from '../../../components/MatchedText';
import { Icon } from '../../../components/Icon';
import { nativeAvailable } from '../../../lib/native';
import { modAria, modLabel } from '../../../lib/shortcut';
import type { AcpAttachment, AcpFileList, AcpImageFile, AcpPromptSuggestion, AcpSessionSnapshot, AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../../types/acp';
import type { PromptContext, PromptSummary } from '../../../types/prompts';
import type { PromptSecret, PromptSecretStatus } from '../../../types/secrets';
import type { BusinessWorkspace } from '../../../types/workspaces';
import { PromptPicker, type PromptPickerHandle } from '../PromptPicker';
import { hasPromptTemplateVariables } from '../../prompts/promptTemplate';
import { promptContextKey } from '../../prompts/usePromptQuery';
import { PromptTemplateDialog } from '../../prompts/PromptTemplateDialog';
import { AcpSideQuestionOverlay } from './AcpSideQuestionOverlay';
import { AcpContextRing } from './AcpContextRing';
import { AcpImagePreview } from './AcpImagePreview';
import { errorMessage } from '../../../lib/feedback';
// acpQueue.ts and AcpQueue.tsx differ only in case: their extensions keep a
// case-insensitive file system from resolving one for the other.
import { AcpQueue, useAcpQueueSending } from './AcpQueue.tsx';
import { AcpSettings } from './AcpSettings';
import { AcpSuggestions } from './AcpSuggestions';
import { suggestionKeyAction, suggestionsKey, visibleSuggestions } from './suggestionsModel';
import { bindAcpImages, expectAcpImages, userMessageIds } from './acpImageCache';
import {
  ACP_DRAFT_ATTACHMENTS_MOVED_EVENT,
  ACP_DRAFT_DEBOUNCE_MS,
  clearAcpDraft,
  clearUnsavedAcpDraftAttachments,
  hasUnsavedAcpDraftAttachments,
  markUnsavedAcpDraftAttachments,
  readAcpDraft,
  scheduleIdleDraftFlush,
  writeAcpDraft,
} from './acpDraftStorage';
import { resolveRetryDegradation } from './acpSummary';
import {
  beginAcpSend, composerAttachments, endAcpSend, queueOf, queuePreview, queuedLabels,
  type QueuedPrompt,
} from './acpQueue.ts';
import { acp, localSessionPrompt, native } from '../../../lib/native';
import { promptSecretTokens } from '../../../lib/secretCommands';
import type { AcpQueueChange, AcpQueueOp } from '../../../types/acp';

/** One change to the queue, answered with the whole queue (and a removed prompt). */
function changeAcpQueue(sessionId: string, op: AcpQueueOp): Promise<AcpQueueChange> {
  return acp.queue(sessionId, op);
}
import {
  ACP_IMAGE_BYTES, ACP_IMAGE_LIMIT, ACP_IMAGE_TYPES, activeCompletionCaret, attachmentPayload, availableMentionCategories, baseName, buildMultiCategoryMentions, composePromptWithContexts, composerAttachmentsFromDraft, composerCapabilities, composerPlaceholder, draftAttachmentsOf, draftReferences, expandTextBlock, expandTextBlocks, extractClipboardFiles, fileReferenceTag, filesUnavailableKey, findFileReferences, foldsPastedText,
  enterMentionDirectory, formatGitDiffContextContent, formatTerminalContextContent, imageAttachmentLabel, imageDataUrl, imageReferenceTag, insertFileReference, insertImageReference, insertMention, insertTextBlock, isImagePath, matchCommands,
  mentionHeadKey, mentionLabelMono, mentionQuery, nextFileIndex, nextImageIndex, nextRateFits, pastedFirstLine, promptHistory, readBase64, remapFileReferences, remapImageReferences, removeFileReference, removeImageReference, removeMentionToken, removeReference, removeTextBlock, slashQuery, startComposerPicker, stripFileReferences, stripImageReferences, submittedAttachmentText, validateImageDataUrl, withImageDataUrl,
  type ComposerAttachment, type MentionCategory, type MentionOption, type PastedTextBlock, type TextBlockLabels,
} from './composerModel';
import {
  createAcpRateTracker, observeAcpRate, RATE_TICK_MS, sameAcpRateDisplay, tickAcpRate,
  type AcpRateReading,
} from './acpRate';
import { acpRunPhase } from './acpView';
import { useImeGuard } from '../../../lib/useImeGuard';
import { useComposerPopover } from './useComposerPopover';
import styles from './acpComposer.module.css';

/** Below this pane width (one half of a split), or in a window this narrow, the
 *  selectors fold into the compact menu trigger. */
const COMPACT_WIDTH = 540;
const COMPACT_WINDOW = 760;

/** How far the action row has folded to fit its card, one step at a time while it
 *  overflows: fewer pickers on the row, then the session menu, then the menu without
 *  its summary, and last the row wraps. A picker is shown
 *  whole or folded, never squeezed to a stub, and nothing is ever clipped. */
const FOLD_ONE_PICKER = 1;
const FOLD_NO_PICKER = 2;
const FOLD_MENU = 3;
const FOLD_MENU_ICON = 4;
const FOLD_WRAP = 5;

/** Whether the row, or any part of it, holds more than it shows. */
function actionRowOverflows(row: HTMLElement): boolean {
  const parts: Element[] = [row, ...Array.from(row.children)];
  const settings = row.querySelector('[data-acp-settings]');
  if (settings) parts.push(settings, ...Array.from(settings.children));
  return parts.some((part) => part.scrollWidth > part.clientWidth + 1);
}

/**
 * Measures the rate-free horizontal slack (px) inside `.actionsRow` available to show
 * the inline `≈XX tok/s` figure without squeezing selectors or primary controls.
 */
function actionsRowRateSlack(row: HTMLElement): number {
  const rowRect = row.getBoundingClientRect();
  if (!(rowRect.width > 0)) return Number.NaN;
  const tools = row.children[0] as HTMLElement | undefined;
  const right = row.children[1] as HTMLElement | undefined;
  if (!tools || !right) return Number.NaN;

  let leftEdge = rowRect.left;
  for (const child of Array.from(tools.children)) {
    const rect = child.getBoundingClientRect();
    if (rect.width > 0 && rect.right > leftEdge) leftEdge = rect.right;
  }
  const leftUsed = Math.max(0, leftEdge - rowRect.left, tools.scrollWidth > tools.clientWidth ? tools.scrollWidth : 0);

  const rightRect = right.getBoundingClientRect();
  const rateText = right.querySelector<HTMLElement>('[data-acp-rate-text]');
  const rateTextWidth = rateText ? rateText.getBoundingClientRect().width + 6 : 0;
  const rightBaseWidth = Math.max(0, Math.max(rightRect.width, right.scrollWidth) - rateTextWidth);
  const rowGap = Number.parseFloat(getComputedStyle(row).columnGap || getComputedStyle(row).gap || '0') || 0;

  return rowRect.width - leftUsed - rightBaseWidth - rowGap;
}

/** Grace period (ms) before a stuck `stopping` button upgrades in place to
 *  "Force stop" (ADR-12). */
export const FORCE_STOP_DELAY_MS = 6000;

export type AcpComposerHandle = {
  /** Attach pasted or dropped file objects (images; other files are refused with a reason). */
  addFiles: (files: File[]) => void;
  /** Attach files by path, as a native drop delivers them. An image path, when the
   *  agent accepts images, is read by the host and becomes an image like a pasted one. */
  addPaths: (paths: string[]) => void;
  /** Send text from another input (the shared quick input) with the tray's attachments.
   *  While a turn runs it joins the queue instead. Rejects with the host's reason; the
   *  tray stays as it was. */
  submitText: (text: string) => Promise<void>;
  /** Send or enqueue ONLY the provided plain text with empty attachments, leaving any
   *  unrelated composer draft text and pending tray attachments untouched (R4, R8).
   *  Optional on the interface for backwards compatibility with `AcpConversationHandle`
   *  wrappers; always implemented by `AcpComposer`. */
  submitPlainText?: (text: string) => Promise<void>;
  /** Replace the draft with a previous message or review text and move focus to the end
   *  without sending. Returns true when updated. When `allowHidden` is true, updates and
   *  persists the draft even while hidden for ended (`!live`) or login-pending sessions
   *  without attempting to focus the hidden textarea. */
  fillDraft: (text: string, options?: { allowHidden?: boolean }) => boolean;
  /** Insert a snippet (such as `@path:Lstart-Lend`) at the current caret position without
   *  flattening folded pasted-text blocks or losing existing draft content. */
  insertText?: (snippet: string) => void;
  /** Send the prompt of the last turn again (R4/R9). The attachments it carried go along
   *  while this input still holds them from that send; if attachments are no longer available,
   *  the prompt is restored to the input with a missing-attachment notice instead of sending silently. */
  retry: (target: { turnItemId: string; text: string; hasAttachments: boolean; attachmentNames?: string[] }) => Promise<void>;
  /** Quote text (a selection from the conversation) at the end of the draft, as a
   *  Markdown block quote followed by an empty line to type into; nothing is sent. */
  quoteIntoDraft: (text: string) => void;
  /** Insert or focus a '/' command or '@' file mention trigger in the draft. */
  triggerPrefix: (prefix: '/' | '@') => void;
  /** Open the compact prompt library picker dialog. */
  openPromptPicker: () => void;
  /** Open the read-only `/btw` side-question overlay (R3). */
  openSideQuestion?: (initialQuestion?: string | null) => void;
  /** What the input still holds, for a surface that has to show it while the input is hidden. */
  draftText: () => string;
  focus: () => void;
};

function errorText(value: unknown): string {
  return errorMessage(value);
}

/** The first line of a suggested prompt, short enough to stand in as the placeholder. */
function suggestionPreview(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0] ?? '';
  return line.length > 96 ? `${line.slice(0, 95)}…` : line;
}

/** Concise human-readable byte size for image attachment hover details. */
function formatImageSize(bytes: number): string {
  if (!(bytes > 0)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let attachmentSeq = 0;
const nextAttachmentId = () => `attachment-${Date.now().toString(36)}-${(attachmentSeq += 1)}`;

type FileState = { query: string; files: string[]; truncated: boolean; loading: boolean; error: string };
/** Why the last send was held back, said once until the person types or it clears. */
type Blocked = 'starting' | 'reading' | null;
/** A dropped image the host is still reading. */
type ReadingImage = { id: string; name: string; path: string };
/** A pasted image this composer is still reading and validating. */
type PendingImage = { id: string; name: string };
/** An in-flight enqueue request waiting for the host (especially slow with images over SSH). */
type PendingEnqueue = {
  text: string;
  immediate: boolean;
  imageCount: number;
  fileCount: number;
  totalBytes: number;
};

/**
 * The conversation's input. Enter sends and Shift+Enter adds a line; while an input
 * method is composing, Enter belongs to the composition. `/` at the start opens the
 * agent's declared commands, `@` looks up files in the session directory and attaches
 * the chosen one (a `/` query that matches nothing says so instead of vanishing).
 * Images are attached by paste or drop only when the agent declared
 * it accepts them; a desktop drop delivers paths, so the host reads the picture
 * (with the session directory's approval rules) and it joins the tray like a pasted
 * one, shown as reading until then. Up and down on an empty input bring back earlier prompts.
 * The card is the input and one row of actions: icon tools and the selectors on the
 * left; context usage, session grants and the main button on the right. Idle, the row
 * holds no explanatory text (the keys are in the send button's hover text); a send that
 * is held back (the session connecting, a picture still being read) says why once.
 *
 * While a turn runs the draft stays editable: Enter (or "Queue") adds it, with its
 * attachments, to this session's queue above the card, and Ctrl/Cmd+Enter sends it
 * now, which stops the running turn first. The session host owns the queue (over SSH,
 * the remote session kernel, which keeps sending while this desktop is away) and sends
 * its head once the session is idle and the queue is not paused: after a turn that ended
 * normally, after the stop a "send now" asked for, or when the person continues a paused
 * queue. A stop, a turn that ended any other way, a failed send or a login pauses it. A
 * local queue survives a restart with the restore record and comes back paused. With an empty draft the main button stops the turn; with a
 * draft it queues, and a stop icon stays next to it.
 *
 * A send that fails keeps the draft and its attachments, and so does a turn the agent
 * answers with an error (its end reads `failed`): the prompt and its attachments come
 * back into an empty input. Images a sent prompt carried are kept for its message's
 * thumbnails. While the agent waits for a login the composer (and its queue) stays
 * mounted but hidden, so what it holds survives the login.
 */
const EMPTY_SUGGESTIONS: readonly AcpPromptSuggestion[] = Object.freeze([]);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set();
const EMPTY_WORKSPACES: BusinessWorkspace[] = [];

export const AcpComposer = memo(forwardRef<AcpComposerHandle, {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  live: boolean;
  /** A turn is in flight: a send joins the queue and the main button can stop it. */
  turnBusy: boolean;
  /** Something else (a stop, a close) is in flight. */
  busy: boolean;
  stopPending?: boolean;
  canSend: boolean;
  onSend: (text: string, attachments: AcpAttachment[]) => Promise<void>;
  onRefreshSession: () => Promise<AcpSessionSnapshot>;
  onCheckReview: (text: string) => Promise<boolean>;
  canRemoveReview: (text: string) => boolean;
  onRemoveReview: () => void;
  onLocateMessage: (id: string) => void;
  /** Called before an immediate send ("立即发送" / queued sendNow) interrupts the turn so the timeline stays pinned to bottom (R4). */
  onImmediateSend?: () => void;
  onStop: () => void;
  /** Force-stop a stuck turn after the stopping grace period expires (ADR-12). */
  onForceStop?: () => void;
  onHistoryReference?: (insert: (text: string) => void) => void;
  onListFiles: (query: string) => Promise<AcpFileList>;
  /** Reads a dropped image file for its preview (see native acp.readImage). */
  onReadImage: (path: string) => Promise<AcpImageFile>;
  /** Withdraws (denies) the approval card a removed dropped image left waiting. */
  onWithdrawAccess: (requestId: string) => Promise<void>;
  onSetMode: (modeId: string) => Promise<void>;
  onSetConfig: (configId: string, value: string | boolean) => Promise<void>;
  /** Whether this conversation pane is currently visible/active. */
  active?: boolean;
  /** Scope context for the integrated prompt library picker. */
  promptContext?: PromptContext | null;
  workspaces?: BusinessWorkspace[];
  /** Panel-wide drag state from AcpConversation. */
  dragActive?: boolean;
  /** The login panel stands in for the input; the draft is kept meanwhile. */
  hidden?: boolean;
  /** Optional Git worktree changes supplied by the parent for `@` Git context mentions (R8). */
  worktreeChanges?: AcpWorktreeChanges | null;
  /** Optional loader for a single worktree file diff when chosen via `@` Git mentions (R8). */
  onLoadWorktreeDiff?: (path: string) => Promise<AcpWorktreeFileDiff>;
  /** Optional refresh callback for Git worktree changes. */
  onRefreshWorktreeChanges?: () => Promise<AcpWorktreeChanges | null> | void;
  /** Context ring actions: `/compact` (when agent declares it) and summary continuation. */
  canCompact?: boolean;
  onCompact?: () => void;
  onSummary?: () => void;
  /** Optional navigation to Library / Secret Vault management from the secret picker empty state. */
  onOpenLibrary?: () => void;
}>(function AcpComposer({
  snapshot,
  toolName,
  live,
  turnBusy,
  busy,
  stopPending,
  canSend,
  onSend,
  onRefreshSession,
  onCheckReview,
  canRemoveReview,
  onRemoveReview,
  onLocateMessage,
  onImmediateSend,
  onStop,
  onForceStop,
  onHistoryReference,
  onListFiles,
  onReadImage,
  onWithdrawAccess,
  onSetMode,
  onSetConfig,
  active = true,
  promptContext = null,
  workspaces = EMPTY_WORKSPACES,
  dragActive = false,
  hidden = false,
  worktreeChanges = null,
  onLoadWorktreeDiff,
  onRefreshWorktreeChanges,
  canCompact = false,
  onCompact,
  onSummary,
  onOpenLibrary,
}, ref) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh');
  const listId = useId();
  const addMenuId = useId();
  const secretPickerId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const addMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const secretPickerRef = useRef<HTMLDivElement | null>(null);
  const secretSearchRef = useRef<HTMLInputElement | null>(null);
  const primaryRef = useRef<HTMLSpanElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);
  const trayRef = useRef<HTMLUListElement | null>(null);
  /** Where the pointer stood when a hover last took the selection. */
  const hoverPointRef = useRef<{ x: number; y: number } | null>(null);
  const promptPickerRef = useRef<PromptPickerHandle | null>(null);
  const templateSource = JSON.stringify([snapshot.id, promptContext && promptContextKey(promptContext), active, hidden]);
  const templateRequest = useRef(0);
  const [sideQuestionState, setSideQuestionState] = useState<{ open: boolean; question: string | null }>({ open: false, question: null });
  const [pendingInlineTemplate, setPendingInlineTemplate] = useState<{
    promptId: string;
    title: string;
    body: string;
    insertAt: number | undefined;
    context: PromptContext;
  } | null>(null);
  const ime = useImeGuard();
  useLayoutEffect(() => {
    setPendingInlineTemplate(null);
    return () => { templateRequest.current++; };
  }, [templateSource]);
  const [draft, setDraft] = useState(() => readAcpDraft(snapshot.id));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftSessionRef = useRef(snapshot.id);
  const [caret, setCaret] = useState(() => activeCompletionCaret(draft, draft.length));
  const caretRef = useRef(draft.length);
  function syncCompletionCaret(text: string, at: number) {
    const next = activeCompletionCaret(text, at);
    setCaret((prev) => (prev === next ? prev : next));
  }
  const pendingCaret = useRef<{ text: string; at: number; sessionId: string } | null>(null);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  /** Long pastes folded into the tray; the draft holds their references (ADR-6). */
  const [textBlocks, setTextBlocksState] = useState<PastedTextBlock[]>([]);
  const textBlocksRef = useRef(textBlocks);
  textBlocksRef.current = textBlocks;
  function setTextBlocks(next: PastedTextBlock[]) {
    textBlocksRef.current = next;
    setTextBlocksState(next);
  }
  const textBlockLabels: TextBlockLabels = {
    prefix: t('sessions.acpPastedTextPrefix'),
    lines: (count) => t('sessions.acpPastedTextLines', { count }),
  };
  const textBlockPrefixes = [textBlockLabels.prefix];
  /** An untouched picker placeholder belongs to the open menu. Never persist or export it. */
  function savedDraft(): string {
    const pending = pickerInsertion.current;
    return pending?.after === draftRef.current ? pending.before : draftRef.current;
  }
  /** The draft as it is sent and saved: each folded paste in its reference's place. */
  function expandedDraft(text = savedDraft()): string {
    return expandTextBlocks(text, textBlocksRef.current, textBlockPrefixes);
  }
  /** The session whose saved attachments have been read back, so nothing is saved
   *  over them before they are (ADR-6). */
  const [attachmentsLoadedFor, setAttachmentsLoadedFor] = useState<string | null>(null);
  /** True while the current tray's attachments exceeded the host's 24 MiB save bound (R6, ADR-10). */
  const [draftAttachmentsUnsaved, setDraftAttachmentsUnsaved] = useState(false);
  /** True after a reload when the previous run had unsaved oversized attachments. */
  const [draftAttachmentsReloadLost, setDraftAttachmentsReloadLost] = useState(false);
  const draftSaveSeqRef = useRef(0);
  const [reading, setReading] = useState<ReadingImage[]>([]);
  const readingRef = useRef<ReadingImage[]>([]);
  /** Pasted images this composer is still reading and validating: they show in the
   *  tray as reading, the way a dropped one does while the host reads it. */
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  /** Dropped images removed while the host was still reading them, by reading id (in
   *  drop order) with their path: a card their read opened (now or once it is
   *  published) is withdrawn. Keyed per reading, so the same path dropped and removed
   *  twice withdraws both cards. */
  const abandonedRef = useRef(new Map<string, string>());
  /** Cards already withdrawn, so a snapshot that still lists one as pending does not
   *  spend another removed reading on it. */
  const withdrawnRef = useRef(new Set<string>());
  const [notices, setNotices] = useState<string[]>([]);
  // Paths just handed over by addPaths (drop, 「引用为 @ 文件」): their tray chips are
  // marked for a moment so the person sees where the file went, including when it was
  // already attached and nothing new appears.
  const [arrivedPaths, setArrivedPaths] = useState<{ paths: ReadonlySet<string>; seq: number }>({ paths: new Set(), seq: 0 });
  useEffect(() => {
    if (!arrivedPaths.paths.size) return;
    const timer = window.setTimeout(() => setArrivedPaths((current) => (current.seq === arrivedPaths.seq ? { paths: new Set(), seq: current.seq } : current)), 1600);
    return () => window.clearTimeout(timer);
  }, [arrivedPaths]);
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  type DeliveryCopy = {
    session: string; seq: number; native: string | null; text: string; submitted: string; items: ComposerAttachment[];
    previous: Set<string>; result?: 'checking' | 'failed' | 'message' | 'queue' | 'unknown'; id?: string;
  };
  const [unconfirmed, setUnconfirmed] = useState<DeliveryCopy | null>(null);
  const [heldDeliveries, setHeldDeliveries] = useState<DeliveryCopy[]>([]);
  const unresolved = unconfirmed?.session === snapshot.id ? unconfirmed : null;
  const [settingError, setSettingError] = useState('');
  const [blocked, setBlocked] = useState<Blocked>(null);
  const [pendingEnqueue, setPendingEnqueue] = useState<PendingEnqueue | null>(null);
  const enqueuingRef = useRef(false);
  const [menuIndex, setMenuIndex] = useState(0);
  /** The token the person dismissed with Escape; its menu stays closed until it changes. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const pickerInsertion = useRef<{ before: string; caret: number; after: string } | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [secretPickerOpen, setSecretPickerOpen] = useState(false);
  const [secretItems, setSecretItems] = useState<PromptSecret[]>([]);
  const [secretLoading, setSecretLoading] = useState(false);
  const [secretError, setSecretError] = useState('');
  const [secretQuery, setSecretQuery] = useState('');
  const secretLoadSeqRef = useRef(0);
  const [mentionCategory, setMentionCategory] = useState<MentionCategory>('all');
  const pendingMentionCategoryRef = useRef<MentionCategory | null>(null);
  const [fileState, setFileState] = useState<FileState>({ query: '', files: [], truncated: false, loading: false, error: '' });
  const fileSeq = useRef(0);
  /** A lookup the person asked to try again: a fresh request for the same query. */
  const [fileRetry, setFileRetry] = useState(0);
  const [fetchedWorktree, setFetchedWorktree] = useState<AcpWorktreeChanges | null>(null);
  const worktreeSeq = useRef(0);
  const [promptMentions, setPromptMentions] = useState<{ query: string; items: PromptSummary[]; loading: boolean }>({ query: '', items: [], loading: false });
  const promptMentionSeq = useRef(0);
  /** Files referenced earlier in this session, so the `@` list offers them first. */
  const recentRef = useRef<string[]>([]);
  const [sent, setSent] = useState<string[]>([]);
  const historyIndex = useRef<number | null>(null);
  /** The text the last history recall put in the draft: what the history walk
   *  compares with, since a recalled prompt may have lost its image references. */
  const historyTextRef = useRef<string | null>(null);
  /** What the last submit did, said once to whoever cannot see it happen. */
  const [announcement, setAnnouncement] = useState('');
  const delivery = useRunningSend(snapshot, live && canSend && !hidden, isZh);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  /** The prompt last sent from here, until its turn ends, with the turn ends that
   *  existed before it was sent. */
  const awaitingRef = useRef<{ text: string; items: ComposerAttachment[]; before: Set<string> } | null>(null);
  /** The prompt of the last turn that ended so that it can be retried, as this input
   *  sent it (text before image renumbering, attachments with their data). */
  /** The last failed send, kept for 重试. `restored` marks that its attachments went back
   *  into the tray, which then decides which of them the user still wants sent. */
  const retryRef = useRef<{ turnItemId: string; text: string; items: ComposerAttachment[]; restored: boolean } | null>(null);
  /** Synchronously reserved image slots while FileReader / decode validation runs (prevents concurrent paste races, R9). */
  const inFlightImagesRef = useRef(0);
  const [inFlightImages, setInFlightImages] = useState(0);
  /** Monotonic 1-based sequence counter for numbered image attachments in the current draft (R9). */
  const imageSeqRef = useRef(0);
  /** Monotonic 1-based sequence counter for numbered file attachments in the current draft. */
  const fileSeqRef = useRef(0);
  const [compact, setCompact] = useState(false);
  const [composerWidth, setComposerWidth] = useState(0);
  const sessionId = snapshot.id;
  const draftDirtyRef = useRef(false);
  const draftRestoringRef = useRef(false);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const cancelScheduledDraftFlushRef = useRef<(() => void) | null>(null);
  const expandedDraftRef = useRef<() => string>(() => '');
  expandedDraftRef.current = () => expandedDraft();

  function flushDraftNow(targetSessionId: string) {
    cancelScheduledDraftFlushRef.current?.();
    cancelScheduledDraftFlushRef.current = null;
    if (!draftDirtyRef.current) return;
    draftDirtyRef.current = false;
    const text = expandedDraftRef.current();
    if (text.trim()) writeAcpDraft(targetSessionId, text);
    else clearAcpDraft(targetSessionId, { keepUnsavedAttachments: true });
  }

  // Restore persisted plain-text draft when switching session id, and debounce-persist edits (R9, R11).
  useEffect(() => {
    if (draftSessionRef.current === sessionId) return;
    flushDraftNow(draftSessionRef.current);
    pickerInsertion.current = null;
    setDismissed(null);
    // The restored draft is saved expanded: its blocks are ordinary text now.
    setTextBlocks([]);
    draftSessionRef.current = sessionId;
    draftRestoringRef.current = true;
    const restored = readAcpDraft(sessionId);
    draftRef.current = restored;
    caretRef.current = restored.length;
    setDraft(restored);
    syncCompletionCaret(restored, restored.length);
  }, [sessionId]);

  useEffect(() => {
    const flushIfDirty = () => {
      flushDraftNow(sessionIdRef.current);
    };
    window.addEventListener('pagehide', flushIfDirty);
    window.addEventListener('beforeunload', flushIfDirty);
    return () => {
      window.removeEventListener('pagehide', flushIfDirty);
      window.removeEventListener('beforeunload', flushIfDirty);
      flushIfDirty();
    };
  }, []);

  useEffect(() => {
    if (draftSessionRef.current !== sessionId || draft !== draftRef.current) return undefined;
    if (draftRestoringRef.current) {
      draftRestoringRef.current = false;
      return undefined;
    }
    cancelScheduledDraftFlushRef.current?.();
    cancelScheduledDraftFlushRef.current = null;
    if (!draft.trim()) {
      draftDirtyRef.current = false;
      clearAcpDraft(sessionId, { keepUnsavedAttachments: true });
      return undefined;
    }
    draftDirtyRef.current = true;
    const cancel = scheduleIdleDraftFlush(() => {
      cancelScheduledDraftFlushRef.current = null;
      if (!draftDirtyRef.current || sessionIdRef.current !== sessionId) return;
      draftDirtyRef.current = false;
      const text = expandedDraftRef.current();
      if (text.trim()) writeAcpDraft(sessionId, text);
      else clearAcpDraft(sessionId, { keepUnsavedAttachments: true });
    }, ACP_DRAFT_DEBOUNCE_MS);
    cancelScheduledDraftFlushRef.current = cancel;
    return () => {
      cancel();
      if (cancelScheduledDraftFlushRef.current === cancel) {
        cancelScheduledDraftFlushRef.current = null;
      }
    };
  }, [sessionId, draft]);

  // The pictures and files the draft carries come back from the host after a restart
  // (ADR-6), into a tray that holds none yet. A restored conversation's attachments may
  // arrive under its new id after this input opened; they are read again then.
  const [attachmentsReload, setAttachmentsReload] = useState(0);
  useEffect(() => {
    const moved = (event: Event) => {
      if ((event as CustomEvent<string>).detail === sessionIdRef.current) setAttachmentsReload((value) => value + 1);
    };
    window.addEventListener(ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, moved);
    return () => window.removeEventListener(ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, moved);
  }, []);
  useEffect(() => {
    setDraftAttachmentsUnsaved(false);
  }, [sessionId]);
  useEffect(() => {
    let cancelled = false;
    setAttachmentsLoadedFor(null);
    acp.draftAttachments(sessionId).then((saved) => {
      if (cancelled) return;
      setDraftAttachmentsReloadLost(hasUnsavedAcpDraftAttachments(sessionId));
      if (!saved.length) {
        savedAttachmentsRef.current = { sessionId, signature: '' };
        return;
      }
      if (attachmentsRef.current.some((item) => item.type === 'image' || item.type === 'file')) return;
      const restored = composerAttachmentsFromDraft(saved, nextAttachmentId);
      if (!restored.length) return;
      const next = [...attachmentsRef.current, ...restored];
      attachmentsRef.current = next;
      setAttachments(next);
      savedAttachmentsRef.current = { sessionId, signature: keptSignature(next) };
      imageSeqRef.current = Math.max(imageSeqRef.current, nextImageIndex(next, 0) - 1);
      fileSeqRef.current = Math.max(fileSeqRef.current, nextFileIndex(next, 0) - 1);
    }).catch(() => {}).finally(() => {
      if (!cancelled) setAttachmentsLoadedFor(sessionId);
    });
    return () => { cancelled = true; };
  }, [sessionId, attachmentsReload]);

  /** What was last kept for this draft, so an unchanged tray is not written again. */
  const savedAttachmentsRef = useRef<{ sessionId: string; signature: string } | null>(null);
  function keptSignature(items: readonly ComposerAttachment[]): string {
    const ids = items.filter((item) => item.type === 'image' || item.type === 'file').map((item) => item.id);
    return ids.length ? ids.join('\n') : '';
  }
  const pendingAttachmentsRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (attachmentsLoadedFor !== sessionId) return undefined;
    const kept = draftAttachmentsOf(attachments);
    const signature = keptSignature(attachments);
    const saved = savedAttachmentsRef.current;
    if (saved && saved.sessionId === sessionId && saved.signature === signature) return undefined;
    const save = () => {
      const seq = ++draftSaveSeqRef.current;
      const targetSession = sessionId;
      pendingAttachmentsRef.current = null;
      savedAttachmentsRef.current = { sessionId: targetSession, signature };
      if (!kept.length) {
        clearUnsavedAcpDraftAttachments(targetSession);
        if (sessionIdRef.current === targetSession) {
          setDraftAttachmentsUnsaved(false);
          setDraftAttachmentsReloadLost(false);
        }
        void acp.deleteDraftAttachments(targetSession).catch(() => {});
        return;
      }
      // Refused (beyond 24 MiB): keep the tray sendable/removable and warn visibly
      // instead of silently dropping the previously saved row (R6, ADR-10).
      void acp.setDraftAttachments(targetSession, kept).then(
        () => {
          clearUnsavedAcpDraftAttachments(targetSession);
          if (draftSaveSeqRef.current === seq && sessionIdRef.current === targetSession) {
            setDraftAttachmentsUnsaved(false);
            setDraftAttachmentsReloadLost(false);
          }
        },
        () => {
          markUnsavedAcpDraftAttachments(targetSession);
          if (draftSaveSeqRef.current === seq && sessionIdRef.current === targetSession) {
            setDraftAttachmentsUnsaved(true);
            setDraftAttachmentsReloadLost(false);
          }
        },
      );
    };
    pendingAttachmentsRef.current = save;
    const timer = window.setTimeout(save, 200);
    return () => {
      window.clearTimeout(timer);
    };
  }, [sessionId, attachments, attachmentsLoadedFor]);
  // A change still waiting when the input goes away is kept at once.
  useEffect(() => () => { pendingAttachmentsRef.current?.(); }, []);
  /** The waiting prompts, as the host (or the remote session kernel) holds them. */
  const queue = queueOf(snapshot);
  /** A send of this session waits for the host. Kept outside this view, so a pane
   *  mounted again neither sends twice nor forgets a send in flight. */
  const sending = useAcpQueueSending(sessionId);

  /** `@` needs a target-side read channel: the host publishes one for a local
   *  session and for an SSH target whose channel verified this attempt, and says
   *  why not for an endpoint or a target that did not answer. */
  const capabilities = composerCapabilities(snapshot);
  const { files: canListFiles, image: imageAllowed } = capabilities;
  /** Whether the conversation runs on this local machine (so local non-image
   *  file paths can be attached directly). Remote SSH and endpoint sessions
   *  still accept local images because images are sent inline as base64 bytes. */
  const sessionTarget = snapshot.services?.kind ?? snapshot.transport?.target;
  const isLocalSession = sessionTarget ? sessionTarget === 'local' : !snapshot.projectId?.startsWith('remote:');
  /** Why this target cannot list files; said instead of a made-up local list. */
  const fileTargetReason = snapshot.services?.reason ?? null;
  const commands = snapshot.commands ?? [];
  /** The one phase the status line and the main button both read (R21). */
  const phase = acpRunPhase(snapshot);

  // When other rows take space from the draft, keep the last line visible only
  // for a writer who was already there. Leave a scrolled-back draft alone.
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let height = node.clientHeight;
    const observer = new ResizeObserver(() => {
      const next = node.clientHeight;
      if (!next) return;
      if (next < height && node.selectionStart === node.value.length
        && node.scrollTop + height >= node.scrollHeight - 2) {
        node.scrollTop = node.scrollHeight;
      }
      height = next;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (node.clientWidth > 0) {
        const width = Math.round(node.clientWidth);
        setCompact(width < COMPACT_WIDTH || window.innerWidth <= COMPACT_WINDOW);
        setComposerWidth(width);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => { setSettingError(''); }, [snapshot.config]);

  // A reason clears once it no longer holds.
  const starting = snapshot.state === 'starting';
  const imagesBusy = reading.length > 0 || inFlightImages > 0;
  useEffect(() => {
    setBlocked((current) => {
      if (current === 'starting') return starting && live ? current : null;
      if (current === 'reading') return imagesBusy ? current : null;
      return current;
    });
  }, [starting, live, imagesBusy]);

  // Follow-up suggestions (G4): a list the person dismissed stays hidden, and the list
  // that was showing when a turn started is retired until the agent publishes another.
  const currentSuggestionsKey = suggestionsKey(snapshot.suggestions);
  const suggestionsKeyRef = useRef(currentSuggestionsKey);
  suggestionsKeyRef.current = currentSuggestionsKey;
  const [suggestionsDismissed, setSuggestionsDismissed] = useState<string | null>(null);
  const [suggestionsConsumed, setSuggestionsConsumed] = useState<string | null>(null);
  useEffect(() => {
    if (turnBusy) setSuggestionsConsumed(suggestionsKeyRef.current || null);
  }, [turnBusy]);
  useEffect(() => {
    setSuggestionsDismissed(null);
    setSuggestionsConsumed(null);
  }, [sessionId]);
  const hasDraftText = draft.length > 0;
  const hasDraftAttachments = attachments.length > 0 || textBlocks.length > 0 || reading.length > 0 || pendingImages.length > 0;
  const suggestionsIdle = live && !hidden && !turnBusy && snapshot.state === 'ready';
  const shownSuggestions = useMemo(() => {
    const next = visibleSuggestions({
      suggestions: snapshot.suggestions,
      idle: suggestionsIdle,
      draft: hasDraftText ? 'x' : '',
      hasAttachments: hasDraftAttachments,
      dismissedKey: suggestionsDismissed,
      consumedKey: suggestionsConsumed,
    });
    return next.length ? next : EMPTY_SUGGESTIONS;
  }, [snapshot.suggestions, suggestionsIdle, hasDraftText, hasDraftAttachments, suggestionsDismissed, suggestionsConsumed]);
  /** A suggestion only becomes the draft: the person still decides to send it. */
  function acceptSuggestion(suggestion: AcpPromptSuggestion) {
    setSuggestionsDismissed(currentSuggestionsKey);
    setText(suggestion.prompt);
  }

  const slash = commands.length ? slashQuery(draft, caret) : null;
  const slashMatches = useMemo(() => (slash == null ? [] : matchCommands(commands, slash)), [commands, slash]);
  const mention = slash == null && live ? mentionQuery(draft, caret) : null;
  // A `@` typed where target files cannot be listed still surfaces why files/git are unavailable,
  // while keeping terminal output and prompt templates available (R8).
  const mentionBlocked = !canListFiles && live && slash == null && mention != null;
  const slashKey = slash != null ? `slash:${slash}` : null;
  const mentionKey = mention ? `mention:${mention.start}` : null;
  const effectiveWorktree = canListFiles ? (worktreeChanges ?? fetchedWorktree) : null;
  const hasGitMentions = Boolean(canListFiles && effectiveWorktree?.available);
  const mentionCategories = useMemo(
    () => availableMentionCategories({ canListFiles, hasGit: hasGitMentions }),
    [canListFiles, hasGitMentions],
  );
  const slashOpen = slash != null && dismissed !== slashKey;
  const mentionActive = !!mention && dismissed !== mentionKey;
  const mentionRows = useMemo(
    () => (mention
      ? buildMultiCategoryMentions({
        category: mentionCategory,
        query: mention.query,
        canListFiles,
        files: fileState.files,
        recentFiles: recentRef.current,
        git: effectiveWorktree,
        terminals: snapshot.terminals ?? [],
        prompts: promptMentions.items,
        zh: isZh,
      })
      : []),
    [mention?.query, mentionCategory, canListFiles, fileState.files, effectiveWorktree, snapshot.terminals, promptMentions.items, isZh],
  );
  const filesExpected = canListFiles && (mentionCategory === 'all' || mentionCategory === 'files');
  const mentionReady = mention != null && (!filesExpected || fileState.query === mention.query);
  const hasNonFileContext = (snapshot.terminals?.length ?? 0) > 0
    || promptMentions.items.length > 0
    || promptMentions.loading
    || mentionCategory === 'terminal'
    || mentionCategory === 'prompts';
  // On non-local/endpoint targets without file access, open the context mention menu whenever
  // the query is bare `@` or non-file context sources (terminals / prompts) are available or loading.
  const mentionOpen = mentionActive && (canListFiles || hasNonFileContext || mention!.query === '');
  const menuItems = slashOpen ? slashMatches.length : mentionOpen && mentionReady ? mentionRows.length : 0;
  const menuOpen = slashOpen || mentionOpen;
  const pickerPending = pickerInsertion.current?.after === draft;
  const activeIndex = menuItems ? Math.min(menuIndex, menuItems - 1) : 0;
  /** The draft's `@` references, shown as removable chips under the input. */
  const references = useMemo(() => draftReferences(draft), [draft]);

  // Reset category filter whenever a new `@` token starts, honoring any category
  // pre-selected from the `+` context menu.
  useEffect(() => {
    const pending = pendingMentionCategoryRef.current;
    pendingMentionCategoryRef.current = null;
    setMentionCategory(pending ?? 'all');
  }, [mentionKey]);

  useEffect(() => {
    if (pickerPending && (!menuOpen || !live || hidden)) dismissPicker(false);
    if (!live || hidden) {
      setAddMenuOpen(false);
      setSecretPickerOpen(false);
    }
  }, [live, hidden, menuOpen, pickerPending]);

  function secretStatusKey(status: PromptSecretStatus): string {
    switch (status) {
      case 'available': return 'sessions.acpSecretStatusAvailable';
      case 'missing': return 'sessions.acpSecretStatusMissing';
      case 'unreadable': return 'sessions.acpSecretStatusUnreadable';
      default: return 'sessions.acpSecretStatusUnknown';
    }
  }

  function loadPromptSecrets() {
    if (!nativeAvailable) {
      setSecretItems([]);
      setSecretError('');
      setSecretLoading(false);
      return;
    }
    const seq = (secretLoadSeqRef.current += 1);
    setSecretLoading(true);
    setSecretError('');
    void native.listPromptSecrets()
      .then((list) => {
        if (secretLoadSeqRef.current !== seq) return;
        const sorted = [...(list ?? [])].sort((a, b) => {
          const rank = (s: PromptSecretStatus) => (s === 'available' ? 0 : s === 'missing' ? 1 : 2);
          return rank(a.status) - rank(b.status) || a.alias.localeCompare(b.alias);
        });
        setSecretItems(sorted);
      })
      .catch((value) => {
        if (secretLoadSeqRef.current !== seq) return;
        setSecretError(errorMessage(value));
      })
      .finally(() => {
        if (secretLoadSeqRef.current === seq) setSecretLoading(false);
      });
  }

  function openSecretPicker() {
    setAddMenuOpen(false);
    setSecretQuery('');
    setSecretPickerOpen(true);
    loadPromptSecrets();
  }

  const [secretActiveIndex, setSecretActiveIndex] = useState(0);
  const secretListRef = useRef<HTMLDivElement | null>(null);
  const filteredSecrets = useMemo(() => {
    const q = secretQuery.trim().toLowerCase();
    if (!q) return secretItems;
    return secretItems.filter((item) => item.alias.toLowerCase().includes(q));
  }, [secretItems, secretQuery]);

  const effectiveSecretIndex = filteredSecrets.length
    ? Math.min(secretActiveIndex, filteredSecrets.length - 1)
    : -1;

  useEffect(() => {
    setSecretActiveIndex(0);
  }, [secretQuery, secretPickerOpen]);

  useLayoutEffect(() => {
    if (!secretPickerOpen || effectiveSecretIndex < 0) return;
    const option = secretListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    option?.scrollIntoView({ block: 'nearest' });
  }, [secretPickerOpen, effectiveSecretIndex]);

  useEffect(() => {
    if (!secretPickerOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (secretPickerRef.current?.contains(target) || addMenuBtnRef.current?.contains(target))) return;
      setSecretPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setSecretPickerOpen(false);
      inputRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [secretPickerOpen]);

  const secretPickerStyle = useComposerPopover(secretPickerOpen, secretPickerRef, () => addMenuBtnRef.current?.getBoundingClientRect(), 320, 360);
  useLayoutEffect(() => {
    if (!secretPickerOpen) return;
    const frame = requestAnimationFrame(() => secretSearchRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [secretPickerOpen]);

  useEffect(() => {
    if (!addMenuOpen) return undefined;
    const close = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (addMenuRef.current?.contains(target) || addMenuBtnRef.current?.contains(target))) return;
      setAddMenuOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [addMenuOpen]);

  const addMenuStyle = useComposerPopover(addMenuOpen, addMenuRef, () => addMenuBtnRef.current?.getBoundingClientRect(), 272, 360);
  useLayoutEffect(() => {
    if (!addMenuOpen) return;
    const frame = requestAnimationFrame(() => {
      addMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [addMenuOpen]);

  // Keep the picker above the caret, even when the queue or attachment tray
  // fills the space between the draft and the timeline.
  useLayoutEffect(() => {
    const input = inputRef.current;
    const pane = input?.closest<HTMLElement>('[data-acp-main]');
    const root = rootRef.current;
    if (!menuOpen || hidden || !input || !pane || !root) return;
    const measure = () => {
      const room = input.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      root.style.setProperty('--acp-picker-room', `${Math.floor(room)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(root);
    observer.observe(input);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--acp-picker-room');
    };
  }, [menuOpen, hidden]);

  // Reveal the active option when the list opens, its results change or the
  // selection moves — a wrap from one end to the other lands outside the visible
  // box. The committed selection is the authority: it is read after the render
  // that moved it, never by position in the DOM.
  useLayoutEffect(() => {
    if (!menuOpen || !menuItems) return;
    const option = menuListRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    option?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, menuItems, activeIndex, slashKey, mentionKey, mentionCategory, fileState.query]);

  /** Take the selection with the pointer, but only when the pointer really moved.
   *  A browser re-dispatches a mouse move after the list scrolls under a resting
   *  pointer; that one repeats the last coordinates, and taking the selection
   *  from it would pull the keyboard back to whichever row the scroll left under
   *  the pointer. */
  function hoverSelect(index: number, event: ReactMouseEvent<HTMLElement>) {
    const last = hoverPointRef.current;
    if (last && last.x === event.clientX && last.y === event.clientY) return;
    hoverPointRef.current = { x: event.clientX, y: event.clientY };
    setMenuIndex(index);
  }

  // Look up files for the `@` being typed (strictly only when `canListFiles`); a stale answer never replaces a newer one.
  const mentionText = mentionOpen ? mention!.query : null;
  useEffect(() => {
    if (mentionText == null || !canListFiles || (mentionCategory !== 'all' && mentionCategory !== 'files')) return;
    const id = (fileSeq.current += 1);
    setFileState((current) => ({ ...current, loading: true, error: '' }));
    const timer = window.setTimeout(() => {
      onListFiles(mentionText)
        .then((list) => { if (fileSeq.current === id) setFileState({ query: mentionText, files: list.files ?? [], truncated: !!list.truncated, loading: false, error: '' }); })
        .catch((value) => { if (fileSeq.current === id) setFileState({ query: mentionText, files: [], truncated: false, loading: false, error: errorText(value) }); });
    }, 120);
    return () => window.clearTimeout(timer);
    // onListFiles is a fresh closure on every render; the query (or a retry) alone
    // decides a lookup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionText, fileRetry, canListFiles, mentionCategory]);

  // Lazily load Git worktree changes when `@` or `+` context menu opens on a file-capable target.
  useEffect(() => {
    if ((!mentionOpen && !addMenuOpen) || !canListFiles) return;
    if (worktreeChanges != null) return;
    const id = (worktreeSeq.current += 1);
    const load = onRefreshWorktreeChanges
      ? Promise.resolve(onRefreshWorktreeChanges())
      : (nativeAvailable ? acp.worktreeChanges(sessionId) : Promise.resolve(null));
    void load
      .then((result) => {
        if (worktreeSeq.current === id && result) setFetchedWorktree(result);
      })
      .catch(() => {
        if (worktreeSeq.current === id) setFetchedWorktree(null);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionOpen, mentionKey, addMenuOpen, canListFiles, sessionId, worktreeChanges != null]);

  // Lazily query prompt templates for `@` mentions (available on every target, including Endpoint).
  useEffect(() => {
    if (!mentionActive || !promptContext || (mentionCategory !== 'all' && mentionCategory !== 'prompts')) {
      setPromptMentions((current) => (current.loading ? { ...current, loading: false } : current));
      return;
    }
    const query = mention?.query ?? '';
    const id = (promptMentionSeq.current += 1);
    setPromptMentions((current) => ({ ...current, loading: true }));
    const timer = window.setTimeout(() => {
      void native.queryPrompts(promptContext, { search: query, limit: 20 })
        .then((page) => {
          if (promptMentionSeq.current === id) {
            setPromptMentions({ query, items: page?.items ?? [], loading: false });
          }
        })
        .catch(() => {
          if (promptMentionSeq.current === id) {
            setPromptMentions({ query, items: [], loading: false });
          }
        });
    }, 120);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionActive, mention?.query, mentionCategory, promptContext?.targetId, promptContext?.workspaceId, promptContext?.repositoryId]);

  useEffect(() => { setMenuIndex(0); }, [slashKey, mentionKey, mentionCategory, fileState.query]);

  // Only rebuild user prompt history when user messages actually change (never on streamed agent chunks).
  const userMessagesRef = useRef<{ refs: AcpSessionSnapshot['timeline']; texts: string[] }>({ refs: [], texts: [] });
  const timelineUsers = useMemo(() => {
    const nextRefs: AcpSessionSnapshot['timeline'] = [];
    for (let index = 0; index < snapshot.timeline.length; index += 1) {
      const item = snapshot.timeline[index];
      if (item.kind === 'message' && item.role === 'user' && !item.subagent) nextRefs.push(item);
    }
    const prev = userMessagesRef.current;
    if (prev.refs.length === nextRefs.length && prev.refs.every((item, index) => item === nextRefs[index])) {
      return prev.texts;
    }
    const texts = nextRefs.map((item) => (item.kind === 'message' ? item.text : ''));
    userMessagesRef.current = { refs: nextRefs, texts };
    return texts;
  }, [snapshot.timeline]);
  const history = useMemo(() => promptHistory(timelineUsers, sent), [timelineUsers, sent]);
  const lastTimelineItem = snapshot.timeline[snapshot.timeline.length - 1];
  const timelineEdgeKey = `${snapshot.timeline.length}:${lastTimelineItem?.id ?? ''}:${lastTimelineItem?.kind ?? ''}`;
  const userMessageCount = timelineUsers.length;

  // Apply the selection in the same commit as the inserted text. A callback
  // on the next frame could collapse a selection the user has just made.
  useLayoutEffect(() => {
    const move = pendingCaret.current;
    if (!move) return;
    pendingCaret.current = null;
    const node = inputRef.current;
    if (!node || move.sessionId !== sessionId || node.value !== move.text) return;
    node.focus();
    node.setSelectionRange(move.at, move.at);
  }, [draft, caret, sessionId]);

  function setText(text: string, at = text.length) {
    const node = inputRef.current;
    if (node?.value === text && draftRef.current === text) {
      node.focus();
      node.setSelectionRange(at, at);
      pendingCaret.current = null;
      caretRef.current = at;
      syncCompletionCaret(text, at);
      return;
    }
    pendingCaret.current = { text, at, sessionId };
    draftRef.current = text;
    caretRef.current = at;
    setDraft(text);
    syncCompletionCaret(text, at);
  }

  function resetImageSeqIfEmpty(list: readonly ComposerAttachment[]) {
    if (!list.some((entry) => entry.type === 'image') && !readingRef.current.length && inFlightImagesRef.current === 0) {
      imageSeqRef.current = 0;
    }
  }

  function resetFileSeqIfEmpty(list: readonly ComposerAttachment[]) {
    if (!list.some((entry) => entry.type === 'file')) {
      fileSeqRef.current = 0;
    }
  }

  /** Brings an earlier prompt back into the draft. Its attachments cannot come back with
   *  it, so a text that points at them loses those references (and says so) instead of
   *  naming an attachment the agent never received. */
  function recall(text: string) {
    const heldImages = attachmentsRef.current.some((item) => item.type === 'image');
    const heldFiles = attachmentsRef.current.some((item) => item.type === 'file');
    let nextText = text;
    let nextCaret = text.length;
    let removedImages = 0;
    let removedFiles = 0;
    if (!heldImages) {
      const stripped = stripImageReferences(nextText, [t('sessions.acpImagePrefix'), '图片', 'Image']);
      nextText = stripped.text;
      nextCaret = stripped.caret;
      removedImages = stripped.removed;
    }
    if (!heldFiles) {
      const stripped = stripFileReferences(nextText, [t('sessions.acpFilePrefix'), '文件', 'File']);
      nextText = stripped.text;
      if (stripped.removed) nextCaret = stripped.caret;
      removedFiles = stripped.removed;
    }
    if (removedImages && removedFiles) {
      setNotices((current) => [...new Set([...current, t('sessions.acpHistoryAttachmentsMissing')])]);
    } else if (removedImages) {
      setNotices((current) => [...new Set([...current, t('sessions.acpHistoryImagesMissing')])]);
    } else if (removedFiles) {
      setNotices((current) => [...new Set([...current, t('sessions.acpHistoryFilesMissing')])]);
    }
    historyTextRef.current = nextText;
    setText(nextText, nextCaret);
  }

  function allocateImageIndex(): number {
    const next = nextImageIndex(attachmentsRef.current, imageSeqRef.current);
    imageSeqRef.current = next;
    return next;
  }

  function allocateFileIndex(existing: readonly ComposerAttachment[] = attachmentsRef.current): number {
    const next = nextFileIndex(existing, fileSeqRef.current);
    fileSeqRef.current = next;
    return next;
  }

  function insertInlineTokens(tokens: readonly string[], insertFn: typeof insertImageReference) {
    if (!tokens.length) return;
    const node = inputRef.current;
    let text = draftRef.current;
    const hasLiveSelection = Boolean(node && document.activeElement === node && node.value === text);
    const liveStart = hasLiveSelection ? (node?.selectionStart ?? caretRef.current) : caretRef.current;
    const liveEnd = hasLiveSelection ? (node?.selectionEnd ?? liveStart) : liveStart;
    let pos = Math.max(0, Math.min(text.length, liveStart));
    const end = Math.max(pos, Math.min(text.length, liveEnd));
    if (end > pos) {
      text = `${text.slice(0, pos)}${text.slice(end)}`;
    }
    for (const token of tokens) {
      const next = insertFn(text, pos, token);
      text = next.text;
      pos = next.caret;
    }
    setText(text, pos);
  }

  function insertImageRefs(indices: readonly number[]) {
    if (!indices.length) return;
    const labelPrefix = t('sessions.acpImagePrefix');
    insertInlineTokens(indices.map((index) => imageReferenceTag(index, labelPrefix)), insertImageReference);
  }

  function insertFileRefs(indices: readonly number[]) {
    if (!indices.length) return;
    const labelPrefix = t('sessions.acpFilePrefix');
    insertInlineTokens(indices.map((index) => fileReferenceTag(index, labelPrefix)), insertFileReference);
  }

  function removeAttachment(item: ComposerAttachment) {
    const remaining = attachmentsRef.current.filter((entry) => entry.id !== item.id);
    attachmentsRef.current = remaining;
    setAttachments(remaining);
    setBrokenImages((current) => {
      if (!Object.hasOwn(current, item.id)) return current;
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    if (item.type === 'image' && item.index != null) {
      const cleaned = removeImageReference(draftRef.current, item.index, [t('sessions.acpImagePrefix'), '图片', 'Image']);
      if (cleaned.text !== draftRef.current) setText(cleaned.text, cleaned.caret);
    } else if (item.type === 'file') {
      // Bidirectional sync: removing a file chip from the tray also strips its `@path`
      // mentions and `[文件 N]` / `[File N]` references from the draft so it never leaves
      // dangling references or teleports into the loose references strip.
      let nextText = draftRef.current;
      let nextCaret = caretRef.current;
      if (item.index != null) {
        const cleaned = removeFileReference(nextText, item.index, [t('sessions.acpFilePrefix'), '文件', 'File']);
        nextText = cleaned.text;
        nextCaret = cleaned.caret;
      }
      const matching = draftReferences(nextText).filter((ref) => ref.path === item.path);
      for (let i = matching.length - 1; i >= 0; i -= 1) {
        const res = removeReference(nextText, matching[i]);
        nextText = res.text;
        nextCaret = res.caret;
      }
      if (nextText !== draftRef.current) setText(nextText, nextCaret);
    }
    resetImageSeqIfEmpty(remaining);
    resetFileSeqIfEmpty(remaining);
  }

  /** A long paste becomes a block in the tray; its reference takes the selection's place. */
  function foldPaste(content: string, start: number, end: number) {
    const next = insertTextBlock(draftRef.current, start, end, textBlocksRef.current, { id: nextAttachmentId(), content }, textBlockLabels);
    setTextBlocks(next.blocks);
    setDismissed(null);
    setError('');
    setBlocked(null);
    setText(next.text, next.caret);
  }

  /** "Expand": the block's text goes into the draft as ordinary text. */
  function expandBlock(block: PastedTextBlock) {
    const next = expandTextBlock(draftRef.current, textBlocksRef.current, block.index, textBlockLabels);
    setTextBlocks(next.blocks);
    setText(next.text, next.caret);
  }

  /** "×": the block and its reference leave the draft. */
  function removeBlock(block: PastedTextBlock) {
    const next = removeTextBlock(draftRef.current, textBlocksRef.current, block.index, textBlockLabels);
    setTextBlocks(next.blocks);
    setText(next.text, next.caret);
  }

  function adjustInFlightImages(delta: number) {
    const next = Math.max(0, inFlightImagesRef.current + delta);
    inFlightImagesRef.current = next;
    setInFlightImages(next);
  }

  function imagesBusyNow(): boolean {
    return readingRef.current.length > 0 || inFlightImagesRef.current > 0;
  }

  async function addFiles(files: File[]) {
    if (!files.length) return;
    const reasons: string[] = [];
    let tooMany = false;
    const reserved: Array<{ file: File; rawName: string; index: number; pendingId: string }> = [];

    // Synchronously validate and reserve capacity + sequence numbers before awaiting reads,
    // eliminating count and numbering races across rapid concurrent pastes (R9).
    for (const file of files) {
      const rawName = file.name || file.type || 'image';
      if (!file.type.startsWith('image/')) { reasons.push(t('sessions.acpFileUnsupported', { name: rawName })); continue; }
      if (!imageAllowed) { reasons.push(t('sessions.acpImageUnsupported', { tool: toolName })); continue; }
      if (!ACP_IMAGE_TYPES.includes(file.type)) { reasons.push(t('sessions.acpImageType')); continue; }
      if (file.size <= 0) { reasons.push(t('sessions.acpImageEmpty', { name: rawName })); continue; }
      if (file.size > ACP_IMAGE_BYTES) { reasons.push(t('sessions.acpImageTooLarge', { name: rawName })); continue; }
      if (imageCount() >= ACP_IMAGE_LIMIT) { tooMany = true; continue; }
      adjustInFlightImages(1);
      reserved.push({ file, rawName, index: allocateImageIndex(), pendingId: nextAttachmentId() });
    }
    if (tooMany) reasons.push(t('sessions.acpImageTooMany', { count: ACP_IMAGE_LIMIT }));
    // A pasted picture is read here, not by the host: until it is read and
    // validated it shows in the tray as reading, the way a dropped one does.
    if (reserved.length) {
      setPendingImages((current) => [...current, ...reserved.map((entry) => ({ id: entry.pendingId, name: entry.rawName }))]);
    }

    const labelPrefix = t('sessions.acpImagePrefix');
    const added: ComposerAttachment[] = [];
    const insertedIndices: number[] = [];
    const readPending: string[] = [];
    for (const entry of reserved) {
      let accepted = false;
      try {
        const dataBase64 = await readBase64(entry.file);
        if (!dataBase64.trim()) {
          reasons.push(t('sessions.acpImageEmpty', { name: entry.rawName }));
          continue;
        }
        const valid = await validateImageDataUrl(entry.file.type, dataBase64);
        if (!valid) {
          reasons.push(t('sessions.acpImageCorrupt', { name: entry.rawName }));
          continue;
        }
        const displayName = imageAttachmentLabel(entry.index, entry.file.name, labelPrefix);
        // The data URL is built once here, so a render never rebuilds it.
        added.push(withImageDataUrl({
          id: nextAttachmentId(),
          type: 'image',
          name: displayName,
          mimeType: entry.file.type,
          dataBase64,
          size: entry.file.size,
          index: entry.index,
        }));
        insertedIndices.push(entry.index);
        readPending.push(entry.pendingId);
        accepted = true;
      } catch {
        reasons.push(t('sessions.acpImageReadFailed', { name: entry.rawName }));
      } finally {
        // Release slot immediately only on rejection/error; accepted slots stay reserved
        // until atomically committed to `attachmentsRef.current` below. A refused
        // picture stops reading at once; a read one keeps reading until it is in the tray.
        if (!accepted) {
          adjustInFlightImages(-1);
          setPendingImages((current) => current.filter((item) => item.id !== entry.pendingId));
        }
      }
    }

    if (added.length) {
      const next = [...attachmentsRef.current, ...added];
      attachmentsRef.current = next;
      adjustInFlightImages(-added.length);
      setAttachments(next);
      insertImageRefs(insertedIndices);
      const read = new Set(readPending);
      setPendingImages((current) => current.filter((item) => !read.has(item.id)));
    } else {
      resetImageSeqIfEmpty(attachmentsRef.current);
    }
    if (reasons.length) setNotices([...new Set(reasons)]);
    else if (added.length) setNotices([]);
  }

  /** Images in the tray, counting those still being read or decoded. */
  function imageCount(): number {
    return attachmentsRef.current.filter((item) => item.type === 'image').length
      + readingRef.current.length
      + inFlightImagesRef.current;
  }

  function setReadingImages(next: ReadingImage[]) {
    readingRef.current = next;
    setReading(next);
  }

  /** Remove a dropped image still being read. Its approval card, if the host opened
   *  one, is withdrawn so nothing is left waiting for a picture nobody wants. */
  function removeReading(item: ReadingImage) {
    const next = readingRef.current.filter((entry) => entry.id !== item.id);
    setReadingImages(next);
    abandonedRef.current.set(item.id, item.path);
    withdrawAbandoned();
    resetImageSeqIfEmpty(attachmentsRef.current);
  }

  function withdrawAbandoned() {
    const abandoned = abandonedRef.current;
    const pending = new Set(snapshot.pending);
    const withdrawn = withdrawnRef.current;
    // Forget withdrawn cards the host no longer lists as pending.
    for (const id of withdrawn) if (!pending.has(id)) withdrawn.delete(id);
    if (!abandoned.size) return;
    for (const item of snapshot.timeline) {
      if (item.kind !== 'access' || item.userPath == null || item.decision !== 'pending' || !item.requestId || !pending.has(item.requestId)) continue;
      if (withdrawn.has(item.requestId)) continue;
      // A path dropped again meanwhile is wanted after all.
      if (readingRef.current.some((entry) => entry.path === item.userPath)) continue;
      // Cards open in drop order, so the oldest removed reading of this path owns it.
      let owner: string | null = null;
      for (const [id, path] of abandoned) if (path === item.userPath) { owner = id; break; }
      if (owner == null) continue;
      abandoned.delete(owner);
      withdrawn.add(item.requestId);
      void onWithdrawAccess(item.requestId).catch(() => {});
    }
  }

  function turnEndIds(): Set<string> {
    return new Set(snapshotRef.current.timeline.filter((item) => item.kind === 'turn').map((item) => item.id));
  }

  /** The sent prompt's turn has ended: one the agent answered with an error gives
   *  the prompt and its attachments back to an input that is still empty. */
  function restoreFailedPrompt() {
    const awaiting = awaitingRef.current;
    if (!awaiting) return;
    const ended = snapshotRef.current.timeline.find((item) => item.kind === 'turn' && !awaiting.before.has(item.id));
    if (!ended || ended.kind !== 'turn') return;
    awaitingRef.current = null;
    const record = ended.reason === 'failed' || ended.reason === 'limit' || ended.reason === 'unknown'
      ? { turnItemId: ended.id, text: awaiting.text, items: awaiting.items, restored: false }
      : null;
    retryRef.current = record;
    if (ended.reason !== 'failed') return;
    if (awaiting.text && !draftRef.current) {
      draftRef.current = awaiting.text;
      caretRef.current = awaiting.text.length;
      setDraft(awaiting.text);
      syncCompletionCaret(awaiting.text, awaiting.text.length);
    }
    if (awaiting.items.length) {
      setAttachments((current) => {
        if (current.length) return current;
        if (record) record.restored = true;
        attachmentsRef.current = awaiting.items;
        imageSeqRef.current = Math.max(imageSeqRef.current, nextImageIndex(awaiting.items, 0) - 1);
        fileSeqRef.current = Math.max(fileSeqRef.current, nextFileIndex(awaiting.items, 0) - 1);
        return awaiting.items;
      });
    }
  }

  // The turn end usually arrives after the send resolved, but may come first.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { restoreFailedPrompt(); }, [timelineEdgeKey, snapshot.state]);

  // The card of a removed image may be published after the removal.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { withdrawAbandoned(); }, [timelineEdgeKey, snapshot.pending]);

  function addPaths(paths: string[]) {
    const reasons: string[] = [];
    const known = new Set([
      ...attachmentsRef.current.flatMap((item) => (item.type === 'file' ? [item.path] : item.type === 'image' && item.source ? [item.source] : [])),
      ...readingRef.current.map((item) => item.path),
    ]);
    const added: ComposerAttachment[] = [];
    const toRead: ReadingImage[] = [];
    let images = imageCount();
    let tooMany = false;
    const arrived = new Set<string>();
    for (const path of paths) {
      if (!path.trim()) continue;
      if (known.has(path)) { arrived.add(path); continue; }
      known.add(path);
      if (isImagePath(path)) {
        // A dropped picture is still a picture (including for remote SSH and endpoint
        // sessions, where images travel inline as base64 bytes): without the image
        // capability it is refused for the same reason a pasted one is; with it, the
        // host reads it and it is previewed and sent as an image.
        if (!imageAllowed) { reasons.push(t('sessions.acpImageUnsupported', { tool: toolName })); continue; }
        if (images >= ACP_IMAGE_LIMIT) { tooMany = true; continue; }
        images += 1;
        toRead.push({ id: nextAttachmentId(), name: baseName(path), path });
        continue;
      }
      if (!isLocalSession) {
        reasons.push(t('sessions.acpRemoteFilePath'));
        continue;
      }
      added.push({
        id: nextAttachmentId(),
        type: 'file',
        name: baseName(path),
        path,
        index: allocateFileIndex([...attachmentsRef.current, ...added]),
      });
      arrived.add(path);
    }
    if (arrived.size) setArrivedPaths((current) => ({ paths: arrived, seq: current.seq + 1 }));
    if (tooMany) reasons.push(t('sessions.acpImageTooMany', { count: ACP_IMAGE_LIMIT }));
    setNotices([...new Set(reasons)]);
    if (added.length) {
      const next = [...attachmentsRef.current, ...added];
      attachmentsRef.current = next;
      setAttachments(next);
    }
    if (toRead.length) {
      setReadingImages([...readingRef.current, ...toRead]);
      for (const item of toRead) void readImage(item);
    }
  }

  /** Read one dropped image through the host; a failure says why instead of
   *  attaching the path as a plain file. Removed from the tray meanwhile, the
   *  result is dropped. */
  async function readImage(item: ReadingImage) {
    let image: ComposerAttachment | null = null;
    let reason = '';
    const labelPrefix = t('sessions.acpImagePrefix');
    try {
      const file = await onReadImage(item.path);
      if (!ACP_IMAGE_TYPES.includes(file.mimeType)) reason = t('sessions.acpImageType');
      else if (file.size <= 0 || !file.dataBase64.trim()) reason = t('sessions.acpImageEmpty', { name: item.name });
      else if (file.size > ACP_IMAGE_BYTES) reason = t('sessions.acpImageTooLarge', { name: item.name });
      else {
        const valid = await validateImageDataUrl(file.mimeType, file.dataBase64);
        if (!valid) {
          reason = t('sessions.acpImageCorrupt', { name: item.name });
        } else {
          const index = allocateImageIndex();
          const displayName = imageAttachmentLabel(index, file.name || item.name, labelPrefix);
          // The data URL is built once here, so a render never rebuilds it.
          image = withImageDataUrl({
            id: item.id,
            type: 'image',
            name: displayName,
            mimeType: file.mimeType,
            dataBase64: file.dataBase64,
            size: file.size,
            source: item.path,
            index,
          });
        }
      }
    } catch (value) {
      reason = t('sessions.acpImageReadFailedReason', { name: item.name, reason: errorText(value) });
    }
    if (!readingRef.current.some((entry) => entry.id === item.id)) {
      // Removed meanwhile: its read is over, so there is no card left to withdraw.
      abandonedRef.current.delete(item.id);
      resetImageSeqIfEmpty(attachmentsRef.current);
      return;
    }
    setReadingImages(readingRef.current.filter((entry) => entry.id !== item.id));
    if (image) {
      const added = image;
      attachmentsRef.current = [...attachmentsRef.current, added];
      setAttachments((current) => [...current, added]);
      if (added.type === 'image' && added.index != null) insertImageRefs([added.index]);
    } else {
      resetImageSeqIfEmpty(attachmentsRef.current);
    }
    if (reason) setNotices((current) => [...new Set([...current, reason])]);
  }

  function attachFile(path: string, fromMention = false) {
    if (attachmentsRef.current.some((item) => item.type === 'file' && item.path === path)) return;
    const next: ComposerAttachment[] = [
      ...attachmentsRef.current,
      {
        id: nextAttachmentId(),
        type: 'file',
        name: path,
        path,
        index: allocateFileIndex(),
        ...(fromMention ? { fromMention: true } : {}),
      },
    ];
    attachmentsRef.current = next;
    setAttachments(next);
  }

  function attachContext(context: { kind: 'git_diff' | 'terminal'; label: string; content: string; truncated: boolean; sourceId?: string }) {
    if (context.sourceId && attachmentsRef.current.some((item) => item.type === 'context' && item.sourceId === context.sourceId)) {
      return;
    }
    const next: ComposerAttachment[] = [
      ...attachmentsRef.current,
      {
        id: nextAttachmentId(),
        type: 'context',
        kind: context.kind,
        name: context.label,
        label: context.label,
        content: context.content,
        truncated: context.truncated,
        ...(context.sourceId ? { sourceId: context.sourceId } : {}),
      },
    ];
    attachmentsRef.current = next;
    setAttachments(next);
  }

  /** A file this session already referenced comes first the next time `@` opens. */
  function rememberReference(path: string) {
    recentRef.current = [path, ...recentRef.current.filter((item) => item !== path)].slice(0, 20);
  }

  function retainUnconfirmed(before: AcpSessionSnapshot, text: string, submitted: string, items: ComposerAttachment[]) {
    // The submitted tray belongs to this copy. New attachments added while the
    // host was replying stay with the later draft, even after an unlock.
    const ids = new Set(items.map(item => item.id));
    const remaining = attachmentsRef.current.filter(item => !ids.has(item.id));
    attachmentsRef.current = remaining;
    setAttachments(remaining);
    resetImageSeqIfEmpty(remaining);
    resetFileSeqIfEmpty(remaining);
    setUnconfirmed({
      session: before.id, native: before.nativeSessionId, seq: before.seq, text, submitted, items,
      previous: new Set([
        ...before.timeline.filter(item => item.kind === 'message' && item.role === 'user').map(item => item.id),
        ...queueOf(before).items.map(item => item.id),
      ]),
    });
  }

  function restoreDelivery(copy: DeliveryCopy) {
    if (!canSend || unresolved || draftRef.current || attachmentsRef.current.length || imagesBusyNow() ||
      copy.session !== snapshot.id || copy.native !== snapshot.nativeSessionId) return;
    attachmentsRef.current = copy.items;
    setAttachments(copy.items);
    setTextBlocks([]);
    setText(copy.text);
    setHeldDeliveries(current => current.filter(entry => entry !== copy));
  }

  function deliveryDetails(copy: DeliveryCopy) {
    return <details>
      <summary>{t('sessions.acpDeliveryFull')}</summary>
      <p>{copy.submitted}</p>
      {copy.items.map(item => <div key={item.id}>{item.type === 'file' ? item.path : item.name}</div>)}
    </details>;
  }

  async function checkDelivery() {
    if (!unresolved || !canSend || unresolved.result === 'checking') return;
    const checking = { ...unresolved, result: 'checking' as const };
    setUnconfirmed(checking);
    try {
      const state = await onRefreshSession();
      if (state.id !== checking.session || state.nativeSessionId !== checking.native || state.seq < checking.seq) {
        throw new Error('stale');
      }
      // Matching text is only a navigation hint. Echoes and other devices can create identical entries.
      const messages = state.timeline.filter(item => item.kind === 'message' && item.role === 'user' &&
        !item.subagent && item.text.trim() === checking.submitted.trim() && !checking.previous.has(item.id));
      const queued = queueOf(state).items.filter(item => !checking.previous.has(item.id) && item.text.trim() === checking.submitted.trim());
      const unique = messages.length + queued.length === 1;
      setUnconfirmed(current => current !== checking ? current : {
        ...checking, result: unique ? messages.length ? 'message' : 'queue' : 'unknown',
        id: unique ? messages[0]?.id ?? queued[0]?.id : undefined,
      });
    } catch {
      setUnconfirmed(current => current === checking ? { ...checking, result: 'failed' } : current);
    }
  }

  async function deliver(text: string, items: ComposerAttachment[], checked = false) {
    if (unresolved) throw new Error(t('sessions.acpCheckDelivery'));
    const submitted = snapshotRef.current;
    if (!checked && text.includes('## Diff Review (') && !await onCheckReview(text)) throw new Error(t('sessions.acpReviewRecheck'));
    const before = turnEndIds();
    const users = userMessageIds(snapshotRef.current.timeline);
    const composedText = composePromptWithContexts(submittedAttachmentText(text, items), items, { zh: isZh });
    const receipt = reviewReceipt(sessionId, text, snapshotRef.current);
    try {
      await onSend(composedText, attachmentPayload(items));
      receipt('sent');
    } catch (error) {
      const uncertain = deliveryUncertain(error);
      if (uncertain) retainUnconfirmed(submitted, text, composedText, items);
      receipt(uncertain ? 'unknown' : 'failed');
      throw error;
    }
    const images = items.filter((item) => item.type === 'image').map((item, index) => ({
      name: item.name.replace(/^(图片|Image) \d+(?= · |$)/, (_, prefix: string) => `${prefix} ${index + 1}`),
      mimeType: item.mimeType,
      dataBase64: item.dataBase64,
    }));
    expectAcpImages(sessionId, users, images);
    bindAcpImages(sessionId, snapshotRef.current.timeline);
    if (text) setSent((current) => [...current, text].slice(-100));
    historyIndex.current = null;
    historyTextRef.current = null;
    awaitingRef.current = { text, items, before };
    restoreFailedPrompt();
  }

  /** Prepares local `{{cliora-secret:…}}` references for queued/immediate sends the same way
   *  `promptConversation` does for idle sends: aliases replace references and local broker
   *  instructions are appended, while remote/endpoint sessions forward text unchanged. */
  async function prepareQueuedPromptText(text: string): Promise<string> {
    const snap = snapshotRef.current;
    const target = snap.transport?.target;
    const local = target ? target === 'local' : (!snap.hasSshOwner && !snap.projectId?.startsWith('remote:'));
    if (!local || !snap.toolId || !promptSecretTokens(text).length) return text;
    return localSessionPrompt(text, snap.toolId);
  }

  /**
   * Sends or enqueues ONLY the passed plain text with empty attachments, without
   * sweeping unrelated pending image/file/context attachments in the composer tray
   * and without wiping unrelated composer draft text (R4, R8).
   */
  async function submitPlainText(rawText: string) {
    if (unresolved) throw new Error(t('sessions.acpCheckDelivery'));
    const text = rawText.trim();
    if (!text) return;
    if (!canSend || !live || hidden) {
      throw new Error(isZh ? '当前会话状态不可发送消息' : 'Cannot send in the current session state');
    }
    if (turnBusy) {
      if (text.includes('## Diff Review (') && !await onCheckReview(text)) throw new Error(t('sessions.acpReviewRecheck'));
      if (enqueuingRef.current) throw new Error(t('sessions.acpSendBusy'));
      enqueuingRef.current = true;
      setError('');
      setPendingEnqueue({
        text,
        immediate: false,
        imageCount: 0,
        fileCount: 0,
        totalBytes: 0,
      });
      let outgoing: string | undefined;
      try {
        outgoing = await prepareQueuedPromptText(text);
        await changeAcpQueue(sessionId, {
          op: 'add',
          text: outgoing,
          attachments: [],
          labels: [],
          immediate: false,
        });
      } catch (value) {
        if (outgoing !== undefined && deliveryUncertain(value)) retainUnconfirmed(snapshot, text, outgoing, []);
        throw value;
      } finally {
        enqueuingRef.current = false;
        setPendingEnqueue(null);
      }
      setAnnouncement(t('sessions.acpSendAnnounceQueued', { count: queueOf(snapshotRef.current).items.length + 1 }));
      return;
    }
    if (!beginAcpSend(sessionId)) {
      throw new Error(t('sessions.acpSendBusy'));
    }
    setError('');
    try {
      await deliver(text, []);
      setAnnouncement(t('sessions.acpSendAnnounceSent'));
    } finally {
      endAcpSend(sessionId);
    }
  }

  /** A file the restored draft kept that no longer exists is not sent: the person
   *  removes it first, and is told so. */
  function missingAttachment(items: readonly ComposerAttachment[]): string | null {
    const missing = items.find((item) => item.type === 'file' && item.missing);
    return missing ? t('sessions.acpDraftAttachmentMissingSend', { name: missing.name }) : null;
  }

  /** Send, then clear only what was sent: text typed meanwhile stays. A draft's folded
   *  pastes go out as the text they stand for. */
  async function send(draftText: string, fromDraft: boolean, now = false) {
    if (unresolved) throw new Error(t('sessions.acpCheckDelivery'));
    const items = attachmentsRef.current;
    const text = fromDraft ? expandedDraft(draftText) : draftText;
    if (!text && !items.length && !imagesBusyNow()) return;
    const missing = missingAttachment(items);
    if (missing) {
      if (fromDraft) { setError(missing); return; }
      throw new Error(missing);
    }
    // A picture still being read or decoded would silently miss the prompt.
    if (imagesBusyNow()) {
      if (fromDraft) return;
      throw new Error(t('sessions.acpImageReadingBusy'));
    }
    if (!beginAcpSend(sessionId)) {
      if (fromDraft) return;
      throw new Error(t('sessions.acpSendBusy'));
    }
    setError('');
    const sentDraft = draftRef.current;
    const sentTextBlocks = textBlocks;
    if (text.includes('## Diff Review (')) {
      const verified = await onCheckReview(text);
      if (!verified || (fromDraft && (draftRef.current !== sentDraft || attachmentsRef.current !== items))) {
        endAcpSend(sessionId);
        const message = t('sessions.acpReviewRecheck');
        if (fromDraft) { setError(message); return; }
        throw new Error(message);
      }
    }
    if (fromDraft) {
      // Clear the composer optimistically once validation and the single-send lock pass:
      // the backend publishes the user bubble and flips the session to `running` before
      // local checkpoint capture and wire write finish, so waiting for `deliver()` to
      // resolve would leave the just-sent text sitting in the input beside `加入队列`.
      // Reading `draftRef.current` also avoids stale React closures on rapid IME commits.
      draftRef.current = '';
      caretRef.current = 0;
      draftDirtyRef.current = false;
      clearAcpDraft(sessionId);
      clearUnsavedAcpDraftAttachments(sessionId);
      setDraftAttachmentsReloadLost(false);
      setTextBlocks([]);
      setDraft('');
      syncCompletionCaret('', 0);
    }
    let accepted = false;
    try {
      await deliver(text, items, true);
      accepted = true;
      const ids = new Set(items.map((item) => item.id));
      const remaining = attachmentsRef.current.filter((item) => !ids.has(item.id));
      attachmentsRef.current = remaining;
      setAttachments(remaining);
      setBrokenImages({});
      resetImageSeqIfEmpty(remaining);
      resetFileSeqIfEmpty(remaining);
      setNotices([]);
      setAnnouncement(now ? t('sessions.acpSendAnnounceNow') : t('sessions.acpSendAnnounceSent'));
    } catch (value) {
      if (fromDraft) {
        if (!deliveryUncertain(value) && !draftRef.current && sentDraft) {
          draftRef.current = sentDraft;
          caretRef.current = sentDraft.length;
          setTextBlocks(sentTextBlocks);
          setDraft(sentDraft);
          syncCompletionCaret(sentDraft, sentDraft.length);
        }
        if (!deliveryUncertain(value)) setError(errorText(value));
      }
      throw value;
    } finally {
      void accepted;
      endAcpSend(sessionId);
    }
  }

  /** Sends the last turn's prompt again (R4/R9). What this input kept of that send is sent
   *  as it was; when attachments are no longer available, it never silently sends partial text—
   *  instead it restores the prompt to the input (when non-empty), focuses the composer, and lists
   *  the missing attachment names. A draft that is just the restored prompt is cleared on send. */
  async function retry(target: { turnItemId: string; text: string; hasAttachments: boolean; attachmentNames?: string[] }) {
    if (!canSend || turnBusy || !live || hidden) return;
    if (imagesBusyNow()) { setBlocked('reading'); return; }
    // Kept only when it is the same turn and the same prompt the timeline shows
    // (including any prepended `@` context blocks composed by `deliver()`).
    const record = retryRef.current;
    const kept = record && record.turnItemId === target.turnItemId
      && composePromptWithContexts(submittedAttachmentText(record.text, record.items), record.items, { zh: isZh }).trim() === target.text.trim()
      ? record : null;
    // Attachments given back to the tray are sent only while they are still there:
    // one the user removed from it is not sent again, and that is no loss.
    const present = new Set(attachmentsRef.current.map((item) => item.id));
    const items = kept ? (kept.restored ? kept.items.filter((item) => present.has(item.id)) : kept.items) : [];
    // A removed image or file takes its inline reference out of the prompt too, the same way
    // removing it from the tray took it out of the draft.
    let text = kept ? kept.text : target.text.trim();
    if (kept?.restored) {
      const imagePrefixes = [t('sessions.acpImagePrefix'), '图片', 'Image'];
      const filePrefixes = [t('sessions.acpFilePrefix'), '文件', 'File'];
      for (const item of kept.items) {
        if (present.has(item.id)) continue;
        if (item.type === 'image' && item.index != null) {
          text = removeImageReference(text, item.index, imagePrefixes).text;
        } else if (item.type === 'file' && item.index != null) {
          text = removeFileReference(text, item.index, filePrefixes).text;
        }
      }
    }
    const plan = resolveRetryDegradation({
      text,
      hasAttachments: target.hasAttachments,
      keptRecordItemCount: kept?.items.length ?? 0,
      sendItemCount: items.length,
      attachmentNames: target.attachmentNames,
    });
    if (plan.action === 'noop') return;
    if (plan.action === 'refill_and_warn') {
      const names = plan.lostAttachmentNames.join(isZh ? '、' : ', ');
      setDismissed(null);
      setError('');
      setBlocked(null);
      setText(plan.text, plan.text.length);
      setNotices([
        names
          ? t('sessions.acpRetryAttachmentsLostWithNames', { names })
          : t('sessions.acpRetryAttachmentsLost'),
      ]);
      return;
    }
    if (plan.action === 'warn_only') {
      const names = plan.lostAttachmentNames.join(isZh ? '、' : ', ');
      setError('');
      setBlocked(null);
      setNotices([
        names
          ? t('sessions.acpRetryAttachmentsLostOnlyWithNames', { names })
          : t('sessions.acpRetryAttachmentsLostOnly'),
      ]);
      requestAnimationFrame(() => { inputRef.current?.focus(); });
      return;
    }
    if (!beginAcpSend(sessionId)) { setError(t('sessions.acpSendBusy')); return; }
    setError('');
    setBlocked(null);
    // Forget the old record first: the retried turn may end before the send resolves,
    // and deliver() then records that turn as the next retry target.
    retryRef.current = null;
    try {
      await deliver(text, items);
      if (items.length) {
        const ids = new Set(items.map((item) => item.id));
        const remaining = attachmentsRef.current.filter((item) => !ids.has(item.id));
        attachmentsRef.current = remaining;
        setAttachments(remaining);
        setBrokenImages({});
        resetImageSeqIfEmpty(remaining);
        resetFileSeqIfEmpty(remaining);
      }
      setNotices([]);
      if (draftRef.current.trim() === text.trim()) {
        draftRef.current = '';
        caretRef.current = 0;
        draftDirtyRef.current = false;
        clearAcpDraft(sessionId);
        clearUnsavedAcpDraftAttachments(sessionId);
        setDraftAttachmentsReloadLost(false);
        setDraft('');
        syncCompletionCaret('', 0);
      }
    } catch (value) {
      // Not sent: the failed turn can still be retried with what it kept.
      if (retryRef.current === null) retryRef.current = record;
      setError(errorText(value));
    } finally {
      endAcpSend(sessionId);
    }
  }

  async function enqueue(draftText: string, fromDraft: boolean, action?: TurnAction) {
    if (unresolved) throw new Error(t('sessions.acpCheckDelivery'));
    const immediate = Boolean(action);
    if (imagesBusyNow()) {
      if (fromDraft) { setBlocked('reading'); return; }
      throw new Error(t('sessions.acpImageReadingBusy'));
    }
    if (enqueuingRef.current) {
      if (fromDraft) return;
      throw new Error(t('sessions.acpSendBusy'));
    }
    const items = attachmentsRef.current;
    const text = fromDraft ? expandedDraft(draftText) : draftText;
    if (!text && !items.length) return;
    const missing = missingAttachment(items);
    if (missing) {
      if (fromDraft) { setError(missing); return; }
      throw new Error(missing);
    }
    const sentDraft = draftRef.current;
    const submittedText = composePromptWithContexts(submittedAttachmentText(text, items), items, { zh: isZh });
    const imageItems = items.filter((item): item is Extract<ComposerAttachment, { type: 'image' }> => item.type === 'image');
    // Labels line up with the attachments `attachmentPayload` sends: pictures and files.
    const fileItems = items.filter((item) => item.type === 'image' || item.type === 'file');
    const fileCount = items.length - imageItems.length;
    const totalBytes = imageItems.reduce((sum, item) => sum + (item.size > 0 ? item.size : 0), 0);
    if (immediate) {
      onImmediateSend?.();
    }
    if (fromDraft && primaryRef.current?.contains(document.activeElement)) {
      // Move focus back to the textarea before disabling/unmounting the action button,
      // preventing macOS WKWebView from jumping the conversation scroll to top (R4).
      inputRef.current?.focus({ preventScroll: true });
    }
    enqueuingRef.current = true;
    setError('');
    setBlocked(null);
    setPendingEnqueue({
      text: submittedText,
      immediate,
      imageCount: imageItems.length,
      fileCount,
      totalBytes,
    });
    const receipt = reviewReceipt(sessionId, text, snapshotRef.current);
    let outgoing: string | undefined;
    try {
      if (text.includes('## Diff Review (') && !await onCheckReview(text)) throw new Error(t('sessions.acpReviewRecheck'));
      outgoing = await prepareQueuedPromptText(submittedText);
      const payload = { text: outgoing, attachments: attachmentPayload(items), labels: queuedLabels(fileItems) };
      await changeAcpQueue(sessionId, action
        ? { op: 'guide', ...action, prompt: { kind: 'draft', ...payload } }
        : { op: 'add', ...payload, immediate: false });
      receipt('queued');
      reconcileReviewQueue(sessionId, snapshotRef.current);
    } catch (value) {
      if (outgoing !== undefined && deliveryUncertain(value)) {
        retainUnconfirmed(snapshot, text, outgoing, items);
        if (fromDraft && draftRef.current === sentDraft) {
          setTextBlocks([]);
          setText('');
          clearAcpDraft(sessionId);
          clearUnsavedAcpDraftAttachments(sessionId);
        }
        receipt('unknown');
        if (fromDraft) return;
        throw value;
      }
      receipt('failed');
      if (fromDraft) { setError(errorText(value)); return; }
      throw value;
    } finally {
      enqueuingRef.current = false;
      setPendingEnqueue(null);
    }
    const ids = new Set(items.map((item) => item.id));
    const remaining = attachmentsRef.current.filter((item) => !ids.has(item.id));
    attachmentsRef.current = remaining;
    setAttachments(remaining);
    setBrokenImages({});
    resetImageSeqIfEmpty(remaining);
    resetFileSeqIfEmpty(remaining);
    setNotices([]);
    setError('');
    setBlocked(null);
    setAnnouncement(immediate
      ? (isZh ? '已提交，等待主机处理' : 'Submitted to the host')
      : t('sessions.acpSendAnnounceQueued', { count: queueOf(snapshotRef.current).items.length + 1 }));
    if (fromDraft) {
      if (primaryRef.current?.contains(document.activeElement)) {
        inputRef.current?.focus({ preventScroll: true });
      }
      if (draftRef.current === sentDraft) {
        draftRef.current = '';
        caretRef.current = 0;
        draftDirtyRef.current = false;
        clearAcpDraft(sessionId);
        clearUnsavedAcpDraftAttachments(sessionId);
        setDraftAttachmentsReloadLost(false);
        setTextBlocks([]);
        syncCompletionCaret('', 0);
      }
      setDraft((current) => (current === sentDraft ? '' : current));
      historyIndex.current = null;
      historyTextRef.current = null;
    }
  }

  /** The person stops the turn. The host pauses the queue on that stop, unless its head
   *  is the prompt they asked to send now. */
  function stopTurn() {
    setBlocked(null);
    onStop();
  }

  /** Force-stop a stuck turn after the grace period expires (ADR-12). */
  function forceStopTurn() {
    setBlocked(null);
    if (onForceStop) delivery.confirmForce(onForceStop);
  }

  /** One change to the queue; a refusal is shown above the input. */
  function changeQueue(op: AcpQueueOp) {
    const run = async () => {
      const queuedId = op.op === 'sendNow' || op.op === 'steer' ? op.id
        : op.op === 'guide' && op.prompt.kind === 'queued' ? op.prompt.id : undefined;
      if (queuedId || op.op === 'resume') {
        for (const entry of queueOf(snapshotRef.current).items) {
          if (queuedId && entry.id !== queuedId) continue;
          if (entry.text.includes('## Diff Review (') && !await onCheckReview(entry.text)) {
            throw new Error(t('sessions.acpReviewRecheck'));
          }
        }
      }
      if (op.op === 'update') {
        if (op.text.includes('## Diff Review (') && !await onCheckReview(op.text)) throw new Error(t('sessions.acpReviewRecheck'));
        const prevEntry = queueOf(snapshotRef.current).items.find((item) => item.id === op.id);
        const prevTokens = new Set(prevEntry ? promptSecretTokens(prevEntry.text) : []);
        const hasNewSecret = promptSecretTokens(op.text).some((token) => !prevTokens.has(token));
        const nextText = hasNewSecret ? await prepareQueuedPromptText(op.text) : op.text;
        await changeAcpQueue(sessionId, { ...op, text: nextText });
        return;
      }
      await changeAcpQueue(sessionId, op);
    };
    return run().catch((value) => setError(errorText(value)));
  }

  /** A queued prompt goes back into the input (after any text already there). */
  async function editQueued(entry: QueuedPrompt, editedText: string) {
    let taken;
    try {
      taken = (await changeAcpQueue(sessionId, { op: 'remove', id: entry.id })).taken;
    } catch (value) {
      setError(errorText(value));
      return;
    }
    if (!taken) return;
    const current = draftRef.current;
    const rawRestored = composerAttachments(taken.attachments, taken.labels)
      .map((item) => item.type === 'image' ? withImageDataUrl(item) : item);
    // Keep edits made immediately before moving. If nothing changed, prefer
    // the text returned alongside the attachments by the host.
    let restoredText = editedText === entry.text ? taken.text : editedText;
    if (rawRestored.length) {
      const usedImageIndices = new Set(
        attachmentsRef.current.flatMap((item) => (item.type === 'image' && item.index != null ? [item.index] : [])),
      );
      const usedFileIndices = new Set(
        attachmentsRef.current.flatMap((item) => (item.type === 'file' && item.index != null ? [item.index] : [])),
      );
      const imageRemap = new Map<number, number>();
      const fileRemap = new Map<number, number>();
      const working: ComposerAttachment[] = [...attachmentsRef.current];
      for (const item of rawRestored) {
        if (item.type === 'image') {
          let nextIndex = item.index;
          if (nextIndex == null || usedImageIndices.has(nextIndex)) {
            nextIndex = nextImageIndex(working, imageSeqRef.current);
            imageSeqRef.current = nextIndex;
            if (item.index != null && item.index !== nextIndex) imageRemap.set(item.index, nextIndex);
          }
          usedImageIndices.add(nextIndex);
          working.push({ ...item, index: nextIndex });
          continue;
        }
        if (item.type === 'file') {
          let nextIndex = item.index;
          if (nextIndex == null || usedFileIndices.has(nextIndex)) {
            nextIndex = nextFileIndex(working, fileSeqRef.current);
            fileSeqRef.current = nextIndex;
            if (item.index != null && item.index !== nextIndex) fileRemap.set(item.index, nextIndex);
          }
          usedFileIndices.add(nextIndex);
          working.push({ ...item, index: nextIndex });
          continue;
        }
        working.push(item);
      }
      if (imageRemap.size) {
        restoredText = remapImageReferences(restoredText, imageRemap, [t('sessions.acpImagePrefix'), '图片', 'Image']);
      }
      if (fileRemap.size) {
        restoredText = remapFileReferences(restoredText, fileRemap, [t('sessions.acpFilePrefix'), '文件', 'File']);
      }
      attachmentsRef.current = working;
      setAttachments(working);
      imageSeqRef.current = Math.max(imageSeqRef.current, nextImageIndex(working, 0) - 1);
      fileSeqRef.current = Math.max(fileSeqRef.current, nextFileIndex(working, 0) - 1);
    }
    const text = current.trim() ? (restoredText ? `${current}\n${restoredText}` : current) : restoredText;
    setDismissed(null);
    setError('');
    setBlocked(null);
    setText(text, text.length);
  }

  function sendQueuedNow(entry: QueuedPrompt) {
    if (!turnBusy && snapshot.state === 'ready' && !snapshot.pending.length) {
      changeQueue({ op: 'sendNow', id: entry.id });
      return;
    }
    if (!delivery.alternative) return;
    delivery.request(delivery.alternative, (action) => {
      if (!action) return;
      onImmediateSend?.();
      inputRef.current?.focus({ preventScroll: true });
      changeQueue({ op: 'guide', ...action, prompt: { kind: 'queued', id: entry.id } });
    });
  }

  // Pictures sent with a prompt bind to its message once the host publishes it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { bindAcpImages(sessionId, snapshot.timeline); }, [sessionId, userMessageCount, snapshot.media]);

  function fillDraft(text: string, options?: { allowHidden?: boolean }): boolean {
    const allowHidden = Boolean(options?.allowHidden);
    if (!allowHidden && (!live || hidden)) return false;
    setDismissed(null);
    setError('');
    setBlocked(null);
    // The draft is replaced, and with it the references of any folded paste.
    setTextBlocks([]);
    if (!live || hidden) {
      draftRef.current = text;
      caretRef.current = text.length;
      setDraft(text);
      syncCompletionCaret(text, text.length);
      draftDirtyRef.current = false;
      if (text.trim()) writeAcpDraft(sessionIdRef.current, text);
      else clearAcpDraft(sessionIdRef.current, { keepUnsavedAttachments: true });
      return true;
    }
    setText(text, text.length);
    return true;
  }

  function quoteIntoDraft(text: string) {
    if (!live || hidden) return;
    const lines = text.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '').split('\n');
    if (!lines.some((line) => line.trim())) return;
    const quote = lines.map((line) => (line.trim() ? `> ${line}` : '>')).join('\n');
    const current = draftRef.current.replace(/\s+$/, '');
    const next = `${current ? `${current}\n\n` : ''}${quote}\n\n`;
    setDismissed(null);
    setError('');
    setBlocked(null);
    setText(next, next.length);
  }

  function insertPromptBody(body: string, at?: number) {
    if (!body || !live || hidden) return;
    const current = draftRef.current;
    const node = inputRef.current;
    const domMatches = Boolean(node && document.activeElement === node && node.value === current);
    const rawStart = at != null
      ? at
      : domMatches
        ? (node!.selectionStart ?? caretRef.current)
        : caretRef.current;
    const rawEnd = at != null
      ? at
      : domMatches
        ? (node!.selectionEnd ?? rawStart)
        : rawStart;
    const start = Math.max(0, Math.min(current.length, rawStart));
    const end = Math.max(start, Math.min(current.length, rawEnd));
    const before = current.slice(0, start);
    const after = current.slice(end);
    const prefix = before && !/[\s\n]$/.test(before) ? '\n' : '';
    const suffix = after && !/^[\s\n]/.test(after) ? '\n' : '';
    const next = `${before}${prefix}${body}${suffix}${after}`;
    const nextCaret = before.length + prefix.length + body.length;
    setDismissed(null);
    setError('');
    setBlocked(null);
    setText(next, nextCaret);
  }

  function triggerPrefix(prefix: '/' | '@') {
    if (!live || hidden) return;
    const before = draftRef.current;
    const caret = inputRef.current?.selectionStart ?? caretRef.current;
    const next = startComposerPicker(before, caret, prefix);
    setDismissed(null);
    setError('');
    setBlocked(null);
    pickerInsertion.current = next.text !== before ? { before, caret, after: next.text } : null;
    setText(next.text, next.caret);
  }

  function dismissPicker(restoreFocus: boolean) {
    setDismissed(slashOpen ? slashKey : mentionKey);
    const edit = pickerInsertion.current;
    pickerInsertion.current = null;
    if (!edit || edit.after !== draftRef.current) return;
    if (restoreFocus) setText(edit.before, edit.caret);
    else {
      draftRef.current = edit.before;
      caretRef.current = edit.caret;
      setDraft(edit.before);
      syncCompletionCaret(edit.before, edit.caret);
    }
  }

  function triggerMentionCategory(category: MentionCategory) {
    pendingMentionCategoryRef.current = category;
    setMentionCategory(category);
    triggerPrefix('@');
  }

  function openAttachmentPicker() {
    if (nativeAvailable && isLocalSession) {
      void openFileDialog({
        multiple: true,
        directory: false,
        defaultPath: snapshot.directory || undefined,
        title: t(imageAllowed ? 'sessions.acpAttachFileOrImage' : 'sessions.acpAttachFilePick'),
      }).then((picked) => {
        const paths = typeof picked === 'string' ? [picked] : Array.isArray(picked) ? picked : [];
        if (paths.length) addPaths(paths);
        inputRef.current?.focus();
      }).catch(() => {
        imageInputRef.current?.click();
      });
      return;
    }
    imageInputRef.current?.click();
  }

  function handleAddMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setAddMenuOpen(false);
      addMenuBtnRef.current?.focus();
      return;
    }
    const items = Array.from(addMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  function submit(now = false) {
    const trimmed = draftRef.current.trim();
    // Intercept `/btw <question>` before `canSend` / `turnBusy` so read-only side questions
    // never interrupt or queue behind a running turn and never pollute the main timeline (R3).
    const btwMatch = live && !hidden ? /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed) : null;
    if (btwMatch) {
      const question = (btwMatch[1] ?? '').trim();
      setText('', 0);
      setSideQuestionState({ open: true, question: question || null });
      return;
    }
    if (!canSend || unresolved || pickerPending) return;
    if (imagesBusyNow()) {
      setBlocked('reading');
      return;
    }
    if (turnBusy) {
      const choice = now && delivery.alternative ? delivery.alternative : delivery.selected;
      delivery.request(choice, (action) => void enqueue(trimmed, true, action));
      return;
    }
    void send(trimmed, true, now).catch(() => {});
  }

  useImperativeHandle(ref, () => ({
    addFiles: (files) => { void addFiles(files); },
    addPaths,
    submitText: async (text) => {
      if (canSend && turnBusy) { await enqueue(text.trim(), false); return; }
      await send(text.trim(), false);
    },
    submitPlainText,
    fillDraft,
    insertText: (snippet) => {
      if (!live || hidden || !snippet) return;
      insertInlineTokens([snippet], insertFileReference);
    },
    retry,
    quoteIntoDraft,
    triggerPrefix,
    openPromptPicker: () => { promptPickerRef.current?.open(); },
    openSideQuestion: (initialQuestion) => {
      setSideQuestionState({ open: true, question: initialQuestion?.trim() || null });
    },
    draftText: () => expandedDraft(),
    focus: () => inputRef.current?.focus(),
  }));

  function choose(index: number) {
    if (slashOpen) {
      pickerInsertion.current = null;
      const command = slashMatches[index];
      if (!command) return;
      const rest = draft.slice(caret).replace(/^\S*/, '').replace(/^ /, '');
      const text = `/${command.name} ${rest}`;
      setText(text, command.name.length + 2);
      return;
    }
    if (mentionOpen && mention) {
      const option: MentionOption | undefined = mentionRows[index];
      if (!option) return;
      if (option.kind === 'directory') {
        // A directory opens: the query narrows to it and the list stays open.
        const next = enterMentionDirectory(draft, mention.start, caret, option.path);
        if (pickerInsertion.current?.after === draft) pickerInsertion.current.after = next.text;
        setDismissed(null);
        setText(next.text, next.caret);
        return;
      }
      pickerInsertion.current = null;
      if (option.kind === 'file') {
        const next = insertMention(draft, mention.start, caret, option.path);
        attachFile(option.path, true);
        rememberReference(option.path);
        setText(next.text, next.caret);
        return;
      }
      if (option.kind === 'git_diff') {
        const cleaned = removeMentionToken(draft, mention.start, caret);
        setText(cleaned.text, cleaned.caret);
        if (option.sourceId === 'worktree:summary' && effectiveWorktree) {
          const formatted = formatGitDiffContextContent({
            branch: effectiveWorktree.branch,
            files: effectiveWorktree.files,
            truncated: effectiveWorktree.truncated,
          });
          attachContext({
            kind: 'git_diff',
            label: option.label ?? (isZh ? 'Git 变更摘要' : 'Git diff summary'),
            content: formatted.content,
            truncated: formatted.truncated,
            sourceId: 'worktree:summary',
          });
          return;
        }
        const targetPath = option.path;
        const capturedSessionId = sessionIdRef.current;
        const loader = onLoadWorktreeDiff
          ? onLoadWorktreeDiff(targetPath)
          : acp.worktreeFileDiff(capturedSessionId, targetPath);
        void loader.then((diff) => {
          if (sessionIdRef.current !== capturedSessionId) return;
          const formatted = formatGitDiffContextContent({
            path: diff.path,
            change: diff.change,
            oldText: diff.oldText,
            newText: diff.newText,
            isBinary: diff.isBinary,
            truncated: diff.truncated,
          });
          attachContext({
            kind: 'git_diff',
            label: `Git: ${diff.path}`,
            content: formatted.content,
            truncated: formatted.truncated,
            sourceId: `git:${diff.path}`,
          });
        }).catch((value) => {
          if (sessionIdRef.current !== capturedSessionId) return;
          setNotices((current) => [...new Set([...current, errorText(value)])]);
        });
        return;
      }
      if (option.kind === 'terminal') {
        const cleaned = removeMentionToken(draft, mention.start, caret);
        setText(cleaned.text, cleaned.caret);
        const term = (snapshot.terminals ?? []).find((entry) => entry.terminalId === option.sourceId);
        if (!term) return;
        const formatted = formatTerminalContextContent(term);
        attachContext({
          kind: 'terminal',
          label: option.label ?? term.command ?? term.terminalId,
          content: formatted.content,
          truncated: formatted.truncated,
          sourceId: `terminal:${term.terminalId}`,
        });
        return;
      }
      if (option.kind === 'prompt' && promptContext && option.sourceId) {
        const cleaned = removeMentionToken(draft, mention.start, caret);
        setText(cleaned.text, cleaned.caret);
        const capturedSessionId = sessionIdRef.current;
        const targetContext = promptContext;
        const promptId = option.sourceId;
        const promptVersion = option.promptVersion ?? 1;
        const request = ++templateRequest.current;
        void native.getPrompt(targetContext, promptId, promptVersion).then((document) => {
          if (request !== templateRequest.current || sessionIdRef.current !== capturedSessionId) return;
          // Insert raw prompt body preserving `{{cliora-secret:<uuid>}}` verbatim (never resolve secrets).
          if (document?.id === promptId && document.version === promptVersion && typeof document.body === 'string' && document.body) {
            const insertAt = draftRef.current === cleaned.text ? cleaned.caret : undefined;
            if (hasPromptTemplateVariables(document.body)) {
              setPendingInlineTemplate({
                promptId: document.id,
                title: document.title,
                body: document.body,
                insertAt,
                context: targetContext,
              });
            } else {
              insertPromptBody(document.body, insertAt);
              void native.recordPromptUsage(targetContext, document.id, null, true).catch(() => {});
            }
          } else throw new Error(t('prompts.readFailed'));
        }).catch((value) => {
          if (request !== templateRequest.current || sessionIdRef.current !== capturedSessionId) return;
          setNotices((current) => [...new Set([...current, errorText(value)])]);
        });
      }
    }
  }

  function composing(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
    return ime.isImeEvent(event);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (composing(event)) return;
    if (menuOpen) {
      if ((event.key === 'Home' || event.key === 'End') && menuItems) {
        event.preventDefault();
        setMenuIndex(event.key === 'Home' ? 0 : menuItems - 1);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!menuItems) return;
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = (activeIndex + step + menuItems) % menuItems;
        setMenuIndex(next);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (menuItems) {
          event.preventDefault();
          choose(activeIndex);
          return;
        }
        // The file lookup has not answered yet: Enter waits for it instead of
        // sending the bare `@query` without its file.
        if (mentionOpen && filesExpected && (fileState.loading || fileState.query !== mention?.query) && !fileState.error) {
          event.preventDefault();
          return;
        }
        if (event.key === 'Tab') return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissPicker(true);
        return;
      }
    }
    // Tab takes the first suggestion into the draft (never sends); Esc puts them away.
    // Neither applies while the `/` or `@` menu owns the keys or an IME composes.
    const suggestionAction = suggestionKeyAction({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      composing: composing(event),
      menuOpen,
    }, shownSuggestions.length);
    if (suggestionAction === 'accept') {
      event.preventDefault();
      acceptSuggestion(shownSuggestions[0]);
      return;
    }
    if (suggestionAction === 'dismiss') {
      event.preventDefault();
      event.stopPropagation();
      setSuggestionsDismissed(currentSuggestionsKey);
      return;
    }
    if (event.key === 'Escape' && notices.length) {
      event.preventDefault();
      setNotices([]);
      return;
    }
    // Escape interrupts the running turn, as it does in the agents' own terminals. The
    // draft stays where it is; only the stop button's own rule (busy, already stopping)
    // can refuse it.
    if (event.key === 'Escape' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
      && live && phase.action === 'stop' && !busy && snapshot.state !== 'stopping') {
      event.preventDefault();
      event.stopPropagation();
      stopTurn();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (starting && live) {
        setBlocked('starting');
        return;
      }
      submit(event.ctrlKey || event.metaKey);
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && history.length) {
      const selStart = event.currentTarget.selectionStart ?? 0;
      const selEnd = event.currentTarget.selectionEnd ?? 0;
      if (selStart === selEnd) {
        const index = historyIndex.current;
        const browsing = index != null && draft === historyTextRef.current;
        const onFirstLine = !draft.slice(0, selStart).includes('\n');
        const onLastLine = !draft.slice(selEnd).includes('\n');
        if (event.key === 'ArrowUp' && (draft === '' || (browsing && onFirstLine))) {
          event.preventDefault();
          const next = index == null || !browsing ? history.length - 1 : Math.max(0, index - 1);
          historyIndex.current = next;
          recall(history[next]);
          return;
        }
        if (event.key === 'ArrowDown' && browsing && onLastLine) {
          event.preventDefault();
          if (index! >= history.length - 1) { historyIndex.current = null; historyTextRef.current = ''; setText(''); return; }
          historyIndex.current = index! + 1;
          recall(history[index! + 1]);
        }
      }
    }
  }

  const inputHint = useMemo(() => composerPlaceholder(capabilities, {
    base: t('sessions.acpPlaceholderBase'), command: t('sessions.acpPlaceholderCommand'), file: t('sessions.acpPlaceholderFile'), image: t('sessions.acpPlaceholderImage'),
    lead: t('sessions.acpPlaceholderLead'), separator: t('sessions.acpPlaceholderSeparator'),
  }), [capabilities.commands, capabilities.files, capabilities.image, t]);
  const hasDraft = !!savedDraft().trim() || attachments.length > 0;
  const sendable = canSend && !pickerPending && !unresolved && !turnBusy && !sending && !imagesBusy && hasDraft;
  const isStopping = snapshot.state === 'stopping';
  const localStoppingSinceRef = useRef<{ sessionId: string; since: number } | null>(null);
  if (isStopping) {
    if (typeof snapshot.stoppingSince === 'number' && Number.isFinite(snapshot.stoppingSince)) {
      localStoppingSinceRef.current = { sessionId: snapshot.id, since: snapshot.stoppingSince };
    } else if (!localStoppingSinceRef.current || localStoppingSinceRef.current.sessionId !== snapshot.id) {
      localStoppingSinceRef.current = { sessionId: snapshot.id, since: Date.now() };
    }
  } else if (localStoppingSinceRef.current?.sessionId === snapshot.id) {
    localStoppingSinceRef.current = null;
  }
  const stoppingStartMs = isStopping ? (localStoppingSinceRef.current?.since ?? Date.now()) : null;
  const [forceStopReady, setForceStopReady] = useState(false);
  useEffect(() => {
    if (!isStopping || stoppingStartMs == null) {
      setForceStopReady(false);
      return undefined;
    }
    const remaining = Math.min(FORCE_STOP_DELAY_MS, Math.max(0, stoppingStartMs + FORCE_STOP_DELAY_MS - Date.now()));
    if (remaining <= 0) {
      setForceStopReady(true);
      return undefined;
    }
    setForceStopReady(false);
    const timer = window.setTimeout(() => setForceStopReady(true), remaining);
    return () => window.clearTimeout(timer);
  }, [isStopping, stoppingStartMs, snapshot.id]);
  const showForceStop = isStopping && forceStopReady && Boolean(onForceStop);
  const stopDisabled = busy || isStopping;
  const stopButton = showForceStop
    ? <button type="button" className={styles.button} data-variant="force-stop" disabled={busy && !stopPending} aria-label={t('sessions.acpForceStop')} title={t('sessions.acpForceStopHint')} onClick={forceStopTurn}><Icon name="square" size={12} />{t('sessions.acpForceStop')}</button>
    : <button type="button" className={styles.button} data-variant="stop" disabled={stopDisabled} aria-label={isStopping ? t('sessions.acpStopping') : t('sessions.acpStop')} title={t('sessions.acpStopHint')} onClick={stopTurn}><Icon name="square" size={12} />{isStopping ? t('sessions.acpStopping') : t('sessions.acpStop')}</button>;
  const sendHint = t('sessions.acpSendHint');
  const runningHint = t('sessions.acpRunningKeys', {
    mod: modLabel,
    selected: delivery.labels[delivery.selected],
    alternate: delivery.labels[delivery.alternative ?? delivery.selected],
  });
  const queueing = live && phase.action === 'stop' && hasDraft && canSend;
  const rateTrackerRef = useRef(createAcpRateTracker(snapshot.id));
  const [rateReading, setRateReading] = useState<AcpRateReading>(() => {
    const initial = observeAcpRate(rateTrackerRef.current, snapshot, Date.now());
    rateTrackerRef.current = initial.tracker;
    return initial.reading;
  });
  const lastRateSnapshotRef = useRef<{
    id: string;
    state: AcpSessionSnapshot['state'];
    seq: number;
    timeline: AcpSessionSnapshot['timeline'];
  }>({
    id: snapshot.id,
    state: snapshot.state,
    seq: snapshot.seq,
    timeline: snapshot.timeline,
  });

  useEffect(() => {
    const last = lastRateSnapshotRef.current;
    if (
      last.id === snapshot.id
      && last.state === snapshot.state
      && last.seq === snapshot.seq
      && last.timeline === snapshot.timeline
    ) {
      return;
    }
    lastRateSnapshotRef.current = {
      id: snapshot.id,
      state: snapshot.state,
      seq: snapshot.seq,
      timeline: snapshot.timeline,
    };
    const next = observeAcpRate(rateTrackerRef.current, snapshot, Date.now());
    rateTrackerRef.current = next.tracker;
    setRateReading((current) => (sameAcpRateDisplay(current, next.reading) ? current : next.reading));
  }, [snapshot]);

  useEffect(() => {
    if (!rateReading.streaming) return undefined;
    const timer = window.setInterval(() => {
      const next = tickAcpRate(rateTrackerRef.current, Date.now());
      rateTrackerRef.current = next.tracker;
      setRateReading((current) => (sameAcpRateDisplay(current, next.reading) ? current : next.reading));
    }, RATE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [rateReading.streaming]);

  // The fold is measured for one width and one set of buttons; a new width, phase or
  // setting (a longer model or mode name) starts again from the unfolded row, and the
  // layout effect folds it before paint.
  const settingsKey = useMemo(() => JSON.stringify(snapshot.config), [snapshot.config]);
  const fitKey = `${composerWidth}|${live}|${phase.action}|${queueing}|${delivery.selected}|${delivery.alternative}|${compact}|${isStopping}|${showForceStop}|${settingsKey}`;
  const actionsRowRef = useRef<HTMLDivElement | null>(null);
  const [actionsRowMeasureSeq, setActionsRowMeasureSeq] = useState(0);
  const [fit, setFit] = useState({ key: '', fold: 0 });
  const fold = fit.key === fitKey ? fit.fold : 0;
  const [rateFits, setRateFits] = useState(true);
  const rateFitsRef = useRef(rateFits);
  rateFitsRef.current = rateFits;
  useEffect(() => {
    const row = actionsRowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return undefined;
    let lastWidth = Math.round(row.clientWidth);
    const observer = new ResizeObserver(() => {
      const nextWidth = Math.round(row.clientWidth);
      if (nextWidth !== lastWidth) {
        lastWidth = nextWidth;
        setActionsRowMeasureSeq((value) => value + 1);
      }
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [hidden]);
  useLayoutEffect(() => {
    if (hidden) return;
    const row = actionsRowRef.current;
    if (!row) return;
    const slack = actionsRowRateSlack(row);
    const fits = (compact && queueing) || fold > 0 ? false : nextRateFits(slack, rateFitsRef.current);
    if (fits !== rateFitsRef.current) {
      rateFitsRef.current = fits;
      setRateFits(fits);
      if (!fits) return;
    }
    if (fold < FOLD_WRAP && actionRowOverflows(row)) {
      // A pane already folded to the menu skips the steps that fold pickers.
      setFit({ key: fitKey, fold: compact && fold < FOLD_MENU ? FOLD_MENU_ICON : fold + 1 });
    }
  }, [hidden, fitKey, fold, compact, queueing, rateFits, rateReading.streaming, actionsRowMeasureSeq]);
  /** Why the input cannot send right now, said while it holds: a picture still being
   *  read, or the reason a refused Enter gave. A send in flight is not announced here:
   *  its own button already says so, and a line above the card would move the card. */
  const busyReason = blocked === 'starting'
    ? 'starting'
    : blocked === 'reading' || imagesBusy
      ? 'reading'
      : null;
  const busyReasonText = busyReason === 'starting'
    ? t('sessions.acpStartingEnterHint')
    : t('sessions.acpImageReadingBusy');
  const activeId = menuItems ? `${listId}-option-${activeIndex}` : undefined;
  // References the draft holds that are not already a tray attachment: they read as
  // removable chips under the input, and removing one deletes its text. While the `@`
  // picker is open for the token under the caret, that half-typed fragment is omitted
  // until the person selects a file or closes the picker.
  const trayPaths = useMemo(() => {
    if (!attachments.length) return EMPTY_STRING_SET;
    const set = new Set<string>();
    for (const item of attachments) {
      if (item.type === 'file') set.add(item.path);
      else if (item.type === 'image' && item.source) set.add(item.source);
    }
    return set.size ? set : EMPTY_STRING_SET;
  }, [attachments]);
  const activeMentionStart = mentionOpen && mention ? mention.start : -1;
  const looseReferences = useMemo(
    () => (references.length
      ? references.filter((reference) => !trayPaths.has(reference.path) && reference.start !== activeMentionStart)
      : references),
    [references, trayPaths, activeMentionStart],
  );
  const referencedPaths = useMemo(
    () => (references.length ? new Set(references.map((reference) => reference.path)) : EMPTY_STRING_SET),
    [references],
  );
  const hasFileAttachments = useMemo(
    () => attachments.some((item) => item.type === 'file'),
    [attachments],
  );
  const fileRefPrefix = t('sessions.acpFilePrefix');
  const referencedFileIndices = useMemo(() => {
    if (!hasFileAttachments || !draft.includes('[')) return EMPTY_NUMBER_SET;
    const found = findFileReferences(draft, [fileRefPrefix, '文件', 'File']);
    return found.length ? new Set(found.map((ref) => ref.index)) : EMPTY_NUMBER_SET;
  }, [hasFileAttachments, draft, fileRefPrefix]);

  // Stable callbacks for memoized child controls so plain typing never re-renders them.
  const childHandlersRef = useRef({
    changeQueue,
    editQueued,
    sendQueuedNow,
    acceptSuggestion,
    insertPromptBody,
    setError,
  });
  childHandlersRef.current = {
    changeQueue,
    editQueued,
    sendQueuedNow,
    acceptSuggestion,
    insertPromptBody,
    setError,
  };
  const handleQueueChange = useCallback((op: AcpQueueOp) => childHandlersRef.current.changeQueue(op), []);
  const handleQueueEdit = useCallback((entry: QueuedPrompt, text: string) => {
    void childHandlersRef.current.editQueued(entry, text);
  }, []);
  const handleQueueSendNow = useCallback((entry: QueuedPrompt) => {
    childHandlersRef.current.sendQueuedNow(entry);
  }, []);
  const handleQueueResume = useCallback(() => {
    void childHandlersRef.current.changeQueue({ op: 'resume' });
  }, []);
  const handleQueueClearAll = useCallback(() => {
    const currentSessionId = sessionIdRef.current;
    const ids = queueOf(snapshotRef.current).items.map((item) => item.id);
    void (async () => {
      for (const id of ids) {
        try {
          await changeAcpQueue(currentSessionId, { op: 'remove', id });
        } catch (value) {
          childHandlersRef.current.setError(errorText(value));
          break;
        }
      }
    })();
  }, []);
  const handleAcceptSuggestion = useCallback((suggestion: AcpPromptSuggestion) => {
    childHandlersRef.current.acceptSuggestion(suggestion);
  }, []);
  const handlePromptPick = useCallback((prompt: { body: string }) => {
    childHandlersRef.current.insertPromptBody(prompt.body);
  }, []);
  const mentionCategoryLabel = (id: MentionCategory): string => {
    switch (id) {
      case 'all': return isZh ? '全部' : 'All';
      case 'files': return isZh ? '文件' : 'Files';
      case 'git': return 'Git';
      case 'terminal': return isZh ? '终端' : 'Terminal';
      case 'prompts': return 'Prompt';
    }
  };
  const mentionOptionIcon = (kind: MentionOption['kind']) => {
    switch (kind) {
      case 'directory': return 'folder' as const;
      case 'git_diff': return 'branch' as const;
      case 'terminal': return 'terminal' as const;
      case 'prompt': return 'sparkle' as const;
      default: return 'file' as const;
    }
  };

  const fileLabels = useMemo(() => distinctPaths(attachments.flatMap(item => item.type === 'file' ? [item.path] : []), 1), [attachments]);
  const chipCount = attachments.length + textBlocks.length + reading.length + pendingImages.length + looseReferences.length;
  const hasTray = chipCount > 0;
  useEffect(() => {
    const tray = trayRef.current;
    if (!tray || !hasTray) return;
    const wheel = (event: WheelEvent) => {
      if (tray.scrollHeight <= tray.clientHeight + 1) scrollStripWithWheel(tray, event);
    };
    tray.addEventListener('wheel', wheel, { passive: false });
    return () => tray.removeEventListener('wheel', wheel);
  }, [hasTray]);
  const previousTray = useRef({ count: 0, blocks: 0, arrival: 0 });
  useLayoutEffect(() => {
    const previous = previousTray.current;
    previousTray.current = { count: chipCount, blocks: textBlocks.length, arrival: arrivedPaths.seq };
    const tray = trayRef.current;
    if (!tray || (tray.scrollHeight <= tray.clientHeight && tray.scrollWidth <= tray.clientWidth)) return;
    // A second drop can point to an existing attachment far above the last row.
    // Reveal the affected chip without moving the reader's place on every edit.
    if (arrivedPaths.seq !== previous.arrival) {
      const arrived = tray.querySelectorAll('[data-arrived]');
      arrived[arrived.length - 1]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else if (textBlocks.length > previous.blocks) {
      tray.children[textBlocks.length - 1]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else if (chipCount > previous.count) {
      tray.scrollTop = tray.scrollHeight;
      tray.scrollLeft = tray.scrollWidth;
    }
  }, [chipCount, textBlocks.length, arrivedPaths.seq]);
  const terminalCount = snapshot.terminals?.length ?? 0;
  const gitChangeCount = effectiveWorktree?.available ? effectiveWorktree.files.length : 0;

  const inputMenu = menuOpen && <div
      className={styles.menu}
      data-acp-menu={slashOpen ? 'commands' : canListFiles ? 'files' : 'context'}
      onMouseDown={(event) => event.preventDefault()}
    >
      {!slashOpen && <p className={styles.menuHead}>
        <span data-acp-menu-head={mentionCategory}>{t(mentionHeadKey(mentionCategory, canListFiles))}</span>
        {mention && onHistoryReference && <button type="button" className={styles.menuTab}
          data-mention-history="" onMouseDown={event => event.preventDefault()} onClick={() => {
            const expected = savedDraft();
            dismissPicker(false);
            onHistoryReference(text => {
              if (sessionIdRef.current !== sessionId || draftRef.current !== expected) {
                setNotices(current => [...new Set([...current, t('sessions.referenceStale')])]);
                return;
              }
              const { text: base, caret: at } = removeMentionToken(draft, mention.start, caret);
              const inserted = base.slice(0, at) + text;
              const tail = base.slice(at);
              setText(inserted + (/\S$/.test(inserted) && /^\S/.test(tail) ? ' ' : '') + tail, inserted.length);
            });
          }}><Icon name="clock" size={12} />{t('sessions.referenceHistory')}</button>}
      </p>}
      {!slashOpen && <div className={styles.menuTabs} role="tablist" aria-label={isZh ? '引用类别' : 'Mention categories'} data-acp-mention-categories="">
        {mentionCategories.map((cat) => <button
          key={cat.id}
          type="button"
          role="tab"
          aria-selected={mentionCategory === cat.id}
          disabled={!cat.enabled}
          className={styles.menuTab}
          data-mention-category={cat.id}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setMentionCategory(cat.id)}
        >
          {mentionCategoryLabel(cat.id)}
        </button>)}
      </div>}
      {slashOpen ? <div ref={menuListRef} id={listId} role="listbox" aria-label={t('sessions.acpCommandsLabel')} className={styles.menuList}>
        {slashMatches.map((command, index) => <div key={`${command.name}:${index}`} id={`${listId}-option-${index}`} role="option" aria-selected={index === activeIndex} className={styles.menuOption}
          data-acp-command={command.name}
          onMouseDown={(event) => event.preventDefault()} onMouseMove={(event) => hoverSelect(index, event)} onClick={() => choose(index)}>
          <span className={styles.menuLabel} data-mono="">/<MatchedText text={command.name} query={slash ?? ''} /></span>
          {command.description && <span className={styles.menuDetail} title={command.description}>{command.description}</span>}
          {command.hint && <span className={styles.menuHint} title={command.hint}>{command.hint}</span>}
        </div>)}
        {!slashMatches.length && <p className={styles.menuEmpty} role="status" data-acp-commands-empty="">{t('sessions.acpCommandsEmpty')}</p>}
      </div> : <div ref={menuListRef} id={listId} role="listbox" aria-label={t(mentionHeadKey(mentionCategory, canListFiles))} aria-busy={(filesExpected && fileState.loading) || undefined} className={styles.menuList}>
        {mentionReady && mentionRows.map((option, index) => <div key={`${option.kind}:${option.sourceId ?? option.path}`} id={`${listId}-option-${index}`} role="option"
          aria-selected={index === activeIndex}
          className={styles.menuOption} data-mention-kind={option.kind} data-mention-path={option.path}
          onMouseDown={(event) => event.preventDefault()} onMouseMove={(event) => hoverSelect(index, event)} onClick={() => choose(index)}>
          <Icon name={mentionOptionIcon(option.kind)} size={12} className={styles.menuGlyph} />
          <span className={styles.menuLabel} data-mono={mentionLabelMono(option) || undefined} title={option.label ?? option.path}>
            <bdi dir="ltr">{option.runs.map((run, key) => run.hit ? <mark key={key}>{run.text}</mark> : run.text)}</bdi>
          </span>
          {option.detail && <span className={styles.menuDetail} title={option.detail}>{option.detail}</span>}
          {option.recent && option.kind !== 'prompt' && <span className={styles.menuHint}>{t('sessions.acpFilesRecent')}</span>}
        </div>)}
        {filesExpected && fileState.error ? <div className={styles.menuStatus} role="alert">
          <span>{t('sessions.acpFilesFailed', { reason: fileState.error })}</span>
          {/* The retry keeps the caret in the input, so pressing it neither closes the
              list nor drops the query it is retrying. */}
          <button type="button" className={styles.menuAction} data-acp-files-retry="" onMouseDown={(event) => event.preventDefault()} onClick={() => setFileRetry((count) => count + 1)}>{t('sessions.acpFilesRetry')}</button>
        </div>
          : filesExpected && (!mentionReady || fileState.loading) ? <p className={styles.menuEmpty} role="status">{t('sessions.acpFilesLoading')}</p>
            : !mentionRows.length && promptMentions.loading && (mentionCategory === 'prompts' || !filesExpected) ? <p className={styles.menuEmpty} role="status" data-acp-prompts-loading="">{isZh ? '正在查找 Prompt 模板…' : 'Loading prompt templates…'}</p>
              : !mentionRows.length ? <p className={styles.menuEmpty} data-acp-files-empty="">
              <span>{mentionCategory === 'git'
                ? (isZh ? '当前工作区暂无可引用的 Git 变更' : 'No Git worktree changes available')
                : mentionCategory === 'terminal'
                  ? (isZh ? '当前会话暂无终端输出记录' : 'No terminal outputs recorded yet')
                  : mentionCategory === 'prompts'
                    ? (isZh ? '暂无匹配的 Prompt 模板' : 'No matching prompt templates')
                    : t('sessions.acpFilesEmpty')}</span>
              {filesExpected && <span className={styles.menuEmptyHint}>{t('sessions.acpFilesNarrow')}</span>}
            </p> : null}
      </div>}
      {mentionOpen && filesExpected && mentionReady && fileState.truncated && !fileState.error
        ? <p className={styles.menuFoot} role="status">{t('sessions.acpFilesTruncated')}</p>
        : <p className={styles.menuFoot} data-acp-menu-keys="" aria-hidden="true">{t('sessions.acpMenuKeys')}</p>}
    </div>;

  return <div ref={rootRef} className={styles.composer} data-acp-composer="" data-drag={dragActive || undefined} hidden={hidden}>
    {notices.length > 0 && <div className={styles.notice} role="alert" data-acp-attach-notice="">
      <Icon name="info" size={12} />
      <span className={styles.noticeText}>
        {notices.map((reason) => <span key={reason} className={styles.noticeReason}>{reason}</span>)}
      </span>
      <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpNoticeDismiss')} title={t('sessions.acpNoticeDismiss')} onClick={() => setNotices([])}><Icon name="close" size={10} /></button>
    </div>}
    {draftAttachmentsUnsaved && <div className={styles.notice} role="status" data-acp-draft-unsaved="">
      <Icon name="alert" size={12} />
      <span className={styles.noticeText}>{t('sessions.acpDraftAttachmentsNotSaved')}</span>
    </div>}
    {!draftAttachmentsUnsaved && draftAttachmentsReloadLost && <div className={styles.notice} role="status" data-acp-draft-unsaved="reloaded">
      <Icon name="alert" size={12} />
      <span className={styles.noticeText}>{t('sessions.acpDraftAttachmentsNotRestored')}</span>
      <button
        type="button"
        className={styles.trayRemove}
        aria-label={t('sessions.acpNoticeDismiss')}
        title={t('sessions.acpNoticeDismiss')}
        onClick={() => {
          clearUnsavedAcpDraftAttachments(sessionId);
          setDraftAttachmentsReloadLost(false);
        }}
      >
        <Icon name="close" size={10} />
      </button>
    </div>}
    {unresolved && <div className={styles.deliveryCheck} data-acp-delivery-check="" role="status">
      <div>
        <strong>{t('sessions.acpCheckDelivery')}</strong>
        <span>{snapshot.directory} · {queuePreview(unresolved.text)}{unresolved.items.length > 0
          ? ' · ' + t('sessions.acpDeliveryAttachments', { count: unresolved.items.length }) : ''}</span>
      </div>
      {deliveryDetails(unresolved)}
      {unresolved.result === 'failed' && <span role="alert">{t('sessions.acpCheckDeliveryFailed')}</span>}
      {unresolved.result && !['checking', 'failed'].includes(unresolved.result) && <span>
        {t(unresolved.result === 'message' ? 'sessions.acpCheckChatMatch'
          : unresolved.result === 'queue' ? 'sessions.acpCheckQueueMatch' : 'sessions.acpCheckNoMatch')}
        {' '}{t('sessions.acpCheckRisk')}
      </span>}
      <div>
        <button type="button" className={styles.button} disabled={!canSend || unresolved.result === 'checking'}
          onClick={() => void checkDelivery()}>{t('sessions.acpCheckRecords')}</button>
        {unresolved.result === 'message' && unresolved.id && <button type="button" className={styles.button}
          onClick={() => onLocateMessage(unresolved.id!)}>{t('sessions.acpCheckLocate')}</button>}
        {unresolved.result && !['checking', 'failed'].includes(unresolved.result) && <button type="button"
          className={styles.button} data-acp-delivery-release="" disabled={!canSend}
          onClick={() => {
            setHeldDeliveries(current => [...current, { ...unresolved, previous: new Set<string>() }]);
            setUnconfirmed(null);
          }}>{t('sessions.acpCheckRelease')}</button>}
      </div>
    </div>}
    {!unresolved && heldDeliveries.length > 0 && <div className={styles.deliveryCheck} data-acp-delivery-copies="">
      {heldDeliveries.filter(copy => copy.session === sessionId).map((copy, index) => {
        const occupied = !!draft || !!attachments.length || imagesBusy;
        return <div key={index}>
          <span>{t('sessions.acpDeliveryHeld')} · {queuePreview(copy.text)}</span>
          {deliveryDetails(copy)}
          <button type="button" className={styles.button} disabled={!canSend || occupied || copy.native !== snapshot.nativeSessionId}
            onClick={() => restoreDelivery(copy)}>{t('sessions.acpDeliveryRestore')}</button>
          <button type="button" className={styles.button} disabled={!canSend}
            onClick={() => setHeldDeliveries(current => current.filter(entry => entry !== copy))}>{t('sessions.acpDeliveryDiscard')}</button>
          {occupied && <span>{t('sessions.acpDeliveryOccupied')}</span>}
        </div>;
      })}
    </div>}
    {error && <p className={styles.error} role="alert">{error}
      {error === t('sessions.acpReviewRecheck') && canRemoveReview(expandedDraft()) &&
        <button type="button" className={styles.button} data-acp-remove-review="" onClick={onRemoveReview}>
          {t('sessions.acpRemoveReview')}
        </button>}
    </p>}
    {busyReason && live && <p className={styles.busyFeedback} role="status" data-acp-busy-hint={busyReason}>
      <Icon name="info" size={12} />
      <span>{busyReasonText}</span>
    </p>}
    {/* What the last submit did, for whoever cannot see it happen. */}
    <p className={styles.srOnly} role="status" aria-live="polite" data-acp-send-status="">{announcement}</p>
    {live && sideQuestionState.open && (
      <AcpSideQuestionOverlay
        open={sideQuestionState.open}
        sessionId={sessionId}
        initialQuestion={sideQuestionState.question}
        onClose={() => {
          setSideQuestionState({ open: false, question: null });
          inputRef.current?.focus({ preventScroll: true });
        }}
      />
    )}
    {delivery.prompt}
    {live && <AcpQueue
      hidden={hidden}
      queue={queue}
      hasPendingApproval={snapshot.pending.length > 0 || snapshot.state === 'waiting_permission'}
      nativeSteerSupported={Boolean(snapshot.agent?.sessionCapabilities?.steer)}
      onChange={handleQueueChange}
      onEdit={handleQueueEdit}
      onSendNow={delivery.alternative || (snapshot.state === 'ready' && !snapshot.pending.length) ? handleQueueSendNow : undefined}
      immediateLabel={delivery.alternative ? delivery.labels[delivery.alternative] : undefined}
      onResume={handleQueueResume}
      onClearAll={handleQueueClearAll}
    />}
    {live && pendingEnqueue && (() => {
      const hasAttachments = pendingEnqueue.imageCount > 0 || pendingEnqueue.fileCount > 0;
      const title = hasAttachments
        ? t(pendingEnqueue.immediate ? 'sessions.acpQueuePendingAttachmentsNowTitle' : 'sessions.acpQueuePendingAttachmentsTitle')
        : t(pendingEnqueue.immediate ? 'sessions.acpQueuePendingNowTitle' : 'sessions.acpQueuePendingTitle');
      const preview = queuePreview(pendingEnqueue.text);
      const attachmentParts: string[] = [];
      if (pendingEnqueue.imageCount > 0) {
        const sizeLabel = formatImageSize(pendingEnqueue.totalBytes);
        const imgLabel = t('sessions.acpQueuePendingImagesMeta', { count: pendingEnqueue.imageCount });
        attachmentParts.push(sizeLabel ? `${imgLabel} · ${sizeLabel}` : imgLabel);
      }
      if (pendingEnqueue.fileCount > 0) {
        attachmentParts.push(t('sessions.acpQueuePendingFilesMeta', { count: pendingEnqueue.fileCount }));
      }
      return <div
        className={styles.queuePending}
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-acp-queue-pending={pendingEnqueue.immediate ? 'now' : 'queue'}
        data-has-attachments={hasAttachments || undefined}
      >
        <span className={styles.queuePendingSpinner} aria-hidden="true" />
        <div className={styles.queuePendingBody}>
          <div className={styles.queuePendingHead}>
            <strong className={styles.queuePendingTitle}>{title}</strong>
            {attachmentParts.length > 0 && <span className={styles.queuePendingBadge}>{attachmentParts.join(' · ')}</span>}
          </div>
          {preview && <p className={styles.queuePendingPreview}>{preview}</p>}
        </div>
        <span className={styles.queuePendingBar} aria-hidden="true" />
      </div>;
    })()}
    <AcpSuggestions suggestions={shownSuggestions} onAccept={handleAcceptSuggestion} />
    <div className={styles.composerCard} data-acp-composer-card="">
      {chipCount > 0 && <ul
        ref={trayRef}
        className={styles.tray}
        aria-label={t('sessions.acpContextBar')}
        data-acp-context-bar=""
        data-acp-references={looseReferences.length > 0 ? '' : undefined}
        aria-busy={reading.length > 0 || pendingImages.length > 0 || undefined}
      >
        {textBlocks.map((block) => {
          const label = t('sessions.acpPastedTextNumbered', { index: block.index });
          const linesLabel = textBlockLabels.lines(block.lines);
          return <li key={block.id} className={styles.trayItem} data-attachment="text" data-text-block={block.index}>
            <Icon name="file" size={12} />
            <span className={styles.trayName} title={`${label} · ${linesLabel}`}>
              <span className={styles.trayTextLabel}>{label}</span>
              <span className={styles.trayTextFirst}>{pastedFirstLine(block.content)}</span>
            </span>
            <span className={styles.trayTextLines}>{linesLabel}</span>
            <button type="button" className={styles.trayTextExpand} data-acp-text-expand={block.index}
              aria-label={t('sessions.acpPastedTextExpand', { name: label })} title={t('sessions.acpPastedTextExpand', { name: label })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => expandBlock(block)}>
              {t('sessions.acpPastedTextExpandShort')}
            </button>
            <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name: label })} title={t('sessions.acpAttachmentRemove', { name: label })} onClick={() => removeBlock(block)}>
              <Icon name="close" size={10} />
            </button>
          </li>;
        })}
        {attachments.map((item) => {
          if (item.type === 'image') {
            const indexLabel = item.index != null
              ? t('sessions.acpImageNumbered', { index: item.index })
              : t('sessions.acpImageUnnamed');
            const strippedName = item.name.replace(/^(?:图片|Image)\s+\d+\s*·\s*/i, '').trim();
            const shortName = strippedName && strippedName !== indexLabel ? strippedName : '';
            const sizeText = formatImageSize(item.size);
            const mimeLabel = item.mimeType.split('/')[1]?.toUpperCase() || '';
            const metaText = shortName
              ? [shortName, sizeText].filter(Boolean).join(' · ')
              : [mimeLabel, sizeText].filter(Boolean).join(' · ');
            return <li key={item.id} className={styles.trayItem} data-attachment="image" data-image-index={item.index}>
              {brokenImages[item.id]
                ? <span className={styles.trayBroken} data-acp-image-broken="" title={t('sessions.acpImageBroken')} aria-label={t('sessions.acpImageBroken')}>
                    <Icon name="alert" size={14} />
                  </span>
                : <button
                  type="button"
                  className={styles.trayPreviewButton}
                  aria-label={t('sessions.acpImageOpen', { name: item.name })}
                  title={t('sessions.acpImageOpen', { name: item.name })}
                  onClick={() => setPreviewImageId(item.id)}
                >
                  <img
                    className={styles.trayPreview}
                    src={imageDataUrl(item)}
                    alt={t('sessions.acpAttachmentImage', { name: item.name })}
                    onError={() => setBrokenImages((current) => ({ ...current, [item.id]: true }))}
                  />
                  <span className={styles.trayPreviewZoom} aria-hidden="true">
                    <Icon name="maximize" size={11} />
                  </span>
                </button>}
              <div className={styles.trayImageMeta}>
                <span className={styles.trayImageLabel}>{indexLabel}</span>
                {metaText && <span className={styles.trayImageSub} title={[item.name, sizeText].filter(Boolean).join(' · ')}>{metaText}</span>}
              </div>
              <div className={styles.trayImageActions}>
                {item.index != null && <button
                  type="button"
                  className={styles.trayInsertRef}
                  data-acp-insert-ref={item.index}
                  aria-label={t('sessions.acpImageRefInsert', { index: item.index })}
                  title={t('sessions.acpImageRefInsert', { index: item.index })}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insertImageRefs([item.index!])}
                >
                  <Icon name="quote" size={11} />
                </button>}
                <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name: item.name })} title={t('sessions.acpAttachmentRemove', { name: item.name })} onClick={() => removeAttachment(item)}>
                  <Icon name="close" size={10} />
                </button>
              </div>
            </li>;
          }
          if (item.type === 'context') {
            return <li key={item.id} className={styles.trayItem} data-attachment="context" data-context-kind={item.kind}>
              <Icon name={item.kind === 'git_diff' ? 'branch' : 'terminal'} size={12} />
              <span className={styles.trayName} title={item.label}>{item.label}</span>
              {item.truncated && <span className={styles.trayContextTag}>{isZh ? '已截断' : 'Truncated'}</span>}
              <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name: item.label })} title={t('sessions.acpAttachmentRemove', { name: item.label })} onClick={() => removeAttachment(item)}>
                <Icon name="close" size={10} />
              </button>
            </li>;
          }
          const fileIndex = item.index;
          const fileReferenced = (fileIndex != null && referencedFileIndices.has(fileIndex)) || referencedPaths.has(item.path);
          const filePathLabel = displayPath(item.path);
          const name = fileLabels.get(item.path) || item.name;
          const fileLabel = <>
            {fileIndex != null && <span className={styles.trayFileIndex}>{t('sessions.acpFileNumbered', { index: fileIndex })}</span>}
            <span className={styles.trayName}><bdi dir="ltr">{name}</bdi></span>
          </>;
          return <li
            key={item.id}
            className={styles.trayItem}
            data-attachment={item.type}
            data-file-index={fileIndex}
            data-referenced={fileReferenced ? '' : undefined}
            data-missing={item.missing || undefined}
            data-attachment-path={item.path}
            data-arrived={arrivedPaths.paths.has(item.path) ? '' : undefined}
            title={item.missing ? t('sessions.acpDraftAttachmentMissing', { path: filePathLabel }) : undefined}
          >
            {item.missing || fileIndex == null ? (
              <span className={styles.trayFileMain} title={item.missing ? undefined : filePathLabel}>
                <Icon name={item.missing ? 'alert' : 'file'} size={12} />
                {fileLabel}
              </span>
            ) : (
              <button
                type="button"
                className={styles.trayFileButton}
                data-acp-file-ref-trigger={fileIndex}
                aria-label={t('sessions.acpFileRefInsert', { index: fileIndex, name })}
                title={`${filePathLabel}\n${t('sessions.acpFileRefInsertHint', { index: fileIndex })}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insertFileRefs([fileIndex])}
              >
                <Icon name="quote" size={12} />
                {fileLabel}
              </button>
            )}
            {item.missing && <span className={styles.trayContextTag} data-acp-attachment-missing="">{t('sessions.acpDraftAttachmentMissingTag')}</span>}
            <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name })} title={t('sessions.acpAttachmentRemove', { name })} onClick={() => removeAttachment(item)}>
              <Icon name="close" size={10} />
            </button>
          </li>;
        })}
        {reading.map((item) => <li key={item.id} className={styles.trayItem} data-attachment="reading" title={t('sessions.acpImageReading', { name: item.name })}>
          <span className={styles.trayReading} role="status" aria-label={t('sessions.acpImageReading', { name: item.name })} />
          <span className={styles.trayName}>{item.name}</span>
          <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name: item.name })} title={t('sessions.acpAttachmentRemove', { name: item.name })} onClick={() => removeReading(item)}>
            <Icon name="close" size={10} />
          </button>
        </li>)}
        {/* A pasted picture is read here, not by the host: until it is read it reads
            as reading, the way a dropped one does. */}
        {pendingImages.map((item) => <li key={item.id} className={styles.trayItem} data-attachment="reading" data-acp-pending-image={item.name} title={t('sessions.acpImageReading', { name: item.name })}>
          <span className={styles.trayReading} role="status" aria-label={t('sessions.acpImageReading', { name: item.name })} />
          <span className={styles.trayName}>{item.name}</span>
        </li>)}
        {looseReferences.map((reference) => <li key={`${reference.start}:${reference.path}`} className={styles.trayItem} data-attachment="reference" data-reference={reference.path}>
          <Icon name="file" size={12} />
          <span className={styles.trayName} title={displayPath(reference.path)}><bdi dir="ltr">{displayPath(reference.path)}</bdi></span>
          <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpReferenceRemove', { path: reference.path })} title={t('sessions.acpReferenceRemove', { path: reference.path })}
            onClick={() => {
              const next = removeReference(draftRef.current, reference);
              setText(next.text, next.caret);
            }}>
            <Icon name="close" size={10} />
          </button>
        </li>)}
      </ul>}
      {mentionBlocked && <p className={styles.busyFeedback} role="status" data-acp-files-unavailable="">
        <Icon name="info" size={12} />
        <span>{t(filesUnavailableKey(fileTargetReason))} {t('sessions.acpFilesTargetHint')}</span>
      </p>}
      <div className={styles.inputWrap} data-acp-input-wrap="">
      {inputMenu}
      <div className={styles.inputGrid}>
      <div aria-hidden="true" className={styles.inputMirror} data-acp-input-mirror="">
        {draft ? `${draft}\u200b` : '\u200b'}
      </div>
      <textarea
        ref={inputRef}
        className={styles.input}
        aria-label={t('sessions.acpMessageLabel', { tool: toolName })}
        aria-description={menuOpen ? t('sessions.acpMenuKeys') : live && !starting ? inputHint : undefined}
        role={commands.length || live ? 'combobox' : undefined}
        aria-autocomplete={commands.length || live ? 'list' : undefined}
        aria-haspopup={commands.length || live ? 'listbox' : undefined}
        aria-expanded={commands.length || live ? menuOpen : undefined}
        aria-controls={menuOpen ? listId : undefined}
        aria-activedescendant={activeId}
        placeholder={!live ? t('sessions.acpEndedPlaceholder') : starting ? t('sessions.acpStartingComposerHint')
          : shownSuggestions.length ? t('sessions.acpSuggestionPlaceholder', { prompt: suggestionPreview(shownSuggestions[0].prompt) }) : t('sessions.acpPlaceholderBase')}
        value={draft}
        rows={1}
        disabled={!live}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onChange={(event) => {
          pendingCaret.current = null;
          pickerInsertion.current = null;
          const nextValue = event.target.value;
          const nextPos = event.target.selectionStart ?? nextValue.length;
          draftRef.current = nextValue;
          caretRef.current = nextPos;
          setDraft(nextValue);
          const isComposing = ime.composingRef.current
            || Boolean((event.nativeEvent as InputEvent | undefined)?.isComposing);
          if (!isComposing) {
            syncCompletionCaret(nextValue, nextPos);
          }
          // Bidirectional sync: deleting the last `@path` text for a mention-added file
          // also detaches that mention attachment unless an explicit `[文件 N]` / `[File N]`
          // reference to it still remains in the draft (leaving manually dropped/uploaded files intact).
          if (attachmentsRef.current.some((item) => item.type === 'file' && item.fromMention)) {
            const remainingPaths = new Set(draftReferences(nextValue).map((ref) => ref.path));
            const remainingFileIndices = new Set(findFileReferences(nextValue, [t('sessions.acpFilePrefix'), '文件', 'File']).map((ref) => ref.index));
            const filtered = attachmentsRef.current.filter((item) => !(
              item.type === 'file'
              && item.fromMention
              && !remainingPaths.has(item.path)
              && !(item.index != null && remainingFileIndices.has(item.index))
            ));
            if (filtered.length !== attachmentsRef.current.length) {
              attachmentsRef.current = filtered;
              setAttachments(filtered);
              resetFileSeqIfEmpty(filtered);
            }
          }
          if (dismissed !== null) setDismissed(null);
          if (error) setError('');
          // Typing puts the suggestions away for good; they stand in only for an empty input.
          if (nextValue && shownSuggestions.length) setSuggestionsDismissed(currentSuggestionsKey);
          // The next keystroke ends what the last submit said.
          if (announcement) setAnnouncement('');
          if (blocked) setBlocked(null);
        }}
        onSelect={(event) => {
          const nextPos = event.currentTarget.selectionStart ?? 0;
          caretRef.current = nextPos;
          if (ime.composingRef.current) return;
          syncCompletionCaret(draftRef.current, nextPos);
        }}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={(event) => {
          ime.onCompositionEnd();
          const nextValue = event.currentTarget.value;
          const nextPos = event.currentTarget.selectionStart ?? nextValue.length;
          caretRef.current = nextPos;
          syncCompletionCaret(nextValue, nextPos);
        }}
        onBlur={() => {
          ime.reset();
          // Leaving the input closes its menu; options keep focus on the input while clicked.
          if (menuOpen) dismissPicker(false);
        }}
        onPaste={(event) => {
          const data = event.clipboardData;
          if (!data) return;
          const files = extractClipboardFiles(data);
          const imageFiles = files.filter((file) => file.type.startsWith('image/'));
          if (imageFiles.length > 0) {
            event.preventDefault();
            void addFiles(imageFiles);
            return;
          }
          const pasted = data.getData('text/plain');
          if (pasted) {
            // A long paste folds into a block; a short one is typed text as usual.
            if (foldsPastedText(pasted)) {
              event.preventDefault();
              const node = event.currentTarget;
              foldPaste(pasted, node.selectionStart ?? caretRef.current, node.selectionEnd ?? node.selectionStart ?? caretRef.current);
            }
            return;
          }
          if (!files.length) return;
          event.preventDefault();
          void addFiles(files);
        }}
        onKeyDown={onKeyDown}
      />
      </div>
      </div>
      <div className={styles.actions} data-acp-actions="">
        <div ref={actionsRowRef} className={styles.actionsRow} data-acp-actions-row="" data-fold={fold || undefined}>
          <div className={styles.tools}>
            <div className={styles.toolIcons}>
              {/* PromptPicker stays mounted in a hidden host so its portaled dialog opens cleanly
                  from the `+` context menu and external imperative triggers without consuming row width. */}
              <span hidden>
                <PromptPicker
                  ref={promptPickerRef}
                  compact
                  active={active && !hidden}
                  context={promptContext}
                  sourceKey={snapshot.id}
                  workspaces={workspaces}
                  disabled={!live}
                  onPick={handlePromptPick}
                />
              </span>
              {(isLocalSession || imageAllowed) && <input
                ref={imageInputRef}
                type="file"
                accept={ACP_IMAGE_TYPES.join(',')}
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = '';
                  if (files.length) void addFiles(files);
                  inputRef.current?.focus();
                }}
              />}
              <button
                ref={addMenuBtnRef}
                type="button"
                className={styles.toolButton}
                data-acp-add-context=""
                disabled={!live}
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                aria-controls={addMenuOpen ? addMenuId : undefined}
                aria-label={t('sessions.acpAddContext')}
                title={t('sessions.acpAddContextHint')}
                onClick={() => setAddMenuOpen((value) => !value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && addMenuOpen) {
                    event.preventDefault();
                    event.stopPropagation();
                    setAddMenuOpen(false);
                  }
                }}
              >
                <Icon name="plus" size={14} />
              </button>
              {addMenuOpen && <div
                ref={addMenuRef}
                id={addMenuId}
                role="menu"
                aria-label={t('sessions.acpAddContext')}
                className={styles.contextMenu}
                style={addMenuStyle}
                data-acp-context-menu=""
                onKeyDown={handleAddMenuKeyDown}
              >
                {(isLocalSession || imageAllowed) && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-attach-image=""
                  data-acp-context-item="upload"
                  title={t(isLocalSession ? (imageAllowed ? 'sessions.acpContextUploadHint' : 'sessions.acpAttachFilePickHint') : 'sessions.acpAttachImageHint')}
                  onClick={() => {
                    setAddMenuOpen(false);
                    openAttachmentPicker();
                  }}
                >
                  <Icon name="upload" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>
                      {t(isLocalSession ? (imageAllowed ? 'sessions.acpAttachFileOrImage' : 'sessions.acpAttachFilePick') : 'sessions.acpAttachImage')}
                    </span>
                  </span>
                </button>}
                {canListFiles && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="files"
                  onClick={() => {
                    setAddMenuOpen(false);
                    triggerMentionCategory('files');
                  }}
                >
                  <Icon name="file" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpContextFiles')}</span>
                  </span>
                  <kbd className={styles.contextMenuKbd}>@</kbd>
                </button>}
                {canListFiles && (!effectiveWorktree || effectiveWorktree.available) && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="git"
                  onClick={() => {
                    setAddMenuOpen(false);
                    triggerMentionCategory('git');
                  }}
                >
                  <Icon name="branch" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpContextGit')}</span>
                  </span>
                  {gitChangeCount > 0 && <span className={styles.contextMenuMeta}>{t('sessions.acpContextGitCount', { count: gitChangeCount })}</span>}
                </button>}
                <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="terminal"
                  disabled={terminalCount === 0}
                  onClick={() => {
                    setAddMenuOpen(false);
                    triggerMentionCategory('terminal');
                  }}
                >
                  <Icon name="terminal" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpContextTerminal')}</span>
                  </span>
                  <span className={styles.contextMenuMeta}>
                    {terminalCount > 0 ? terminalCount : t('sessions.acpContextTerminalEmpty')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="btw"
                  title={t('sessions.btwHint')}
                  onClick={() => {
                    setAddMenuOpen(false);
                    setSideQuestionState({ open: true, question: null });
                  }}
                >
                  <Icon name="sparkle" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.btwMenuItem')}</span>
                  </span>
                  <kbd className={styles.contextMenuKbd}>/btw</kbd>
                </button>
                {promptContext && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="prompts"
                  title={t('sessions.acpInsertPromptHint')}
                  onClick={() => {
                    // Move focus to the persistent `+` trigger before unmounting the menu item so
                    // GuideDialog restores focus cleanly when the user cancels with Esc.
                    addMenuBtnRef.current?.focus({ preventScroll: true });
                    setAddMenuOpen(false);
                    promptPickerRef.current?.open();
                  }}
                >
                  <Icon name="library" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpInsertPrompt')}</span>
                  </span>
                </button>}
                {nativeAvailable && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="secrets"
                  onClick={openSecretPicker}
                >
                  <Icon name="lock" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpSecretInsert')}</span>
                    <span className={styles.contextMenuHint}>{t('sessions.acpSecretInsertHint')}</span>
                  </span>
                </button>}
                {commands.length > 0 && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="commands"
                  onClick={() => {
                    setAddMenuOpen(false);
                    triggerPrefix('/');
                  }}
                >
                  <Icon name="command" size={13} className={styles.contextMenuIcon} />
                  <span className={styles.contextMenuCopy}>
                    <span className={styles.contextMenuLabel}>{t('sessions.acpContextCommands')}</span>
                  </span>
                  <kbd className={styles.contextMenuKbd}>/</kbd>
                </button>}
                {!canListFiles && <p className={styles.contextMenuBoundary} data-acp-context-boundary="">
                  <Icon name="info" size={12} />
                  <span>{t(filesUnavailableKey(fileTargetReason))}</span>
                </p>}
              </div>}
              {secretPickerOpen && <div
                ref={secretPickerRef}
                id={secretPickerId}
                role="dialog"
                aria-label={t('sessions.acpSecretPickerTitle')}
                className={styles.secretPicker}
                style={secretPickerStyle}
                data-acp-secret-picker=""
              >
                <div className={styles.secretPickerHead}>
                  <span className={styles.secretPickerTitle}>
                    <Icon name="lock" size={12} />
                    <span>{t('sessions.acpSecretPickerTitle')}</span>
                  </span>
                  <button
                    type="button"
                    className={styles.trayRemove}
                    aria-label={t('sessions.acpNoticeDismiss')}
                    onClick={() => {
                      setSecretPickerOpen(false);
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
                <input
                  ref={secretSearchRef}
                  type="search"
                  className={styles.secretPickerSearch}
                  data-acp-secret-search=""
                  value={secretQuery}
                  placeholder={t('sessions.acpSecretPickerSearch')}
                  aria-label={t('sessions.acpSecretPickerSearch')}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={filteredSecrets.length > 0}
                  aria-controls={`${secretPickerId}-list`}
                  aria-activedescendant={effectiveSecretIndex >= 0 ? `${secretPickerId}-opt-${effectiveSecretIndex}` : undefined}
                  onChange={(event) => setSecretQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (!filteredSecrets.length) return;
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      setSecretActiveIndex((current) => (current + 1) % filteredSecrets.length);
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      setSecretActiveIndex((current) => (current - 1 + filteredSecrets.length) % filteredSecrets.length);
                    } else if (event.key === 'Home') {
                      event.preventDefault();
                      setSecretActiveIndex(0);
                    } else if (event.key === 'End') {
                      event.preventDefault();
                      setSecretActiveIndex(filteredSecrets.length - 1);
                    } else if (event.key === 'Enter') {
                      const chosen = filteredSecrets[effectiveSecretIndex];
                      if (!chosen) return;
                      event.preventDefault();
                      setSecretPickerOpen(false);
                      insertPromptBody(chosen.reference);
                    }
                  }}
                />
                {secretLoading ? (
                  <p className={styles.secretPickerEmpty} data-acp-secret-loading="">{t('sessions.acpSecretPickerLoading')}</p>
                ) : secretError ? (
                  <div className={styles.secretPickerEmpty} role="alert" data-acp-secret-error="">
                    <span>{secretError || t('sessions.acpSecretPickerLoadFailed')}</span>
                    <button type="button" className={styles.button} data-variant="quiet" data-acp-secret-retry="" onClick={loadPromptSecrets}>
                      {t('sessions.acpSecretPickerRetry')}
                    </button>
                  </div>
                ) : filteredSecrets.length > 0 ? (
                  <div ref={secretListRef} id={`${secretPickerId}-list`} className={styles.secretPickerList} role="listbox" aria-label={t('sessions.acpSecretPickerTitle')}>
                    {filteredSecrets.map((secret, index) => (
                      <button
                        key={secret.id}
                        id={`${secretPickerId}-opt-${index}`}
                        type="button"
                        role="option"
                        aria-selected={index === effectiveSecretIndex}
                        className={styles.secretPickerRow}
                        data-acp-secret-item={secret.id}
                        data-secret-status={secret.status}
                        onMouseMove={() => setSecretActiveIndex(index)}
                        onClick={() => {
                          setSecretPickerOpen(false);
                          insertPromptBody(secret.reference);
                        }}
                      >
                        <span className={styles.secretPickerAlias} title={secret.alias}>{secret.alias}</span>
                        <span className={styles.secretPickerStatus} data-secret-status={secret.status}>
                          {t(secretStatusKey(secret.status))}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className={styles.secretPickerEmpty} data-acp-secret-empty="">
                    <span>{secretItems.length ? t('sessions.acpSecretPickerNoMatch') : t('sessions.acpSecretPickerEmpty')}</span>
                    {onOpenLibrary ? (
                      <button
                        type="button"
                        className={styles.button}
                        data-variant="quiet"
                        data-acp-secret-open-library=""
                        onClick={() => {
                          setSecretPickerOpen(false);
                          onOpenLibrary();
                        }}
                      >
                        <Icon name="library" size={12} />
                        <span>{t('sessions.acpSecretPickerManage')}</span>
                      </button>
                    ) : !secretItems.length ? (
                      <span>{t('sessions.acpSecretPickerManageHint')}</span>
                    ) : null}
                  </div>
                )}
                <p className={styles.secretPickerNote}>{t('sessions.acpSecretPickerSafeNote')}</p>
              </div>}
            </div>
            <AcpSettings
              config={snapshot.config}
              compact={compact || fold >= FOLD_MENU}
              inlineBudget={fold >= FOLD_NO_PICKER ? 0 : fold >= FOLD_ONE_PICKER ? 1 : 2}
              summaryHidden={fold >= FOLD_MENU_ICON}
              disabled={!live || snapshot.state === 'starting'}
              onSetMode={onSetMode}
              onSetConfig={onSetConfig}
              onError={setSettingError}
            />
          </div>
          <div className={styles.actionsRight}>
            {live && (
              <AcpContextRing
                usage={snapshot.info?.usage}
                rate={rateReading}
                rateFits={rateFits}
                compact={compact}
                canCompact={canCompact}
                busy={busy}
                onCompact={onCompact}
                onSummary={onSummary}
              />
            )}
            {/* The main control reads the one phase every surface words the same way (R21):
                Send when the session takes a prompt, Stop (or Queue, with Stop beside it)
                while it runs. Stop and Send are the same size and the same target, so
                neither has to be recognized by a small icon (R20). An ended conversation
                keeps this card only to hold what was typed: it offers nothing to press. */}
            {live && <span ref={primaryRef} className={styles.primary} data-acp-primary="" data-phase={phase.phase}>
              {phase.action === 'stop'
                ? hasDraft && canSend
                  ? <>
                      {delivery.control(() => submit(), pickerPending || !!pendingEnqueue || !!unresolved, runningHint)}
                      {stopButton}
                    </>
                  : stopButton
                : <button type="button" className={styles.button} data-variant="primary" disabled={phase.action !== 'send' || !sendable} aria-busy={sending || undefined} title={sendHint} aria-keyshortcuts={`Enter ${modAria}+Enter`} onClick={() => submit()}>{sending ? <><span className={styles.buttonSpinner} aria-hidden="true" />{t('sessions.acpSending')}</> : <><Icon name="arrowUp" size={13} />{t('sessions.acpSend')}</>}</button>}
            </span>}
          </div>
        </div>
        {settingError && <p className={styles.settingsError} role="alert" data-acp-setting-error="">{settingError}</p>}
      </div>
    </div>
    {pendingInlineTemplate && createPortal(
      <PromptTemplateDialog
        open
        title={pendingInlineTemplate.title}
        template={pendingInlineTemplate.body}
        onCancel={() => {
          setPendingInlineTemplate(null);
          inputRef.current?.focus({ preventScroll: true });
        }}
        onConfirm={(rendered) => {
          const item = pendingInlineTemplate;
          setPendingInlineTemplate(null);
          insertPromptBody(rendered, item.insertAt);
          void native.recordPromptUsage(item.context, item.promptId, null, true).catch(() => {});
        }}
      />,
      document.body,
    )}
    {(() => {
      if (!previewImageId) return null;
      const gallery = attachments.filter(
        (entry): entry is Extract<typeof entry, { type: 'image' }> => entry.type === 'image' && !brokenImages[entry.id],
      );
      const pos = gallery.findIndex((entry) => entry.id === previewImageId);
      if (pos < 0) return null;
      const current = gallery[pos];
      return createPortal(<AcpImagePreview
        image={{ url: imageDataUrl(current), name: current.name }}
        name={current.name}
        index={gallery.length > 1 ? pos : undefined}
        total={gallery.length > 1 ? gallery.length : undefined}
        onPrev={gallery.length > 1 && pos > 0 ? () => setPreviewImageId(gallery[pos - 1].id) : undefined}
        onNext={gallery.length > 1 && pos < gallery.length - 1 ? () => setPreviewImageId(gallery[pos + 1].id) : undefined}
        onClose={() => setPreviewImageId(null)}
      />, document.body);
    })()}
  </div>;
}));
