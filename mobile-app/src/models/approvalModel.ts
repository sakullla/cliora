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

export type PendingEntry =
  | { kind: 'permission'; requestId: string; tool: AcpToolCall & { permission: AcpPermissionRequest } }
  | { kind: 'question'; requestId: string; item: Question }
  | { kind: 'access'; requestId: string; item: AcpAccess }
  | { kind: 'elicitation'; requestId: string; item: AcpElicitation };

/**
 * The open requests in the order they were asked, without those this phone has answered. `missing` counts
 * requests whose content is not in the loaded part of the conversation.
 */
export function collectPendingEntries(
  snapshot: Pick<AcpSessionSnapshot, 'pending' | 'timeline'>,
  answered: ReadonlySet<string> = new Set(),
): { entries: PendingEntry[]; missing: number } {
  const open = new Set((snapshot.pending ?? []).filter((id) => !answered.has(id)));
  const entries: PendingEntry[] = [];
  if (open.size === 0) return { entries, missing: 0 };
  for (const item of snapshot.timeline ?? []) {
    const requestId =
      item.kind === 'tool' ? item.permission?.requestId
        : item.kind === 'access' || item.kind === 'elicitation' ? item.requestId
          : null;
    if (!requestId || !open.delete(requestId)) continue;
    if (item.kind === 'tool') {
      const tool = item as Question;
      entries.push(tool.permission.userQuestion
        ? { kind: 'question', requestId, item: tool }
        : { kind: 'permission', requestId, tool });
    } else if (item.kind === 'access') {
      entries.push({ kind: 'access', requestId, item });
    } else if (item.kind === 'elicitation') {
      entries.push({ kind: 'elicitation', requestId, item });
    }
  }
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
  /** The other arguments of the tool, when nothing above tells what it does. */
  input: Array<{ name: string; value: string }>;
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

  const text = (tool.content ?? [])
    .flatMap((part) => (part.type === 'text' && isNew(part.text.trim()) ? [part.text.trim()] : []))
    .join('\n\n') || null;

  const changesFiles = FILE_KINDS.has(tool.toolKind);
  const diffMissing = changesFiles && diffs.length === 0;
  const explained = Boolean(command || diffs.length || text);
  let rest: PermissionDetail['input'] = [];
  if (!explained) {
    if (input) {
      rest = Object.entries(input)
        .filter(([name, value]) => !(PATH_KEYS.includes(name) && typeof value === 'string'))
        .map(([name, value]) => ({ name, value: typeof value === 'string' ? value : JSON.stringify(value) }));
    } else if (tool.rawInput?.trim()) {
      rest = [{ name: '', value: tool.rawInput.trim() }];
    }
  }
  return {
    title,
    command,
    commandCut: Boolean(command && !input && tool.rawInput?.trim()),
    paths,
    description: details.join('\n') || null,
    text,
    input: rest,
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
export type BatchItem = BatchApprovalPlanItem & { scope?: string; error?: string | null };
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
