import { createContext, useCallback, useSyncExternalStore } from 'react';
import type {
  AcpCheckpointList,
  AcpCheckpointSummary,
  AcpDiffChange,
  AcpWorktreeChange,
  AcpWorktreeFileDiff,
} from '../../../types/acp';
import { displayPath, visibleControls } from './acpView.ts';
import { estimateDiffStats, type ChangedFileEntry } from './changedFilesModel.ts';

/** Maximum number of line-level review comments retained per session (ADR-4). */
export const ACP_DIFF_COMMENTS_MAX = 64;
/** Maximum character length for a single review comment body (ADR-4). */
export const ACP_DIFF_COMMENT_BODY_MAX = 4_000;
/** Maximum character length for a single line's code excerpt (ADR-4). */
export const ACP_DIFF_COMMENT_EXCERPT_MAX = 240;
/** localStorage key persisting session-scoped line-level diff review comments (R6, ADR-6). */
export const ACP_DIFF_COMMENTS_STORAGE_KEY = 'cliora:acp-diff-comments';
/** Maximum number of sessions retained in localStorage using LRU eviction (R6, ADR-6). */
export const ACP_DIFF_COMMENTS_MAX_SESSIONS = 40;

/** localStorage key persisting Unified vs Split diff presentation preference (ADR-3). */
export const ACP_DIFF_VIEW_MODE_STORAGE_KEY = 'cliora.acp.diffViewMode';
/** Minimum diff container width (px) required to render Split side-by-side columns (ADR-3). */
export const ACP_DIFF_SPLIT_MIN_WIDTH = 560;

export type AcpDiffViewMode = 'unified' | 'split';
export type AcpFilesScope = 'turn' | 'all' | 'worktree';
export type AcpDiffCommentSide = 'old' | 'new';
export type AcpDiffCommentLineKind = 'add' | 'delete' | 'context';

export type AcpDiffComment = {
  id: string;
  path: string;
  side: AcpDiffCommentSide;
  line: number;
  lineKind: AcpDiffCommentLineKind;
  codeExcerpt: string;
  body: string;
  createdAt: number;
};

export type AcpDiffCommentInput = {
  path: string;
  side: AcpDiffCommentSide;
  line: number;
  lineKind: AcpDiffCommentLineKind;
  codeExcerpt: string;
  body: string;
};

export type AcpDiffCommentsContextValue = {
  sessionId: string;
  comments: readonly AcpDiffComment[];
  directory?: string;
  canSend?: boolean;
  addComment: (input: AcpDiffCommentInput) => AcpDiffComment | null;
  updateComment: (commentId: string, body: string) => AcpDiffComment | null;
  removeComment: (commentId: string) => boolean;
  clearComments: () => void;
  onInsertDraft?: (markdown: string) => boolean;
  onSendReview?: (markdown: string) => Promise<void> | void;
};

/**
 * Shared context allowing inline timeline `AcpDiff` cards, `AcpDiffDrawer`, and
 * `AcpInspector` to collaborate on the same session's line-level review comments.
 * When no provider is mounted, components fall back to the session-scoped in-memory
 * store keyed by `AcpSessionContext`.
 */
export const AcpDiffCommentsContext = createContext<AcpDiffCommentsContextValue | null>(null);

/* ==========================================================================
   Unified / Split View Mode Persistence & Responsive Fallback (R3)
   ========================================================================== */

let memoryViewMode: AcpDiffViewMode = 'unified';
const viewModeListeners = new Set<() => void>();

