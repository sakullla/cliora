/**
 * Pure domain helpers for the mobile terminal (R7):
 * - Font size persistence (clamped to [11, 20])
 * - Scrollback buffer search (supports 5000+ lines)
 * - Safe http/https link detection (rejects javascript:/data:/file: etc.)
 * - Session-only in-memory command history (bounded, deduplicated, never persisted)
 * - Cleaning, wrapping and counting the lines of what is sent
 *
 * Zero DOM / xterm runtime dependencies so Node 26 native tests execute every helper directly.
 */

import type { DraftStorageLike } from './companionModels.ts';

// ---------------------------------------------------------------------------
// 1. Font size preference
// ---------------------------------------------------------------------------

export const TERMINAL_FONT_SIZE_STORAGE_KEY = 'cliora.mobile.terminal.fontSize';
export const TERMINAL_FONT_SIZE_DEFAULT = 13;
export const TERMINAL_FONT_SIZE_MIN = 11;
export const TERMINAL_FONT_SIZE_MAX = 20;

function resolveStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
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

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return TERMINAL_FONT_SIZE_DEFAULT;
  return Math.max(TERMINAL_FONT_SIZE_MIN, Math.min(TERMINAL_FONT_SIZE_MAX, Math.round(size)));
}

export function loadTerminalFontSize(storage?: DraftStorageLike | null): number {
  const store = resolveStorage(storage);
  if (!store) return TERMINAL_FONT_SIZE_DEFAULT;
  try {
    const raw = store.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY);
    if (!raw) return TERMINAL_FONT_SIZE_DEFAULT;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? clampTerminalFontSize(parsed) : TERMINAL_FONT_SIZE_DEFAULT;
  } catch {
    return TERMINAL_FONT_SIZE_DEFAULT;
  }
}

