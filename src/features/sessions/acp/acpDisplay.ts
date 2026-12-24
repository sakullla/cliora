import {
  TERMINAL_FONT_SIZE_DEFAULT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_SCROLL_MULTIPLIER,
  type TerminalDensity,
  type TerminalScrollSpeed,
} from '../../../lib/terminalPreferences.ts';

/**
 * One display preference for both session kinds (R16). The terminal stores a size,
 * a density and a wheel speed once; a conversation reads those same values instead
 * of keeping a copy, so changing either kind changes both.
 */
export type SessionViewKind = 'terminal' | 'acp';

/**
 * A terminal row ratio suits a grid of glyphs and is too tight for prose, so the
 * one density drives a reading line height here. `standard` keeps the conversation
 * looking the way it did before the preference reached it (14px at 1.55).
 */
export const ACP_READING_LINE_HEIGHT: Record<TerminalDensity, number> = { compact: 1.4, standard: 1.55, relaxed: 1.75 };

/** The sizes one conversation reads at. The base is the terminal size itself; code
 *  and meta text step below it, so a heading, a role label and a meta line never
 *  grow past the body they sit in, at every size the panel offers. */
export type AcpFontTokens = { base: number; code: number; meta: number };

export function acpFontTokens(fontSize: number): AcpFontTokens {
  const size = Number(fontSize);
  const base = Math.round(Number.isFinite(size)
    ? Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, size))
    : TERMINAL_FONT_SIZE_DEFAULT);
  return { base, code: Math.max(11, base - 1), meta: Math.max(10, base - 2) };
}

/** Everything the pane needs as CSS custom properties, so a size change is one style
 *  update on the stage and no conversation re-renders. */
export type AcpDisplayVars = {
  '--acp-fs-base': string;
  '--acp-fs-code': string;
  '--acp-fs-meta': string;
  '--acp-font-scale': string;
  '--acp-line-height': string;
};

export function acpDisplayVars(fontSize: number, density: TerminalDensity): AcpDisplayVars {
  const tokens = acpFontTokens(fontSize);
  const lineHeight = ACP_READING_LINE_HEIGHT[density] ?? ACP_READING_LINE_HEIGHT.standard;
  return {
    '--acp-fs-base': `${tokens.base}px`,
    '--acp-fs-code': `${tokens.code}px`,
    '--acp-fs-meta': `${tokens.meta}px`,
    // The reading column keeps its characters-per-line as the size changes.
    '--acp-font-scale': String(Number((tokens.base / TERMINAL_FONT_SIZE_DEFAULT).toFixed(3))),
    '--acp-line-height': String(lineHeight),
  };
}

/** The terminal's wheel multipliers, read as "relative to 标准": 慢速 scrolls half as
 *  far as before, 快速 about twice. */
export function acpScrollFactor(speed: TerminalScrollSpeed): number {
  const chosen = TERMINAL_SCROLL_MULTIPLIER[speed] ?? TERMINAL_SCROLL_MULTIPLIER.standard;
  return chosen / TERMINAL_SCROLL_MULTIPLIER.standard;
}

/**
 * The scroll distance one wheel event should move a scrolling surface, or null when
 * the browser's own scroll stands (标准, or nothing to scroll). The caller resolves
 * which surface the wheel reached, so a code block or diff still scrolls itself.
 */
export function acpWheelOffset(
  event: { deltaY: number; deltaMode: number },
  options: { speed: TerminalScrollSpeed; lineHeight: number; pageHeight: number },
): number | null {
  const factor = acpScrollFactor(options.speed);
  if (factor === 1 || !event.deltaY) return null;
  const unit = event.deltaMode === 1 ? Math.max(1, options.lineHeight)
    : event.deltaMode === 2 ? Math.max(1, options.pageHeight)
      : 1;
  return event.deltaY * unit * factor;
}

/**
 * The terminal's zoom keys, so the shortcuts work in a conversation too (R16).
 * `+`/`=` grows, `-` shrinks, `0` returns to the default; the platform modifier is
 * the same one the terminal uses. Null leaves the key to the composer.
 */
export function acpZoomAction(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  options: { mac: boolean },
): 'in' | 'out' | 'reset' | null {
  const mod = options.mac ? event.metaKey : event.ctrlKey;
  if (!mod || event.altKey) return null;
  if (event.key === '=' || event.key === '+') return 'in';
  if (event.shiftKey) return null;
  if (event.key === '-' || event.key === '_') return 'out';
  if (event.key === '0') return 'reset';
  return null;
}

