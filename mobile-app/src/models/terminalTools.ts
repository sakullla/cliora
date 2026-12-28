/**
 * Pure domain helpers for the mobile terminal (R7):
 * - Font size persistence (clamped to [11, 20])
 * - Scrollback buffer search (supports 5000+ lines)
 * - Safe http/https link detection (rejects javascript:/data:/file: etc.)
 * - Session-only in-memory command history (bounded, deduplicated, never persisted)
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
};

export type TerminalBufferLike = {
  length: number;
  getLine: (y: number) => TerminalBufferLineLike | undefined;
};

export type TerminalSearchMatch = {
  /** 0-based line index in `buffer.active`. */
  line: number;
  /** 0-based column index in the line text. */
  col: number;
  /** Match length in characters. */
  length: number;
};

export const TERMINAL_SEARCH_MAX_MATCHES = 2000;

export function searchTerminalBuffer(
  buffer: TerminalBufferLike | null | undefined,
  query: string,
  options?: { caseSensitive?: boolean; maxMatches?: number },
): TerminalSearchMatch[] {
  const trimmed = query.trim();
  if (!buffer || !trimmed) return [];
  const caseSensitive = options?.caseSensitive === true;
  const maxMatches = Math.max(1, options?.maxMatches ?? TERMINAL_SEARCH_MAX_MATCHES);
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  const matches: TerminalSearchMatch[] = [];

  for (let lineIdx = 0; lineIdx < buffer.length; lineIdx += 1) {
    const line = buffer.getLine(lineIdx);
    if (!line) continue;
    const text = line.translateToString(true);
    if (!text) continue;
    const haystack = caseSensitive ? text : text.toLowerCase();
    let offset = 0;
    while (offset <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, offset);
      if (idx === -1) break;
      matches.push({ line: lineIdx, col: idx, length: trimmed.length });
      if (matches.length >= maxMatches) return matches;
      offset = idx + needle.length;
    }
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
    const clean = command.trim();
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
