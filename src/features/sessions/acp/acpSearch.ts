import type { AcpAccess, AcpElicitation, AcpRole, AcpSessionSnapshot, AcpTerminal, AcpTimelineItem, AcpToolCall } from '../../../types/acp';
import { buildSegments, groupIdByItem, segmentOptions } from './timelineModel.ts';
import { elicitationResolvedSummary, locationTarget, subagentSummaryView, terminalText, visibleControls, visibleMessageText } from './acpView.ts';

/** Safety ceiling so a 1-letter query in a massive log cannot stall the UI thread. */
const MAX_MATCHES = 10_000;

export type AcpFindMatch = {
  itemId: string;
  /** Zero-based occurrence index within `itemId`. */
  occurrence: number;
  /** The folded segment (startup, work process or tool group) that holds the item, if any. */
  groupId?: string;
};

export type TextMatchRun = {
  text: string;
  hit: boolean;
};

/**
 * Collect searchable text slices from a diff without double-counting unchanged
 * lines that appear in both `oldText` and `newText`, running in O(N) time.
 */
function diffSearchTexts(path: string, oldText: string | null, newText: string, includePath: boolean): string[] {
  const parts: string[] = [];
  if (includePath && path) parts.push(visibleControls(path));
  if (oldText == null) {
    if (newText) parts.push(visibleControls(newText));
    return parts;
  }
  if (oldText === newText) {
    if (newText) parts.push(visibleControls(newText));
    return parts;
  }
  const newCounts = new Map<string, number>();
  for (const line of newText.split('\n')) {
    newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
  }
  const removedOnly: string[] = [];
  for (const line of oldText.split('\n')) {
    const remaining = newCounts.get(line) ?? 0;
    if (remaining > 0) newCounts.set(line, remaining - 1);
    else removedOnly.push(line);
  }
  if (removedOnly.length) parts.push(visibleControls(removedOnly.join('\n')));
  if (newText) parts.push(visibleControls(newText));
  return parts;
}

export type SearchVisibilityContext = {
  live: boolean;
  pendingSet: ReadonlySet<string>;
  /** True when live userQuestion permissions & elicitations are rendered in AcpAskUserDock instead of inline. */
  dockedAskUser?: boolean;
};

function toolSearchTexts(
  call: AcpToolCall,
  terminalsById: ReadonlyMap<string, AcpTerminal>,
  visibility?: SearchVisibilityContext,
): string[] {
  const parts: string[] = [];
  const title = call.title || call.callId;
  if (title) parts.push(visibleControls(title));
  if (call.rawInput) parts.push(visibleControls(call.rawInput));
  if (call.output) parts.push(visibleControls(call.output.text));
  for (const piece of call.content ?? []) {
    switch (piece.type) {
      case 'text':
        if (piece.text) parts.push(visibleControls(piece.text));
        break;
      case 'diff':
        parts.push(...diffSearchTexts(piece.path, piece.oldText, piece.newText, true));
        break;
      case 'terminal': {
        // Without its record the card shows only whether output is expected, never
        // the terminal id, so there is nothing to find.
        const terminal = terminalsById.get(piece.terminalId);
        if (terminal) {
          if (terminal.command) parts.push(visibleControls(terminal.command));
          if (terminal.output) parts.push(terminalText(terminal.output));
        }
        break;
      }
      case 'image':
        if (piece.mimeType) parts.push(visibleControls(piece.mimeType));
        break;
      case 'session':
        if (piece.sessionId) parts.push(visibleControls(piece.sessionId));
        break;
    }
  }
  for (const location of call.locations ?? []) {
    const target = locationTarget(location.path, location.line);
    if (target) parts.push(visibleControls(target));
  }
  const permissionVisible = !!call.permission
    && (!visibility || (visibility.live && visibility.pendingSet.has(call.permission.requestId)))
    && !(visibility?.dockedAskUser && call.permission.userQuestion);
  if (permissionVisible) {
    for (const option of call.permission?.options ?? []) {
      if (option.name) parts.push(visibleControls(option.name));
    }
  }
  return parts;
}

