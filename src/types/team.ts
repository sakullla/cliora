import type { AcpAttachment } from './acp';
import type { LaunchResult } from './launch';

export const TEAM_UPDATED_EVENT = 'cliora:team-updated';
export const TEAM_MAILBOX_EVENT = 'cliora:team-mailbox';

export type OrchestrationMode = 'auto' | 'semi_auto' | 'manual';
export type SkipTaskMode = 'bypass' | 'cascade_cancel';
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
export type DeliveryState = 'pending' | 'delivered' | 'deferred' | 'inbox_only' | 'read' | 'superseded';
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

export type TeamLimits = {
  maxConcurrency: number;
  maxAutoRounds: number;
  maxTotalWakes: number | null;
  costBudgetUsd: number | null;
  stalledTaskMinutes?: number | null;
};

export type TeamLimitsUpdate = TeamLimits & {
  orchestrationMode?: OrchestrationMode;
};

export type TeamConfig = Record<string, unknown> & {
  maxTotalWakes?: number | null;
  leadOnlyPlanning?: boolean;
  wakeCycleBase?: number;
  orchestrationMode?: OrchestrationMode;
  baseRef?: string | null;
  preRestartActive?: boolean;
  stalledTaskMinutes?: number | null;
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
  config: TeamConfig;
  createdAt: number;
  updatedAt: number;
};

export type TeamMemberSummary = Pick<
  TeamMemberRecord,
  'id' | 'name' | 'isLead' | 'toolId' | 'sessionId' | 'status' | 'lastSessionId' | 'nativeSessionId'
>;

/** `members` is only part of `team_list`. */
export type TeamListItem = TeamRecord & { members?: TeamMemberSummary[] };

/** Turn-level reports are optional. A missing side differs from reporting zero. */
export type TeamTokenUsage = {
  /** Positive changes in context occupancy, including after compaction. */
  tokensUsed: number;
  reportedInputTokens?: number | null;
  reportedOutputTokens?: number | null;
  reportedTurns?: number;
};

export type TeamMemberRecord = TeamTokenUsage & {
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
  nativeSessionId?: string | null;
  lastSessionId?: string | null;
  resumeAccountId?: string | null;
  resumeContextId?: string | null;
  resumeProtocol?: string | null;
  costWatermarkUsd?: number;
  worktreePath: string | null;
  sharedDirectory: boolean;
  status: MemberStatus;
  transportMode: TransportMode;
  autoWakeCount: number;
  wakePromptBytes?: number;
  mailboxWakes?: number;
  mailboxDeliveries?: number;
  messagesSent?: number;
  gateFailures?: number;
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
  executionRoot?: string | null;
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
  skipUnblocksDownstream?: boolean;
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

export type TeamMailboxNotice = Pick<TeamMailboxRecord,
  'id' | 'teamId' | 'fromMemberId' | 'toMemberId' | 'taskId' | 'kind' | 'deliveryState' | 'createdAt'
>;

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
  pausedTasks?: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks?: number;
  activeLeases: number;
  allTasksCompleted?: boolean;
  interruptedMembers?: number;
};

export type TeamDetail = {
  team: TeamRecord;
  members: TeamMemberRecord[];
  tasks: TeamTaskRecord[];
  activeLeases: TeamLeaseRecord[];
  mailbox: TeamMailboxRecord[];
  metrics: TeamMetrics;
};

export type TeamUpdate = {
  teamId: string;
  usage?: TeamTokenUsage & {
    memberId: string;
    estimatedCostUsd: number;
    teamCostUsd: number | null;
  };
};

export type TeamBoardQuery = {
  view: 'tasks' | 'members' | 'mailbox' | 'approvals';
  page: number;
  status?: TaskStatus;
  memberId?: string;
  dependsOn?: string;
  search?: string;
};

export type TaskReference = Pick<TeamTaskRecord, 'id' | 'title' | 'status'>;
export type LeaseWarning = { conflictingTaskId: string; existingPattern: string; requestedPattern: string };
export type TeamBoard = TeamDetail & {
  leaseWarnings: Record<string, LeaseWarning>;
  page: number;
  pageSize: number;
  matching: number;
  references: TaskReference[];
};
export type TeamTaskChoices = { tasks: TaskReference[]; hasMore: boolean };

