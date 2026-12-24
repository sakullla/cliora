import type { AcpTimelineItem, AcpToolCall } from '../../../types/acp';
import { activityCommandTitle, cleanCommandTitle, visibleControls } from './acpView.ts';

/**
 * How the desktop views name a tool call: one readable line for a row or a heading, and the whole
 * command for the opened details. `timelineModel` and `acpView` keep their output, since the phone
 * shares them.
 */

type TitledCall = Pick<AcpToolCall, 'title' | 'callId'> & Partial<Pick<AcpToolCall, 'rawInput' | 'content'>>;

export type PatchOperation = 'add' | 'update' | 'delete' | 'move';

export type ToolHeadline =
  | { kind: 'text'; text: string }
  /** `operation` is `mixed` when the files are not all changed the same way. */
  | { kind: 'patch'; operation: PatchOperation | 'mixed'; file: string; files: number };

export type ToolDetail = {
  /** The command or patch with its own line breaks. */
  text: string;
  /** False when only a cut-off part of it was reported. */
  complete: boolean;
  /** The content entry the text was read from, which then needs no second copy. */
  contentIndex?: number;
};

/** The host keeps this many characters of a title and does not mark the cut. */
const TITLE_LIMIT = 1_000;

const PATCH_COMMAND = /^apply_?patch(?![\w.-])/i;
/** What a script does before its first real command: shell options and the directory. The line break
 *  after it may have become a space. */
