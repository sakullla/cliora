import type {
  AcpAccess,
  AcpElicitation,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpSessionSnapshot,
  AcpToolCall,
  AcpToolContent,
} from '../../../src/types/acp.ts';
import type { BatchApprovalPlanItem } from '../../../src/features/sessions/acp/acpBatchApproval.ts';
import { activityCommandTitle, displayPath } from '../../../src/features/sessions/acp/acpView.ts';
import type { BatchPermissionItemResult } from '../types/companion.ts';
import { isPersistentPermissionOptionKind } from './companionModels.ts';

/* What the approval area shows and which request a tap may answer. No React, no RPC. */

type Question = { kind: 'tool' } & AcpToolCall & { permission: AcpPermissionRequest };

type RequestIdentity = {
  /** What the desktop is answered with. An agent may use the same id again for a later request. */
  requestId: string;
  /** Tells a request from a later one with the same id. */
  key: string;
  /** An answer of this phone is on its way. */
  sending: boolean;
};

export type PendingEntry = RequestIdentity & (
  | { kind: 'permission'; tool: AcpToolCall & { permission: AcpPermissionRequest } }
  | { kind: 'question'; item: Question }
  | { kind: 'access'; item: AcpAccess }
  | { kind: 'elicitation'; item: AcpElicitation }
);

/** What this phone did with a request the desktop still lists as open. */
export type RequestMark = { requestId: string; state: 'sending' | 'answered' };
type Marks = ReadonlyMap<string, RequestMark>;

/** The ids that stand for open requests while only their number is known. */
const PLACEHOLDER_ID = /^pending-summary-/;

function createRequestMarks() {
  const listeners = new Set<() => void>();
  let marks: Marks = new Map();
  const update = (next: Marks) => {
    marks = next;
    listeners.forEach((listener) => listener());
  };
  return {
    read: () => marks,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Call before answers are sent, and the returned function with the keys that were settled. */
    begin(requests: ReadonlyArray<{ key: string; requestId: string }>) {
      const own = new Map<string, RequestMark>(requests.map(({ key, requestId }) => [key, { requestId, state: 'sending' }]));
      update(new Map([...marks, ...own]));
      return (settled: readonly string[]) => {
        const next = new Map(marks);
        for (const [key, mark] of own) {
          // The request may be gone before the receipt arrives; its mark must not come back.
          if (marks.get(key) !== mark) continue;
          if (settled.includes(key)) next.set(key, { ...mark, state: 'answered' });
          else next.delete(key);
        }
        update(next);
      };
    },
    /** Forgets the requests that are no longer open: their ids may be used again. */
    keepOpen(pending: readonly string[]) {
      if (marks.size === 0 || pending.some((id) => PLACEHOLDER_ID.test(id))) return;
      const next = new Map([...marks].filter(([, mark]) => pending.includes(mark.requestId)));
      if (next.size !== marks.size) update(next);
    },
  };
}

const marksBySession = new Map<string, ReturnType<typeof createRequestMarks>>();

/** The marks of one conversation. They outlive its page, so a request that was answered cannot be answered again. */
export function requestMarks(host: string, session: string) {
  const key = JSON.stringify([host, session]);
  let marks = marksBySession.get(key);
  if (!marks) {
    marks = createRequestMarks();
    marksBySession.set(key, marks);
  }
  return marks;
}

/** Drops the marks of conversations that are gone: those of the host outside `kept`, or all of them. */
export function dropRequestMarks(host: string, kept: ReadonlySet<string> = new Set()) {
  for (const key of marksBySession.keys()) {
    const [owner, session] = JSON.parse(key) as [string, string];
    if (owner === host && !kept.has(session)) marksBySession.delete(key);
  }
}

function requestIdOf(item: AcpSessionSnapshot['timeline'][number]): string | null {
  if (item.kind === 'tool') return item.permission?.requestId ?? null;
  return item.kind === 'access' || item.kind === 'elicitation' ? item.requestId : null;
}

/**
 * The open requests in the order they were asked, without those this phone has answered. `missing` counts
 * requests whose content is not in the loaded part of the conversation.
 */