function accessSearchTexts(access: AcpAccess): string[] {
  const parts: string[] = [];
  if (access.path) parts.push(visibleControls(access.path));
  if (access.detail) parts.push(visibleControls(access.detail));
  if (access.diff) {
    parts.push(...diffSearchTexts(access.diff.path, access.diff.oldText, access.diff.newText, access.diff.path !== access.path));
  }
  return parts;
}

function elicitationSearchTexts(item: AcpElicitation, visibility?: SearchVisibilityContext): string[] {
  const parts: string[] = [];
  if (item.decision !== 'pending' && item.mode !== 'url') {
    const summary = elicitationResolvedSummary(item);
    if (summary) parts.push(visibleControls(summary));
    return parts;
  }
  if (item.message) parts.push(visibleControls(item.message));
  const formVisible = item.decision === 'pending'
    && !!item.requestId
    && (!visibility || (visibility.live && visibility.pendingSet.has(item.requestId)))
    && !visibility?.dockedAskUser;
  if (formVisible) {
    const properties = item.requestedSchema?.properties ?? {};
    for (const [name, field] of Object.entries(properties)) {
      const label = field.title || name;
      if (label) parts.push(visibleControls(label));
      if (field.description) parts.push(visibleControls(field.description));
    }
  }
  return parts;
}

/** Extract all visible text slices of one timeline item in display order. */
export function extractItemSearchTexts(
  item: AcpTimelineItem,
  terminalsById: ReadonlyMap<string, AcpTerminal>,
  visibility?: SearchVisibilityContext,
): string[] {
  switch (item.kind) {
    case 'message': {
      const parts: string[] = [];
      const text = visibleMessageText(item);
      if (text) parts.push(visibleControls(text));
      // A picture shows as a thumbnail or a placeholder, never its label (a media
      // type), so only file names are there to find.
      for (const attachment of item.attachments ?? []) {
        if (attachment.type === 'file' && attachment.name) parts.push(visibleControls(attachment.name));
      }
      return parts;
    }
    case 'tool':
      return toolSearchTexts(item, terminalsById, visibility);
    case 'access':
      return accessSearchTexts(item);
    case 'notice':
      // A `trimmed` notice renders localized copy instead of raw `item.text`.
      if (item.code === 'trimmed') return [];
      return item.text ? [visibleControls(item.text)] : [];
    case 'subagent': {
      const parts: string[] = [];
      if (item.title) parts.push(visibleControls(item.title));
      else if (item.role) parts.push(visibleControls(item.role));
      if (item.description) parts.push(visibleControls(item.description));
      if (item.summary) {
        const summaryText = subagentSummaryView(item.summary).text || item.summary;
        parts.push(visibleControls(summaryText));
      }
      return parts;
    }
    case 'elicitation':
      return elicitationSearchTexts(item, visibility);
    case 'plan':
      // R4: Plans no longer render inline inside AcpTimeline or AcpSubagentCard
      // (main active plan lives at the fixed canvas anchor; child plans live in AcpSubagentInspector),
      // so timeline search skips plan items rather than emitting ghost hits on hidden markers.
      return [];
    case 'compaction':
      return item.summary ? [visibleControls(item.summary)] : [];
    case 'turn':
    default:
      return [];
  }
}

/**
 * Split visible text into safe plain-text runs with hit markers for React
 * rendering (never HTML interpolation).
 */
export function splitMatchRuns(text: string, query: string, caseSensitive = false): TextMatchRun[] {
  if (!text) return [];
  const trimmed = query.trim();
  if (!trimmed) return [{ text, hit: false }];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  if (!needle || haystack.length !== text.length) return [{ text, hit: false }];

  const runs: TextMatchRun[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index < 0) break;
    if (index > cursor) runs.push({ text: text.slice(cursor, index), hit: false });
    runs.push({ text: text.slice(index, index + needle.length), hit: true });
    cursor = index + needle.length;
  }
  if (!runs.length) return [{ text, hit: false }];
  if (cursor < text.length) runs.push({ text: text.slice(cursor), hit: false });
  return runs;
}