function storageHandle(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDiffViewMode(): AcpDiffViewMode {
  const storage = storageHandle();
  if (!storage) return memoryViewMode;
  try {
    const raw = storage.getItem(ACP_DIFF_VIEW_MODE_STORAGE_KEY);
    if (raw === 'split' || raw === 'unified') {
      memoryViewMode = raw;
      return raw;
    }
  } catch {
    // Ignore storage access restrictions and fall back to memory preference.
  }
  return memoryViewMode;
}

export function writeDiffViewMode(mode: AcpDiffViewMode): void {
  const normalized: AcpDiffViewMode = mode === 'split' ? 'split' : 'unified';
  memoryViewMode = normalized;
  const storage = storageHandle();
  if (storage) {
    try {
      storage.setItem(ACP_DIFF_VIEW_MODE_STORAGE_KEY, normalized);
    } catch {
      // Ignore quota / private-mode write failures; in-memory state stays updated.
    }
  }
  for (const listener of [...viewModeListeners]) listener();
}

export function subscribeDiffViewMode(listener: () => void): () => void {
  viewModeListeners.add(listener);
  return () => { viewModeListeners.delete(listener); };
}

/**
 * Resolves the effective Diff layout for the current container width.
 * When Split is preferred but the container is narrower than 560px, falls back to
 * Unified and flags `autoFallback: true` so the viewer can surface a subtle notice.
 */
export function resolveEffectiveDiffViewMode(
  preferred: AcpDiffViewMode,
  containerWidth: number | null,
): { mode: AcpDiffViewMode; autoFallback: boolean } {
  if (preferred !== 'split') {
    return { mode: 'unified', autoFallback: false };
  }
  if (containerWidth !== null && Number.isFinite(containerWidth) && containerWidth > 0 && containerWidth < ACP_DIFF_SPLIT_MIN_WIDTH) {
    return { mode: 'unified', autoFallback: true };
  }
  return { mode: 'split', autoFallback: false };
}

/* ==========================================================================
   Session-Scoped Line-Level Diff Comments Store (R4)
   ========================================================================== */

const EMPTY_COMMENTS: readonly AcpDiffComment[] = Object.freeze([]);
const commentsBySession = new Map<string, readonly AcpDiffComment[]>();
const commentListeners = new Set<() => void>();
const COMMENT_ID_RE = /^diff-comment-(\d+)$/;
let commentSeq = 0;
let hydratedStorage: Storage | null = null;

function notifyCommentListeners() {
  for (const listener of [...commentListeners]) listener();
}

function advanceCommentSeqFromId(id: string) {
  const match = COMMENT_ID_RE.exec(id);
  if (!match) return;
  const parsed = Number(match[1]);
  if (Number.isSafeInteger(parsed) && parsed > commentSeq) {
    commentSeq = parsed;
  }
}

function nextCommentId(existing: readonly AcpDiffComment[]): string {
  let candidate = `diff-comment-${++commentSeq}`;
  while (existing.some((item) => item.id === candidate)) {
    candidate = `diff-comment-${++commentSeq}`;
  }
  return candidate;
}

function sanitizeStoredComment(
  raw: unknown,
  seenIds: Set<string>,
): AcpDiffComment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.path !== 'string') return null;
  const path = record.path.trim();
  if (!path) return null;
  if (typeof record.line !== 'number' || !Number.isFinite(record.line) || record.line < 1) return null;
  if (typeof record.body !== 'string') return null;
  const body = sanitizeCommentBody(record.body);
  if (!body) return null;

  const side: AcpDiffCommentSide = record.side === 'old' ? 'old' : 'new';
  const lineKind: AcpDiffCommentLineKind = record.lineKind === 'add' || record.lineKind === 'delete'
    ? record.lineKind
    : 'context';
  const codeExcerpt = typeof record.codeExcerpt === 'string'
    ? sanitizeCommentExcerpt(record.codeExcerpt)
    : '';
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) && record.createdAt >= 0
    ? Math.floor(record.createdAt)
    : Date.now();

  let id = typeof record.id === 'string' ? record.id.trim() : '';
  if (id && !seenIds.has(id)) {
    advanceCommentSeqFromId(id);
  } else {
    do {
      id = `diff-comment-${++commentSeq}`;
    } while (seenIds.has(id));
  }
  seenIds.add(id);

  return {
    id,
    path,
    side,
    line: Math.floor(record.line),
    lineKind,
    codeExcerpt,
    body,
    createdAt,
  };
}

function trimSessionsToLruLimit() {
  while (commentsBySession.size > ACP_DIFF_COMMENTS_MAX_SESSIONS) {
    const oldest = commentsBySession.keys().next().value;
    if (oldest === undefined) break;
    commentsBySession.delete(oldest);
  }
}

function setSessionCommentsLru(sessionId: string, list: readonly AcpDiffComment[]) {
  if (commentsBySession.has(sessionId)) {
    commentsBySession.delete(sessionId);
  }
  if (list.length > 0) {
    commentsBySession.set(sessionId, Object.freeze(list.slice(0, ACP_DIFF_COMMENTS_MAX)));
    trimSessionsToLruLimit();
  }
}

