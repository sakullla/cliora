import type { AcpSessionSnapshot } from '../../types/acp';
import { hasAcpChat, type AdapterDescriptor } from '../../types/native.ts';
import type {
  CreateTeamInput,
  CreateTeamMemberInput,
  CreateTeamTaskInput,
  MemberLaunchMode,
  OrchestrationMode,
  SkipTaskMode,
  TaskStatus,
  TeamDetail,
  TeamLimits,
  TeamMemberRecord,
  TeamRecord,
  TeamStatus,
  TeamTaskRecord,
  TeamTokenUsage,
  TeamUpdate,
} from '../../types/team';
import type { SessionsRead } from '../sessions/compare/compareWorkspaceModel';

export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_MAX_AUTO_ROUNDS = 6;
export const DEFAULT_MAX_GATE_RETRIES = 2;
export const MAX_MAILBOX_BYTES = 8192;

export const ORCHESTRATION_MODES: readonly OrchestrationMode[] = ['auto', 'semi_auto', 'manual'];
export const SKIP_TASK_MODES: readonly SkipTaskMode[] = ['bypass', 'cascade_cancel'];

export const TASK_STATUS_ORDER: readonly TaskStatus[] = [
  'waiting_human',
  'verifying',
  'in_progress',
  'ready',
  'blocked',
  'pending',
  'paused',
  'failed',
  'completed',
  'cancelled',
];

export type TeamRolePresetId = 'planner' | 'worker' | 'reviewer' | 'researcher' | 'frontend' | 'backend' | 'custom';
export type TeamRoleId = Exclude<TeamRolePresetId, 'custom'>;
export const TEAM_ROLES: readonly TeamRoleId[] = ['planner', 'worker', 'reviewer', 'researcher', 'frontend', 'backend'];

/** Role names and instructions in the language of the interface. A saved team keeps the text it was made with. */
export type RoleText = (role: TeamRoleId) => { name: string; prompt: string };

/** The names of the built-in roles in every language, and those that teams were saved with before. */
const ROLE_NAMES: Readonly<Record<string, TeamRoleId>> = {
  'planner / lead': 'planner', planner: 'planner', lead: 'planner', planning: 'planner', 规划: 'planner',
  worker: 'worker', implementation: 'worker', 实现: 'worker',
  reviewer: 'reviewer', review: 'reviewer', 复核: 'reviewer',
  research: 'researcher', 调研: 'researcher',
  frontend: 'frontend', 前端: 'frontend',
  backend: 'backend', 后端: 'backend',
};

export type TeamComboId = 'pair' | 'review' | 'research' | 'split';
/** The first member leads. */
export const TEAM_COMBOS: ReadonlyArray<{ id: TeamComboId; roles: readonly TeamRoleId[] }> = [
  { id: 'pair', roles: ['worker', 'reviewer'] },
  { id: 'review', roles: ['planner', 'worker', 'reviewer'] },
  { id: 'research', roles: ['planner', 'researcher', 'researcher'] },
  { id: 'split', roles: ['planner', 'frontend', 'backend'] },
];

let draftMemberSeq = 1;

/** Generates a unique draft member ID accepted by Rust `CreateTeamMemberInput.id` so Reviewer gates can reference draft members before submit. */
export function createDraftMemberId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `member-${Date.now()}-${draftMemberSeq++}`;
}

/** Infers the matching built-in role preset for a member role label. */
export function inferRolePresetId(role?: string | null): TeamRolePresetId {
  const name = (role ?? '').trim().toLowerCase();
  // A role can be any word, also one that every object has.
  return Object.hasOwn(ROLE_NAMES, name) ? ROLE_NAMES[name] : 'custom';
}

