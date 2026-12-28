import type { AcpSessionSnapshot } from '../../../types/acp';
import { createContext, useCallback, useSyncExternalStore } from 'react';
import { displayPath, visibleControls } from './acpView.ts';

/**
 * Line-level review comments on diffs (ADR-5). Comments are plain local notes:
 * they never touch the files, never leave the device on their own, and are
 * turned into one Markdown block the user puts into the composer draft and
 * sends themselves. They live in localStorage, bounded per session and LRU
 * across sessions, and are not part of export or sync.
 */

/** Maximum number of line-level review comments retained per session. */
export const ACP_DIFF_COMMENTS_MAX = 64;
/** Maximum character length for a single review comment body. */
export const ACP_DIFF_COMMENT_BODY_MAX = 4_000;
/** Maximum character length for a single line's code excerpt. */
export const ACP_DIFF_COMMENT_EXCERPT_MAX = 240;
/** localStorage key persisting session-scoped line-level diff review comments. */
export const ACP_DIFF_COMMENTS_STORAGE_KEY = 'cliora:acp-diff-comments';
/** Maximum number of sessions retained in localStorage using LRU eviction. */
export const ACP_DIFF_COMMENTS_MAX_SESSIONS = 40;

export type AcpDiffCommentSide = 'old' | 'new';
export type AcpDiffCommentLineKind = 'add' | 'delete' | 'context';

export type AcpDiffComment = {
  id: string;
  scope?: 'turn' | 'all' | 'worktree';
  path: string;
  side: AcpDiffCommentSide;
  line: number;
  lineKind: AcpDiffCommentLineKind;
  codeExcerpt: string;
  body: string;
  createdAt: number;
  /** The latest diff lacks a unique anchor for this note. */
  stale?: boolean;
  delivery?: 'draft' | 'queued' | 'failed' | 'unknown' | 'sent';
  /** Last user message before enqueue, so an older copy cannot confirm a retry. */
  afterMessage?: string;
  /** Only a host acknowledgement or a new user message confirms delivery. */
  sentAt?: number | null;
};

export type AcpDiffCommentInput = {
  scope?: AcpDiffComment['scope'];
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
  addComment: (input: AcpDiffCommentInput) => AcpDiffComment | null;
  updateComment: (commentId: string, body: string) => AcpDiffComment | null;
  removeComment: (commentId: string) => boolean;
  clearComments: () => void;
  /** Puts the Markdown into the composer draft without sending; true when it landed. */
  onInsertDraft?: (markdown: string) => boolean;
  checkReview?: (markdown: string) => Promise<boolean>;
};

/**
 * Shared by the Diff drawer and its `AcpDiff` views so a session's comments,
 * their count and the "send all" action stay consistent. Without a provider
 * no comment controls are shown.
 */
export const AcpDiffCommentsContext = createContext<AcpDiffCommentsContextValue | null>(null);

function storageHandle(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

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
  if (Number.isSafeInteger(parsed) && parsed > commentSeq) commentSeq = parsed;
}

function nextCommentId(existing: readonly AcpDiffComment[]): string {
  let candidate = `diff-comment-${++commentSeq}`;
  while (existing.some((item) => item.id === candidate)) candidate = `diff-comment-${++commentSeq}`;
  return candidate;
}

function sanitizeStoredComment(raw: unknown, seenIds: Set<string>): AcpDiffComment | null {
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
  const codeExcerpt = typeof record.codeExcerpt === 'string' ? sanitizeCommentExcerpt(record.codeExcerpt) : '';
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) && record.createdAt >= 0
    ? Math.floor(record.createdAt)
    : Date.now();
  const sentAt = typeof record.sentAt === 'number' && Number.isFinite(record.sentAt) && record.sentAt >= 0
    ? Math.floor(record.sentAt)
    : null;

  let id = typeof record.id === 'string' ? record.id.trim() : '';
  if (id && !seenIds.has(id)) {
    advanceCommentSeqFromId(id);
  } else {
    do {
      id = `diff-comment-${++commentSeq}`;
    } while (seenIds.has(id));
  }
  seenIds.add(id);

  return { id, path, side, line: Math.floor(record.line), lineKind, codeExcerpt, body, createdAt,
    ...(record.scope === 'turn' || record.scope === 'all' || record.scope === 'worktree' ? { scope: record.scope } : {}),
    stale: record.stale === true || undefined,
    // Earlier builds used sentAt for insertion into a draft. Treat this as unverified.
    sentAt: record.delivery === 'sent' ? sentAt : null,
    delivery: record.delivery === 'sent' && sentAt ? 'sent'
      : record.delivery === 'queued' || record.delivery === 'draft' || record.delivery === 'failed'
        ? record.delivery : sentAt || record.delivery === 'unknown' ? 'unknown' : undefined,
    afterMessage: typeof record.afterMessage === 'string' ? record.afterMessage : undefined,
  };
}

