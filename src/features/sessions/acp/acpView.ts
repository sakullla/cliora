import type { IconName } from '../../../components/Icon';
import type { AcpAccess, AcpAccessDecision, AcpAccessKind, AcpCompaction, AcpElicitation, AcpElicitationDecision, AcpMessage, AcpPlanEntry, AcpSessionSnapshot, AcpSubagent, AcpTimelineItem, AcpToolCall, AcpToolKind } from '../../../types/acp';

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
 *
 * Input that already parses as a whole JSON value has fully arrived: a command that is
 * running, or a call that waits for approval, is not "receiving input" any more.
 */
export function acpInputStreaming(call: Pick<AcpToolCall, 'rawInput' | 'status'>): boolean {
  if (!call.rawInput) return false;
  if (call.status !== 'pending' && call.status !== 'in_progress' && call.status !== 'paused') return false;
  return !rawInputComplete(call.rawInput);
}

/** Parse results by a cheap fingerprint, so a settled input is parsed once, not per render. */
const completeInputs = new Map<string, boolean>();
const COMPLETE_INPUTS_MAX = 256;

function rawInputComplete(raw: string): boolean {
  const text = raw.trim();
  const tail = text[text.length - 1];
  // Only an object, an array or a string can close a JSON value the host streams.
  if (tail !== '}' && tail !== ']' && tail !== '"') return false;
  const key = `${text.length}:${text.slice(0, 24)}:${text.slice(-24)}`;
  const cached = completeInputs.get(key);
  if (cached !== undefined) return cached;
  let complete = true;
  try { JSON.parse(text); } catch { complete = false; }
  if (completeInputs.size >= COMPLETE_INPUTS_MAX) completeInputs.delete(completeInputs.keys().next().value as string);
  completeInputs.set(key, complete);
  return complete;
}

const SHELL_WRAPPER_RE =
  /^(?:(?:\/[\w.-]+)*\/)?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|bash|zsh|sh)\s+(?:(?:-[A-Za-z-]+(?:\s+(?:Bypass|Unrestricted|RemoteSigned|AllSigned|Default|Undefined))?|\/[A-Za-z])\s+)*(?:-Command|-[a-z]*c|\/c)\s+/i;

const PS_PREAMBLE_STMT_RE =
  /^(?:(?:\[System\.Console\]|\[Console\])::(?:OutputEncoding|InputEncoding)\s*=\s*[^;&\n]+|\$(?:OutputEncoding|ErrorActionPreference|ProgressPreference|PSNativeCommandUseErrorActionPreference)\s*=\s*[^;&\n]+|chcp(?:\.com)?\s+65001(?:\s*(?:>\s*(?:\$null|nul|\/dev\/null)|2>&1|\|\s*Out-Null))*)\s*(?:;|&&)\s*/i;

function unwrapMatchingQuotes(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/**
 * Cleans noisy shell wrappers (`powershell -NoProfile -Command ...`, `cmd /c ...`,
 * `bash -lc ...`) and Windows PowerShell UTF-8 encoding preambles
 * (`[Console]::OutputEncoding=...; $OutputEncoding=...; chcp 65001...;`) from a
 * command title so narrow timelines show the actual command first. Falls back to
 * the original title whenever stripping would leave nothing meaningful.
 */
export function cleanCommandTitle(title: string): string {
  let current = title.trim();
  if (!current) return title;

  let changed = false;
  for (let i = 0; i < 12; i += 1) {
    const before = current;
    const wrapperMatch = SHELL_WRAPPER_RE.exec(current);
    if (wrapperMatch) {
      const rest = unwrapMatchingQuotes(current.slice(wrapperMatch[0].length));
      if (rest) {
        current = rest;
        changed = true;
      }
    }
    // Unwrap PowerShell call operator `& { ... }` if present after a shell wrapper.
    if (changed && /^&\s*\{[\s\S]+\}$/.test(current)) {
      const inner = current.replace(/^&\s*\{/, '').replace(/\}$/, '').trim();
      if (inner) current = inner;
    }
    const preambleMatch = PS_PREAMBLE_STMT_RE.exec(current);
    if (preambleMatch) {
      const rest = current.slice(preambleMatch[0].length).trim();
      if (rest) {
        current = rest;
        changed = true;
      }
    }
    if (current === before) break;
  }

  if (!changed) return title;
  const cleaned = current.trim();
  return cleaned || title;
}

/** Remove a label such as "Run:" without touching shell wrappers, flags or arguments. */
export function commandTitleWithoutVerb(title: string): string {
  const stripped = title.replace(/^\s*(?:运行|执行|正在运行|正在执行|run(?:ning)?|execut(?:e|ing))\s*[:：]?\s+/i, '');
  return stripped.trim() ? stripped : title;
}

/** A running command's title as the status line says it: "正在执行 运行 npm run build"
 *  would say the verb twice, so a leading run/execute verb the agent wrote is dropped. */
export function activityCommandTitle(title: string): string {
  const base = commandTitleWithoutVerb(title);
  const cleaned = cleanCommandTitle(base);
  return cleaned.trim() ? cleaned : base;
}

export function toolStatusIcon(status: AcpToolCall['status']): IconName {
  switch (status) {
    case 'in_progress': return 'refresh';
    case 'completed': return 'check';
    case 'failed': return 'alert';
    default: return 'clock';
  }
}

/** Normalize upstream plan entry status into the 5 supported states (`done` -> `completed`). */
export function normalizePlanStatus(status: string | null | undefined): AcpPlanEntry['status'] {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'done':
      return 'completed';
    case 'skipped':
      return 'skipped';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'pending';
  }
}

export function planStatusKey(status: AcpPlanEntry['status'] | string): string {
  switch (normalizePlanStatus(status)) {
    case 'in_progress': return 'sessions.acpPlanRunning';
    case 'completed': return 'sessions.acpPlanDone';
    case 'skipped': return 'sessions.acpPlanSkipped';
    case 'failed': return 'sessions.acpPlanFailed';
    default: return 'sessions.acpPlanPending';
  }
}

export function planStatusIcon(status: AcpPlanEntry['status'] | string): IconName {
  switch (normalizePlanStatus(status)) {
    case 'in_progress': return 'play';
    case 'completed': return 'check';
    case 'skipped': return 'ban';
    case 'failed': return 'alert';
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
    case 'completed': return 'sessions.acpSubagentDone';
    case 'failed': return 'sessions.acpSubagentFailed';
    case 'cancelled': return 'sessions.acpSubagentCancelled';
    default: return 'sessions.acpSubagentUnknown';
  }
}

const NORMAL_SUBAGENT_STOP_REASONS = new Set(['end_turn', 'completed', 'done', 'success', 'stop', 'natural', 'finished']);

export function abnormalStopReasonKey(reason: string | null | undefined): string | null {
  const normalized = (reason ?? '').trim().toLowerCase();
  if (!normalized || NORMAL_SUBAGENT_STOP_REASONS.has(normalized)) return null;
  if (normalized === 'cancelled' || normalized === 'canceled' || normalized === 'aborted') return 'sessions.acpSubagentStopCancelled';
  if (normalized === 'failed' || normalized === 'error') return 'sessions.acpSubagentStopFailed';
  if (normalized === 'limit' || normalized === 'max_tokens' || normalized === 'max_turns' || normalized === 'timeout' || normalized === 'timed_out') return 'sessions.acpSubagentStopLimit';
  if (normalized === 'disconnected') return 'sessions.acpSubagentStopDisconnected';
  if (normalized === 'refusal') return 'sessions.acpSubagentStopRefusal';
  return 'sessions.acpSubagentStopAbnormal';
}

export type SubagentOutcome = 'running' | 'action' | 'failed' | 'cancelled' | 'done' | 'idle';

/**
 * Unified subagent outcome classifier shared by timelineModel, AcpSubagentCard,
 * AcpSubagentGroup, and AcpSubagentInspector (R14). Eliminates mismatches where a
 * group header counts a member as "Completed" while the row renders "Stopped".
 */
