import type { AcpTimelineItem } from '../../../types/acp';
import { previewText, resolveSubagentOutcome, type SubagentOutcome } from './acpView.ts';
import { subagentHasPendingBlockingCard, type SubagentSegment } from './timelineModel.ts';

/**
 * How a list of parallel subagents reads (R16, R17): titles, current action, grouping and
 * order. Pure and free of React and styles, so desktop and mobile show the same list.
 */

/** Where a row stands in the list, in display order. */
export type SubagentBucket = 'action' | 'failed' | 'running' | 'stopped' | 'done';

const BUCKET_RANK: Record<SubagentBucket, number> = { action: 0, failed: 1, running: 2, stopped: 3, done: 4 };

/** Where a row is drawn. `late` rows turned up while the list was in use and follow
 *  everything that was already on screen. */
export type SubagentPlace = SubagentBucket | 'late';

/** What was last on screen, for a list whose rows must not move under the reader. */
export type SubagentHold = {
  /** Every row in display order, folded completed ones included. */
  places: ReadonlyMap<string, SubagentPlace>;
  /** True while the reader is in the list: every row shown stays put. Otherwise only the
   *  rows in `places` stay in their group. */
  frozen: boolean;
  /** Whether the completed rows were, and still are, listed one by one. */
  doneVisible: boolean;
};

export type SubagentListOptions = {
  /** Whether the round is still open: a subagent without a state is running then. */
  turnOpen: boolean;
  /** Request ids still waiting for an answer. */
  pending: ReadonlySet<string>;
};

export type SubagentRow = {
  segment: SubagentSegment;
  /** 1-based arrival position; tells rows without any name apart and never changes. */
  ordinal: number;
  /** '' when nothing names the subagent: show a generic name with `ordinal`. */
  title: string;
  /** What the row reports: its own outcome, raised while a descendant runs or waits. */
  outcome: SubagentOutcome;
  /** Where the row belongs by its state. */
  bucket: SubagentBucket;
  /** Where it is drawn: its bucket, unless a hold keeps it elsewhere. */
  place: SubagentPlace;
};

export type SubagentCounts = { action: number; failed: number; running: number; cancelled: number; stopped: number; done: number };

export type SubagentList = {
  /** Rows shown one by one, in display order. */
  active: SubagentRow[];
  /** Completed rows, folded into one line. */
  done: SubagentRow[];
  /** Rows to draw after everything else until the reader leaves the list; empty without a hold. */
  late: SubagentRow[];
  counts: SubagentCounts;
};

/* ---------- Readable text ---------- */

const TEXT_FIELDS = ['summary', 'message', 'result', 'error', 'reason', 'text', 'description'] as const;

function textOfJson(value: unknown, depth = 0): string {
  if (typeof value === 'string') return depth < 4 ? readableText(value, depth + 1) : '';
  if (!value || typeof value !== 'object' || depth >= 4) return '';
  const candidates = Array.isArray(value)
    ? value.filter((entry) => entry && typeof entry === 'object')
    : TEXT_FIELDS.map((field) => (value as Record<string, unknown>)[field]);
  for (const candidate of candidates) {
    const text = textOfJson(candidate, depth + 1);
    if (text) return text;
  }
  return '';
}

/** Reads a text field out of JSON that was cut off and no longer parses. */
function textOfFragment(raw: string, depth: number): string {
  for (const field of TEXT_FIELDS) {
    const found = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, 's').exec(raw)?.[1];
    if (!found?.trim()) continue;
    let text: string;
    try {
      text = JSON.parse(`"${found.replace(/[\n\r\t]/g, ' ')}"`) as string;
    } catch {
      text = found.replace(/\\[nrt]/g, ' ').replace(/\\(.)/g, '$1');
    }
    const readable = depth < 4 ? readableText(text, depth + 1) : '';
    if (readable) return readable;
  }
  return '';
}

/**
 * One line of readable text, or '' when there is only JSON without a readable field.
 * Host summaries may be cut at either end, so broken JSON is recognised as well.
 */