export function saveTerminalFontSize(size: number, storage?: DraftStorageLike | null): number {
  const clamped = clampTerminalFontSize(size);
  const store = resolveStorage(storage);
  if (!store) return clamped;
  try {
    store.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  return clamped;
}

// ---------------------------------------------------------------------------
// 2. Scrollback buffer search
// ---------------------------------------------------------------------------

export type TerminalBufferLineLike = {
  translateToString: (trimRight?: boolean) => string;
  isWrapped?: boolean;
  length?: number;
  getCell?: (col: number) => { getChars(): string; getWidth(): number } | undefined;
};

export type TerminalBufferLike = {
  length: number;
  getLine: (y: number) => TerminalBufferLineLike | undefined;
};

export type TerminalSearchMatch = {
  /** Physical line, column and selection length in terminal cells, all zero-based. */
  line: number;
  col: number;
  length: number;
};

export const TERMINAL_SEARCH_MAX_MATCHES = 2000;

/** xterm selects cells. JS string offsets also count surrogate halves and combining marks. */
export function terminalColumn(
  line: TerminalBufferLineLike, offset: number, end = false, foldCase = false,
): number {
  if (!line.getCell || !line.length || offset <= 0) return offset;
  let index = 0;
  for (let col = 0; col < line.length;) {
    const cell = line.getCell(col);
    if (!cell) break;
    const width = Math.max(1, cell.getWidth());
    const chars = cell.getChars() || ' ';
    const next = index + (foldCase ? chars.toLowerCase() : chars).length;
    if (offset === index) return col;
    if (offset < next) return end ? col + width : col;
    col += width;
    index = next;
  }
  return line.length;
}

export function terminalLogicalLine(buffer: TerminalBufferLike, row: number): string {
  let start = row;
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  let value = '';
  for (let i = start; i < buffer.length; i++) {
    const wraps = i + 1 < buffer.length && buffer.getLine(i + 1)?.isWrapped;
    value += buffer.getLine(i)?.translateToString(!wraps) ?? '';
    if (!wraps) break;
  }
  return value;
}

export function searchTerminalBuffer(
  buffer: TerminalBufferLike | null | undefined,
  query: string,
  options?: { caseSensitive?: boolean; maxMatches?: number },
): TerminalSearchMatch[] {
  const trimmed = query.trim();
  if (!buffer || !trimmed) return [];
  const fold = !options?.caseSensitive;
  const maxMatches = Math.max(1, options?.maxMatches ?? TERMINAL_SEARCH_MAX_MATCHES);
  const needle = fold ? trimmed.toLowerCase() : trimmed;
  const matches: TerminalSearchMatch[] = [];
  // A soft-wrapped command remains one line, including a hit that crosses the right margin.
  // Translate once per row. Read individual cells only on a matching row with non-ASCII text.
  let parts: { row: TerminalBufferLineLike; line: number; text: string; at: number; cells: number }[] = [];
  let units = 0;
  let cells = 0;
  for (let line = 0; line < buffer.length; line++) {
    const row = buffer.getLine(line);
    if (!row) continue;
    const wraps = line + 1 < buffer.length && buffer.getLine(line + 1)?.isWrapped;
    const text = row.translateToString(!wraps);
    const part = fold ? text.toLowerCase() : text;
    parts.push({ row, line, text, at: units, cells });
    units += part.length;
    cells += row.length ?? text.length;
    if (wraps) continue;

    const joined = parts.length === 1 ? part : parts.map(item => fold ? item.text.toLowerCase() : item.text).join('');
    let first = 0;
    const cellAt = (item: typeof parts[number], index: number, end: boolean) => {
      const offset = index - item.at;
      return /[^\x00-\x7f]/.test(item.text) ? terminalColumn(item.row, offset, end, fold) : offset;
    };
    for (let at = joined.indexOf(needle); at !== -1; at = joined.indexOf(needle, at + needle.length)) {
      while (first + 1 < parts.length && parts[first + 1].at <= at) first++;
      let last = first;
      const after = at + needle.length;
      while (last + 1 < parts.length && parts[last + 1].at < after) last++;
      const start = parts[first];
      const end = parts[last];
      const col = cellAt(start, at, false);
      const length = end.cells - start.cells + cellAt(end, after, true) - col;
      matches.push({ line: start.line, col, length });
      if (matches.length >= maxMatches) return matches;
    }
    parts = [];
    units = 0;
    cells = 0;
  }
  return matches;
}

export function stepSearchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return 0;
  const clamped = ((current % total) + total) % total;
  return (clamped + delta + total) % total;
}

// ---------------------------------------------------------------------------
// 3. Safe HTTP / HTTPS link extraction
// ---------------------------------------------------------------------------

export type TerminalSafeLink = {
  url: string;
  /** 0-based inclusive start column in `lineText`. */
  startCol: number;
  /** 0-based exclusive end column in `lineText`. */
  endCol: number;
};

const HTTP_URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'`{}\[\]|\\^]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validates that a URL uses strictly `http:` or `https:` with a non-empty hostname and no control chars.
 * Rejects `javascript:`, `data:`, `file:`, `vbscript:`, etc.
 */
