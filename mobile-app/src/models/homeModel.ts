/**
 * What the home page, the search and the quota page show, without DOM or IPC.
 * Tested by tests/native/mobile-home-model.test.mjs.
 */

import { acpIsLive } from '../../../src/features/sessions/acpSession.ts';
import { promptName, railTaskTitle, sessionNames, type SessionNameInput } from '../../../src/features/sessions/railTitle.ts';
import type { AcpSessionSnapshot, UsageMetric, WorkbenchSession } from '../types/companion.ts';
import {
  classifyQuotaItem,
  classifyQuotaProgressTone,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  waitingForUser,
  type AdapterCatalogLookupInput,
  type AttentionGroup,
} from './companionModels.ts';

// ---------------------------------------------------------------------------
// The list of sessions
// ---------------------------------------------------------------------------

/** Why a session is in the first group. */
export type HomeNeed = 'approval' | 'answer' | 'auth' | 'failure';

export type HomeRow = {
  key: string;
  kind: 'acp' | 'pty';
  sessionId: string;
  /** Set on a session of another desktop, which opens after a switch. */
  otherHost: { hostId: string; hostName: string } | null;
  /** The computer, named only where sessions of several computers are listed. */
  hostLabel: string | null;
  toolId: string;
  /** Null when the session has no name of its own; the page then shows the CLI. */
  title: string | null;
  project: string;
  need: HomeNeed | null;
  /** Requests that wait, at least 1 for a row that needs the user. */
  count: number;
  attentionId: string | null;
  /**
   * A text read before either of these moved may be outdated. `seq` is the newest event known of a session on
   * this desktop; for another desktop it is unknown, and only `revision` counts what that desktop said.
   */
  revision: number;
  seq: number;
  running: boolean;
  ended: boolean;
  /** Something came after the last visit on this phone. */
  unread: boolean;
  /** Its completion and failure are not reported on this phone. */
  muted: boolean;
  /** What the last connection left behind: the computer is away. */
  offline: boolean;
  /** Milliseconds, or null when the desktop does not know. */
  time: number | null;
  /** The order in the list: `time`, or when this phone last saw the session move. */
  lastSeen: number;
};

export type HomeSecret = {
  key: string;
  aliases: string[];
  source: string;
  expiresAt: number | null;
  hostName: string | null;
};

export type HostAttention = {
  hostId: string;
  hostName: string;
  item: AttentionGroup;
  revision?: number;
  /** Ids and native ids of the sessions of that computer that are muted. */
  muted?: ReadonlySet<string>;
};

export type HomeList = {
  needsYou: HomeRow[];
  secrets: HomeSecret[];
  recent: HomeRow[];
  archived: HomeRow[];
};

export type NextPendingTarget = {
  row: HomeRow;
  /** Number of actionable pending sessions remaining (excluding the current session). */
  remainingCount: number;
};

const ACTIONABLE_PENDING_NEEDS: ReadonlySet<HomeNeed> = new Set(['approval', 'answer', 'auth']);

function isActionablePendingRow(row: HomeRow): boolean {
  return Boolean(row.sessionId) && row.need !== null && ACTIONABLE_PENDING_NEEDS.has(row.need);
}

/**
 * Picks the next actionable pending session for continuous cross-session / cross-host approval flow (R5).
 *
 * - Strictly operates on `needsYou` (desktop-only Prompt Secrets live in `secrets` and are never targets).
 * - Excludes non-interactive failures (`need === 'failure'`) and the currently open session.
 * - Prioritizes other pending sessions on the active computer before other connected computers, with
 *   deterministic tie-breaking by `row.key`.
 */
