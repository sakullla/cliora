import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { displayPath } from '../../../lib/paths';
import { createPortal } from 'react-dom';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { highlightRuns } from '../../../components/CommandPalette';
import { Icon } from '../../../components/Icon';
import { nativeAvailable } from '../../../lib/native';
import { modLabel } from '../../../lib/shortcut';
import type { AcpAccessKind, AcpAttachment, AcpFileList, AcpImageFile, AcpSessionSnapshot, AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../../types/acp';
import type { PromptContext, PromptSummary } from '../../../types/prompts';
import type { BusinessWorkspace } from '../../../types/workspaces';
import { PromptPicker, type PromptPickerHandle } from '../PromptPicker';
import { AcpGrantBadges } from './AcpGrantBadges';
import { AcpImagePreview } from './AcpImagePreview';
// acpQueue.ts and AcpQueue.tsx differ only in case: their extensions keep a
// case-insensitive file system from resolving one for the other.
import { AcpQueue, useAcpQueueSending } from './AcpQueue.tsx';
import { AcpSettings } from './AcpSettings';
import { AcpTelemetryMeter } from './AcpTelemetryMeter';
import { bindAcpImages, expectAcpImages, userMessageIds } from './acpImageCache';
import {
  ACP_DRAFT_ATTACHMENTS_MOVED_EVENT,
  clearAcpDraft,
  clearUnsavedAcpDraftAttachments,
  hasUnsavedAcpDraftAttachments,
  markUnsavedAcpDraftAttachments,
  readAcpDraft,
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
  ACP_IMAGE_BYTES, ACP_IMAGE_LIMIT, ACP_IMAGE_TYPES, INLINE_PILL_WIDTH, MORE_BUTTON_WIDTH, attachmentPayload, availableMentionCategories, baseName, buildMultiCategoryMentions, composePromptWithContexts, composerAttachmentsFromDraft, composerPlaceholder, draftAttachmentsOf, draftReferences, draftTokens, expandTextBlock, expandTextBlocks, filesUnavailableKey, foldsPastedText,
  formatGitDiffContextContent, formatTerminalContextContent, submittedImageText, imageAttachmentLabel, imageDataUrl, imageReferenceTag, inlineSettingBudget, insertImageReference, insertMention, insertTextBlock, isImagePath, matchCommands,
  mentionPreview, mentionQuery, nextImageIndex, nextRateFits, pastedFirstLine, promptHistory, readBase64, removeImageReference, removeMentionToken, removeReference, removeTextBlock, slashQuery, stripImageReferences, withImageDataUrl,
  type ComposerAttachment, type MentionCategory, type MentionOption, type PastedTextBlock, type TextBlockLabels,
} from './composerModel';
import { acpRunPhase } from './acpView';
import styles from './acpComposer.module.css';

/** Below this pane width (one half of a split), or in a window this narrow, the
 *  selectors fold into the compact menu trigger. */
const COMPACT_WIDTH = 560;
const COMPACT_WINDOW = 760;

/** Grace period (ms) before a stuck `stopping` button upgrades in place to
 *  "Force stop" (ADR-12). */
export const FORCE_STOP_DELAY_MS = 6000;

/**
 * Measures `.actionsMeta` width excluding all live output-rate elements
 * (`[data-acp-telemetry-sep]`, `[data-acp-telemetry-rate]` and their flex gaps, or the
 * entire telemetry pill when no context usage is shown). Keeping `meta` invariant across
 * streaming start/stop and `data-compact` flips breaks the ResizeObserver feedback loop
 * with `AcpSettings` (R12).
 */
function measureStableMetaWidth(container: HTMLElement | null): number {
  if (!container) return 0;
  const metaGap = parseFloat(getComputedStyle(container).columnGap) || 0;
  const widths: number[] = [];
  for (const child of Array.from(container.children) as HTMLElement[]) {
    const rectWidth = child.getBoundingClientRect().width;
    if (!(rectWidth > 0)) continue;
    if (child.hasAttribute('data-acp-telemetry')) {
      if (!child.hasAttribute('data-acp-usage')) continue;
      const telemetryGap = parseFloat(getComputedStyle(child).columnGap) || 0;
      const sep = child.querySelector<HTMLElement>('[data-acp-telemetry-sep]');
      const rate = child.querySelector<HTMLElement>('[data-acp-telemetry-rate]');
      const sepWidth = sep ? sep.getBoundingClientRect().width : 0;
      const rateWidth = rate ? rate.getBoundingClientRect().width : 0;
      const subtracted = (sepWidth > 0 ? sepWidth + telemetryGap : 0)
        + (rateWidth > 0 ? rateWidth + telemetryGap : 0);
      const stableWidth = Math.max(0, rectWidth - subtracted);
      if (stableWidth > 0) widths.push(stableWidth);
      continue;
    }
    widths.push(rectWidth);
  }
  if (!widths.length) return 0;
  return Math.round(widths.reduce((sum, w) => sum + w, 0) + (widths.length - 1) * metaGap);
}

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
  /** What the input still holds, for a surface that has to show it while the input is hidden. */
  draftText: () => string;
  focus: () => void;
};

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

