import type {
  AcpBackgroundItem,
  AcpPlanEntry,
  AcpSessionSnapshot,
  AcpSubagent,
  AcpTerminal,
  AcpTimelineItem,
} from '../../../types/acp';
import { previewText, subagentSummaryView } from './acpView.ts';
import {
  extractChangedFiles,
  summarizeChangedFiles,
  type ChangedFileEntry,
  type ChangedFilesSummary,
} from './changedFilesModel.ts';
import { buildSegments, segmentOptions } from './timelineModel.ts';
import {
  extractTurnOutline,
  latestTurnTimelineSlice,
  type TurnOutlineItem,
} from './turnOutlineModel.ts';

export type InspectorSectionId = 'plan' | 'files' | 'background' | 'subagents' | 'turns';
export type InspectorTabId = 'changes' | 'activity';

/** Maps legacy/fine-grained Inspector sections or tab IDs to one of the two top-level drawer tabs. */
export function inspectorSectionToTab(section?: InspectorSectionId | InspectorTabId | null): InspectorTabId {
  if (section === 'files' || section === 'changes') return 'changes';
  return 'activity';
}

/**
 * Resolves whether the Inspector drawer or focused Diff review is currently open.
 * By design the right-hand drawer stays collapsed by default (including multi-turn Q&A)
 * and only opens when explicitly toggled/opened by the user or while reviewing a Diff.
 */
export function resolveInspectorOpen(
  explicitPref: boolean | null | undefined,
  diffOpen: boolean,
): boolean {
  return diffOpen || explicitPref === true;
}

/**
 * Returns true when an active Diff review state has no remaining files to display and
 * is not waiting on an initial Git worktree fetch, so stale `diffState` is cleared
 * instead of lingering as a zombie trigger for later turns.
 */
export function shouldClearStaleDiff(options: {
  hasDiff: boolean;
  scope: 'turn' | 'all' | 'worktree' | null | undefined;
  resolvedFilesCount: number;
  worktreeLoading: boolean;
  worktreeLoaded: boolean;
}): boolean {
  if (!options.hasDiff || options.resolvedFilesCount > 0) return false;
  if (options.scope === 'worktree' && options.worktreeLoading && !options.worktreeLoaded) return false;
  return true;
}

export type InspectorPlanGroup = {
  id: string;
  planId: string;
  /** Timeline item id for v2 plans (enables locating the plan in the timeline); null for v1. */
  itemId: string | null;
  entries: AcpPlanEntry[];
  done: number;
  total: number;
  /** 0..100 integer percentage. */
  progress: number;
  finished: boolean;
  currentStep: string | null;
  markdown: string | null;
};

export type InspectorPlanSection = {
  source: 'v2' | 'v1' | 'none';
  plans: InspectorPlanGroup[];
  totalSteps: number;
  completedSteps: number;
  progress: number;
  finished: boolean;
  activePlan: InspectorPlanGroup | null;
};

export type InspectorChangedFilesSection = {
  all: ChangedFileEntry[];
  currentTurn: ChangedFileEntry[];
  allSummary: ChangedFilesSummary;
  currentTurnSummary: ChangedFilesSummary;
  currentTurnId: string | null;
  /** True when the current turn subset differs from the full session file list. */
  hasDistinctTurnScope: boolean;
};

export type InspectorStopTarget =
  | { kind: 'killTerminal'; terminalId: string }
  | { kind: 'cancelWorkItem'; workKind: 'tool' | 'terminal' | 'session'; target: string; subagent: string | null };

export type InspectorBackgroundTask = {
  id: string;
  kind: AcpBackgroundItem['kind'];
  title: string;
  rawState: string;
  running: boolean;
  terminal: AcpTerminal | null;
  timelineItemId: string | null;
  stopTarget: InspectorStopTarget | null;
  item: AcpBackgroundItem;
};

export type InspectorSubagentStatus = 'running' | 'action' | 'done' | 'failed' | 'idle';