export type TeamDraftValidationIssue =
  | { kind: 'empty_name' }
  | { kind: 'empty_workspace' | 'missing_goal' | 'team_size' }
  | { kind: 'no_members' }
  | { kind: 'no_lead' }
  | { kind: 'missing_member_tool'; index: number }
  | { kind: 'missing_member_name'; index: number }
  | { kind: 'member_size'; index: number }
  | { kind: 'invalid_guardrail'; field: keyof TeamLimits | 'maxGateRetries' }
  | { kind: TaskIssue; index: number }
  | { kind: 'task_cycle'; cycle: string[] };

export type TeamCoordinationSummary = {
  autoWakeCount: number;
  mailboxCount: number;
  retryCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  costBudgetUsd: number | null;
  budgetRatio: number | null;
  budgetExceeded: boolean;
  totalTasks: number;
  completedTasks: number;
  progressPct: number;
  activeTasks: number;
  waitingHumanTasks: number;
  pausedTasks: number;
  activeLeases: number;
  allTasksCompleted: boolean;
  interruptedMembers: number;
};

/** Returns true for teams that are still live or waiting on human action. */
export function isTeamActive(team: Pick<TeamRecord, 'status'>): boolean {
  return team.status === 'active' || team.status === 'paused' || team.status === 'waiting_human';
}

/** Returns true when a team status allows resuming or dispatching work. */
export function isTeamTerminal(status: TeamStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'disbanded';
}

/** Reads the team's orchestration mode from `config.orchestrationMode`, defaulting to `'auto'`. */
export function teamOrchestrationMode(
  team: Pick<TeamRecord, 'config'> | null | undefined,
): OrchestrationMode {
  const mode = team?.config?.orchestrationMode;
  return mode === 'semi_auto' || mode === 'manual' || mode === 'auto' ? mode : 'auto';
}

/** Authoritative check for whether an active/paused team was interrupted by an app restart and is awaiting one-click recovery. */
export function isTeamRestartInterrupted(
  team: Pick<TeamRecord, 'status' | 'config'> | null | undefined,
): boolean {
  if (!team || isTeamTerminal(team.status)) return false;
  return team.config?.preRestartActive === true;
}

/** True when a member persisted either a native CLI session id or a prior Cliora session id. */
export function hasMemberResumeAnchor(
  member: Pick<TeamMemberRecord, 'nativeSessionId' | 'lastSessionId'>,
): boolean {
  return Boolean(member.nativeSessionId?.trim() || member.lastSessionId?.trim());
}

/** True when a member has a persisted native session id eligible for native session resume. */
export function canMemberResumeNative(
  member: Pick<TeamMemberRecord, 'nativeSessionId'>,
): boolean {
  return Boolean(member.nativeSessionId?.trim());
}

/**
 * Distinguishes a restart-interrupted member ("已中断 · 可续接") from a brand-new never-launched member ("未启动").
 */
export function isMemberInterruptedResumable(
  member: Pick<TeamMemberRecord, 'status' | 'sessionId' | 'lastSessionId' | 'nativeSessionId'>,
  teamInterrupted = false,
): boolean {
  if (member.sessionId) return false;
  return member.status === 'paused' && (teamInterrupted || hasMemberResumeAnchor(member));
}

export type MemberDisplayState =
  | 'busy'
  | 'waiting_approval'
  | 'idle'
  | 'interrupted_resumable'
  | 'paused'
  | 'failed'
  | 'stopped'
  | 'not_started'
  | 'unknown';

export type MemberPresenceInput = {
  member: Pick<TeamMemberRecord, 'status' | 'sessionId' | 'lastSessionId' | 'nativeSessionId'>;
  /** True when `team.config.preRestartActive === true`. */
  teamInterrupted?: boolean;
  /** Live workbench session matching `member.sessionId`, `null` when confirmed absent, `undefined` when not supplied. */
  session?: { running?: boolean } | null;
  /** Whether the workbench session list has answered. Protects against false `stopped`/`not_started` states. */
  sessionsRead?: SessionsRead;
  /** Live ACP snapshot for `member.sessionId`, if subscribed. */
  snapshot?: Pick<AcpSessionSnapshot, 'state' | 'pending'> | null;
};