function hydrateFromStorage(storage: Storage, replaceOnEmpty: boolean): void {
  let raw: string | null;
  try {
    raw = storage.getItem(ACP_DIFF_COMMENTS_STORAGE_KEY);
  } catch {
    hydratedStorage = storage;
    return;
  }

  hydratedStorage = storage;
  if (!raw) {
    if (replaceOnEmpty) commentsBySession.clear();
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (replaceOnEmpty) commentsBySession.clear();
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (replaceOnEmpty) commentsBySession.clear();
    return;
  }

  const seenIds = new Set<string>();
  const restored = new Map<string, readonly AcpDiffComment[]>();
  for (const [rawSessionId, rawList] of Object.entries(parsed as Record<string, unknown>)) {
    const sessionId = rawSessionId.trim();
    if (!sessionId || !Array.isArray(rawList)) continue;
    const clean: AcpDiffComment[] = [];
    for (const entry of rawList) {
      if (clean.length >= ACP_DIFF_COMMENTS_MAX) break;
      const item = sanitizeStoredComment(entry, seenIds);
      if (item) clean.push(item);
    }
    if (clean.length > 0) {
      restored.set(sessionId, Object.freeze(clean));
    }
  }

  while (restored.size > ACP_DIFF_COMMENTS_MAX_SESSIONS) {
    const oldest = restored.keys().next().value;
    if (oldest === undefined) break;
    restored.delete(oldest);
  }

  commentsBySession.clear();
  for (const [sessionId, list] of restored.entries()) {
    commentsBySession.set(sessionId, list);
  }
}

function ensureHydrated(): void {
  const storage = storageHandle();
  if (!storage || storage === hydratedStorage) return;
  const switchingStorage = hydratedStorage !== null;
  hydrateFromStorage(storage, switchingStorage);
}

function persistComments(): void {
  trimSessionsToLruLimit();
  const storage = storageHandle();
  if (!storage) return;
  try {
    if (commentsBySession.size === 0) {
      storage.removeItem(ACP_DIFF_COMMENTS_STORAGE_KEY);
      return;
    }
    const payload: Record<string, readonly AcpDiffComment[]> = {};
    for (const [sessionId, list] of commentsBySession.entries()) {
      if (list.length > 0) payload[sessionId] = list;
    }
    if (Object.keys(payload).length === 0) {
      storage.removeItem(ACP_DIFF_COMMENTS_STORAGE_KEY);
    } else {
      storage.setItem(ACP_DIFF_COMMENTS_STORAGE_KEY, JSON.stringify(payload));
    }
  } catch {
    // Quota exceeded or restricted storage: stay functional in memory silently.
  }
}

/**
 * Forces a fresh hydration from `localStorage` when available (e.g. after external storage
 * mutation or reload simulation in tests) and notifies subscribers.
 */
export function reloadDiffCommentsFromStorage(): void {
  const storage = storageHandle();
  if (!storage) return;
  hydratedStorage = null;
  hydrateFromStorage(storage, true);
  notifyCommentListeners();
}

/**
 * Cleans a code line excerpt for display and Markdown export: converts control
 * characters to visible symbols, collapses line breaks to single spaces, clips
 * to 240 chars, and strictly preserves `{{cliora-secret:...}}` placeholders verbatim.
 */
export function sanitizeCommentExcerpt(text: string): string {
  const cleaned = visibleControls(text).replace(/[\r\n]+/g, ' ').trimEnd();
  if (cleaned.length <= ACP_DIFF_COMMENT_EXCERPT_MAX) return cleaned;
  return `${cleaned.slice(0, ACP_DIFF_COMMENT_EXCERPT_MAX - 1)}…`;
}

/**
 * Cleans user-authored review comment text: normalizes CRLF, trims outer whitespace,
 * strips dangerous control characters via `visibleControls`, clips to 4,000 chars,
 * and strictly preserves `{{cliora-secret:...}}` placeholders verbatim.
 */
export function sanitizeCommentBody(text: string): string {
  const normalized = visibleControls(text.replace(/\r\n?/g, '\n')).trim();
  if (!normalized) return '';
  if (normalized.length <= ACP_DIFF_COMMENT_BODY_MAX) return normalized;
  return normalized.slice(0, ACP_DIFF_COMMENT_BODY_MAX);
}

export function subscribeDiffComments(listener: () => void): () => void {
  commentListeners.add(listener);
  return () => { commentListeners.delete(listener); };
}

export function readDiffComments(sessionId: string): readonly AcpDiffComment[] {
  const key = sessionId.trim();
  if (!key) return EMPTY_COMMENTS;
  ensureHydrated();
  return commentsBySession.get(key) ?? EMPTY_COMMENTS;
}