export function resolveSubagentOutcome(
  item: Pick<AcpSubagent, 'state' | 'stopReason' | 'summary'>,
  turnOpen: boolean,
): SubagentOutcome {
  const state = (item.state ?? '').trim().toLowerCase();
  const stopReason = (item.stopReason ?? '').trim().toLowerCase();
  const summaryView = subagentSummaryView(item.summary);
  const abnormalKey = abnormalStopReasonKey(item.stopReason);
  const settled = state !== 'running' && state !== 'requires_action';

  if (state === 'failed' || stopReason === 'failed' || stopReason === 'error' || (settled && summaryView.status === 'failed')) {
    return 'failed';
  }
  if (state === 'requires_action') {
    return 'action';
  }
  if (state === 'running' || (!state && turnOpen)) {
    return 'running';
  }
  if (state === 'cancelled' || state === 'canceled' || stopReason === 'cancelled' || stopReason === 'canceled' || stopReason === 'aborted') {
    return 'cancelled';
  }
  if (abnormalKey !== null) {
    return 'idle';
  }
  if (state === 'completed' || state === 'idle' || (settled && summaryView.status === 'completed')) {
    return 'done';
  }
  return 'idle';
}

export function subagentOutcomeLabelKey(outcome: SubagentOutcome, rawState: AcpSubagent['state']): string {
  switch (outcome) {
    case 'running': return 'sessions.acpSubagentRunning';
    case 'action': return 'sessions.acpSubagentAction';
    case 'failed': return 'sessions.acpSubagentFailed';
    case 'cancelled': return 'sessions.acpSubagentCancelled';
    case 'done': return 'sessions.acpSubagentDone';
    default: return subagentStateKey(rawState);
  }
}

/**
 * A subagent summary as one readable line. Some agents report the worker's final JSON result
 * as the summary; its `summary`/`message`/`result` text is what a person wants to read, and its
 * `status` says whether the run finished. A tail cut short by the agent loses its leading ellipsis.
 */
export function subagentSummaryView(summary: string | null | undefined): { text: string; status: 'completed' | 'failed' | null } {
  const raw = (summary ?? '').trim();
  if (raw.startsWith('{')) {
    try {
      const value = JSON.parse(raw) as Record<string, unknown>;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const text = [value.summary, value.message, value.result].find((entry): entry is string => typeof entry === 'string' && !!entry.trim());
        const status = typeof value.status === 'string' ? value.status.toLowerCase() : '';
        return {
          text: text ? previewText(text) : previewText(raw),
          status: ['completed', 'complete', 'done', 'success', 'succeeded'].includes(status) ? 'completed' : ['failed', 'error'].includes(status) ? 'failed' : null,
        };
      }
    } catch { /* not JSON after all: show it as text */ }
  }
  return { text: previewText(raw.replace(/^(?:\.{3}|…)\s*/, '')), status: null };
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

const GENERIC_ELICITATION_PLACEHOLDERS: readonly RegExp[] = [
  /^the\s+agent\s+has\s+a\s+question[.!?。！？]*$/i,
  /^agent\s+has\s+a\s+question[.!?。！？]*$/i,
  /^please\s+answer\s+(?:the|this)\s+question[.!?。！？]*$/i,
  /^please\s+provide\s+more\s+information[.!?。！？]*$/i,
  /^the\s+agent\s+needs\s+more\s+information[.!?。！？]*$/i,
];

const ELICITATION_NOTE_FIELD_NAME = /^(?:.*[_-])?(?:note|notes|remark|remarks|comment|comments|additional|extra|other|custom)(?:[_-]?\d+)?$/i;

/** Whether an elicitation message is generic upstream placeholder copy not worth repeating in resolved records. */
export function isGenericElicitationPlaceholder(text: string | null | undefined): boolean {
  const cleaned = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return true;
  return GENERIC_ELICITATION_PLACEHOLDERS.some((pattern) => pattern.test(cleaned));
}

export function elicitationDecisionKey(decision: AcpElicitationDecision): string {
  switch (decision) {
    case 'accepted': return 'sessions.acpElicitationAccepted';
    case 'completed': return 'sessions.acpUrlDone';
    case 'open_failed': return 'sessions.acpUrlOpenFailed';
    case 'declined': return 'sessions.acpElicitationDeclined';
    case 'cancelled': return 'sessions.acpElicitationCancelled';
    case 'withdrawn': return 'sessions.acpElicitationWithdrawn';
    default: return 'sessions.acpElicitationPending';
  }
}

/** Past-tense/resolved title for an already-settled elicitation record (never pending-tense "needs more information"). */
export function elicitationResolvedTitleKey(decision: AcpElicitationDecision): string {
  return decision === 'accepted' || decision === 'completed'
    ? 'sessions.acpElicitationResolvedTitle'
    : 'sessions.acpElicitationRecordTitle';
}

/**
 * Concise summary text for a resolved elicitation record. Drops generic upstream
 * placeholders like "The agent has a question." and falls back to the first meaningful
 * schema field title, or null when nothing meaningful exists.
 */
export function elicitationResolvedSummary(
  item: Pick<AcpElicitation, 'message' | 'requestedSchema'>,
): string | null {
  const rawMessage = (item.message ?? '')
    .replace(/(?:^|\n)(?:The\s+agent|[A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+){0,2})\s+keeps\s+working\s+while\s+you\s+answer\.?(?:\s*Your\s+answer\s+continues\s+the\s+conversation\.?)?/gi, '')
    .replace(/(?:^|\n)Your\s+answer\s+continues\s+the\s+conversation\.?/gi, '')
    .trim();
  if (rawMessage && !isGenericElicitationPlaceholder(rawMessage)) {
    const preview = previewText(rawMessage);
    if (preview && !isGenericElicitationPlaceholder(preview)) return preview;
  }
  const properties = item.requestedSchema?.properties;
  if (properties) {
    for (const [name, field] of Object.entries(properties)) {
      if (ELICITATION_NOTE_FIELD_NAME.test(name.trim())) continue;
      const title = (field?.title ?? '').trim();
      if (title && !isGenericElicitationPlaceholder(title)) {
        const preview = previewText(title);
        if (preview) return preview;
      }
    }
  }
  return null;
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
  } else if (/^[\\/]/.test(value) && !/^[\\/]+[a-z]:/i.test(value)) {
    // Outside the directory the whole source stays readable: `/etc/hosts`, `//server/share/a`.
    const lead = /^[\\/]{2}[^\\/]/.test(value) ? '//' : '/';
    return { name: parts[parts.length - 1] ?? value, folder: `${lead}${parts.slice(0, -1).join('/')}` };
  }
  const name = parts[parts.length - 1] ?? value;
  const folder = parts.slice(0, -1).join('/');
  return { name, folder: /^[a-z]:$/i.test(folder) ? `${folder}/` : folder };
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

export function decodeFileUrl(value: string): string | null {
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

/**
 * Strips a single pair of outer Markdown code fences (e.g. ```console ... ```)
 * ONLY when the entire text is wrapped by that one top-level fenced block (R4).
 * Embedded code blocks, prose before/after the fence, multiple blocks, or unclosed
 * fences are returned unchanged.
 */
export function stripOuterCodeFence(text: string): string {
  if (!text) return text;
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.trim();
  if (!trimmed.startsWith('```') && !trimmed.startsWith('~~~')) return text;
  const lines = trimmed.split('\n');
  if (lines.length < 2) return text;

  const openMatch = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[0]);
  if (!openMatch) return text;
  const fence = openMatch[1];
  const fenceChar = fence[0];
  const info = openMatch[2];
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (fenceChar === '`' && info.includes('`')) return text;

  const closePattern = new RegExp(`^ {0,3}${fenceChar}{${fence.length},}[ \\t]*$`);
  if (!closePattern.test(lines[lines.length - 1])) return text;
  for (let index = 1; index < lines.length - 1; index += 1) {
    if (closePattern.test(lines[index])) return text;
  }

  return lines.slice(1, -1).join('\n');
}