export function findNextPendingRow(
  needsYou: readonly HomeRow[],
  activeHostId: string | null | undefined,
  currentSessionId: string | null | undefined,
): NextPendingTarget | null {
  const activeHost = (activeHostId ?? '').trim();
  const currentSession = (currentSessionId ?? '').trim();

  const candidates = needsYou.filter((row) => {
    if (!isActionablePendingRow(row)) return false;
    if (!currentSession) return true;
    const rowHost = row.otherHost ? row.otherHost.hostId.trim() : activeHost;
    if (row.sessionId === currentSession && rowHost === activeHost) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  const isOtherHost = (row: HomeRow) =>
    Boolean(row.otherHost && (!activeHost || row.otherHost.hostId.trim() !== activeHost));

  const sorted = [...candidates].sort(
    (a, b) =>
      Number(isOtherHost(a)) - Number(isOtherHost(b))
      || a.key.localeCompare(b.key),
  );

  return {
    row: sorted[0],
    remainingCount: sorted.length,
  };
}

type HomeListInput = {
  sessions: readonly AcpSessionSnapshot[];
  terminals: readonly WorkbenchSession[];
  adapterCatalog?: AdapterCatalogLookupInput;
  /** A cached or paged tail does not necessarily contain the first question. */
  hasBeginning?: (id: string) => boolean;
  /** Grouped items of the active desktop; empty while it is offline. */
  attention: readonly AttentionGroup[];
  otherHosts: readonly HostAttention[];
  /** False while the desktop is offline: what it waited for may be long settled. */
  live: boolean;
  /** When this phone last saw a session move, for sessions without a time of their own. */
  activity?: Readonly<Record<string, number>>;
  versions?: Readonly<Record<string, number>>;
  /** Moves when the active desktop reports other waiting requests than before. */
  revision?: number;
  /** `acp|<session>` and `pty|<session>` of what has not been read. */
  unread?: ReadonlySet<string>;
  /** Ids and native ids of the muted sessions. */
  muted?: ReadonlySet<string>;
};

/** Another computer in the list of all computers. */
export type OtherHostInput = Omit<HomeListInput, 'otherHosts'> & { hostId: string; hostName: string };

const NEED_ORDER: Record<HomeNeed, number> = { approval: 0, answer: 0, auth: 0, failure: 1 };

function sessionKey(kind: 'acp' | 'pty', sessionId: string, hostId?: string): string {
  return `${hostId ?? ''}|${kind}|${sessionId}`;
}

function titlesFor({ sessions, terminals, adapterCatalog, hasBeginning }: HomeListInput) {
  const inputs: SessionNameInput[] = [];
  for (const session of sessions) {
    const toolName = formatToolDisplayName(session.toolId, adapterCatalog) || session.toolId;
    const title = railTaskTitle(session.info?.title || '', toolName, [session.directory]);
    const first = !title && !session.customTitle && hasBeginning?.(session.id)
      ? session.timeline.find(item => item.kind === 'message' && item.role === 'user' && !item.subagent) : undefined;
    inputs.push({
      id: sessionKey('acp', session.id),
      group: session.directory,
      toolName,
      custom: session.customTitle ?? undefined,
      titles: [title, first?.kind === 'message' ? promptName(first.text) : ''],
      marks: [formatShortSessionId(session.id)],
    });
  }
  for (const session of terminals) {
    const started = session.startedAt;
    const mark = formatShortSessionId(session.remoteSessionId || session.id);
    inputs.push({
      id: sessionKey('pty', session.id),
      group: session.directory,
      toolName: formatToolDisplayName(session.toolId, adapterCatalog) || session.toolId,
      titles: [],
      marks: !started || session.remoteSessionId ? [mark] : [
        new Date(started).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }), mark,
      ],
    });
  }
  return sessionNames(inputs);
}

/** Only the active computer can supply the title of the session in the detail pane. */
export function homeSessionTitle(list: HomeList, kind: HomeRow['kind'], id: string) {
  const key = sessionKey(kind, id);
  for (const rows of [list.needsYou, list.recent, list.archived]) {
    const row = rows.find(item => item.key === key);
    if (row) return row.title;
  }
  return null;
}

function needOf(item: AttentionGroup): HomeNeed | null {
  // A later desktop may send a kind that this version does not know.
  return item.kind !== 'secret_desktop_only' && item.kind in NEED_ORDER ? item.kind : null;
}

/** A failed turn never hides a request of the same session. */
function strongest(items: readonly AttentionGroup[]): AttentionGroup | null {
  return items.find((item) => item.kind !== 'failure') ?? items[0] ?? null;
}

function toSecret(item: AttentionGroup, hostName: string | null, prefix: string): HomeSecret {
  return {
    key: `${prefix}|${item.item_id}`,
    aliases: item.secret_aliases ?? [],
    source: item.title,
    expiresAt: item.expires_at ?? null,
    hostName,
  };
}