export function addDiffComment(sessionId: string, input: AcpDiffCommentInput): AcpDiffComment | null {
  const key = sessionId.trim();
  const path = input.path.trim();
  if (!key || !path) return null;
  if (!Number.isFinite(input.line) || input.line < 1) return null;

  ensureHydrated();
  const existing = commentsBySession.get(key) ?? EMPTY_COMMENTS;
  if (existing.length >= ACP_DIFF_COMMENTS_MAX) return null;

  const body = sanitizeCommentBody(input.body);
  if (!body) return null;

  const comment: AcpDiffComment = {
    id: nextCommentId(existing),
    path,
    side: input.side === 'old' ? 'old' : 'new',
    line: Math.floor(input.line),
    lineKind: input.lineKind === 'add' || input.lineKind === 'delete' ? input.lineKind : 'context',
    codeExcerpt: sanitizeCommentExcerpt(input.codeExcerpt),
    body,
    createdAt: Date.now(),
  };

  setSessionCommentsLru(key, [...existing, comment]);
  persistComments();
  notifyCommentListeners();
  return comment;
}

export function updateDiffComment(
  sessionId: string,
  commentId: string,
  body: string,
): AcpDiffComment | null {
  const key = sessionId.trim();
  if (!key || !commentId) return null;
  ensureHydrated();
  const existing = commentsBySession.get(key);
  if (!existing?.length) return null;

  const nextBody = sanitizeCommentBody(body);
  if (!nextBody) return null;

  const index = existing.findIndex((item) => item.id === commentId);
  if (index < 0) return null;

  const updated: AcpDiffComment = {
    ...existing[index],
    body: nextBody,
  };
  const next = existing.slice();
  next[index] = updated;
  setSessionCommentsLru(key, next);
  persistComments();
  notifyCommentListeners();
  return updated;
}

export function removeDiffComment(sessionId: string, commentId: string): boolean {
  const key = sessionId.trim();
  if (!key || !commentId) return false;
  ensureHydrated();
  const existing = commentsBySession.get(key);
  if (!existing?.length) return false;

  const next = existing.filter((item) => item.id !== commentId);
  if (next.length === existing.length) return false;

  if (next.length > 0) setSessionCommentsLru(key, next);
  else commentsBySession.delete(key);
  persistComments();
  notifyCommentListeners();
  return true;
}

export function clearDiffComments(sessionId: string): void {
  const key = sessionId.trim();
  if (!key) return;
  ensureHydrated();
  if (!commentsBySession.has(key)) return;
  commentsBySession.delete(key);
  persistComments();
  notifyCommentListeners();
}

export function remapDiffComments(fromSessionId: string, toSessionId: string): void {
  const from = fromSessionId.trim();
  const to = toSessionId.trim();
  if (!from || !to || from === to) return;
  ensureHydrated();
  const existing = commentsBySession.get(from);
  if (!existing?.length) return;
  commentsBySession.delete(from);
  const target = commentsBySession.get(to) ?? EMPTY_COMMENTS;
  const merged = [...target, ...existing].slice(0, ACP_DIFF_COMMENTS_MAX);
  setSessionCommentsLru(to, merged);
  persistComments();
  notifyCommentListeners();
}