/**
 * Computes the user-facing runtime state of one team member from DB state, live workbench sessions,
 * `sessionsRead` readiness, and live ACP snapshots.
 */
export function resolveMemberDisplayState({
  member,
  teamInterrupted = false,
  session,
  sessionsRead = 'known',
  snapshot,
}: MemberPresenceInput): MemberDisplayState {
  if (member.sessionId) {
    if (snapshot) {
      if (snapshot.state === 'waiting_permission' || snapshot.pending.length > 0 || snapshot.state === 'auth_required') {
        return 'waiting_approval';
      }
      if (snapshot.state === 'running' || snapshot.state === 'starting' || snapshot.state === 'stopping') {
        return 'busy';
      }
      if (snapshot.state === 'failed') return 'failed';
      if (snapshot.state === 'closed') return 'stopped';
      return 'idle';
    }
    if (session) {
      if (member.status === 'waiting_approval') return 'waiting_approval';
      if (member.status === 'busy') return 'busy';
      if (session.running === false) return 'stopped';
      return 'idle';
    }
    // Session list is still loading or failed: never claim the member is stopped or not started.
    if (sessionsRead !== 'known') return 'unknown';
    if (member.status === 'waiting_approval') return 'waiting_approval';
    if (member.status === 'busy') return 'busy';
    if (member.status === 'failed') return 'failed';
    if (member.status === 'paused') return 'paused';
    if (member.status === 'stopped' || session === null) return 'stopped';
    return 'idle';
  }

  if (isMemberInterruptedResumable(member, teamInterrupted)) return 'interrupted_resumable';
  if (member.status === 'failed') return 'failed';
  if (member.status === 'paused') return 'paused';
  if (member.status === 'stopped') return 'stopped';
  return 'not_started';
}

export type MemberModelSupport = {
  supported: boolean;
  reason: 'acp_initial_setting' | 'adapter_flag' | 'terminal_unsupported';
};

/** Checks whether a member's chosen CLI + launch mode honors `member.model` on startup (R5). */
export function memberSupportsModelOverride(
  tool: Pick<AdapterDescriptor, 'projectModelOverride'> | null | undefined,
  launchMode: MemberLaunchMode = 'acp',
): MemberModelSupport {
  if (launchMode === 'acp') {
    return { supported: true, reason: 'acp_initial_setting' };
  }
  if (tool?.projectModelOverride === true) {
    return { supported: true, reason: 'adapter_flag' };
  }
  return { supported: false, reason: 'terminal_unsupported' };
}

/** Partitions teams into active vs archived (completed/failed/disbanded), newest updated first. */
export function partitionTeamsByLifecycle<T extends Pick<TeamRecord, 'status' | 'updatedAt'>>(
  teams: readonly T[],
): { active: T[]; archived: T[] } {
  const active: T[] = [];
  const archived: T[] = [];
  for (const team of teams) {
    if (isTeamTerminal(team.status)) archived.push(team);
    else active.push(team);
  }
  const byRecent = (a: T, b: T) => b.updatedAt - a.updatedAt;
  active.sort(byRecent);
  archived.sort(byRecent);
  return { active, archived };
}

/**
 * Detects a dependency cycle across task drafts or records using DFS.
 * Returns the cycle key sequence if a cycle exists, or null when acyclic.
 */