function rowFromAttention(
  item: AttentionGroup, other: HostAttention | null, revision: number, muted?: ReadonlySet<string>,
): HomeRow | null {
  const need = needOf(item);
  if (!need || !item.session_id) return null;
  const kind = item.session_kind === 'pty' ? 'pty' : 'acp';
  return {
    key: sessionKey(kind, item.session_id, other?.hostId),
    kind,
    sessionId: item.session_id,
    otherHost: other && { hostId: other.hostId, hostName: other.hostName },
    toolId: item.tool_id ?? '',
    title: kind === 'pty' ? null : item.title || null,
    project: item.project_name ?? '',
    need,
    count: Math.max(1, item.pending_count),
    attentionId: item.item_id,
    revision,
    seq: 0,
    running: false,
    ended: false,
    unread: false,
    muted: muted?.has(item.session_id) ?? false,
    offline: false,
    hostLabel: null,
    time: null,
    lastSeen: 0,
  };
}

function groupBySession(items: readonly AttentionGroup[]): Map<string, AttentionGroup[]> {
  const groups = new Map<string, AttentionGroup[]>();
  for (const item of items) {
    if (!item.session_id || item.kind === 'secret_desktop_only') continue;
    const key = sessionKey(item.session_kind === 'pty' ? 'pty' : 'acp', item.session_id);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

const rank = (row: HomeRow) => (row.running ? 0 : row.ended ? 2 : 1);
const byActivity = (a: HomeRow, b: HomeRow) =>
  rank(a) - rank(b) || b.lastSeen - a.lastSeen || a.key.localeCompare(b.key);
const byNeed = (a: HomeRow, b: HomeRow) =>
  NEED_ORDER[a.need!] - NEED_ORDER[b.need!]
  || Number(Boolean(a.otherHost)) - Number(Boolean(b.otherHost))
  || a.key.localeCompare(b.key);

/**
 * One list without repeats: what needs the user first (requests before failures, this desktop before the
 * others), then everything else by last activity. The order depends on nothing but the arguments.
 */
export function buildHomeList(input: HomeListInput): HomeList {
  const { sessions, terminals, attention, otherHosts, live, activity = {}, versions = {}, revision = 0, unread, muted } = input;
  const names = titlesFor(input);
  const items = groupBySession(attention);
  const rows: HomeRow[] = [];
  const archived: HomeRow[] = [];

  for (const session of sessions) {
    const key = sessionKey('acp', session.id);
    const item = strongest(items.get(key) ?? []);
    items.delete(key);
    const waits = live && waitingForUser(session);
    const failed = live && item?.kind === 'failure';
    let need: HomeNeed | null = null;
    if (live && session.state === 'auth_required') need = 'auth';
    else if (item && !failed) need = needOf(item);
    else if (waits) need = 'approval';
    else if (failed && !session.archived) need = 'failure';
    const project = extractDirectoryBasename(session.directory, '');
    const parsed = session.info?.updatedAt ? Date.parse(session.info.updatedAt) : NaN;
    const count = Math.max(1, session.pending?.length ?? 0, item?.pending_count ?? 0);
    const time = Number.isFinite(parsed) ? parsed : null;
    const row: HomeRow = {
      key,
      kind: 'acp',
      sessionId: session.id,
      otherHost: null,
      toolId: session.toolId,
      title: names.get(key) ?? null,
      project,
      need,
      count,
      attentionId: item?.item_id ?? null,
      revision,
      seq: versions[session.id] ?? session.seq,
      running: live && (session.state === 'running' || session.state === 'starting'),
      ended: !acpIsLive(session),
      unread: unread?.has(`acp|${session.id}`) ?? false,
      muted: Boolean(muted && (muted.has(session.id) || (session.nativeSessionId && muted.has(session.nativeSessionId)))),
      offline: !live,
      hostLabel: null,
      time,
      lastSeen: time ?? activity[session.id] ?? 0,
    };
    if (session.archived && !need) archived.push(row);
    else rows.push(row);
  }

  for (const terminal of terminals) {
    const key = sessionKey('pty', terminal.id);
    const item = strongest(items.get(key) ?? []);
    items.delete(key);
    rows.push({
      key,
      kind: 'pty',
      sessionId: terminal.id,
      otherHost: null,
      toolId: terminal.toolId,
      title: names.get(key) ?? null,
      project: extractDirectoryBasename(terminal.directory, formatShortSessionId(terminal.id)),
      need: item ? needOf(item) : null,
      count: Math.max(1, item?.pending_count ?? 0),
      attentionId: item?.item_id ?? null,
      revision,
      seq: 0,
      running: false,
      ended: !terminal.running,
      unread: unread?.has(`pty|${terminal.id}`) ?? false,
      muted: muted?.has(terminal.id) ?? false,
      offline: !live,
      hostLabel: null,
      time: terminal.startedAt || null,
      lastSeen: terminal.startedAt || activity[terminal.id] || 0,
    });
  }

  // A request can arrive before the session is in the list.
  for (const rest of items.values()) {
    const item = strongest(rest);
    const row = item && rowFromAttention(item, null, revision, muted);
    if (row) rows.push(row);
  }

  const others = new Map<string, HomeRow>();
  for (const entry of otherHosts) {
    const row = rowFromAttention(entry.item, entry, entry.revision ?? 0, entry.muted);
    if (!row) continue;
    const known = others.get(row.key);
    if (!known || (known.need === 'failure' && row.need !== 'failure')) others.set(row.key, row);
  }

  return {
    needsYou: [...rows.filter((row) => row.need), ...others.values()].sort(byNeed),
    secrets: [
      ...attention.filter((item) => item.kind === 'secret_desktop_only').map((item) => toSecret(item, null, '')),
      ...otherHosts.filter((entry) => entry.item.kind === 'secret_desktop_only')
        .map((entry) => toSecret(entry.item, entry.hostName, entry.hostId)),
    ],
    recent: rows.filter((row) => !row.need).sort(byActivity),
    archived: archived.sort(byActivity),
  };
}

/**
 * The sessions of several computers in one list, each with the name of its computer. Every computer is built on
 * its own, so equal session ids never meet. `active` is null while the computer in use is not to be shown.
 */
export function buildAllHostsList(
  active: { hostName: string; input: HomeListInput } | null,
  others: readonly OtherHostInput[],
): HomeList {
  const lists: HomeList[] = [];
  if (active) {
    const list = buildHomeList(active.input);
    const label = (row: HomeRow): HomeRow => ({ ...row, hostLabel: row.otherHost?.hostName ?? active.hostName });
    lists.push({
      needsYou: list.needsYou.map(label),
      secrets: list.secrets.map((secret) => ({ ...secret, hostName: secret.hostName ?? active.hostName })),
      recent: list.recent.map(label),
      archived: list.archived.map(label),
    });
  }
  for (const { hostId, hostName, ...input } of others) {
    const list = buildHomeList({ ...input, otherHosts: [] });
    // `seq` stays unknown for another computer: only `revision` tells when a text read there is outdated.
    const place = (row: HomeRow): HomeRow => ({
      ...row, key: hostId + row.key, otherHost: { hostId, hostName }, hostLabel: hostName, seq: 0,
    });
    lists.push({
      needsYou: list.needsYou.map(place),
      secrets: list.secrets.map((secret) => ({ ...secret, key: hostId + secret.key, hostName })),
      recent: list.recent.map(place),
      archived: list.archived.map(place),
    });
  }
  return {
    needsYou: lists.flatMap((list) => list.needsYou).sort(byNeed),
    secrets: lists.flatMap((list) => list.secrets),
    recent: lists.flatMap((list) => list.recent).sort(byActivity),
    archived: lists.flatMap((list) => list.archived).sort(byActivity),
  };
}

const firstLine = (text: string | null | undefined) =>
  (text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';

function commandOf(rawInput: string | null | undefined): string {
  if (!rawInput) return '';
  try {
    const command = (JSON.parse(rawInput) as { command?: unknown }).command;
    return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : '';
  } catch {
    return '';
  }
}

/** The command, file or question the first waiting request is about; null when the snapshot lacks it. */
export function pendingDetail(snapshot: Pick<AcpSessionSnapshot, 'pending' | 'timeline'>): string | null {
  for (const requestId of snapshot.pending ?? []) {
    for (const item of snapshot.timeline ?? []) {
      if (item.kind === 'tool' && item.permission?.requestId === requestId) {
        const { userQuestion, description, subject } = item.permission;
        const text = userQuestion
          ? firstLine(description) || firstLine(item.title)
          : firstLine(subject) || firstLine(commandOf(item.rawInput)) || firstLine(item.title) || firstLine(description);
        return text || null;
      }
      if (item.kind === 'access' && item.requestId === requestId) return item.path || firstLine(item.detail) || null;
      if (item.kind === 'elicitation' && item.requestId === requestId) return firstLine(item.message) || null;
    }
  }
  return null;
}

/** Matches a row of the list against the words typed into the search. */
export function matchesRow(row: HomeRow, query: string, toolName: string): boolean {
  const text = `${row.title ?? ''} ${row.project} ${toolName} ${row.toolId} ${row.hostLabel ?? ''}`.toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** Today a clock time, yesterday a word, then a date. */
export function formatListTime(
  ms: number | null | undefined,
  nowMs: number,
  locale: string,
  yesterday: string,
): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const now = new Date(nowMs);
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  const tag = locale === 'zh' ? 'zh-CN' : 'en-US';
  if (days <= 0) return date.toLocaleTimeString(tag, { hour: '2-digit', minute: '2-digit', hour12: false });
  if (days === 1) return yesterday;
  return date.toLocaleDateString(tag, date.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------

type QuotaItem = {
  name: string;
  queryId?: string | null;
  toolId?: string | null;
  supported?: boolean;
  status?: string | null;
  reason?: string | null;
  cache?: {
    success?: { result?: { metrics?: UsageMetric[] } } | null;
    errors?: Array<{ message?: string }>;
  } | null;
};

export type QuotaRow<T> = {
  key: string;
  item: T;
  metrics: UsageMetric[];
  /** The limit that runs out first. */
  tightest: UsageMetric | null;
  usedPercent: number | null;
  tone: 'ok' | 'warning' | 'danger';
  error: string | null;
  status: ReturnType<typeof classifyQuotaItem>['status'];
};

export function metricUsedPercent(metric: UsageMetric): number | null {
  if (metric.unlimited) return null;
  const { sourcePercent, total, used, remaining } = metric;
  const percent = sourcePercent != null ? sourcePercent
    : total != null && total > 0 && used != null ? (used / total) * 100
      : total != null && total > 0 && remaining != null ? ((total - remaining) / total) * 100
        : null;
  return percent == null || !Number.isFinite(percent) ? null : Math.max(0, Math.min(100, percent));
}

/** Failed queries and limits that run out come first; CLIs without a quota are only named. */
export function buildQuotaList<T extends QuotaItem>(items: readonly T[]) {
  const attention: QuotaRow<T>[] = [];
  const rest: QuotaRow<T>[] = [];
  const unsupported: string[] = [];
  items.forEach((item, index) => {
    const { status, errorMessages } = classifyQuotaItem(item);
    if (status === 'unsupported') {
      unsupported.push(item.name);
      return;
    }
    const metrics = item.cache?.success?.result?.metrics ?? [];
    let tightest: UsageMetric | null = null;
    let usedPercent: number | null = null;
    for (const metric of metrics) {
      const percent = metricUsedPercent(metric);
      if (!tightest || (percent ?? -1) > (usedPercent ?? -1)) {
        tightest = metric;
        usedPercent = percent;
      }
    }
    const row: QuotaRow<T> = {
      key: item.queryId || item.toolId || `${item.name}-${index}`,
      item,
      metrics,
      tightest,
      usedPercent,
      tone: classifyQuotaProgressTone(usedPercent),
      error: status === 'error' ? errorMessages.join(' · ') : null,
      status,
    };
    (row.error || row.tone !== 'ok' ? attention : rest).push(row);
  });
  const urgency = (row: QuotaRow<T>) => (row.error ? 101 : row.usedPercent ?? 0);
  attention.sort((a, b) => urgency(b) - urgency(a));
  return { attention, rest, unsupported };
}
