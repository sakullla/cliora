import type { AcpPlanEntry, AcpSessionSnapshot, AcpTimelineItem, AcpToolCall, AcpToolKind, AcpTurnReason } from '../../../types/acp';
import { normalizePlanStatus, resolveSubagentOutcome } from './acpView.ts';

export type AcpToolItem = Extract<AcpTimelineItem, { kind: 'tool' }>;
export type AcpMessageItem = Extract<AcpTimelineItem, { kind: 'message' }>;
export type AcpSubagentItem = Extract<AcpTimelineItem, { kind: 'subagent' }>;
/** What a work process holds: thoughts, interim agent text, tool calls and quiet notices. */
export type ProcessItem = Extract<AcpTimelineItem, { kind: 'message' | 'tool' | 'notice' }>;
/** A resolved non-URL elicitation folded alongside a work process on desktop. */
export type ProcessElicitationItem = Extract<AcpTimelineItem, { kind: 'elicitation' }>;
/** Full ordered desktop process entry union including folded resolved non-URL elicitations. */
export type ProcessEntry = ProcessItem | ProcessElicitationItem;

/** A same-round role="session" dispatch message merged into its target subagent (R5). */
export type MergedSubagentDispatch = {
  id: string;
  summary: string;
  text: string;
};

/** A subagent announcement and every timeline item owned by its child session (R3, R6). */
export type SubagentSegment = {
  kind: 'subagent';
  /** Keyed by the subagent item's id (`item.id`), stable while child items arrive. */
  id: string;
  item: AcpSubagentItem;
  /** Child timeline items (`child.subagent === item.sessionId`), in arrival order. */
  children: AcpTimelineItem[];
  /** Same-round role="session" dispatch message merged into this subagent, when present (R5). */
  dispatch?: MergedSubagentDispatch;
  /** Multi-level nested child subagents whose `parent` points to this subagent (R3). */
  nestedSubagents?: SubagentSegment[];
};

/** Consecutive or parallel top-level subagents within the same turn grouped compactly (R3). */
export type SubagentGroupSegment = {
  kind: 'subagentGroup';
  /** Stable across appends to the same parallel group (keyed by the first subagent item id). */
  id: string;
  turnId: string;
  subagents: SubagentSegment[];
};

/** The single active main-session plan resolved for the fixed canvas anchor (R4). */
export type ResolvedActivePlan = {
  id: string;
  planId: string;
  entries: AcpPlanEntry[];
  markdown: string | null;
};

/** A completed/settled compaction folded into a turn's work process (R5). */
export type ProcessCompactionEntry = Extract<AcpTimelineItem, { kind: 'compaction' }>;
/** An in-directory host file/command access folded into a turn's work process. */
export type ProcessAccessEntry = Extract<AcpTimelineItem, { kind: 'access' }>;

/** Full ordered desktop unified-process entry union including folded subagents, compactions, and in-directory accesses (R5). */
export type ProcessRichEntry = ProcessEntry | SubagentSegment | ProcessCompactionEntry | ProcessAccessEntry;

export type ToolGroupKindCount = {
  kind: AcpToolKind;
  count: number;
};

/** One entry of a process summary: a tool kind, or the turn's thoughts. */
export type ProcessKindCount = {
  kind: AcpToolKind | 'thought';
  count: number;
};

export type ProcessSummary = {
  /** Tool calls plus thoughts; interim text and notices are not steps. A tool call of
   *  the round still waiting for its approval card counts too (`waiting`): it shows as a
   *  card after the process and joins it once answered. */
  steps: number;
  /** The round's tool calls held outside the process while their approval waits;
   *  absent when none does. */
  waiting?: number;
  /** Tool kinds in first-seen order, then thoughts. */
  kinds: ProcessKindCount[];
  failed: number;
  /** Distinct files a diff or an edit/delete/move call touched. */
  files: number;
  /** Subagents folded inside this work process; absent when none. */
  subagents?: number;
};

/** What the open turn is doing now, told on the last line of its process. */
export type ProcessActivity =
  | { kind: 'waiting' }
  | { kind: 'replying' }
  | { kind: 'thinking' }
  | { kind: 'running'; title: string }
  | { kind: 'working' };

export type TimelineSegment =
  | { kind: 'item'; item: AcpTimelineItem }
  | {
      kind: 'toolGroup';
      /** Stable across appends to the same consecutive run (keyed by the first tool id). */
      id: string;
      turnId: string;
      subagent: string | null;
      items: AcpToolItem[];
      /** Counts per tool kind in first-seen order within this group. */
      kindCounts: ToolGroupKindCount[];
    }
  | {
      /** Agent messages that arrived before the first prompt (R4). */
      kind: 'startup';
      /** Keyed by the first message id, so it is stable while more arrive. */
      id: string;
      items: AcpMessageItem[];
    }
  | {
      /** A turn's work between the prompt and its last tool call (R14). */
      kind: 'process';
      /** Keyed by the first item id, so it is stable while the turn grows. */
      id: string;
      turnId: string;
      items: ProcessItem[];
      /** Ordered full process entries including folded resolved non-URL elicitations when present. */
      entries?: ProcessEntry[];
      /** Ordered desktop unified-process entries including folded subagents and compactions when present. */
      richEntries?: ProcessRichEntry[];
      /** The turn has ended (or can no longer continue). */
      ended: boolean;
      /** Ended by a stop or a lost connection, or with a call still running: stays open. */
      interrupted: boolean;
      reason: AcpTurnReason | '';
      /** The last process of its turn: it carries the turn's current activity. */
      tail: boolean;
      /** Set on the tail of an open turn only. */
      activity: ProcessActivity | null;
      summary: ProcessSummary;
      /** Ids of this process's tool calls blocked on an approval shown elsewhere (an
       *  outside-directory access card): they wait, they do not run. */
      awaiting: string[];
    }
  | SubagentSegment
  | SubagentGroupSegment;

export type SegmentOptions = {
  /** A turn is in flight, so the last round has not ended yet. */
  turnOpen?: boolean;
  /** Request ids still waiting for an answer; a tool call that waits stays outside its process. */
  pending?: Iterable<string>;
  /** Desktop unified process folding: merges completed compactions and unmatched session
   *  dispatches into each turn's process summary (R5). */
  unifiedProcess?: boolean;
  /** Desktop R14: when true, a turn's subagents (single or parallel group) that have ALL
   *  genuinely completed normally with no pending blocking cards or failures automatically
   *  fold into that turn's AcpProcess richEntries. Defaults to false so mobile-app keeps
   *  its existing standalone subagent behavior with zero regression. */
  foldCompletedSubagents?: boolean;
};

/** Read-only / lookup tool kinds eligible for consecutive completed grouping (R3). */
export const GROUPABLE_TOOL_KINDS: ReadonlySet<AcpToolKind> = new Set([
  'read',
  'search',
  'fetch',
  'think',
  'other',
]);

/**
 * Whether a single tool call can be folded into a consecutive lightweight step group:
 * must be completed, have a lightweight read/lookup kind, carry no authorization
 * request, and contain neither file diffs nor embedded terminals.
 */
export function isGroupableTool(call: AcpToolCall): boolean {
  if (call.status !== 'completed') return false;
  if (!GROUPABLE_TOOL_KINDS.has(call.toolKind)) return false;
  if (call.permission !== null && call.permission !== undefined) return false;
  const content = call.content ?? [];
  for (const piece of content) {
    if (piece.type === 'diff' || piece.type === 'terminal') return false;
  }
  return true;
}

