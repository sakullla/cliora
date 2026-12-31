import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject, type ReactNode } from 'react';
import type { WorkbenchTerminalSize } from '../../types/launch';
import type { SessionGridEvent } from '../../types/mobileRemote';
import { useTranslation } from 'react-i18next';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { native, nativeAvailable } from '../../lib/native';
import { uiAdapterFor } from '../../adapters';
import type { TerminalSemantics } from '../../adapters/contract';
import { writeClipboard } from '../../lib/clipboard';
import { isEditableTarget } from '../../lib/shortcut';
import { contrastFloor, terminalTheme, type TerminalTheme } from './terminalTheme';
import { reportColorScheme } from './terminalColorScheme';
import { registerTerminalLinks, type TerminalLinks } from './terminalLinks';
import { TerminalScrollbar } from './TerminalScrollbar';
import { computeScrollbarMatchMarks, findBufferMatches, type ScrollbarMatchMark, type TerminalMatch, type TerminalMatchSpan } from './terminalSearch';
import { TerminalWebglLifecycle } from './terminalWebgl';
import { TerminalRenderPause } from './terminalRenderPause';
import type { OutputChunk, PendingTerminalOutput } from './pendingOutput';
import { createTerminalIme, type TerminalIme } from './terminalIme';
import { computeAppWheelSteps, computeViewportWheelLines, createWheelAccumulator, resetWheelAccumulator } from './terminalWheel';
import { applyCommandMarker, applyProgressReport, commandStateKey, idleCommandState, parseCommandMarker, parseProgressReport, withScreenActivity, type TerminalCommandState } from './terminalCommandState';
import { TerminalLiveOutput, type ScreenChange } from './terminalLiveOutput';
import { TerminalProgramStatuses } from './terminalProgramStatus';
import { stripHistorySideEffects } from './terminalReplaySanitizer';
import { TERMINAL_SCROLL_MULTIPLIER, type TerminalScrollSpeed } from '../../lib/terminalPreferences';
import styles from './SessionWorkbench.module.css';

/**
 * The activity glyph a CLI prepends to its window title advances many times a second. It lives
 * in this small store instead of React state: only the span that shows it re-renders, so the
 * workbench keeps its render budget for what the reader is looking at.
 */
const activityGlyphs = new Map<string, string>();
const activityGlyphListeners = new Map<string, Set<() => void>>();

/** Publish the live activity glyph of a session; the titles that show it update on their own. */
export function publishActivityGlyph(sessionId: string, glyph: string) {
  if ((activityGlyphs.get(sessionId) ?? '') === glyph) return;
  if (glyph) activityGlyphs.set(sessionId, glyph);
  else activityGlyphs.delete(sessionId);
  activityGlyphListeners.get(sessionId)?.forEach((listener) => listener());
}

/** Release retained activity glyph state when a session is forgotten or closed. */
export function clearActivityGlyph(sessionId: string) {
  if (!activityGlyphs.delete(sessionId)) return;
  activityGlyphListeners.get(sessionId)?.forEach((listener) => listener());
}

function subscribeActivityGlyph(sessionId: string, listener: () => void) {
  const listeners = activityGlyphListeners.get(sessionId) ?? new Set<() => void>();
  listeners.add(listener);
  activityGlyphListeners.set(sessionId, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) activityGlyphListeners.delete(sessionId);
  };
}

/** The spinner frame a CLI currently prepends to its title, or ''. */
export function useActivityGlyph(sessionId: string): string {
  const subscribe = useCallback((listener: () => void) => subscribeActivityGlyph(sessionId, listener), [sessionId]);
  return useSyncExternalStore(subscribe, () => activityGlyphs.get(sessionId) ?? '');
}

/** The CLI's live spinner frame in front of a session title. */
export function ActivityGlyph({ sessionId }: { sessionId: string }) {
  const glyph = useActivityGlyph(sessionId);
  if (!glyph) return null;
  return <><span className={styles.titleGlyph}>{glyph}</span>{' '}</>;
}

export type { TerminalMatch, TerminalMatchSpan };

/** One output event. `offset` is the stream position of its first byte when the host reports it. */
export type { OutputChunk } from './pendingOutput';

/** Replay from the host: the current contract carries the stream end, older mocks send bare base64. */
export type ReplayPayload = string | { dataBase64: string; endOffset: number; cols?: number; rows?: number };

/**
 * Keep only the bytes of `bytes` (starting at stream `offset`) that lie past `end`.
 * Returns the new stream end alongside. Without offsets nothing can be proven duplicate.
 */
export function bytesPastEnd(bytes: Uint8Array, offset: number | undefined, end: number | null): { bytes: Uint8Array; end: number | null } {
  if (offset === undefined || !Number.isFinite(offset)) return { bytes, end };
  const chunkEnd = offset + bytes.length;
  if (end === null) return { bytes, end: chunkEnd };
  if (chunkEnd <= end) return { bytes: new Uint8Array(), end };
  const kept = offset >= end ? bytes : bytes.subarray(end - offset);
  return { bytes: kept, end: chunkEnd };
}

export type TerminalHandle = {
  size: () => WorkbenchTerminalSize;
  /** Desktop container-fitted dimensions proposed by FitAddon, even while mobile owns PTY width. */
  proposeSize?: () => WorkbenchTerminalSize | null;
  focus: () => void;
  clear: () => void;
  scrollToBottom: () => void;
  selectAll: () => void;
  hasSelection: () => boolean;
  getSelection: () => string;
  clearSelection: () => void;
  copySelection: () => boolean;
  /** The session came into view: what was drawn before needs no reminder. */
  seen: () => void;
  paste: (text: string) => void;
  readonly bracketedPaste: boolean;
  pasteAttachments: (payloads: string[]) => Promise<void>;
  pasteFiles: (files: File[]) => void;
  readOutput: () => string;
  /** Extract the latest non-zero OSC 133 command slice, falling back to trailing buffer lines. */
  getRecentFailureOutput: () => { text: string; exitCode: number | null; fromMarker: boolean };
  findMatches: (query: string, caseSensitive?: boolean) => TerminalMatch[];
  highlightMatches: (matches: TerminalMatch[], activeIndex: number) => void;
  revealMatch: (match: TerminalMatch | null) => void;
};

export function encodeBase64(bytes: Uint8Array): string {
  if (!bytes.length) return '';
  const nativeEncode = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (nativeEncode) return nativeEncode.call(bytes);
  // One character at a time copies the whole string on each step. Chunks stay
  // under the argument limit and keep a large paste on the UI thread.
  const chunk = 0x4000;
  const parts: string[] = [];
  for (let index = 0; index < bytes.length; index += chunk) {
    const slice = bytes.subarray(index, Math.min(index + chunk, bytes.length));
    parts.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return btoa(parts.join(''));
}

/** PTY input. Mouse reports are raw bytes; text and SGR reports are UTF-8. */
export function ptyBytes(data: string, binary: boolean): Uint8Array {
  if (!binary) return new TextEncoder().encode(data);
  const bytes = new Uint8Array(data.length);
  for (let index = 0; index < data.length; index += 1) bytes[index] = data.charCodeAt(index) & 0xff;
  return bytes;
}

const OSC52_LIMIT = 1024 * 1024;

/**
 * Clipboard write from OSC 52 (`c;<base64>`). Queries and empty payloads are ignored
 * so a CLI cannot read the clipboard back.
 */
export function textFromOsc52(payload: string): string | null {
  const split = payload.indexOf(';');
  if (split < 0) return null;
  const kind = payload.slice(0, split);
  const encoded = payload.slice(split + 1).replace(/\s/g, '');
  if (!encoded || encoded === '?' || encoded.length > OSC52_LIMIT) return null;
  if (kind && !/^[cps0-7]+$/.test(kind)) return null;
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const text = new TextDecoder().decode(bytes);
    return text || null;
  } catch {
    return null;
  }
}