/** Concise human-readable byte size for image attachment hover details. */
function formatImageSize(bytes: number): string {
  if (!(bytes > 0)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// WebView2 can expose the same screenshot as two File objects with different
// metadata. Each clipboard view describes the whole paste.
function extractClipboardFiles(data: DataTransfer): File[] {
  if (data.files?.length) return Array.from(data.files);
  return Array.from(data.items ?? []).flatMap((item) => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

/** Verifies that an image actually decodes to non-zero pixels before attaching (R9).
 *  The data URL is built here, once, and the attachment keeps it. */
function validateImageDataUrl(mimeType: string, dataBase64: string): Promise<boolean> {
  if (typeof Image === 'undefined') return Promise.resolve(true);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0);
    img.onerror = () => resolve(false);
    img.src = `data:${mimeType};base64,${dataBase64}`;
  });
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
export const AcpComposer = forwardRef<AcpComposerHandle, {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  live: boolean;
  /** A turn is in flight: a send joins the queue and the main button can stop it. */
  turnBusy: boolean;
  /** Something else (a stop, a close) is in flight. */
  busy: boolean;
  canSend: boolean;
  onSend: (text: string, attachments: AcpAttachment[]) => Promise<void>;
  onStop: () => void;
  /** Force-stop a stuck turn after the stopping grace period expires (ADR-12). */
  onForceStop?: () => void;
  onListFiles: (query: string) => Promise<AcpFileList>;
  /** Reads a dropped image file for its preview (see native acp.readImage). */
  onReadImage: (path: string) => Promise<AcpImageFile>;
  /** Withdraws (denies) the approval card a removed dropped image left waiting. */
  onWithdrawAccess: (requestId: string) => Promise<void>;
  onSetMode: (modeId: string) => Promise<void>;
  onSetConfig: (configId: string, value: string | boolean) => Promise<void>;
  /** Revokes session grants; the next access of each kind asks again. */
  onRevokeGrants: (kinds: AcpAccessKind[]) => Promise<void>;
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
  /** The near-limit chip beside the usage meter (ADR-3): it replaces the row that used to
   *  sit above the input. */
  contextNotice?: ReactNode;
}>(function AcpComposer({
  snapshot,
  toolName,
  live,
  turnBusy,
  busy,
  canSend,
  onSend,
  onStop,
  onForceStop,
  onListFiles,
  onReadImage,
  onWithdrawAccess,
  onSetMode,
  onSetConfig,
  onRevokeGrants,
  active = true,
  promptContext = null,
  workspaces = [],
  dragActive = false,
  hidden = false,
  worktreeChanges = null,
  onLoadWorktreeDiff,
  onRefreshWorktreeChanges,
  contextNotice = null,
}, ref) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh');
  const listId = useId();
  const addMenuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toolIconsRef = useRef<HTMLDivElement | null>(null);
  const addMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const rightMetaRef = useRef<HTMLDivElement | null>(null);
  const noticeSlotRef = useRef<HTMLSpanElement | null>(null);
  const primaryRef = useRef<HTMLSpanElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);
  /** Where the pointer stood when a hover last took the selection. */
  const hoverPointRef = useRef<{ x: number; y: number } | null>(null);
  const promptPickerRef = useRef<PromptPickerHandle | null>(null);
  const composingRef = useRef(false);
  const [draft, setDraft] = useState(() => readAcpDraft(snapshot.id));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftSessionRef = useRef(snapshot.id);
  const [caret, setCaret] = useState(() => draft.length);
  const caretRef = useRef(caret);
  caretRef.current = caret;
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
  /** The draft as it is sent and saved: each folded paste in its reference's place. */
  function expandedDraft(text = draftRef.current): string {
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
  const [settingError, setSettingError] = useState('');
  const [blocked, setBlocked] = useState<Blocked>(null);
  const [pendingEnqueue, setPendingEnqueue] = useState<PendingEnqueue | null>(null);
  const enqueuingRef = useRef(false);
  const [menuIndex, setMenuIndex] = useState(0);
  /** The token the person dismissed with Escape; its menu stays closed until it changes. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [addMenuStyle, setAddMenuStyle] = useState<CSSProperties | null>(null);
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
  const [dismissedSuggestionsKey, setDismissedSuggestionsKey] = useState('');
  /** Files referenced earlier in this session, so the `@` list offers them first. */
  const recentRef = useRef<string[]>([]);
  const [sent, setSent] = useState<string[]>([]);
  const historyIndex = useRef<number | null>(null);
  /** The text the last history recall put in the draft: what the history walk
   *  compares with, since a recalled prompt may have lost its image references. */
  const historyTextRef = useRef<string | null>(null);
  /** What the last submit did, said once to whoever cannot see it happen. */
  const [announcement, setAnnouncement] = useState('');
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
  const [compact, setCompact] = useState(false);
  const [composerWidth, setComposerWidth] = useState<number | null>(null);
  const [rateFits, setRateFits] = useState(true);
  const [rowMetrics, setRowMetrics] = useState<{ tools: number; rightCore: number }>({ tools: 0, rightCore: 0 });
  const [expandedInput, setExpandedInput] = useState(false);
  /** The expanded state the next frame measures against. */
  const expandedRef = useRef(expandedInput);
  expandedRef.current = expandedInput;
  const [tallDraft, setTallDraft] = useState(false);
  const sessionId = snapshot.id;
  const draftDirtyRef = useRef(false);
  const draftRestoringRef = useRef(false);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Restore persisted plain-text draft when switching session id, and debounce-persist edits (R9).
  useEffect(() => {
    if (draftSessionRef.current === sessionId) return;
    if (draftDirtyRef.current && draftRef.current.trim()) {
      writeAcpDraft(draftSessionRef.current, expandedDraft());
      draftDirtyRef.current = false;
    }
    // The restored draft is saved expanded: its blocks are ordinary text now.
    setTextBlocks([]);
    draftSessionRef.current = sessionId;
    draftRestoringRef.current = true;
    const restored = readAcpDraft(sessionId);
    draftRef.current = restored;
    caretRef.current = restored.length;
    setDraft(restored);
    setCaret(restored.length);
  }, [sessionId]);

  useEffect(() => {
    const flushIfDirty = () => {
      if (!draftDirtyRef.current) return;
      draftDirtyRef.current = false;
      if (draftRef.current.trim()) writeAcpDraft(sessionIdRef.current, expandedDraft());
      else clearAcpDraft(sessionIdRef.current, { keepUnsavedAttachments: true });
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
    if (!draft.trim()) {
      draftDirtyRef.current = false;
      clearAcpDraft(sessionId, { keepUnsavedAttachments: true });
      return undefined;
    }
    draftDirtyRef.current = true;
    const timer = window.setTimeout(() => {
      draftDirtyRef.current = false;
      if (draftRef.current.trim()) writeAcpDraft(sessionId, expandedDraft());
      else clearAcpDraft(sessionId, { keepUnsavedAttachments: true });
    }, 180);
    return () => {
      window.clearTimeout(timer);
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
  const canListFiles = snapshot.services?.files ?? !snapshot.projectId?.startsWith('remote:');
  /** Whether the conversation runs on this local machine (so local non-image
   *  file paths can be attached directly). Remote SSH and endpoint sessions
   *  still accept local images because images are sent inline as base64 bytes. */
  const sessionTarget = snapshot.services?.kind ?? snapshot.transport?.target;
  const isLocalSession = sessionTarget ? sessionTarget === 'local' : !snapshot.projectId?.startsWith('remote:');
  /** Why this target cannot list files; said instead of a made-up local list. */
  const fileTargetReason = snapshot.services?.reason ?? null;
  const imageAllowed = !!snapshot.agent?.promptCapabilities?.image;
  const commands = snapshot.commands ?? [];
  /** The one phase the status line and the main button both read (R21). */
  const phase = acpRunPhase(snapshot);

  /** The height the input takes for its content: it grows up to a comfortable bound,
   *  then scrolls inside. */
  function fitInput(node: HTMLTextAreaElement, expanded: boolean) {
    node.style.height = 'auto';
    const raw = node.scrollHeight + 2;
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const maxH = expanded
      ? Math.min(460, Math.max(280, Math.round(viewportH * 0.48)))
      : Math.min(260, Math.max(180, Math.round(viewportH * 0.3)));
    const height = Math.min(maxH, Math.max(40, raw));
    node.style.height = `${height}px`;
    node.style.overflowY = raw > height ? 'auto' : 'hidden';
    setTallDraft(raw > 140 || expanded);
    syncBackdrop();
  }

  // Auto-grow up to a comfortable bound, then scroll inside; users with long prompts
  // can expand the editor to ~50vh and collapse it back cleanly. The measurement
  // waits for the next frame, so a keystroke costs one layout read per frame
  // instead of a forced reflow on every render.
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    if (!draft && expandedRef.current) setExpandedInput(false);
    const frame = requestAnimationFrame(() => fitInput(node, expandedRef.current));
    return () => cancelAnimationFrame(frame);
  }, [draft]);

  // Expanding (or collapsing) the editor is a deliberate action: its height follows
  // at once instead of waiting for the next frame.
  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    fitInput(node, expandedInput);
  }, [expandedInput]);

  /** The marked spans under the draft: a recognized `/command`, `@` files, `[图片 N]`. */
  const commandNames = useMemo(() => commands.map((item) => item.name), [commands]);
  const imagePrefix = t('sessions.acpImagePrefix');
  const textPrefix = t('sessions.acpPastedTextPrefix');
  const tokens = useMemo(() => draftTokens(draft, commandNames, [imagePrefix], [textPrefix]), [draft, commandNames, imagePrefix, textPrefix]);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  /** Keeps the backdrop on the same lines as the input: its width without the
   *  scrollbar, its height and its scroll position. */
  function syncBackdrop() {
    const input = inputRef.current;
    const backdrop = backdropRef.current;
    if (!input || !backdrop) return;
    backdrop.style.width = `${input.clientWidth}px`;
    backdrop.style.height = `${input.clientHeight}px`;
    backdrop.scrollTop = input.scrollTop;
  }
  const marked = tokens.length > 0;
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!marked || !input) return;
    syncBackdrop();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncBackdrop());
    observer.observe(input);
    return () => observer.disconnect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marked]);

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (node.clientWidth > 0) {
        const width = Math.round(node.clientWidth);
        const tools = Math.round(toolIconsRef.current?.offsetWidth ?? 0);
        // The live speed figure (sep + pulse dot + tok/s + flex gaps) comes and goes with every
        // turn and toggles `data-compact`: strip its entire footprint so it never shifts
        // `availableForSettings` or feeds back into `AcpSettings` (R12).
        const meta = measureStableMetaWidth(rightMetaRef.current);
        // The near-limit chip sits outside the clipped meta box so its popover can open.
        const notice = Math.round(noticeSlotRef.current?.offsetWidth ?? 0);
        const primary = Math.round(primaryRef.current?.offsetWidth ?? 0);
        const rightParts = [notice, meta, primary].filter((part) => part > 0);
        const rightCore = rightParts.reduce((sum, part) => sum + part, 0) + Math.max(0, rightParts.length - 1) * 6;
        // The tools column stretches; what it uses is its children plus their gaps.
        const children = Array.from(toolsRef.current?.children ?? []) as HTMLElement[];
        const used = children.length
          ? Math.round(children.reduce((sum, child) => sum + child.offsetWidth, 0) + (children.length - 1) * 8)
          : tools;
        const rateSlack = width - used - rightCore - 40;
        setComposerWidth((prev) => (prev === width ? prev : width));
        setRowMetrics((prev) => (prev.tools === tools && prev.rightCore === rightCore ? prev : { tools, rightCore }));
        setRateFits((prev) => {
          const next = nextRateFits(rateSlack, prev);
          return prev === next ? prev : next;
        });
        setCompact(width < COMPACT_WIDTH || window.innerWidth <= COMPACT_WINDOW);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (toolIconsRef.current) observer.observe(toolIconsRef.current);
    if (toolsRef.current) observer.observe(toolsRef.current);
    for (const child of Array.from(toolsRef.current?.children ?? [])) observer.observe(child);
    if (rightMetaRef.current) observer.observe(rightMetaRef.current);
    if (noticeSlotRef.current) observer.observe(noticeSlotRef.current);
    if (primaryRef.current) observer.observe(primaryRef.current);
    return () => observer.disconnect();
  // Re-observe when dynamically mounted toolbar controls (/, @, settings) appear or change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commands.length > 0, canListFiles, snapshot.config]);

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
    if (!live || hidden) setAddMenuOpen(false);
  }, [live, hidden]);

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

  useLayoutEffect(() => {
    if (!addMenuOpen) {
      setAddMenuStyle(null);
      return undefined;
    }
    const place = () => {
      const button = addMenuBtnRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const gap = 8;
      const width = Math.min(272, Math.max(220, window.innerWidth - margin * 2));
      const left = Math.min(Math.max(margin, rect.left), Math.max(margin, window.innerWidth - width - margin));
      const aboveRoom = rect.top - margin - gap;
      const belowRoom = window.innerHeight - rect.bottom - margin - gap;
      const next: CSSProperties = (aboveRoom >= 140 || aboveRoom >= belowRoom)
        ? {
          position: 'fixed',
          left,
          bottom: Math.max(margin, window.innerHeight - rect.top + gap),
          top: 'auto',
          width,
          maxHeight: Math.min(360, Math.max(120, aboveRoom)),
        }
        : {
          position: 'fixed',
          left,
          top: rect.bottom + gap,
          bottom: 'auto',
          width,
          maxHeight: Math.min(360, Math.max(120, belowRoom)),
        };
      setAddMenuStyle((current) => (
        current
        && current.left === next.left
        && current.top === next.top
        && current.bottom === next.bottom
        && current.width === next.width
        && current.maxHeight === next.maxHeight
      ) ? current : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && addMenuRef.current?.contains(event.target)) return;
      place();
    };
    place();
    const frame = requestAnimationFrame(() => {
      addMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [addMenuOpen]);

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

  function setText(text: string, at = text.length) {
    draftRef.current = text;
    caretRef.current = at;
    setDraft(text);
    setCaret(at);
    requestAnimationFrame(() => {
      const node = inputRef.current;
      if (!node) return;
      node.focus();
      // Only a draft that still reads what this call put there takes the caret: someone
      // who typed meanwhile keeps the caret their own keys moved.
      if (node.value === text) node.setSelectionRange(at, at);
    });
  }

  function resetImageSeqIfEmpty(list: readonly ComposerAttachment[]) {
    if (!list.some((entry) => entry.type === 'image') && !readingRef.current.length && inFlightImagesRef.current === 0) {
      imageSeqRef.current = 0;
    }
  }

  /** Brings an earlier prompt back into the draft. Its pictures cannot come back with
   *  it, so a text that points at them loses those references (and says so) instead of
   *  naming a picture the agent never received. */
  function recall(text: string) {
    const held = attachmentsRef.current.some((item) => item.type === 'image');
    const stripped = held
      ? { text, caret: text.length, removed: 0 }
      : stripImageReferences(text, [t('sessions.acpImagePrefix'), '图片', 'Image']);
    if (stripped.removed) {
      setNotices((current) => [...new Set([...current, t('sessions.acpHistoryImagesMissing')])]);
    }
    historyTextRef.current = stripped.text;
    setText(stripped.text, stripped.caret);
  }

  function allocateImageIndex(): number {
    const next = nextImageIndex(attachmentsRef.current, imageSeqRef.current);
    imageSeqRef.current = next;
    return next;
  }

  function insertImageRefs(indices: readonly number[]) {
    if (!indices.length) return;
    const labelPrefix = t('sessions.acpImagePrefix');
    const node = inputRef.current;
    let text = draftRef.current;
    const liveDomCaret = node && document.activeElement === node && node.value === text
      ? (node.selectionStart ?? caretRef.current)
      : caretRef.current;
    let pos = Math.max(0, Math.min(text.length, liveDomCaret));
    for (const index of indices) {
      const next = insertImageReference(text, pos, imageReferenceTag(index, labelPrefix));
      text = next.text;
      pos = next.caret;
    }
    setText(text, pos);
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
      // mentions from the draft so it never teleports into the loose references strip.
      let nextText = draftRef.current;
      let nextCaret = caretRef.current;
      const matching = draftReferences(nextText).filter((ref) => ref.path === item.path);
      for (let i = matching.length - 1; i >= 0; i -= 1) {
        const res = removeReference(nextText, matching[i]);
        nextText = res.text;
        nextCaret = res.caret;
      }
      if (nextText !== draftRef.current) setText(nextText, nextCaret);
    }
    resetImageSeqIfEmpty(remaining);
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
      setCaret(awaiting.text.length);
    }
    if (awaiting.items.length) {
      setAttachments((current) => {
        if (current.length) return current;
        if (record) record.restored = true;
        attachmentsRef.current = awaiting.items;
        imageSeqRef.current = Math.max(imageSeqRef.current, nextImageIndex(awaiting.items, 0) - 1);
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
      added.push({ id: nextAttachmentId(), type: 'file', name: baseName(path), path });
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
    const next: ComposerAttachment[] = [...attachmentsRef.current, { id: nextAttachmentId(), type: 'file', name: path, path, ...(fromMention ? { fromMention: true } : {}) }];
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

  /** Hands one prompt to the host. Once accepted, its images wait for the message the
   *  host publishes for it, and its turn is awaited (a failed one gives it back). */
  async function deliver(text: string, items: ComposerAttachment[]) {
    const before = turnEndIds();
    const users = userMessageIds(snapshotRef.current.timeline);
    const composedText = composePromptWithContexts(submittedImageText(text, items), items, { zh: isZh });
    await onSend(composedText, attachmentPayload(items));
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
    const text = rawText.trim();
    if (!text) return;
    if (!canSend || !live || hidden) {
      throw new Error(isZh ? '当前会话状态不可发送消息' : 'Cannot send in the current session state');
    }
    if (turnBusy) {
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
      try {
        const outgoing = await prepareQueuedPromptText(text);
        await changeAcpQueue(sessionId, {
          op: 'add',
          text: outgoing,
          attachments: [],
          labels: [],
          immediate: false,
        });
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
    const sentDraft = draft;
    let accepted = false;
    try {
      await deliver(text, items);
      accepted = true;
      const ids = new Set(items.map((item) => item.id));
      const remaining = attachmentsRef.current.filter((item) => !ids.has(item.id));
      attachmentsRef.current = remaining;
      setAttachments(remaining);
      setBrokenImages({});
      resetImageSeqIfEmpty(remaining);
      setNotices([]);
      setAnnouncement(now ? t('sessions.acpSendAnnounceNow') : t('sessions.acpSendAnnounceSent'));
      if (fromDraft) {
        if (draftRef.current === sentDraft) {
          draftRef.current = '';
          draftDirtyRef.current = false;
          clearAcpDraft(sessionId);
          setTextBlocks([]);
        }
        clearUnsavedAcpDraftAttachments(sessionId);
        setDraftAttachmentsReloadLost(false);
        setDraft((current) => (current === sentDraft ? '' : current));
      }
    } catch (value) {
      if (fromDraft) setError(errorText(value));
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
      && composePromptWithContexts(submittedImageText(record.text, record.items), record.items, { zh: isZh }).trim() === target.text.trim()
      ? record : null;
    // Attachments given back to the tray are sent only while they are still there:
    // one the user removed from it is not sent again, and that is no loss.
    const present = new Set(attachmentsRef.current.map((item) => item.id));
    const items = kept ? (kept.restored ? kept.items.filter((item) => present.has(item.id)) : kept.items) : [];
    // A removed image takes its [图片 N] reference out of the prompt too, the same way
    // removing it from the tray took it out of the draft.
    let text = kept ? kept.text : target.text.trim();
    if (kept?.restored) {
      const prefixes = [t('sessions.acpImagePrefix'), '图片', 'Image'];
      for (const item of kept.items) {
        if (item.type !== 'image' || item.index == null || present.has(item.id)) continue;
        text = removeImageReference(text, item.index, prefixes).text;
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
      }
      setNotices([]);
      if (draftRef.current.trim() === text.trim()) {
        draftRef.current = '';
        draftDirtyRef.current = false;
        clearAcpDraft(sessionId);
        clearUnsavedAcpDraftAttachments(sessionId);
        setDraftAttachmentsReloadLost(false);
        setDraft('');
        setCaret(0);
      }
    } catch (value) {
      // Not sent: the failed turn can still be retried with what it kept.
      if (retryRef.current === null) retryRef.current = record;
      setError(errorText(value));
    } finally {
      endAcpSend(sessionId);
    }
  }

  /** Queues a prompt with the tray's attachments while a turn runs; sent now, it goes
   *  first and the running turn is stopped. The host keeps the queue and sends its head
   *  when the turn ends; only what was queued leaves the input and tray. */
  async function enqueue(draftText: string, fromDraft: boolean, immediate: boolean) {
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
    const submittedText = composePromptWithContexts(submittedImageText(text, items), items, { zh: isZh });
    const imageItems = items.filter((item): item is Extract<ComposerAttachment, { type: 'image' }> => item.type === 'image');
    // Labels line up with the attachments `attachmentPayload` sends: pictures and files.
    const fileItems = items.filter((item) => item.type === 'image' || item.type === 'file');
    const fileCount = items.length - imageItems.length;
    const totalBytes = imageItems.reduce((sum, item) => sum + (item.size > 0 ? item.size : 0), 0);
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
    try {
      const outgoing = await prepareQueuedPromptText(submittedText);
      await changeAcpQueue(sessionId, {
        op: 'add', text: outgoing, attachments: attachmentPayload(items), labels: queuedLabels(fileItems), immediate,
      });
    } catch (value) {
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
    setNotices([]);
    setError('');
    setBlocked(null);
    setAnnouncement(immediate
      ? t('sessions.acpSendAnnounceNow')
      : t('sessions.acpSendAnnounceQueued', { count: queueOf(snapshotRef.current).items.length + 1 }));
    if (fromDraft) {
      if (draftRef.current === sentDraft) {
        draftRef.current = '';
        draftDirtyRef.current = false;
        clearAcpDraft(sessionId);
        clearUnsavedAcpDraftAttachments(sessionId);
        setDraftAttachmentsReloadLost(false);
        setTextBlocks([]);
        setCaret(0);
      }
      setDraft((current) => (current === sentDraft ? '' : current));
      historyIndex.current = null;
      historyTextRef.current = null;
    }
    if (immediate && live) onStop();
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
    onForceStop?.();
  }

  /** One change to the queue; a refusal is shown above the input. */
  function changeQueue(op: AcpQueueOp) {
    const run = async () => {
      if (op.op === 'update') {
        const prevEntry = queueOf(snapshotRef.current).items.find((item) => item.id === op.id);
        const prevTokens = new Set(prevEntry ? promptSecretTokens(prevEntry.text) : []);
        const hasNewSecret = promptSecretTokens(op.text).some((token) => !prevTokens.has(token));
        const nextText = hasNewSecret ? await prepareQueuedPromptText(op.text) : op.text;
        await changeAcpQueue(sessionId, { ...op, text: nextText });
        return;
      }
      await changeAcpQueue(sessionId, op);
    };
    void run().catch((value) => setError(errorText(value)));
  }

  /** A queued prompt goes back into the input (after any text already there). */
  async function editQueued(entry: QueuedPrompt) {
    let taken;
    try {
      taken = (await changeAcpQueue(sessionId, { op: 'remove', id: entry.id })).taken;
    } catch (value) {
      setError(errorText(value));
      return;
    }
    if (!taken) return;
    const current = draftRef.current;
    const text = current.trim() ? (taken.text ? `${current}\n${taken.text}` : current) : taken.text;
    const restored = composerAttachments(taken.attachments, taken.labels)
      .map((item) => item.type === 'image' ? withImageDataUrl(item) : item);
    if (restored.length) {
      const next = [...attachmentsRef.current, ...restored];
      attachmentsRef.current = next;
      setAttachments(next);
      imageSeqRef.current = Math.max(imageSeqRef.current, nextImageIndex(next, 0) - 1);
    }
    setDismissed(null);
    setError('');
    setBlocked(null);
    setText(text, text.length);
  }

  /** "Send now" on a queued prompt: it goes first, and a running or stopping turn is stopped (resending cancel). */
  function sendQueuedNow(entry: QueuedPrompt) {
    void changeAcpQueue(sessionId, { op: 'sendNow', id: entry.id }).then(() => {
      if (turnBusy && live) onStop();
    }).catch((value) => setError(errorText(value)));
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
      setCaret(text.length);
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
    const current = draftRef.current;
    setDismissed(null);
    setError('');
    setBlocked(null);
    if (prefix === '/') {
      if (current.startsWith('/')) {
        setText(current, Math.max(1, Math.min(current.length, caretRef.current || 1)));
        return;
      }
      setText(`/${current}`, 1);
      return;
    }
    const node = inputRef.current;
    const pos = Math.max(0, Math.min(current.length, node?.selectionStart ?? caretRef.current));
    const end = Math.max(pos, Math.min(current.length, node?.selectionEnd ?? pos));
    if (mentionQuery(current, pos)) {
      setText(current, pos);
      return;
    }
    const before = current.slice(0, pos);
    const after = current.slice(end);
    const inserted = before.length > 0 && !/\s$/.test(before) ? ' @' : '@';
    setText(`${before}${inserted}${after}`, before.length + inserted.length);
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

  /** Enter or the main button: sends when idle, queues while a turn runs; `now` (Ctrl/Cmd+Enter)
   *  stops the running turn and sends this prompt next. */
  function submit(now = false) {
    if (!canSend) return;
    if (imagesBusyNow()) {
      setBlocked('reading');
      return;
    }
    if (turnBusy) {
      void enqueue(draft.trim(), true, now);
      return;
    }
    void send(draft.trim(), true, now).catch(() => {});
  }

  useImperativeHandle(ref, () => ({
    addFiles: (files) => { void addFiles(files); },
    addPaths,
    submitText: async (text) => {
      if (canSend && turnBusy) { await enqueue(text.trim(), false, false); return; }
      await send(text.trim(), false);
    },
    submitPlainText,
    fillDraft,
    retry,
    quoteIntoDraft,
    triggerPrefix,
    openPromptPicker: () => { promptPickerRef.current?.open(); },
    draftText: () => expandedDraft(),
    focus: () => inputRef.current?.focus(),
  }));

  function choose(index: number) {
    if (slashOpen) {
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
        const next = insertMention(draft, mention.start, caret, option.path);
        const text = next.text.replace(/\s+$/, '');
        setDismissed(null);
        setText(`${text}`, text.length);
        return;
      }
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
        void native.getPrompt(targetContext, promptId, promptVersion).then((document) => {
          if (sessionIdRef.current !== capturedSessionId) return;
          // Insert raw prompt body preserving `{{cliora-secret:<uuid>}}` verbatim (never resolve secrets).
          if (document && typeof document.body === 'string' && document.body) {
            const insertAt = draftRef.current === cleaned.text ? cleaned.caret : undefined;
            insertPromptBody(document.body, insertAt);
            void native.recordPromptUsage(targetContext, document.id, null, true).catch(() => {});
          }
        }).catch((value) => {
          if (sessionIdRef.current !== capturedSessionId) return;
          setNotices((current) => [...new Set([...current, errorText(value)])]);
        });
      }
    }
  }

  function composing(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
    return event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229;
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
        setDismissed(slashOpen ? slashKey : mentionKey);
        return;
      }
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
      const index = historyIndex.current;
      const browsing = index != null && draft === historyTextRef.current;
      if (event.key === 'ArrowUp' && (draft === '' || browsing)) {
        event.preventDefault();
        const next = index == null || !browsing ? history.length - 1 : Math.max(0, index - 1);
        historyIndex.current = next;
        recall(history[next]);
        return;
      }
      if (event.key === 'ArrowDown' && browsing) {
        event.preventDefault();
        if (index! >= history.length - 1) { historyIndex.current = null; historyTextRef.current = ''; setText(''); return; }
        historyIndex.current = index! + 1;
        recall(history[index! + 1]);
      }
    }
  }

  const placeholder = composerPlaceholder({ commands: commands.length > 0, files: canListFiles, image: imageAllowed }, {
    base: t('sessions.acpPlaceholderBase'), command: t('sessions.acpPlaceholderCommand'), file: t('sessions.acpPlaceholderFile'), image: t('sessions.acpPlaceholderImage'),
    lead: t('sessions.acpPlaceholderLead'), separator: t('sessions.acpPlaceholderSeparator'),
  });
  const hasDraft = !!draft.trim() || attachments.length > 0;
  const sendable = canSend && !turnBusy && !sending && !imagesBusy && hasDraft;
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
    ? <button type="button" className={styles.button} data-variant="force-stop" disabled={busy} aria-label={t('sessions.acpForceStop')} title={t('sessions.acpForceStopHint')} onClick={forceStopTurn}><Icon name="square" size={12} />{t('sessions.acpForceStop')}</button>
    : <button type="button" className={styles.button} data-variant="stop" disabled={stopDisabled} aria-label={isStopping ? t('sessions.acpStopping') : t('sessions.acpStop')} title={t('sessions.acpStopHint')} onClick={stopTurn}><Icon name="square" size={12} />{isStopping ? t('sessions.acpStopping') : t('sessions.acpStop')}</button>;
  const sendHint = t('sessions.acpSendHint', { mod: modLabel });
  const declaredSettingCount = (snapshot.config?.options?.length ?? 0) > 0
    ? snapshot.config.options.filter((option) => option.type === 'boolean' || option.options.length > 0).length
    : Number((snapshot.config?.modes?.availableModes.length ?? 0) > 0)
      + Number((snapshot.config?.models?.availableModels.length ?? 0) > 0);
  const availableForSettings = composerWidth != null
    ? Math.max(0, composerWidth - rowMetrics.tools - rowMetrics.rightCore - 40)
    : null;
  const maxInlineBudget = inlineSettingBudget(composerWidth, compact);
  const inlineCount = Math.min(declaredSettingCount, maxInlineBudget);
  const settingsReserve = declaredSettingCount === 0
    ? 0
    : inlineCount * INLINE_PILL_WIDTH + (declaredSettingCount > inlineCount ? MORE_BUTTON_WIDTH : 0);
  const showKeyHint = !compact && live && hasDraft
    && availableForSettings != null
    && (availableForSettings - settingsReserve) >= 210;
  // The longer hint also names the key that interrupts the running turn, so it needs more room.
  const showStopKeyHint = availableForSettings != null && (availableForSettings - settingsReserve) >= 300;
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
  const trayPaths = new Set(attachments.flatMap((item) => (item.type === 'file' ? [item.path] : item.type === 'image' && item.source ? [item.source] : [])));
  const activeMentionStart = mentionOpen && mention ? mention.start : -1;
  const looseReferences = references.filter((reference) => !trayPaths.has(reference.path) && reference.start !== activeMentionStart);
  const suggestions = snapshot.suggestions ?? [];
  const suggestionsKey = useMemo(
    () => suggestions.map((item) => `${item.label}\0${item.prompt}`).join('\x01'),
    [suggestions],
  );
  // Reset suggestion dismissal when switching sessions or when a new turn clears suggestions,
  // so identical suggestions emitted after a later turn appear cleanly again.
  useEffect(() => {
    setDismissedSuggestionsKey('');
  }, [sessionId]);
  useEffect(() => {
    if (!suggestions.length) setDismissedSuggestionsKey('');
  }, [suggestions.length, sessionId]);
  const showSuggestions = live && canSend && !turnBusy && !sending && suggestions.length > 0 && dismissedSuggestionsKey !== suggestionsKey;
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

  const activeMention = !slashOpen && mentionOpen && mentionReady ? mentionRows[activeIndex] : undefined;
  const preview = activeMention ? mentionPreview(activeMention) : null;
  const mentionKindLabel = (kind: MentionOption['kind']): string => {
    switch (kind) {
      case 'directory': return isZh ? '目录' : 'Directory';
      case 'git_diff': return isZh ? 'Git 变更' : 'Git change';
      case 'terminal': return isZh ? '终端输出' : 'Terminal output';
      case 'prompt': return isZh ? 'Prompt 模板' : 'Prompt template';
      default: return isZh ? '文件' : 'File';
    }
  };

  const hasContextChips = attachments.length > 0 || textBlocks.length > 0 || reading.length > 0 || pendingImages.length > 0 || looseReferences.length > 0;
  const terminalCount = snapshot.terminals?.length ?? 0;
  const gitChangeCount = effectiveWorktree?.available ? effectiveWorktree.files.length : 0;

  return <div ref={rootRef} className={styles.composer} data-acp-composer="" data-drag={dragActive || undefined} hidden={hidden}>
    {menuOpen && <div className={`${styles.menu}${slashOpen ? '' : ` ${styles.menuMention}`}`} data-acp-menu={slashOpen ? 'commands' : canListFiles ? 'files' : 'context'}>
      <p className={styles.menuHead}>
        <Icon name={slashOpen ? 'command' : 'file'} size={12} />
        <span>{slashOpen ? t('sessions.acpCommandsLabel') : canListFiles ? t('sessions.acpFilesLabel') : (isZh ? '引用上下文' : 'Reference context')}</span>
        {!slashOpen && canListFiles && fileState.truncated && <span className={styles.menuNote}>{t('sessions.acpFilesTruncated')}</span>}
      </p>
      {!slashOpen && <div className={styles.menuTabsBar}><div className={styles.menuTabs} role="tablist" aria-label={isZh ? '引用类别' : 'Mention categories'} data-acp-mention-categories="">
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
      </div></div>}
      {slashOpen ? <div ref={menuListRef} id={listId} role="listbox" aria-label={t('sessions.acpCommandsLabel')} className={styles.menuList}>
        {slashMatches.map((command, index) => <div key={`${command.name}:${index}`} id={`${listId}-option-${index}`} role="option" aria-selected={index === activeIndex} className={styles.menuOption}
          onMouseDown={(event) => event.preventDefault()} onMouseMove={(event) => hoverSelect(index, event)} onClick={() => choose(index)}>
          <span className={styles.menuLabel}>/{highlightRuns(command.name, slash ?? '').map((run, key) => run.hit ? <mark key={key}>{run.text}</mark> : run.text)}</span>
          {command.description && <span className={styles.menuDetail} title={command.description}>{command.description}</span>}
          {command.hint && <span className={styles.menuHint}>{command.hint}</span>}
        </div>)}
        {!slashMatches.length && <p className={styles.menuEmpty} role="status" data-acp-commands-empty="">{t('sessions.acpCommandsEmpty')}</p>}
      </div> : <div className={styles.menuBody}><div ref={menuListRef} id={listId} role="listbox" aria-label={canListFiles ? t('sessions.acpFilesLabel') : (isZh ? '引用上下文' : 'Reference context')} aria-busy={(filesExpected && fileState.loading) || undefined} className={styles.menuList}>
        {mentionReady && mentionRows.map((option, index) => <div key={`${option.kind}:${option.sourceId ?? option.path}`} id={`${listId}-option-${index}`} role="option"
          aria-selected={index === activeIndex} aria-describedby={index === activeIndex && preview ? `${listId}-preview` : undefined}
          className={styles.menuOption} data-mention-kind={option.kind} data-mention-path={option.path}
          onMouseDown={(event) => event.preventDefault()} onMouseMove={(event) => hoverSelect(index, event)} onClick={() => choose(index)}>
          <Icon name={mentionOptionIcon(option.kind)} size={12} className={styles.menuGlyph} />
          <span className={`${styles.menuLabel} ${styles.menuPath}`}>{option.runs.map((run, key) => run.hit ? <mark key={key}>{run.text}</mark> : run.text)}</span>
          {option.detail && <span className={styles.menuDetail}>{option.detail}</span>}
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
              {filesExpected && fileState.truncated && <span>{t('sessions.acpFilesTruncated')}</span>}
              {filesExpected && <span className={styles.menuEmptyHint}>{t('sessions.acpFilesNarrow')}</span>}
            </p> : null}
      </div>
        {/* A fixed-size pane, so a long path or terminal output scrolls here instead of
            growing over the list or the input (ADR-7). */}
        {/* The active option names this pane as its description, so a screen reader reads the whole path or command. */}
        <div id={`${listId}-preview`} className={styles.menuPreview} data-acp-mention-preview="" aria-hidden={!preview || undefined}>
          {preview ? <>
            <p className={styles.menuPreviewKind}>
              <Icon name={mentionOptionIcon(preview.kind)} size={11} />
              <span>{mentionKindLabel(preview.kind)}</span>
            </p>
            <p className={styles.menuPreviewTitle} data-acp-mention-preview-title="">{preview.title}</p>
            {preview.meta.map((line) => <p key={line} className={styles.menuPreviewMeta}>{line}</p>)}
            {preview.lines.length > 0 && <pre className={styles.menuPreviewLines} data-acp-mention-preview-lines="">{preview.lines.join('\n')}</pre>}
          </> : <p className={styles.menuPreviewEmpty}>{t('sessions.acpMentionPreviewEmpty')}</p>}
        </div>
      </div>}
      <p className={styles.menuFoot} data-acp-menu-keys="" aria-hidden="true">{t('sessions.acpMenuKeys')}</p>
    </div>}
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
    {error && <p className={styles.error} role="alert">{error}</p>}
    {busyReason && live && <p className={styles.busyFeedback} role="status" data-acp-busy-hint={busyReason}>
      <Icon name="info" size={12} />
      <span>{busyReasonText}</span>
    </p>}
    {/* What the last submit did, for whoever cannot see it happen. */}
    <p className={styles.srOnly} role="status" aria-live="polite" data-acp-send-status="">{announcement}</p>
    {live && <AcpQueue
      queue={queue}
      onChange={changeQueue}
      onEdit={(entry) => void editQueued(entry)}
      onSendNow={sendQueuedNow}
      onResume={() => changeQueue({ op: 'resume' })}
      onClearAll={() => {
        for (const item of queue.items) changeQueue({ op: 'remove', id: item.id });
      }}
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
    {showSuggestions && <div className={styles.suggestionsBar} data-acp-suggestions="" role="region" aria-label={isZh ? '后续建议' : 'Follow-up suggestions'}>
      <span className={styles.suggestionsIcon} aria-hidden="true"><Icon name="sparkle" size={12} /></span>
      <div className={styles.suggestionsList}>
        {suggestions.map((item, idx) => <button
          key={`${idx}:${item.label}`}
          type="button"
          className={styles.suggestionChip}
          data-acp-suggestion-chip=""
          title={isZh ? `点击填入草稿 · ${modLabel}+点击直接发送\n${item.prompt}` : `Click to fill draft · ${modLabel}+Click to send\n${item.prompt}`}
          onClick={(event) => {
            if (event.ctrlKey || event.metaKey) {
              void submitPlainText(item.prompt).catch((value) => setError(errorText(value)));
            } else {
              fillDraft(item.prompt);
            }
          }}
        >
          <span>{item.label || item.prompt}</span>
        </button>)}
      </div>
      <button
        type="button"
        className={styles.suggestionsDismiss}
        data-acp-suggestions-dismiss=""
        aria-label={isZh ? '收起建议' : 'Dismiss suggestions'}
        title={isZh ? '收起建议' : 'Dismiss suggestions'}
        onClick={() => setDismissedSuggestionsKey(suggestionsKey)}
      >
        <Icon name="close" size={11} />
      </button>
    </div>}
    <div className={styles.composerCard} data-acp-composer-card="">
      {hasContextChips && <ul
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
                <span className={styles.trayIndexPill}>{indexLabel}</span>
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
          return <li key={item.type === 'file' && arrivedPaths.paths.has(item.path) ? `${item.id}:${arrivedPaths.seq}` : item.id} className={styles.trayItem} data-attachment={item.type} data-missing={item.missing || undefined}
            data-attachment-path={item.type === 'file' ? item.path : undefined}
            data-arrived={item.type === 'file' && arrivedPaths.paths.has(item.path) ? '' : undefined}
            title={item.missing ? t('sessions.acpDraftAttachmentMissing', { path: displayPath(item.path) }) : undefined}>
            <Icon name={item.missing ? 'alert' : 'file'} size={12} />
            <span className={styles.trayName} title={displayPath(item.path)}>{item.name}</span>
            {item.missing && <span className={styles.trayContextTag} data-acp-attachment-missing="">{t('sessions.acpDraftAttachmentMissingTag')}</span>}
            <button type="button" className={styles.trayRemove} aria-label={t('sessions.acpAttachmentRemove', { name: item.name })} title={t('sessions.acpAttachmentRemove', { name: item.name })} onClick={() => removeAttachment(item)}>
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
          <span className={styles.trayName} title={displayPath(reference.path)}>{displayPath(reference.path)}</span>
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
      <div className={styles.inputWrap} data-acp-input-wrap="" data-expanded={expandedInput || undefined}>
      {tallDraft && live && <button
        type="button"
        className={styles.inputExpandBtn}
        data-acp-composer-expand=""
        aria-pressed={expandedInput}
        aria-label={t(expandedInput ? 'sessions.acpComposerCollapse' : 'sessions.acpComposerExpand')}
        title={t(expandedInput ? 'sessions.acpComposerCollapse' : 'sessions.acpComposerExpand')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setExpandedInput((current) => !current)}
      >
        <Icon name={expandedInput ? 'minimize' : 'maximize'} size={11} />
      </button>}
      {tokens.length > 0 && <div ref={backdropRef} className={styles.inputBackdrop} aria-hidden="true" data-acp-draft-marks="">
        {(() => {
          const parts: ReactNode[] = [];
          let at = 0;
          for (const token of tokens) {
            if (token.start > at) parts.push(draft.slice(at, token.start));
            parts.push(<mark key={token.start} className={styles.draftMark} data-kind={token.kind}>{draft.slice(token.start, token.end)}</mark>);
            at = token.end;
          }
          // A trailing newline needs a character after it to take its line.
          parts.push(`${draft.slice(at)}\u200b`);
          return parts;
        })()}
      </div>}
      <textarea
        ref={inputRef}
        className={styles.input}
        aria-label={t('sessions.acpMessageLabel', { tool: toolName })}
        role={commands.length || live ? 'combobox' : undefined}
        aria-autocomplete={commands.length || live ? 'list' : undefined}
        aria-haspopup={commands.length || live ? 'listbox' : undefined}
        aria-expanded={commands.length || live ? menuOpen : undefined}
        aria-controls={menuOpen ? listId : undefined}
        aria-activedescendant={activeId}
        placeholder={!live ? t('sessions.acpEndedPlaceholder') : starting ? t('sessions.acpStartingComposerHint') : placeholder}
        value={draft}
        rows={1}
        disabled={!live}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onChange={(event) => {
          const nextValue = event.target.value;
          const nextPos = event.target.selectionStart ?? nextValue.length;
          draftRef.current = nextValue;
          caretRef.current = nextPos;
          setDraft(nextValue);
          setCaret(nextPos);
          // Bidirectional sync: deleting the last `@path` text for a mention-added file
          // also detaches that mention attachment (leaving manually dropped/uploaded files intact).
          if (attachmentsRef.current.some((item) => item.type === 'file' && item.fromMention)) {
            const remainingPaths = new Set(draftReferences(nextValue).map((ref) => ref.path));
            const filtered = attachmentsRef.current.filter((item) => !(item.type === 'file' && item.fromMention && !remainingPaths.has(item.path)));
            if (filtered.length !== attachmentsRef.current.length) {
              attachmentsRef.current = filtered;
              setAttachments(filtered);
            }
          }
          setDismissed(null);
          setError('');
          // The next keystroke ends what the last submit said.
          setAnnouncement('');
          if (blocked) setBlocked(null);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
        onScroll={syncBackdrop}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onBlur={() => {
          composingRef.current = false;
          // Leaving the input closes its menu; options keep focus on the input while clicked.
          if (menuOpen) setDismissed(slashOpen ? slashKey : mentionKey);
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
      <div className={styles.actions} data-acp-actions="">
        <div className={styles.actionsRow}>
          <div ref={toolsRef} className={styles.tools}>
            <div ref={toolIconsRef} className={styles.toolIcons}>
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
                  onPick={(prompt) => insertPromptBody(prompt.body)}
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
                style={addMenuStyle ?? undefined}
                data-acp-context-menu=""
                onKeyDown={handleAddMenuKeyDown}
              >
                {(isLocalSession || imageAllowed) && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-attach-image=""
                  data-acp-context-item="upload"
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
                    <span className={styles.contextMenuHint}>
                      {t(isLocalSession ? (imageAllowed ? 'sessions.acpContextUploadHint' : 'sessions.acpAttachFilePickHint') : 'sessions.acpAttachImageHint')}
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
                  disabled={Boolean(effectiveWorktree && !effectiveWorktree.available)}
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
                {promptContext && <button
                  type="button"
                  role="menuitem"
                  className={styles.contextMenuItem}
                  data-acp-context-item="prompts"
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
                    <span className={styles.contextMenuHint}>{t('sessions.acpInsertPromptHint')}</span>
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
            </div>
            <AcpSettings
              config={snapshot.config}
              compact={compact}
              containerWidth={composerWidth}
              availableWidth={availableForSettings}
              disabled={!live || snapshot.state === 'starting'}
              onSetMode={onSetMode}
              onSetConfig={onSetConfig}
              onError={setSettingError}
            />
          </div>
          <div className={styles.actionsRight}>
            <span ref={noticeSlotRef} className={styles.contextNoticeSlot} data-acp-context-slot="">{contextNotice}</span>
            <div ref={rightMetaRef} className={styles.actionsMeta}>
              <AcpTelemetryMeter snapshot={snapshot} live={live} compact={compact} inlineRate={rateFits} />
              <AcpGrantBadges grants={live ? snapshot.grants ?? [] : []} onRevoke={onRevokeGrants} />
            </div>
            {/* Said once, beside the button, while there is ample room on the action row. */}
            {showKeyHint && phase.action === 'send' && <span className={styles.keyHint} data-acp-key-hint="send" aria-hidden="true">
              <kbd>Enter</kbd> {t('sessions.acpKeySend')} · <kbd>Shift</kbd>+<kbd>Enter</kbd> {t('sessions.acpKeyNewline')}
            </span>}
            {showKeyHint && canSend && phase.action === 'stop' && <span className={styles.keyHint} data-acp-key-hint="queue" aria-hidden="true">
              <kbd>Enter</kbd> {t('sessions.acpKeyQueue')} · <kbd>{modLabel}</kbd>+<kbd>Enter</kbd> {t('sessions.acpKeySendNow')}
              {showStopKeyHint && <> · <kbd>Esc</kbd> {t('sessions.acpKeyStop')}</>}
            </span>}
            {/* The main control reads the one phase every surface words the same way (R21):
                Send when the session takes a prompt, Stop (or Queue, with Stop beside it)
                while it runs. Stop and Send are the same size and the same target, so
                neither has to be recognized by a small icon (R20). An ended conversation
                keeps this card only to hold what was typed: it offers nothing to press. */}
            {live && <span ref={primaryRef} className={styles.primary} data-acp-primary="" data-phase={phase.phase}>
              {phase.action === 'stop'
                ? hasDraft && canSend
                  ? <>
                      <button type="button" className={styles.button} data-variant="primary" data-acp-enqueue="" disabled={!!pendingEnqueue} aria-busy={(pendingEnqueue && !pendingEnqueue.immediate) || undefined} title={t('sessions.acpQueueHint', { mod: modLabel })} onClick={() => submit()}>{pendingEnqueue && !pendingEnqueue.immediate ? <><span className={styles.buttonSpinner} aria-hidden="true" />{t('sessions.acpQueueAdding')}</> : <><Icon name="plus" size={13} />{t('sessions.acpQueueAdd')}</>}</button>
                      {/* Clear labelled "Send now" action with explicit interrupt hint (R5: never an unlabeled play icon). */}
                      <button
                        type="button"
                        className={styles.button}
                        data-variant="secondary"
                        data-acp-send-now=""
                        disabled={!!pendingEnqueue}
                        aria-busy={(pendingEnqueue && pendingEnqueue.immediate) || undefined}
                        title={t('sessions.acpSendNowInterruptHint', { mod: modLabel })}
                        onClick={() => submit(true)}
                      >
                        {pendingEnqueue && pendingEnqueue.immediate
                          ? <><span className={styles.buttonSpinner} aria-hidden="true" /><span>{t('sessions.acpQueueSendingNow')}</span></>
                          : <><Icon name="arrowUp" size={12} /><span>{t('sessions.acpSendNowShort')}</span></>}
                      </button>
                      {stopButton}
                    </>
                  : stopButton
                : <button type="button" className={styles.button} data-variant="primary" disabled={phase.action !== 'send' || !sendable} aria-busy={sending || undefined} title={sendHint} onClick={() => submit()}>{sending ? <><span className={styles.buttonSpinner} aria-hidden="true" />{t('sessions.acpSending')}</> : <><Icon name="arrowUp" size={13} />{t('sessions.acpSend')}</>}</button>}
            </span>}
          </div>
        </div>
        {settingError && <p className={styles.settingsError} role="alert" data-acp-setting-error="">{settingError}</p>}
      </div>
    </div>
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
});