/** Count tool calls by `toolKind`, preserving first-seen order. */
export function summarizeToolGroupKinds(items: readonly AcpToolCall[]): ToolGroupKindCount[] {
  const counts = new Map<AcpToolKind, number>();
  for (const item of items) {
    const kind: AcpToolKind = item.toolKind ?? 'other';
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const summary: ToolGroupKindCount[] = [];
  for (const [kind, count] of counts) summary.push({ kind, count });
  return summary;
}

/**
 * View-layer grouping of consecutive completed lightweight tools within the same
 * turn and subagent. A run of >= 2 matching tools collapses into a `toolGroup`;
 * singletons and all active, failed, mutating, executing, diff-bearing,
 * terminal-bearing, or permission-bearing tools remain standalone items.
 */
export function groupTimelineItems(items: readonly AcpTimelineItem[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let run: AcpToolItem[] = [];

  const flush = () => {
    if (!run.length) return;
    if (run.length === 1) {
      segments.push({ kind: 'item', item: run[0] });
    } else {
      const first = run[0];
      segments.push({
        kind: 'toolGroup',
        id: `tool-group:${first.id}`,
        turnId: first.turnId,
        subagent: first.subagent ?? null,
        items: run,
        kindCounts: summarizeToolGroupKinds(run),
      });
    }
    run = [];
  };

  for (const item of items) {
    if (item.kind === 'tool' && isGroupableTool(item)) {
      const prev = run[run.length - 1];
      if (prev && (prev.turnId !== item.turnId || (prev.subagent ?? null) !== (item.subagent ?? null))) {
        flush();
      }
      run.push(item);
    } else {
      flush();
      segments.push({ kind: 'item', item });
    }
  }
  flush();

  return segments;
}

/** Map each grouped tool item's `id` to its enclosing `toolGroup` segment `id`. */
export function toolGroupIdByItem(segments: readonly TimelineSegment[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const segment of segments) {
    if (segment.kind !== 'toolGroup') continue;
    for (const item of segment.items) map.set(item.id, segment.id);
  }
  return map;
}

/** How a snapshot's state shapes its segments: whether a turn runs, and which requests wait. */
export function segmentOptions(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending'>): SegmentOptions {
  const live = snapshot.state !== 'closed' && snapshot.state !== 'failed';
  return {
    turnOpen: snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission',
    pending: live ? snapshot.pending ?? [] : [],
  };
}

/** The conversation's own prompt: it starts a round. A subagent's prompt does not. */
function startsRound(item: AcpTimelineItem): boolean {
  return item.kind === 'message' && item.role === 'user' && item.subagent == null;
}

function ownSubagent(item: AcpTimelineItem): string | null {
  return 'subagent' in item ? item.subagent ?? null : null;
}

function toolActive(call: Pick<AcpToolCall, 'status'>): boolean {
  return call.status === 'pending' || call.status === 'in_progress';
}

function waitingRequest(item: AcpTimelineItem): string | null {
  switch (item.kind) {
    case 'tool': return item.permission?.requestId ?? null;
    case 'access': return item.decision === 'pending' ? item.requestId : null;
    case 'elicitation': return item.decision === 'pending' ? item.requestId : null;
    default: return null;
  }
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
const FILE_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

function isFoldableAccess(item: AcpTimelineItem): item is ProcessAccessEntry {
  return item.kind === 'access' && item.decision === 'inside';
}

function accessProcessKind(accessKind: ProcessAccessEntry['accessKind']): AcpToolKind {
  if (accessKind === 'write') return 'edit';
  if (accessKind === 'read') return 'read';
  if (accessKind === 'execute') return 'execute';
  return 'other';
}

/**
 * Canonical step category for a process item: `role === 'thought'` messages and
 * `toolKind === 'think'` tool calls both normalize to `'thought'` so summaries and
 * filter chips never duplicate two identical "思考" / "Thought" buckets (R4).
 */
export function processItemKind(item: ProcessEntry | ProcessAccessEntry): AcpToolKind | 'thought' | null {
  if (item.kind === 'message') return item.role === 'thought' ? 'thought' : null;
  if (item.kind === 'access') return accessProcessKind(item.accessKind);
  if (item.kind !== 'tool') return null;
  const kind: AcpToolKind = KNOWN_KINDS.has(item.toolKind ?? '') ? item.toolKind : 'other';
  return kind === 'think' ? 'thought' : kind;
}

/** Ordered entries of a process segment, including any folded resolved elicitations. */
export function processEntries(segment: Extract<TimelineSegment, { kind: 'process' }>): readonly ProcessEntry[] {
  return segment.entries ?? segment.items;
}

/** Ordered rich entries of a process segment, including folded subagents and settled compactions (R5). */
export function processRichEntries(segment: Extract<TimelineSegment, { kind: 'process' }>): readonly ProcessRichEntry[] {
  return segment.richEntries ?? segment.entries ?? segment.items;
}

/** Whether a subagent carries an active pending approval, access, or question card that must never be hidden. */
export function subagentHasPendingBlockingCard(
  children: readonly AcpTimelineItem[],
  pending: ReadonlySet<string>,
): boolean {
  if (!pending.size) return false;
  for (const child of children) {
    const req = waitingRequest(child);
    if (req && pending.has(req)) return true;
  }
  return false;
}

/** Recursively checks whether a subagent segment or any nested child subagent holds a pending blocking card (R3). */
export function subagentSegmentHasPendingBlockingCard(
  segment: SubagentSegment,
  pending: ReadonlySet<string>,
): boolean {
  if (!pending.size) return false;
  if (subagentHasPendingBlockingCard(segment.children, pending)) return true;
  for (const nested of segment.nestedSubagents ?? []) {
    if (subagentSegmentHasPendingBlockingCard(nested, pending)) return true;
  }
  return false;
}

/**
 * Resolves the single active main-session plan for the fixed anchor above the timeline (R4):
 * prefers the last top-level `kind === 'plan'` timeline item (hiding when cleared),
 * otherwise falls back to legacy `snapshot.plan` while ignoring subagent plans.
 */
export function resolveActivePlan(
  snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'plan'>,
): ResolvedActivePlan | null {
  const timeline = snapshot.timeline ?? [];
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'plan' && item.subagent == null) {
      const entries = item.entries ?? [];
      const markdown = item.markdown?.trim() ? item.markdown : null;
      if (entries.length > 0 || markdown) {
        return {
          id: item.id,
          planId: item.planId,
          entries,
          markdown,
        };
      }
      return null;
    }
  }
  const legacy = snapshot.plan ?? [];
  if (legacy.length > 0) {
    return {
      id: 'legacy-plan',
      planId: '',
      entries: legacy,
      markdown: null,
    };
  }
  return null;
}

/** Steps done, skipped and failed, and whether nothing is left: every step was completed or
 *  skipped. A failed step, or a plan written as prose only, is never finished. */
export function planProgress(entries: readonly Pick<AcpPlanEntry, 'status'>[]): {
  done: number; skipped: number; failed: number; total: number; finished: boolean;
} {
  const counts = { done: 0, skipped: 0, failed: 0 };
  for (const entry of entries) {
    const status = normalizePlanStatus(entry.status);
    if (status === 'completed') counts.done += 1;
    else if (status === 'skipped') counts.skipped += 1;
    else if (status === 'failed') counts.failed += 1;
  }
  const total = entries.length;
  return { ...counts, total, finished: total > 0 && counts.done + counts.skipped === total };
}

/** "3/3" once the plan is finished and has left the conversation; undefined while it shows there. */
export function finishedPlanLabel(snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'plan'>): string | undefined {
  const plan = resolveActivePlan(snapshot);
  const progress = plan ? planProgress(plan.entries) : null;
  return progress?.finished ? `${progress.done}/${progress.total}` : undefined;
}

/** Collects all top-level subagent segments (unwrapping parallel groups and folded process entries) in timeline order. */
export function flattenSubagentSegments(segments: readonly TimelineSegment[]): SubagentSegment[] {
  const out: SubagentSegment[] = [];
  for (const segment of segments) {
    if (segment.kind === 'subagent') {
      out.push(segment);
    } else if (segment.kind === 'subagentGroup') {
      out.push(...segment.subagents);
    } else if (segment.kind === 'process') {
      for (const entry of processRichEntries(segment)) {
        if (entry.kind === 'subagent') out.push(entry);
      }
    }
  }
  return out;
}

/** Finds a subagent anywhere in the nested tree by `sessionId`, `referenceSessionId`, or `id`, returning its ancestor chain. */
export function findSubagentInTree(
  subagents: readonly SubagentSegment[],
  targetId: string,
  ancestors: readonly SubagentSegment[] = [],
): { segment: SubagentSegment; ancestors: SubagentSegment[] } | null {
  const wanted = targetId.trim();
  if (!wanted) return null;
  for (const sub of subagents) {
    if (
      sub.item.sessionId === wanted
      || sub.id === wanted
      || `subagent:${sub.id}` === wanted
      || (sub.item.referenceSessionId && sub.item.referenceSessionId === wanted)
    ) {
      return { segment: sub, ancestors: [...ancestors] };
    }
    if (sub.nestedSubagents?.length) {
      const found = findSubagentInTree(sub.nestedSubagents, wanted, [...ancestors, sub]);
      if (found) return found;
    }
  }
  return null;
}

/** Collects all child timeline items from a subagent and its nested descendants. */
export function collectSubagentSubtreeItems(segment: SubagentSegment): AcpTimelineItem[] {
  if (!segment.nestedSubagents?.length) return segment.children;
  const out: AcpTimelineItem[] = [...segment.children];
  for (const nested of segment.nestedSubagents) {
    out.push(...collectSubagentSubtreeItems(nested));
  }
  return out;
}

/**
 * Whether a subagent is still live and must stay directly visible outside a
 * collapsed `AcpProcess` (R15): actively running, awaiting user action, or
 * freshly announced in an open round before its first terminal state arrives.
 */
export function subagentIsLive(
  item: Pick<AcpSubagentItem, 'state'>,
  roundEnded: boolean,
): boolean {
  const state = item.state?.trim().toLowerCase() ?? '';
  if (state === 'running' || state === 'requires_action') return true;
  if (!state && !roundEnded) return true;
  return false;
}

/** Count a process: steps by kind (tools first-seen, then merged thoughts), failures, changed files and folded subagents. */
export function summarizeProcess(items: readonly ProcessRichEntry[]): ProcessSummary {
  const tools = new Map<AcpToolKind, number>();
  const files = new Set<string>();
  let thoughts = 0;
  let failed = 0;
  let subagents = 0;
  const collectToolFiles = (call: AcpToolCall, kind: AcpToolKind) => {
    for (const piece of call.content ?? []) {
      if (piece.type === 'diff' && piece.path) files.add(piece.path);
    }
    if (FILE_KINDS.has(kind)) {
      for (const location of call.locations ?? []) if (location.path) files.add(location.path);
    }
  };
  for (const item of items) {
    if (item.kind === 'subagent') {
      subagents += 1;
      if (item.item.state === 'failed' || item.item.stopReason === 'failed') failed += 1;
      for (const child of collectSubagentSubtreeItems(item)) {
        if (child.kind === 'access' && child.accessKind === 'write' && child.decision !== 'denied' && child.decision !== 'withdrawn' && child.decision !== 'pending') {
          const targetPath = child.diff?.path || child.path;
          if (targetPath) files.add(targetPath);
          continue;
        }
        if (child.kind !== 'tool') continue;
        const kind: AcpToolKind = KNOWN_KINDS.has(child.toolKind ?? '') ? child.toolKind : 'other';
        collectToolFiles(child, kind);
      }
      continue;
    }
    if (item.kind === 'access') {
      const kind = accessProcessKind(item.accessKind);
      tools.set(kind, (tools.get(kind) ?? 0) + 1);
      if (item.accessKind === 'write') {
        const targetPath = item.diff?.path || item.path;
        if (targetPath) files.add(targetPath);
      }
      continue;
    }
    if (item.kind === 'message') {
      if (item.role === 'thought') thoughts += 1;
      continue;
    }
    if (item.kind !== 'tool') continue;
    const kind: AcpToolKind = KNOWN_KINDS.has(item.toolKind ?? '') ? item.toolKind : 'other';
    if (kind === 'think') {
      thoughts += 1;
    } else {
      tools.set(kind, (tools.get(kind) ?? 0) + 1);
    }
    if (item.status === 'failed') failed += 1;
    collectToolFiles(item, kind);
  }
  const kinds: ProcessKindCount[] = [];
  let steps = thoughts;
  for (const [kind, count] of tools) {
    kinds.push({ kind, count });
    steps += count;
  }
  if (thoughts) kinds.push({ kind: 'thought', count: thoughts });
  return subagents > 0
    ? { steps, kinds, failed, files: files.size, subagents }
    : { steps, kinds, failed, files: files.size };
}

/** Compact one-line summary of a merged role="session" dispatch text. */
function compactDispatchSummary(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  if (normalized.startsWith('{') && normalized.endsWith('}')) {
    try {
      const parsed = JSON.parse(normalized) as Record<string, unknown>;
      for (const key of ['summary', 'goal', 'task', 'prompt', 'message', 'title']) {
        const value = parsed[key];
        if (typeof value === 'string' && value.trim()) {
          const single = value.replace(/\s+/g, ' ').trim();
          return single.length > 120 ? `${single.slice(0, 119)}…` : single;
        }
      }
    } catch {
      // Fall through to plain-text line extraction.
    }
  }
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
    if (!line || /^[{}\[\],`"-]+$/.test(line)) continue;
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
  }
  const fallback = normalized.replace(/\s+/g, ' ').trim();
  return fallback.length > 120 ? `${fallback.slice(0, 119)}…` : fallback;
}

function idsMatchSubagent(candidate: string | null | undefined, subagent: AcpSubagentItem): boolean {
  const id = (candidate ?? '').trim();
  if (!id) return false;
  const targets = [subagent.sessionId, subagent.referenceSessionId]
    .map((value) => (value ?? '').trim())
    .filter(Boolean);
  for (const target of targets) {
    if (target === id) return true;
    if (id.length >= 6 && (target.startsWith(id) || id.startsWith(target))) return true;
  }
  return false;
}

function normalizedPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Whether a tool call names the path an access request asks for. */
function callNamesPath(call: AcpToolCall, path: string): boolean {
  const wanted = normalizedPath(path);
  if (!wanted) return false;
  if ((call.locations ?? []).some((location) => location.path && normalizedPath(location.path) === wanted)) return true;
  return normalizedPath(call.title ?? '').includes(wanted) || normalizedPath(call.rawInput ?? '').includes(wanted);
}

/**
 * The tool calls of one round that wait on an access request the host raised for them
 * (D5): the call naming the requested path, or else the round's latest active call. A
 * call that waits shows "awaiting approval" instead of running with a timer.
 */
function awaitingCalls(timeline: readonly AcpTimelineItem[], start: number, end: number, member: (item: AcpTimelineItem) => boolean, pending: ReadonlySet<string>): Set<string> {
  const awaiting = new Set<string>();
  for (let index = start + 1; index < end; index += 1) {
    const access = timeline[index];
    if (access.kind !== 'access' || access.decision !== 'pending' || !access.requestId || !pending.has(access.requestId)) continue;
    if (access.userPath != null || !member(access)) continue;
    let match: AcpToolItem | null = null;
    let latest: AcpToolItem | null = null;
    for (let other = start + 1; other < end; other += 1) {
      const call = timeline[other];
      if (call.kind !== 'tool' || !member(call) || !toolActive(call)) continue;
      if (other < index) latest = call;
      if (!match && callNamesPath(call, access.path)) match = call;
    }
    const call = match ?? latest;
    if (call) awaiting.add(call.id);
  }
  return awaiting;
}

type Round = {
  turnId: string;
  awaiting: Set<string>;
  /** Tool calls of the round held outside its process while their approval waits. */
  waiting: number;
  ended: boolean;
  interrupted: boolean;
  reason: AcpTurnReason | '';
  activity: ProcessActivity | null;
};

/**
 * The view's segments, in timeline order (R4, R6, R14). Nothing is dropped:
 *
 * - startup: the agent's own messages before the first prompt (turn '' and no
 *   subagent) fold into one entry. Without any prompt nothing folds.
 * - subagent: each announced subagent carries every timeline item owned by its
 *   child session (`item.subagent === subagent.sessionId`) in `children`, removing
 *   those child items from the top-level stream so they neither flood the timeline
 *   nor fragment the parent turn's process.
 * - process: within a round (a prompt and what follows it in the same turn), the
 *   thoughts, interim agent text, tool calls and quiet notices from the prompt up to
 *   the turn's last tool call. A card (approval, form, a tool's authorization), a
 *   subagent, an error notice or anything from another turn that arrives inside that
 *   span does not split it: the work reads as one process, and those entries follow
 *   it, in their own order, before the reply. A round without tool calls has no
 *   process; what follows its last tool call is the reply.
 * - toolGroup: outside a process (orphan subagent items, items without a round),
 *   consecutive completed lightweight tool calls still fold as before.
 */
export function buildSegments(timeline: readonly AcpTimelineItem[], options: SegmentOptions = {}): TimelineSegment[] {
  const turnOpen = options.turnOpen ?? false;
  const pending = new Set(options.pending ?? []);
  const unifiedProcess = options.unifiedProcess ?? false;
  const foldCompletedSubagents = options.foldCompletedSubagents ?? false;
  const count = timeline.length;

  // Map every announced subagent sessionId so its child items nest into its segment
  // instead of flooding the main timeline or splitting the parent's work process (R3, R6).
  // Also build cycle-safe multi-level `parent` nesting trees so child subagents attach to
  // their parent subagent instead of flattening onto the main timeline.
  const subagentSessions = new Set<string>();
  const subagentIndexBySession = new Map<string, number>();
  const subagentIndexByRef = new Map<string, number>();
  const allSubagentIndices: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const item = timeline[index];
    if (item.kind !== 'subagent') continue;
    allSubagentIndices.push(index);
    if (item.sessionId) {
      subagentSessions.add(item.sessionId);
      if (!subagentIndexBySession.has(item.sessionId)) subagentIndexBySession.set(item.sessionId, index);
    }
    const refId = (item.referenceSessionId ?? '').trim();
    if (refId && !subagentIndexByRef.has(refId)) subagentIndexByRef.set(refId, index);
  }
  const nestedSubagentIndices = new Set<number>();
  const nestedSubagentsByParent = new Map<number, number[]>();
  const settledParentByIndex = new Map<number, number>();
  for (const subIdx of allSubagentIndices) {
    const item = timeline[subIdx] as AcpSubagentItem;
    const parentId = (item.parent ?? '').trim();
    if (!parentId) continue;
    const candidate = subagentIndexBySession.get(parentId) ?? subagentIndexByRef.get(parentId);
    if (candidate === undefined || candidate === subIdx) continue;
    // Cycle guard: never attach if `candidate` is already a descendant of `subIdx`.
    let cursor: number | undefined = candidate;
    let cyclic = false;
    const visited = new Set<number>();
    while (cursor !== undefined) {
      if (cursor === subIdx) {
        cyclic = true;
        break;
      }
      if (visited.has(cursor)) break;
      visited.add(cursor);
      cursor = settledParentByIndex.get(cursor);
    }
    if (cyclic) continue;
    settledParentByIndex.set(subIdx, candidate);
    nestedSubagentIndices.add(subIdx);
    let list = nestedSubagentsByParent.get(candidate);
    if (!list) {
      list = [];
      nestedSubagentsByParent.set(candidate, list);
    }
    list.push(subIdx);
  }

  const nestedChild = new Set<number>();
  const childrenBySession = new Map<string, AcpTimelineItem[]>();
  if (subagentSessions.size > 0) {
    for (let index = 0; index < count; index += 1) {
      const item = timeline[index];
      const childSession = ownSubagent(item);
      if (childSession && subagentSessions.has(childSession)) {
        nestedChild.add(index);
        let list = childrenBySession.get(childSession);
        if (!list) {
          list = [];
          childrenBySession.set(childSession, list);
        }
        list.push(item);
      }
    }
  }

  const starts: number[] = [];
  for (let index = 0; index < count; index += 1) if (startsRound(timeline[index])) starts.push(index);

  // Merge same-round role="session" dispatch messages into their target subagents (R5).
  const dispatchBySubagent = new Map<number, MergedSubagentDispatch>();
  const suppressedDispatches = new Set<number>();
  const matchDispatchesInRange = (rangeStart: number, rangeEnd: number) => {
    const dispatches: number[] = [];
    const subagents: number[] = [];
    for (let index = rangeStart; index < rangeEnd; index += 1) {
      if (nestedChild.has(index)) continue;
      const item = timeline[index];
      if (item.kind === 'subagent') subagents.push(index);
      else if (item.kind === 'message' && item.role === 'session' && ownSubagent(item) == null) dispatches.push(index);
    }
    if (!dispatches.length || !subagents.length) return;
    const claimedSubagents = new Set<number>();
    const unmatchedDispatches: number[] = [];
    // Pass 1: exact / prefix id match on recipient (priority) or sender against subagent sessionId / referenceSessionId.
    for (const msgIdx of dispatches) {
      const msg = timeline[msgIdx] as AcpMessageItem;
      let matched = -1;
      for (const subIdx of subagents) {
        if (claimedSubagents.has(subIdx)) continue;
        const sub = timeline[subIdx] as AcpSubagentItem;
        if (idsMatchSubagent(msg.recipient, sub)) {
          matched = subIdx;
          break;
        }
      }
      if (matched < 0) {
        for (const subIdx of subagents) {
          if (claimedSubagents.has(subIdx)) continue;
          const sub = timeline[subIdx] as AcpSubagentItem;
          if (idsMatchSubagent(msg.sender, sub)) {
            matched = subIdx;
            break;
          }
        }
      }
      if (matched >= 0) {
        claimedSubagents.add(matched);
        suppressedDispatches.add(msgIdx);
        dispatchBySubagent.set(matched, {
          id: msg.id,
          summary: compactDispatchSummary(msg.text),
          text: msg.text,
        });
      } else {
        unmatchedDispatches.push(msgIdx);
      }
    }
    // Pass 2: fallback to nearest unclaimed subagent in the same round (preferring the next subagent).
    // Never cross-assign a message whose sender/recipient already belongs to another subagent in this
    // round (e.g. a completion report from subagent A must never attach to subagent B), and never
    // attach a message with an explicit non-empty recipient that does not match the candidate subagent.
    const hasInterveningReply = (from: number, to: number) => {
      const lo = Math.min(from, to) + 1;
      const hi = Math.max(from, to);
      for (let i = lo; i < hi; i += 1) {
        if (nestedChild.has(i)) continue;
        const entry = timeline[i];
        if (entry.kind === 'message' && (entry.role === 'agent' || entry.role === 'user') && ownSubagent(entry) == null) {
          return true;
        }
      }
      return false;
    };
    const canFallbackMatch = (msg: AcpMessageItem, sub: AcpSubagentItem): boolean => {
      const recipient = (msg.recipient ?? '').trim();
      if (!recipient) return true;
      if (idsMatchSubagent(recipient, sub)) return true;
      // Allow degenerate self-routed opaque IDs (`sender === recipient`) only when targeting an
      // adapter-projected temporary subagent (`subagent:*`) that has no real referenceSessionId yet.
      const sender = (msg.sender ?? '').trim();
      const isTemporaryProjected = sub.sessionId.startsWith('subagent:') && !(sub.referenceSessionId ?? '').trim();
      return Boolean(sender && sender === recipient && isTemporaryProjected);
    };
    for (const msgIdx of unmatchedDispatches) {
      const msg = timeline[msgIdx] as AcpMessageItem;
      const belongsToOtherSubagent = subagents.some((subIdx) => {
        const sub = timeline[subIdx] as AcpSubagentItem;
        return idsMatchSubagent(msg.recipient, sub) || idsMatchSubagent(msg.sender, sub);
      });
      if (belongsToOtherSubagent) continue;
      let matched = -1;
      for (const subIdx of subagents) {
        if (subIdx <= msgIdx || claimedSubagents.has(subIdx) || nestedSubagentIndices.has(subIdx)) continue;
        const candidate = timeline[subIdx] as AcpSubagentItem;
        if (!canFallbackMatch(msg, candidate)) continue;
        if (!hasInterveningReply(msgIdx, subIdx)) {
          matched = subIdx;
          break;
        }
      }
      if (matched < 0) {
        for (let i = subagents.length - 1; i >= 0; i -= 1) {
          const subIdx = subagents[i];
          if (subIdx >= msgIdx || claimedSubagents.has(subIdx) || nestedSubagentIndices.has(subIdx)) continue;
          const candidate = timeline[subIdx] as AcpSubagentItem;
          if (!canFallbackMatch(msg, candidate)) continue;
          if (!hasInterveningReply(subIdx, msgIdx)) {
            matched = subIdx;
            break;
          }
        }
      }
      if (matched >= 0) {
        claimedSubagents.add(matched);
        suppressedDispatches.add(msgIdx);
        dispatchBySubagent.set(matched, {
          id: msg.id,
          summary: compactDispatchSummary(msg.text),
          text: msg.text,
        });
      }
    }
  };
  if (subagentSessions.size > 0) {
    const firstEnd = starts.length ? starts[0] : count;
    if (firstEnd > 0) matchDispatchesInRange(0, firstEnd);
    for (let round = 0; round < starts.length; round += 1) {
      const end = round + 1 < starts.length ? starts[round + 1] : count;
      matchDispatchesInRange(starts[round] + 1, end);
    }
  }

  const startup = new Set<number>();
  if (starts.length) {
    for (let index = 0; index < starts[0]; index += 1) {
      const item = timeline[index];
      if (item.kind === 'message' && item.subagent == null && item.turnId === '' && (item.role === 'agent' || item.role === 'thought')) startup.add(index);
    }
  }

  const makeSubagentSegment = (item: AcpSubagentItem, sourceIndex: number): SubagentSegment => {
    const children = childrenBySession.get(item.sessionId) ?? [];
    childrenBySession.delete(item.sessionId);
    const dispatch = dispatchBySubagent.get(sourceIndex);
    const nestedIndices = nestedSubagentsByParent.get(sourceIndex) ?? [];
    const nestedSubagents = nestedIndices.map((childIdx) =>
      makeSubagentSegment(timeline[childIdx] as AcpSubagentItem, childIdx),
    );
    return {
      kind: 'subagent',
      id: item.id,
      item,
      children,
      ...(dispatch ? { dispatch } : {}),
      ...(nestedSubagents.length ? { nestedSubagents } : {}),
    };
  };

  // Pre-build top-level SubagentSegment trees once so R14 completed-subagent folding
  // can inspect full subtrees (including nested subagents & pending blocking cards)
  // without mutating childrenBySession twice.
  const subagentSegmentByIndex = new Map<number, SubagentSegment>();
  for (const subIdx of allSubagentIndices) {
    if (nestedSubagentIndices.has(subIdx) || nestedChild.has(subIdx)) continue;
    subagentSegmentByIndex.set(subIdx, makeSubagentSegment(timeline[subIdx] as AcpSubagentItem, subIdx));
  }

  const subagentTreeNormallyDone = (segment: SubagentSegment, roundEnded: boolean): boolean => {
    if (subagentSegmentHasPendingBlockingCard(segment, pending)) return false;
    if (resolveSubagentOutcome(segment.item, !roundEnded) !== 'done') return false;
    for (const nested of segment.nestedSubagents ?? []) {
      if (!subagentTreeNormallyDone(nested, roundEnded)) return false;
    }
    return true;
  };

  // Which round's process each index belongs to (-1: none).
  const processOf = new Array<number>(count).fill(-1);
  const processEndOf: number[] = [];
  const rounds: Round[] = [];

  const registerProcessSpan = (
    bodyStart: number,
    end: number,
    baseTurnId: string,
    member: (item: AcpTimelineItem) => boolean,
    hasFollowingRound: boolean,
  ) => {
    let lastTool = -1;
    let lastAgentWork = -1;
    let firstMainReply = -1;
    let lastPreReplySoftWork = -1;
    let firstNonEmptyTurnId = baseTurnId;
    let reason: AcpTurnReason | '' = '';
    let ended = hasFollowingRound || !turnOpen;
    for (let index = bodyStart; index < end; index += 1) {
      if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
      const item = timeline[index];
      if (member(item) && item.kind === 'turn') {
        reason = item.reason;
        ended = true;
      }
    }

    // R14 (desktop-only via foldCompletedSubagents): fold this round's top-level subagents
    // into AcpProcess ONLY when every top-level subagent in the round has genuinely completed
    // normally (with no running, blocked, failed, or cancelled member or nested child).
    const roundSubagentIndices: number[] = [];
    if (foldCompletedSubagents) {
      for (let index = bodyStart; index < end; index += 1) {
        if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
        const item = timeline[index];
        if (item.kind === 'subagent' && member(item)) {
          roundSubagentIndices.push(index);
        }
      }
    }
    const foldRoundSubagents = foldCompletedSubagents
      && roundSubagentIndices.length > 0
      && roundSubagentIndices.every((subIdx) => {
        const seg = subagentSegmentByIndex.get(subIdx);
        return seg ? subagentTreeNormallyDone(seg, ended) : false;
      });

    let waiting = false;
    for (let index = bodyStart; index < end; index += 1) {
      if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
      const item = timeline[index];
      const request = waitingRequest(item);
      if (request && pending.has(request)) waiting = true;
      if (!member(item)) continue;
      if (!firstNonEmptyTurnId && item.turnId) firstNonEmptyTurnId = item.turnId;
      if (item.kind === 'tool') {
        lastTool = index;
        lastAgentWork = index;
      } else if (foldRoundSubagents && item.kind === 'subagent') {
        lastAgentWork = index;
      } else if (unifiedProcess) {
        if ((item.kind === 'message' && item.role === 'session') || isFoldableAccess(item)) {
          lastAgentWork = index;
        } else if (item.kind === 'message' && item.role === 'agent') {
          if (firstMainReply < 0) firstMainReply = index;
        } else if (
          firstMainReply < 0
          && (
            (item.kind === 'message' && item.role === 'thought')
            || (item.kind === 'compaction' && item.status !== 'running' && item.status !== 'failed')
          )
        ) {
          lastPreReplySoftWork = index;
        }
      }
    }
    const effectiveTurnId = firstNonEmptyTurnId;
    const lastWork = (unifiedProcess || foldRoundSubagents)
      ? (lastAgentWork >= 0 ? lastAgentWork : lastPreReplySoftWork)
      : lastTool;
    const last = lastTool >= 0 ? timeline[lastTool] : null;
    const interrupted = ended && (reason === 'cancelled' || reason === 'disconnected' || (last?.kind === 'tool' && toolActive(last)));

    // Thoughts, host auto-approval notices, resolved non-URL elicitations, and (in unified
    // desktop mode) settled compactions right after the last work item (before any reply text)
    // join the process instead of dangling below it.
    let processEnd = lastWork;
    if (lastWork >= 0) {
      for (let index = lastWork + 1; index < end; index += 1) {
        if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
        const item = timeline[index];
        if (item.kind === 'subagent') continue;
        const trailingThought = member(item) && item.kind === 'message' && item.role === 'thought';
        const trailingAutoApproval = item.kind === 'notice' && isAutoApprovalCode(item.code)
          && ownSubagent(item) == null && (baseTurnId === '' || item.turnId === effectiveTurnId || item.turnId === '');
        const trailingResolvedElicitation = member(item)
          && item.kind === 'elicitation'
          && item.decision !== 'pending'
          && item.mode !== 'url';
        const trailingCompaction = unifiedProcess
          && member(item)
          && item.kind === 'compaction'
          && item.status !== 'running'
          && item.status !== 'failed';
        const trailingInsideAccess = unifiedProcess && member(item) && isFoldableAccess(item);
        if (!trailingThought && !trailingAutoApproval && !trailingResolvedElicitation && !trailingCompaction && !trailingInsideAccess) break;
        processEnd = index;
      }
    }
    const roundIndex = rounds.length;
    let lastProcessed: ProcessEntry | null = null;
    for (let index = bodyStart; index <= processEnd; index += 1) {
      if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
      const item = timeline[index];
      const quietHostNotice = item.kind === 'notice' && item.level !== 'error'
        && ownSubagent(item) == null && (baseTurnId === '' || item.turnId === effectiveTurnId || item.turnId === '');
      if (!member(item) && !quietHostNotice) continue;
      const resolvedElicitation = item.kind === 'elicitation' && item.decision !== 'pending' && item.mode !== 'url';
      const foldedCompaction = unifiedProcess && item.kind === 'compaction' && item.status !== 'running' && item.status !== 'failed';
      const foldedSessionDispatch = unifiedProcess && item.kind === 'message' && item.role === 'session';
      const foldedInsideAccess = unifiedProcess && isFoldableAccess(item);
      const foldedSubagent = foldRoundSubagents && item.kind === 'subagent';
      const interimAgent = item.kind === 'message' && item.role === 'agent' && ((unifiedProcess || foldRoundSubagents) ? index < lastAgentWork : true);
      const processable = quietHostNotice
        || resolvedElicitation
        || foldedCompaction
        || foldedSessionDispatch
        || foldedInsideAccess
        || foldedSubagent
        || interimAgent
        || (item.kind === 'message' && item.role === 'thought')
        || (item.kind === 'tool' && !(item.permission && pending.has(item.permission.requestId)));
      if (!processable) continue;
      processOf[index] = roundIndex;
      if (item.kind !== 'compaction' && item.kind !== 'subagent' && item.kind !== 'access') {
        lastProcessed = item as ProcessEntry;
      }
    }

    let activity: ProcessActivity | null = null;
    if (!ended && lastWork >= 0) {
      let after: 'agent' | 'thought' | null = null;
      for (let index = lastWork + 1; index < end; index += 1) {
        if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
        const item = timeline[index];
        if (!member(item) || item.kind !== 'message') continue;
        if (item.role === 'agent') after = 'agent';
        else if (item.role === 'thought' && after !== 'agent') after = 'thought';
      }
      if (waiting) activity = { kind: 'waiting' };
      else if (after === 'agent') activity = { kind: 'replying' };
      else if (after === 'thought') activity = { kind: 'thinking' };
      else if (lastProcessed?.kind === 'tool' && toolActive(lastProcessed)) activity = { kind: 'running', title: lastProcessed.title || lastProcessed.callId };
      else if (lastProcessed?.kind === 'message' && lastProcessed.role === 'thought') activity = { kind: 'thinking' };
      else activity = { kind: 'working' };
    }
    let waitingCards = 0;
    for (let index = bodyStart; index < end; index += 1) {
      if (nestedChild.has(index) || nestedSubagentIndices.has(index)) continue;
      const item = timeline[index];
      if (item.kind === 'tool' && member(item) && item.permission && pending.has(item.permission.requestId)) waitingCards += 1;
    }
    const anchorStart = Math.max(0, bodyStart - 1);
    rounds.push({ turnId: effectiveTurnId, ended, interrupted, reason, activity, awaiting: ended ? new Set() : awaitingCalls(timeline, anchorStart, end, member, pending), waiting: waitingCards });
    processEndOf.push(processEnd);
  };

  // Remote SSH-hosted or trimmed sessions whose earliest user prompt was clipped off
  // (`remote_replay_truncated` / `trimmed` notice in the leading prefix) still group
  // their leading live-turn tool calls & auto-approval notices into a work process.
  const prefixEnd = starts.length ? starts[0] : count;
  const prefixClipped = prefixEnd > 0 && timeline.slice(0, prefixEnd).some(
    (item) => item.kind === 'notice' && (item.code === 'remote_replay_truncated' || item.code === 'trimmed'),
  );
  if (prefixClipped) {
    const orphanTurns: string[] = [];
    const seenOrphanTurns = new Set<string>();
    for (let index = 0; index < prefixEnd; index += 1) {
      if (nestedChild.has(index) || startup.has(index) || suppressedDispatches.has(index)) continue;
      const item = timeline[index];
      if (item.kind === 'tool' && ownSubagent(item) == null && item.turnId !== '' && !seenOrphanTurns.has(item.turnId)) {
        seenOrphanTurns.add(item.turnId);
        orphanTurns.push(item.turnId);
      }
    }
    for (let t = 0; t < orphanTurns.length; t += 1) {
      const orphanTurnId = orphanTurns[t];
      let firstIdx = -1;
      for (let index = 0; index < prefixEnd; index += 1) {
        if (nestedChild.has(index) || startup.has(index) || suppressedDispatches.has(index)) continue;
        const item = timeline[index];
        if (ownSubagent(item) == null && item.turnId === orphanTurnId) {
          firstIdx = index;
          break;
        }
      }
      if (firstIdx < 0) continue;
      const member = (item: AcpTimelineItem) => item.turnId === orphanTurnId && ownSubagent(item) == null;
      registerProcessSpan(firstIdx, prefixEnd, orphanTurnId, member, starts.length > 0 || t + 1 < orphanTurns.length);
    }
  }

  for (let round = 0; round < starts.length; round += 1) {
    const start = starts[round];
    const end = round + 1 < starts.length ? starts[round + 1] : count;
    const turnId = timeline[start].turnId;
    // When a round's user message arrived from history replay (`turnId === ''`, e.g.
    // remote `_cliora/live` attach) and the active turn continued live under a newly
    // opened turnId, keep those root items in the same round's work process.
    const member = (item: AcpTimelineItem) =>
      ownSubagent(item) == null && (turnId === '' || item.turnId === turnId);
    registerProcessSpan(start + 1, end, turnId, member, round + 1 < starts.length);
  }

  const segments: TimelineSegment[] = [];
  const tails = new Map<number, number>();
  let run: AcpToolItem[] = [];
  let subagentRun: SubagentSegment[] = [];
  let chunk: ProcessItem[] = [];
  let chunkEntries: ProcessEntry[] = [];
  let chunkRichEntries: ProcessRichEntry[] = [];
  let chunkRound = -1;
  let opening: AcpMessageItem[] = [];
  // Entries that arrived inside an open process; they follow it once it closes.
  let held: Array<{ item: AcpTimelineItem; index: number }> = [];

  const flushRun = () => {
    if (!run.length) return;
    if (run.length === 1) {
      segments.push({ kind: 'item', item: run[0] });
    } else {
      const first = run[0];
      segments.push({
        kind: 'toolGroup',
        id: `tool-group:${first.id}`,
        turnId: first.turnId,
        subagent: first.subagent ?? null,
        items: run,
        kindCounts: summarizeToolGroupKinds(run),
      });
    }
    run = [];
  };
  const flushSubagentRun = () => {
    if (!subagentRun.length) return;
    if (subagentRun.length === 1) {
      segments.push(subagentRun[0]);
    } else {
      const first = subagentRun[0];
      segments.push({
        kind: 'subagentGroup',
        id: `subagent-group:${first.id}`,
        turnId: first.item.turnId,
        subagents: subagentRun,
      });
    }
    subagentRun = [];
  };
  const flushChunk = () => {
    if (!chunkRichEntries.length) return;
    const hasRich = chunkRichEntries.some((entry) => entry.kind === 'subagent' || entry.kind === 'compaction' || entry.kind === 'access');
    if (!chunk.length && !hasRich) {
      const soloEntries = chunkEntries;
      chunkEntries = [];
      chunkRichEntries = [];
      chunkRound = -1;
      for (const entry of soloEntries) place(entry, -1);
      const after = held;
      held = [];
      for (const entry of after) place(entry.item, entry.index);
      flushRun();
      return;
    }
    const round = rounds[chunkRound];
    tails.set(chunkRound, segments.length);
    const summary = summarizeProcess(chunkRichEntries);
    // A batch approval holds the round's calls outside the process; the count says
    // how many cards the work has, not 0 (D6). Counted once per round.
    const waiting = round.waiting;
    round.waiting = 0;
    const awaiting = round.awaiting.size ? chunk.filter((item) => round.awaiting.has(item.id)).map((item) => item.id) : [];
    const hasElicitations = chunkEntries.length !== chunk.length;
    const base = {
      kind: 'process' as const,
      turnId: round.turnId,
      items: chunk,
      ...(hasElicitations ? { entries: chunkEntries } : {}),
      ...(hasRich ? { richEntries: chunkRichEntries } : {}),
      ended: round.ended,
      interrupted: round.interrupted,
      reason: round.reason,
      tail: false,
      activity: null,
      summary: waiting ? { ...summary, steps: summary.steps + waiting, waiting } : summary,
      awaiting,
    };
    if (chunk.length) {
      segments.push({ ...base, id: `process:${chunk[0].id}` });
    } else {
      segments.push({ ...base, id: `process:${chunkRichEntries[0].id}` });
    }
    chunk = [];
    chunkEntries = [];
    chunkRichEntries = [];
    chunkRound = -1;
    const after = held;
    held = [];
    for (const entry of after) place(entry.item, entry.index);
    flushRun();
  };
  const flushOpening = () => {
    if (!opening.length) return;
    segments.push({ kind: 'startup', id: `startup:${opening[0].id}`, items: opening });
    opening = [];
  };

  function place(item: AcpTimelineItem, sourceIndex: number) {
    if (item.kind === 'subagent') {
      flushRun();
      const seg = subagentSegmentByIndex.get(sourceIndex) ?? makeSubagentSegment(item, sourceIndex);
      const prev = subagentRun[subagentRun.length - 1];
      if (prev && prev.item.turnId !== item.turnId) flushSubagentRun();
      subagentRun.push(seg);
    } else if (item.kind === 'tool' && isGroupableTool(item)) {
      flushSubagentRun();
      const prev = run[run.length - 1];
      if (prev && (prev.turnId !== item.turnId || (prev.subagent ?? null) !== (item.subagent ?? null))) flushRun();
      run.push(item);
    } else {
      flushRun();
      flushSubagentRun();
      segments.push({ kind: 'item', item });
    }
  }

  for (let index = 0; index < count; index += 1) {
    // Nested child-session items, nested subagents and merged dispatches live inside their
    // subagent segment and never break an open work process or startup group in the main timeline.
    if (nestedChild.has(index) || nestedSubagentIndices.has(index) || suppressedDispatches.has(index)) continue;
    const item = timeline[index];
    if (startup.has(index)) {
      flushRun();
      flushSubagentRun();
      flushChunk();
      opening.push(item as AcpMessageItem);
      continue;
    }
    flushOpening();
    const round = processOf[index];
    if (round >= 0) {
      flushRun();
      flushSubagentRun();
      if (chunkRound !== round) flushChunk();
      if (item.kind === 'compaction' || item.kind === 'access') {
        chunkRichEntries.push(item);
      } else if (item.kind === 'subagent') {
        const seg = subagentSegmentByIndex.get(index) ?? makeSubagentSegment(item, index);
        chunkRichEntries.push(seg);
      } else {
        chunkRichEntries.push(item as ProcessEntry);
        chunkEntries.push(item as ProcessEntry);
        if (item.kind !== 'elicitation') chunk.push(item as ProcessItem);
      }
      chunkRound = round;
      continue;
    }
    if (chunkRound >= 0 && index < processEndOf[chunkRound]) {
      held.push({ item, index });
      continue;
    }
    flushChunk();
    place(item, index);
  }
  flushOpening();
  flushChunk();
  flushRun();
  flushSubagentRun();

  for (const [round, index] of tails) {
    const segment = segments[index];
    if (segment.kind !== 'process') continue;
    segments[index] = { ...segment, tail: true, activity: rounds[round].activity };
  }
  return deduplicateRoundAgentSegments(segments);
}

function isNonTrivialDuplicateText(trimmed: string): boolean {
  if (!(trimmed.length >= 24 || (trimmed.includes('\n') && trimmed.length >= 12))) return false;
  const unique = new Set<string>();
  for (const ch of trimmed) {
    if (/\s/.test(ch)) continue;
    unique.add(ch);
    if (unique.size >= 6) return true;
  }
  return false;
}

/**
 * Defense-in-depth view filter: if a snapshot (e.g. restored or replayed) carries
 * duplicate verbatim standalone agent messages within the same assistant round
 * (no intervening user message, no attachments/sender/recipient), suppress the repeat.
 */
function deduplicateRoundAgentSegments(segments: TimelineSegment[]): TimelineSegment[] {
  let out: TimelineSegment[] | null = null;
  let lastAgentText = '';
  let adjacent = false;
  const seenNonTrivial = new Set<string>();
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.kind === 'item') {
      const item = segment.item;
      if (item.kind === 'turn') {
        if (out) out.push(segment);
        continue;
      }
      if (startsRound(item)) {
        lastAgentText = '';
        adjacent = false;
        seenNonTrivial.clear();
        if (out) out.push(segment);
        continue;
      }
      if (
        item.kind === 'message'
        && item.role === 'agent'
        && item.subagent == null
        && !item.attachments?.length
        && !item.sender
        && !item.recipient
      ) {
        const trimmed = item.text.trim();
        const duplicate = trimmed.length > 0 && (
          (adjacent && trimmed === lastAgentText)
          || (isNonTrivialDuplicateText(trimmed) && seenNonTrivial.has(trimmed))
        );
        if (duplicate) {
          out ??= segments.slice(0, index);
          continue;
        }
        lastAgentText = trimmed;
        adjacent = true;
        if (isNonTrivialDuplicateText(trimmed)) seenNonTrivial.add(trimmed);
        if (out) out.push(segment);
        continue;
      }
    }
    adjacent = false;
    if (out) out.push(segment);
  }
  return out ?? segments;
}

export type AutoApprovalSummary = {
  /** Leading badge text parsed from the notice (e.g. '已自动允许'), or empty when absent. */
  label: string;
  /** Separator between the parsed label and subject (e.g. '：'). */
  separator: string;
  /** Full approved action/command text without the prefix and trailing option label. */
  subject: string;
  /** Single-line collapsed summary of `subject`. */
  compact: string;
  /** Trailing option label (e.g. 'Allow', '允许一次'), or empty when absent. */
  option: string;
  /** Whether the subject is multi-line or long enough to offer click-to-expand. */
  expandable: boolean;
};

const AUTO_APPROVE_EXPAND_LENGTH = 72;

/** Host notices that record a request allowed without asking: by auto-approval
 *  (`yolo_allowed`), by a tiered permission profile (`profile_allowed`, R14), or
 *  by a saved "always allow" rule (`rule_allowed`, ADR-9). All render as the same
 *  quiet audit row. */
export function isAutoApprovalCode(code: string): boolean {
  return code === 'yolo_allowed' || code === 'rule_allowed' || code === 'profile_allowed';
}

/**
 * Parse a `yolo_allowed` notice (`已自动允许：{title}（{option}）`) into structured
 * badge, single-line preview, full command text, and decision pill so multi-line
 * commands render as a quiet 1-line audit row instead of an amber warning wall.
 */
export function parseAutoApprovalNotice(text: string): AutoApprovalSummary {
  const trimmed = text.trim();
  const prefixMatch = trimmed.match(/^(已自动允许)([：:])\s*([\s\S]*)$/);
  const label = prefixMatch ? prefixMatch[1] : '';
  const separator = prefixMatch ? prefixMatch[2] : '';
  let body = prefixMatch ? prefixMatch[3].trim() : trimmed;
  let option = '';
  if (body) {
    const trailingFull = body.match(/^([\s\S]*?)（([^（）\n]{1,40})）$/);
    const trailingAscii = !trailingFull ? body.match(/^([\s\S]*?)\s+\(([^()\n]{1,40})\)$/) : null;
    const matched = trailingFull ?? trailingAscii;
    if (matched && matched[1].trim()) {
      body = matched[1].trim();
      option = matched[2].trim();
    }
  }
  const compact = body.replace(/\s+/g, ' ').trim();
  const expandable = body.includes('\n') || compact.length > AUTO_APPROVE_EXPAND_LENGTH;
  return { label, separator, subject: body, compact, option, expandable };
}

/** A step's folded summary (its first location or diff path), unless the title already
 *  says it: an edit titled with its path, or a read titled with the file it read, shows
 *  the path once. */
export function stepSummaryShown(call: Pick<AcpToolCall, 'title' | 'callId' | 'locations' | 'content'>, summary: string): string {
  if (!summary) return '';
  const title = call.title || call.callId;
  if (title.includes(summary)) return '';
  const location = call.locations[0];
  const diff = call.content.find((content) => content.type === 'diff');
  const path = location?.path ?? (diff && diff.type === 'diff' ? diff.path : '');
  return path && title.includes(path) ? '' : summary;
}

/** The key the view renders a segment under. */
export function segmentKey(segment: TimelineSegment): string {
  return segment.kind === 'item' ? segment.item.id : segment.id;
}

function collectSubagentItemIds(sub: SubagentSegment, out: string[]) {
  out.push(sub.item.id);
  if (sub.dispatch) out.push(sub.dispatch.id);
  for (const child of sub.children) out.push(child.id);
  for (const nested of sub.nestedSubagents ?? []) collectSubagentItemIds(nested, out);
}

/** The id of the first timeline item a segment shows. A reading position notes it beside
 *  the segment key: regrouping (an item folding into a process or a tool group) renames
 *  the segment but never the item (R4). */
export function segmentFirstItemId(segment: TimelineSegment): string | null {
  if (segment.kind === 'item' || segment.kind === 'subagent') return segment.item.id;
  if (segment.kind === 'subagentGroup') return segment.subagents[0]?.item.id ?? null;
  if (segment.kind === 'process') {
    const first = processRichEntries(segment)[0];
    if (!first) return null;
    return first.kind === 'subagent' ? first.item.id : first.id;
  }
  return segment.items[0]?.id ?? null;
}

function segmentItemIds(segment: TimelineSegment): string[] {
  if (segment.kind === 'item') return [segment.item.id];
  if (segment.kind === 'subagent') {
    const ids: string[] = [];
    collectSubagentItemIds(segment, ids);
    return ids;
  }
  if (segment.kind === 'subagentGroup') {
    const ids: string[] = [];
    for (const sub of segment.subagents) collectSubagentItemIds(sub, ids);
    return ids;
  }
  if (segment.kind === 'process') {
    const ids: string[] = [];
    for (const entry of processRichEntries(segment)) {
      if (entry.kind === 'subagent') {
        collectSubagentItemIds(entry, ids);
      } else {
        ids.push(entry.id);
      }
    }
    return ids;
  }
  return segment.items.map((item) => item.id);
}

/**
 * Where a saved reading position is in the segments now (R4): the segment under its key;
 * once a regroup renamed that segment, the one holding its first item; once that item is
 * not shown on its own either, the segment of the nearest item before it (else after it)
 * in the timeline. `exact` says the segment starts with the same item, so the distance
 * saved into it still applies. -1 when nothing the position named is left.
 */
export function locateTimelineAnchor(
  segments: readonly TimelineSegment[],
  anchor: { key: string | null; itemId?: string | null },
  timeline: readonly AcpTimelineItem[] = [],
): { index: number; exact: boolean } {
  if (!anchor.key) return { index: -1, exact: false };
  const byKey = segments.findIndex((segment) => segmentKey(segment) === anchor.key);
  if (byKey >= 0) return { index: byKey, exact: true };
  const itemId = anchor.itemId;
  if (!itemId) return { index: -1, exact: false };
  const owner = new Map<string, number>();
  segments.forEach((segment, index) => {
    for (const id of segmentItemIds(segment)) owner.set(id, index);
  });
  const holder = owner.get(itemId);
  if (holder !== undefined) return { index: holder, exact: segmentFirstItemId(segments[holder]) === itemId };
  const position = timeline.findIndex((item) => item.id === itemId);
  if (position < 0) return { index: -1, exact: false };
  for (let index = position - 1; index >= 0; index -= 1) {
    const near = owner.get(timeline[index].id);
    if (near !== undefined) return { index: near, exact: false };
  }
  for (let index = position + 1; index < timeline.length; index += 1) {
    const near = owner.get(timeline[index].id);
    if (near !== undefined) return { index: near, exact: false };
  }
  return { index: -1, exact: false };
}

function sameItems(a: readonly AcpTimelineItem[], b: readonly AcpTimelineItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function sameActivity(a: ProcessActivity | null, b: ProcessActivity | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind !== 'running' || (b.kind === 'running' && a.title === b.title);
}

function sameDispatch(a: MergedSubagentDispatch | undefined, b: MergedSubagentDispatch | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.text === b.text && a.summary === b.summary;
}

function sameSubagentSegment(a: SubagentSegment, b: SubagentSegment): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.item !== b.item || !sameItems(a.children, b.children) || !sameDispatch(a.dispatch, b.dispatch)) {
    return false;
  }
  const leftNested = a.nestedSubagents ?? [];
  const rightNested = b.nestedSubagents ?? [];
  if (leftNested.length !== rightNested.length) return false;
  for (let index = 0; index < leftNested.length; index += 1) {
    if (!sameSubagentSegment(leftNested[index], rightNested[index])) return false;
  }
  return true;
}

function sameRichEntries(a: readonly ProcessRichEntry[], b: readonly ProcessRichEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (left.kind === 'subagent' && right.kind === 'subagent') {
      if (!sameSubagentSegment(left, right)) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** Two segments render the same: same kind and key, the very same item objects and the
 *  same turn state. Counts and summaries derive from the items, so they match too. */
export function sameSegment(a: TimelineSegment, b: TimelineSegment): boolean {
  if (a === b) return true;
  switch (a.kind) {
    case 'item': return b.kind === 'item' && a.item === b.item;
    case 'toolGroup': return b.kind === 'toolGroup' && a.id === b.id && a.turnId === b.turnId && a.subagent === b.subagent && sameItems(a.items, b.items);
    case 'startup': return b.kind === 'startup' && a.id === b.id && sameItems(a.items, b.items);
    case 'subagent': return b.kind === 'subagent' && sameSubagentSegment(a, b);
    case 'subagentGroup': return b.kind === 'subagentGroup'
      && a.id === b.id
      && a.turnId === b.turnId
      && a.subagents.length === b.subagents.length
      && a.subagents.every((sub, index) => sameSubagentSegment(sub, b.subagents[index]));
    case 'process': return b.kind === 'process' && a.id === b.id && a.turnId === b.turnId && a.ended === b.ended
      && a.interrupted === b.interrupted && a.reason === b.reason && a.tail === b.tail
      && sameActivity(a.activity, b.activity) && sameItems(a.items, b.items)
      && sameItems(processEntries(a), processEntries(b))
      && sameRichEntries(processRichEntries(a), processRichEntries(b))
      && a.summary.steps === b.summary.steps && (a.summary.subagents ?? 0) === (b.summary.subagents ?? 0)
      && a.awaiting.length === b.awaiting.length
      && a.awaiting.every((id, index) => id === b.awaiting[index]);
    default: return false;
  }
}

/** Whether a split separates an announced subagent from any of its child items or nested subagents. */
function hasCrossSplitSubagent(timeline: readonly AcpTimelineItem[], split: number): boolean {
  const tailSubagents = new Set<string>();
  const tailReferences = new Set<string>();
  for (let index = split; index < timeline.length; index += 1) {
    const item = timeline[index];
    if (item.kind === 'subagent') {
      if (item.sessionId) tailSubagents.add(item.sessionId);
      const refId = (item.referenceSessionId ?? '').trim();
      if (refId) tailSubagents.add(refId);
      const parentId = (item.parent ?? '').trim();
      if (parentId) tailReferences.add(parentId);
    }
    const child = ownSubagent(item);
    if (child) tailReferences.add(child);
  }
  if (!tailSubagents.size && !tailReferences.size) return false;
  for (let index = 0; index < split; index += 1) {
    const item = timeline[index];
    if (item.kind === 'subagent') {
      if (tailReferences.has(item.sessionId)) return true;
      const refId = (item.referenceSessionId ?? '').trim();
      if (refId && tailReferences.has(refId)) return true;
      const parentId = (item.parent ?? '').trim();
      if (parentId && tailSubagents.has(parentId)) return true;
    }
    const child = ownSubagent(item);
    if (child && tailSubagents.has(child)) return true;
  }
  return false;
}

/** Builds the segments of one growing timeline, reusing what has not changed. */
export type SegmentBuilder = (timeline: readonly AcpTimelineItem[], options?: SegmentOptions) => TimelineSegment[];

/**
 * An incremental `buildSegments` for one view (R13). The result always equals
 * `buildSegments(timeline, options)`, but:
 *
 * - everything before the last round's prompt (when an earlier prompt exists) depends
 *   only on those items and the pending requests, never on a running turn, so it is
 *   rebuilt only when one of those item objects changed. A streamed chunk or a merged
 *   tool update in the last round recomputes that round alone.
 * - every segment that renders the same as before (same items by reference, same turn
 *   state) is the previous object, and an unchanged result is the previous array, so
 *   memoized rows and derived maps skip their work.
 *
 * The host replaces item objects only when they change, and a snapshot (a trim, a
 * replay) brings new objects, which simply misses the cache.
 */
export function createSegmentBuilder(): SegmentBuilder {
  let lastTimeline: readonly AcpTimelineItem[] | null = null;
  let lastPendingKey = '';
  let lastTurnOpen = false;
  let lastUnifiedProcess = false;
  let lastFoldCompletedSubagents = false;
  let result: TimelineSegment[] = [];
  let prefix: { split: number; items: readonly AcpTimelineItem[]; pendingKey: string; unifiedProcess: boolean; foldCompletedSubagents: boolean; segments: TimelineSegment[] } | null = null;

  function prefixValid(timeline: readonly AcpTimelineItem[], split: number, pendingKey: string, unifiedProcess: boolean, foldCompletedSubagents: boolean): boolean {
    if (!prefix || prefix.split !== split || prefix.pendingKey !== pendingKey || prefix.unifiedProcess !== unifiedProcess || prefix.foldCompletedSubagents !== foldCompletedSubagents) return false;
    const items = prefix.items;
    for (let index = 0; index < split; index += 1) if (timeline[index] !== items[index]) return false;
    return true;
  }

  return (timeline, options = {}) => {
    const pendingList = [...(options.pending ?? [])];
    const pendingKey = pendingList.join('\u0000');
    const turnOpen = options.turnOpen ?? false;
    const unifiedProcess = options.unifiedProcess ?? false;
    const foldCompletedSubagents = options.foldCompletedSubagents ?? false;
    if (timeline === lastTimeline && pendingKey === lastPendingKey && turnOpen === lastTurnOpen && unifiedProcess === lastUnifiedProcess && foldCompletedSubagents === lastFoldCompletedSubagents) return result;

    let split = -1;
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      if (!startsRound(timeline[index])) continue;
      split = index;
      break;
    }
    let earlier = false;
    for (let index = split - 1; index >= 0; index -= 1) {
      if (startsRound(timeline[index])) { earlier = true; break; }
    }

    let next: TimelineSegment[];
    let reused = 0;
    if (split > 0 && earlier && !hasCrossSplitSubagent(timeline, split)) {
      if (!prefixValid(timeline, split, pendingKey, unifiedProcess, foldCompletedSubagents)) {
        const items = timeline.slice(0, split);
        prefix = { split, items, pendingKey, unifiedProcess, foldCompletedSubagents, segments: buildSegments(items, { turnOpen: false, pending: pendingList, unifiedProcess, foldCompletedSubagents }) };
      } else {
        reused = prefix!.segments.length;
      }
      next = [...prefix!.segments, ...buildSegments(timeline.slice(split), { turnOpen, pending: pendingList, unifiedProcess, foldCompletedSubagents })];
    } else {
      prefix = null;
      next = buildSegments(timeline, { turnOpen, pending: pendingList, unifiedProcess, foldCompletedSubagents });
    }

    const previous = new Map<string, TimelineSegment>();
    for (let index = reused; index < result.length; index += 1) {
      const segment = result[index];
      previous.set(segmentKey(segment), segment);
    }
    let unchanged = next.length === result.length;
    for (let index = reused; index < next.length; index += 1) {
      const old = previous.get(segmentKey(next[index]));
      if (old && sameSegment(old, next[index])) next[index] = old;
      if (next[index] !== result[index]) unchanged = false;
    }
    // The cached prefix keeps the reused objects, so the next hit needs no reconciling.
    if (prefix && !reused) prefix.segments = next.slice(0, prefix.segments.length);
    lastTimeline = timeline;
    lastPendingKey = pendingKey;
    lastTurnOpen = turnOpen;
    lastUnifiedProcess = unifiedProcess;
    lastFoldCompletedSubagents = foldCompletedSubagents;
    if (!unchanged) result = next;
    return result;
  };
}

function agentContent(segment: TimelineSegment): boolean {
  switch (segment.kind) {
    case 'process': return true;
    case 'toolGroup': return segment.subagent == null;
    case 'item': {
      const item = segment.item;
      if (item.kind === 'message') return item.subagent == null && (item.role === 'agent' || item.role === 'thought');
      return item.kind === 'tool' && item.subagent == null;
    }
    default: return false;
  }
}

/**
 * The segments that carry the agent's name: the first piece of agent content (a
 * thought, a reply, a tool call or a process) after each prompt, and the first one
 * before any prompt. A prompt starts the next round (R4).
 */
export function agentHeadIds(segments: readonly TimelineSegment[]): Set<string> {
  const heads = new Set<string>();
  let named = false;
  for (const segment of segments) {
    if (segment.kind === 'item' && startsRound(segment.item)) {
      named = false;
      continue;
    }
    if (named || !agentContent(segment)) continue;
    heads.add(segmentKey(segment));
    named = true;
  }
  return heads;
}

/** Map every folded or nested item (startup, process, tool group, subagent group, subagent dispatch/children/nested) to its enclosing segment id. */
export function groupIdByItem(segments: readonly TimelineSegment[]): Map<string, string> {
  const map = new Map<string, string>();
  const mapSubagentMembers = (sub: SubagentSegment, ownerId: string, includeSelf: boolean) => {
    if (includeSelf) map.set(sub.item.id, ownerId);
    if (sub.dispatch) map.set(sub.dispatch.id, ownerId);
    for (const child of sub.children) map.set(child.id, ownerId);
    for (const nested of sub.nestedSubagents ?? []) mapSubagentMembers(nested, ownerId, true);
  };
  for (const segment of segments) {
    if (segment.kind === 'item') continue;
    if (segment.kind === 'subagent') {
      mapSubagentMembers(segment, segment.id, false);
      continue;
    }
    if (segment.kind === 'subagentGroup') {
      for (const sub of segment.subagents) mapSubagentMembers(sub, segment.id, true);
      continue;
    }
    if (segment.kind === 'process') {
      for (const entry of processRichEntries(segment)) {
        if (entry.kind === 'subagent') {
          mapSubagentMembers(entry, segment.id, true);
        } else {
          map.set(entry.id, segment.id);
        }
      }
      continue;
    }
    for (const item of segment.items) map.set(item.id, segment.id);
  }
  return map;
}