/** Missing ids were suppressed by the timeline (for instance, replayed
 * replies). A present id with no group is a standalone, navigable row. */
function searchableGroups(snapshot: AcpSessionSnapshot) {
  const segments = buildSegments(snapshot.timeline, { ...segmentOptions(snapshot), unifiedProcess: true });
  const groups: Map<string, string | undefined> = groupIdByItem(segments);
  for (const segment of segments) {
    if (segment.kind === 'item' || segment.kind === 'subagent') groups.set(segment.item.id, undefined);
  }
  return groups;
}

/**
 * Search visible ACP timeline content in arrival/render order.
 * Returns stable item ids, per-item occurrence indices, and the enclosing folded
 * segment (startup, work process, tool group) so the UI can open it on navigation.
 */
export function searchAcpTimeline(
  snapshot: AcpSessionSnapshot,
  query: string,
  caseSensitive = false,
  options?: { dockedAskUser?: boolean },
): AcpFindMatch[] {
  const trimmed = query.trim();
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  if (!needle) return [];

  const timeline = snapshot.timeline ?? [];
  if (!timeline.length) return [];

  const groupByItem = searchableGroups(snapshot);
  const terminalsById = new Map<string, AcpTerminal>();
  for (const terminal of snapshot.terminals ?? []) {
    terminalsById.set(terminal.terminalId, terminal);
  }

  const live = snapshot.state !== 'closed' && snapshot.state !== 'failed';
  const visibility: SearchVisibilityContext = {
    live,
    pendingSet: new Set(snapshot.pending ?? []),
    dockedAskUser: options?.dockedAskUser ?? false,
  };

  const matches: AcpFindMatch[] = [];
  for (const item of timeline) {
    if (!groupByItem.has(item.id)) continue;
    const texts = extractItemSearchTexts(item, terminalsById, visibility);
    if (!texts.length) continue;
    const groupId = groupByItem.get(item.id);
    let occurrence = 0;
    for (const raw of texts) {
      const haystack = caseSensitive ? raw : raw.toLowerCase();
      let start = 0;
      while (start <= haystack.length - needle.length) {
        const index = haystack.indexOf(needle, start);
        if (index < 0) break;
        matches.push(groupId ? { itemId: item.id, occurrence, groupId } : { itemId: item.id, occurrence });
        if (matches.length >= MAX_MATCHES) return matches;
        occurrence += 1;
        start = index + needle.length;
      }
    }
  }

  return matches;
}

export const DEFAULT_CROSS_SESSION_MAX_PER_SESSION = 25;
export const DEFAULT_CROSS_SESSION_MAX_TOTAL = 120;
export const DEFAULT_CROSS_SESSION_SNIPPET_RADIUS = 48;

const SECRET_PLACEHOLDER_RE = /\{\{cliora-secret:[0-9a-f-]+\}\}/gi;

export type OpenAcpSearchSessionInput = {
  sessionId: string;
  title: string;
  toolId: string;
  toolName: string;
  projectId: string | null;
  directory: string;
  snapshot: AcpSessionSnapshot;
  active?: boolean;
};

export type CrossSessionAcpMatch = {
  sessionId: string;
  title: string;
  toolId: string;
  toolName: string;
  projectId: string | null;
  directory: string;
  itemId: string;
  itemKind: AcpTimelineItem['kind'];
  itemRole?: AcpRole;
  occurrence: number;
  groupId?: string;
  /** Bounded single-line excerpt around the hit, preserving secret placeholders verbatim. */
  snippet: string;
  /** Start index of the matched query inside `snippet`. */
  matchStart: number;
  /** Length of the matched query inside `snippet`. */
  matchLength: number;
};