export type InspectorSubagentSummary = {
  id: string;
  sessionId: string;
  title: string;
  description: string;
  status: InspectorSubagentStatus;
  rawState: string | null;
  stopReason: string | null;
  livePreview: string;
  stepCount: number;
  changedFilesCount: number;
  tokensUsed: number;
  canCancel: boolean;
  turnId: string;
};

export type InspectorModel = {
  plan: InspectorPlanSection;
  files: InspectorChangedFilesSection;
  background: InspectorBackgroundTask[];
  subagents: InspectorSubagentSummary[];
  turns: TurnOutlineItem[];
  hasContent: boolean;
  counts: {
    planSteps: number;
    planDone: number;
    files: number;
    background: number;
    subagents: number;
    activeSubagents: number;
    turns: number;
  };
};

export type InspectorExtractOptions = {
  /** Whether the conversation session is still live; background tasks only surface while live. */
  live?: boolean;
  /** Background task IDs explicitly dismissed by the user in this session. */
  dismissedBackgroundIds?: ReadonlySet<string>;
};

export const INSPECTOR_OVERVIEW_DEFAULT_WIDTH = 320;
export const INSPECTOR_OVERVIEW_MIN_WIDTH = 260;
export const INSPECTOR_OVERVIEW_MAX_WIDTH = 440;
export const INSPECTOR_DIFF_DEFAULT_WIDTH = 560;
export const INSPECTOR_DIFF_MIN_WIDTH = 420;
export const INSPECTOR_DIFF_MAX_RATIO = 0.68;
export const INSPECTOR_DIFF_TARGET_RATIO = 0.54;

const TERMINAL_BG_STATES = new Set([
  'completed',
  'complete',
  'done',
  'exited',
  'stopped',
  'cancelled',
  'canceled',
  'failed',
  'error',
  'idle',
  'released',
  'finished',
  'closed',
]);

export function isTerminalBackgroundState(state: string): boolean {
  return TERMINAL_BG_STATES.has(state.trim().toLowerCase());
}

function buildPlanGroup(
  id: string,
  planId: string,
  itemId: string | null,
  entries: AcpPlanEntry[],
  markdown: string | null,
): InspectorPlanGroup {
  const total = entries.length;
  const done = entries.filter((entry) => entry.status === 'completed').length;
  const progress = total > 0 ? Math.round((done / total) * 100) : 0;
  const finished = total > 0 && done === total;
  const current = entries.find((entry) => entry.status === 'in_progress') ?? null;
  return {
    id,
    planId,
    itemId,
    entries,
    done,
    total,
    progress,
    finished,
    currentStep: current?.content ?? null,
    markdown,
  };
}

/**
 * Extracts plans compatibly across ACP v2 (`snapshot.plans`) and v1 (`snapshot.plan`).
 * When v2 plans exist, returns every non-empty plan in arrival order and points `activePlan`
 * at the latest unfinished plan (or the most recent plan if all are done).
 */
export function extractInspectorPlan(
  snapshot: Pick<AcpSessionSnapshot, 'plans' | 'plan'>,
): InspectorPlanSection {
  const v2Plans = (snapshot.plans ?? []).filter(
    (plan) => (plan.entries?.length ?? 0) > 0 || Boolean(plan.markdown?.trim()),
  );

  if (v2Plans.length > 0) {
    const groups = v2Plans.map((plan) => buildPlanGroup(
      plan.id,
      plan.planId,
      plan.id,
      plan.entries ?? [],
      plan.markdown ?? null,
    ));
    let totalSteps = 0;
    let completedSteps = 0;
    for (const group of groups) {
      totalSteps += group.total;
      completedSteps += group.done;
    }
    const activePlan = [...groups].reverse().find((group) => !group.finished)
      ?? groups[groups.length - 1]
      ?? null;
    return {
      source: 'v2',
      plans: groups,
      totalSteps,
      completedSteps,
      progress: totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0,
      finished: totalSteps > 0 && completedSteps === totalSteps,
      activePlan,
    };
  }

  const v1Entries = snapshot.plan ?? [];
  if (v1Entries.length > 0) {
    const group = buildPlanGroup('v1-plan', '', null, v1Entries, null);
    return {
      source: 'v1',
      plans: [group],
      totalSteps: group.total,
      completedSteps: group.done,
      progress: group.progress,
      finished: group.finished,
      activePlan: group,
    };
  }

  return {
    source: 'none',
    plans: [],
    totalSteps: 0,
    completedSteps: 0,
    progress: 0,
    finished: false,
    activePlan: null,
  };
}

