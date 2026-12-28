/**
 * Pure domain helpers for the mobile read-only workspace file browser & source viewer (R2).
 * Zero DOM / React / Tauri dependencies so Node native tests can execute directly.
 */

import { isUnsupportedHostMethodError } from './companionModels.ts';

/** Number of source lines requested per page in the mobile read-only file viewer. */
export const WORKSPACE_FILE_PAGE_LINES = 400;

export type WorkspaceBreadcrumb = {
  label: string;
  path: string;
};

export type LineSelectionRange = {
  start: number;
  end: number;
};

export type WorkspaceFileErrorKind =
  | 'offline'
  | 'unsupported_host'
  | 'ssh_unsupported'
  | 'not_found'
  | 'protected'
  | 'unknown';

export type LoadedFilePages = {
  lines: string[];
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
};

/** Normalize a workspace relative path to clean `/`-separated segments (empty string for root). */
export function normalizeWorkspacePath(path: string | null | undefined): string {
  if (!path) return '';
  const cleaned = path.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned === '.' || cleaned === '/') return '';
  return cleaned
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
    .join('/');
}

/** Return the parent relative path, `""` for a top-level segment, or `null` when already at root. */
export function parentWorkspacePath(relativePath: string): string | null {
  const clean = normalizeWorkspacePath(relativePath);
  if (!clean) return null;
  const slash = clean.lastIndexOf('/');
  return slash < 0 ? '' : clean.slice(0, slash);
}

/** Build ordered breadcrumb segments for a non-empty relative path. */
export function workspaceBreadcrumbs(relativePath: string): WorkspaceBreadcrumb[] {
  const clean = normalizeWorkspacePath(relativePath);
  if (!clean) return [];
  const parts = clean.split('/');
  const out: WorkspaceBreadcrumb[] = [];
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    out.push({ label: part, path: acc });
  }
  return out;
}

/** Return the filename component of a relative path. */
export function fileBasename(relativePath: string): string {
  const clean = normalizeWorkspacePath(relativePath);
  if (!clean) return '';
  const slash = clean.lastIndexOf('/');
  return slash < 0 ? clean : clean.slice(slash + 1);
}

/** Format byte count compactly for file rows and oversize notices. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))} MB`;
}

/** Format a workspace relative path as a chat `@path` mention. */
export function formatFileMention(relativePath: string): string {
  const clean = normalizeWorkspacePath(relativePath);
  return clean ? `@${clean}` : '';
}

/** Format a 1-based line range label such as `12` or `12-24`. */
export function formatLineRange(selection: LineSelectionRange): string {
  const start = Math.max(1, Math.min(selection.start, selection.end));
  const end = Math.max(start, Math.max(selection.start, selection.end));
  return start === end ? `${start}` : `${start}-${end}`;
}

/**
 * Mobile touch-friendly line selection state machine:
 * - No selection -> select single line `[line, line]`.
 * - Single line selected & tapping same line -> clear selection (`null`).
 * - Single line selected & tapping another line -> extend to `[min, max]`.
 * - Multi-line range selected -> start a fresh single-line selection at `clickedLine`.
 */
export function toggleLineSelection(
  current: LineSelectionRange | null,
  clickedLine: number,
): LineSelectionRange | null {
  if (!Number.isInteger(clickedLine) || clickedLine < 1) return current;
  if (!current) return { start: clickedLine, end: clickedLine };
  if (current.start === current.end) {
    if (current.start === clickedLine) return null;
    return {
      start: Math.min(current.start, clickedLine),
      end: Math.max(current.start, clickedLine),
    };
  }
  return { start: clickedLine, end: clickedLine };
}

