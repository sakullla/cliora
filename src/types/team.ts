import type { LaunchResult } from './launch';

export const TEAM_UPDATED_EVENT = 'cliora:team-updated';
export const TEAM_MAILBOX_EVENT = 'cliora:team-mailbox';

export type TeamStatus = 'active' | 'paused' | 'waiting_human' | 'completed' | 'failed' | 'disbanded';
export type MemberLaunchMode = 'acp' | 'terminal';
export type MemberStatus = 'idle' | 'busy' | 'waiting_approval' | 'paused' | 'stopped' | 'failed';
export type TransportMode = 'mcp' | 'cli_fallback';
export type TaskStatus =
  | 'pending'
  | 'blocked'
  | 'ready'
  | 'in_progress'
  | 'verifying'
  | 'waiting_human'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type MailboxKind = 'direct' | 'broadcast' | 'system' | 'gate_feedback' | 'handoff';
export type DeliveryState = 'pending' | 'delivered' | 'deferred' | 'read';
export type LeaseAccessMode = 'read' | 'write';

export type VerificationGate =
  | {
      kind: 'command';
      command: string;
      args?: string[];
      timeoutSecs?: number | null;
      cwd?: string | null;
    }
  | {
      kind: 'reviewer';
      reviewerMemberId: string;
      instructions?: string | null;
    };

export type TaskContract = {
  taskId: string;
  title: string;
  goal: string;
  ownedPaths: string[];
  acceptanceCriteria: string[];
  verificationGate?: VerificationGate | null;
  upstreamSummary: string;
};

export type ActiveLease = {
  id: string;
  taskId: string;
  memberId: string;
  worktreeRoot: string;
  pathPattern: string;
  accessMode: LeaseAccessMode;
};

export type LeaseConflict = {
  existingLeaseId: string;
  existingTaskId: string;
  existingMemberId: string;
  worktreeRoot: string;
  existingPattern: string;
  requestedPattern: string;
  suggestion: string;
};

export type TeamRecord = {
  id: string;
  name: string;
  goal: string;
  status: TeamStatus;
  projectId: string | null;
  workspaceDir: string;
  maxConcurrency: number;
  maxAutoRounds: number;
  maxGateRetries: number;
  costBudgetUsd: number | null;
  autoWakeCount: number;
  mailboxCount: number;
  retryCount: number;
  estimatedCostUsd: number;
  pauseReason: string | null;
  config: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
};