/** React hook subscribing to the session-scoped diff comments store. */
export function useSessionDiffComments(sessionId: string): readonly AcpDiffComment[] {
  const getSnapshot = useCallback(() => readDiffComments(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeDiffComments, getSnapshot, getSnapshot);
}

/* ==========================================================================
   Path Normalization & Structured Markdown Review Formatter (R4)
   ========================================================================== */

export function normalizeReviewPath(path: string, directory?: string | null): string {
  const shown = displayPath(directory, path);
  return shown.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

export function commentsForPath(
  comments: readonly AcpDiffComment[],
  path: string,
  directory?: string | null,
): AcpDiffComment[] {
  if (!comments.length || !path) return [];
  const targetNorm = normalizeReviewPath(path, directory);
  return comments.filter((comment) => (
    comment.path === path || normalizeReviewPath(comment.path, directory) === targetNorm
  ));
}

export function countCommentsByPath(
  comments: readonly AcpDiffComment[],
  directory?: string | null,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const comment of comments) {
    const norm = normalizeReviewPath(comment.path, directory);
    counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  return counts;
}

function wrapInlineCode(text: string): string {
  let maxTicks = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') || text.endsWith(' ');
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function lineKindDescriptor(kind: AcpDiffCommentLineKind, side: AcpDiffCommentSide): { label: string; prefix: string } {
  if (kind === 'add') return { label: 'added', prefix: '+' };
  if (kind === 'delete') return { label: 'deleted', prefix: '-' };
  return { label: side === 'old' ? 'context (old)' : 'context', prefix: ' ' };
}

/**
 * Formats accumulated line-level diff review comments into structured Markdown
 * suitable for pasting into the composer draft or submitting as plain text (ADR-4).
 * Strictly preserves `{{cliora-secret:<uuid>}}` placeholders without resolution.
 */
export function formatDiffReviewComments(
  comments: readonly AcpDiffComment[],
  directory?: string | null,
): string {
  if (!comments.length) return '';

  const total = comments.length;
  const lines: string[] = [
    `## Diff Review (${total} ${total === 1 ? 'comment' : 'comments'})`,
    '',
  ];

  comments.forEach((comment, index) => {
    const relPath = normalizeReviewPath(comment.path, directory);
    const { label, prefix } = lineKindDescriptor(comment.lineKind, comment.side);
    const location = comment.side === 'old' && comment.lineKind !== 'delete'
      ? `old L${comment.line}`
      : `L${comment.line}`;
    lines.push(`${index + 1}. ${wrapInlineCode(relPath)} (${location}, ${label})`);

    const excerpt = sanitizeCommentExcerpt(comment.codeExcerpt);
    if (excerpt.trim()) {
      lines.push(`   > ${wrapInlineCode(`${prefix} ${excerpt}`)}`);
    }

    const body = sanitizeCommentBody(comment.body);
    for (const bodyLine of body.split('\n')) {
      lines.push(bodyLine ? `   ${bodyLine}` : '');
    }
    lines.push('');
  });

  return `${lines.join('\n').trimEnd()}\n`;
}

/* ==========================================================================
   Worktree Changes & Checkpoint Mapping Helpers (R3, R5)
   ========================================================================== */

/**
 * One-letter status shown next to the colored dot of a changed file (ADR-8):
 * A added, M modified, D deleted, R renamed, C copied, B binary, P partial patch,
 * and `?` for a file Git does not track yet.
 */
export function diffChangeLetter(change: AcpDiffChange, untracked = false): string {
  if (untracked) return '?';
  switch (change) {
    case 'add': return 'A';
    case 'delete': return 'D';
    case 'rename': return 'R';
    case 'copy': return 'C';
    case 'binary': return 'B';
    case 'patch': return 'P';
    default: return 'M';
  }
}

/** Paths Git reports as untracked, so the file list can mark them with `?` (ADR-8). */
export function untrackedWorktreePaths(changes: readonly AcpWorktreeChange[] | null | undefined): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const item of changes ?? []) {
    if (item.status === 'untracked') paths.add(item.path);
  }
  return paths;
}

function mapWorktreeStatusToDiffChange(status: AcpWorktreeChange['status']): AcpDiffChange {
  if (status === 'untracked') return 'add';
  return status;
}

/**
 * Converts backend `AcpWorktreeChange[]` + lazily loaded `AcpWorktreeFileDiff` map
 * into `ChangedFileEntry[]` compatible with `AcpInspector` and `AcpDiffDrawer`.
 */
export function worktreeChangesToEntries(
  changes: readonly AcpWorktreeChange[],
  loadedDiffs?: Readonly<Record<string, AcpWorktreeFileDiff>>,
): ChangedFileEntry[] {
  return changes.map((item) => {
    const loaded = loadedDiffs?.[item.path];
    const baseChange = mapWorktreeStatusToDiffChange(item.status);
    if (loaded) {
      const change: AcpDiffChange = loaded.isBinary ? 'binary' : loaded.change;
      const stats = estimateDiffStats(loaded.oldText, loaded.newText, {
        isBinary: loaded.isBinary,
        change,
      });
      const added = item.additions ?? stats.added;
      const removed = item.deletions ?? stats.removed;
      return {
        path: item.path,
        stepIds: [],
        stepId: 'worktree',
        lastStepId: 'worktree',
        count: 1,
        hasDiff: true,
        change,
        oldPath: loaded.oldPath ?? item.oldPath,
        isBinary: loaded.isBinary,
        truncated: loaded.truncated,
        partial: false,
        diffs: [
          {
            stepId: 'worktree',
            stepTitle: 'Git Worktree',
            path: loaded.path,
            oldText: loaded.oldText,
            newText: loaded.newText,
            truncated: loaded.truncated,
            change,
            oldPath: loaded.oldPath ?? item.oldPath,
            isBinary: loaded.isBinary,
            partial: false,
            added,
            removed,
          },
        ],
        added,
        removed,
        summaries: [],
      };
    }

    return {
      path: item.path,
      stepIds: [],
      stepId: 'worktree',
      lastStepId: 'worktree',
      count: 1,
      hasDiff: false,
      change: baseChange,
      oldPath: item.oldPath,
      isBinary: false,
      truncated: false,
      partial: false,
      diffs: [],
      added: item.additions ?? 0,
      removed: item.deletions ?? 0,
      summaries: [],
    };
  });
}

export type ResolvedFileCheckpoint = {
  checkpoint: AcpCheckpointSummary;
  /** Exact repo-relative path matched in `checkpoint.paths`, or normalized relative path without leading `./`. */
  revertPath: string;
};

function directorySuffixSegments(directory: string | null | undefined): string[] {
  if (!directory) return [];
  return directory.replace(/\\/g, '/').split('/').filter(Boolean);
}

function decodeAbsolutePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      const url = new URL(trimmed);
      if (url.host) return null;
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
      return decoded;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return trimmed;
  }
  return null;
}