/** Older composers appended an ordered image list to the stored user text. */
export function visibleMessageText(message: Pick<AcpMessage, 'role' | 'text' | 'attachments'>): string {
  const { text } = message;
  if (message.role !== 'user' || !message.attachments?.some((item) => item.type === 'image')) return text;
  const footer = /(?:^|\r?\n\r?\n)(?:附图对应：|Attached images: )([^\r\n]+)$/.exec(text);
  if (!footer) return text;
  const entries = footer[1].split(/ · (?=#\d+ \[)/);
  const count = message.attachments.filter((item) => item.type === 'image').length;
  if (entries.length !== count) return text;
  const generated = entries.every((entry, index) => {
    const match = /^#(\d+) \[(?:Image|图片) [1-9]\d*\](?: \(.+\))?$/.exec(entry);
    return match?.[1] === String(index + 1);
  });
  return generated ? text.slice(0, footer.index) : text;
}

export type AcpMessageCategory = 'plain' | 'session' | 'command' | 'skill';

export type AcpMessageClassification = {
  category: AcpMessageCategory;
  /** Command or skill token when detected (e.g. '/review', '/$using-workflow'), else null. */
  token: string | null;
  /** Compact one-line summary for collapsed card headers. */
  summary: string;
  /** Whether the message should collapse by default into a structured summary card. */
  collapsible: boolean;
  /** Sender / recipient when reported on session-to-session dispatches. */
  sender: string | null;
  recipient: string | null;
};

const MESSAGE_COLLAPSE_LINES = 4;
const MESSAGE_COLLAPSE_CHARS = 240;

function firstMeaningfulLine(text: string): string {
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const cleaned = previewText(raw.replace(/^#+\s+/, ''));
    if (cleaned) return cleaned;
  }
  return previewText(text);
}

function isLongStructuredBody(text: string): boolean {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length > MESSAGE_COLLAPSE_CHARS) return true;
  return normalized.split('\n').length >= MESSAGE_COLLAPSE_LINES;
}

/**
 * Classifies an ACP timeline message for structured rendering (R6):
 * - `role === 'session'` -> compact collapsible Agent dispatch card with sender/recipient.
 * - Slash commands (`/cmd`) and skill triggers (`/$skill`) or standard XML/skill prompt
 *   envelopes -> structured command/skill badge; long expanded bodies collapse by default.
 * - Ordinary user prompts and agent replies -> `'plain'`, never collapsed.
 */
export function classifyAcpMessage(
  message: Pick<AcpMessage, 'role' | 'text' | 'sender' | 'recipient'>,
): AcpMessageClassification {
  const text = message.text ?? '';
  const trimmed = text.trim();
  const sender = message.sender?.trim() || null;
  const recipient = message.recipient?.trim() || null;

  if (message.role === 'session') {
    return {
      category: 'session',
      token: null,
      summary: firstMeaningfulLine(trimmed),
      collapsible: trimmed.length > 0,
      sender,
      recipient,
    };
  }

  if (message.role === 'thought') {
    return {
      category: 'plain',
      token: null,
      summary: previewText(trimmed),
      collapsible: false,
      sender: null,
      recipient: null,
    };
  }

  // XML command envelope (e.g. <command-name>/review</command-name> ...).
  if (trimmed.startsWith('<command-name>') || trimmed.startsWith('<command-message>')) {
    const nameMatch = /<command-name>\s*([^<\n]+?)\s*<\/command-name>/i.exec(trimmed);
    const argsMatch = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/i.exec(trimmed);
    const msgMatch = /<command-message>\s*([^<\n]+?)\s*<\/command-message>/i.exec(trimmed);
    const rawToken = nameMatch?.[1] || (msgMatch?.[1] ? `/${msgMatch[1].replace(/^\/+/, '')}` : null);
    const token = rawToken ? (rawToken.startsWith('/') ? rawToken : `/${rawToken}`) : null;
    const category: AcpMessageCategory = token?.startsWith('/$') ? 'skill' : 'command';
    const summary = previewText(argsMatch?.[1] || msgMatch?.[1] || token || firstMeaningfulLine(trimmed));
    return {
      category,
      token,
      summary,
      collapsible: true,
      sender: null,
      recipient: null,
    };
  }

  // Skill expansion envelope (e.g. <skill ...> or "Base directory for this skill: ...").
  if (/^<skill[\s>]/i.test(trimmed) || /^Base directory for this skill:/i.test(trimmed)) {
    const attrName = /^<skill\b[^>]*\bname=["']([^"']+)["']/i.exec(trimmed)?.[1]
      ?? /<skill[-_]name>\s*([^<\n]+?)\s*<\/skill[-_]name>/i.exec(trimmed)?.[1]
      ?? /^#\s+(?:Skill:\s*)?([^\n]+)/m.exec(trimmed)?.[1]
      ?? null;
    const withoutHeader = trimmed.replace(/^Base directory for this skill:[^\n]*\n*/i, '').trim();
    const summary = attrName?.trim() || firstMeaningfulLine(withoutHeader || trimmed);
    return {
      category: 'skill',
      token: attrName?.trim() || null,
      summary,
      collapsible: isLongStructuredBody(trimmed),
      sender: null,
      recipient: null,
    };
  }

  // User slash command or skill invocation (`/cmd` or `/$skill`), excluding Unix file paths (`/a/b`).
  if (message.role === 'user' && trimmed.startsWith('/') && !/^\/[^/\s]+\//.test(trimmed)) {
    const match = /^(\/\$?[A-Za-z0-9_.:-]+)(?:[ \t]+([^\n]*))?(?:\r?\n([\s\S]*))?$/.exec(trimmed);
    if (match) {
      const token = match[1];
      const inlineRest = (match[2] ?? '').trim();
      const extraBody = (match[3] ?? '').trim();
      const category: AcpMessageCategory = token.startsWith('/$') ? 'skill' : 'command';
      const summary = inlineRest
        ? previewText(inlineRest)
        : extraBody
          ? firstMeaningfulLine(extraBody)
          : token;
      return {
        category,
        token,
        summary,
        collapsible: isLongStructuredBody(trimmed),
        sender: null,
        recipient: null,
      };
    }
  }

  return {
    category: 'plain',
    token: null,
    summary: firstMeaningfulLine(trimmed),
    collapsible: false,
    sender: null,
    recipient: null,
  };
}

/** A session id as a row shows it: readable names stay whole, a long generated id is cut to
 *  its first 8 characters. `full` is what a copy hands back. */
export type SessionIdView = { full: string; short: string };

const SESSION_ID_SHORT = 8;
/** Names up to this length (`main`, `worker-ui`) read whole; only longer ids are shortened. */
const SESSION_ID_KEEP = 12;

export function shortSessionId(id: string | null | undefined): SessionIdView | null {
  const full = (id ?? '').trim();
  if (!full) return null;
  return { full, short: full.length > SESSION_ID_KEEP ? full.slice(0, SESSION_ID_SHORT) : full };
}

export type SessionMetaKind = 'role' | 'verdict' | 'status' | 'concerns';
export type SessionMetaTone = 'success' | 'danger' | 'warning' | 'neutral';

export type SessionMetaChip = {
  kind: SessionMetaKind;
  /** The key as the message wrote it, lower-cased (`role`, `decision`, `结论`). */
  key: string;
  value: string;
  tone: SessionMetaTone;
};

export type SessionMessageMeta = {
  /** At most three chips, role first, then the verdict, then the status. */
  chips: SessionMetaChip[];
  /** What is left to read once the chips are taken out; the first meaningful line otherwise. */
  summary: string;
  sender: SessionIdView | null;
  recipient: SessionIdView | null;
};

const SESSION_META_KEYS: Record<string, SessionMetaKind> = {
  role: 'role', '角色': 'role',
  decision: 'verdict', verdict: 'verdict', conclusion: 'verdict', '结论': 'verdict', '决定': 'verdict', '决策': 'verdict',
  status: 'status', '状态': 'status',
  concerns: 'concerns', '关注': 'concerns', '关注项': 'concerns',
};
const SESSION_META_ORDER: SessionMetaKind[] = ['role', 'verdict', 'status', 'concerns'];
const SESSION_META_MAX = 3;
const SESSION_META_LINES = 12;
const SESSION_META_VALUE_MAX = 32;
const SUCCESS_VALUES = new Set(['proceed', 'pass', 'passed', 'approve', 'approved', 'accept', 'accepted', 'ok', 'lgtm', 'success', 'succeeded', 'completed', 'complete', 'done', 'ship', '通过', '同意', '完成', '已完成']);
const DANGER_VALUES = new Set(['blocked', 'block', 'fail', 'failed', 'failure', 'reject', 'rejected', 'error', 'errored', 'changes_requested', 'request_changes', 'needs_changes', 'stop', '阻塞', '失败', '拒绝', '不通过']);
const WARNING_VALUES = new Set(['completed_with_concerns', 'needs_context', 'concerns', 'revise', 'partial', 'warning', '有关注', '需补充']);
const EMPTY_META_VALUES = new Set(['', '[]', '{}', 'none', 'null', 'n/a', '-', '无', '“”', '""']);

const META_KEY_SOURCE = Object.keys(SESSION_META_KEYS).sort((a, b) => b.length - a.length).map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
/** A key at the start of a line, after list markers or bold: `- **Role**: reviewer`. */
const META_LINE_START = new RegExp(`^(?:[-*>•]\\s*)?(?:\\*\\*|__)?(${META_KEY_SOURCE})(?:\\*\\*|__)?\\s*[:：=]`, 'i');
/** Every key on a line: `role: reviewer decision: proceed`. */
const META_PAIR = new RegExp(`(^|[\\s,;|·，；])(?:[-*>•]\\s*)?(?:\\*\\*|__)?(${META_KEY_SOURCE})(?:\\*\\*|__)?\\s*[:：=](?:\\*\\*|__)?\\s*`, 'gi');

function metaTone(kind: SessionMetaKind, value: string): SessionMetaTone {
  if (kind === 'role') return 'neutral';
  const normalized = value.toLowerCase().replace(/[\s-]+/g, '_');
  if (WARNING_VALUES.has(normalized)) return 'warning';
  if (SUCCESS_VALUES.has(normalized)) return 'success';
  if (DANGER_VALUES.has(normalized)) return 'danger';
  if (kind === 'concerns') return 'warning';
  return 'neutral';
}

/** Multi-word values a verdict or status may be written as (`request changes`), longest first. */
const KNOWN_META_PHRASES = [...SUCCESS_VALUES, ...DANGER_VALUES, ...WARNING_VALUES]
  .sort((a, b) => b.length - a.length)
  .map((value) => value.split('_').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_-]+'));
const KNOWN_META_PHRASE = new RegExp(`^(?:${KNOWN_META_PHRASES.join('|')})(?=$|[\\s,;|·，；。.!?:：)"'\`”’])`, 'i');
/** Where a single value ends and the message's own text begins: `proceed — looks good`. */
const META_CLAUSE_END = /\s+[—–-]+\s+|\s*[,;|，；。！？!?]\s*|\.(?:\s|$)|\s+\(/;
/** Words that open a sentence rather than name a value: `Status: the build is green`. */
const PROSE_OPENERS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'it', 'its', 'we', 'i', 'you', 'they', 'there', 'all', 'some', 'my', 'our', 'is', 'was', 'are']);
const META_VALUE_WORDS = 4;

function trimMetaValue(text: string): string {
  return text.trim().replace(/^["'`“‘]+/, '').replace(/["'`”’]+$/, '').replace(/[.。:：]+$/, '').trim();
}

/** A value that reads as a sentence is the message's text, not a chip. */
function isProseValue(value: string): boolean {
  if (!value) return false;
  if (value.length > SESSION_META_VALUE_MAX) return true;
  const words = value.split(/\s+/);
  if (words.length > META_VALUE_WORDS) return true;
  return words.length > 1 && PROSE_OPENERS.has(words[0].toLowerCase());
}

/**
 * The value after a key. A key alone on its line owns the whole value up to the first clause
 * break (`Role: Code Reviewer`, `Decision: request changes`). A value that runs on into the
 * message's own text (`decision: proceed 审查通过`, the last key of a line) is a known verdict
 * phrase or its first word. A value that reads as a sentence is no chip; it stays in `rest`.
 */
function metaValue(raw: string, runsOn: boolean): { value: string; rest: string } {
  const text = raw.trim().replace(/^["'`“‘]+/, '');
  if (/^\[/.test(text)) {
    // A list (`concerns: [a, b]`) reads as its item count; `[]` is no value.
    const close = text.indexOf(']');
    const inner = close >= 0 ? text.slice(1, close).trim() : text.slice(1).trim();
    const count = inner ? inner.split(',').filter((part) => part.trim()).length : 0;
    return { value: count ? String(count) : '', rest: close >= 0 ? text.slice(close + 1) : '' };
  }
  // A bold value (`Decision: **request changes**`) is the bold span; what follows is text.
  const bold = META_BOLD_VALUE.exec(text);
  if (bold) {
    const after = text.slice(bold[0].length);
    const inner = metaValue(bold[2], false);
    if (!inner.value) return { value: '', rest: `${bold[2]}${after}` };
    return { value: inner.value, rest: `${inner.rest} ${after}` };
  }
  const unwrapped = text.replace(/^(?:\*\*|__)/, '');
  // A Latin value running into CJK text (`reviewer 请审查 T5 的改动`) ends at the script change.
  const cjk = /^[A-Za-z]/.test(unwrapped) ? META_CJK.exec(unwrapped) : null;
  if (cjk && cjk.index > 0) {
    const head = metaValueCore(unwrapped.slice(0, cjk.index), runsOn);
    if (!head.value) return { value: '', rest: unwrapped };
    return { value: head.value, rest: `${head.rest} ${unwrapped.slice(cjk.index)}` };
  }
  return metaValueCore(unwrapped, runsOn);
}

const META_BOLD_VALUE = /^(\*\*|__)(.+?)\1/;
const META_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Clause punctuation a value phrase leaves behind (`proceed.`): not part of the text. */
const META_REST_LEAD = /^["'`”’]*\s*[.。!?！？]+/;

function metaValueCore(text: string, runsOn: boolean): { value: string; rest: string } {
  const phrase = KNOWN_META_PHRASE.exec(text);
  if (phrase) return { value: trimMetaValue(phrase[0]), rest: text.slice(phrase[0].length).replace(/^["'`”’]+/, '').replace(META_REST_LEAD, '') };
  if (runsOn) {
    const match = /^[^\s,;|·，；"'`”’]+/.exec(text);
    const value = trimMetaValue(match?.[0] ?? '');
    if (PROSE_OPENERS.has(value.toLowerCase())) return { value: '', rest: text };
    return { value, rest: text.slice(match?.[0].length ?? 0).replace(/^["'`”’]+/, '') };
  }
  const clause = META_CLAUSE_END.exec(text);
  const head = clause ? text.slice(0, clause.index) : text;
  const value = trimMetaValue(head);
  if (isProseValue(value)) return { value: '', rest: text };
  return { value, rest: clause ? text.slice((clause.index ?? 0) + clause[0].length) : '' };
}

function pushChip(found: Map<SessionMetaKind, SessionMetaChip>, key: string, value: string) {
  const lowered = key.toLowerCase();
  const kind = SESSION_META_KEYS[lowered];
  if (!kind || found.has(kind)) return;
  const clean = value.trim();
  if (EMPTY_META_VALUES.has(clean.toLowerCase())) return;
  const shown = clean.length > SESSION_META_VALUE_MAX ? `${clean.slice(0, SESSION_META_VALUE_MAX - 1)}…` : clean;
  found.set(kind, { kind, key: lowered, value: shown, tone: metaTone(kind, clean) });
}

function metaFromJson(text: string, found: Map<SessionMetaKind, SessionMetaChip>): string | null {
  if (!text.startsWith('{')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') pushChip(found, key, value);
    else if (Array.isArray(value) && SESSION_META_KEYS[key.toLowerCase()] === 'concerns') pushChip(found, key, value.length ? String(value.length) : '');
  }
  const summary = typeof record.summary === 'string' ? record.summary : typeof record.message === 'string' ? record.message : '';
  return previewText(summary);
}

/**
 * What a session-to-session message says about itself (R7). A dispatch or a review
 * receipt usually opens with `key: value` lines (`role: reviewer`, `decision: proceed`,
 * `status: completed`), or is a JSON report: those become at most three chips, role first,
 * and the rest is the summary. The sender and recipient read as short ids that still copy
 * whole. A message without any of these keys degrades to its first meaningful line.
 */
export function parseSessionMessageMeta(
  text: string | null | undefined,
  sender?: string | null,
  recipient?: string | null,
): SessionMessageMeta {
  const source = (text ?? '').replace(/\r\n/g, '\n').trim();
  const found = new Map<SessionMetaKind, SessionMetaChip>();
  let summary = metaFromJson(source, found);
  if (summary === null) {
    summary = '';
    let scanned = 0;
    let sawMeta = false;
    for (const raw of source.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('```')) break;
      // Front-matter fences (`---`) around key lines are not text.
      if (line === '---') continue;
      if (scanned >= SESSION_META_LINES) break;
      scanned += 1;
      if (!META_LINE_START.test(line)) {
        if (!summary) summary = previewText(line.replace(/^#+\s+/, ''));
        continue;
      }
      sawMeta = true;
      const pairs = [...line.matchAll(META_PAIR)];
      let rest = '';
      pairs.forEach((pair, index) => {
        const start = (pair.index ?? 0) + pair[0].length;
        const last = index + 1 >= pairs.length;
        const end = last ? line.length : (pairs[index + 1].index ?? line.length);
        // Between two keys the segment is the whole value; only the last key of a line with
        // several keys runs on into the message's own text.
        const value = metaValue(line.slice(start, end).replace(/[\s,;|·，；]+$/, ''), last && pairs.length > 1);
        if (value.value) pushChip(found, pair[2], value.value);
        else if (value.rest.trim()) {
          // A sentence after a key reads with its key: `Status: the build is green`.
          rest += ` ${line.slice(pair.index ?? 0, end).replace(/^[\s,;|·，；]*(?:[-*>•]\s*)?/, '').replace(/\*\*|__/g, '')}`;
          return;
        }
        rest += ` ${value.rest}`;
      });
      const leftover = previewText(rest.replace(/^(?:[\s,;|·，；:：—–-]|[.。!?！？](?=\s|$))+/, ''));
      if (leftover && !summary) summary = leftover;
    }
    if (!sawMeta) summary = firstMeaningfulLine(source);
  }
  const chips = SESSION_META_ORDER.flatMap((kind) => found.get(kind) ?? []).slice(0, SESSION_META_MAX);
  return {
    chips,
    summary: summary || '',
    sender: shortSessionId(sender),
    recipient: shortSessionId(recipient),
  };
}

/** Whether a timeline item is a user question (elicitation or userQuestion permission request). */
export function isAskUserItem(item: AcpTimelineItem): boolean {
  if (item.kind === 'elicitation') return true;
  return item.kind === 'tool' && item.permission?.userQuestion === true;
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

/** Live pending AskUser items (elicitations and userQuestion permissions), in timeline order (R7). */
export function pendingAskUserItems(
  snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>,
): Array<Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>> {
  if (snapshot.state === 'closed' || snapshot.state === 'failed') return [];
  const pending = new Set(snapshot.pending);
  if (!pending.size) return [];
  const items: Array<Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>> = [];
  for (const item of snapshot.timeline) {
    if (!isAskUserItem(item)) continue;
    const request = pendingRequest(item);
    if (request && pending.has(request)) items.push(item as Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' }>);
  }
  return items;
}

/** Live pending non-question approval items (permissions and out-of-directory access), in timeline order (R7). */
export function pendingApprovalItems(
  snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>,
): string[] {
  if (snapshot.state === 'closed' || snapshot.state === 'failed') return [];
  const pending = new Set(snapshot.pending);
  if (!pending.size) return [];
  const ids: string[] = [];
  for (const item of snapshot.timeline) {
    if (isAskUserItem(item)) continue;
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
  /** The pending requests only ask for information (a form or userQuestion), not for an authorization. */
  asksQuestion: boolean;
  /** Present only while a main-session context compaction is actively running (R5). */
  compaction?: AcpCompaction;
};

/** Returns the newest actively running main-session compaction item, if any (R5). */
export function activeCompaction(
  snapshot: Pick<AcpSessionSnapshot, 'state' | 'timeline'>,
): AcpCompaction | null {
  if (snapshot.state === 'closed' || snapshot.state === 'failed') return null;
  for (let index = snapshot.timeline.length - 1; index >= 0; index -= 1) {
    const item = snapshot.timeline[index];
    if (item.kind === 'compaction' && item.status === 'running' && !item.subagent) {
      return item;
    }
  }
  return null;
}

/**
 * One phase for a snapshot, so no two surfaces can word the same moment differently.
 * A turn that is running is `output`; a turn stopped at a card is `waiting_permission`
 * when any request authorizes something and `waiting_answer` when every request is a
 * question; a session that takes a prompt is `idle`; an ended one is `disconnected`.
 * A session waiting on a login, or still connecting, is neither idle nor sending.
 */
export function acpRunPhase(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline' | 'hasSshOwner' | 'endReason'>): AcpRunPhase {
  const state = snapshot.state;
  if (state === 'closed' || state === 'failed') {
    const labelKey = state === 'failed' ? 'sessions.acpStateFailed'
      : snapshot.hasSshOwner && snapshot.endReason === 'exited' ? 'sessions.sshDisconnectedTitle' : 'sessions.taskEnded';
    return { phase: 'disconnected', labelKey, action: 'none', waitingFor: null, asksQuestion: false };
  }
  if (state === 'auth_required') {
    return { phase: 'login', labelKey: 'sessions.acpStateLogin', action: 'none', waitingFor: null, asksQuestion: false };
  }
  if (state === 'starting') {
    return { phase: 'idle', labelKey: 'sessions.acpStateStarting', action: 'stop', waitingFor: null, asksQuestion: false };
  }
  const compaction = activeCompaction(snapshot);
  if (state === 'stopping') {
    return compaction
      ? { phase: 'output', labelKey: 'sessions.acpStateStopping', action: 'stop', waitingFor: 'agent', asksQuestion: false, compaction }
      : { phase: 'output', labelKey: 'sessions.acpStateStopping', action: 'stop', waitingFor: 'agent', asksQuestion: false };
  }
  if (state === 'ready') {
    return compaction
      ? { phase: 'idle', labelKey: 'sessions.acpCompactionRunning', action: 'send', waitingFor: null, asksQuestion: false, compaction }
      : { phase: 'idle', labelKey: 'sessions.stateIdle', action: 'send', waitingFor: null, asksQuestion: false };
  }
  const pending = new Set(snapshot.pending);
  const requests = pending.size ? snapshot.timeline.flatMap((item) => {
    const request = pendingRequest(item);
    return request && pending.has(request) ? [{ kind: item.kind, request, item }] : [];
  }) : [];
  const asksQuestion = requests.length > 0 && requests.every((entry) => isAskUserItem(entry.item));
  if (state === 'waiting_permission') {
    if (!requests.length) {
      return compaction
        ? { phase: 'waiting_permission', labelKey: 'sessions.acpStateWaiting', action: 'stop', waitingFor: 'approval', asksQuestion: false, compaction }
        : { phase: 'waiting_permission', labelKey: 'sessions.acpStateWaiting', action: 'stop', waitingFor: 'approval', asksQuestion: false };
    }
    // Only a form or userQuestion permission is a question; any other permission authorizes an action.
    const question = asksQuestion;
    return compaction
      ? {
        phase: question ? 'waiting_answer' : 'waiting_permission',
        labelKey: question ? 'sessions.taskNeedsAnswer' : 'sessions.taskNeedsApproval',
        action: 'stop', waitingFor: question ? 'answer' : 'approval', asksQuestion: question, compaction,
      }
      : {
        phase: question ? 'waiting_answer' : 'waiting_permission',
        labelKey: question ? 'sessions.taskNeedsAnswer' : 'sessions.taskNeedsApproval',
        action: 'stop', waitingFor: question ? 'answer' : 'approval', asksQuestion: question,
      };
  }
  const labelKey = asksQuestion
    ? 'sessions.taskNeedsAnswer'
    : compaction
      ? 'sessions.acpCompactionRunning'
      : 'sessions.stateStreaming';
  return compaction
    ? {
      phase: asksQuestion ? 'waiting_answer' : 'output',
      labelKey,
      action: 'stop', waitingFor: asksQuestion ? 'answer' : 'agent', asksQuestion, compaction,
    }
    : {
      phase: asksQuestion ? 'waiting_answer' : 'output',
      labelKey,
      action: 'stop', waitingFor: asksQuestion ? 'answer' : 'agent', asksQuestion,
    };
}

export type ScrollFollowInput = {
  following: boolean;
  followHold: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  prevTop: number;
  prevHeight: number;
  prevClientHeight: number;
  userUp: boolean;
  userDown: boolean;
  scrollbarDrag: boolean;
  /** True while an explicit jump-to-latest is still converging (R4). */
  pinning?: boolean;
  slack?: number;
};

export type ScrollFollowDecision = {
  /** Whether auto-follow should be active after this scroll event. */
  atBottom: boolean;
  /** Whether the scroller should snap synchronously to the newest bottom. */
  snapToBottom: boolean;
  /** Whether followHold should be cleared (reader actively scrolled back to bottom). */
  clearFollowHold: boolean;
};

/**
 * Pure scroll-follow state transition used by AcpTimeline (R4):
 * - Keeps locked to bottom when streaming/layout growth increases scrollHeight while following.
 * - Never pulls back when the reader scrolls upward (userUp / scrollbar drag up / large upward jump).
 * - Reliably re-locks when the reader scrolls down to the bottom even if streaming grows
 *   scrollHeight by more than `slack` in the very same frame.
 * - Does not re-lock when the bottom came to the reader because content got shorter.
 */
export function evaluateScrollFollowTransition(input: ScrollFollowInput): ScrollFollowDecision {
  const slack = input.slack ?? 24;
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const clampedTop = Math.max(0, Math.min(input.scrollTop, maxTop));
  const distance = maxTop - clampedTop;
  const heightGrowth = Math.max(0, input.scrollHeight - input.prevHeight);
  const shrink = Math.max(0, input.prevHeight - input.scrollHeight);
  const clientGrow = Math.max(0, input.clientHeight - input.prevClientHeight);
  const layoutDelta = Math.abs(input.scrollHeight - input.prevHeight)
    + Math.abs(input.clientHeight - input.prevClientHeight);
  const movedDown = clampedTop > input.prevTop + 1;
  const movedUpBeyondShrink = clampedTop < input.prevTop - shrink - clientGrow - 2;
  const nearBottomAfterLayout = layoutDelta > 1 && clampedTop >= maxTop - layoutDelta - slack;

  if (maxTop <= slack) {
    return { atBottom: true, snapToBottom: false, clearFollowHold: true };
  }

  if (input.following) {
    const draggingUp = input.scrollbarDrag && clampedTop < input.prevTop - shrink - 1;
    if (input.userUp || draggingUp) {
      return { atBottom: false, snapToBottom: false, clearFollowHold: false };
    }
    if (input.scrollbarDrag) {
      return { atBottom: distance <= slack, snapToBottom: false, clearFollowHold: false };
    }
    if (input.pinning) {
      return { atBottom: true, snapToBottom: distance > 1, clearFollowHold: true };
    }
    if (distance <= slack) {
      return { atBottom: true, snapToBottom: heightGrowth > 0 && distance > 1, clearFollowHold: true };
    }
    if (!movedUpBeyondShrink || nearBottomAfterLayout) {
      return { atBottom: true, snapToBottom: true, clearFollowHold: true };
    }
    return { atBottom: false, snapToBottom: false, clearFollowHold: false };
  }

  // Not currently following.
  const activeDown = input.userDown || movedDown;
  if (input.userUp && !movedDown) {
    return { atBottom: false, snapToBottom: false, clearFollowHold: false };
  }
  if (distance <= slack) {
    // Content that shrank up to the reader is not the reader coming back (R2); a pane
    // that grew over the rest of the conversation is.
    const paneReachedBottom = clientGrow > 0 && shrink === 0 && !input.followHold;
    if (activeDown || paneReachedBottom) {
      return { atBottom: true, snapToBottom: heightGrowth > 0 && distance > 1, clearFollowHold: true };
    }
    return { atBottom: false, snapToBottom: false, clearFollowHold: false };
  }
  const prevMaxTop = Math.max(0, input.prevHeight - input.clientHeight);
  const reachedPrevBottom = prevMaxTop - clampedTop <= slack;
  if (activeDown && heightGrowth > 0 && reachedPrevBottom && distance <= slack + heightGrowth) {
    return { atBottom: true, snapToBottom: true, clearFollowHold: true };
  }
  return { atBottom: false, snapToBottom: false, clearFollowHold: false };
}

/**
 * The last seen scroll height after the view moved by `amount` to make up for content that
 * changed above it (R1). That part of a height change is not output at the end, so it must
 * not look like the bottom moving away. Only a change not seen yet is taken in, and any
 * growth beyond `amount` stays: it is at the end.
 */
export function heightAfterShift(lastHeight: number, scrollHeight: number, amount: number): number {
  const unseen = scrollHeight - lastHeight;
  return lastHeight + (amount > 0 ? Math.max(0, Math.min(unseen, amount)) : Math.min(0, Math.max(unseen, amount)));
}

/** Single atomic programmatic follow-bottom epoch (R7): replaces single-write prevTop tracking
 *  so repeated writes in one frame, tab/page switches, and rapid streaming bursts never allow
 *  delayed browser scroll events to flip auto-follow back off. */
export type FollowBurstState = {
  epoch: number;
  floorTop: number;
  expiresAt: number;
  lastWriteAt: number;
  settling: boolean;
};

export function createFollowBurstState(): FollowBurstState {
  return {
    epoch: 0,
    floorTop: 0,
    expiresAt: -Infinity,
    lastWriteAt: -Infinity,
    settling: false,
  };
}

export function beginFollowBurst(
  state: FollowBurstState,
  params: {
    now: number;
    currentTop: number;
    durationMs: number;
    settling: boolean;
  },
): FollowBurstState {
  const active = state.settling || params.now < state.expiresAt;
  return {
    epoch: state.epoch + 1,
    floorTop: active ? Math.min(state.floorTop, params.currentTop) : params.currentTop,
    expiresAt: Math.max(active ? state.expiresAt : -Infinity, params.now + params.durationMs),
    lastWriteAt: params.now,
    settling: state.settling || params.settling,
  };
}

export function recordFollowWrite(
  state: FollowBurstState,
  params: { now: number; beforeTop: number; graceMs: number },
): FollowBurstState {
  // While actively converging a jump or tab-switch restore, preserve the pre-burst floorTop
  // across all convergence writes. Once settled, refresh floorTop to beforeTop (preserving
  // only same-frame double writes within 20ms) so stale initial floorTop=0 never lingers
  // and legitimate non-wheel upward scrolls are never intercepted (R7).
  const sameFrameDoubleWrite = !state.settling
    && params.now < state.expiresAt
    && params.now - state.lastWriteAt < 20;
  const preserveFloor = state.settling || sameFrameDoubleWrite;
  return {
    epoch: state.epoch,
    floorTop: preserveFloor ? Math.min(state.floorTop, params.beforeTop) : params.beforeTop,
    expiresAt: Math.max(state.settling ? state.expiresAt : -Infinity, params.now + params.graceMs),
    lastWriteAt: params.now,
    settling: state.settling,
  };
}

export function settleFollowBurst(
  state: FollowBurstState,
  params: { now: number; currentTop?: number; tailGraceMs: number },
): FollowBurstState {
  return {
    epoch: state.epoch,
    floorTop: params.currentTop ?? state.floorTop,
    expiresAt: params.now + params.tailGraceMs,
    lastWriteAt: params.now,
    settling: false,
  };
}

export function clearFollowBurst(state: FollowBurstState): FollowBurstState {
  return {
    epoch: state.epoch + 1,
    floorTop: 0,
    expiresAt: -Infinity,
    lastWriteAt: -Infinity,
    settling: false,
  };
}

export function isFollowBurstActive(
  state: FollowBurstState,
  params: { now: number; scrollTop: number; userUp: boolean; scrollbarDrag: boolean },
): boolean {
  if (params.userUp || params.scrollbarDrag) return false;
  if (state.settling) return params.scrollTop >= state.floorTop - 4;
  if (params.now < state.expiresAt) return params.scrollTop >= state.floorTop - 4;
  return false;
}

/** A longer pause between two wheel ticks separates two gestures. */
const WHEEL_STREAM_GAP_MS = 150;
/** Inertia still running this long after the press is no longer held back. */
const JUMP_INERTIA_MAX_MS = 1600;
/** Below this many pixels a decaying tail repeats the same whole-pixel delta (9, 9, 8, 8 …). */
const INERTIA_TAIL_DELTA = 16;
/** Ticks above the tail that may fail to shrink before the stream counts as driven. */
const INERTIA_PLATEAU_TICKS = 5;

/** The wheel ticks seen last, and whether they are the inertia "latest" was pressed in (R3). */
export type JumpInertiaState = {
  lastAt: number;
  lastDelta: number;
  /** Ignore the running upward stream until this moment; -Infinity when nothing is ignored. */
  ignoreUntil: number;
  plateau: number;
};

export function createJumpInertiaState(): JumpInertiaState {
  return { lastAt: -Infinity, lastDelta: 0, ignoreUntil: -Infinity, plateau: 0 };
}

/** "Latest" was pressed: an upward stream still running at that moment is old inertia. */
export function armJumpInertia(state: JumpInertiaState, now: number): JumpInertiaState {
  const running = state.lastDelta < 0 && now - state.lastAt <= WHEEL_STREAM_GAP_MS;
  return { ...state, ignoreUntil: running ? now + JUMP_INERTIA_MAX_MS : -Infinity, plateau: 0 };
}

/** The reader took over by other means (key, touch, scrollbar): nothing is ignored any more. */
export function releaseJumpInertia(state: JumpInertiaState): JumpInertiaState {
  return state.ignoreUntil === -Infinity ? state : { ...state, ignoreUntil: -Infinity, plateau: 0 };
}

/** Whether a scroll now still belongs to the ignored inertia. */
export function isJumpInertiaActive(state: JumpInertiaState, now: number): boolean {
  return now < state.ignoreUntil && now - state.lastAt <= WHEEL_STREAM_GAP_MS;
}

/**
 * Takes one wheel tick. It is ignored only while it continues the upward stream that was
 * running when "latest" was pressed, without a pause and still losing speed; a pause, a
 * turn, a speed-up or a steady drive is a new gesture and ends the ignoring.
 */
export function trackJumpInertia(state: JumpInertiaState, tick: { at: number; deltaY: number }): { state: JumpInertiaState; ignored: boolean } {
  const size = Math.abs(tick.deltaY);
  const previous = Math.abs(state.lastDelta);
  const plateau = size >= previous && size > INERTIA_TAIL_DELTA ? state.plateau + 1 : 0;
  const ignored = tick.deltaY < 0
    && tick.at < state.ignoreUntil
    && tick.at - state.lastAt <= WHEEL_STREAM_GAP_MS
    && size <= previous * 1.25 + 2
    && plateau < INERTIA_PLATEAU_TICKS;
  return {
    state: { lastAt: tick.at, lastDelta: tick.deltaY, ignoreUntil: ignored ? state.ignoreUntil : -Infinity, plateau: ignored ? plateau : 0 },
    ignored,
  };
}

export function evaluateConvergenceStep(params: {
  distance: number;
  lastRowMounted: boolean;
  heightDelta: number;
  stableFrames: number;
  totalFrames: number;
  streaming: boolean;
  maxFrames?: number;
}): { done: boolean; nextStable: number } {
  const arrived = params.distance <= 2 && params.lastRowMounted;
  const settledFrame = arrived && (params.streaming || Math.abs(params.heightDelta) <= 1);
  const nextStable = settledFrame ? params.stableFrames + 1 : 0;
  const maxFrames = params.maxFrames ?? 48;
  return {
    done: nextStable >= 3 || params.totalFrames >= maxFrames,
    nextStable,
  };
}

/**
 * Returns true when the browser currently holds a non-empty text selection inside `container`
 * (or anywhere when `container` is omitted), used to avoid accidental collapses on text selection (R6).
 */
export function hasNonEmptySelectionIn(container?: HTMLElement | null): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
  if (!container || sel.rangeCount === 0) return true;
  const ancestor = sel.getRangeAt(0).commonAncestorContainer;
  return container.contains(ancestor);
}

/**
 * Computes the clamped scrollTop needed to bring a collapsed section's header back into view
 * (leaving `margin` px of breathing room from the top of the scroll container) when the header
 * had scrolled out above the viewport before collapse (R6).
 */
export function computeFoldAnchorScrollTop(params: {
  headTop: number;
  scrollerTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  margin?: number;
}): number | null {
  const margin = params.margin ?? 16;
  const delta = params.headTop - params.scrollerTop - margin;
  const maxTop = Math.max(0, params.scrollHeight - params.clientHeight);
  const nextTop = Math.max(0, Math.min(maxTop, params.scrollTop + delta));
  return Math.abs(nextTop - params.scrollTop) > 1 ? nextTop : null;
}

/**
 * The stage bar's coarse wording of a phase (R1). The status line under the timeline
 * says the exact moment (等待批准, 等待回答, 正在执行 X, 正在停止); the stage bar only
 * says which kind of moment it is, so the two never repeat the same sentence:
 * running/stopping is 运行中, any approval or question is 等你处理, idle is 等待输入,
 * starting is 正在连接, a login is 需要登录, and an ended one is 已结束 or 启动失败.
 */
export function acpHeaderLabelKey(phase: Pick<AcpRunPhase, 'phase' | 'labelKey'>): string {
  switch (phase.phase) {
    case 'output': return 'sessions.running';
    case 'waiting_permission':
    case 'waiting_answer': return 'sessions.acpStateWaiting';
    case 'login': return 'sessions.acpStateLogin';
    case 'disconnected': return phase.labelKey === 'sessions.acpStateFailed' ? 'sessions.acpStateFailed' : 'sessions.taskEnded';
    case 'idle':
    default: return phase.labelKey === 'sessions.acpStateStarting' ? 'sessions.acpStateStarting' : 'sessions.stateIdle';
  }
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

/** Below this share the ring alone says enough; the number is in its tooltip and label. */
export const USAGE_NUMBER_FROM = 0.7;

/** What the usage meter shows: the share used (null without a known size) and whether
 *  it is near the limit. */
export function usageLevel(used: number, size: number): { ratio: number | null; high: boolean } {
  if (!(size > 0)) return { ratio: null, high: false };
  const ratio = Math.max(0, used / size);
  return { ratio, high: ratio >= USAGE_HIGH };
}

/** After the reader dismissed the near-limit notice, usage has to fall below this share
 *  before crossing USAGE_HIGH can show it again (ADR-7): a reading that hovers around
 *  the threshold does not bring a closed notice back. */
export const USAGE_NOTICE_REARM = 0.6;

/** What a conversation remembers about its near-limit notice. */
export type ContextNoticeMemory = { dismissed: boolean };

/**
 * Whether the near-limit notice above the input shows for this usage, and what to
 * remember (R7). Without a reported usage or a known window size nothing shows and
 * nothing changes. A dismissal holds until usage falls below USAGE_NOTICE_REARM.
 */
export function contextNoticeState(
  memory: ContextNoticeMemory,
  usage: { used: number; size: number } | null | undefined,
): { show: boolean; ratio: number | null; memory: ContextNoticeMemory } {
  const ratio = usage ? usageLevel(usage.used, usage.size).ratio : null;
  if (ratio === null) return { show: false, ratio, memory };
  const next = memory.dismissed && ratio < USAGE_NOTICE_REARM ? { dismissed: false } : memory;
  return { show: !next.dismissed && ratio >= USAGE_HIGH, ratio, memory: next };
}

/** Whether the agent declared a `/compact` command the notice can offer. */
export function hasCompactCommand(commands: readonly { name: string }[] | null | undefined): boolean {
  return (commands ?? []).some((command) => command.name.replace(/^\//, '').trim().toLowerCase() === 'compact');
}

/** Lines past which a code block offers to fold itself away. */
export const CODE_FOLD_MIN_LINES = 12;

const REPORT_KEYS = /^(status|state|decision|verdict|result|outcome|conclusion)$/i;

export type CodeFold = {
  /** The block can be folded at all. */
  foldable: boolean;
  /** It is a machine-readable report (an agent's or a subtask's result): folded by default. */
  report: boolean;
  /** One line telling what the folded block holds. */
  summary: string;
};

/**
 * How one fenced block folds. A YAML/JSON report an agent or a subtask returns
 * (`status: complete`, `decision: proceed`, `summary: …`) is read through its
 * leading fields and stays folded until asked for; any other long block keeps its
 * text open and only offers a fold.
 */
export function codeFold(code: string, language: string | null): CodeFold {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  const foldable = lines.length > CODE_FOLD_MIN_LINES;
  const lang = (language ?? '').toLowerCase();
  const structured = !lang || ['yaml', 'yml', 'json', 'jsonc', 'text', 'txt', 'plain', 'toml'].includes(lang);
  const fields: Array<[string, string]> = [];
  if (structured) {
    for (const raw of lines.slice(0, 40)) {
      // Top-level YAML/TOML keys, or the first level of a JSON object.
      const match = /^(?:"([A-Za-z_][\w-]*)"|\s{2,4}"([A-Za-z_][\w-]*)"|([A-Za-z_][\w-]*))\s*[:=]\s*(.*?)\s*,?\s*$/.exec(raw);
      if (!match) continue;
      const key = match[1] ?? match[2] ?? match[3];
      const value = match[4].replace(/^["']|["']$/g, '');
      if (value && !/^[>|[{]-?$/.test(value)) fields.push([key, value]);
      if (fields.length >= 6) break;
    }
  }
  const leading = fields.slice(0, 3);
  const report = foldable && fields.length >= 2 && leading.some(([key]) => REPORT_KEYS.test(key));
  const summary = report
    ? fields.filter(([key]) => REPORT_KEYS.test(key)).slice(0, 3).map(([key, value]) => `${key}: ${previewText(value)}`).join(' · ')
    : previewText(lines.find((line) => line.trim()) ?? '');
  return { foldable, report, summary };
}

/** `[Image: source: /path/to/file.png]`: how a CLI names a picture it saved instead of sending. */
const IMAGE_SOURCE_LINE = /^[ \t]*\[Image:\s*source:\s*([^\]\n]+?)\s*\][ \t]*$/gm;

/** The saved-picture paths a text names, and the text without those lines. */
export function splitImageSources(text: string): { text: string; sources: string[] } {
  const sources: string[] = [];
  const rest = text.replace(IMAGE_SOURCE_LINE, (_, path: string) => { sources.push(path.trim()); return ''; });
  return sources.length ? { text: rest.replace(/\n{3,}/g, '\n\n').trim(), sources } : { text, sources };
}

export type ParsedCommandOutput = {
  /** Whether a recognized command metadata header envelope was parsed. */
  structured: boolean;
  /** Parsed exit code when reported in the metadata envelope. */
  exitCode: number | null;
  /** Elapsed duration in milliseconds when both start and end timestamps were present. */
  durationMs: number | null;
  /** The command output body (without the metadata header), or the cleaned raw text. */
  body: string;
  /** Number of output lines in `body` (0 when empty). */
  lineCount: number;
  /** Cleaned raw text (with outer Markdown code fence stripped). */
  raw: string;
};

/**
 * Parses common structured shell-execution envelopes (`Created At:` / `Completed At:` /
 * `Command exited with code N.` / `Command output:`) into clean metadata + body so the
 * command console card can show semantic exit badges and concise output without CLI IDs.
 */
export function parseCommandOutput(raw: string): ParsedCommandOutput {
  const cleaned = stripOuterCodeFence(raw).replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');
  // An internal run of blank lines must cost one scan, even when more output follows.
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') end -= 1;
  let index = 0;
  let startedAt: number | null = null;
  let completedAt: number | null = null;
  let exitCode: number | null = null;
  let metaLines = 0;
  let sawOutputMarker = false;

  // Scan up to 12 leading header lines (skipping blank separators between header fields).
  while (index < lines.length && index < 12) {
    const line = lines[index].trim();
    if (!line) {
      if (metaLines === 0) {
        index += 1;
        continue;
      }
      // Blank line after metadata: peek ahead to see if another header / output marker follows.
      const next = (lines[index + 1] ?? '').trim();
      if (/^(?:Completed At|Finished At|Command exited|Process exited|Exit (?:code|status)|Command output|Stdout|Stderr|Output)\b/i.test(next)) {
        index += 1;
        continue;
      }
      break;
    }
    const createdMatch = /^(?:Created|Started) At:\s*(.+)$/i.exec(line);
    if (createdMatch) {
      const parsed = Date.parse(createdMatch[1].trim());
      if (Number.isFinite(parsed)) startedAt = parsed;
      metaLines += 1;
      index += 1;
      continue;
    }
    const completedMatch = /^(?:Completed|Finished) At:\s*(.+)$/i.exec(line);
    if (completedMatch) {
      const parsed = Date.parse(completedMatch[1].trim());
      if (Number.isFinite(parsed)) completedAt = parsed;
      metaLines += 1;
      index += 1;
      continue;
    }
    const exitMatch = /^(?:(?:Command|Process) exited with code|Exit (?:code|status)\s*:)\s*(-?\d+)\.?$/i.exec(line);
    if (exitMatch) {
      const parsed = Number.parseInt(exitMatch[1], 10);
      if (Number.isFinite(parsed)) exitCode = parsed;
      metaLines += 1;
      index += 1;
      continue;
    }
    if (/^(?:Command output|Output|Stdout):\s*$/i.test(line)) {
      metaLines += 1;
      sawOutputMarker = true;
      index += 1;
      break;
    }
    break;
  }

  const structured = metaLines > 0 && (exitCode !== null || sawOutputMarker || (startedAt !== null && completedAt !== null));
  if (!structured) {
    const trimmed = cleaned.trim();
    return {
      structured: false,
      exitCode: null,
      durationMs: null,
      body: cleaned,
      lineCount: trimmed ? end : 0,
      raw: cleaned,
    };
  }

  // Drop at most one blank separator line right after the header envelope.
  if (index < lines.length && lines[index].trim() === '') index += 1;
  const body = lines.slice(index, end).join('\n');
  const durationMs = startedAt !== null && completedAt !== null && completedAt >= startedAt
    ? completedAt - startedAt
    : null;
  const lineCount = body.trim() ? end - index : 0;
  return {
    structured: true,
    exitCode,
    durationMs,
    body,
    lineCount,
    raw: cleaned,
  };
}

/** Compact duration label for command/step headers (`420ms`, `2s`, `1m 12s`). */
export function formatCommandDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}