export type OpenAcpSearchSessionGroup = {
  sessionId: string;
  title: string;
  toolId: string;
  toolName: string;
  projectId: string | null;
  directory: string;
  active: boolean;
  totalMatches: number;
  truncated: boolean;
  matches: CrossSessionAcpMatch[];
};

export type OpenAcpSearchResult = {
  query: string;
  sessionCount: number;
  matchedSessionCount: number;
  totalMatches: number;
  shownMatches: number;
  truncated: boolean;
  groups: OpenAcpSearchSessionGroup[];
};

export type SearchOpenAcpSessionsOptions = {
  /** Maximum match snippets kept per session (default 25). */
  maxMatchesPerSession?: number;
  /** Maximum match snippets kept across all sessions (default 120). */
  maxTotalMatches?: number;
  /** Context characters kept before and after the hit (default 48). */
  snippetRadius?: number;
  /** Override docked AskUser visibility (defaults to live && not auth_required per session). */
  dockedAskUser?: boolean;
};

/**
 * Builds a bounded single-line context snippet around `[matchIndex, matchIndex + matchLength)`
 * without ever slicing through a `{{cliora-secret:<uuid>}}` placeholder.
 */
export function buildSearchSnippet(
  raw: string,
  matchIndex: number,
  matchLength: number,
  radius = DEFAULT_CROSS_SESSION_SNIPPET_RADIUS,
): { snippet: string; matchStart: number; matchLength: number } {
  // Replacing each control/newline char with one space keeps character offsets 1:1.
  const singleLine = raw.replace(/[\r\n\t]/g, ' ');
  const safeRadius = Math.max(8, Math.floor(radius));
  const clampedStart = Math.max(0, Math.min(matchIndex, singleLine.length));
  const clampedLen = Math.max(0, Math.min(matchLength, singleLine.length - clampedStart));

  let start = Math.max(0, clampedStart - safeRadius);
  let end = Math.min(singleLine.length, clampedStart + clampedLen + safeRadius);

  SECRET_PLACEHOLDER_RE.lastIndex = 0;
  let token: RegExpExecArray | null;
  while ((token = SECRET_PLACEHOLDER_RE.exec(singleLine)) !== null) {
    const tokenStart = token.index;
    const tokenEnd = tokenStart + token[0].length;
    if (tokenStart < start && tokenEnd > start) {
      start = tokenStart;
    }
    if (tokenStart < end && tokenEnd > end) {
      end = tokenEnd;
    }
    if (tokenStart >= end) break;
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < singleLine.length ? '…' : '';
  const snippet = `${prefix}${singleLine.slice(start, end)}${suffix}`;
  const matchStart = prefix.length + (clampedStart - start);

  return { snippet, matchStart, matchLength: clampedLen };
}

/**
 * Searches across all currently open in-memory ACP conversations using literal
 * substring matching (no regex compilation, zero secret expansion).
 * Returns grouped, bounded results with exact `itemId`, `occurrence`, and `groupId`
 * matching `searchAcpTimeline` so clicking a hit can jump straight to it.
 */
export function searchOpenAcpSessions(
  entries: readonly OpenAcpSearchSessionInput[],
  query: string,
  caseSensitive = false,
  options?: SearchOpenAcpSessionsOptions,
): OpenAcpSearchResult {
  const trimmed = query.trim();
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  const maxPerSession = Math.max(1, Math.floor(options?.maxMatchesPerSession ?? DEFAULT_CROSS_SESSION_MAX_PER_SESSION));
  const maxTotal = Math.max(1, Math.floor(options?.maxTotalMatches ?? DEFAULT_CROSS_SESSION_MAX_TOTAL));
  const snippetRadius = Math.max(8, Math.floor(options?.snippetRadius ?? DEFAULT_CROSS_SESSION_SNIPPET_RADIUS));

  if (!needle || !entries.length) {
    return {
      query: trimmed,
      sessionCount: entries.length,
      matchedSessionCount: 0,
      totalMatches: 0,
      shownMatches: 0,
      truncated: false,
      groups: [],
    };
  }

  // Keep the active conversation first while preserving caller order for the rest.
  const ordered = [
    ...entries.filter((entry) => entry.active),
    ...entries.filter((entry) => !entry.active),
  ];

  const groups: OpenAcpSearchSessionGroup[] = [];
  let totalMatches = 0;
  let shownMatches = 0;
  let truncated = false;

  for (const entry of ordered) {
    const timeline = entry.snapshot.timeline ?? [];
    if (!timeline.length) continue;

    const groupByItem = searchableGroups(entry.snapshot);
    const terminalsById = new Map<string, AcpTerminal>();
    for (const terminal of entry.snapshot.terminals ?? []) {
      terminalsById.set(terminal.terminalId, terminal);
    }

    const live = entry.snapshot.state !== 'closed' && entry.snapshot.state !== 'failed';
    const visibility: SearchVisibilityContext = {
      live,
      pendingSet: new Set(entry.snapshot.pending ?? []),
      dockedAskUser: options?.dockedAskUser ?? (live && entry.snapshot.state !== 'auth_required'),
    };

    const sessionMatches: CrossSessionAcpMatch[] = [];
    let sessionTotal = 0;
    let sessionTruncated = false;

    for (const item of timeline) {
      if (!groupByItem.has(item.id)) continue;
      const texts = extractItemSearchTexts(item, terminalsById, visibility);
      if (!texts.length) continue;
      const groupId = groupByItem.get(item.id);
      const itemRole = item.kind === 'message' ? item.role : undefined;
      let occurrence = 0;

      for (const raw of texts) {
        const lower = caseSensitive ? raw : raw.toLowerCase();
        // Guard against rare Unicode case folding changing string length.
        const sourceText = lower.length === raw.length ? raw : lower;
        let start = 0;
        while (start <= lower.length - needle.length) {
          const index = lower.indexOf(needle, start);
          if (index < 0) break;

          sessionTotal += 1;
          if (sessionMatches.length < maxPerSession && shownMatches < maxTotal) {
            const excerpt = buildSearchSnippet(sourceText, index, needle.length, snippetRadius);
            sessionMatches.push({
              sessionId: entry.sessionId,
              title: entry.title,
              toolId: entry.toolId,
              toolName: entry.toolName,
              projectId: entry.projectId,
              directory: entry.directory,
              itemId: item.id,
              itemKind: item.kind,
              ...(itemRole ? { itemRole } : {}),
              occurrence,
              ...(groupId ? { groupId } : {}),
              snippet: excerpt.snippet,
              matchStart: excerpt.matchStart,
              matchLength: excerpt.matchLength,
            });
            shownMatches += 1;
          } else {
            sessionTruncated = true;
            truncated = true;
          }

          occurrence += 1;
          start = index + needle.length;
          if (sessionTotal >= MAX_MATCHES) break;
        }
        if (sessionTotal >= MAX_MATCHES) break;
      }
      if (sessionTotal >= MAX_MATCHES) {
        sessionTruncated = true;
        truncated = true;
        break;
      }
    }

    if (sessionTotal > 0) {
      totalMatches += sessionTotal;
      groups.push({
        sessionId: entry.sessionId,
        title: entry.title,
        toolId: entry.toolId,
        toolName: entry.toolName,
        projectId: entry.projectId,
        directory: entry.directory,
        active: !!entry.active,
        totalMatches: sessionTotal,
        truncated: sessionTruncated,
        matches: sessionMatches,
      });
    }
  }

  return {
    query: trimmed,
    sessionCount: entries.length,
    matchedSessionCount: groups.length,
    totalMatches,
    shownMatches,
    truncated,
    groups,
  };
}