/** Parse shell integration's OSC 7 or OSC 1337 current-directory value. */
export function terminalWorkingDirectory(payload: string): string | null {
  const value = payload.trim().replace(/^CurrentDir=/i, '').trim();
  if (!value) return null;
  const windows = /Windows/i.test(navigator.userAgent || navigator.platform);
  try {
    if (/^file:/i.test(value)) {
      // URL preserves UNC hosts and percent-decoded path separators.
      const uri = new URL(value);
      if (uri.protocol.toLowerCase() !== 'file:') return null;
      if (uri.username || uri.password || uri.port || uri.search || uri.hash) return null;
      let path = decodeURIComponent(uri.pathname);
      if (uri.hostname && uri.hostname.toLowerCase() !== 'localhost' && !/^[a-z]:$/i.test(uri.hostname)) path = `//${uri.hostname}${path}`;
      else if (/^[a-z]:$/i.test(uri.hostname)) path = `${uri.hostname}${path}`;
      if (windows && /^\/[a-z]:/i.test(path)) path = path.slice(1);
      return windows ? path.replace(/\//g, '\\') : path.replace(/\\/g, '/');
    }
    if (windows && /^[a-z]:[\\/]/i.test(value)) return value.replace(/\//g, '\\');
    if (!windows && value.startsWith('/')) return value;
  } catch { /* Malformed shell metadata is ignored. */ }
  return null;
}

/** Leave composition and IME-process keys to xterm. Shortcuts must not swallow them. */
export function terminalYieldsToIme(event: { isComposing?: boolean; keyCode?: number; key?: string }): boolean {
  return !!event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Unidentified';
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  if (!value) return new Uint8Array();
  const nativeDecode = (Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (nativeDecode) return nativeDecode(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

/** Bytes from output events that the replay snapshot does not already contain. */
function queuedAfterSnapshot(snapshot: Uint8Array, queue: Uint8Array): Uint8Array {
  if (snapshot.length > queue.length) return new Uint8Array();
  for (let index = 0; index < snapshot.length; index += 1) {
    if (queue[index] !== snapshot[index]) return queue;
  }
  return queue.subarray(snapshot.length);
}

/** xterm only disables its own reflow for ConPTY when it knows the Windows build. */
let windowsPtyInfo: { backend: 'conpty'; buildNumber: number } | null | undefined;
async function resolveWindowsPty(): Promise<{ backend: 'conpty'; buildNumber: number } | null> {
  if (windowsPtyInfo !== undefined) return windowsPtyInfo;
  if (!/Windows/i.test(navigator.userAgent)) { windowsPtyInfo = null; return null; }
  let buildNumber = 19045;
  try {
    const data = (navigator as Navigator & { userAgentData?: { getHighEntropyValues?: (hints: string[]) => Promise<{ platformVersion?: string }> } }).userAgentData;
    const version = await data?.getHighEntropyValues?.(['platformVersion']);
    const major = Number((version?.platformVersion ?? '').split('.')[0]);
    if (Number.isFinite(major) && major >= 13) buildNumber = 22621;
  } catch { /* Windows 10 behaviour is the safe default. */ }
  windowsPtyInfo = { backend: 'conpty', buildNumber };
  return windowsPtyInfo;
}

/** Drag-and-drop and context-menu inserts: quote paths that the shell would split. */
export function quoteDroppedPaths(paths: string[]): string {
  return paths
    .filter((path) => path.trim())
    .map((path) => (/[\s"'&()^;|<>]/.test(path) ? `"${path.replace(/"/g, '\\"')}"` : path))
    .join(' ');
}

/** File name for a pasted image upload: `cliora-paste-YYYYMMDD-HHmmss-SSS.png`. */
export function pasteImageName(at: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const date = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `cliora-paste-${date}-${time}-${pad(at.getMilliseconds(), 3)}.png`;
}

/**
 * Re-encode a pasted image file as PNG bytes through a canvas. The paste event is
 * the only source of the bytes; nothing here reads the clipboard back. Any decode
 * or conversion failure rejects so the upload attempt fails like a transfer error.
 */
export async function encodePastedImagePng(file: File): Promise<Uint8Array> {
  if (typeof createImageBitmap !== 'function') throw new Error('createImageBitmap unavailable');
  const bitmap = await createImageBitmap(file);
  try {
    // Validate the image without recompressing an already encoded PNG.
    if (file.type === 'image/png') return new Uint8Array(await file.arrayBuffer());
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas 2d context unavailable');
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('PNG encoding failed');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

export type ShortcutAction =
  | 'find'
  | 'composer'
  | 'split'
  | 'rail'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'newSession'
  | 'prevSession'
  | 'nextSession'
  | 'companionTerminal'
  | 'inbox'
  | 'palette'
  | 'slot1'
  | 'slot2'
  | 'slot3'
  | 'slot4'
  | 'slot5'
  | 'slot6'
  | 'slot7'
  | 'slot8'
  | 'slot9';

/** Keys the workbench owns before xterm sees them. Null lets xterm encode the key. */
export function terminalKeyAction(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>, options: { hasSelection: boolean; canSwitch: boolean; mac: boolean }):
  | { kind: 'send'; data: string }
  | { kind: 'paste' }
  | { kind: 'copy' }
  | { kind: 'shortcut'; action: ShortcutAction }
  | null {
  const { key, ctrlKey, shiftKey, altKey, metaKey } = event;
  const mod = options.mac ? metaKey : ctrlKey;
  const lower = key.length === 1 ? key.toLowerCase() : key;
  // Shift+Enter sends a line feed; ConPTY passes Ctrl+J through intact.
  if (key === 'Enter' && shiftKey && !ctrlKey && !altKey && !metaKey) return { kind: 'send', data: '\n' };
  if ((mod && !altKey && lower === 'v') || (shiftKey && !ctrlKey && !altKey && key === 'Insert')) return { kind: 'paste' };
  if (mod && !altKey && lower === 'c' && (shiftKey || options.mac || options.hasSelection)) return { kind: 'copy' };
  if (ctrlKey && !shiftKey && !altKey && key === 'Insert') return { kind: 'copy' };
  if (mod && shiftKey && !altKey && lower === 'f') return { kind: 'shortcut', action: 'find' };
  if (mod && shiftKey && !altKey && lower === 'm') return { kind: 'shortcut', action: 'composer' };
  // Ctrl+Shift+D would otherwise reach the CLI as Ctrl+D (EOF); the workbench owns it for split view.
  if (mod && shiftKey && !altKey && lower === 'd') return { kind: 'shortcut', action: 'split' };
  if (mod && shiftKey && !altKey && lower === 'b') return { kind: 'shortcut', action: 'rail' };
  // Mod+Shift+I opens the cross-host Global Inbox; Ctrl+` toggles the Companion Terminal drawer.
  if (mod && shiftKey && !altKey && lower === 'i') return { kind: 'shortcut', action: 'inbox' };
  // R4: Command Palette respects PTY control-key boundaries: Cmd+K on macOS, Ctrl+Shift+K inside focused PTY on Win/Linux
  // (keeping bare Ctrl+K free for readline/tmux/vim kill-to-end-of-line).
  if (options.mac && metaKey && !ctrlKey && !altKey && !shiftKey && (lower === 'k' || event.code === 'KeyK')) {
    return { kind: 'shortcut', action: 'palette' };
  }
  if (!options.mac && ctrlKey && shiftKey && !metaKey && !altKey && (lower === 'k' || event.code === 'KeyK')) {
    return { kind: 'shortcut', action: 'palette' };
  }
  if (ctrlKey && !metaKey && !altKey && !shiftKey && (key === '`' || event.code === 'Backquote')) return { kind: 'shortcut', action: 'companionTerminal' };
  if (ctrlKey && !altKey && !metaKey && key === 'Tab') {
    if (!options.canSwitch) return null;
    return { kind: 'shortcut', action: shiftKey ? 'prevSession' : 'nextSession' };
  }
  // R3: Mod+1..9 quick switch respects terminal focus on Win/Linux (only macOS Cmd+1..9 is intercepted inside focused PTY).
  if (options.mac && metaKey && !ctrlKey && !altKey && !shiftKey) {
    const digit = /^[1-9]$/.test(key) ? key : /^Digit([1-9])$/.exec(event.code)?.[1];
    if (digit) return { kind: 'shortcut', action: `slot${digit}` as ShortcutAction };
  }
  if (mod && !altKey && (key === '=' || key === '+')) return { kind: 'shortcut', action: 'zoomIn' };
  if (mod && !altKey && !shiftKey && (key === '-' || key === '_')) return { kind: 'shortcut', action: 'zoomOut' };
  if (mod && !altKey && !shiftKey && key === '0') return { kind: 'shortcut', action: 'zoomReset' };
  if (altKey && !ctrlKey && !metaKey && !shiftKey) {
    // macOS turns Option+N into a dead key (`key` is 'Dead'), so the physical key decides.
    // Alt+Arrow belongs to the running CLI; Ctrl+Tab cycles sessions everywhere.
    if (lower === 'n' || event.code === 'KeyN') return { kind: 'shortcut', action: 'newSession' };
  }
  return null;
}

const MAC = /Mac/i.test(navigator.platform || navigator.userAgent);

/** A replay of a session younger than this still answers its device queries: the CLI may be waiting. */
const FRESH_SESSION_MS = 10_000;

/**
 * Swallow the device queries inside replayed history while `replaying` is set. xterm answers
 * DA, DSR, DECRQM, XTVERSION, DECRQSS and OSC colour queries through onData, which the
 * workbench forwards to the PTY; for history those answers arrive as typed text.
 *
 * Palette settings are not queries: `OSC 4;1;?;2;#ff0000` both sets and asks. The replay byte
 * filter (`stripHistorySideEffects`) removes the historical queries before they are parsed, so a
 * mixed sequence that reaches this guard has lost its question and keeps its settings.
 *
 * The guard does not rely on that ordering: any replayed palette payload that still carries a `?`
 * anywhere is swallowed, because a sequence the filter could not split into pairs must not be
 * answered from history either. Live output is untouched — the guard only acts during a replay.
 */
export function guardReplayReplies(term: Terminal): { replaying: boolean; dispose: () => void } {
  const state = { replaying: false, dispose: () => {} };
  const swallow = () => state.replaying;
  const query = (data: string) => {
    if (!state.replaying) return false;
    // OSC 4 sends `index;value` pairs, so its sequence number sits in front of the first value;
    // OSC 10/11/12 send the value alone. Drop a leading number before asking what the rest is,
    // otherwise a bare `?` payload would read as "not a query" and be answered from history.
    const parts = data.split(';');
    const numbered = parts.length > 1 && /^\d{1,3}$/.test((parts[0] ?? '').trim());
    const values = numbered ? parts.slice(1) : parts;
    // One question is enough: a mixed sequence the byte filter left alone still asked something, and
    // answering it would type a colour report into the CLI's prompt.
    return values.some((part) => part.trim() === '?');
  };
  const reportOps = new Set([11, 13, 14, 15, 16, 18, 19, 20, 21]);
  const parser = term.parser;
  const handlers = [
    parser.registerCsiHandler({ final: 'c' }, swallow),
    parser.registerCsiHandler({ prefix: '>', final: 'c' }, swallow),
    parser.registerCsiHandler({ prefix: '=', final: 'c' }, swallow),
    parser.registerCsiHandler({ final: 'n' }, swallow),
    parser.registerCsiHandler({ prefix: '?', final: 'n' }, swallow),
    parser.registerCsiHandler({ intermediates: '$', final: 'p' }, swallow),
    parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, swallow),
    parser.registerCsiHandler({ prefix: '>', final: 'q' }, swallow),
    parser.registerCsiHandler({ prefix: '?', final: 'u' }, swallow),
    parser.registerCsiHandler({ final: 't' }, (params) => state.replaying && reportOps.has(Number(params[0]))),
    parser.registerDcsHandler({ intermediates: '$', final: 'q' }, swallow),
    parser.registerOscHandler(4, query),
    parser.registerOscHandler(10, query),
    parser.registerOscHandler(11, query),
    parser.registerOscHandler(12, query),
  ];
  state.dispose = () => handlers.forEach((handler) => handler.dispose());
  return state;
}

// Keep the browser-side terminal buffer bounded. The native replay remains the
// source of truth when an ended session is mounted again. Hidden background
// terminals trim their scrollback after an idle grace period to keep WebView
// memory low when many sessions run in parallel.
const TERMINAL_SCROLLBACK_ACTIVE = 3500;
// Background panes share these history rows across hosts. The visible screen
// is separate from scrollback and remains available to each live parser.
const BACKGROUND_SCROLLBACK_ROWS = 4000;
export function backgroundScrollbackRows(panes: number): number {
  return Math.min(800, Math.floor(BACKGROUND_SCROLLBACK_ROWS / Math.max(1, panes)));
}
const HIDDEN_SCROLLBACK_TRIM_MS = 5_000;
const ACTIVE_WRITE_FLUSH_MS = 16;
const HIDDEN_WRITE_FLUSH_MS = 80;
const ACTIVE_ACTIVITY_INSPECT_MS = 80;
const HIDDEN_ACTIVITY_INSPECT_MS = 300;
const APP_WHEEL_PACE_MS = 12;

// xterm sizes its persistent UTF-32 decoder to its largest write. Feed byte
// views in order so a large replay or output burst cannot grow every decoder.
const TERMINAL_WRITE_BYTES = 8 * 1024;
function writeTerminalBytes(term: Terminal, bytes: Uint8Array, done?: () => void) {
  let start = 0;
  while (bytes.length - start > TERMINAL_WRITE_BYTES) {
    term.write(bytes.subarray(start, start + TERMINAL_WRITE_BYTES));
    start += TERMINAL_WRITE_BYTES;
  }
  term.write(start ? bytes.subarray(start) : bytes, done);
}

/** An open menu or dialog owns the keyboard for as long as it is up. A focus intent that is
 *  only a frame or more away must check this first: the frame that opens a popup runs long
 *  before the delayed activation frame, so an unconditional `term.focus()` lands inside a
 *  menu the user is already navigating and the next keypress goes to the running CLI. */
export function popupOwnsFocus(): boolean {
  return !!document.querySelector('[role="menu"], dialog[open], [data-workbench-popover="open"]');
}

/** A switch hands the keyboard to the new session a frame later. Under load that frame can land
 *  after the user has already moved into a text field, most often the quick input. Taking the
 *  keyboard back then drops what they type or sends it to the running CLI, and Enter submits
 *  the draft shown before they typed. `origin` is the focus when the frame was requested:
 *  focus still there (the rail tab, a terminal) or lost with an unmounted element moves on. */
export function keyboardMovedToField(origin: Element | null): boolean {
  const current = document.activeElement;
  return !!current && current !== origin && current !== document.body && isEditableTarget(current);
}

export type TerminalBridge = {
  writeError: (error: unknown) => void;
  linkError: (error: unknown) => void;
  bell: (sessionId: string) => void;
  title: (sessionId: string, title: string) => void;
  outputActive: (sessionId: string, active: boolean) => void;
  /** Whether the user can see this session now: `active` stays set behind another page. */
  inView: (sessionId: string) => boolean;
  /** The adapter's own read of the current screen, or null when it recognizes nothing. */
  semantics: (sessionId: string, value: TerminalSemantics | null) => void;
  /** Command phase (OSC 133) and program progress (OSC 9;4) of this terminal, or null when idle. */
  command: (sessionId: string, value: TerminalCommandState | null) => void;
  outputWritten: (sessionId: string) => void;
  shortcut: (action: ShortcutAction) => void;
  canSwitch: () => boolean;
  scrolled: (sessionId: string, awayFromBottom: boolean) => void;
  copied: () => void;
  /** The status-bar slot a link hint docks into while shown. */
  linkHintHost: () => HTMLElement | null;
  grid: (sessionId: string, cols: number, rows: number) => void;
  directory: (sessionId: string, directory: string) => void;
};

/**
 * `active` means the terminal is on screen (one pane, or either pane of a split).
 * `focused` marks the one pane that owns keyboard input.
 */
export function SessionTerminal({ sessionId, toolId, label, active, backgroundScrollback, keepRendererWarm = false, keepHistory = false, focused = active, suspendInput = false, peeking = false, running, remote = false, startedAt, fontSize, lineHeight = 1.35, scrollSpeed = 'standard', theme, cursorBlink, pane, panePlacement, gridState = null, header, overlay, footer, onFilesPaste, writers, pending, handles, bridge }: {
  sessionId: string;
  toolId: string;
  /** Start time (ms). A replay of a session this young still answers its device queries. */
  startedAt?: number;
  label: string;
  active: boolean;
  backgroundScrollback: number;
  /** Allow a bounded warm renderer only while the workbench is visible. */
  keepRendererWarm?: boolean;
  /** Covered for a while by another view of the workbench: its history is not trimmed like a background pane's. */
  keepHistory?: boolean;
  focused?: boolean;
  /** The terminal stays active, but key and paste input must not reach the PTY. */
  suspendInput?: boolean;
  /** Show this inactive terminal over the current one. The host node stays put, and it does not become active. */
  peeking?: boolean;
  running: boolean;
  /** A remote PTY pays a round trip for every resize, so layout storms are collapsed. */
  remote?: boolean;
  /** Synchronized PTY dimensions and width ownership from `cliora:session-grid` (R6). */
  gridState?: SessionGridEvent | null;
  /** Bytes travel through staging/upload, never a simulated key. */
  onFilesPaste?: (inputs: { name: string; encodeBytes: () => Promise<string> }[]) => void;
  fontSize: number;
  lineHeight?: number;
  scrollSpeed?: TerminalScrollSpeed;
  theme: TerminalTheme;
  cursorBlink: boolean;
  pane?: number;
  panePlacement?: CSSProperties;
  header?: ReactNode;
  overlay?: ReactNode;
  footer?: ReactNode;
  writers: MutableRefObject<Map<string, (chunk: OutputChunk) => void>>;
  pending: MutableRefObject<PendingTerminalOutput>;
  handles: MutableRefObject<Map<string, TerminalHandle>>;
  bridge: MutableRefObject<TerminalBridge>;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const linksRef = useRef<TerminalLinks | null>(null);
  const linkHintRef = useRef('');
  linkHintRef.current = t('sessions.openLinkHint', { modifier: MAC ? '⌘' : 'Ctrl' });
  const pasteEncodeErrorRef = useRef('');
  pasteEncodeErrorRef.current = t('sessions.pasteImageEncodeFailed');
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const fitNowRef = useRef<(() => void) | null>(null);
  // The last grid sent to the PTY. A one-row proposal with no real height change is glyph
  // measurement noise; applying it makes a live TUI redraw and the view jumps.
  const fitLockRef = useRef({ cols: 0, rows: 0, width: 0, height: 0 });
  // The grid the PTY last received. Switching back to a session must not re-send an
  // unchanged grid: the CLI treats every resize as a reason to redraw.
  const ptyGridRef = useRef({ cols: 0, rows: 0 });
  const webglRef = useRef<TerminalWebglLifecycle | null>(null);
  const renderPauseRef = useRef<TerminalRenderPause | null>(null);
  // The pane is hidden exactly when it is neither active nor peeked (see the root element).
  const shownRef = useRef(active || peeking);
  shownRef.current = active || peeking;
  const viewportRef = useRef<HTMLElement | null>(null);
  const userScrollRef = useRef(false);
  const findStateRef = useRef<{ matches: TerminalMatch[]; activeIndex: number } | null>(null);
  const [, setScrollVersion] = useState(0);
  const imeRef = useRef<TerminalIme | null>(null);
  const colorSchemeRef = useRef<ReturnType<typeof reportColorScheme> | null>(null);
  const reportedThemeRef = useRef(theme);
  const startedAtRef = useRef(startedAt);
  startedAtRef.current = startedAt;
  const activeRef = useRef(active);
  const gridStateRef = useRef<SessionGridEvent | null>(gridState);
  gridStateRef.current = gridState;
  const backgroundScrollbackRef = useRef(backgroundScrollback);
  backgroundScrollbackRef.current = backgroundScrollback;
  const focusedRef = useRef(focused);
  const suspendInputRef = useRef(suspendInput);
  const runningRef = useRef(running);
  const endActivityRef = useRef<(() => void) | null>(null);
  const remoteRef = useRef(remote);
  const imagePasteRef = useRef(onFilesPaste);
  const fontSizeRef = useRef(fontSize);
  const lineHeightRef = useRef(lineHeight);
  const scrollSpeedRef = useRef(scrollSpeed);
  const themeRef = useRef(theme);
  activeRef.current = active;
  focusedRef.current = focused;
  suspendInputRef.current = suspendInput;
  runningRef.current = running;
  remoteRef.current = remote;
  imagePasteRef.current = onFilesPaste;
  fontSizeRef.current = fontSize;
  lineHeightRef.current = lineHeight;
  scrollSpeedRef.current = scrollSpeed;
  themeRef.current = theme;

  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const term = new Terminal({
      fontFamily: monoFont(),
      fontSize: fontSizeRef.current,
      lineHeight: lineHeightRef.current,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: 'bar',
      cursorWidth: 2,
      cursorInactiveStyle: 'outline',
      disableStdin: !runningRef.current,
      scrollback: activeRef.current ? TERMINAL_SCROLLBACK_ACTIVE : backgroundScrollbackRef.current,
      scrollOnUserInput: true,
      smoothScrollDuration: 0,
      scrollSensitivity: TERMINAL_SCROLL_MULTIPLIER[scrollSpeedRef.current] ?? TERMINAL_SCROLL_MULTIPLIER.standard,
      fastScrollSensitivity: 5,
      macOptionIsMeta: true,
      allowProposedApi: true,
      // Screen reader mode drops insertText. A Chinese IME can then commit letters
      // but never digits, punctuation, space, or Enter. Automation still reads the
      // accessibility tree, so keep the mode only there.
      screenReaderMode: navigator.webdriver === true,
      rescaleOverlappingGlyphs: true,
      minimumContrastRatio: contrastFloor(themeRef.current),
      theme: terminalTheme(themeRef.current),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(node);
    if (term.textarea) term.textarea.disabled = !activeRef.current || !runningRef.current || suspendInputRef.current;
    webglRef.current = new TerminalWebglLifecycle(term, () => new WebglAddon());
    // A hidden pane keeps parsing and answering protocol queries, but must not
    // redraw rows for every scrolled line (see terminalRenderPause.ts).
    const renderPause = new TerminalRenderPause(term);
    if (!shownRef.current) renderPause.pause();
    renderPauseRef.current = renderPause;
    termRef.current = term;
    fitRef.current = fit;
    let disposed = false;
    // One owner for the replay window: bells, clipboard writes and device replies all ask it.
    const replies = guardReplayReplies(term);

    // The IME candidate window follows xterm's hidden textarea. xterm only moves it
    // when the cursor moves, so a terminal that was hidden, replayed, or scrolled
    // keeps a stale spot (or its initial -9999em), and a TUI redraw that parks the
    // cursor elsewhere drags the candidate window along mid-composition. One owner
    // places the textarea: it follows the input cell, stays inside the screen, and
    // holds still for the whole composition.
    // Composition commits are one transaction each (see terminalIme.ts).
    const ime = createTerminalIme(term, {
      available: () => !disposed && activeRef.current,
      ownsInput: () => !disposed && activeRef.current && runningRef.current && !!term.textarea && document.activeElement === term.textarea,
      host: node,
    });
    imeRef.current = ime;
    const cursorSub = term.onCursorMove(() => ime.schedule());
    let acceptLive = false;
    let replayReady = false;
    const liveOutput: TerminalLiveOutput = new TerminalLiveOutput((value) => {
      bridge.current.outputActive(sessionId, value);
      // A working screen that is no longer believed must not keep hiding the program's own report.
      if (!value && liveOutput.still) projectCommand();
    }, () => bridge.current.inView(sessionId), uiAdapterFor(toolId).terminalStillMs);
    const activity = uiAdapterFor(toolId).terminalActivity;
    const semantics = uiAdapterFor(toolId).terminalSemantics;
    let terminalTitle = '';
    let knownActivity: boolean | null = null;
    let pendingLiveOutput = false;
    let lastScreen = '';
    let activityTimer = 0;
    let publishedTitle = '';
    let publishedSemantics = '';
    // Stream offset past the newest byte already written. Live events and the replay
    // overlap around mount; offsets let each byte reach xterm exactly once.
    let streamEnd: number | null = null;
    const links = registerTerminalLinks(term, {
      mac: MAC,
      hint: () => linkHintRef.current,
      open: async (url) => {
        if (nativeAvailable) await native.openExternalUrl(url);
        else window.open(url, '_blank', 'noopener,noreferrer');
      },
      openPath: nativeAvailable ? (path) => native.openWorkbenchPath(sessionId, path) : undefined,
      onError: (error) => bridge.current.linkError(error),
      hintHost: () => bridge.current.linkHintHost(),
    });
    linksRef.current = links;
    void resolveWindowsPty().then((info) => { if (!disposed && info) term.options.windowsPty = info; });

    // Keep sustained output batched, but do not delay the response to input by
    // another frame. xterm still owns parsing and rendering its write queue.
    const frameChunks: Uint8Array[] = [];
    let frameBytes = 0;
    let flushScheduled = false;
    let flushTimer = 0;
    let awaitingInputResponse = false;
    const flushWrites = () => {
      flushScheduled = false;
      window.clearTimeout(flushTimer);
      frameBytes = 0;
      if (disposed) { frameChunks.length = 0; return; }
      if (!frameChunks.length) return;
      const merged = frameChunks.length === 1 ? frameChunks[0] : concatBytes(frameChunks);
      frameChunks.length = 0;
      try { writeTerminalBytes(term, merged); }
      catch { /* Malformed bytes stay out of the terminal. */ }
    };
    const scheduleWriteBytes = (bytes: Uint8Array) => {
      if (!bytes.length || disposed) return;
      frameChunks.push(bytes);
      frameBytes += bytes.byteLength;
      // A background WebView can throttle timers while the PTY keeps writing.
      // Flush the batch at the byte limit even if its timer has not run yet.
      if (frameBytes >= 128 * 1024) {
        flushWrites();
        return;
      }
      if (flushScheduled) return;
      flushScheduled = true;
      // Parsing must continue while hidden, including terminal protocol replies,
      // but background terminals can coalesce over a wider window to cut DOM/GC churn.
      if (awaitingInputResponse) {
        awaitingInputResponse = false;
        queueMicrotask(flushWrites);
      } else {
        const delay = activeRef.current || (frameChunks.length === 1 && bytes.length < 64)
          ? ACTIVE_WRITE_FLUSH_MS
          : HIDDEN_WRITE_FLUSH_MS;
        flushTimer = window.setTimeout(flushWrites, delay);
      }
    };
    const writeChunk = (chunk: OutputChunk, isLive = false) => {
      if (!chunk.data || disposed) return;
      try {
        const fresh = bytesPastEnd(decodeBase64(chunk.data), chunk.offset, streamEnd);
        streamEnd = fresh.end;
        if (isLive && fresh.bytes.length > 0) pendingLiveOutput = true;
        scheduleWriteBytes(fresh.bytes);
      } catch { /* Malformed bytes stay out of the terminal. */ }
    };
    const publish = (chunk: OutputChunk) => {
      if (acceptLive) writeChunk(chunk, true);
      // A slow replay used to collect an unbounded per-terminal array. Share
      // the existing byte/session limits while mounting as well as unmounted.
      else pending.current.push(sessionId, chunk);
    };
    writers.current.set(sessionId, publish);

    const pendingInput: Uint8Array[] = [];
    let inputScheduled = false;
    const flushInput = () => {
      inputScheduled = false;
      if (disposed || !pendingInput.length) return;
      const merged = pendingInput.length === 1 ? pendingInput[0] : concatBytes(pendingInput);
      pendingInput.length = 0;
      void native.writeWorkbenchSession(sessionId, encodeBase64(merged)).catch((error) => bridge.current.writeError(error));
    };
    const sendToPty = (data: string, binary = false) => {
      // xterm also emits device/cursor replies here. Hidden live terminals must
      // answer them; the textarea and key/paste handlers gate user input.
      // A microtask merges a paste or a burst of reports into one PTY write
      // without holding a single key or a cursor reply for a frame.
      if (!runningRef.current || !data) return;
      awaitingInputResponse = true;
      if (!binary && (data.includes('\r') || data.includes('\n'))) liveOutput.submit();
      // Device replies and navigation keys start with an escape; anything else is typed text.
      else if (!binary && !data.startsWith('\x1b')) liveOutput.typing();
      pendingInput.push(ptyBytes(data, binary));
      if (inputScheduled) return;
      inputScheduled = true;
      queueMicrotask(flushInput);
    };

    const copySelection = () => {
      const selected = term.getSelection();
      if (!selected) return false;
      void writeClipboard(selected).then((ok) => { if (ok) bridge.current.copied(); });
      term.clearSelection();
      return true;
    };

    term.attachCustomKeyEventHandler((event) => {
      if (!activeRef.current || suspendInputRef.current) return false;
      // Every key inside an open composition belongs to the IME, whatever keyCode WebView2 reports.
      if (terminalYieldsToIme(event) || ime.composing()) return true;
      const action = terminalKeyAction(event, { hasSelection: term.hasSelection(), canSwitch: bridge.current.canSwitch(), mac: MAC });
      if (!action) return true;
      if (event.type !== 'keydown') return false;
      if (action.kind === 'paste') return false;
      event.preventDefault();
      event.stopPropagation();
      if (action.kind === 'send') sendToPty(action.data);
      else if (action.kind === 'copy') copySelection();
      else bridge.current.shortcut(action.action);
      return false;
    });

    // Wheel accumulators for normal-buffer scrollback and mouse-tracking TUIs (Codex, Claude, Grok, tmux).
    const viewportWheel = createWheelAccumulator();
    const appWheel = createWheelAccumulator();
    let appWheelTimer = 0;
    let appWheelRemaining = 0;
    let appWheelDirection: -1 | 1 = 1;
    let appWheelPayload: { col: number; row: number; x: number; y: number; ctrl: boolean; alt: boolean; shift: boolean } | null = null;
    const cancelAppWheel = () => {
      window.clearTimeout(appWheelTimer);
      appWheelTimer = 0;
      appWheelRemaining = 0;
      appWheelPayload = null;
    };
    const triggerAppWheelStep = (): boolean => {
      if (disposed || !appWheelPayload) return false;
      const mode = term.modes.mouseTrackingMode;
      if (mode !== 'vt200' && mode !== 'drag' && mode !== 'any') return false;
      const core = (term as unknown as {
        _core?: {
          coreMouseService?: {
            triggerMouseEvent?: (event: {
              col: number; row: number; x: number; y: number;
              button: number; action: number; ctrl: boolean; alt: boolean; shift: boolean;
            }) => boolean;
          };
        };
      })._core;
      const trigger = core?.coreMouseService?.triggerMouseEvent;
      if (typeof trigger !== 'function') return false;
      return trigger.call(core!.coreMouseService, {
        ...appWheelPayload,
        button: 4,
        action: appWheelDirection < 0 ? 0 : 1,
      });
    };
    const pumpAppWheel = () => {
      appWheelTimer = 0;
      if (disposed || appWheelRemaining <= 0) { cancelAppWheel(); return; }
      appWheelRemaining -= 1;
      if (!triggerAppWheelStep()) { cancelAppWheel(); return; }
      if (appWheelRemaining > 0) {
        appWheelTimer = window.setTimeout(pumpAppWheel, APP_WHEEL_PACE_MS);
      }
    };
    const dispatchAppWheel = (event: WheelEvent): boolean => {
      const screenEl = term.element?.querySelector<HTMLElement>('.xterm-screen');
      const core = (term as unknown as {
        _core?: {
          _mouseService?: { getMouseReportCoords?: (ev: MouseEvent, el: HTMLElement) => { col: number; row: number; x: number; y: number } | undefined };
          coreMouseService?: { triggerMouseEvent?: (ev: unknown) => boolean };
        };
      })._core;
      if (!screenEl || typeof core?._mouseService?.getMouseReportCoords !== 'function' || typeof core?.coreMouseService?.triggerMouseEvent !== 'function') {
        return false;
      }
      const coords = core._mouseService.getMouseReportCoords(event, screenEl);
      if (!coords) return false;
      const rowHeight = screenEl.clientHeight / Math.max(1, term.rows);
      const result = computeAppWheelSteps(appWheel, event, {
        rowHeight,
        rows: term.rows,
        speed: scrollSpeedRef.current,
      });
      event.preventDefault();
      if (!result) return true;
      if (appWheelRemaining > 0 && appWheelDirection !== result.direction) cancelAppWheel();
      appWheelDirection = result.direction;
      appWheelPayload = {
        col: coords.col,
        row: coords.row,
        x: coords.x,
        y: coords.y,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
      };
      // Send the first step immediately for zero-latency feedback; pace extra steps
      // so each report travels as its own clean packet (preserving tmux escape-time safety).
      triggerAppWheelStep();
      if (result.steps > 1) {
        appWheelRemaining = Math.min(8, appWheelRemaining + result.steps - 1);
        if (!appWheelTimer) appWheelTimer = window.setTimeout(pumpAppWheel, APP_WHEEL_PACE_MS);
      }
      return true;
    };

    // Normal-buffer scrollback: scroll by whole rows with configured scroll speed.
    // Writing scrollTop up to scrollHeight lands in unused host pixels, and the next
    // redraw rounds onto another row and paints the previous frame on top.
    const wheelScrollViewport = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      const viewport = term.element?.querySelector<HTMLElement>('.xterm-scrollable-element');
      if (!viewport) return;
      userScrollRef.current = true;
      const rowHeight = viewport.clientHeight / Math.max(1, term.rows);
      const steps = computeViewportWheelLines(viewportWheel, event, {
        rowHeight,
        viewportHeight: viewport.clientHeight,
        speed: scrollSpeedRef.current,
      });
      if (steps !== 0) term.scrollLines(steps);
      event.preventDefault();
    };

    const pasteFiles = (files: File[]) => {
      if (!runningRef.current || !files.length) return;
      const encodeFailed = pasteEncodeErrorRef.current;
      imagePasteRef.current?.(files.map((file, index) => ({
        name: file.type.startsWith('image/') ? pasteImageName(new Date(Date.now() + index)) : file.name,
        encodeBytes: async () => {
          try {
            return encodeBase64(file.type.startsWith('image/')
              ? await encodePastedImagePng(file) : new Uint8Array(await file.arrayBuffer()));
          } catch (error) {
            if (file.type.startsWith('image/')) throw new Error(encodeFailed);
            throw error;
          }
        },
      })));
    };
    // Route clipboard content, not keys. Text keeps xterm's normal paste path;
    // binary files preserve their bytes and names.
    const onPaste = (event: ClipboardEvent) => {
      if (!activeRef.current || suspendInputRef.current) { event.preventDefault(); event.stopPropagation(); return; }
      const data = event.clipboardData;
      if (!data) return;
      const text = data.getData('text/plain');
      if (text) return;
      const files = Array.from(data.files);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      pasteFiles(files);
    };
    node.addEventListener('paste', onPaste, true);
    node.addEventListener('pointerleave', cancelAppWheel);

    // Keep the IME helper's caret positioning from scrolling the window or any ancestor.
    const resetAncestorScroll = (event: Event) => {
      if (!activeRef.current || !node.isConnected || node.offsetParent === null) return;
      const target = event.target === document ? document.scrollingElement : event.target;
      if (!(target instanceof Element) || target === node || !target.contains(node)) return;
      if (target.scrollLeft) target.scrollLeft = 0;
      if (target.scrollTop) target.scrollTop = 0;
      ime.schedule();
    };
    document.addEventListener('scroll', resetAncestorScroll, true);

    const bellSub = term.onBell(() => {
      // History already rang when it was live; restoring a session must not ring again.
      if (!disposed && !replies.replaying) bridge.current.bell(sessionId);
    });
    const titleSub = term.onTitleChange((title) => {
      terminalTitle = title;
    });
    const gridSub = term.onResize(({ cols, rows }) => {
      if (!disposed) bridge.current.grid(sessionId, cols, rows);
    });
    let awayFromBottom = false;
    let followFrame = 0;
    let scrollUiFrame = 0;
    const viewport = term.element?.querySelector<HTMLElement>('.xterm-scrollable-element');
    viewportRef.current = viewport ?? null;
    if (viewport) viewport.id = `terminal-viewport-${sessionId}`;
    const isAwayFromBottom = () => {
      const buffer = term.buffer.active;
      return buffer.type === 'normal'
        && buffer.viewportY < buffer.baseY;
    };
    const trackWheelIntent = (event: WheelEvent) => {
      if (!event.deltaY || term.buffer.active.type !== 'normal') return;
      const mode = term.modes.mouseTrackingMode;
      const appOwnsWheel = mode === 'vt200' || mode === 'drag' || mode === 'any';
      if (!appOwnsWheel || event.shiftKey || (userScrollRef.current && isAwayFromBottom())) userScrollRef.current = true;
    };
    // xterm's virtual viewport consumes native scrolling before the terminal's
    // bubbling wheel handler. Record intent before that internal propagation stop.
    node.addEventListener('wheel', trackWheelIntent, { capture: true, passive: true });
    // Grok and other fullscreen TUIs enable mouse-wheel reporting and scroll their own
    // transcript. Taking that wheel moves xterm's viewport instead, so the view opens a
    // blank gap and the CLI never receives the scroll. Shift+wheel still reads the
    // normal-buffer scrollback. An alternate screen without wheel reporting must not
    // turn the wheel into arrow keys.
    const handleWheel = (event: WheelEvent, inMargin = false) => {
      if (event.deltaY === 0) return true;
      const alternate = term.buffer.active.type === 'alternate';
      const mode = term.modes.mouseTrackingMode;
      const appOwnsWheel = mode === 'vt200' || mode === 'drag' || mode === 'any';
      if (!alternate && event.shiftKey) {
        wheelScrollViewport(event);
        return false;
      }
      if (appOwnsWheel) {
        if (!alternate && userScrollRef.current && isAwayFromBottom()) {
          wheelScrollViewport(event);
          return false;
        }
        // Accelerate mouse-tracking TUI wheel events (Codex, Claude Code, Grok, tmux)
        // so both discrete mouse wheels and macOS trackpads scroll smoothly and briskly.
        if (dispatchAppWheel(event)) return false;
        return true;
      }
      if (!alternate) {
        userScrollRef.current = true;
        if (!inMargin) return true;
        wheelScrollViewport(event);
        return false;
      }
      event.preventDefault();
      return false;
    };
    term.attachCustomWheelEventHandler(handleWheel);
    // A split or a display change can move the painted grid away from a
    // stationary pointer. The surrounding padding and our scrollbar still
    // belong to this pane, while overlaid controls keep their own scrolling.
    const paneBody = node.parentElement;
    const onMarginWheel = (event: WheelEvent) => {
      const target = event.target;
      if (!activeRef.current || suspendInputRef.current || !(target instanceof Element)) return;
      if (target === paneBody || target === node || target.closest('[role="scrollbar"]')?.parentElement === paneBody) {
        handleWheel(event, true);
      }
    };
    paneBody?.addEventListener('wheel', onMarginWheel, { passive: false });
    let scrollSnapshot = '';
    const reportScroll = () => {
      if (disposed) return;
      if (activeRef.current) ime.schedule();
      const buffer = term.buffer.active;
      const snapshot = activeRef.current ? `${buffer.type}:${buffer.baseY}:${buffer.viewportY}:${term.rows}:${viewportRef.current?.clientHeight ?? 0}` : '';
      // A spinner redraw usually leaves the scroll geometry unchanged. Avoid
      // scheduling a React commit for every parsed output chunk in that case.
      if (activeRef.current && snapshot !== scrollSnapshot && !scrollUiFrame) {
        scrollUiFrame = requestAnimationFrame(() => {
          scrollUiFrame = 0;
          if (!disposed) {
            scrollSnapshot = snapshot;
            setScrollVersion((version) => version + 1);
          }
        });
      }
      // The public buffer reports the virtual viewport's authoritative position.
      // xterm 6 no longer uses a native DOM scrollTop for terminal history.
      const atBottom = !isAwayFromBottom();
      if (awayFromBottom && atBottom) userScrollRef.current = false;
      const away = userScrollRef.current && !atBottom;
      if (away && activeRef.current) scheduleRepaint();
      if (away === awayFromBottom) return;
      awayFromBottom = away;
      if (away) node.dataset.scrollAway = 'true';
      else delete node.dataset.scrollAway;
      bridge.current.scrolled(sessionId, away);
    };
    let repaintTimer = 0;
    const scheduleRepaint = () => {
      window.clearTimeout(repaintTimer);
      repaintTimer = window.setTimeout(() => {
        if (!disposed) term.refresh(0, Math.max(0, term.rows - 1));
      }, 40);
    };
    const scrollToLatest = () => {
      if (disposed) return;
      userScrollRef.current = false;
      term.scrollToBottom();
      cancelAnimationFrame(followFrame);
      const applyLatest = () => {
        followFrame = 0;
        if (disposed || userScrollRef.current) return;
        term.scrollToBottom();
        reportScroll();
      };
      followFrame = requestAnimationFrame(applyLatest);
      reportScroll();
    };
    const scrollSub = term.onScroll(reportScroll);
    const inspectActivity = () => {
      activityTimer = 0;
      if (disposed) return;
      const buffer = term.buffer.active;
      // Only CLI-specific footer readers need these rows; the scrollback buffer is never inspected.
      // An inline TUI starts at the top of a fresh terminal, so the footer ends at the last drawn row.
      let footerEnd = term.rows;
      if (activity || semantics) while (footerEnd > 12 && !buffer.getLine(buffer.baseY + footerEnd - 1)?.translateToString(true).trim()) footerEnd -= 1;
      const footer = activity || semantics ? Array.from({ length: Math.min(term.rows, 12) }, (_, row) => buffer.getLine(buffer.baseY + Math.max(0, footerEnd - 12) + row)?.translateToString(true) ?? '') : [];
      knownActivity = runningRef.current ? activity?.({ title: terminalTitle, lines: footer }) ?? null : null;
      if (semantics) {
        const read = semantics({ title: terminalTitle, lines: footer });
        // Publish the facts the workbench acts on: asks for a person and waits for input. The
        // screen text changes on every repaint, and a new screen is not a new fact.
        const key = read ? [read.attention ?? '', read.inputReady ?? ''].join('|') : 'none';
        if (key !== publishedSemantics) {
          publishedSemantics = key;
          if (!disposed) bridge.current.semantics(sessionId, read);
        }
      }
      if (!runningRef.current) {
        lastScreen = '';
        liveOutput.end();
      } else {
        const screen = Array.from({ length: term.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '').join('\n');
        let change: ScreenChange = 'none';
        if (pendingLiveOutput && screen !== lastScreen) {
          change = lastScreen && screen.replace(/[\d\s]+/g, ' ') === lastScreen.replace(/[\d\s]+/g, ' ') ? 'digits' : 'content';
        }
        lastScreen = screen;
        liveOutput.screen(knownActivity, change);
        if (change === 'digits') liveOutput.tick(); else if (change === 'content') liveOutput.output();
      }
      projectCommand();
      pendingLiveOutput = false;
      if (publishedTitle !== terminalTitle) {
        publishedTitle = terminalTitle;
        bridge.current.title(sessionId, terminalTitle);
      }
    };
    const parsedSub = term.onWriteParsed(() => {
      // Coalesce output bursts across many xterm parse callbacks. The timer is
      // demand-driven, including when hidden, and leaves no idle polling loop.
      if (!activityTimer) activityTimer = window.setTimeout(inspectActivity, activeRef.current ? ACTIVE_ACTIVITY_INSPECT_MS : HIDDEN_ACTIVITY_INSPECT_MS);
      // Do not start a second animation frame when xterm already follows the
      // last row. Keep the deferred correction for a genuinely moved viewport.
      if (activeRef.current && !awayFromBottom && !userScrollRef.current && term.buffer.active.viewportY < term.buffer.active.baseY) scrollToLatest();
      reportScroll();
      bridge.current.outputWritten(sessionId);
    });

    const MAX_FIND_DECORATIONS = 500;
    const findDisposables: IDisposable[] = [];
    const clearFindDecorations = () => {
      while (findDisposables.length) {
        try { findDisposables.pop()?.dispose(); } catch { /* Already disposed. */ }
      }
    };
    const bufferChangeSub = term.buffer.onBufferChange(() => {
      clearFindDecorations();
      if (!disposed) setScrollVersion((version) => version + 1);
    });

    const handle: TerminalHandle = {
      size: () => ({ cols: term.cols, rows: term.rows }),
      proposeSize: () => {
        if (disposed) return null;
        const dims = fit.proposeDimensions();
        if (dims && dims.cols >= 2 && dims.rows >= 1) return { cols: dims.cols, rows: dims.rows };
        return { cols: term.cols, rows: term.rows };
      },
      focus: () => { if (!disposed) term.focus(); },
      clear: () => { if (!disposed) term.clear(); },
      scrollToBottom: scrollToLatest,
      selectAll: () => { if (!disposed) term.selectAll(); },
      hasSelection: () => !disposed && term.hasSelection(),
      getSelection: () => (!disposed && term.hasSelection() ? term.getSelection() : ''),
      clearSelection: () => { if (!disposed) term.clearSelection(); },
      copySelection: () => !disposed && copySelection(),
      seen: () => liveOutput.seen(),
      paste: (text: string) => { if (!disposed && activeRef.current && runningRef.current && text) term.paste(text); },
      get bracketedPaste() { return term.modes.bracketedPasteMode; },
      pasteFiles,
      pasteAttachments: async (payloads: string[]) => {
        if (disposed || !runningRef.current) throw new Error('Session is no longer running');
        // Preserve each attachment's protocol boundary; never append Enter.
        // Hidden panes can finish their uploads without stealing focus.
        const clean = payloads.filter(Boolean).map((text) => text.replace(/\x1b/g, ''));
        const text = term.modes.bracketedPasteMode
          ? clean.map((part) => `\x1b[200~${part}\x1b[201~`).join('')
          : clean.join(' ');
        const bytes = concatBytes([...pendingInput.splice(0), new TextEncoder().encode(text)]);
        await native.writeWorkbenchSession(sessionId, encodeBase64(bytes));
      },
      readOutput: () => {
        if (disposed) return '';
        if (term.hasSelection()) {
          const selected = term.getSelection().trim();
          if (selected) return selected;
        }
        const buffer = term.buffer.active;
        const lines: string[] = [];
        for (let row = 0; row < buffer.length; row += 1) {
          const line = buffer.getLine(row);
          if (line) lines.push(line.translateToString(true));
        }
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        return lines.join('\n');
      },
      getRecentFailureOutput: () => {
        if (disposed) return { text: '', exitCode: null, fromMarker: false };
        const buffer = term.buffer.active;
        const sliceLines = (startRow: number, endRow: number): string => {
          const from = Math.max(0, startRow);
          const to = Math.min(buffer.length - 1, endRow);
          const collected: string[] = [];
          for (let row = from; row <= to; row += 1) {
            const line = buffer.getLine(row);
            if (line) collected.push(line.translateToString(true));
          }
          while (collected.length && !collected[0].trim()) collected.shift();
          while (collected.length && !collected[collected.length - 1].trim()) collected.pop();
          return collected.join('\n');
        };
        if (lastFailedRange) {
          const startRow = lastFailedRange.startMarker && !lastFailedRange.startMarker.isDisposed && lastFailedRange.startMarker.line >= 0
            ? lastFailedRange.startMarker.line
            : lastFailedRange.startLine;
          const endRow = lastFailedRange.endMarker && !lastFailedRange.endMarker.isDisposed && lastFailedRange.endMarker.line >= 0
            ? lastFailedRange.endMarker.line
            : lastFailedRange.endLine;
          const marked = sliceLines(startRow, Math.max(startRow, endRow));
          if (marked) {
            return { text: marked, exitCode: lastFailedRange.exitCode, fromMarker: true };
          }
        }
        // Fallback when shell integration OSC 133 is absent: take trailing ~80 non-empty buffer lines.
        const end = buffer.length - 1;
        const start = Math.max(0, end - 79);
        return { text: sliceLines(start, end), exitCode: null, fromMarker: false };
      },
      findMatches: (query: string, caseSensitive = false) => {
        if (disposed) return [];
        return findBufferMatches(term.buffer.active, query, { caseSensitive, cols: term.cols });
      },
      highlightMatches: (matches: TerminalMatch[], activeIndex: number) => {
        findStateRef.current = matches.length ? { matches, activeIndex } : null;
        clearFindDecorations();
        if (!disposed && matches.length > 0 && term.buffer.active.type === 'normal') {
          const buffer = term.buffer.active;
          const cursorLine = buffer.baseY + buffer.cursorY;
          let start = 0;
          let end = matches.length;
          if (matches.length > MAX_FIND_DECORATIONS) {
            const center = Math.max(0, Math.min(matches.length - 1, activeIndex));
            start = Math.max(0, Math.min(matches.length - MAX_FIND_DECORATIONS, center - Math.floor(MAX_FIND_DECORATIONS / 2)));
            end = start + MAX_FIND_DECORATIONS;
          }
          for (let index = start; index < end; index += 1) {
            const match = matches[index];
            const isActive = index === activeIndex;
            const spans = match.spans?.length ? match.spans : [{ row: match.row, col: match.col, length: match.length }];
            for (const span of spans) {
              try {
                const marker = term.registerMarker(span.row - cursorLine);
                if (!marker || marker.isDisposed) continue;
                findDisposables.push(marker);
                const decoration = term.registerDecoration({
                  marker,
                  x: Math.max(0, span.col),
                  width: Math.max(1, span.length),
                  height: 1,
                  layer: isActive ? 'top' : 'bottom',
                });
                if (!decoration) continue;
                findDisposables.push(decoration);
                decoration.onRender((element) => {
                  element.dataset.termFindMatch = isActive ? 'current' : 'other';
                  element.classList.add(styles.termFindDecoration);
                  element.classList.toggle(styles.termFindDecorationCurrent, isActive);
                });
              } catch { /* Buffer may have scrolled or switched while decorating. */ }
            }
          }
        }
        if (!disposed) setScrollVersion((version) => version + 1);
      },
      revealMatch: (match: TerminalMatch | null) => {
        if (disposed) return;
        if (!match) {
          term.clearSelection();
          return;
        }
        try {
          userScrollRef.current = true;
          term.select(match.col, match.row, match.length);
          term.scrollToLine(Math.max(0, match.row - 3));
          reportScroll();
        } catch { /* The buffer may have changed since this match was found. */ }
      },
    };
    handles.current.set(sessionId, handle);

    const colorScheme = reportColorScheme(term, { scheme: () => themeRef.current, send: (reply) => sendToPty(reply), replaying: () => replies.replaying });
    colorSchemeRef.current = colorScheme;
    const subscription = term.onData((data) => sendToPty(data));
    // xterm emits legacy mouse reports through onBinary. Those bytes are not UTF-8:
    // a column past 95 is 128 or higher, and encoding it as text makes the click
    // and the wheel look like a different sequence, so the CLI ignores both.
    const binarySubscription = term.onBinary((data) => sendToPty(data, true));
    // Claude Code copies with OSC 52. xterm does not apply that sequence itself.
    const osc52 = term.parser.registerOscHandler(52, (data) => {
      const text = textFromOsc52(data);
      // Restored history must not touch the clipboard a second time.
      if (text && !replies.replaying) void writeClipboard(text).then((ok) => { if (ok && !disposed) bridge.current.copied(); });
      return true;
    });
    let reportedDirectory = '';
    const reportDirectory = (data: string) => {
      const directory = terminalWorkingDirectory(data);
      if (!directory || directory === reportedDirectory) return true;
      reportedDirectory = directory;
      bridge.current.directory(sessionId, directory);
      return true;
    };
    const osc7 = term.parser.registerOscHandler(7, reportDirectory);
    const osc1337 = term.parser.registerOscHandler(1337, reportDirectory);
    // Command phase (OSC 133) and program progress (OSC 9;4) belong to this terminal alone, so a
    // split pane reports its own command while the other keeps its state.
    let command: TerminalCommandState = idleCommandState;
    let publishedCommand = commandStateKey(command);
    let programState = command.program?.state;
    const publishCommand = (next: TerminalCommandState) => {
      if (next === command) return;
      command = next;
      projectCommand();
    };
    // Marks and screen reads arrive separately; either one can change what the workbench is told.
    const projectCommand = () => {
      const shown = withScreenActivity(command, liveOutput.still ? null : knownActivity);
      const key = commandStateKey(shown);
      // An identical repaint of the same marks is not new evidence.
      if (key === publishedCommand) return;
      publishedCommand = key;
      if (disposed) return;
      const previousState = programState;
      programState = shown.program?.state;
      bridge.current.command(sessionId, shown);
      // A lost transport or replayed history also changes the report, but ends no turn here.
      if (previousState === 'working' && (programState === 'done' || programState === 'idle' || programState === 'error')
        && runningRef.current && replayReady && !replies.replaying) liveOutput.finished();
    };
    endActivityRef.current = () => {
      knownActivity = null;
      liveOutput.end();
      projectCommand();
    };
    const programs = new TerminalProgramStatuses();
    let currentCommandStart: { marker: ReturnType<Terminal['registerMarker']> | null; line: number } | null = null;
    let lastFailedRange: {
      startMarker: ReturnType<Terminal['registerMarker']> | null;
      endMarker: ReturnType<Terminal['registerMarker']> | null;
      startLine: number;
      endLine: number;
      exitCode: number | null;
    } | null = null;
    const disposeMarker = (marker: ReturnType<Terminal['registerMarker']> | null | undefined) => {
      try { if (marker && !marker.isDisposed) marker.dispose(); } catch { /* ignore */ }
    };
    const clearCommandMarkers = () => {
      disposeMarker(currentCommandStart?.marker);
      currentCommandStart = null;
      disposeMarker(lastFailedRange?.startMarker);
      disposeMarker(lastFailedRange?.endMarker);
      lastFailedRange = null;
    };
    const commandMarker = (data: string) => {
      const marker = parseCommandMarker(data);
      if (!marker) return false;
      const cursorLine = term.buffer.active.baseY + term.buffer.active.cursorY;
      if (marker.kind === 'prompt') {
        programs.prompt();
      } else if (marker.kind === 'executing') {
        liveOutput.boundary();
        disposeMarker(currentCommandStart?.marker);
        let startMarker: ReturnType<Terminal['registerMarker']> | null = null;
        try { startMarker = term.registerMarker(0) ?? null; } catch { /* ignore */ }
        currentCommandStart = { marker: startMarker, line: cursorLine };
      } else if (marker.kind === 'finished') {
        if (marker.exitCode != null && marker.exitCode !== 0 && currentCommandStart) {
          disposeMarker(lastFailedRange?.startMarker);
          disposeMarker(lastFailedRange?.endMarker);
          let endMarker: ReturnType<Terminal['registerMarker']> | null = null;
          try { endMarker = term.registerMarker(0) ?? null; } catch { /* ignore */ }
          lastFailedRange = {
            startMarker: currentCommandStart.marker,
            endMarker,
            startLine: currentCommandStart.line,
            endLine: cursorLine,
            exitCode: marker.exitCode,
          };
          currentCommandStart = null;
        } else {
          disposeMarker(currentCommandStart?.marker);
          currentCommandStart = null;
        }
      }
      publishCommand({ ...applyCommandMarker(command, marker), program: programs.current() });
      return true;
    };
    const osc133 = term.parser.registerOscHandler(133, commandMarker);
    const osc633 = term.parser.registerOscHandler(633, commandMarker);
    const osc7501 = term.parser.registerOscHandler(7501, (data) => {
      if (data === '?') {
        if (!replies.replaying) sendToPty('\x1b]7501;?\x1b\\');
      } else {
        programs.report(data);
        publishCommand({ ...command, program: programs.current() });
      }
      return true;
    });
    const programReset = term.parser.registerEscHandler({ final: 'c' }, () => {
      programs.reset();
      publishCommand(idleCommandState);
      return false;
    });
    const osc9 = term.parser.registerOscHandler(9, (data) => {
      const update = parseProgressReport(data);
      // OSC 9 also carries notifications, and an out-of-range report changes nothing; let xterm
      // treat those as ordinary OSC output.
      if (!update) return false;
      publishCommand(applyProgressReport(command, update));
      return true;
    });
    const layoutAvailable = () => {
      const workbench = node.closest<HTMLElement>('[data-term-theme]');
      return node.clientWidth >= 8 && node.clientHeight >= 8 && (!workbench || workbench.clientHeight >= 8);
    };
    let gridTimer = 0;
    let gridPending: { cols: number; rows: number } | null = null;
    const flushGrid = () => {
      gridTimer = 0;
      const next = gridPending;
      gridPending = null;
      if (!next || disposed || !runningRef.current) return;
      if (gridStateRef.current?.owner.mode === 'mobile') return;
      if (ptyGridRef.current.cols === next.cols && ptyGridRef.current.rows === next.rows) return;
      ptyGridRef.current = next;
      void native.resizeWorkbenchSession(sessionId, next.cols, next.rows).catch(() => {});
    };
    const scheduleGrid = (cols: number, rows: number) => {
      if (!runningRef.current) return;
      if (gridStateRef.current?.owner.mode === 'mobile') {
        gridPending = null;
        window.clearTimeout(gridTimer);
        gridTimer = 0;
        return;
      }
      if (ptyGridRef.current.cols === cols && ptyGridRef.current.rows === rows) {
        gridPending = null;
        window.clearTimeout(gridTimer);
        gridTimer = 0;
        return;
      }
      if (!remoteRef.current) {
        ptyGridRef.current = { cols, rows };
        void native.resizeWorkbenchSession(sessionId, cols, rows).catch(() => {});
        return;
      }
      // The local grid is already the fitted size. The remote CLI only needs the
      // size that survives the layout pass. Repeating that size must not postpone it.
      if (gridPending && gridPending.cols === cols && gridPending.rows === rows) return;
      gridPending = { cols, rows };
      window.clearTimeout(gridTimer);
      gridTimer = window.setTimeout(flushGrid, 100);
    };
    const fitNow = () => {
      if (disposed || !replayReady || !activeRef.current || !layoutAvailable()) return;
      // While a paired mobile device explicitly owns this PTY's column width (R6),
      // desktop renders the mobile-owned grid without overwriting the PTY size.
      const ownedGrid = gridStateRef.current;
      if (ownedGrid?.owner.mode === 'mobile') {
        if (ownedGrid.cols >= 2 && ownedGrid.rows >= 1) {
          if (term.cols !== ownedGrid.cols || term.rows !== ownedGrid.rows) {
            try { term.resize(ownedGrid.cols, ownedGrid.rows); } catch { /* Terminal may be disposing. */ }
          }
          ptyGridRef.current = { cols: ownedGrid.cols, rows: ownedGrid.rows };
        }
        return;
      }
      // Releasing WebGL while hidden installs xterm's DOM renderer. Its cell
      // widths differ from WebGL's pixel-rounded widths, especially at fractional
      // display scaling. Restore the visible renderer before measuring, otherwise
      // every reveal briefly resizes the PTY to the DOM grid and back.
      if (navigator.webdriver !== true) webglRef.current?.activate();
      const dims = fit.proposeDimensions();
      if (!dims) return;
      const width = node.clientWidth;
      const height = node.clientHeight;
      const locked = fitLockRef.current;
      // Glyph measurement can move the proposed grid by one row while the host
      // height is unchanged. Applying that resize makes CodeBuddy redraw its agent
      // panel, which measures again and the whole view bounces.
      const rowFlicker = locked.rows > 0
        && dims.cols === locked.cols
        && Math.abs(dims.rows - locked.rows) === 1
        && Math.abs(height - locked.height) < 8;
      if (rowFlicker) return;
      // The renderer derives its cell width from the current grid, so at some host widths the
      // proposal alternates between two column counts on every reveal (n, then n-1, then n...)
      // although the host never changed. Each resize makes the CLI redraw; keep the grid.
      const colFlicker = locked.cols > 0
        && dims.rows === locked.rows
        && Math.abs(dims.cols - locked.cols) === 1
        && Math.abs(width - locked.width) < 2
        && Math.abs(height - locked.height) < 8;
      if (colFlicker) return;
      const changed = term.cols !== dims.cols || term.rows !== dims.rows;
      if (changed) {
        const core = (term as unknown as { _core?: { _renderService?: { clear?: () => void } } })._core;
        try { core?._renderService?.clear?.(); } catch { /* The renderer can already be gone. */ }
        try { term.resize(dims.cols, dims.rows); } catch { return; }
        fitLockRef.current = { cols: term.cols, rows: term.rows, width, height };
      } else if (locked.rows === 0) {
        fitLockRef.current = { cols: term.cols, rows: term.rows, width, height };
      }
      if (term.cols < 2 || term.rows < 1) return;
      if (changed) ime.schedule();
      if (changed && !awayFromBottom) scrollToLatest();
      reportScroll();
      scheduleGrid(term.cols, term.rows);
    };
    const refreshVisibleGrid = () => {
      if (disposed || !replayReady || !activeRef.current || !layoutAvailable()) return;
      fitNow();
      // xterm 6 caches its wheel range in CSS pixels. A renderer or display
      // change can change cell metrics without resizing the character grid.
      // Rebuild the range and align it to the current buffer row before a wheel
      // delta is interpreted at the new scale.
      const viewport = (term as unknown as {
        _core?: { _viewport?: { _sync: () => void; scrollToLine: (row: number, immediate: boolean) => void } };
      })._core?._viewport;
      const row = term.buffer.active.viewportY;
      viewport?._sync();
      viewport?.scrollToLine(row, true);
      term.refresh(0, term.rows - 1);
      ime.refresh();
    };
    fitNowRef.current = refreshVisibleGrid;
    let resizeFrame = 0;
    const scheduleRefresh = () => {
      if (!activeRef.current || document.visibilityState === 'hidden' || resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; refreshVisibleGrid(); });
    };
    const observer = new ResizeObserver(scheduleRefresh);
    observer.observe(node);
    const screen = term.element?.querySelector('.xterm-screen');
    if (screen) observer.observe(screen);
    window.addEventListener('focus', scheduleRefresh);
    document.addEventListener('visibilitychange', scheduleRefresh);
    void native.replayWorkbenchSession(sessionId).then(async (payload: ReplayPayload) => {
      // The canvas has a minimum height even while the containing workbench
      // has no allocated space. Wait for that layout before interpreting legacy
      // replay: ConPTY cannot reflow history parsed into that temporary grid.
      while (!disposed && activeRef.current && !layoutAvailable()) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      if (disposed) return;
      // Interpret cursor-addressed replay at the host's grid, including when
      // this session mounts hidden. Fitting an 80-column replay later cannot
      // undo cursor movements that have already overwritten the wrong rows.
      if (typeof payload === 'object' && payload.cols && payload.rows) {
        term.resize(payload.cols, payload.rows);
        ptyGridRef.current = { cols: payload.cols, rows: payload.rows };
      } else {
        // Legacy bridges have no recorded grid. Measure before replay, as
        // parsing their entire history at the default size then expanding it
        // leaves blank rows with ConPTY's no-reflow behaviour.
        replayReady = true;
        fitNow();
      }
      const encoded = typeof payload === 'string' ? payload : typeof payload?.dataBase64 === 'string' ? payload.dataBase64 : '';
      const replayEnd = typeof payload === 'object' && payload && Number.isFinite(payload.endOffset) ? payload.endOffset : null;
      let snapshot = new Uint8Array(0);
      try { snapshot = decodeBase64(encoded); }
      catch { snapshot = new Uint8Array(0); }
      const chunks = pending.current.drain(sessionId);
      let suffix: Uint8Array;
      if (replayEnd !== null && chunks.every((chunk) => chunk.offset !== undefined)) {
        // The host numbers every byte, so the overlap with the replay is exact.
        streamEnd = replayEnd;
        suffix = concatBytes(chunks.flatMap((chunk) => {
          try {
            const fresh = bytesPastEnd(decodeBase64(chunk.data), chunk.offset, streamEnd);
            streamEnd = fresh.end;
            return [fresh.bytes];
          } catch { return []; }
        }));
      } else {
        const queuedBytes = concatBytes(chunks.flatMap((chunk) => {
          try { return [decodeBase64(chunk.data)]; }
          catch { return []; }
        }));
        suffix = queuedAfterSnapshot(snapshot, queuedBytes);
        streamEnd = null;
      }
      acceptLive = true;
      const finishReplay = () => {
        replies.replaying = false;
        if (disposed) return;
        replayReady = true;
        fitNow();
        scrollToLatest();
        ime.refresh();
        bridge.current.grid(sessionId, term.cols, term.rows);
      };
      try {
        // The snapshot is history. Its device queries were asked long ago, and
        // answering them now types `[?1;2c]10;rgb:…` into the CLI's prompt. A
        // session that only just started may still be waiting, so it is answered.
        const started = startedAtRef.current ?? 0;
        replies.replaying = snapshot.length > 0 && !(started > 0 && Date.now() - started < FRESH_SESSION_MS);
        // Old history keeps its visible colours but none of its side effects: a clipboard write, a
        // bell or a palette query would act on a session that already consumed them once.
        const history = replies.replaying ? stripHistorySideEffects(snapshot) : snapshot;
        if (snapshot.length && suffix.length) {
          writeTerminalBytes(term, history, () => { replies.replaying = false; });
          writeTerminalBytes(term, suffix, finishReplay);
        } else if (snapshot.length || suffix.length) {
          writeTerminalBytes(term, history.length ? history : suffix, finishReplay);
        } else finishReplay();
      } catch { finishReplay(); }
    }).catch(() => {
      if (disposed) return;
      acceptLive = true;
      replayReady = true;
      fitNow();
      pending.current.drain(sessionId).forEach((item) => writeChunk(item));
    });
    return () => {
      flushInput();
      cancelAppWheel();
      resetWheelAccumulator(appWheel);
      resetWheelAccumulator(viewportWheel);
      window.clearTimeout(gridTimer);
      disposed = true;
      lastScreen = '';
      // The screen this evidence described is gone; the workbench must not keep it.
      if (semantics) bridge.current.semantics(sessionId, null);
      if (publishedCommand !== commandStateKey(idleCommandState)) bridge.current.command(sessionId, null);
      ime.dispose();
      if (imeRef.current === ime) imeRef.current = null;
      replies.dispose();
      colorScheme.dispose();
      if (colorSchemeRef.current === colorScheme) colorSchemeRef.current = null;
      window.clearTimeout(repaintTimer);
      // An ended session can lose its terminal at once; the workbench must not keep it as active.
      liveOutput.end();
      endActivityRef.current = null;
      window.clearTimeout(activityTimer);
      flushWrites();
      cancelAnimationFrame(resizeFrame);
      cancelAnimationFrame(scrollUiFrame);
      cancelAnimationFrame(followFrame);
      viewportRef.current = null;
      if (writers.current.get(sessionId) === publish) writers.current.delete(sessionId);
      if (handles.current.get(sessionId) === handle) handles.current.delete(sessionId);
      node.removeEventListener('paste', onPaste, true);
      node.removeEventListener('pointerleave', cancelAppWheel);
      node.removeEventListener('wheel', trackWheelIntent, true);
      paneBody?.removeEventListener('wheel', onMarginWheel);
      document.removeEventListener('scroll', resetAncestorScroll, true);
      bellSub.dispose();
      titleSub.dispose();
      gridSub.dispose();
      scrollSub.dispose();
      parsedSub.dispose();
      bufferChangeSub.dispose();
      clearFindDecorations();
      findStateRef.current = null;
      cursorSub.dispose();
      subscription.dispose();
      binarySubscription.dispose();
      osc52.dispose();
      osc7.dispose();
      osc1337.dispose();
      osc133.dispose();
      osc9.dispose();
      osc633.dispose();
      osc7501.dispose();
      programReset.dispose();
      clearCommandMarkers();
      window.removeEventListener('focus', scheduleRefresh);
      document.removeEventListener('visibilitychange', scheduleRefresh);
      observer.disconnect();
      links.dispose();
      linksRef.current = null;
      renderPause.dispose();
      if (renderPauseRef.current === renderPause) renderPauseRef.current = null;
      try {
        webglRef.current?.dispose();
      } finally {
        webglRef.current = null;
        // xterm schedules a scroll-area sync while opening; let it finish before disposal.
        window.setTimeout(() => term.dispose(), 0);
        termRef.current = null;
        fitRef.current = null;
        fitNowRef.current = null;
      }
    };
  }, [sessionId, toolId, writers, pending, handles, bridge]);

  // A process can end without printing anything, so its last screen must not stay "working".
  useEffect(() => {
    if (!running) endActivityRef.current?.();
  }, [running]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.scrollSensitivity = TERMINAL_SCROLL_MULTIPLIER[scrollSpeed] ?? TERMINAL_SCROLL_MULTIPLIER.standard;
  }, [scrollSpeed]);

  // Trim scrollback on hidden terminals after a grace period to reclaim xterm
  // buffer memory across many concurrent sessions; restore full depth on reveal.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (active || peeking) {
      term.options.scrollback = TERMINAL_SCROLLBACK_ACTIVE;
      return;
    }
    if (keepHistory || term.options.scrollback !== TERMINAL_SCROLLBACK_ACTIVE) return;
    const timer = window.setTimeout(() => {
      if (termRef.current === term && !activeRef.current) term.options.scrollback = backgroundScrollbackRef.current;
    }, HIDDEN_SCROLLBACK_TRIM_MS);
    return () => window.clearTimeout(timer);
  }, [active, peeking, keepHistory]);

  useEffect(() => {
    const term = termRef.current;
    // Rebalance cold panes immediately. A recently visible pane's existing
    // timer applies the latest share when its grace period expires.
    if (term && term.options.scrollback !== TERMINAL_SCROLLBACK_ACTIVE) term.options.scrollback = backgroundScrollback;
  }, [backgroundScrollback]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = terminalTheme(theme);
    term.options.minimumContrastRatio = contrastFloor(theme);
    // After the palette: the program answers by asking for the new colors. A first mount changes nothing.
    if (reportedThemeRef.current === theme) return;
    reportedThemeRef.current = theme;
    colorSchemeRef.current?.changed();
  }, [theme]);

  // Runs after React shows or hides the pane and before the next frame, so a
  // queued selection redraw cannot reach a display:none renderer. Reveal draws
  // the selection held while hidden once; the reveal paths below refresh rows.
  useLayoutEffect(() => {
    const pause = renderPauseRef.current;
    if (!pause) return;
    if (active || peeking) pause.resume();
    else pause.pause();
  }, [active, peeking]);

  useLayoutEffect(() => {
    if (!peeking || active) return;
    const term = termRef.current;
    if (!term) return;
    // The same host was opened while hidden. Redraw that grid; fitting would resize the PTY.
    term.refresh(0, Math.max(0, term.rows - 1));
  }, [peeking, active]);

  useLayoutEffect(() => {
    const term = termRef.current;
    if (!term) return;
    // disableStdin suppresses protocol replies as well as keyboard events.
    // A hidden live CLI must still receive DSR/DA responses from its own buffer.
    term.options.disableStdin = !running;
    // A composition must not survive into a hidden pane, a suspended one, or an ended session.
    const inputEnabled = active && running && !suspendInput;
    if (!inputEnabled) imeRef.current?.deactivate();
    if (term.textarea) {
      term.textarea.disabled = !inputEnabled;
      if (!inputEnabled && document.activeElement === term.textarea) term.textarea.blur();
    }
    if (active) webglRef.current?.prepareActivation();
  }, [active, running, suspendInput]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== fontSize || term.options.lineHeight !== lineHeight) {
      fitLockRef.current = { cols: 0, rows: 0, width: 0, height: 0 };
    }
    term.options.fontSize = fontSize;
    term.options.lineHeight = lineHeight;
    // A reattached transport preserves its last native grid. Forget the sent
    // size while disconnected so a view that changed dimensions can refresh it.
    if (!running) ptyGridRef.current = { cols: 0, rows: 0 };
    if (!active) {
      linksRef.current?.dismiss();
      // A quick return reuses the last renderer. Leaving the workbench or hiding
      // the window releases it immediately; the lifecycle bounds idle contexts.
      webglRef.current?.suspend(keepRendererWarm);
      return;
    }
    const origin = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const fit = fitRef.current;
      const node = host.current;
      if (!fit || !node || node.clientWidth < 8) return;
      // Use the same stable-grid guard as ResizeObserver. Resetting its lock
      // on every reveal reintroduced one-row oscillation and duplicate TUI lines.
      fitNowRef.current?.();
      // Keyboard navigation in the session rail deliberately keeps focus on
      // the selected tab while React swaps the active terminal. Do not steal
      // it during that render; direct terminal activation still focuses here.
      const railTabFocused = document.activeElement?.matches('[role="tab"][data-session-id]');
      if (running && focusedRef.current && !railTabFocused && !popupOwnsFocus() && !keyboardMovedToField(origin)) term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, keepRendererWarm, running, fontSize, lineHeight, sessionId, bridge]);

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.cursorBlink = cursorBlink && active && focused && running;
  }, [cursorBlink, active, focused, running]);

  // In a split, moving focus between two visible panes does not change `active`.
  const wasFocusedRef = useRef(focused);
  useEffect(() => {
    const gained = focused && !wasFocusedRef.current;
    wasFocusedRef.current = focused;
    if (!gained || !active || !running) return;
    const origin = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const railTabFocused = document.activeElement?.matches('[role="tab"][data-session-id]');
      if (!railTabFocused && !popupOwnsFocus() && !keyboardMovedToField(origin)) termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, active, running]);

  // React to synchronized `cliora:session-grid` ownership changes (R6).
  const prevWidthModeRef = useRef<'desktop' | 'mobile'>(gridState?.owner.mode === 'mobile' ? 'mobile' : 'desktop');
  useEffect(() => {
    const mode: 'desktop' | 'mobile' = gridState?.owner.mode === 'mobile' ? 'mobile' : 'desktop';
    const prevMode = prevWidthModeRef.current;
    prevWidthModeRef.current = mode;
    const term = termRef.current;
    if (!term) return;
    if (mode === 'mobile' && gridState && gridState.cols >= 2 && gridState.rows >= 1) {
      if (term.cols !== gridState.cols || term.rows !== gridState.rows) {
        try { term.resize(gridState.cols, gridState.rows); } catch { /* Terminal may be disposing. */ }
      }
      ptyGridRef.current = { cols: gridState.cols, rows: gridState.rows };
      return;
    }
    if (prevMode === 'mobile' && mode === 'desktop') {
      fitLockRef.current = { cols: 0, rows: 0, width: 0, height: 0 };
      ptyGridRef.current = { cols: 0, rows: 0 };
      fitNowRef.current?.();
    }
  }, [gridState?.owner.mode, gridState?.cols, gridState?.rows]);

  // A temporary look shows this same node without making it active, so fit stays idle.
  const placement: CSSProperties | undefined = !peeking
    ? (panePlacement ?? (pane != null && pane >= 0 ? { gridColumn: pane + 1, gridRow: 1 } : undefined))
    : undefined;
  const term = termRef.current;
  const scrollbarMarks: ScrollbarMatchMark[] | undefined =
    term && findStateRef.current?.matches.length && term.buffer.active.type === 'normal'
      ? computeScrollbarMatchMarks(
        findStateRef.current.matches,
        findStateRef.current.activeIndex,
        term.buffer.active.baseY + term.rows,
      )
      : undefined;
  const widthOwnerMode = gridState?.owner.mode === 'mobile' ? 'mobile' : 'desktop';
  return <div className={styles.terminalInstance} data-term-theme={theme} data-width-owner={widthOwnerMode} hidden={!active && !peeking} style={placement} data-pane-session={sessionId} data-focused={(active && focused) || undefined} data-running={running || undefined} data-peeking={peeking || undefined}>
    {header}
    <div className={styles.terminalBody}>
      <div ref={host} className={styles.terminalHost} aria-label={label} data-blink={(cursorBlink && active && focused && running) || undefined} />
      <TerminalScrollbar terminal={term} viewport={viewportRef.current} marks={scrollbarMarks} onUserScroll={() => { userScrollRef.current = true; }} />
      {overlay}
    </div>
    {footer}
  </div>;
}

const TITLE_LIMIT = 80;

/** Keep the CLI's own title text, including its leading spinner frame. Only C0 controls
    are dropped so the title stays on one line. */
export function cleanTerminalTitle(raw: string): string {
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  // A title made only of spinner frames is activity, not a name; keep the tool-name fallback.
  if (!text.replace(/[\u2800-\u28ff\s]/g, '')) return '';
  return text.length > TITLE_LIMIT ? text.slice(0, TITLE_LIMIT - 1).trimEnd() + '\u2026' : text;
}

function monoFont(): string {
  const stack = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim();
  // xterm's DOM renderer uses this stack for every cell.  Explicit emoji
  // fallbacks keep colour/combined emoji readable on Windows WebView2 while
  // retaining the monospace metrics for ordinary CLI text.
  return stack
    ? `${stack}, "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji"`
    : 'Consolas, "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", monospace';
}