export function detectTaskCycle(
  nodes: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>,
): string[] | null {
  const adjacency = new Map<string, readonly string[]>();
  for (const node of nodes) {
    if (node.key) adjacency.set(node.key, node.dependsOn ?? []);
  }
  // A deep chain must not exhaust the webview's call stack. Keep each
  // active node's position for cycle reporting and mark finished nodes -1.
  const position = new Map<string, number>();
  const path: { key: string; edges: readonly string[]; next: number }[] = [];
  function enter(key: string, edges: readonly string[]) {
    position.set(key, path.length);
    path.push({ key, edges, next: 0 });
  }
  for (const [key, edges] of adjacency) {
    if (position.has(key)) continue;
    enter(key, edges);
    while (path.length) {
      const last = path[path.length - 1];
      if (last.next >= last.edges.length) {
        position.set(last.key, -1);
        path.pop();
        continue;
      }
      const dep = last.edges[last.next++];
      const earlier = position.get(dep);
      if (earlier === -1) continue;
      if (earlier !== undefined) return [...path.slice(earlier).map((entry) => entry.key), dep];
      const children = adjacency.get(dep);
      if (children) enter(dep, children);
    }
  }
  return null;
}

export type TaskIssue = 'missing_task_title' | 'invalid_task_size' | 'invalid_task_paths'
  | 'missing_reviewer_member' | 'invalid_gate_command' | 'invalid_assignee';

export function taskIssue(task: CreateTeamTaskInput, members: readonly CreateTeamMemberInput[]): TaskIssue | null {
  if (!task.title.trim()) return 'missing_task_title';
  if (utf8ByteLength(task.title.trim()) > 240 || utf8ByteLength(task.goal?.trim() ?? '') > 4096
      || (task.acceptanceCriteria?.length ?? 0) > 32
      || task.acceptanceCriteria?.some((c) => utf8ByteLength(c) > 512)) return 'invalid_task_size';
  if ((task.ownedPaths?.length ?? 0) > 64) return 'invalid_task_paths';
  let total = 0;
  for (const raw of task.ownedPaths ?? []) {
    const path = raw.trim();
    const parts = path.split(/[/\\]/).map((part) => part.trim()).filter((part) => part && part !== '.');
    const bytes = utf8ByteLength(path);
    total += bytes;
    if (/^[/\\]|[\0\r\n]/.test(path) || /^[A-Za-z]:/.test(parts[0] ?? '') || parts.includes('..')
      || bytes > 4096 || total > 65536) return 'invalid_task_paths';
  }
  const gate = task.verificationGate;
  if (gate?.kind === 'reviewer' && utf8ByteLength(gate.instructions?.trim() ?? '') > 4096) return 'invalid_task_size';
  if (task.assignedMemberId && !members.some((member) => member.id === task.assignedMemberId)) return 'invalid_assignee';
  if (gate?.kind === 'command' && !gate.command.trim()) return 'invalid_gate_command';
  if (gate?.kind === 'reviewer' && (!gate.reviewerMemberId?.trim() || members.length < 2
      || gate.reviewerMemberId === task.assignedMemberId
      || !members.some((member) => member.id === gate.reviewerMemberId))) return 'missing_reviewer_member';
  return null;
}

export function invalidTeamLimit(input: Partial<Record<keyof TeamLimits | 'maxGateRetries', number | null>>) {
  const bounds = {
    maxConcurrency: [1, 32],
    maxAutoRounds: [1, 100],
    maxGateRetries: [0, 20],
    maxTotalWakes: [1, 4294967295],
    stalledTaskMinutes: [1, 1440],
  };
  for (const key of Object.keys(bounds) as Array<keyof typeof bounds>) {
    const value = input[key];
    if (value != null && (!Number.isInteger(value) || value < bounds[key][0] || value > bounds[key][1])) return key;
  }
  if (input.costBudgetUsd != null && (!Number.isFinite(input.costBudgetUsd) || input.costBudgetUsd <= 0)) return 'costBudgetUsd';
  return null;
}

