import type { IconName } from '../../../components/Icon';
import type { AcpAccess, AcpAccessDecision, AcpAccessKind, AcpPlanEntry, AcpSessionSnapshot, AcpSubagent, AcpTimelineItem, AcpToolCall, AcpToolKind } from '../../../types/acp';

/** The ten tool kinds the protocol names, each with its own glyph and word. A
 *  kind this view does not know reads as 'other', the generic glyph. */
const TOOL_KINDS: Record<AcpToolKind, { icon: IconName; key: string }> = {
  read: { icon: 'file', key: 'sessions.acpKindRead' },
  edit: { icon: 'pencil', key: 'sessions.acpKindEdit' },
  delete: { icon: 'trash', key: 'sessions.acpKindDelete' },
  move: { icon: 'migration', key: 'sessions.acpKindMove' },
  search: { icon: 'search', key: 'sessions.acpKindSearch' },
  execute: { icon: 'terminal', key: 'sessions.acpKindExecute' },
  think: { icon: 'sparkle', key: 'sessions.acpKindThink' },
  fetch: { icon: 'globe', key: 'sessions.acpKindFetch' },
  switch_mode: { icon: 'sliders', key: 'sessions.acpKindSwitchMode' },
  other: { icon: 'plug', key: 'sessions.acpKindOther' },
};

export function toolKindOf(call: Pick<AcpToolCall, 'toolKind'>): AcpToolKind {
  return Object.hasOwn(TOOL_KINDS, call.toolKind ?? '') ? call.toolKind : 'other';
}

export function toolKindView(kind: AcpToolKind) {
  return TOOL_KINDS[kind] ?? TOOL_KINDS.other;
}

export function toolStatusKey(status: AcpToolCall['status']): string {
  switch (status) {
    case 'in_progress': return 'sessions.acpToolRunning';
    case 'completed': return 'sessions.acpToolDone';
    case 'failed': return 'sessions.acpToolFailed';
    default: return 'sessions.acpToolPending';
  }
}

/**
 * A tool call whose arguments are still arriving. The host reports a call once and then
 * patches its raw input as the agent writes it, so a large write parameter arrives over
 * many updates: the row reports how much has arrived instead of drawing the half-written
 * JSON, and the input itself is read once the call settles.
 */
export function acpInputStreaming(call: Pick<AcpToolCall, 'rawInput' | 'status'>): boolean {
  if (!call.rawInput) return false;
  return call.status === 'pending' || call.status === 'in_progress' || call.status === 'paused';
}

export function toolStatusIcon(status: AcpToolCall['status']): IconName {
  switch (status) {
    case 'in_progress': return 'refresh';
    case 'completed': return 'check';
    case 'failed': return 'alert';
    default: return 'clock';
  }
}

export function planStatusKey(status: AcpPlanEntry['status']): string {
  switch (status) {
    case 'in_progress': return 'sessions.acpPlanRunning';
    case 'completed': return 'sessions.acpPlanDone';
    default: return 'sessions.acpPlanPending';
  }
}

export function planStatusIcon(status: AcpPlanEntry['status']): IconName {
  switch (status) {
    case 'in_progress': return 'play';
    case 'completed': return 'check';
    default: return 'clock';
  }
}

export function planPriorityKey(priority: AcpPlanEntry['priority']): string {
  switch (priority) {
    case 'high': return 'sessions.acpPlanPriorityHigh';
    case 'low': return 'sessions.acpPlanPriorityLow';
    default: return 'sessions.acpPlanPriorityMedium';
  }
}

export function subagentStateKey(state: AcpSubagent['state']): string {
  switch (state) {
    case 'running': return 'sessions.acpSubagentRunning';
    case 'idle': return 'sessions.acpSubagentIdle';
    case 'requires_action': return 'sessions.acpSubagentAction';
    default: return 'sessions.acpSubagentUnknown';
  }
}

export function accessKindKey(kind: AcpAccessKind): string {
  switch (kind) {
    case 'write': return 'sessions.acpAccessKindWrite';
    case 'execute': return 'sessions.acpAccessKindExecute';
    default: return 'sessions.acpAccessKindRead';
  }
}

