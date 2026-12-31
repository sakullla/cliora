import type { AdapterDescriptor } from '../../types/native';
import type {
  CreateTeamInput,
  CreateTeamMemberInput,
  CreateTeamTaskInput,
  TaskStatus,
  TeamDetail,
  TeamLeaseRecord,
  TeamMemberRecord,
  TeamRecord,
  TeamStatus,
  TeamTaskRecord,
} from '../../types/team';

export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_MAX_AUTO_ROUNDS = 6;
export const DEFAULT_MAX_GATE_RETRIES = 2;
export const MAX_MAILBOX_BYTES = 8192;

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

export type TeamRolePresetId = 'planner' | 'worker' | 'reviewer' | 'custom';

export const TEAM_ROLE_PRESETS: ReadonlyArray<{
  id: Exclude<TeamRolePresetId, 'custom'>;
  role: string;
  rolePrompt: string;
}> = [
  {
    id: 'planner',
    role: 'Planner / Lead',
    rolePrompt: 'Decompose goals into a DAG with ownedPaths and acceptance criteria, coordinate teammates, and verify results.',
  },
  {
    id: 'worker',
    role: 'Worker',
    rolePrompt: 'Claim ready tasks, respect ownedPaths leases, run verification checks, and report concise summaries.',
  },
  {
    id: 'reviewer',
    role: 'Reviewer',
    rolePrompt: 'Independently review completed changes against acceptance criteria, identify regressions, and approve or request fixes via verification gates.',
  },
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
  const normalized = (role ?? '').trim().toLowerCase();
  if (normalized === 'planner / lead' || normalized === 'planner' || normalized === 'lead') return 'planner';
  if (normalized === 'worker') return 'worker';
  if (normalized === 'reviewer') return 'reviewer';
  return 'custom';
}

export type TeamDraftValidationIssue =
  | { kind: 'empty_name' }
  | { kind: 'no_members' }
  | { kind: 'no_lead' }
  | { kind: 'missing_member_tool'; index: number }
  | { kind: 'missing_member_name'; index: number }
  | { kind: 'invalid_guardrail'; field: 'maxConcurrency' | 'maxAutoRounds' | 'maxGateRetries' | 'costBudgetUsd' }
  | { kind: 'missing_task_title'; index: number }
  | { kind: 'missing_reviewer_member'; index: number }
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
  activeLeases: number;
};

export type TaskLeaseOverlapWarning = {
  taskId: string;
  conflictingLeaseId: string;
  conflictingTaskId: string;
  existingPattern: string;
  requestedPattern: string;
};

/** Returns true for teams that are still live or waiting on human action. */
export function isTeamActive(team: Pick<TeamRecord, 'status'>): boolean {
  return team.status === 'active' || team.status === 'paused' || team.status === 'waiting_human';
}

/** Returns true when a team status allows resuming or dispatching work. */
export function isTeamTerminal(status: TeamStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'disbanded';
}

/** Normalizes a relative path pattern for prefix overlap checks. */
export function normalizePathPattern(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/\*+$/, '')
    .replace(/\/+$/, '')
    .replace(/^\/+/, '');
}

/** Pure path prefix overlap check matching backend owned_paths lease semantics. */
export function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizePathPattern(aRaw);
  const b = normalizePathPattern(bRaw);
  if (!a || !b) return false;
  if (a === '.' || b === '.' || a === '*' || b === '*') return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Detects a dependency cycle across task drafts or records using DFS.
 * Returns the cycle key sequence if a cycle exists, or null when acyclic.
 */