/**
 * Resolves live background tasks reported on `snapshot.background`, cross-referencing
 * `snapshot.terminals` and `snapshot.timeline` so raw `exec-*` / `term-*` IDs show readable
 * commands/titles, live output terminals, locate targets, and safe stop capabilities.
 */
export function extractInspectorBackgroundTasks(
  snapshot: Pick<AcpSessionSnapshot, 'background' | 'terminals' | 'timeline' | 'state'>,
  options: InspectorExtractOptions = {},
): InspectorBackgroundTask[] {
  const live = options.live ?? (snapshot.state !== 'closed' && snapshot.state !== 'failed');
  if (!live || !snapshot.background?.known) return [];
  const rawItems = snapshot.background.items ?? [];
  if (!rawItems.length) return [];

  const dismissed = options.dismissedBackgroundIds;
  const terminals = snapshot.terminals ?? [];
  const timeline = snapshot.timeline ?? [];

  const tasks: InspectorBackgroundTask[] = [];

  for (const item of rawItems) {
    if (dismissed?.has(item.id) || isTerminalBackgroundState(item.state)) continue;
    const terminal = terminals.find((entry) => entry.terminalId === item.id) ?? null;
    if (terminal && (terminal.exitStatus || terminal.released)) continue;

    let tool: Extract<AcpTimelineItem, { kind: 'tool' }> | null = null;
    let subagent: Extract<AcpTimelineItem, { kind: 'subagent' }> | null = null;
    for (const entry of timeline) {
      if (entry.kind === 'tool' && (
        entry.callId === item.id
        || (entry.content ?? []).some((block) => block.type === 'terminal' && block.terminalId === item.id)
      )) {
        tool = entry;
      } else if (entry.kind === 'subagent' && (entry.sessionId === item.id || (item.session && entry.sessionId === item.session))) {
        subagent = entry;
      }
    }

    if (tool && (tool.status === 'completed' || tool.status === 'failed' || tool.status === 'cancelled')) continue;
    if (subagent && (subagent.state === 'idle' || subagent.state === 'cancelled' || subagent.state === 'failed' || subagent.state === 'completed')) continue;

    const inferredKind: AcpBackgroundItem['kind'] = item.kind !== 'other'
      ? item.kind
      : terminal || item.id.startsWith('exec-') || item.id.startsWith('term-')
        ? 'terminal'
        : subagent
          ? 'session'
          : tool
            ? (tool.toolKind === 'execute' ? 'terminal' : 'tool')
            : 'other';

    const title = item.title
      || terminal?.command
      || tool?.title
      || subagent?.title
      || item.id;
    const rawState = item.state || (terminal ? 'running' : tool?.status || subagent?.state || '');
    const normalized = rawState.trim().toLowerCase();
    const running = !normalized || normalized === 'running' || normalized === 'in_progress';
    const timelineItemId = tool?.id ?? subagent?.id ?? null;

    let stopTarget: InspectorStopTarget | null = null;
    if (terminal && !terminal.agentOwned) {
      stopTarget = { kind: 'killTerminal', terminalId: terminal.terminalId };
    } else if (terminal && terminal.agentOwned && terminal.cancel) {
      stopTarget = { kind: 'cancelWorkItem', workKind: 'terminal', target: terminal.terminalId, subagent: null };
    } else if (tool && (tool.capabilities ?? []).includes('cancel')) {
      stopTarget = { kind: 'cancelWorkItem', workKind: 'tool', target: tool.callId, subagent: tool.subagent };
    } else if (subagent && (subagent.capabilities ?? []).includes('cancel')) {
      stopTarget = { kind: 'cancelWorkItem', workKind: 'session', target: subagent.sessionId, subagent: null };
    }

    tasks.push({
      id: item.id,
      kind: inferredKind,
      title,
      rawState,
      running,
      terminal,
      timelineItemId,
      stopTarget,
      item,
    });
  }

  return tasks;
}