function trimSessionsToLruLimit() {
  while (commentsBySession.size > ACP_DIFF_COMMENTS_MAX_SESSIONS) {
    const oldest = commentsBySession.keys().next().value;
    if (oldest === undefined) break;
    commentsBySession.delete(oldest);
  }
}

/** Stores a session's list and makes it the most recently used one. */
function setSessionCommentsLru(sessionId: string, list: readonly AcpDiffComment[]) {
  commentsBySession.delete(sessionId);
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
    if (clean.length > 0) restored.set(sessionId, Object.freeze(clean));
  }
  while (restored.size > ACP_DIFF_COMMENTS_MAX_SESSIONS) {
    const oldest = restored.keys().next().value;
    if (oldest === undefined) break;
    restored.delete(oldest);
  }
  commentsBySession.clear();
  for (const [sessionId, list] of restored.entries()) commentsBySession.set(sessionId, list);
}

function ensureHydrated(): void {
  const storage = storageHandle();
  if (!storage || storage === hydratedStorage) return;
  hydrateFromStorage(storage, hydratedStorage !== null);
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
    storage.setItem(ACP_DIFF_COMMENTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(commentsBySession)));
  } catch {
    // Quota exceeded or restricted storage: stay functional in memory.
  }
}

function commit(sessionId: string, list: readonly AcpDiffComment[]) {
  setSessionCommentsLru(sessionId, list);
  persistComments();
  notifyCommentListeners();
}

/** Re-reads the stored comments (a reload, or a test changing localStorage directly). */
export function reloadDiffCommentsFromStorage(): void {
  const storage = storageHandle();
  if (!storage) return;
  hydratedStorage = null;
  hydrateFromStorage(storage, true);
  notifyCommentListeners();
}

/**
 * Cleans a code line excerpt: control characters become visible symbols, line
 * breaks collapse to spaces, and it is clipped to 240 chars. Secret
 * placeholders (`{{cliora-secret:...}}`) stay verbatim and are never resolved.
 */
export function sanitizeCommentExcerpt(text: string): string {
  const cleaned = visibleControls(text).replace(/[\r\n]+/g, ' ').trimEnd();
  if (cleaned.length <= ACP_DIFF_COMMENT_EXCERPT_MAX) return cleaned;
  return `${cleaned.slice(0, ACP_DIFF_COMMENT_EXCERPT_MAX - 1)}…`;
}

/**
 * Cleans a comment body: CRLF normalized, outer whitespace trimmed, control
 * characters made visible, clipped to 4,000 chars; secret placeholders verbatim.
 */
export function sanitizeCommentBody(text: string): string {
  const normalized = visibleControls(text.replace(/\r\n?/g, '\n')).trim();
  if (!normalized) return '';
  return normalized.length <= ACP_DIFF_COMMENT_BODY_MAX ? normalized : normalized.slice(0, ACP_DIFF_COMMENT_BODY_MAX);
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
    ...(input.scope ? { scope: input.scope } : {}),
    path,
    side: input.side === 'old' ? 'old' : 'new',
    line: Math.floor(input.line),
    lineKind: input.lineKind === 'add' || input.lineKind === 'delete' ? input.lineKind : 'context',
    codeExcerpt: sanitizeCommentExcerpt(input.codeExcerpt),
    body,
    createdAt: Date.now(),
    sentAt: null,
  };
  commit(key, [...existing, comment]);
  return comment;
}