/** Pick a Markdown fence that never collides with backtick runs inside `code`. */
function safeMarkdownFence(code: string): string {
  const matches = code.match(/`{3,}/g);
  if (!matches) return '```';
  let maxLen = 3;
  for (const m of matches) {
    if (m.length >= maxLen) maxLen = m.length + 1;
  }
  return '`'.repeat(maxLen);
}

/**
 * Format a selected line range from a loaded file into a clean Markdown reference
 * suitable for appending to the chat composer draft without overwriting existing text.
 */
export function formatLineSnippetReference(input: {
  path: string;
  startLine: number;
  endLine: number;
  lines: readonly string[];
  baseLine?: number;
  language?: string | null;
}): string {
  const cleanPath = normalizeWorkspacePath(input.path);
  if (!cleanPath) return '';
  const baseLine = Math.max(1, input.baseLine ?? 1);
  const maxLoaded = baseLine + input.lines.length - 1;
  const start = Math.max(baseLine, Math.min(input.startLine, input.endLine));
  const end = Math.min(maxLoaded, Math.max(input.startLine, input.endLine));
  if (end < start || input.lines.length === 0) {
    return formatFileMention(cleanPath);
  }
  const slice = input.lines.slice(start - baseLine, end - baseLine + 1);
  const code = slice.join('\n');
  const fence = safeMarkdownFence(code);
  const lang = (input.language ?? '').trim().replace(/[^a-z0-9_+-]/gi, '');
  const range = formatLineRange({ start, end });
  return `@${cleanPath}:${range}\n${fence}${lang}\n${code}\n${fence}`;
}

/**
 * Non-destructively append a file mention or code snippet to an existing composer draft.
 */
export function appendDraftReference(existingDraft: string, reference: string): string {
  const ref = reference.trim();
  if (!ref) return existingDraft;
  if (!existingDraft.trim()) return ref;
  const isSingleMention = !ref.includes('\n') && ref.startsWith('@');
  if (isSingleMention) {
    const needsSpace = !/\s$/.test(existingDraft);
    return `${existingDraft}${needsSpace ? ' ' : ''}${ref}`;
  }
  return `${existingDraft.trimEnd()}\n\n${ref}`;
}

/**
 * Merge a freshly fetched `workspace_read_file` page into previously loaded line pages.
 */
export function mergeFilePages(
  previous: LoadedFilePages | null,
  page: {
    content?: string | null;
    startLine?: number | null;
    endLine?: number | null;
    totalLines?: number | null;
    truncated?: boolean;
  },
): LoadedFilePages {
  const raw = page.content ?? '';
  const isEmptyPage =
    raw === ''
    && ((page.totalLines ?? 0) === 0
      || (page.endLine != null && page.startLine != null && page.endLine < page.startLine));
  const pageLines = isEmptyPage ? [] : raw.split('\n');
  const pageStart = page.startLine && page.startLine > 0 ? page.startLine : 1;
  const computedEnd = pageLines.length === 0 ? 0 : pageStart + pageLines.length - 1;
  const pageEnd = page.endLine != null && page.endLine >= 0 ? page.endLine : computedEnd;
  const totalLines = page.totalLines ?? Math.max(pageEnd, pageLines.length);
  const truncated = Boolean(page.truncated) || (totalLines > 0 && pageEnd < totalLines);

  if (!previous || pageStart <= previous.startLine) {
    return {
      lines: pageLines,
      startLine: pageLines.length === 0 ? 0 : pageStart,
      endLine: pageEnd,
      totalLines,
      truncated,
    };
  }

  // Append only lines past `previous.endLine` to avoid duplicates if ranges overlap.
  const overlap = Math.max(0, previous.endLine - pageStart + 1);
  const appended = overlap >= pageLines.length ? [] : pageLines.slice(overlap);
  const mergedLines = [...previous.lines, ...appended];
  const mergedEnd = Math.max(previous.endLine, pageEnd);

  return {
    lines: mergedLines,
    startLine: previous.startLine,
    endLine: mergedEnd,
    totalLines: Math.max(previous.totalLines, totalLines),
    truncated: Boolean(page.truncated) || (totalLines > 0 && mergedEnd < totalLines),
  };
}

/** Classify workspace RPC failures into localized mobile UI states. */
export function classifyWorkspaceFilesError(err: unknown): WorkspaceFileErrorKind {
  if (isUnsupportedHostMethodError(err)) return 'unsupported_host';

  let code = '';
  let message = '';
  if (typeof err === 'string') {
    message = err;
  } else if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string') code = rec.code.trim().toLowerCase();
    if (typeof rec.message === 'string') message = rec.message;
  }

  if (code === 'host_offline' || code === 'reconnecting' || code === 'rpc_timeout') {
    return 'offline';
  }
  const lower = message.toLowerCase();
  if (
    code === 'unsupported_capability'
    || lower.includes('ssh')
    || message.includes('远端会话')
  ) {
    return 'ssh_unsupported';
  }
  if (
    code === 'not_found'
    || message.includes('不存在')
    || message.includes('缺少有效本地工作目录')
    || lower.includes('not found')
    || lower.includes('no such file')
  ) {
    return 'not_found';
  }
  if (
    message.includes('越界')
    || message.includes('受保护')
    || message.includes('拒绝访问')
    || lower.includes('outside')
    || lower.includes('protected')
    || lower.includes('permission denied')
  ) {
    return 'protected';
  }
  return 'unknown';
}