/**
 * Extracts live summaries of every announced subagent in `snapshot.timeline`, aggregating
 * each child session's steps, active tool, changed files, tokens, and visual status.
 */
export function extractInspectorSubagents(
  timeline: readonly AcpTimelineItem[],
): InspectorSubagentSummary[] {
  const subagents: Array<AcpSubagent & { kind: 'subagent' }> = [];
  const childrenBySession = new Map<string, AcpTimelineItem[]>();

  for (const item of timeline) {
    if (item.kind === 'subagent') {
      subagents.push(item);
      if (!childrenBySession.has(item.sessionId)) childrenBySession.set(item.sessionId, []);
    } else if ('subagent' in item && item.subagent) {
      const bucket = childrenBySession.get(item.subagent);
      if (bucket) bucket.push(item);
      else childrenBySession.set(item.subagent, [item]);
    }
  }

  return subagents.map((item) => {
    const children = childrenBySession.get(item.sessionId) ?? [];
    const summaryView = subagentSummaryView(item.summary);
    const settled = item.state !== 'running' && item.state !== 'requires_action';
    const isFailed = item.state === 'failed'
      || item.stopReason === 'failed'
      || (settled && summaryView.status === 'failed');
    const isDone = !isFailed && (
      item.state === 'completed'
      || (item.state === 'idle' && item.stopReason === 'end_turn')
      || (settled && summaryView.status === 'completed')
    );
    const running = !isFailed && item.state === 'running';
    const needsAction = !isFailed && item.state === 'requires_action';
    const status: InspectorSubagentStatus = isFailed
      ? 'failed'
      : running
        ? 'running'
        : needsAction
          ? 'action'
          : isDone
            ? 'done'
            : 'idle';

    let stepCount = 0;
    let activeToolTitle = '';
    let latestChildText = '';
    for (const child of children) {
      if (child.kind === 'tool') {
        stepCount += 1;
        if (child.status === 'in_progress' || child.status === 'pending') {
          activeToolTitle = child.title || child.callId;
        }
      } else if (child.kind === 'message') {
        if (child.role === 'thought') stepCount += 1;
        if (child.role === 'agent' && child.text.trim()) {
          latestChildText = previewText(child.text);
        }
      }
    }

    const changedFiles = extractChangedFiles(children);
    const livePreview = activeToolTitle
      || summaryView.text
      || latestChildText
      || (item.description ? previewText(item.description) : '');

    return {
      id: item.id,
      sessionId: item.sessionId,
      title: item.title ?? '',
      description: item.description ? previewText(item.description) : '',
      status,
      rawState: item.state ?? null,
      stopReason: item.stopReason ?? null,
      livePreview,
      stepCount,
      changedFilesCount: changedFiles.length,
      tokensUsed: item.usage?.used ?? 0,
      canCancel: (item.capabilities ?? []).includes('cancel'),
      turnId: item.turnId,
    };
  });
}

/**
 * Builds the Changed Files section from already-aggregated file lists.
 * The Inspector passes the incremental session-wide list and the latest turn's
 * list, so a streamed text chunk never re-aggregates the whole timeline.
 */
export function buildInspectorChangedFiles(
  all: ChangedFileEntry[],
  currentTurn: ChangedFileEntry[],
  currentTurnId: string | null,
): InspectorChangedFilesSection {
  const allSummary = summarizeChangedFiles(all);
  const currentTurnSummary = summarizeChangedFiles(currentTurn);
  const hasDistinctTurnScope = currentTurn.length > 0 && (
    currentTurn.length !== all.length
    || currentTurnSummary.added !== allSummary.added
    || currentTurnSummary.removed !== allSummary.removed
  );
  return {
    all,
    currentTurn,
    allSummary,
    currentTurnSummary,
    currentTurnId,
    hasDistinctTurnScope,
  };
}