function matchCandidateScore(
  candidateNorm: string,
  targetNorm: string,
  dirParts: readonly string[],
): number {
  if (candidateNorm === targetNorm) return 1000;
  const suffix = `/${targetNorm}`;
  if (!candidateNorm.endsWith(suffix)) return 0;
  // Suffix matching is ONLY valid when the entire repo-relative prefix ahead of `targetNorm`
  // equals the trailing segments of the session directory in exact order
  // (e.g. directory `/repo/packages/app` + `src/b.ts` -> `packages/app/src/b.ts`).
  const prefix = candidateNorm.slice(0, candidateNorm.length - suffix.length);
  const prefixParts = prefix.split('/').filter(Boolean);
  if (!prefixParts.length || dirParts.length < prefixParts.length) return 0;
  const offset = dirParts.length - prefixParts.length;
  for (let i = 0; i < prefixParts.length; i += 1) {
    if (dirParts[offset + i] !== prefixParts[i]) return 0;
  }
  return 1 + prefixParts.length;
}

/**
 * Resolves the most recent checkpoint relevant to a single file path along with
 * the exact path expected by `acp_preview_revert` / `acp_revert_checkpoint`.
 * Matches exact or verified repo-root-to-session-dir prefixed entries in
 * `checkpoint.paths`; when unmatched, preserves decoded absolute paths (so
 * backend `plan_revert` can canonicalize subdirectory paths) and strips leading
 * `./` from relative inputs (ADR-5).
 */
export function resolveCheckpointForFile(
  checkpoints: AcpCheckpointList | null | undefined,
  path: string,
  directory?: string | null,
): ResolvedFileCheckpoint | null {
  if (!checkpoints?.available || !checkpoints.items.length || !path) return null;
  const targetNorm = normalizeReviewPath(path, directory);
  if (!targetNorm) return null;
  const dirParts = directorySuffixSegments(directory);

  for (let index = checkpoints.items.length - 1; index >= 0; index -= 1) {
    const item = checkpoints.items[index];
    let bestPath: string | null = null;
    let bestScore = 0;
    for (const candidate of item.paths) {
      const candidateNorm = candidate.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
      const score = matchCandidateScore(candidateNorm, targetNorm, dirParts);
      if (score > bestScore) {
        bestScore = score;
        bestPath = candidateNorm;
      }
    }
    if (bestPath) {
      return { checkpoint: item, revertPath: bestPath };
    }
  }

  const latest = checkpoints.items[checkpoints.items.length - 1];
  if (!latest) return null;
  const absoluteFallback = decodeAbsolutePath(path);
  return { checkpoint: latest, revertPath: absoluteFallback ?? targetNorm };
}

/**
 * Finds the most recent checkpoint relevant to a single file path so Changed Files
 * rows and the Diff Drawer can offer a one-click single-file revert preview (ADR-5).
 */
export function findCheckpointForFile(
  checkpoints: AcpCheckpointList | null | undefined,
  path: string,
  directory?: string | null,
): AcpCheckpointSummary | null {
  return resolveCheckpointForFile(checkpoints, path, directory)?.checkpoint ?? null;
}