/** Validates a team creation draft before submitting to the Rust coordinator. */
export function validateTeamDraft(input: CreateTeamInput): TeamDraftValidationIssue[] {
  const issues: TeamDraftValidationIssue[] = [];
  if (!input.name.trim()) issues.push({ kind: 'empty_name' });
  if (!input.workspaceDir?.trim()) issues.push({ kind: 'empty_workspace' });
  if (!input.goal?.trim() && !input.tasks?.length) issues.push({ kind: 'missing_goal' });
  if (utf8ByteLength(input.name.trim()) > 200 || utf8ByteLength(input.goal?.trim() ?? '') > 4096) {
    issues.push({ kind: 'team_size' });
  }
  const members = input.members ?? [];
  if (members.length === 0) {
    issues.push({ kind: 'no_members' });
  } else {
    if (members.filter((m) => m.isLead).length !== 1) issues.push({ kind: 'no_lead' });
    members.forEach((member, index) => {
      if (!member.name.trim()) issues.push({ kind: 'missing_member_name', index });
      if (!member.toolId.trim()) issues.push({ kind: 'missing_member_tool', index });
      if (utf8ByteLength(member.name.trim()) > 120 || utf8ByteLength(member.role?.trim() ?? '') > 64
          || utf8ByteLength(member.rolePrompt?.trim() ?? '') > 4096) issues.push({ kind: 'member_size', index });
    });
  }
  const invalidLimit = invalidTeamLimit({
    ...input, maxTotalWakes: input.config?.maxTotalWakes,
  });
  if (invalidLimit) issues.push({ kind: 'invalid_guardrail', field: invalidLimit });
  const tasks = input.tasks ?? [];
  tasks.forEach((task, index) => {
    const kind = taskIssue(task, members);
    if (kind) issues.push({ kind, index });
  });
  const cycle = detectTaskCycle(
    tasks.map((task, idx) => ({
      key: task.clientKey?.trim() || `task-${idx + 1}`,
      dependsOn: task.dependsOn ?? [],
    })),
  );
  if (cycle) issues.push({ kind: 'task_cycle', cycle });
  return issues;
}