const SETUP_PREFIX = /^(?:(?:set(?:\s+[-+][a-z]+(?:\s+(?:pipefail|errexit|nounset|xtrace))?)+|(?:cd|pushd|set-location)\s+(?:"[^"\n]*"|'[^'\n]*'|(?:\\.|[^\s;&|"'\\])+))(?:\s*(?:&&|;)\s*|\s+))+/i;
/** A patch by itself, handed to apply_patch, or piped into it from a here-document. */
const PATCH_START = /^(?:apply_?patch(?![\w.-])[^\n]{0,80}?\s*|cat\s*<<-?\s*(["']?)[\w-]+\1\s*\|\s*apply_?patch(?![\w.-])[^\n]{0,80}?\s*)?\*\*\* Begin Patch/i;
/** PowerShell: a here-string, kept in a variable or piped on. What follows it says whether it is applied. */
const HERE_STRING_PATCH = /^(?:\$(\w+)\s*=\s*)?@(["'])\s*\*\*\* Begin Patch/i;
const FILE_LINE = /^\*\*\* (Add|Update|Delete) File: *(.+?) *$/gm;
const MOVE_LINE = /^\*\*\* Move to: *(.+?) *$/m;
/** The same headers in a title whose line breaks were lost. */
const FILE_INLINE = /\*\*\* (Add|Update|Delete) File: *(\S+)/g;
const MOVE_INLINE = /\*\*\* Move to: *(\S+)/;

const COMMAND_FIELDS = ['command', 'cmd', 'script', 'patch', 'input'];
const SHELL = /(?:^|[\\/])(?:bash|zsh|sh|dash|fish|cmd|powershell|pwsh)(?:\.exe)?$/i;
const SHELL_RUN = /^(?:-[a-z]*c|-command|\/c)$/i;

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

function rawTitle(call: TitledCall): string {
  return call.title || call.callId;
}

function titleCut(title: string): boolean {
  return title.length >= TITLE_LIMIT && Array.from(title).length >= TITLE_LIMIT;
}

/** The command inside its shell wrapper. A cut-off title keeps the opening quote of its script. */
function unwrap(command: string): string {
  const cleaned = cleanCommandTitle(command).trim();
  const quote = cleaned[0];
  if (quote !== '"' && quote !== "'") return cleaned;
  const inner = cleaned.slice(1).trimStart();
  // The script of a patch may hold the same quote, around a directory for one.
  return !inner.includes(quote) || (cleaned !== command.trim() && isPatch(inner)) ? inner : cleaned;
}

function fromArguments(parts: readonly string[]): string {
  const run = parts.findIndex((part) => SHELL_RUN.test(part));
  return SHELL.test(parts[0] ?? '') && run > 0 && run < parts.length - 1 ? parts.slice(run + 1).join(' ') : parts.join(' ');
}

function commandField(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.every((part) => typeof part === 'string') ? fromArguments(value) : '';
  if (!value || typeof value !== 'object' || depth > 1) return '';
  const record = value as Record<string, unknown>;
  for (const field of COMMAND_FIELDS) {
    const found = commandField(record[field], depth + 1);
    if (found) return found;
  }
  return record.arguments ? commandField(record.arguments, depth + 1) : '';
}

/** Reads a JSON string from `start` up to its closing quote, or as far as the text goes. */
function jsonStringFrom(raw: string, start: number): { text: string; closed: boolean } {
  let end = start;
  while (end < raw.length && raw[end] !== '"') end += raw[end] === '\\' ? 2 : 1;
  const closed = end < raw.length;
  let body = raw.slice(start, closed ? end : raw.length);
  // The host marks a cut input with an ellipsis; an escape may be cut in half before it.
  if (!closed) body = body.replace(/…$/, '').replace(/\\(?:u[\da-f]{0,3})?$/i, '');
  try { return { text: JSON.parse(`"${body}"`) as string, closed }; } catch { return { text: '', closed: false }; }
}

/** The command in the agent's own input. An input that is cut or still arriving is no valid JSON:
 *  it is read from where the title, or the patch, starts in it. */
function inputCommand(call: TitledCall): { text: string; complete: boolean } | null {
  const raw = call.rawInput;
  if (!raw) return null;
  try {
    const text = commandField(JSON.parse(raw));
    return text ? { text, complete: true } : null;
  } catch { /* read what is there */ }
  const title = unwrap(rawTitle(call));
  const needles = PATCH_COMMAND.test(title) || isPatch(title) ? ['apply_patch', '*** Begin Patch'] : [];
  const lead = JSON.stringify(title.slice(0, 40)).slice(1, -1);
  if (lead.length >= 8) needles.unshift(lead);
  for (const needle of needles) {
    const at = raw.indexOf(needle);
    if (at < 0) continue;
    const read = jsonStringFrom(raw, at);
    if (read.text) return { text: read.text, complete: read.closed };
  }
  return null;
}

function isPatch(command: string): boolean {
  const body = command.replace(SETUP_PREFIX, '');
  if (PATCH_START.test(body)) return true;
  const here = HERE_STRING_PATCH.exec(body);
  if (!here) return false;
  // A cut command does not reach the end of the string; only a patch starts like this then.
  const end = body.indexOf(`${here[2]}@`, here[0].length);
  if (end < 0) return true;
  const rest = body.slice(end + 2);
  return here[1]
    ? new RegExp(`\\$${here[1]}\\s*\\|\\s*apply_?patch(?![\\w.-])|(?:^|[\\s;&])apply_?patch\\s+["']?\\$${here[1]}\\b`, 'i').test(rest)
    : /^\s*\|\s*(?:&\s*)?apply_?patch(?![\w.-])/i.test(rest);
}

function patchHeadline(patch: string): ToolHeadline | null {
  const lines = patch.includes('\n');
  const headers = [...patch.matchAll(lines ? FILE_LINE : FILE_INLINE)];
  if (!headers.length) return null;
  const files = headers.map((header, index) => {
    const body = patch.slice(header.index + header[0].length, headers[index + 1]?.index ?? patch.length);
    const moved = header[1] === 'Update' ? (lines ? MOVE_LINE : MOVE_INLINE).exec(body)?.[1] : undefined;
    const operation: PatchOperation = moved ? 'move' : header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update';
    return { operation, path: moved ?? header[2] };
  });
  const [first] = files;
  return {
    kind: 'patch',
    operation: files.every((file) => file.operation === first.operation) ? first.operation : 'mixed',
    file: visibleControls(first.path.split(/[\\/]/).filter(Boolean).pop() ?? first.path),
    files: new Set(files.map((file) => file.path)).size,
  };
}

/** Lines that prepare a script and do not say what it does. */
const SETUP_LINE = /^(?:#|\/\/|set\s+[-+]|cd\s+[^&;|]+$|@echo off$)/i;

/** The first line of a script that says something. */
function firstLine(command: string): string {
  const lines = command.split(/\r?\n/).map(flat).filter(Boolean);
  if (lines.length < 2) return lines[0] ?? '';
  return `${lines.find((line) => !SETUP_LINE.test(line)) ?? lines[0]} …`;
}

/** Agents write names as inline code (`npm test`); the marks are noise in a row. A backtick inside a
 *  command is the shell's own. */
function plainTitle(title: string): string {
  const whole = /^`([^`]+)`$/.exec(title.trim());
  return whole ? whole[1] : title;
}

const headlines = new WeakMap<object, { title: string; rawInput: unknown; headline: ToolHeadline }>();

/** The one line that names a call: what a patch does to which file, else the command's first
 *  meaningful line without its shell wrapper. */
export function toolHeadline(call: TitledCall): ToolHeadline {
  const cached = headlines.get(call);
  if (cached && cached.title === call.title && cached.rawInput === call.rawInput) return cached.headline;
  const title = plainTitle(rawTitle(call));
  const command = unwrap(title);
  let headline: ToolHeadline | null = null;
  if (PATCH_COMMAND.test(command) || isPatch(command)) {
    const full = unwrap(toolDetail(call).text);
    // The whole command may show that a cut-off here-string goes somewhere else.
    if (PATCH_COMMAND.test(command) || isPatch(full)) headline = patchHeadline(full) ?? patchHeadline(command);
  }
  headline ??= { kind: 'text', text: visibleControls(firstLine(command)) || flat(title) };
  headlines.set(call, { title: call.title, rawInput: call.rawInput, headline });
  return headline;
}

type Translate = { (key: string, options?: Record<string, unknown>): string };

const PATCH_KEYS: Record<PatchOperation | 'mixed', string> = {
  add: 'sessions.acpPatchAdd',
  update: 'sessions.acpPatchUpdate',
  delete: 'sessions.acpPatchDelete',
  move: 'sessions.acpPatchMove',
  mixed: 'sessions.acpPatchMixed',
};

export function headlineText(headline: ToolHeadline, t: Translate): string {
  if (headline.kind === 'text') return headline.text;
  const title = t(PATCH_KEYS[headline.operation], { file: headline.file });
  return headline.files > 1 ? t('sessions.acpPatchMore', { title, total: headline.files }) : title;
}

/** The call as one line, in the reader's language. */
export function toolTitleText(call: TitledCall, t: Translate): string {
  return headlineText(toolHeadline(call), t);
}

/** The running call in the words of "Running …": a run verb the agent wrote is not said twice. */
export function runningTitleText(call: TitledCall, t: Translate): string {
  const headline = toolHeadline(call);
  if (headline.kind === 'patch') return t('sessions.acpProcessRunningPatch', { title: headlineText(headline, t) });
  return t('sessions.acpProcessRunning', { title: activityCommandTitle(headline.text) });
}

/**
 * The whole command of a call. The title is cut by the host and may have lost its line breaks, so
 * the agent's input, the embedded terminal's command or a patch in the content stand in for it when
 * they carry the same command. When nothing holds the rest, the cut title is shown as it is.
 */
export function toolDetail(call: TitledCall, terminalCommand?: string | null): ToolDetail {
  const title = rawTitle(call);
  const cut = titleCut(title);
  const command = unwrap(title);
  const patch = PATCH_COMMAND.test(command) || isPatch(command);
  const lead = flat(command);
  const same = (candidate: string) => flat(unwrap(candidate)).startsWith(lead) || (patch && isPatch(unwrap(candidate)));

  let best: ToolDetail = { text: title, complete: !cut };
  const offer = (candidate: ToolDetail) => {
    if (!same(candidate.text)) return;
    // A whole command wins over a cut one, line breaks over a flattened line, then the longer text.
    const better = candidate.complete !== best.complete
      ? candidate.complete
      : candidate.text.includes('\n') !== best.text.includes('\n')
        ? candidate.text.includes('\n')
        : flat(candidate.text).length > flat(best.text).length;
    if (better) best = candidate;
  };
  const input = inputCommand(call);
  if (input) offer(input);
  if (terminalCommand) offer({ text: terminalCommand, complete: true });
  if (patch) {
    call.content?.forEach((content, contentIndex) => {
      if (content.type === 'text' && isPatch(content.text.trimStart())) offer({ text: content.text, complete: !content.truncated, contentIndex });
    });
  }
  return best;
}

/** Whether the one line leaves something out that the opened details must show. */
export function detailAddsToHeadline(call: TitledCall, detail: ToolDetail): boolean {
  const headline = toolHeadline(call);
  return !detail.complete || headline.kind === 'patch' || headline.text !== flat(visibleControls(plainTitle(detail.text)));
}

/** The call an activity title belongs to: the activity carries the title alone. */
export function runningCall(items: readonly { kind: AcpTimelineItem['kind'] }[], title: string): AcpToolCall | { title: string; callId: string } {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'tool' && rawTitle(item as unknown as AcpToolCall) === title) return item as unknown as AcpToolCall;
  }
  return { title, callId: title };
}