export type TeamMemberRecord = {
  id: string;
  teamId: string;
  name: string;
  role: string;
  rolePrompt: string;
  isLead: boolean;
  toolId: string;
  launchMode: MemberLaunchMode;
  model: string | null;
  permissionProfile: string;
  sessionId: string | null;
  worktreePath: string | null;
  sharedDirectory: boolean;
  status: MemberStatus;
  transportMode: TransportMode;
  autoWakeCount: number;
  tokensUsed: number;
  estimatedCostUsd: number;
  lastActiveAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type TeamTaskRecord = {
  id: string;
  teamId: string;
  title: string;
  goal: string;
  status: TaskStatus;
  priority: number;
  assignedMemberId: string | null;
  claimedByMemberId: string | null;
  dependsOn: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  verificationGate: VerificationGate | null;
  upstreamSummary: string;
  resultSummary: string;
  lastGateDiagnostic: string | null;
  statusReason: string | null;
  autoRounds: number;
  gateRetries: number;
  maxRetries: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
};

export type TeamMailboxRecord = {
  id: string;
  teamId: string;
  fromMemberId: string | null;
  toMemberId: string | null;
  taskId: string | null;
  kind: MailboxKind;
  subject: string;
  body: string;
  deliveryState: DeliveryState;
  readAt: number | null;
  createdAt: number;
};

export type TeamLeaseRecord = {
  id: string;
  teamId: string;
  taskId: string;
  memberId: string;
  worktreeRoot: string;
  pathPattern: string;
  accessMode: LeaseAccessMode;
  active: boolean;
  acquiredAt: number;
  releasedAt: number | null;
};

export type TeamMetrics = {
  autoWakeCount: number;
  mailboxCount: number;
  retryCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  totalTasks: number;
  readyTasks: number;
  blockedTasks: number;
  activeTasks: number;
  waitingHumanTasks: number;
  completedTasks: number;
  failedTasks: number;
  activeLeases: number;
};

export type TeamDetail = {
  team: TeamRecord;
  members: TeamMemberRecord[];
  tasks: TeamTaskRecord[];
  activeLeases: TeamLeaseRecord[];
  mailbox: TeamMailboxRecord[];
  metrics: TeamMetrics;
};

export type CreateTeamMemberInput = {
  id?: string | null;
  name: string;
  role?: string;
  rolePrompt?: string;
  isLead?: boolean;
  toolId: string;
  launchMode?: MemberLaunchMode;
  model?: string | null;
  permissionProfile?: string;
  worktreePath?: string | null;
  sharedDirectory?: boolean;
};

export type CreateTeamTaskInput = {
  clientKey?: string | null;
  title: string;
  goal?: string;
  priority?: number;
  assignedMemberId?: string | null;
  dependsOn?: string[];
  ownedPaths?: string[];
  acceptanceCriteria?: string[];
  verificationGate?: VerificationGate | null;
  maxRetries?: number | null;
};

export type CreateTeamInput = {
  name: string;
  goal?: string;
  projectId?: string | null;
  workspaceDir?: string;
  maxConcurrency?: number | null;
  maxAutoRounds?: number | null;
  maxGateRetries?: number | null;
  costBudgetUsd?: number | null;
  config?: Record<string, unknown> | null;
  members?: CreateTeamMemberInput[];
  tasks?: CreateTeamTaskInput[];
};

export type UpdateTeamTaskInput = {
  title?: string;
  goal?: string;
  priority?: number;
  assignedMemberId?: string | null;
  dependsOn?: string[];
  ownedPaths?: string[];
  acceptanceCriteria?: string[];
  verificationGate?: VerificationGate | null;
  maxRetries?: number;
};

export type ClaimOutcome =
  | { outcome: 'claimed'; task: TeamTaskRecord; contract: TaskContract; leases: TeamLeaseRecord[] }
  | { outcome: 'already_claimed'; reason: string }
  | { outcome: 'concurrency_limit'; active: number; limit: number }
  | { outcome: 'lease_conflict'; conflicts: LeaseConflict[] }
  | { outcome: 'circuit_breaker'; reason: string }
  | { outcome: 'team_not_active'; status: TeamStatus };

export type GateRunOutcome = {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  diagnostic: string;
};

export type WakeDelivery =
  | { outcome: 'delivered' }
  | { outcome: 'queued' }
  | { outcome: 'deferred'; reason: string };

export type CompleteTaskResult = {
  task: TeamTaskRecord;
  gateOutcome: GateRunOutcome | null;
  unlockedTasks: TeamTaskRecord[];
  autoDispatched: string[];
  escalatedToHuman: boolean;
};

export type SendMessageResult = {
  message: TeamMailboxRecord;
  deliveries: Array<[string, WakeDelivery]>;
  circuitBreakerTripped: boolean;
};

export type StartupRecoveryReport = {
  pausedTasks: number;
  releasedLeases: number;
  pausedMembers: number;
};

export type TeamMemberLaunchResult = {
  member: TeamMemberRecord;
  launch: LaunchResult;
};

export type TeamResumeResult = {
  team: TeamRecord;
  dispatched: string[];
};

export type TeamCreateTasksResult = {
  tasks: TeamTaskRecord[];
  dispatched: string[];
};

export type TeamTaskActionResult = {
  task: TeamTaskRecord;
  dispatched: string[];
};