export function accessTitleKey(kind: AcpAccessKind): string {
  switch (kind) {
    case 'write': return 'sessions.acpAccessTitleWrite';
    case 'execute': return 'sessions.acpAccessTitleExecute';
    default: return 'sessions.acpAccessTitleRead';
  }
}

export function accessDecisionKey(decision: AcpAccessDecision): string {
  switch (decision) {
    case 'allowed_once': return 'sessions.acpAccessAllowedOnce';
    case 'allowed_session': return 'sessions.acpAccessAllowedSession';
    case 'granted': return 'sessions.acpAccessGranted';
    case 'yolo': return 'sessions.acpAccessYolo';
    case 'inside': return 'sessions.acpAccessInside';
    case 'denied': return 'sessions.acpAccessDenied';
    case 'withdrawn': return 'sessions.acpAccessWithdrawn';
    default: return 'sessions.acpAccessPending';
  }
}

/** Approved without asking: YOLO or an earlier "allow for this session". */
export function accessAutomatic(access: Pick<AcpAccess, 'decision'>): boolean {
  return access.decision === 'yolo' || access.decision === 'granted';
}

/**
 * Control characters other than line breaks and tabs, shown as their Unicode
 * control pictures. Agent text is displayed, never interpreted: an escape or an
 * OSC sequence reads as visible text instead of reaching anything that acts on it.
 */
export function visibleControls(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (char) => {
    const code = char.charCodeAt(0);
    return String.fromCharCode(code === 0x7f ? 0x2421 : 0x2400 + code);
  });
}

/** Terminal output as plain text: color (CSI) sequences are dropped, every other
 *  control character stays visible as text and is never acted on. */
export function terminalText(output: string): string {
  return visibleControls(output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n/g, '\n'));
}

function windowsLike(path: string): boolean {
  return /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\');
}

/** Split a path into its segments with `.` and `..` folded; null when `..` climbs
 *  above the start. */