export function readableText(value: string | null | undefined, depth = 0): string {
  let raw = (value ?? '').trim().replace(/^(?:\.{3}|…)\s*/, '');
  const fenced = /^```[\w-]*\s*([\s\S]*?)\s*(?:```)?$/.exec(raw);
  if (fenced && /^[{[]/.test(fenced[1])) raw = fenced[1];
  if (!raw) return '';
  if (/^[{[]/.test(raw)) {
    try {
      return textOfJson(JSON.parse(raw), depth);
    } catch { /* cut off, followed by text, or not JSON at all */ }
  }
  const keyed = /"\s*:/.test(raw);
  if (keyed && (/^[{[]/.test(raw) || (/[}\]]$/.test(raw) && !/[{[]\s*["{[]/.test(raw)))) return textOfFragment(raw, depth);
  // A sentence followed by its JSON result: the sentence is the readable part.
  const tail = keyed ? /(?:```[\w-]*\s*)?[{[]\s*["{[]/.exec(raw) : null;
  if (tail && tail.index > 0) {
    const head = previewText(raw.slice(0, tail.index)).replace(/[\s:：]+$/, '');
    if (head) return head;
  }
  return previewText(raw);
}

/**
 * A summary for the detail view: what a person reads, and the original when that leaves
 * part of it out ('' when it does not).
 */
export function subagentSummaryParts(summary: string | null | undefined): { text: string; raw: string } {
  const raw = (summary ?? '').trim();
  const text = readableText(raw);
  return { text, raw: text === previewText(raw.replace(/^(?:\.{3}|…)\s*/, '')) ? '' : raw };
}

const TITLE_LIMIT = 80;

/** The first sentence of a task description, short enough to be a title. */
export function firstSentence(value: string | null | undefined): string {
  const raw = value ?? '';
  // JSON may span lines, so only plain text is narrowed to its first line.
  const line = /^\s*(?:[{[]|```)/.test(raw) ? raw : raw.split('\n').find((entry) => entry.trim()) ?? '';
  const text = readableText(line).replace(/^(?:[#>*-]+|\d+[.)、])\s*/, '');
  const end = /[。！？!?；;]|\.(?=\s|$)/.exec(text);
  const sentence = (end && end.index > 0 ? text.slice(0, end.index) : text).trim();
  return sentence.length > TITLE_LIMIT ? `${sentence.slice(0, TITLE_LIMIT - 1).trimEnd()}…` : sentence;
}

/** Names that say no more than "this is a subagent". */
const GENERIC_NAME = /^(?:sub[\s_-]?(?:agent|task)|agent|task|子任务|子代理)$/i;

function ownName(value: string | null | undefined): string {
  const text = readableText(value);
  return GENERIC_NAME.test(text) ? '' : text;
}

function taskSentence(segment: SubagentSegment): string {
  return firstSentence(segment.item.description) || firstSentence(segment.dispatch?.text) || firstSentence(segment.dispatch?.summary);
}

/** Name, role or the task's first sentence; '' when the subagent has none of them. */
export function subagentTitle(segment: SubagentSegment): string {
  return ownName(segment.item.title) || ownName(segment.item.role) || taskSentence(segment);
}

/** Titles of a list: a role several unnamed members share does not tell them apart, so
 *  their task joins it. */
export function subagentListTitles(subagents: readonly SubagentSegment[]): string[] {
  const roles = new Map<string, number>();
  const roleOf = (segment: SubagentSegment) => (ownName(segment.item.title) ? '' : ownName(segment.item.role));
  for (const segment of subagents) {
    const role = roleOf(segment);
    if (role) roles.set(role, (roles.get(role) ?? 0) + 1);
  }
  return subagents.map((segment) => {
    const role = roleOf(segment);
    const task = role && (roles.get(role) ?? 0) > 1 ? taskSentence(segment) : '';
    return task ? `${role} · ${task}` : subagentTitle(segment);
  });
}

/* ---------- State ---------- */

/** The outcome a row shows. Work is not over while a descendant runs or waits. */
export function subagentTreeOutcome(segment: SubagentSegment, options: SubagentListOptions): SubagentOutcome {
  const own = resolveSubagentOutcome(segment.item, options.turnOpen);
  if (own === 'action' || subagentHasPendingBlockingCard(segment.children, options.pending)) return 'action';
  const nested = (segment.nestedSubagents ?? []).map((entry) => subagentTreeOutcome(entry, options));
  if (nested.includes('action')) return 'action';
  if (own === 'failed') return 'failed';
  return own === 'running' || nested.includes('running') ? 'running' : own;
}

function hasFailedDescendant(segment: SubagentSegment, options: SubagentListOptions): boolean {
  return (segment.nestedSubagents ?? []).some((nested) =>
    resolveSubagentOutcome(nested.item, options.turnOpen) === 'failed' || hasFailedDescendant(nested, options));
}

export function subagentBucket(segment: SubagentSegment, options: SubagentListOptions): SubagentBucket {
  const outcome = subagentTreeOutcome(segment, options);
  if (outcome === 'cancelled' || outcome === 'idle') return 'stopped';
  // A completed parent does not hide a failure below it.
  if (outcome === 'done' && hasFailedDescendant(segment, options)) return 'failed';
  return outcome;
}

/** The descendant that decides where a row stands, when it is not the row itself. */
export function subagentAttention(segment: SubagentSegment, options: SubagentListOptions): { segment: SubagentSegment; outcome: SubagentOutcome } | null {
  const own = resolveSubagentOutcome(segment.item, options.turnOpen);
  const bucket = subagentBucket(segment, options);
  if (own === bucket || (bucket !== 'action' && bucket !== 'running' && bucket !== 'failed')) return null;
  if (bucket === 'action' && subagentHasPendingBlockingCard(segment.children, options.pending)) return null;
  for (const nested of segment.nestedSubagents ?? []) {
    if (subagentBucket(nested, options) !== bucket) continue;
    return subagentAttention(nested, options) ?? { segment: nested, outcome: subagentTreeOutcome(nested, options) };
  }
  return null;
}

/** Text compared by what it says: case, spacing and closing punctuation aside. */
function plain(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\s.。!！?？;；:：,，…]+$/, '').trim().toLowerCase();
}

/**
 * What the subagent does now, or its result once it settled; '' when nothing readable is
 * known. `children` stands in for the segment's own when its history was loaded later.
 */
export function subagentCurrentAction(
  segment: SubagentSegment,
  options: SubagentListOptions & { title: string; children?: readonly AcpTimelineItem[] },
): string {
  const { item, dispatch } = segment;
  const outcome = resolveSubagentOutcome(item, options.turnOpen);
  const live = outcome === 'running' || outcome === 'action';
  let activeTool = '';
  let latestText = '';
  for (const child of options.children ?? segment.children) {
    if (child.kind === 'tool' && (child.status === 'in_progress' || child.status === 'pending')) {
      activeTool = readableText(child.title) || activeTool;
    } else if (child.kind === 'message' && child.role === 'agent') {
      latestText = readableText(child.text) || latestText;
    }
  }
  const candidates = [live ? activeTool : '', readableText(item.summary), latestText];
  const task = ownName(item.title) ? '' : taskSentence(segment);
  const titledByTask = !!task && (options.title === task || options.title.endsWith(` · ${task}`));
  // The task only stands in for a result that was never reported, not for an unreadable one,
  // and not when the title was taken from it.
  if (!item.summary?.trim() && !titledByTask) candidates.push(readableText(item.description), readableText(dispatch?.summary));
  // Only a repetition of the title is dropped; text that merely starts like it says more.
  const title = plain(options.title);
  return candidates.find((text) => text && plain(text) !== title) ?? '';
}

/* ---------- List ---------- */

/**
 * Orders the members of a parallel group: waiting for the user, failed, running, stopped,
 * then completed; arrival order within each. `hold` keeps rows where they were last shown;
 * a row that was not visible is never held out of sight once it needs the reader.
 */
export function buildSubagentList(
  subagents: readonly SubagentSegment[],
  options: SubagentListOptions,
  hold?: SubagentHold,
): SubagentList {
  const titles = subagentListTitles(subagents);
  const counts: SubagentCounts = { action: 0, failed: 0, running: 0, cancelled: 0, stopped: 0, done: 0 };
  const placeOf = (id: string, bucket: SubagentBucket): SubagentPlace => {
    if (!hold) return bucket;
    const shown = hold.places.get(id);
    if (!hold.frozen) return shown && shown !== 'done' && shown !== 'late' ? shown : bucket;
    if (!shown || (shown === 'done' && !hold.doneVisible && bucket !== 'done')) return 'late';
    return shown;
  };
  const rows = subagents.map((segment, index): SubagentRow => {
    const outcome = subagentTreeOutcome(segment, options);
    const bucket = subagentBucket(segment, options);
    counts[outcome === 'cancelled' ? 'cancelled' : bucket] += 1;
    return { segment, ordinal: index + 1, title: titles[index], outcome, bucket, place: placeOf(segment.id, bucket) };
  });
  const rank = (row: SubagentRow) => (row.place === 'late' ? 0 : BUCKET_RANK[row.place]);
  // Late rows keep the order they turned up in, so a further one never pushes them down.
  const lateIds = [...(hold?.places ?? [])].filter(([, place]) => place === 'late').map(([id]) => id);
  const arrival = (row: SubagentRow) => { const at = lateIds.indexOf(row.segment.id); return at < 0 ? lateIds.length : at; };
  return {
    active: rows
      .filter((row) => row.place !== 'done' && row.place !== 'late')
      .sort((a, b) => rank(a) - rank(b) || a.ordinal - b.ordinal),
    done: rows.filter((row) => row.place === 'done'),
    late: rows.filter((row) => row.place === 'late').sort((a, b) => arrival(a) - arrival(b) || a.ordinal - b.ordinal),
    counts,
  };
}