export function sanitizeSafeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function trimTrailingUnbalanced(candidate: string): string {
  let text = candidate;
  while (text.length > 0) {
    const strippedPunct = text.replace(TRAILING_PUNCT_RE, '');
    if (strippedPunct !== text) {
      text = strippedPunct;
      continue;
    }
    if (text.endsWith(')')) {
      const opens = (text.match(/\(/g) ?? []).length;
      const closes = (text.match(/\)/g) ?? []).length;
      if (closes > opens) {
        text = text.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return text;
}

/** Extracts safe `http://` and `https://` links from one terminal buffer line. */
export function extractSafeHttpLinks(lineText: string): TerminalSafeLink[] {
  if (!lineText) return [];
  const links: TerminalSafeLink[] = [];
  HTTP_URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTP_URL_CANDIDATE_RE.exec(lineText)) !== null) {
    const raw = match[0];
    const startCol = match.index;
    // Reject embedded URLs immediately preceded by a dangerous scheme such as `javascript:` or `data:`.
    const before = lineText.slice(Math.max(0, startCol - 24), startCol).toLowerCase();
    if (/(?:javascript|vbscript|data|file):[^\s]*$/.test(before)) continue;

    const cleaned = trimTrailingUnbalanced(raw);
    if (!cleaned) continue;
    const safe = sanitizeSafeHttpUrl(cleaned);
    if (!safe) continue;
    links.push({
      url: cleaned,
      startCol,
      endCol: startCol + cleaned.length,
    });
  }
  return links;
}

// ---------------------------------------------------------------------------
// 4. Session-only in-memory command history (never written to disk)
// ---------------------------------------------------------------------------

export const TERMINAL_HISTORY_MAX_ITEMS = 30;

export class TerminalCommandHistory {
  private readonly maxItems: number;
  private items: string[] = [];
  private cursor = -1;
  private stashedDraft = '';

  constructor(maxItems = TERMINAL_HISTORY_MAX_ITEMS) {
    this.maxItems = Math.max(1, maxItems);
  }

  /** Records a non-empty command at the front (most recent first), deduplicating earlier copies. */
  record(command: string): void {
    // The first line of several may be indented for a reason.
    const clean = command.includes('\n') ? command.trimEnd() : command.trim();
    if (!clean) return;
    this.items = [clean, ...this.items.filter((entry) => entry !== clean)].slice(0, this.maxItems);
    this.resetNavigation();
  }

  /** Returns recorded commands newest-first. */
  list(): readonly string[] {
    return this.items;
  }

  /** Moves backward (`prev`, older) or forward (`next`, newer) through recorded commands. */
  navigate(direction: 'prev' | 'next', currentDraft: string): string | null {
    if (this.items.length === 0) return null;
    if (direction === 'prev') {
      if (this.cursor === -1) {
        this.stashedDraft = currentDraft;
        this.cursor = 0;
      } else if (this.cursor < this.items.length - 1) {
        this.cursor += 1;
      }
      return this.items[this.cursor] ?? null;
    }
    if (this.cursor === -1) return null;
    this.cursor -= 1;
    if (this.cursor === -1) {
      return this.stashedDraft;
    }
    return this.items[this.cursor] ?? null;
  }

  resetNavigation(): void {
    this.cursor = -1;
    this.stashedDraft = '';
  }

  clear(): void {
    this.items = [];
    this.resetNavigation();
  }
}

// ---------------------------------------------------------------------------
// 5. Input of one or more lines
// ---------------------------------------------------------------------------

/** C0 without tab and line feed, DEL, and C1, whose U+009B starts a sequence as ESC [ does. */
const INPUT_CONTROLS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Keeps lines and tabs. `removed` says that control characters were taken out. */
export function cleanTerminalInput(raw: string): { text: string; removed: boolean } {
  const lines = raw.replace(/\r\n?/g, '\n');
  const text = lines.replace(INPUT_CONTROLS_RE, '');
  return { text, removed: text !== lines };
}

/**
 * What the send button writes to the terminal. With bracketed paste, several lines (or a tab, which would complete
 * a name) arrive as one paste and one Enter, in the format of the quick input on the desktop. Without it every
 * line is a command of its own: `lines` counts them, and more than one needs a confirmation.
 */
export function terminalSubmission(draft: string, bracketedPaste: boolean): { data: string; lines: number } {
  // The Enter at the end stands for a last line break.
  const text = cleanTerminalInput(draft).text.replace(/\n$/, '');
  if (bracketedPaste && /[\n\t]/.test(text)) return { data: `\x1b[200~${text}\x1b[201~\r`, lines: 1 };
  return { data: `${text.replace(/\n/g, '\r')}\r`, lines: text.split('\n').length };
}

/** Up in the first line and down in the last one reach the command history. Elsewhere they move the caret. */
export function reachesHistory(key: 'ArrowUp' | 'ArrowDown', text: string, start: number, end: number): boolean {
  if (start !== end) return false;
  return !(key === 'ArrowUp' ? text.slice(0, start) : text.slice(end)).includes('\n');
}