/** What the panel may say about the session in front of the person. 光标闪烁 is a
 *  terminal cursor, so a conversation hides that switch and states the limit instead
 *  of offering a control that would do nothing. */
export type AppearanceKeys = {
  title: string;
  colors: string;
  /** The dark and light choices of the colour group: a terminal says "terminal",
   *  a conversation names only the palette it is choosing. */
  themeDark: string;
  themeLight: string;
  fontSize: string;
  fontSizeDown: string;
  fontSizeUp: string;
  fontSizeReset: string;
  /** Shown under the panel title; null prints nothing. */
  note: string | null;
  /** Whether this kind of session has a blinking cursor to configure. */
  cursorBlink: boolean;
};

export function appearanceKeys(kind: SessionViewKind): AppearanceKeys {
  if (kind === 'acp') {
    return {
      title: 'sessions.displaySettingsAcp',
      colors: 'sessions.acpColors',
      themeDark: 'sessions.acpThemeDark',
      themeLight: 'sessions.acpThemeLight',
      fontSize: 'sessions.acpFontSize',
      fontSizeDown: 'sessions.acpFontSizeDown',
      fontSizeUp: 'sessions.acpFontSizeUp',
      fontSizeReset: 'sessions.acpFontSizeReset',
      note: 'sessions.acpDisplayNote',
      cursorBlink: false,
    };
  }
  return {
    title: 'sessions.displaySettings',
    colors: 'sessions.terminalColors',
    themeDark: 'sessions.termThemeDark',
    themeLight: 'sessions.termThemeLight',
    fontSize: 'sessions.fontSize',
    fontSizeDown: 'sessions.fontSizeDown',
    fontSizeUp: 'sessions.fontSizeUp',
    fontSizeReset: 'sessions.fontSizeReset',
    note: null,
    cursorBlink: true,
  };
}

/** The three moments a conversation reminds about, matching the terminal's own bell
 *  and exit reminders and nothing else (R16). */
export type AcpNoticeKind = 'turn' | 'waiting' | 'disconnected';

/** The only fields a reminder is decided on: the state, how many requests wait, and
 *  why the conversation is no longer live. */
export type AcpNoticeState = {
  state: string;
  pendingCount: number;
  endReason: string;
};

/**
 * The edge, never the state itself: a snapshot that only streams output, records a
 * tool call or repeats the same state reminds nobody. A disconnect wins over the
 * turn it ended; a new request wins over the turn that keeps running behind it.
 */
export function acpNoticeEdge(previous: AcpNoticeState | null, next: AcpNoticeState): AcpNoticeKind | null {
  if (!previous) return null;
  // The host publishes why a conversation ended, so an unexpected end is its own
  // signal: a turn that already finished, a failed start and a lost transport all
  // look the same here. A deliberate close stays silent, and the reason is written
  // once, so repeats never remind again.
  const unexpected = next.endReason === 'exited' || next.endReason === 'failed';
  if (unexpected && !previous.endReason) return 'disconnected';
  const waiting = next.state === 'waiting_permission';
  if (waiting && (previous.state !== 'waiting_permission' || next.pendingCount > previous.pendingCount)) return 'waiting';
  const running = previous.state === 'running' || previous.state === 'stopping';
  if (running && next.state === 'ready') return 'turn';
  return null;
}

/** One notice per window per conversation: a turn that ends and immediately asks
 *  again is two notices, not a flood. */
export const ACP_NOTICE_MIN_GAP_MS = 1500;

/**
 * Whether a notice may sound. The person already reading this session in a focused
 * window is not reminded again; a conversation in the background sounds whatever tab
 * is in front, like a terminal bell does; the reminder setting and the gap apply to
 * both kinds.
 */
export function acpNoticeAllowed(options: {
  soundEnabled: boolean;
  /** The session is the one on screen in this window. */
  viewing: boolean;
  windowFocused: boolean;
  now: number;
  /** When this conversation last sounded; 0 for never. */
  lastAt: number;
  minGap?: number;
}): boolean {
  if (!options.soundEnabled) return false;
  if (options.viewing && options.windowFocused) return false;
  const gap = options.minGap ?? ACP_NOTICE_MIN_GAP_MS;
  return !(options.lastAt > 0 && options.now - options.lastAt < gap);
}

/** The reminder tone: an unexpected disconnect sounds like a session that ended, the
 *  other two like a bell. */
export function acpNoticeChime(kind: AcpNoticeKind): 'bell' | 'exit' {
  return kind === 'disconnected' ? 'exit' : 'bell';
}