/**
 * Extracts session-wide and latest-turn changed files for the Inspector's Changed Files section.
 * `precomputedAll` is the caller's already-aggregated session-wide list (the Inspector
 * keeps one incrementally), so the timeline is not walked a second time.
 */
export function extractInspectorChangedFiles(
  timeline: readonly AcpTimelineItem[],
  precomputedAll?: ChangedFileEntry[],
): InspectorChangedFilesSection {
  const all = precomputedAll ?? extractChangedFiles(timeline);
  const latestTurn = latestTurnTimelineSlice(timeline);
  const currentTurn = latestTurn.items.length > 0 ? extractChangedFiles(latestTurn.items) : [];
  return buildInspectorChangedFiles(all, currentTurn, latestTurn.turnId);
}

/**
 * Aggregates all Inspector sections (Plan, Changed Files, Background Tasks,
 * Subagents, Turn Outline) plus engineering-artifact summary counts.
 * `precomputedFiles` is the caller's already-built Changed Files section; without it
 * the section is extracted from the timeline.
 */
export function buildInspectorModel(
  snapshot: Pick<
    AcpSessionSnapshot,
    'timeline' | 'plans' | 'plan' | 'background' | 'terminals' | 'state' | 'pending' | 'lastTurnReason'
  >,
  options: InspectorExtractOptions = {},
  precomputedFiles?: InspectorChangedFilesSection,
): InspectorModel {
  const timeline = snapshot.timeline ?? [];
  const plan = extractInspectorPlan(snapshot);
  const files = precomputedFiles ?? extractInspectorChangedFiles(timeline);
  const background = extractInspectorBackgroundTasks(snapshot, options);
  const subagents = extractInspectorSubagents(timeline);
  const turns = extractTurnOutline(snapshot);
  const activeSubagents = subagents.filter((item) => item.status === 'running' || item.status === 'action').length;

  const hasContent = plan.plans.length > 0
    || files.all.length > 0
    || background.length > 0
    || subagents.length > 0;

  return {
    plan,
    files,
    background,
    subagents,
    turns,
    hasContent,
    counts: {
      planSteps: plan.totalSteps,
      planDone: plan.completedSteps,
      files: files.all.length,
      background: background.length,
      subagents: subagents.length,
      activeSubagents,
      turns: turns.length,
    },
  };
}

/**
 * Picks the most relevant initial tab when opening the 2-Tab Inspector drawer
 * without an explicit section request.
 */
export function defaultInspectorTab(
  model: Pick<InspectorModel, 'counts' | 'plan'>,
  options: { worktreeFilesCount?: number; commentsCount?: number } = {},
): InspectorTabId {
  const hasChanges = model.counts.files > 0
    || (options.worktreeFilesCount ?? 0) > 0
    || (options.commentsCount ?? 0) > 0;
  if (hasChanges) return 'changes';
  const hasActivity = model.plan.plans.length > 0
    || model.counts.planSteps > 0
    || model.counts.background > 0
    || model.counts.subagents > 0
    || model.counts.turns > 0;
  if (hasActivity) return 'activity';
  return 'changes';
}

/**
 * Fast engineering-artifact predicate: returns true when the conversation has any active
 * or recorded engineering artifacts (Plan, Changed Files, live Background Tasks, or Subagents).
 * Plain multi-turn Q&A never triggers this predicate, and the Inspector remains collapsed by
 * default regardless until explicitly opened by the user.
 */