export function collectPendingEntries(
  snapshot: Pick<AcpSessionSnapshot, 'pending' | 'timeline'> & Partial<Pick<AcpSessionSnapshot, 'connection'>>,
  marks: Marks = new Map(),
): { entries: PendingEntry[]; missing: number } {
  const open = new Set(snapshot.pending ?? []);
  const entries: PendingEntry[] = [];
  if (open.size === 0) return { entries, missing: 0 };
  // The last item with an id is the open one: an earlier request may have had the same id.
  const last = new Map<string, unknown>();
  for (const item of snapshot.timeline ?? []) {
    const requestId = requestIdOf(item);
    if (requestId) last.set(requestId, item);
  }
  for (const item of snapshot.timeline ?? []) {
    const requestId = requestIdOf(item);
    if (!requestId || last.get(requestId) !== item || !open.delete(requestId)) continue;
    const key = JSON.stringify([requestId, item.id, snapshot.connection?.generation ?? 0]);
    const state = marks.get(key)?.state;
    if (state === 'answered') continue;
    const identity = { requestId, key, sending: state === 'sending' };
    if (item.kind === 'tool') {
      const tool = item as Question;
      entries.push(tool.permission.userQuestion
        ? { ...identity, kind: 'question', item: tool }
        : { ...identity, kind: 'permission', tool });
    } else if (item.kind === 'access') {
      entries.push({ ...identity, kind: 'access', item });
    } else if (item.kind === 'elicitation') {
      entries.push({ ...identity, kind: 'elicitation', item });
    }
  }
  // The content of an answered request can go before its id does.
  for (const mark of marks.values()) if (mark.state === 'answered') open.delete(mark.requestId);
  return { entries, missing: open.size };
}

/** The request to show after a change: the same one, else the next in the earlier order, else the first left. */
export function followingRequest(
  before: readonly string[],
  current: string | null,
  now: readonly string[],
): string | null {
  if (current && now.includes(current)) return current;
  const place = current ? before.indexOf(current) : -1;
  return (place >= 0 ? before.slice(place + 1).find((id) => now.includes(id)) : undefined) ?? now[0] ?? null;
}

/** After another request takes the place of the last one, taps are ignored for this long. */
export const TAP_GUARD_MS = 300;

export function tapTooSoon(shownAt: number, now: number): boolean {
  return now - shownAt < TAP_GUARD_MS;
}

export type DiffFile = Extract<AcpToolContent, { type: 'diff' }>;

export type PermissionDetail = {
  /** The words of the agent; null when they only repeat the command. */
  title: string | null;
  command: string | null;
  /** The host kept only a part of the command. */
  commandCut: boolean;
  paths: string[];
  description: string | null;
  /** Text the agent sent with the request, for example a plan to agree to. */
  text: string | null;
  /** The host kept only a part of that text, or of `input`. */
  contentCut: boolean;
  /** The other arguments of the tool, when nothing above tells what it does. */
  input: Array<{ name: string; value: string }>;
  /** There are arguments beside `text` that are not in `input`. */
  inputHidden: boolean;
  diffs: DiffFile[];
  /** A change to files whose content the CLI did not send. */
  diffMissing: boolean;
};

const PATH_KEYS = ['path', 'file_path', 'filePath', 'abs_path', 'notebook_path'];
const COMMAND_KEYS = ['command', 'cmd'];
const FILE_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

function parseInput(raw: string | null): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw ?? '');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The host sends the input as JSON and cuts a long one, which leaves text that is no JSON any more. */
export function inputCut(raw: string | null): boolean {
  if (!raw?.trim()) return false;
  try {
    JSON.parse(raw);
    return false;
  } catch {
    return true;
  }
}

function words(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return Array.isArray(value) && value.every((part) => typeof part === 'string') ? value.join(' ').trim() : '';
}

const same = (a: string, b: string) => a.replace(/[\s`]+/g, ' ').trim() === b.replace(/[\s`]+/g, ' ').trim();

/** The command of an `execute` call: its own input first, then what the request names. */
export function commandOf(tool: Pick<AcpToolCall, 'toolKind' | 'title' | 'rawInput' | 'permission'>): string | null {
  if (tool.toolKind !== 'execute') return null;
  const input = parseInput(tool.rawInput);
  return COMMAND_KEYS.map((key) => words(input?.[key])).find(Boolean)
    || tool.permission?.subject?.trim()
    || activityCommandTitle(tool.title).trim()
    || null;
}