/** Replaces a comment's text; an edited comment counts as unsent again. */
export function updateDiffComment(sessionId: string, commentId: string, body: string): AcpDiffComment | null {
  const key = sessionId.trim();
  if (!key || !commentId) return null;
  ensureHydrated();
  const existing = commentsBySession.get(key);
  if (!existing?.length) return null;
  const nextBody = sanitizeCommentBody(body);
  if (!nextBody) return null;
  const index = existing.findIndex((item) => item.id === commentId);
  if (index < 0) return null;
  const updated: AcpDiffComment = { ...existing[index], body: nextBody, sentAt: null, delivery: undefined, afterMessage: undefined };
  const next = existing.slice();
  next[index] = updated;
  commit(key, next);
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
  commit(key, next);
  return true;
}

type Delivery = NonNullable<AcpDiffComment['delivery']>;
type ReviewSnapshot = Pick<AcpSessionSnapshot, 'timeline' | 'directory' | 'queue' | 'foreground'>;

export function reviewStatus(delivery: Delivery, zh: boolean): string {
  return (zh
    ? { draft: '已加入草稿', queued: '已排队', sent: '已发送', failed: '发送失败', unknown: '结果未知，请核对对话' }
    : { draft: 'Added to draft', queued: 'Queued', sent: 'Sent', failed: 'Send failed', unknown: 'Delivery unknown, check the chat' }
  )[delivery];
}

function matchesReview(text: string, comment: AcpDiffComment, dir?: string | null) {
  if (!text.includes('## Diff Review (')) return false;
  const block = formatDiffReviewComments([comment], dir).split('\n').slice(2).join('\n').trimEnd().slice(3);
  return text.split(/\n\d+\. /).some((part) => part === block || part.startsWith(block + '\n'));
}

/** A missing, edited or relocated entry invalidates the old generated block,
 * even when it has stopped matching every currently saved line number. */