export function inspectorHasContent(
  snapshot: Pick<
    AcpSessionSnapshot,
    'timeline' | 'plans' | 'plan' | 'background' | 'terminals' | 'state' | 'pending' | 'lastTurnReason'
  >,
  options: InspectorExtractOptions = {},
): boolean {
  if ((snapshot.plans ?? []).some((plan) => (plan.entries?.length ?? 0) > 0 || Boolean(plan.markdown?.trim()))) {
    return true;
  }
  if ((snapshot.plan ?? []).length > 0) return true;
  if (extractInspectorBackgroundTasks(snapshot, options).length > 0) return true;

  const timeline = snapshot.timeline ?? [];
  for (const item of timeline) {
    if (item.kind === 'subagent') return true;
    if (item.kind === 'tool') {
      if ((item.content ?? []).some((piece) => piece.type === 'diff' && Boolean(piece.path))) return true;
      if ((item.toolKind === 'edit' || item.toolKind === 'delete' || item.toolKind === 'move')
        && (item.locations ?? []).some((loc) => Boolean(loc.path))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Live-resolves the file list for the Inspector's embedded Diff mode so newly edited files
 * during an active turn appear immediately without stale snapshots.
 * - `scope === 'all'` always reads the live session-wide changed files.
 * - `scope === 'turn'` with a `segmentId` live-resolves that process or subagent segment from
 *   the timeline, falling back to `diffState.files` only when that segment has no live match.
 * - `scope === 'turn'` without a `segmentId` always reads the live current-turn changed files.
 */
export function resolveInspectorDiffFiles(
  snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'state' | 'pending'>,
  filesSection: InspectorChangedFilesSection,
  diffState: {
    scope: 'turn' | 'all';
    segmentId?: string | null;
    files?: readonly ChangedFileEntry[];
  } | null | undefined,
): readonly ChangedFileEntry[] {
  if (!diffState) return [];
  if (diffState.scope === 'all') return filesSection.all;
  if (diffState.segmentId) {
    const segments = buildSegments(snapshot.timeline ?? [], segmentOptions(snapshot));
    for (const segment of segments) {
      if (segment.kind === 'process' && segment.id === diffState.segmentId) {
        const liveFiles = extractChangedFiles(segment.items);
        if (liveFiles.length > 0) return liveFiles;
      }
      if (segment.kind === 'subagent' && (segment.id === diffState.segmentId || `subagent:${segment.id}` === diffState.segmentId)) {
        const liveFiles = extractChangedFiles(segment.children);
        if (liveFiles.length > 0) return liveFiles;
      }
    }
    if (diffState.files && diffState.files.length > 0) return diffState.files;
  }
  if (filesSection.currentTurn.length > 0) return filesSection.currentTurn;
  if (diffState.files && diffState.files.length > 0) return diffState.files;
  return filesSection.all;
}

/** Default width for the right-hand Inspector in overview vs embedded Diff mode. */
export function defaultInspectorWidth(mode: 'overview' | 'diff', containerWidth: number): number {
  if (mode === 'overview') {
    if (containerWidth > 0 && containerWidth < 960) return INSPECTOR_OVERVIEW_MIN_WIDTH;
    return INSPECTOR_OVERVIEW_DEFAULT_WIDTH;
  }
  if (containerWidth <= 0) return INSPECTOR_DIFF_DEFAULT_WIDTH;
  const target = Math.round(containerWidth * INSPECTOR_DIFF_TARGET_RATIO);
  return clampInspectorWidth(Math.max(520, target), 'diff', containerWidth);
}

/** Clamps a user-dragged or mode-transition width to comfortable bounds for the container. */
export function clampInspectorWidth(
  width: number,
  mode: 'overview' | 'diff',
  containerWidth: number,
): number {
  const safeWidth = Number.isFinite(width) ? Math.round(width) : INSPECTOR_OVERVIEW_DEFAULT_WIDTH;
  if (mode === 'overview') {
    const maxFromContainer = containerWidth > 0
      ? Math.max(INSPECTOR_OVERVIEW_MIN_WIDTH, Math.round(containerWidth * 0.44))
      : INSPECTOR_OVERVIEW_MAX_WIDTH;
    const upper = Math.min(INSPECTOR_OVERVIEW_MAX_WIDTH, maxFromContainer);
    return Math.max(INSPECTOR_OVERVIEW_MIN_WIDTH, Math.min(upper, safeWidth));
  }
  const maxFromContainer = containerWidth > 0
    ? Math.max(INSPECTOR_DIFF_MIN_WIDTH, Math.round(containerWidth * INSPECTOR_DIFF_MAX_RATIO))
    : 860;
  return Math.max(INSPECTOR_DIFF_MIN_WIDTH, Math.min(maxFromContainer, safeWidth));
}