/** One unfinished task without its contract, which `team_get_task` reads. */
export type TeamTaskRow = Pick<TeamTaskRecord,
  'id' | 'title' | 'status' | 'priority' | 'assignedMemberId' | 'claimedByMemberId'
  | 'statusReason' | 'gateRetries' | 'maxRetries' | 'startedAt' | 'updatedAt'
> & {
  /** Only a task with a gate can be released by the user. */
  gateKind: VerificationGate['kind'] | null;
  reviewerMemberId: string | null;
  lastGateDiagnostic?: string | null;
  openDependencies: number;
  /** Set when a ready task cannot start because a running task holds its paths. */
  conflict: LeaseWarning | null;
};

export type TeamOverview = {
  team: TeamRecord;
  members: TeamMemberRecord[];
  metrics: TeamMetrics;
  /** Statuses without a task are absent. */
  statusCounts: Partial<Record<TaskStatus, number>>;
  /** What needs the user first, then running work, then what starts next. At most 200. */
  tasks: TeamTaskRow[];
  offset: number;
  /** Unfinished tasks after this page. Continue at `offset + tasks.length`. */
  remaining: number;
  /** Advisory IDs of `in_progress` tasks exceeding `config.stalledTaskMinutes`. */
  stalledTaskIds?: string[];
};

export type TeamGraphNode = Pick<TeamTaskRecord, 'id' | 'title' | 'status' | 'assignedMemberId' | 'claimedByMemberId'> & {
  /** Direct prerequisites that did not fit into the graph. */
  hiddenDependencies: number;
};

export type TeamGraph = {
  teamId: string;
  /** At most 500. Unfinished tasks and their direct prerequisites come first. */
  nodes: TeamGraphNode[];
  /** `from` has to finish before `to` can start. */
  edges: Array<{ from: string; to: string }>;
  totalTasks: number;
  hiddenTasks: number;
};

export type TeamTaskView = {
  task: TeamTaskRecord;
  dependencies: TaskReference[];
  /** At most 50 of `dependentCount`. */
  dependents: TaskReference[];
  dependentCount: number;
  activeLeases: TeamLeaseRecord[];
  conflict: LeaseWarning | null;
};

export type TeamActivityItem =
  | { kind: 'message'; at: number; message: TeamMailboxRecord; task: TaskReference | null }
  | { kind: 'task_started'; at: number; task: TaskReference; memberId: string | null }
  | { kind: 'task_completed'; at: number; task: TaskReference; memberId: string | null; summary: string };

/** Pass `nextCursor` back unchanged to read older entries. */
export type TeamActivityCursor = { at: number; kind: TeamActivityItem['kind']; id: string };
export type TeamActivity = { items: TeamActivityItem[]; nextCursor: TeamActivityCursor | null };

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
  config?: TeamConfig | null;
  baseRef?: string | null;
  initialAttachments?: AcpAttachment[];
  members?: CreateTeamMemberInput[];
  tasks?: CreateTeamTaskInput[];
};

export type UpdateTeamMemberInput = {
  name?: string;
  role?: string;
  rolePrompt?: string;
  model?: string | null;
  permissionProfile?: string;
  sharedDirectory?: boolean;
  worktreePath?: string | null;
};

export type UpdateTeamTaskInput = {
  expectedUpdatedAt?: number;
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

export type TeamSendMessageOptions = {
  fromMemberId?: string | null;
  toMemberId?: string | null;
  taskId?: string | null;
  kind?: MailboxKind | null;
  inboxOnly?: boolean;
  attachments?: AcpAttachment[];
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
  pausedTeams?: number;
};

export type RecoveredMemberOutcome = {
  memberId: string;
  memberName: string;
  sessionId: string;
  nativeSessionId: string | null;
  resumedNative: boolean;
  worktreePath: string;
  detail: string | null;
};

export type FailedMemberRecovery = {
  memberId: string;
  memberName: string;
  code: string;
  detail: string;
};

export type TeamRecoveryReport = {
  teamId: string;
  teamName: string;
  recovered: RecoveredMemberOutcome[];
  degradedToFresh: RecoveredMemberOutcome[];
  failed: FailedMemberRecovery[];
  resumedTasks: string[];
  dispatchedTasks: string[];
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