export function detectTaskCycle(
  nodes: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>,
): string[] | null {
  const adj = new Map<string, string[]>();
  const known = new Set<string>();
  for (const node of nodes) {
    if (!node.key) continue;
    known.add(node.key);
    adj.set(node.key, [...(node.dependsOn ?? [])]);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  function dfs(u: string): string[] | null {
    color.set(u, 1);
    stack.push(u);
    for (const dep of adj.get(u) ?? []) {
      if (!known.has(dep)) continue;
      if (dep === u) return [u, u];
      const state = color.get(dep) ?? 0;
      if (state === 1) {
        const idx = stack.indexOf(dep);
        return idx >= 0 ? [...stack.slice(idx), dep] : [u, dep];
      }
      if (state === 0) {
        const found = dfs(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(u, 2);
    return null;
  }

  for (const node of nodes) {
    if (!node.key) continue;
    if ((color.get(node.key) ?? 0) === 0) {
      const cycle = dfs(node.key);
      if (cycle) return cycle;
    }
  }
  return null;
}

/** Validates a team creation draft before submitting to the Rust coordinator. */
export function validateTeamDraft(input: CreateTeamInput): TeamDraftValidationIssue[] {
  const issues: TeamDraftValidationIssue[] = [];
  if (!input.name.trim()) issues.push({ kind: 'empty_name' });
  const members = input.members ?? [];
  if (members.length === 0) {
    issues.push({ kind: 'no_members' });
  } else {
    if (!members.some((m) => m.isLead)) issues.push({ kind: 'no_lead' });
    members.forEach((member, index) => {
      if (!member.name.trim()) issues.push({ kind: 'missing_member_name', index });
      if (!member.toolId.trim()) issues.push({ kind: 'missing_member_tool', index });
    });
  }
  if (input.maxConcurrency != null && (!Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1 || input.maxConcurrency > 16)) {
    issues.push({ kind: 'invalid_guardrail', field: 'maxConcurrency' });
  }
  if (input.maxAutoRounds != null && (!Number.isInteger(input.maxAutoRounds) || input.maxAutoRounds < 1 || input.maxAutoRounds > 50)) {
    issues.push({ kind: 'invalid_guardrail', field: 'maxAutoRounds' });
  }
  if (input.maxGateRetries != null && (!Number.isInteger(input.maxGateRetries) || input.maxGateRetries < 0 || input.maxGateRetries > 10)) {
    issues.push({ kind: 'invalid_guardrail', field: 'maxGateRetries' });
  }
  if (input.costBudgetUsd != null && (!Number.isFinite(input.costBudgetUsd) || input.costBudgetUsd <= 0)) {
    issues.push({ kind: 'invalid_guardrail', field: 'costBudgetUsd' });
  }
  const memberIds = new Set(members.map((m) => m.id?.trim()).filter((id): id is string => Boolean(id)));
  const tasks = input.tasks ?? [];
  tasks.forEach((task, index) => {
    if (!task.title.trim()) issues.push({ kind: 'missing_task_title', index });
    if (task.verificationGate?.kind === 'reviewer') {
      const reviewerId = task.verificationGate.reviewerMemberId?.trim() ?? '';
      if (!reviewerId || (memberIds.size > 0 && !memberIds.has(reviewerId))) {
        issues.push({ kind: 'missing_reviewer_member', index });
      }
    }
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

/** Sorts and filters DAG tasks for Mission Control display. */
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

/** Detects potential ownedPaths write overlaps between pending/ready tasks and currently active write leases. */
export function findTaskLeaseOverlaps(
  tasks: readonly TeamTaskRecord[],
  activeLeases: readonly TeamLeaseRecord[],
  members: readonly TeamMemberRecord[],
  workspaceDir: string,
): TaskLeaseOverlapWarning[] {
  const memberById = new Map(members.map((m) => [m.id, m]));
  const writeLeases = activeLeases.filter((lease) => lease.active && lease.accessMode === 'write');
  if (!writeLeases.length) return [];

  const warnings: TaskLeaseOverlapWarning[] = [];
  for (const task of tasks) {
    if (task.status !== 'ready' && task.status !== 'pending' && task.status !== 'blocked') continue;
    if (!task.ownedPaths.length) continue;
    const assigned = task.assignedMemberId ? memberById.get(task.assignedMemberId) : null;
    const taskRoot = assigned?.worktreePath || workspaceDir;
    for (const lease of writeLeases) {
      if (lease.taskId === task.id) continue;
      if (lease.worktreeRoot !== taskRoot) continue;
      for (const reqPath of task.ownedPaths) {
        if (pathsOverlap(reqPath, lease.pathPattern)) {
          warnings.push({
            taskId: task.id,
            conflictingLeaseId: lease.id,
            conflictingTaskId: lease.taskId,
            existingPattern: lease.pathPattern,
            requestedPattern: reqPath,
          });
          break;
        }
      }
    }
  }
  return warnings;
}

/** Computes coordination overhead and progress indicators for Mission Control. */
export function computeCoordinationOverhead(detail: TeamDetail): TeamCoordinationSummary {
  const { team, metrics } = detail;
  const budget = team.costBudgetUsd != null && team.costBudgetUsd > 0 ? team.costBudgetUsd : null;
  const cost = metrics.estimatedCostUsd ?? team.estimatedCostUsd ?? 0;
  const budgetRatio = budget ? cost / budget : null;
  const totalTasks = metrics.totalTasks;
  const completedTasks = metrics.completedTasks;
  const progressPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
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
    activeLeases: metrics.activeLeases,
  };
}

/** Builds an initial cross-CLI Lead + Worker member pair strictly from enabled adapter descriptors (no hardcoded CLI IDs). */
export function buildDefaultTeamMembers(
  tools: readonly Pick<AdapterDescriptor, 'id' | 'name' | 'launchForm' | 'acp'>[],
  preferredToolId?: string | null,
): CreateTeamMemberInput[] {
  const launchable = tools.filter((tool) => tool.launchForm !== 'desktop');
  if (!launchable.length) return [];
  const leadTool = launchable.find((tool) => tool.id === preferredToolId) ?? launchable[0];
  const workerTool = launchable.find((tool) => tool.id !== leadTool.id) ?? leadTool;
  return [
    {
      name: 'Lead',
      role: 'Planner / Lead',
      rolePrompt: 'Decompose goals into a DAG with ownedPaths and acceptance criteria, coordinate teammates, and verify results.',
      isLead: true,
      toolId: leadTool.id,
      launchMode: leadTool.acp?.state === 'supported' ? 'acp' : 'terminal',
      permissionProfile: 'workspace_safe',
      sharedDirectory: true,
    },
    {
      name: `${workerTool.name} Worker`,
      role: 'Worker',
      rolePrompt: 'Claim ready tasks, respect ownedPaths leases, run verification checks, and report concise summaries.',
      isLead: false,
      toolId: workerTool.id,
      launchMode: workerTool.acp?.state === 'supported' ? 'acp' : 'terminal',
      permissionProfile: 'workspace_safe',
      sharedDirectory: false,
    },
  ];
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