function segments(path: string): string[] | null {
  const parts: string[] = [];
  for (const part of path.split(/[\\/]+/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts;
}

const STRONG = /\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g;
const INLINE_TOKEN = /`([^`\n]+?)`|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g;

/**
 * A thought or interim note on one line, as a reader scans it: agents write their
 * reasoning headings as Markdown bold (`**Inspecting branches**`) and code names in
 * backticks, both of which read as noise when shown as raw punctuation. Consecutive
 * headings join with a middle dot.
 */
export function previewText(text: string): string {
  return visibleControls(text)
    .replace(/\*\*([^*\n]+?)\*\*\s*(?=\*\*)/g, '$1 · ')
    .replace(INLINE_TOKEN, (_, code: string | undefined, bold: string | undefined, under: string | undefined) => code ?? bold ?? under ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export type InlineRun = { text: string; kind: 'text' | 'strong' | 'code' };

/**
 * Lightweight inline formatting for thoughts and interim process notes: turns
 * `**heading**` into strong runs and `` `symbol` `` into inline code chips without
 * parsing HTML or full block Markdown, so control characters stay visible text and
 * search highlights keep matching every character.
 */
export function inlineRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) runs.push({ text: text.slice(last, at), kind: 'text' });
    if (match[1] !== undefined) runs.push({ text: match[1], kind: 'code' });
    else runs.push({ text: match[2] ?? match[3] ?? '', kind: 'strong' });
    last = at + match[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last), kind: 'text' });
  return runs;
}

/** A thought's text as runs, its `**heading**` marks turned into strong runs. */
export function emphasisRuns(text: string): { text: string; strong: boolean }[] {
  const runs: { text: string; strong: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(STRONG)) {
    const at = match.index ?? 0;
    if (at > last) runs.push({ text: text.slice(last, at), strong: false });
    runs.push({ text: match[1] ?? match[2] ?? '', strong: true });
    last = at + match[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last), strong: false });
  return runs;
}

/**
 * A changed file as a chip reads it: its name, and the folder it is in relative to the
 * session directory (the full path when it lies outside, or cannot be read as a path).
 */
export function fileChipParts(directory: string, path: string): { name: string; folder: string } {
  const value = path.startsWith('file://') ? decodeFileUrl(path) ?? path : path;
  let parts = value.split(/[\\/]+/).filter(Boolean);
  if (directory && insideDirectory(directory, value) && (/^[\\/]/.test(value) || /^[a-z]:/i.test(value))) {
    const root = segments(directory.replace(/^[\\/]+(?=[a-z]:)/i, ''));
    const target = segments(value.replace(/^[\\/]+(?=[a-z]:)/i, ''));
    if (root && target) parts = target.slice(root.length);
  }
  const name = parts[parts.length - 1] ?? value;
  return { name, folder: parts.slice(0, -1).join('/') };
}

/**
 * Whether a location the agent named lies inside the session directory, judged
 * on the text alone. Only these are offered as links; the host resolves the path
 * again (and still refuses device or stream paths) when one is opened. A path that
 * climbs out with `..` or names another root is outside.
 */
export function insideDirectory(directory: string, path: string): boolean {
  if (!directory || !path) return false;
  const value = path.startsWith('file://') ? decodeFileUrl(path) : path;
  if (value === null) return false;
  const absolute = /^[\\/]/.test(value) || /^[a-z]:/i.test(value);
  if (!absolute) return segments(value) !== null;
  const caseless = windowsLike(directory) || windowsLike(value);
  const root = segments(directory.replace(/^[\\/]+(?=[a-z]:)/i, ''));
  const target = segments(value.replace(/^[\\/]+(?=[a-z]:)/i, ''));
  if (!root || !target || target.length < root.length) return false;
  const same = (a: string, b: string) => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
  return root.every((part, index) => same(part, target[index]));
}

function decodeFileUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.host) return null;
    return decodeURIComponent(url.pathname);
  } catch { return null; }
}

/** A path as the reader needs it on a one-line summary: relative to the session
 *  directory (with `/` separators) when it lies inside, unchanged otherwise. The
 *  full path stays in the opened details and in the hover text. */
export function displayPath(directory: string | null | undefined, path: string): string {
  if (!directory || !path) return path;
  const value = path.startsWith('file://') ? decodeFileUrl(path) : path;
  if (value === null) return path;
  const absolute = /^[\\/]/.test(value) || /^[a-z]:/i.test(value);
  if (!absolute || !insideDirectory(directory, value)) return path;
  const root = segments(directory.replace(/^[\\/]+(?=[a-z]:)/i, ''));
  const target = segments(value.replace(/^[\\/]+(?=[a-z]:)/i, ''));
  if (!root || !target || target.length <= root.length) return path;
  return target.slice(root.length).join('/');
}

/** `path:line` as the host's path opener reads it. */
export function locationTarget(path: string, line: number | null): string {
  return line != null ? `${path}:${line}` : path;
}

/** The timeline item that carries each pending request, in timeline order. */
export function pendingItems(snapshot: AcpSessionSnapshot): string[] {
  if (snapshot.state === 'closed' || snapshot.state === 'failed') return [];
  const pending = new Set(snapshot.pending);
  if (!pending.size) return [];
  const ids: string[] = [];
  for (const item of snapshot.timeline) {
    const request = pendingRequest(item);
    if (request && pending.has(request)) ids.push(item.id);
  }
  return ids;
}

/** The request id an item waits on, if it is a card or a form. */
export function pendingRequest(item: AcpTimelineItem): string | null {
  switch (item.kind) {
    case 'tool': return item.permission?.requestId ?? null;
    case 'access': return item.decision === 'pending' ? item.requestId : null;
    case 'elicitation': return item.decision === 'pending' ? item.requestId : null;
    default: return null;
  }
}

/** The five states the workbench must never disagree about (R21): the stage bar, the
 *  timeline's status line and the input's main button all read this one phase. 'login'
 *  is a sixth, because a conversation waiting on a login is not an idle one. */
export type AcpPhaseName = 'output' | 'waiting_answer' | 'waiting_permission' | 'idle' | 'disconnected' | 'login';

export type AcpRunPhase = {
  phase: AcpPhaseName;
  /** The single wording of that state (an i18n key). */
  labelKey: string;
  /** What the main button does: stop the running turn, send the draft, or nothing. */
  action: 'stop' | 'send' | 'none';
  /** What the running turn is waiting for, so "处理中" says what it is waiting for. */
  waitingFor: 'agent' | 'approval' | 'answer' | null;
  /** The pending requests only ask for information (a form), not for an authorization. */
  asksQuestion: boolean;
};

/**
 * One phase for a snapshot, so no two surfaces can word the same moment differently.
 * A turn that is running is `output`; a turn stopped at a card is `waiting_permission`
 * when any request authorizes something and `waiting_answer` when every request is a
 * question; a session that takes a prompt is `idle`; an ended one is `disconnected`.
 * A session waiting on a login, or still connecting, is neither idle nor sending.
 */
export function acpRunPhase(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>): AcpRunPhase {
  const state = snapshot.state;
  if (state === 'closed' || state === 'failed') {
    return { phase: 'disconnected', labelKey: state === 'failed' ? 'sessions.acpStateFailed' : 'sessions.taskEnded', action: 'none', waitingFor: null, asksQuestion: false };
  }
  if (state === 'auth_required') {
    return { phase: 'login', labelKey: 'sessions.acpStateLogin', action: 'none', waitingFor: null, asksQuestion: false };
  }
  if (state === 'starting') {
    return { phase: 'idle', labelKey: 'sessions.acpStateStarting', action: 'stop', waitingFor: null, asksQuestion: false };
  }
  if (state === 'stopping') {
    return { phase: 'output', labelKey: 'sessions.acpStateStopping', action: 'stop', waitingFor: 'agent', asksQuestion: false };
  }
  if (state === 'ready') {
    return { phase: 'idle', labelKey: 'sessions.stateIdle', action: 'send', waitingFor: null, asksQuestion: false };
  }
  const pending = new Set(snapshot.pending);
  const requests = snapshot.timeline.flatMap((item) => {
    const request = pendingRequest(item);
    return request && pending.has(request) ? [{ kind: item.kind, request, item }] : [];
  });
  const asksQuestion = requests.length > 0 && requests.every((entry) => entry.kind === 'elicitation');
  if (state === 'waiting_permission') {
    if (!requests.length) {
      return { phase: 'waiting_permission', labelKey: 'sessions.acpStateWaiting', action: 'stop', waitingFor: 'approval', asksQuestion: false };
    }
    // Only a form is a question; a card that authorizes something is an approval.
    const question = asksQuestion;
    return {
      phase: question ? 'waiting_answer' : 'waiting_permission',
      labelKey: question ? 'sessions.taskNeedsAnswer' : 'sessions.taskNeedsApproval',
      action: 'stop', waitingFor: question ? 'answer' : 'approval', asksQuestion: question,
    };
  }
  return {
    phase: asksQuestion ? 'waiting_answer' : 'output',
    labelKey: asksQuestion ? 'sessions.taskNeedsAnswer' : 'sessions.stateStreaming',
    action: 'stop', waitingFor: asksQuestion ? 'answer' : 'agent', asksQuestion,
  };
}

/** From this long without output, the status line says how long it has waited. */
export const ACP_WAITED_AFTER_MS = 10_000;

/** A waited span, cut into what a status line says. Null below the threshold, and
 *  for a value that is not a number: a normal pause is not worth a figure. */
export function waitedSpan(ms: number): { minutes: number; seconds: number } | null {
  if (!Number.isFinite(ms) || ms < ACP_WAITED_AFTER_MS) return null;
  const total = Math.floor(ms / 1000);
  return { minutes: Math.floor(total / 60), seconds: total % 60 };
}

const TOKENS = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** A token count in K/M/B (thousand, million, billion) in every language: 132000 is
 *  132K, 1200000 is 1.2M, never 13.2万. */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return TOKENS.format(value);
}

/** From this share of the context window on, usage reads as near the limit. */
export const USAGE_HIGH = 0.8;

/** What the usage meter shows: the share used (null without a known size) and whether
 *  it is near the limit. */
export function usageLevel(used: number, size: number): { ratio: number | null; high: boolean } {
  if (!(size > 0)) return { ratio: null, high: false };
  const ratio = Math.max(0, used / size);
  return { ratio, high: ratio >= USAGE_HIGH };
}