export function describePermission(
  tool: AcpToolCall & { permission: AcpPermissionRequest },
  directory: string,
): PermissionDetail {
  const { permission } = tool;
  const input = parseInput(tool.rawInput);
  const command = commandOf(tool);
  const diffs = (tool.content ?? []).filter((part): part is DiffFile => part.type === 'diff');
  const paths = [...new Set([
    ...diffs.map((diff) => diff.path),
    ...(tool.locations ?? []).map((place) => place.path),
    ...PATH_KEYS.map((key) => words(input?.[key])),
  ].filter(Boolean).map((path) => displayPath(directory, path)))];

  const agentTitle = (tool.title ?? '').trim();
  const title = agentTitle && !(command && same(activityCommandTitle(agentTitle), command)) ? agentTitle : null;
  const known = [title, command, ...paths].filter((text): text is string => Boolean(text));
  const isNew = (text: string) => Boolean(text) && !known.some((other) => same(other, text));
  const details: string[] = [];
  for (const text of [permission.subject?.trim() ?? '', permission.description?.trim() ?? '']) {
    if (isNew(text) && !details.some((other) => same(other, text))) details.push(text);
  }

  const texts = (tool.content ?? []).filter((part) => part.type === 'text').filter((part) => isNew(part.text.trim()));
  const text = texts.map((part) => part.text.trim()).join('\n\n') || null;

  const changesFiles = FILE_KINDS.has(tool.toolKind);
  const diffMissing = changesFiles && diffs.length === 0;
  let rest: PermissionDetail['input'] = [];
  if (!command && !diffs.length) {
    if (input) {
      rest = Object.entries(input)
        .filter(([name, value]) => !(PATH_KEYS.includes(name) && typeof value === 'string'))
        .map(([name, value]) => ({ name, value: typeof value === 'string' ? value : JSON.stringify(value) }));
    } else if (tool.rawInput?.trim()) {
      rest = [{ name: '', value: tool.rawInput.trim() }];
    }
  }
  // A plan often comes both as text and as an argument.
  const argumentsLeft = rest.some(({ value }) => !texts.some((part) => same(part.text, value)));
  return {
    title,
    command,
    commandCut: Boolean(command) && inputCut(tool.rawInput),
    paths,
    description: details.join('\n') || null,
    text,
    contentCut: texts.some((part) => part.truncated) || (rest.length > 0 && inputCut(tool.rawInput)),
    input: text ? [] : rest,
    inputHidden: Boolean(text) && argumentsLeft,
    diffs,
    diffMissing,
  };
}

export type PermissionChoices = {
  allow: AcpPermissionOption | null;
  reject: AcpPermissionOption | null;
  /** Everything else the CLI offers, kept behind "More options". */
  others: Array<{ option: AcpPermissionOption; persistent: boolean }>;
};

export function permissionChoices(options: readonly AcpPermissionOption[]): PermissionChoices {
  const allow = options.find((option) => option.kind === 'allow_once')
    ?? options.find((option) => !isPersistentPermissionOptionKind(option.kind) && !option.kind.includes('reject'))
    ?? null;
  const reject = options.find((option) => option.kind === 'reject_once')
    ?? options.find((option) => option.kind.includes('reject') && !isPersistentPermissionOptionKind(option.kind))
    ?? null;
  return {
    allow,
    reject,
    others: options
      .filter((option) => option !== allow && option !== reject)
      .map((option) => ({ option, persistent: isPersistentPermissionOptionKind(option.kind) })),
  };
}

export type BatchMode = 'allow' | 'reject';
export type BatchItem = BatchApprovalPlanItem & {
  key: string;
  scope?: string;
  /** Only a part of the command or the content is known. */
  cut?: boolean;
  error?: string | null;
};
export type BatchOutcome = { settled: BatchItem[]; elsewhere: BatchItem[]; failed: BatchItem[] };

/** Every submitted item lands in exactly one group. One the desktop did not report on counts as failed. */
export function reconcileBatch(
  items: readonly BatchItem[],
  results: readonly BatchPermissionItemResult[],
): BatchOutcome {
  const byId = new Map(results.map((result) => [result.request_id, result]));
  const outcome: BatchOutcome = { settled: [], elsewhere: [], failed: [] };
  for (const item of items) {
    const result = byId.get(item.requestId);
    if (result?.status === 'settled') outcome.settled.push(item);
    else if (result?.status === 'already_settled') outcome.elsewhere.push(item);
    else outcome.failed.push({ ...item, error: result?.error ?? null });
  }
  return outcome;
}