/** Sorts and filters tasks for display. */
export function filterAndSortTeamTasks(
  tasks: readonly TeamTaskRecord[],
  options: { status?: TaskStatus | 'all'; memberId?: string | 'all'; query?: string } = {},
): TeamTaskRecord[] {
  const rank = new Map<TaskStatus, number>(TASK_STATUS_ORDER.map((status, idx) => [status, idx]));
  const needle = (options.query ?? '').trim().toLowerCase();
  return tasks
    .filter((task) => {
      if (options.status && options.status !== 'all' && task.status !== options.status) return false;
      if (options.memberId && options.memberId !== 'all') {
        if (task.assignedMemberId !== options.memberId && task.claimedByMemberId !== options.memberId) return false;
      }
      if (needle) {
        const hay = `${task.title} ${task.goal} ${task.ownedPaths.join(' ')}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const ra = rank.get(a.status) ?? 99;
      const rb = rank.get(b.status) ?? 99;
      if (ra !== rb) return ra - rb;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.createdAt - b.createdAt;
    });
}

/** Computes coordination overhead and progress indicators for the team workspace. */
export function computeCoordinationOverhead(detail: Pick<TeamDetail, 'team' | 'metrics'>): TeamCoordinationSummary {
  const { team, metrics } = detail;
  const budget = team.costBudgetUsd != null && team.costBudgetUsd > 0 ? team.costBudgetUsd : null;
  const cost = metrics.estimatedCostUsd ?? team.estimatedCostUsd ?? 0;
  const budgetRatio = budget ? cost / budget : null;
  const totalTasks = metrics.totalTasks;
  const completedTasks = metrics.completedTasks;
  const progressPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
  const allTasksCompleted = metrics.allTasksCompleted
    ?? (totalTasks > 0 && completedTasks > 0 && completedTasks + (metrics.cancelledTasks ?? 0) === totalTasks);
  return {
    autoWakeCount: metrics.autoWakeCount,
    mailboxCount: metrics.mailboxCount,
    retryCount: metrics.retryCount,
    totalTokens: metrics.totalTokens,
    estimatedCostUsd: cost,
    costBudgetUsd: budget,
    budgetRatio,
    budgetExceeded: budget !== null && cost >= budget,
    totalTasks,
    completedTasks,
    progressPct,
    activeTasks: metrics.activeTasks,
    waitingHumanTasks: metrics.waitingHumanTasks,
    pausedTasks: metrics.pausedTasks ?? 0,
    activeLeases: metrics.activeLeases,
    allTasksCompleted,
    interruptedMembers: metrics.interruptedMembers ?? 0,
  };
}

type TeamTool = Pick<AdapterDescriptor, 'id' | 'name' | 'launchForm' | 'acp' | 'launch'>;

/**
 * The CLIs a suggestion takes, the preferred one first. A member in a conversation receives its tasks
 * and messages; one in a terminal has to fetch them, so terminals are only taken when nothing else is there.
 */
export function suggestedTools<T extends TeamTool>(tools: readonly T[], preferredToolId?: string | null): T[] {
  const launchable = tools.filter(isTeamTool);
  const conversations = launchable.filter(hasAcpChat);
  const pool = conversations.length ? conversations : launchable;
  return [...pool.filter((tool) => tool.id === preferredToolId), ...pool.filter((tool) => tool.id !== preferredToolId)];
}

/** The CLIs a suggestion may take: those found on this computer. When none is, it takes what is enabled. */
export function installedTools<T extends TeamTool>(tools: readonly T[], missing: ReadonlySet<string>): readonly T[] {
  const found = tools.filter((tool) => !missing.has(tool.id));
  return found.some(isTeamTool) ? found : tools;
}

/** How a new member of this CLI starts: the way it can be reached, with the profile that asks. */
export function memberStart(tool: Pick<AdapterDescriptor, 'acp'> | null | undefined): Required<Pick<CreateTeamMemberInput, 'launchMode' | 'permissionProfile'>> {
  return hasAcpChat(tool)
    ? { launchMode: 'acp', permissionProfile: 'workspace_safe' }
    : { launchMode: 'terminal', permissionProfile: 'manual' };
}

/** Fills a combination with different CLIs as far as there are any, from what each of them can do (no CLI ids). */
export function suggestTeamMembers(combo: TeamComboId, tools: readonly TeamTool[], { preferredToolId, ids, text, worktrees = true }: {
  preferredToolId?: string | null;
  ids?: readonly string[];
  text: RoleText;
  /** False where no worktree can be made. */
  worktrees?: boolean;
}): CreateTeamMemberInput[] {
  const pool = suggestedTools(tools, preferredToolId);
  if (!pool.length) return [];
  const { roles } = TEAM_COMBOS.find((item) => item.id === combo) ?? TEAM_COMBOS[0];
  return roles.map((role, index) => {
    const tool = pool[index % pool.length];
    const { name, prompt } = text(role);
    const same = roles.filter((item) => item === role).length > 1;
    const writes = role === 'worker' || role === 'frontend' || role === 'backend';
    return {
      id: ids?.[index], name: same ? `${name} ${roles.slice(0, index + 1).filter((item) => item === role).length}` : name,
      role: name, rolePrompt: prompt, isLead: index === 0, toolId: tool.id, model: '',
      ...memberStart(tool), sharedDirectory: !writes || !worktrees,
    };
  });
}

export function isTeamTool(tool: Pick<AdapterDescriptor, 'launchForm' | 'launch'>): boolean {
  return tool.launchForm === 'terminal' && tool.launch?.state !== 'unsupported' && tool.launch?.state !== 'planned';
}

/** Helper to parse newline/comma-separated ownedPaths or acceptance criteria cleanly. */
export function splitMultilineList(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Measures UTF-8 byte length for Mailbox 8 KiB budget validation. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type TeamTaskDraft = CreateTeamTaskInput & { clientKey: string };

function maxReported(a?: number | null, b?: number | null) {
  if (a == null || b == null) return b ?? a;
  return Math.max(a, b);
}

export function mergeTokenUsage(a: TeamTokenUsage, b: TeamTokenUsage): TeamTokenUsage {
  return {
    tokensUsed: Math.max(a.tokensUsed, b.tokensUsed),
    reportedInputTokens: maxReported(a.reportedInputTokens, b.reportedInputTokens),
    reportedOutputTokens: maxReported(a.reportedOutputTokens, b.reportedOutputTokens),
    reportedTurns: Math.max(a.reportedTurns ?? 0, b.reportedTurns ?? 0),
  };
}

/** Absolute member counters can arrive out of order or during a board read. */
export function mergeTeamUsage<T extends Pick<TeamDetail, 'team' | 'members' | 'metrics'>>(
  detail: T,
  updates: Iterable<NonNullable<TeamUpdate['usage']>>,
): T {
  let totalTokens = detail.metrics.totalTokens;
  let estimatedCostUsd = detail.metrics.estimatedCostUsd;
  let members = detail.members;
  for (const update of updates) {
    const index = members.findIndex((member) => member.id === update.memberId);
    if (index < 0) continue;
    const member = members[index];
    const tokens = mergeTokenUsage(member, update);
    const cost = Math.max(member.estimatedCostUsd, update.estimatedCostUsd);
    estimatedCostUsd = Math.max(estimatedCostUsd, update.teamCostUsd ?? 0);
    if (tokens.tokensUsed === member.tokensUsed && cost === member.estimatedCostUsd
      && tokens.reportedInputTokens === member.reportedInputTokens
      && tokens.reportedOutputTokens === member.reportedOutputTokens
      && tokens.reportedTurns === (member.reportedTurns ?? 0)) continue;
    totalTokens += tokens.tokensUsed - member.tokensUsed;
    if (members === detail.members) members = [...members];
    members[index] = { ...member, ...tokens, estimatedCostUsd: cost };
  }
  if (members === detail.members && estimatedCostUsd === detail.metrics.estimatedCostUsd) return detail;
  return {
    ...detail, members,
    team: { ...detail.team, estimatedCostUsd },
    metrics: { ...detail.metrics, totalTokens, estimatedCostUsd },
  };
}

export function formatReportedUsd(usd: number) {
  if (!Number.isFinite(usd) || usd <= 0) return '—';
  if (usd < 0.000001) return '<$0.000001';
  return '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

/** A limit is near when at most this share of it is left. */
const NEAR_LIMIT_SHARE = .2;

type LimitState = 'reached' | 'near' | null;
export type TeamLimitUse = { state: LimitState; left: number };

/** Something must have been used, and more than is left: one wake of one or two is not near the end yet. */
function limitUse(used: number, cap: number | null | undefined, least: number): TeamLimitUse | null {
  if (cap == null) return null;
  const left = Math.max(0, cap - used);
  if (used >= cap) return { state: 'reached', left };
  // Rounded, or 0.8 of a budget would miss the share by the last binary digit.
  const share = Number((cap * NEAR_LIMIT_SHARE).toFixed(9));
  return { state: Number(left.toFixed(9)) <= Math.max(least, share) && used > left ? 'near' : null, left };
}

/** The limits of the whole team that stop automatic work, null for one that is not set. */
export function teamLimitUse(team: Pick<TeamRecord, 'autoWakeCount' | 'estimatedCostUsd' | 'costBudgetUsd'> & { config?: TeamRecord['config'] | null }) {
  return {
    wakes: limitUse(team.autoWakeCount, team.config?.maxTotalWakes, 1),
    // Without a reported amount nothing is known about the cost.
    cost: team.estimatedCostUsd > 0 ? limitUse(team.estimatedCostUsd, team.costBudgetUsd, 0) : null,
  };
}

export function wakeLimitReached(team: TeamRecord) {
  const { wakes, cost } = teamLimitUse(team);
  return wakes?.state === 'reached' || cost?.state === 'reached';
}

export function formatPromptBytes(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 ** 2)).toFixed(1) + ' MiB';
}