export function draftReviewNotes(id: string, text: string, directory?: string | null): AcpDiffComment[] | null {
  const headers = [...text.matchAll(/## Diff Review \((\d+) comments?\)(?=\r?\n)/g)];
  if (!headers.length) return [];
  if (headers.length !== 1) return null;
  const notes = readDiffComments(id).filter(note => matchesReview(text, note, directory));
  if (!notes.length || notes.length !== Number(headers[0][1]) || notes.some(note => note.stale)) return null;
  const block = formatDiffReviewComments(notes, directory).trimEnd();
  return text.includes(block) ? notes : null;
}

export function hasStaleReview(id: string, text: string, directory?: string | null): boolean {
  return draftReviewNotes(id, text, directory) === null;
}

export function reviewReceipt(id: string, text: string, snapshot: ReviewSnapshot) {
  const pending = text.includes('## Diff Review (')
    ? readDiffComments(id).filter((note) => matchesReview(text, note, snapshot.directory)) : [];
  const afterMessage = pending.length
    ? snapshot.timeline.slice().reverse().find((item) => item.kind === 'message' && item.role === 'user')?.id ?? '' : '';
  return (delivery: Delivery) => {
    if (!pending.length) return;
    const current = readDiffComments(id);
    const next = current.map((note) => pending.some((item) => item.id === note.id && item.body === note.body)
      ? { ...note, delivery, afterMessage, sentAt: delivery === 'sent' ? Date.now() : null }
      : note);
    if (next.some((note, i) => note !== current[i])) commit(id, next);
  };
}

/** Queue disappearance alone could mean removal, an edit or a disconnected host. */
export function reconcileReviewQueue(id: string, snapshot: ReviewSnapshot) {
  const notes = readDiffComments(id);
  if (!notes.some((item) => item.delivery === 'queued' || item.delivery === 'unknown')) return;
  const next = notes.map((item): AcpDiffComment => {
    if (item.delivery !== 'queued' && item.delivery !== 'unknown') return item;
    if (item.afterMessage == null) return item;
    const insertion = snapshot.foreground?.insertion;
    const queued = snapshot.queue?.items.some((entry) => matchesReview(entry.text, item, snapshot.directory));
    if (queued) return item.delivery === 'queued' ? item : { ...item, delivery: 'queued' };
    const index = item.afterMessage ? snapshot.timeline.findIndex((entry) => entry.id === item.afterMessage) : -1;
    if (!item.afterMessage || index >= 0) {
      for (let i = snapshot.timeline.length - 1; i > index; i--) {
        const entry = snapshot.timeline[i];
        if (entry.kind === 'message' && entry.role === 'user' && !entry.subagent &&
            (entry.steerConfirmed || (insertion?.state === 'confirmed' && insertion.messageId === entry.id)) &&
            matchesReview(entry.text, item, snapshot.directory)) {
          return { ...item, delivery: 'sent', sentAt: Date.now(), afterMessage: undefined };
        }
      }
    }
    return item.delivery === 'unknown' ? item : { ...item, delivery: 'unknown' };
  });
  if (next.some((item, i) => item !== notes[i])) commit(id, next);
}


export function markDiffCommentsSent(sessionId: string, commentIds: readonly string[], now = Date.now()): number {
  const key = sessionId.trim();
  if (!key || !commentIds.length) return 0;
  ensureHydrated();
  const existing = commentsBySession.get(key);
  if (!existing?.length) return 0;
  const ids = new Set(commentIds);
  let marked = 0;
  const next = existing.map((item) => {
    if (!ids.has(item.id)) return item;
    marked += 1;
    return { ...item, delivery: 'sent' as const, sentAt: now };
  });
  if (!marked) return 0;
  commit(key, next);
  return marked;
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

/** Clears all persisted diff comments whose session key starts with `prefix` (e.g. `<hostId>::`). */
export function clearDiffCommentsByPrefix(prefix: string): number {
  const normalized = prefix.trim();
  if (!normalized) return 0;
  ensureHydrated();
  let removed = 0;
  for (const key of [...commentsBySession.keys()]) {
    if (key.startsWith(normalized)) {
      commentsBySession.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) {
    persistComments();
    notifyCommentListeners();
  }
  return removed;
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
  commit(to, [...target, ...existing].slice(0, ACP_DIFF_COMMENTS_MAX));
}

/** React hook subscribing to one session's diff comments. */
export function useSessionDiffComments(sessionId: string): readonly AcpDiffComment[] {
  const getSnapshot = useCallback(() => readDiffComments(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeDiffComments, getSnapshot, getSnapshot);
}

/** Repository-relative, forward-slash path used to match and print comments. */
export function normalizeReviewPath(path: string, directory?: string | null): string {
  return displayPath(directory ?? undefined, path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

export function commentsForPath(
  comments: readonly AcpDiffComment[],
  path: string,
  directory?: string | null,
): AcpDiffComment[] {
  if (!comments.length || !path) return [];
  const targetNorm = normalizeReviewPath(path, directory);
  return comments.filter((comment) => comment.path === path || normalizeReviewPath(comment.path, directory) === targetNorm);
}

export function countCommentsByPath(comments: readonly AcpDiffComment[], directory?: string | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const comment of comments) {
    const norm = normalizeReviewPath(comment.path, directory);
    counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  return counts;
}

// A line number alone is not evidence that a note still belongs at that position.
// Index each side once, rejecting repeated lines and incomplete excerpts.
function reviewLineIndex(source: string | null, wanted: ReadonlySet<string>): Map<string, number | null> {
  const lines = new Map<string, number | null>();
  if (source == null || !wanted.size) return lines;
  source.split(/\r?\n/).forEach((line, index) => {
    const excerpt = sanitizeCommentExcerpt(line);
    if (wanted.has(excerpt) && excerpt.trim() && !(excerpt.length === ACP_DIFF_COMMENT_EXCERPT_MAX && excerpt.endsWith('…'))) {
      lines.set(excerpt, lines.has(excerpt) ? null : index + 1);
    }
  });
  return lines;
}

export function resolveDiffLine(
  target: Pick<AcpDiffComment, 'side' | 'line' | 'codeExcerpt'>,
  oldText: string | null,
  newText: string,
): number | null {
  const excerpt = sanitizeCommentExcerpt(target.codeExcerpt);
  return reviewLineIndex(target.side === 'old' ? oldText : newText, new Set([excerpt])).get(excerpt) ?? null;
}

/** An explicit relocation keeps the comment identity and its delivery state. */
export function relocateDiffComment(
  sessionId: string,
  note: AcpDiffComment,
  target: Pick<AcpDiffComment, 'side' | 'line' | 'lineKind' | 'codeExcerpt'>,
  oldText: string | null,
  newText: string,
): boolean {
  const current = readDiffComments(sessionId);
  if (!note.stale || !current.includes(note) || resolveDiffLine(target, oldText, newText) !== target.line) return false;
  const updated = { ...note, side: target.side, line: target.line, lineKind: target.lineKind,
    codeExcerpt: sanitizeCommentExcerpt(target.codeExcerpt), stale: undefined };
  commit(sessionId.trim(), current.map(item => item === note ? updated : item));
  return true;
}

export function reconcileDiffComments(
  sessionId: string,
  path: string,
  directory: string | null | undefined,
  oldText: string | null,
  newText: string,
  scope?: AcpDiffComment['scope'],
): void {
  const current = readDiffComments(sessionId);
  const file = normalizeReviewPath(path, directory);
  const notes = current.filter(item => (!scope || !item.scope || item.scope === scope) &&
    normalizeReviewPath(item.path, directory) === file);
  if (!notes.length) return;
  const indexes: Partial<Record<AcpDiffCommentSide, ReturnType<typeof reviewLineIndex>>> = {};
  let changed = false;
  const next = current.map(item => {
    if (!notes.includes(item)) return item;
    const index = indexes[item.side] ??= reviewLineIndex(item.side === 'old' ? oldText : newText,
      new Set(notes.filter(note => note.side === item.side).map(note => note.codeExcerpt)));
    const line = index.get(item.codeExcerpt);
    if (line == null ? item.stale : !item.stale && line === item.line) return item;
    changed = true;
    return { ...item, line: line ?? item.line, stale: line == null || undefined };
  });
  if (changed) commit(sessionId.trim(), next);
}

// Repeating a send requires an edit. A queued or ambiguous receipt must not be replayed.
export function commentsToSend(comments: readonly AcpDiffComment[]): readonly AcpDiffComment[] {
  return comments.filter((item) => !item.stale && !item.sentAt && item.delivery !== 'queued' && item.delivery !== 'unknown');
}

/** A verification request is independent of the last inserted review block.
 * Replace only a complete paragraph. A shortened note can be a prefix of
 * its original text, and a manually edited draft must survive unchanged. */
export function mergeReviewDraft(existing: string, markdown: string, kind: 'review' | 'verify', prior?: string) {
  const block = markdown.trimEnd();
  const body = existing.trimEnd();
  if (!block.trim()) return null;
  const complete = (text: string) => ('\n\n' + body + '\n\n').includes('\n\n' + text + '\n\n');
  if (kind === 'review' && prior && complete(prior)) {
    const offset = ('\n\n' + body).indexOf('\n\n' + prior);
    return existing.slice(0, offset) + block + existing.slice(offset + prior.length);
  }
  if (complete(block)) return existing;
  if (kind === 'review' && existing.includes('## Diff Review (')) return null;
  return body ? `${body}\n\n${markdown}` : markdown;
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
  return { label: side === 'old' ? 'context, old side' : 'context', prefix: ' ' };
}

/**
 * One Markdown block for the composer draft: each comment as
 * `file:line` with its kind, the code excerpt, and the reviewer's note.
 * Secret placeholders are kept verbatim and never resolved.
 */
export function formatDiffReviewComments(comments: readonly AcpDiffComment[], directory?: string | null): string {
  if (!comments.length) return '';
  const total = comments.length;
  const lines: string[] = [`## Diff Review (${total} ${total === 1 ? 'comment' : 'comments'})`, ''];
  comments.forEach((comment, index) => {
    const relPath = normalizeReviewPath(comment.path, directory);
    const { label, prefix } = lineKindDescriptor(comment.lineKind, comment.side);
    lines.push(`${index + 1}. ${wrapInlineCode(`${relPath}:${comment.line}`)} (${label})`);
    const excerpt = sanitizeCommentExcerpt(comment.codeExcerpt);
    if (excerpt.trim()) lines.push(`   > ${wrapInlineCode(`${prefix} ${excerpt}`)}`);
    for (const bodyLine of sanitizeCommentBody(comment.body).split('\n')) {
      lines.push(bodyLine ? `   ${bodyLine}` : '');
    }
    lines.push('');
  });
  return `${lines.join('\n').trimEnd()}\n`;
}
