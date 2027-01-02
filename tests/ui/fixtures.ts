import type { Locator, Page } from '@playwright/test';
import type { AcpSideQuestionResult, AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../src/types/acp';
import type { BatchExportResult, FtsBackfillProgress } from '../../src/types/history';
import type { TrayRepairTarget, WorktreeCleanupInspection } from '../../src/types/launch';
import type {
  BatchConnectionCheckResult,
  DoctorReport,
  InstalledToolScanItem,
} from '../../src/types/native';
import type {
  RemoteProbe,
  SshConfigImportPreview,
  SshConfigImportResult,
  SshConfigImportSelection,
} from '../../src/types/remote';
import type {
  GitHubSkillDiscovery,
  McpProbeResult,
  PublicSkillSearchResult,
  SkillImportPreview,
  SkillPackage,
  SkillUpdateCheck,
} from '../../src/types/resources';
import type {
  CreateTeamInput,
  CreateTeamMemberInput,
  CreateTeamTaskInput,
  OrchestrationMode,
  SkipTaskMode,
  TeamActivity,
  TeamActivityCursor,
  TeamActivityItem,
  TeamBoard,
  TeamBoardQuery,
  TeamDetail,
  TeamGraph,
  TeamLimitsUpdate,
  TeamListItem,
  TeamMailboxRecord,
  TeamMemberRecord,
  TeamOverview,
  TeamRecord,
  TeamRecoveryReport,
  TeamTaskRecord,
  TeamTaskView,
  UpdateTeamMemberInput,
  UpdateTeamTaskInput,
} from '../../src/types/team';
import type { QuotaAlert } from '../../src/types/usage';
import type {
  WorkbenchCompareGroupRecord,
  WorkbenchEdit,
  WorkbenchLegacyMetaMigration,
  WorkbenchMetaMigrationResult,
  WorkbenchSessionMetaPatch,
  WorkbenchSessionMetaRecord,
} from '../../src/types/workbenchMeta';

/**
 * Shared synthetic IPC fixtures for desktop competitiveness features (T5 / R1–R12).
 *
 * Designed to be composable with existing Playwright mocks (`workbenchMock.ts`,
 * `acpMock.ts`, or standalone `page.addInitScript` setups) so T6/T7/T8 UI specs
 * can test every new command deterministically without touching native files or
 * external networks.
 */

export type DesktopFeatureFixtureOptions = {
  onboardingCompleted?: boolean;
  /** Agent teams are opt-in, so tests that use them have to turn them on. */
  agentTeamsEnabled?: boolean;
  /** Optional auto-resume after restart; defaults to false. */
  agentTeamsAutoResume?: boolean;
  teams?: TeamDetail[];
  workspaceFiles?: string[];
  workspaceGitChanges?: Record<string, AcpWorktreeChanges>;
  workspaceGitDiffs?: Record<string, AcpWorktreeFileDiff>;
  worktreePrepareCommands?: Record<string, string | null>;
  worktreeCleanupInspections?: Record<string, WorktreeCleanupInspection>;
  compareGroups?: WorkbenchCompareGroupRecord[];
  legacyMigrated?: boolean;
  sessionMeta?: WorkbenchSessionMetaRecord[];
  doctorReport?: DoctorReport;
  installedTools?: InstalledToolScanItem[];
  batchChecks?: BatchConnectionCheckResult[];
  mcpProbe?: McpProbeResult;
  githubSkills?: GitHubSkillDiscovery;
  githubSkillPreview?: SkillImportPreview;
  publicSkillSearch?: PublicSkillSearchResult;
  skillUpdates?: SkillUpdateCheck[];
  quotaAlerts?: QuotaAlert[];
  ftsProgress?: FtsBackfillProgress;
  batchExport?: BatchExportResult;
  sshConfigPreview?: SshConfigImportPreview;
  remoteHealthProbes?: Record<string, RemoteProbe>;
  sideQuestion?: Partial<AcpSideQuestionResult>;
};

export function defaultDoctorReport(toolId: string | null = null): DoctorReport {
  return {
    checkedAt: Math.floor(Date.now() / 1000),
    scopeToolId: toolId,
    summary: { total: 3, ok: 2, info: 0, warnings: 1, errors: 0 },
    items: [
      {
        id: 'env:path',
        category: 'environment',
        severity: 'ok',
        title: 'PATH 与基础工具链正常',
        detail: '已检测到 git / node / ssh 可执行文件。',
        actions: [],
      },
      {
        id: `install:${toolId ?? 'codex'}`,
        category: 'installation',
        severity: 'ok',
        toolId: toolId ?? 'codex',
        toolName: toolId === 'claude_code' ? 'Claude Code' : 'Codex',
        title: 'CLI 已安装',
        detail: '已检测到可用可执行文件 v1.0.0。',
        actions: [],
      },
      {
        id: 'config:external-change',
        category: 'configuration',
        severity: 'warning',
        toolId: toolId ?? 'codex',
        toolName: toolId === 'claude_code' ? 'Claude Code' : 'Codex',
        title: '检测到原生配置文件外部改动',
        detail: '建议在配置页比对后再应用。',
        actions: [
          {
            kind: 'open_config',
            label: '打开配置页',
            toolId: toolId ?? 'codex',
          },
        ],
      },
    ],
    toolFiles: [{ toolId: toolId ?? 'codex', nativeFiles: [{ role: 'settings', path: '/Users/demo/.codex/config.toml' }], appliedFileState: 'changed' }],
  };
}

export function defaultInstalledTools(): InstalledToolScanItem[] {
  return [
    {
      toolId: 'codex',
      name: 'Codex',
      installed: true,
      version: '0.42.0',
      executablePath: '/usr/local/bin/codex',
      launchForm: 'terminal',
      managed: true,
      capabilities: {
        acp: true,
        accounts: true,
        officialQuota: true,
        mcp: true,
        skills: true,
        memory: true,
      },
    },
    {
      toolId: 'claude_code',
      name: 'Claude Code',
      installed: true,
      version: '1.0.30',
      executablePath: '/usr/local/bin/claude',
      launchForm: 'terminal',
      managed: true,
      capabilities: {
        acp: true,
        accounts: true,
        officialQuota: true,
        mcp: true,
        skills: true,
        memory: true,
      },
    },
    {
      toolId: 'open_code',
      name: 'OpenCode',
      installed: false,
      version: null,
      executablePath: null,
      launchForm: 'terminal',
      managed: false,
      capabilities: {
        acp: true,
        accounts: false,
        officialQuota: false,
        mcp: true,
        skills: true,
        memory: true,
      },
    },
  ];
}

export function defaultMcpProbeResult(): McpProbeResult {
  return {
    ok: true,
    transport: 'stdio',
    latencyMs: 42,
    serverName: 'filesystem-mcp',
    serverVersion: '1.2.0',
    protocolVersion: '2025-03-26',
    tools: [
      {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: ['path'],
        schemaBytes: 320,
      },
      {
        name: 'list_directory',
        description: 'List directory entries',
        parameters: ['path'],
        schemaBytes: 280,
      },
    ],
    resourceCount: 1,
    promptCount: 0,
    estimatedContextTokens: 150,
    estimatedContextIsApproximate: true,
    errorCategory: null,
    error: null,
    stderrExcerpt: null,
    checkedAt: Math.floor(Date.now() / 1000),
  };
}

export function defaultSshConfigPreview(): SshConfigImportPreview {
  return {
    sourcePath: '/Users/dev/.ssh/config',
    candidates: [
      {
        alias: 'prod-box',
        hostName: '10.0.0.12',
        user: 'ubuntu',
        userInferred: false,
        port: 22,
        identityFile: '~/.ssh/id_ed25519',
        proxyJump: null,
        sshConfig: null,
        unsupportedDirectives: [],
        sourceFile: '/Users/dev/.ssh/config',
        duplicate: false,
        duplicateTargetId: null,
        duplicateReason: null,
      },
      {
        alias: 'bastion-app',
        hostName: 'app.internal',
        user: 'deploy',
        userInferred: false,
        port: 2222,
        identityFile: '~/.ssh/id_rsa',
        proxyJump: 'jump.example.com',
        sshConfig: '/Users/dev/.ssh/config',
        unsupportedDirectives: ['ForwardAgent'],
        sourceFile: '/Users/dev/.ssh/config',
        duplicate: false,
        duplicateTargetId: null,
        duplicateReason: null,
      },
    ],
    skippedPatterns: ['*'],
    warnings: [],
  };
}

/**
 * Installs a synthetic Tauri IPC handler overlay for all T5 commands on `page`.
 * Call AFTER any base mock (`installWorkbenchMock`, `installAcpMock`, etc.) or
 * standalone; unhandled commands delegate to the previous `invoke` handler.
 */
export async function installDesktopFeatureStubs(
  page: Page,
  options: DesktopFeatureFixtureOptions = {},
) {
  const seed = {
    onboardingCompleted: options.onboardingCompleted ?? true,
    agentTeamsEnabled: options.agentTeamsEnabled ?? false,
    agentTeamsAutoResume: options.agentTeamsAutoResume ?? false,
    teams: options.teams ?? [],
    workspaceFiles: options.workspaceFiles ?? null,
    workspaceGitChanges: options.workspaceGitChanges ?? {},
    workspaceGitDiffs: options.workspaceGitDiffs ?? {},
    worktreePrepareCommands: options.worktreePrepareCommands ?? {},
    worktreeCleanupInspections: options.worktreeCleanupInspections ?? {},
    compareGroups: options.compareGroups ?? [],
    legacyMigrated: options.legacyMigrated ?? false,
    sessionMeta: options.sessionMeta ?? [],
    doctorReport: options.doctorReport ?? defaultDoctorReport(null),
    installedTools: options.installedTools ?? defaultInstalledTools(),
    batchChecks: options.batchChecks ?? [],
    mcpProbe: options.mcpProbe ?? defaultMcpProbeResult(),
    githubSkills: options.githubSkills ?? {
      repo: 'owner/skills-repo',
      gitRef: 'main',
      etag: '"etag-1"',
      skills: [
        {
          name: 'code-review',
          subpath: 'skills/code-review',
          description: 'Structured code review checklist',
          compatibility: null,
          fileCount: 2,
          digest: 'sha256:skill-cr-1',
          issues: [],
        },
      ],
    },
    githubSkillPreview: options.githubSkillPreview ?? {
      name: 'code-review',
      source: 'https://github.com/owner/skills-repo/tree/main/skills/code-review',
      digest: 'sha256:skill-cr-1',
      fileCount: 2,
      compatibility: null,
      existingDigest: null,
      changedFiles: ['SKILL.md'],
      changes: [
        {
          path: 'SKILL.md',
          before: null,
          after: '---\nname: code-review\ndescription: Structured code review checklist\n---\n',
          beforeSize: null,
          afterSize: 74,
          beforeDigest: null,
          afterDigest: 'sha256:file-1',
        },
      ],
    },
    publicSkillSearch: options.publicSkillSearch ?? {
      indexUrl: 'https://skills.sh',
      entries: [
        {
          id: 'owner/skills-repo/code-review',
          name: 'code-review',
          description: 'Structured code review checklist',
          repo: 'owner/skills-repo',
          gitRef: 'main',
          subpath: 'skills/code-review',
          sourceUrl: 'https://github.com/owner/skills-repo/tree/main/skills/code-review',
          installs: 1200,
        },
      ],
      degraded: false,
      notice: null,
    },
    skillUpdates: options.skillUpdates ?? [],
    quotaAlerts: options.quotaAlerts ?? [],
    ftsProgress: options.ftsProgress ?? {
      running: false,
      cancelled: false,
      completed: 0,
      total: 0,
      indexedTotal: 12,
      sessionTotal: 12,
      complete: true,
      error: null,
    },
    batchExport: options.batchExport ?? {
      destination: '/tmp/cliora-export.md',
      format: 'markdown',
      requestedCount: 2,
      exportedCount: 2,
      skipped: [],
      files: ['/tmp/cliora-export.md'],
    },
    sshConfigPreview: options.sshConfigPreview ?? defaultSshConfigPreview(),
    remoteHealthProbes: options.remoteHealthProbes ?? {},
    sideQuestion: options.sideQuestion ?? {},
  };

  await page.addInitScript((init) => {
    const win = window as unknown as {
      isTauri?: boolean;
      __TAURI_INTERNALS__?: {
        invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        transformCallback?: (cb: (event: { payload: unknown }) => void) => number;
      };
      __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener?: () => void };
      __featureStubState?: Record<string, unknown>;
      __acpEmit?: (name: string, payload: unknown) => void;
      __emitEvent?: (name: string, payload: unknown) => void;
      __emitFeatureEvent?: (name: string, payload: unknown) => void;
      __emitQuotaAlert?: (alert: QuotaAlert) => void;
      __emitTrayRepair?: (target: Omit<TrayRepairTarget, 'sequence'>) => void;
    };

    const nowMs = () => Date.now();
    const teams = new Map<string, TeamDetail>(
      (init.teams as TeamDetail[]).map((d) => [d.team.id, structuredClone(d)]),
    );
    const compareGroups = new Map<string, WorkbenchCompareGroupRecord>(
      (init.compareGroups as WorkbenchCompareGroupRecord[]).map((g) => [g.id, structuredClone(g)]),
    );
    const sessionMeta = new Map<string, WorkbenchSessionMetaRecord>(
      (init.sessionMeta as WorkbenchSessionMetaRecord[]).map((m) => [m.sessionId, structuredClone(m)]),
    );
    const quotaAlerts: QuotaAlert[] = structuredClone(init.quotaAlerts as QuotaAlert[]);
    let legacyMigrated = init.legacyMigrated;
    let onboardingCompleted = Boolean(init.onboardingCompleted);
    let agentTeamsEnabled = init.agentTeamsEnabled;
    let agentTeamsAutoResume = Boolean(init.agentTeamsAutoResume);
    let idSeq = 1;
    const nextId = (prefix: string) => `${prefix}-${idSeq++}`;

    const isTaskSatisfied = (task: TeamTaskRecord | undefined) =>
      !!task && (task.status === 'completed' || (task.status === 'cancelled' && Boolean(task.skipUnblocksDownstream)));

    const recomputeMetrics = (detail: TeamDetail) => {
      const tasks = detail.tasks;
      const completedTasks = tasks.filter((t) => t.status === 'completed').length;
      const cancelledTasks = tasks.filter((t) => t.status === 'cancelled').length;
      const pausedTasks = tasks.filter((t) => t.status === 'paused').length;
      const activeTasks = tasks.filter((t) => t.status === 'in_progress' || t.status === 'verifying').length;
      const totalTasks = tasks.length;
      const allTasksCompleted = totalTasks > 0
        && completedTasks > 0
        && tasks.every((t) => t.status === 'completed' || t.status === 'cancelled');
      const teamInterrupted = Boolean(detail.team.config?.preRestartActive) && detail.team.status !== 'active';
      const interruptedMembers = detail.members.filter((m) =>
        !m.sessionId && (m.status === 'paused' || (teamInterrupted && Boolean(m.lastSessionId || m.nativeSessionId))),
      ).length;
      detail.metrics = {
        autoWakeCount: detail.team.autoWakeCount,
        mailboxCount: detail.mailbox.length,
        retryCount: detail.team.retryCount,
        totalTokens: detail.members.reduce((sum, m) => sum + m.tokensUsed, 0),
        estimatedCostUsd: detail.team.estimatedCostUsd,
        totalTasks,
        readyTasks: tasks.filter((t) => t.status === 'ready').length,
        blockedTasks: tasks.filter((t) => t.status === 'blocked').length,
        activeTasks,
        waitingHumanTasks: tasks.filter((t) => t.status === 'waiting_human').length,
        pausedTasks,
        completedTasks,
        failedTasks: tasks.filter((t) => t.status === 'failed').length,
        cancelledTasks,
        activeLeases: detail.activeLeases.filter((l) => l.active).length,
        allTasksCompleted,
        interruptedMembers,
      };
    };

    // Specs give the warnings of a board directly instead of simulating leases.
    const leaseWarning = (detail: TeamDetail, taskId: string) =>
      (detail as TeamDetail & Partial<Pick<TeamBoard, 'leaseWarnings'>>).leaseWarnings?.[taskId] ?? null;
    /** The base mocks predate the switch. Add it to every reply that carries the preferences. */
    const withTeamSwitch = (value: unknown) => {
      const boot = value as { preferences?: Record<string, unknown> } | null | undefined;
      return boot && typeof boot === 'object' && boot.preferences && 'schema_version' in boot.preferences
        ? {
            ...boot,
            preferences: {
              ...boot.preferences,
              agent_teams_enabled: agentTeamsEnabled,
              agent_teams_auto_resume: agentTeamsAutoResume,
            },
          }
        : value;
    };

    const teamSessionIds = new Set<string>();
    const teamLaunchRequests: Array<{ teamId: string; memberId: string; request: unknown }> = [];
    const teamPermissionProfiles: Array<[string, string]> = [];
    const teamNudges: Array<{ teamId: string; memberId: string; taskId: string | null }> = [];
    const teamRecoveries: Array<{ teamId: string; memberIds: string[] | null; report: TeamRecoveryReport }> = [];
    const twiglaneDirectoryReviews: Array<{ directory: string; title: string | null }> = [];
    const cleanedWorktrees: Array<{ path: string; confirm: boolean }> = [];
    const recoveredSessions = new Map<string, { id: string; toolId: string; directory: string; name: string; launchMode: 'acp' | 'terminal' }>();
    const previousInvoke = win.__TAURI_INTERNALS__?.invoke?.bind(win.__TAURI_INTERNALS__);
    const hasUpstreamEventBus = Boolean(win.__acpEmit || win.__emitEvent);
    const localCallbacks = new Map<number, (event: { payload: unknown }) => void>();
    const localEventListeners = new Map<string, Set<number>>();
    let nextLocalCallbackId = 10_000;
    const emitFeatureEvent = (name: string, payload: unknown) => {
      if (win.__acpEmit) {
        win.__acpEmit(name, payload);
        return;
      }
      if (win.__emitEvent) {
        win.__emitEvent(name, payload);
        return;
      }
      const ids = localEventListeners.get(name);
      if (ids && ids.size > 0) {
        for (const id of [...ids]) {
          localCallbacks.get(id)?.({ payload });
        }
        return;
      }
      window.dispatchEvent(new CustomEvent(name, { detail: payload }));
    };
    const emitQuotaAlert = (alert: QuotaAlert) => {
      const idx = quotaAlerts.findIndex((item) => item.key === alert.key);
      if (idx >= 0) quotaAlerts[idx] = structuredClone(alert);
      else quotaAlerts.unshift(structuredClone(alert));
      emitFeatureEvent('cliora:quota-alert', alert);
    };
    const emitTrayRepair = (target: Omit<TrayRepairTarget, 'sequence'>) => {
      emitFeatureEvent('cliora:tray-repair', target);
    };
    win.isTauri = true;
    win.__emitFeatureEvent = emitFeatureEvent;
    win.__emitQuotaAlert = emitQuotaAlert;
    win.__emitTrayRepair = emitTrayRepair;
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = win.__TAURI_EVENT_PLUGIN_INTERNALS__ ?? {
      unregisterListener: () => {},
    };
    const teamCalls: string[] = [];
    /** As `team::feature` in Rust: reading, pausing, stopping, disbanding and `team_auto_resume_pending` stay non-throwing. */
    const refusedWhenOff = new Set([
      'team_create', 'team_add_member', 'team_update_member', 'team_remove_member',
      'team_launch_member', 'team_bind_member_session', 'team_resume', 'team_recover',
      'team_set_orchestration_mode', 'team_dispatch_ready',
      'team_nudge_terminal_member', 'team_create_tasks', 'team_update_task', 'team_claim_task',
      'team_complete_task', 'team_approve_task_gate', 'team_retry_task', 'team_reassign_task',
      'team_skip_task', 'team_send_message',
    ]);
    const workbenchEdits: WorkbenchEdit[][] = [];
    const workspaceFilesList = init.workspaceFiles as string[] | null;
    const workspaceGitChangesMap = init.workspaceGitChanges as Record<string, AcpWorktreeChanges>;
    const workspaceGitDiffsMap = init.workspaceGitDiffs as Record<string, AcpWorktreeFileDiff>;
    const worktreePrepareMap = init.worktreePrepareCommands as Record<string, string | null>;
    const worktreeCleanupMap = init.worktreeCleanupInspections as Record<string, WorktreeCleanupInspection>;
    win.__featureStubState = {
      teams,
      compareGroups,
      sessionMeta,
      workbenchEdits,
      quotaAlerts,
      teamLaunchRequests,
      teamPermissionProfiles,
      teamCalls,
      teamNudges,
      teamRecoveries,
      twiglaneDirectoryReviews,
      cleanedWorktrees,
      get agentTeamsAutoResume() { return agentTeamsAutoResume; },
    };

    const recoverTeamDetail = (detail: TeamDetail, memberIds: string[] | null): TeamRecoveryReport => {
      const targetMembers = memberIds && memberIds.length > 0
        ? detail.members.filter((m) => memberIds.includes(m.id))
        : detail.members.filter((m) => !m.sessionId && m.status !== 'stopped');
      const recovered: TeamRecoveryReport['recovered'] = [];
      const degradedToFresh: TeamRecoveryReport['degradedToFresh'] = [];
      const failed: TeamRecoveryReport['failed'] = [];

      for (const member of targetMembers) {
        const worktree = member.worktreePath ?? detail.team.workspaceDir;
        if (!member.sharedDirectory && member.worktreePath && member.worktreePath.includes('__missing__')) {
          member.status = 'failed';
          failed.push({
            memberId: member.id,
            memberName: member.name,
            code: 'worktree_missing',
            detail: `工作树目录不存在：${member.worktreePath}`,
          });
          continue;
        }
        const sid = nextId('recovered-session');
        teamSessionIds.add(sid);
        const resumedNative = Boolean(member.nativeSessionId && member.nativeSessionId !== 'degrade');
        member.lastSessionId = member.sessionId ?? member.lastSessionId ?? null;
        member.sessionId = sid;
        member.status = 'idle';
        member.updatedAt = nowMs();
        if (!resumedNative) member.costWatermarkUsd = 0;
        recoveredSessions.set(sid, {
          id: sid,
          toolId: member.toolId,
          directory: worktree,
          name: member.name,
          launchMode: member.launchMode,
        });
        const outcome = {
          memberId: member.id,
          memberName: member.name,
          sessionId: sid,
          nativeSessionId: resumedNative ? (member.nativeSessionId ?? null) : null,
          resumedNative,
          worktreePath: worktree,
          detail: resumedNative ? null : '原生会话历史不可续接，已新建会话并投递断点摘要',
        };
        if (resumedNative) recovered.push(outcome);
        else degradedToFresh.push(outcome);
      }

      const resumedTasks: string[] = [];
      for (const task of detail.tasks) {
        if (task.status === 'paused') {
          task.status = 'ready';
          task.statusReason = null;
          task.updatedAt = nowMs();
          resumedTasks.push(task.id);
        }
      }
      if (recovered.length > 0 || degradedToFresh.length > 0) {
        detail.team.status = 'active';
        detail.team.pauseReason = null;
        detail.team.config = { ...detail.team.config, preRestartActive: false };
        detail.team.updatedAt = nowMs();
      }
      recomputeMetrics(detail);
      const report: TeamRecoveryReport = {
        teamId: detail.team.id,
        teamName: detail.team.name,
        recovered,
        degradedToFresh,
        failed,
        resumedTasks,
        dispatchedTasks: [],
      };
      teamRecoveries.push({ teamId: detail.team.id, memberIds, report: structuredClone(report) });
      emitFeatureEvent('cliora:team-updated', { teamId: detail.team.id });
      return report;
    };

    const handleCommand = async (cmd: string, args: Record<string, unknown> = {}): Promise<{ handled: boolean; value?: unknown }> => {
      if (cmd.startsWith('team_')) teamCalls.push(cmd);
      if (!agentTeamsEnabled && refusedWhenOff.has(cmd)) {
        throw { code: 'native_error', message: 'Agent 团队功能已关闭，请先在设置中开启', action: '请重试' };
      }
      switch (cmd) {
        case 'set_onboarding_completed': {
          onboardingCompleted = Boolean(args.completed);
          if (previousInvoke) {
            try {
              const boot = (await previousInvoke('get_bootstrap', {})) as {
                preferences?: Record<string, unknown>;
                tools?: unknown[];
              };
              return {
                handled: true,
                value: {
                  ...boot,
                  preferences: { ...(boot?.preferences ?? {}), onboarding_completed: onboardingCompleted },
                },
              };
            } catch {
              // Fall through to minimal bootstrap.
            }
          }
          return {
            handled: true,
            value: {
              preferences: {
                schema_version: 1,
                managed_tools: ['codex', 'claude_code'],
                theme: 'light',
                remote_ssh_enabled: false,
                onboarding_completed: onboardingCompleted,
              },
              tools: [],
            },
          };
        }

        // ---- Agent Team ----
        case 'set_agent_teams_enabled': {
          const enabled = Boolean(args.enabled);
          if (enabled !== agentTeamsEnabled) {
            for (const { team, members } of teams.values()) {
              if (team.status !== 'active') continue;
              team.status = 'paused';
              team.pauseReason = 'Agent 团队功能已关闭，团队已暂停';
              for (const member of members) if (member.status === 'idle' || member.status === 'busy') member.status = 'paused';
            }
          }
          agentTeamsEnabled = enabled;
          const boot = previousInvoke ? await previousInvoke('get_bootstrap', {}) : null;
          return { handled: true, value: boot ?? {
            preferences: { schema_version: 1, managed_tools: ['codex', 'claude_code'], theme: 'light', remote_ssh_enabled: false },
            tools: [],
          } };
        }
        case 'set_agent_teams_auto_resume': {
          agentTeamsAutoResume = Boolean(args.enabled);
          const boot = previousInvoke ? await previousInvoke('get_bootstrap', {}) : null;
          return { handled: true, value: boot ?? {
            preferences: { schema_version: 1, managed_tools: ['codex', 'claude_code'], theme: 'light', remote_ssh_enabled: false },
            tools: [],
          } };
        }
        case 'team_list':
          return { handled: true, value: structuredClone([...teams.values()].map((d): TeamListItem => ({
            ...d.team,
            members: d.members.map(({ id, name, isLead, toolId, sessionId, status, lastSessionId, nativeSessionId }) => ({
              id, name, isLead, toolId, sessionId, status, lastSessionId: lastSessionId ?? null, nativeSessionId: nativeSessionId ?? null,
            })),
          }))) };
        case 'team_get_overview': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          recomputeMetrics(detail);
          const statusCounts: TeamOverview['statusCounts'] = {};
          for (const { status } of detail.tasks) statusCounts[status] = (statusCounts[status] ?? 0) + 1;
          const conflictOf = (task: TeamTaskRecord) => (task.status === 'ready' ? leaseWarning(detail, task.id) : null);
          const order = ['waiting_human', 'failed', 'paused', 'conflict', 'verifying', 'in_progress', 'ready', 'blocked', 'pending'];
          const rank = (task: TeamTaskRecord) => order.indexOf(conflictOf(task) ? 'conflict' : task.status);
          const open = detail.tasks.filter((task) => task.status !== 'completed' && task.status !== 'cancelled')
            .sort((a, b) => rank(a) - rank(b) || b.priority - a.priority || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
          const offset = Number(args.offset ?? 0);
          const tasks = open.slice(offset, offset + 200);
          const stalledMins = typeof detail.team.config?.stalledTaskMinutes === 'number' && detail.team.config.stalledTaskMinutes > 0
            ? detail.team.config.stalledTaskMinutes
            : null;
          const explicitStalled = (detail as TeamDetail & { stalledTaskIds?: string[] }).stalledTaskIds;
          const stalledTaskIds = explicitStalled ?? (stalledMins != null
            ? open.filter((task) => task.status === 'in_progress' && (nowMs() - (task.updatedAt || task.startedAt || 0)) >= stalledMins * 60_000).map((t) => t.id)
            : []);
          const value: TeamOverview = {
            team: detail.team, members: detail.members, metrics: detail.metrics, statusCounts, offset,
            remaining: Math.max(0, open.length - offset - tasks.length),
            stalledTaskIds,
            tasks: tasks.map((task) => ({
              id: task.id, title: task.title, status: task.status, priority: task.priority,
              assignedMemberId: task.assignedMemberId, claimedByMemberId: task.claimedByMemberId,
              gateKind: task.verificationGate?.kind ?? null,
              reviewerMemberId: task.verificationGate?.kind === 'reviewer' ? task.verificationGate.reviewerMemberId : null,
              lastGateDiagnostic: task.lastGateDiagnostic ?? null,
              statusReason: task.statusReason, gateRetries: task.gateRetries, maxRetries: task.maxRetries,
              startedAt: task.startedAt, updatedAt: task.updatedAt,
              openDependencies: task.dependsOn.filter((id) => !isTaskSatisfied(detail.tasks.find((other) => other.id === id))).length,
              conflict: conflictOf(task),
            })),
          };
          return { handled: true, value: structuredClone(value) };
        }
        case 'team_get_graph': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const finished = (task: TeamTaskRecord) => task.status === 'completed' || task.status === 'cancelled';
          const open = detail.tasks.filter((task) => !finished(task));
          const direct = new Set(open.flatMap((task) => task.dependsOn));
          const done = detail.tasks.filter(finished)
            .sort((a, b) => Number(direct.has(b.id)) - Number(direct.has(a.id)) || b.updatedAt - a.updatedAt);
          const shown = [...open, ...done].slice(0, 500);
          const ids = new Set(shown.map((task) => task.id));
          const value: TeamGraph = {
            teamId: detail.team.id,
            nodes: shown.map((task) => ({
              id: task.id, title: task.title, status: task.status,
              assignedMemberId: task.assignedMemberId, claimedByMemberId: task.claimedByMemberId,
              hiddenDependencies: task.dependsOn.filter((id) => !ids.has(id)).length,
            })),
            edges: shown.flatMap((task) => task.dependsOn.filter((id) => ids.has(id)).map((from) => ({ from, to: task.id }))),
            totalTasks: detail.tasks.length,
            hiddenTasks: detail.tasks.length - shown.length,
          };
          return { handled: true, value };
        }
        case 'team_get_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((item) => item.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          const reference = ({ id, title, status }: TeamTaskRecord) => ({ id, title, status });
          const dependents = detail.tasks.filter((item) => item.dependsOn.includes(task.id));
          const value: TeamTaskView = {
            task,
            dependencies: detail.tasks.filter((item) => task.dependsOn.includes(item.id)).map(reference),
            dependents: dependents.slice(0, 50).map(reference),
            dependentCount: dependents.length,
            activeLeases: detail.activeLeases.filter((lease) => lease.active && lease.taskId === task.id),
            conflict: ['ready', 'blocked', 'pending'].includes(task.status) ? leaseWarning(detail, task.id) : null,
          };
          return { handled: true, value: structuredClone(value) };
        }
        case 'team_get_activity': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const memberId = (args.memberId as string | null) ?? null;
          const cursor = (args.cursor as TeamActivityCursor | null) ?? null;
          const reference = (id: string | null) => {
            const task = detail.tasks.find((item) => item.id === id);
            return task ? { id: task.id, title: task.title, status: task.status } : null;
          };
          const items: TeamActivityItem[] = [
            ...detail.mailbox
              .filter((message) => !memberId || !message.toMemberId || [message.fromMemberId, message.toMemberId].includes(memberId))
              .map((message) => ({ kind: 'message' as const, at: message.createdAt, message, task: reference(message.taskId) })),
            ...detail.tasks.filter((task) => !memberId || task.claimedByMemberId === memberId).flatMap((task): TeamActivityItem[] => [
              ...(task.startedAt == null ? []
                : [{ kind: 'task_started' as const, at: task.startedAt, task: reference(task.id)!, memberId: task.claimedByMemberId }]),
              ...(task.status !== 'completed' || task.completedAt == null ? []
                : [{ kind: 'task_completed' as const, at: task.completedAt, task: reference(task.id)!, memberId: task.claimedByMemberId, summary: task.resultSummary }]),
            ]),
          ];
          const kinds = ['task_started', 'task_completed', 'message'];
          const position = (item: TeamActivityItem): TeamActivityCursor =>
            ({ at: item.at, kind: item.kind, id: item.kind === 'message' ? item.message.id : item.task.id });
          const newestFirst = (a: TeamActivityCursor, b: TeamActivityCursor) =>
            b.at - a.at || kinds.indexOf(b.kind) - kinds.indexOf(a.kind) || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);
          const older = items.sort((a, b) => newestFirst(position(a), position(b)))
            .filter((item) => !cursor || newestFirst(cursor, position(item)) < 0);
          const page = older.slice(0, 40);
          const value: TeamActivity = { items: page, nextCursor: older.length > page.length ? position(page[page.length - 1]) : null };
          return { handled: true, value: structuredClone(value) };
        }
        case 'team_get_board': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          recomputeMetrics(detail);
          const query = args.query as TeamBoardQuery;
          const order = ['waiting_human', 'verifying', 'in_progress', 'ready', 'blocked', 'pending', 'paused', 'failed', 'completed', 'cancelled'];
          const needle = query.search?.trim().toLowerCase();
          const matchingTasks = query.view === 'tasks' ? detail.tasks.filter((task) =>
            (!query.status || task.status === query.status)
            && (!query.memberId || [task.claimedByMemberId, task.assignedMemberId].includes(query.memberId))
            && (!query.dependsOn || task.dependsOn.includes(query.dependsOn))
            && (!needle || [task.title, task.goal, ...task.ownedPaths, task.id].some((field) => field.toLowerCase().includes(needle)))
          ).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)
            || b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)) : [];
          const pageSize = 24;
          const matching = query.view === 'mailbox' ? detail.mailbox.length : matchingTasks.length;
          const page = Math.min(query.page, Math.max(0, Math.ceil(matching / pageSize) - 1));
          const start = page * pageSize;
          const tasks = matchingTasks.slice(start, start + pageSize);
          const mailbox = query.view === 'mailbox'
            ? [...detail.mailbox].reverse().slice(start, start + pageSize).reverse() : [];
          const targets = new Set([...tasks.flatMap((task) => task.dependsOn), ...mailbox.map((msg) => msg.taskId)]);
          const references = detail.tasks.filter((task) => targets.has(task.id)).map(({ id, title, status }) => ({ id, title, status }));
          return { handled: true, value: structuredClone({ leaseWarnings: {}, ...detail, tasks, mailbox, references, page, pageSize, matching }) };
        }
        case 'team_task_choices': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const needle = String(args.search).trim().toLowerCase();
          const start = Number(args.page) * 24;
          const matches = [...detail.tasks].reverse().filter((task) => task.title.toLowerCase().includes(needle) || task.id.includes(needle));
          const tasks = matches.slice(start, start + 24).map(({ id, title, status }) => ({ id, title, status }));
          return { handled: true, value: { tasks, hasMore: matches.length > start + 24 } };
        }
        case 'team_get_detail': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          recomputeMetrics(detail);
          return { handled: true, value: structuredClone(detail) };
        }
        case 'team_create': {
          const input = (args.input ?? {}) as CreateTeamInput;
          const now = nowMs();
          const teamId = nextId('team');
          const team: TeamRecord = {
            id: teamId,
            name: input.name || 'Agent Team',
            goal: input.goal ?? '',
            status: 'active',
            projectId: input.projectId ?? null,
            workspaceDir: input.workspaceDir ?? '/workspace',
            maxConcurrency: input.maxConcurrency ?? 4,
            maxAutoRounds: input.maxAutoRounds ?? 6,
            maxGateRetries: input.maxGateRetries ?? 2,
            costBudgetUsd: input.costBudgetUsd ?? null,
            autoWakeCount: 0,
            mailboxCount: 0,
            retryCount: 0,
            estimatedCostUsd: 0,
            pauseReason: null,
            config: {
              ...(input.config ?? {}),
              ...(input.baseRef ? { baseRef: input.baseRef } : {}),
            },
            createdAt: now,
            updatedAt: now,
          };
          const members: TeamMemberRecord[] = (input.members ?? []).map((m: CreateTeamMemberInput) => ({
            id: m.id ?? nextId('member'),
            teamId,
            name: m.name,
            role: m.role ?? 'worker',
            rolePrompt: m.rolePrompt ?? '',
            isLead: Boolean(m.isLead),
            toolId: m.toolId,
            launchMode: m.launchMode ?? 'acp',
            model: m.model ?? null,
            permissionProfile: m.permissionProfile ?? 'manual',
            sessionId: null,
            worktreePath: m.worktreePath ?? null,
            sharedDirectory: Boolean(m.sharedDirectory),
            status: 'idle',
            transportMode: (m.launchMode ?? 'acp') === 'acp' ? 'mcp' : 'cli_fallback',
            autoWakeCount: 0,
            tokensUsed: 0,
            estimatedCostUsd: 0,
            lastActiveAt: null,
            createdAt: now,
            updatedAt: now,
          }));
          const keyToId = new Map<string, string>();
          for (const task of input.tasks ?? []) {
            if (task.clientKey) keyToId.set(task.clientKey, nextId('task'));
          }
          const tasks: TeamTaskRecord[] = (input.tasks ?? []).map((t: CreateTeamTaskInput) => {
            const tid = t.clientKey ? keyToId.get(t.clientKey)! : nextId('task');
            const deps = (t.dependsOn ?? []).map((d) => keyToId.get(d) ?? d);
            return {
              id: tid,
              teamId,
              title: t.title,
              goal: t.goal ?? '',
              status: deps.length > 0 ? 'blocked' : 'ready',
              priority: t.priority ?? 0,
              assignedMemberId: t.assignedMemberId ?? null,
              claimedByMemberId: null,
              dependsOn: deps,
              ownedPaths: t.ownedPaths ?? [],
              acceptanceCriteria: t.acceptanceCriteria ?? [],
              verificationGate: t.verificationGate ?? null,
              upstreamSummary: '',
              resultSummary: '',
              lastGateDiagnostic: null,
              statusReason: null,
              autoRounds: 0,
              gateRetries: 0,
              maxRetries: t.maxRetries ?? team.maxGateRetries,
              createdAt: now,
              updatedAt: now,
              startedAt: null,
              completedAt: null,
            };
          });
          const detail: TeamDetail = {
            team,
            members,
            tasks,
            activeLeases: [],
            mailbox: [],
            metrics: {
              autoWakeCount: 0,
              mailboxCount: 0,
              retryCount: 0,
              totalTokens: 0,
              estimatedCostUsd: 0,
              totalTasks: tasks.length,
              readyTasks: tasks.filter((t) => t.status === 'ready').length,
              blockedTasks: tasks.filter((t) => t.status === 'blocked').length,
              activeTasks: 0,
              waitingHumanTasks: 0,
              completedTasks: 0,
              failedTasks: 0,
              activeLeases: 0,
            },
          };
          teams.set(teamId, detail);
          return { handled: true, value: structuredClone(detail) };
        }
        case 'team_add_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const m = args.member as CreateTeamMemberInput;
          const now = nowMs();
          const rec: TeamMemberRecord = {
            id: m.id ?? nextId('member'),
            teamId: detail.team.id,
            name: m.name,
            role: m.role ?? 'worker',
            rolePrompt: m.rolePrompt ?? '',
            isLead: Boolean(m.isLead),
            toolId: m.toolId,
            launchMode: m.launchMode ?? 'acp',
            model: m.model ?? null,
            permissionProfile: m.permissionProfile ?? 'manual',
            sessionId: null,
            nativeSessionId: null,
            lastSessionId: null,
            costWatermarkUsd: 0,
            worktreePath: m.worktreePath ?? null,
            sharedDirectory: Boolean(m.sharedDirectory),
            status: 'idle',
            transportMode: (m.launchMode ?? 'acp') === 'acp' ? 'mcp' : 'cli_fallback',
            autoWakeCount: 0,
            tokensUsed: 0,
            estimatedCostUsd: 0,
            lastActiveAt: null,
            createdAt: now,
            updatedAt: now,
          };
          detail.members.push(rec);
          return { handled: true, value: structuredClone(rec) };
        }
        case 'team_update_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const member = detail.members.find((m) => m.id === String(args.memberId));
          if (!member) throw new Error('成员不存在');
          const patch = (args.patch ?? {}) as UpdateTeamMemberInput;
          if (patch.name !== undefined) member.name = patch.name;
          if (patch.role !== undefined) member.role = patch.role;
          if (patch.rolePrompt !== undefined) member.rolePrompt = patch.rolePrompt;
          if (patch.model !== undefined) member.model = patch.model;
          if (patch.permissionProfile !== undefined) member.permissionProfile = patch.permissionProfile;
          if (patch.sharedDirectory !== undefined) member.sharedDirectory = patch.sharedDirectory;
          if (patch.worktreePath !== undefined) member.worktreePath = patch.worktreePath;
          member.updatedAt = nowMs();
          return { handled: true, value: structuredClone(member) };
        }
        case 'team_remove_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const idx = detail.members.findIndex((m) => m.id === String(args.memberId));
          if (idx < 0) throw new Error('成员不存在');
          const member = detail.members[idx];
          if (member.isLead) throw new Error('不能移除团队负责人');
          if (member.sessionId) throw new Error('请先停止该成员的运行会话');
          if (detail.tasks.some((t) => (t.status === 'in_progress' || t.status === 'verifying') && (t.claimedByMemberId === member.id || t.assignedMemberId === member.id))) {
            throw new Error('该成员仍有进行中的任务');
          }
          detail.members.splice(idx, 1);
          return { handled: true, value: undefined };
        }
        case 'team_launch_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const member = detail.members.find((m) => m.id === String(args.memberId));
          if (!member) throw new Error('成员不存在');
          teamLaunchRequests.push({
            teamId: detail.team.id,
            memberId: member.id,
            request: args.request ?? null,
          });
          const sid = nextId('team-session');
          teamSessionIds.add(sid);
          if (member.launchMode === 'acp' && member.permissionProfile === 'workspace_safe') {
            teamPermissionProfiles.push([sid, member.permissionProfile]);
          }
          member.sessionId = sid;
          member.status = 'idle';
          member.updatedAt = nowMs();
          return {
            handled: true,
            value: {
              member: structuredClone(member),
              launch: {
                sessionId: sid,
                toolId: member.toolId,
                projectId: detail.team.projectId,
                mode: 'normal',
                terminal: 'workbench',
                interaction: member.launchMode,
                status: member.launchMode === 'acp' ? 'acp_started' : 'session_started',
                warnings: [],
              },
            },
          };
        }
        case 'acp_set_permission_profile': {
          const sid = String(args.sessionId ?? '');
          if (teamSessionIds.has(sid)) {
            teamPermissionProfiles.push([sid, String(args.profile ?? '')]);
            return { handled: true, value: null };
          }
          return { handled: false };
        }
        case 'team_bind_member_session': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const member = detail.members.find((m) => m.id === String(args.memberId));
          if (!member) throw new Error('成员不存在');
          member.sessionId = String(args.sessionId);
          member.status = 'idle';
          return { handled: true, value: structuredClone(member) };
        }
        case 'team_stop_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const member = detail.members.find((m) => m.id === String(args.memberId));
          if (!member) throw new Error('成员不存在');
          if (member.sessionId) teamSessionIds.delete(member.sessionId);
          member.sessionId = null;
          member.status = 'stopped';
          return { handled: true, value: structuredClone(member) };
        }
        case 'team_update_limits': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const { maxTotalWakes, orchestrationMode, stalledTaskMinutes, ...rest } = args.limits as TeamLimitsUpdate;
          Object.assign(detail.team, rest);
          detail.team.config = {
            ...detail.team.config,
            maxTotalWakes,
            ...(orchestrationMode !== undefined ? { orchestrationMode } : {}),
            ...(stalledTaskMinutes !== undefined ? { stalledTaskMinutes } : {}),
          };
          if (detail.team.status === 'active' && (
            (maxTotalWakes != null && detail.team.autoWakeCount >= maxTotalWakes)
            || (rest.costBudgetUsd != null && detail.team.estimatedCostUsd >= rest.costBudgetUsd)
          )) detail.team.status = 'waiting_human';
          return { handled: true, value: structuredClone(detail.team) };
        }
        case 'team_set_orchestration_mode': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          detail.team.config = {
            ...detail.team.config,
            orchestrationMode: args.mode as OrchestrationMode,
          };
          detail.team.updatedAt = nowMs();
          return { handled: true, value: structuredClone(detail.team) };
        }
        case 'team_dispatch_ready': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const targetId = (args.taskId as string | null) ?? null;
          const dispatched: string[] = [];
          for (const task of detail.tasks) {
            if (task.status !== 'ready') continue;
            if (targetId && task.id !== targetId) continue;
            task.status = 'in_progress';
            task.startedAt = task.startedAt ?? nowMs();
            task.updatedAt = nowMs();
            dispatched.push(task.id);
          }
          recomputeMetrics(detail);
          return { handled: true, value: dispatched };
        }
        case 'team_nudge_terminal_member': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const memberId = String(args.memberId ?? '');
          const taskId = (args.taskId as string | null) ?? null;
          teamNudges.push({ teamId: detail.team.id, memberId, taskId });
          return { handled: true, value: '已向终端成员发送任务摘要' };
        }
        case 'team_recover': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const memberIds = Array.isArray(args.memberIds) ? (args.memberIds as string[]) : null;
          return { handled: true, value: structuredClone(recoverTeamDetail(detail, memberIds)) };
        }
        case 'team_auto_resume_pending': {
          if (!agentTeamsEnabled || !agentTeamsAutoResume) {
            return { handled: true, value: [] };
          }
          const reports: TeamRecoveryReport[] = [];
          for (const detail of teams.values()) {
            if (detail.team.config?.preRestartActive && detail.team.status !== 'active') {
              reports.push(recoverTeamDetail(detail, null));
            }
          }
          return { handled: true, value: structuredClone(reports) };
        }
        case 'team_pause': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          detail.team.status = 'paused';
          detail.team.pauseReason = (args.reason as string | null) ?? '已手动暂停全队';
          return { handled: true, value: structuredClone(detail.team) };
        }
        case 'team_resume': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          detail.team.status = 'active';
          detail.team.pauseReason = null;
          return { handled: true, value: { team: structuredClone(detail.team), dispatched: [] } };
        }
        case 'team_disband': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          detail.team.status = 'disbanded';
          detail.team.pauseReason = '团队已解散';
          return { handled: true, value: structuredClone(detail.team) };
        }
        case 'team_complete': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          detail.team.status = 'completed';
          return { handled: true, value: structuredClone(detail.team) };
        }
        case 'team_delete': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          if (!['completed', 'failed', 'disbanded'].includes(detail.team.status)) {
            throw new Error('仅终态团队可删除');
          }
          teams.delete(detail.team.id);
          return { handled: true, value: undefined };
        }
        case 'team_create_tasks': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const now = nowMs();
          const created: TeamTaskRecord[] = ((args.tasks ?? []) as CreateTeamTaskInput[]).map((t) => ({
            id: nextId('task'),
            teamId: detail.team.id,
            title: t.title,
            goal: t.goal ?? '',
            status: (t.dependsOn?.length ?? 0) > 0 ? 'blocked' : 'ready',
            priority: t.priority ?? 0,
            assignedMemberId: t.assignedMemberId ?? null,
            claimedByMemberId: null,
            dependsOn: t.dependsOn ?? [],
            ownedPaths: t.ownedPaths ?? [],
            acceptanceCriteria: t.acceptanceCriteria ?? [],
            verificationGate: t.verificationGate ?? null,
            upstreamSummary: '',
            resultSummary: '',
            lastGateDiagnostic: null,
            statusReason: null,
            autoRounds: 0,
            gateRetries: 0,
            maxRetries: t.maxRetries ?? detail.team.maxGateRetries,
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            completedAt: null,
          }));
          detail.tasks.push(...created);
          recomputeMetrics(detail);
          return { handled: true, value: { tasks: structuredClone(created), dispatched: [] } };
        }
        case 'team_update_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          const patch = (args.patch ?? {}) as UpdateTeamTaskInput;
          if (patch.expectedUpdatedAt != null && patch.expectedUpdatedAt !== task.updatedAt) throw new Error('任务已被修改');
          if (patch.title !== undefined) task.title = patch.title;
          if (patch.goal !== undefined) task.goal = patch.goal;
          if (patch.priority !== undefined) task.priority = patch.priority;
          if (patch.assignedMemberId !== undefined) task.assignedMemberId = patch.assignedMemberId;
          if (patch.dependsOn !== undefined) {
            task.dependsOn = patch.dependsOn;
            if (task.status === 'blocked' || task.status === 'ready' || task.status === 'pending') {
              const allDone = task.dependsOn.every(
                (depId) => detail.tasks.find((d) => d.id === depId)?.status === 'completed',
              );
              task.status = allDone ? 'ready' : 'blocked';
            }
          }
          if (patch.ownedPaths !== undefined) task.ownedPaths = patch.ownedPaths;
          if (patch.acceptanceCriteria !== undefined) task.acceptanceCriteria = patch.acceptanceCriteria;
          if (patch.verificationGate !== undefined) task.verificationGate = patch.verificationGate;
          if (patch.maxRetries !== undefined) task.maxRetries = patch.maxRetries;
          task.updatedAt = nowMs();
          recomputeMetrics(detail);
          return { handled: true, value: structuredClone(task) };
        }
        case 'team_claim_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          task.status = 'in_progress';
          task.claimedByMemberId = String(args.memberId);
          task.startedAt = nowMs();
          recomputeMetrics(detail);
          return {
            handled: true,
            value: {
              outcome: 'claimed',
              task: structuredClone(task),
              contract: {
                taskId: task.id,
                title: task.title,
                goal: task.goal,
                ownedPaths: task.ownedPaths,
                acceptanceCriteria: task.acceptanceCriteria,
                verificationGate: task.verificationGate,
                upstreamSummary: task.upstreamSummary,
              },
              leases: [],
            },
          };
        }
        case 'team_complete_task':
        case 'team_approve_task_gate': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          if (cmd === 'team_approve_task_gate') {
            const expected = args.expected as Pick<TeamTaskRecord, 'status' | 'startedAt' | 'gateRetries'>;
            if (expected.startedAt !== task.startedAt || expected.status !== task.status || expected.gateRetries !== task.gateRetries) {
              throw new Error('待验证的结果已变化');
            }
          }
          task.status = 'completed';
          task.resultSummary = String(args.resultSummary ?? args.note ?? task.resultSummary);
          task.completedAt = nowMs();
          const unlocked: TeamTaskRecord[] = [];
          for (const candidate of detail.tasks) {
            if (
              candidate.status === 'blocked' &&
              candidate.dependsOn.every((depId) => detail.tasks.find((d) => d.id === depId)?.status === 'completed')
            ) {
              candidate.status = 'ready';
              unlocked.push(candidate);
            }
          }
          recomputeMetrics(detail);
          return {
            handled: true,
            value: {
              task: structuredClone(task),
              gateOutcome: null,
              unlockedTasks: structuredClone(unlocked),
              autoDispatched: [],
              escalatedToHuman: false,
            },
          };
        }
        case 'team_retry_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          task.status = 'ready';
          task.statusReason = '人工触发任务重试';
          if (args.clearAssignee === true) {
            task.assignedMemberId = null;
          } else if (typeof args.reassignMemberId === 'string') {
            const trimmed = args.reassignMemberId.trim();
            task.assignedMemberId = trimmed ? trimmed : null;
          }
          recomputeMetrics(detail);
          return { handled: true, value: { task: structuredClone(task), dispatched: [] } };
        }
        case 'team_reassign_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          task.assignedMemberId = (args.memberId as string | null) ?? null;
          return { handled: true, value: { task: structuredClone(task), dispatched: [] } };
        }
        case 'team_skip_task': {
          const detail = teams.get(String(args.teamId));
          const task = detail?.tasks.find((t) => t.id === String(args.taskId));
          if (!detail || !task) throw new Error('任务不存在');
          const mode = (args.mode as SkipTaskMode | undefined) ?? 'bypass';
          task.status = 'cancelled';
          task.statusReason = String(args.reason ?? '人工跳过任务');
          task.skipUnblocksDownstream = mode === 'bypass';
          task.updatedAt = nowMs();
          if (mode === 'bypass') {
            for (const candidate of detail.tasks) {
              if (
                candidate.status === 'blocked'
                && candidate.dependsOn.every((depId) => isTaskSatisfied(detail.tasks.find((d) => d.id === depId)))
              ) {
                candidate.status = 'ready';
                candidate.updatedAt = nowMs();
              }
            }
          } else if (mode === 'cascade_cancel') {
            const queue = [task.id];
            const visited = new Set<string>(queue);
            while (queue.length > 0) {
              const currentId = queue.shift()!;
              for (const candidate of detail.tasks) {
                if (visited.has(candidate.id)) continue;
                if (candidate.dependsOn.includes(currentId) && candidate.status !== 'completed' && candidate.status !== 'cancelled') {
                  candidate.status = 'cancelled';
                  candidate.skipUnblocksDownstream = false;
                  candidate.statusReason = `前置任务「${task.title}」已连带取消`;
                  candidate.updatedAt = nowMs();
                  visited.add(candidate.id);
                  queue.push(candidate.id);
                }
              }
            }
          }
          recomputeMetrics(detail);
          return { handled: true, value: structuredClone(task) };
        }
        case 'team_send_message': {
          const detail = teams.get(String(args.teamId));
          if (!detail) throw new Error('团队不存在');
          const msg: TeamMailboxRecord = {
            id: nextId('mail'),
            teamId: detail.team.id,
            fromMemberId: (args.fromMemberId as string | null) ?? null,
            toMemberId: (args.toMemberId as string | null) ?? null,
            taskId: (args.taskId as string | null) ?? null,
            kind: (args.kind as TeamMailboxRecord['kind']) ?? (args.toMemberId ? 'direct' : 'broadcast'),
            subject: String(args.subject ?? ''),
            body: String(args.body ?? ''),
            deliveryState: args.inboxOnly ? 'inbox_only' : 'delivered',
            readAt: null,
            createdAt: nowMs(),
          };
          detail.mailbox.push(msg);
          detail.team.mailboxCount = detail.mailbox.length;
          recomputeMetrics(detail);
          return {
            handled: true,
            value: { message: structuredClone(msg), deliveries: [], circuitBreakerTripped: false },
          };
        }
        case 'team_list_mailbox': {
          const detail = teams.get(String(args.teamId));
          return { handled: true, value: structuredClone(detail?.mailbox ?? []) };
        }
        case 'team_read_inbox': {
          const detail = teams.get(String(args.teamId));
          const memberId = String(args.memberId ?? '');
          const list = (detail?.mailbox ?? []).filter(
            (m) => m.toMemberId === null || m.toMemberId === memberId,
          );
          return { handled: true, value: structuredClone(list) };
        }
        case 'team_check_lease_conflicts':
          return { handled: true, value: [] };
        case 'team_record_member_usage':
          return { handled: true, value: false };

        // ---- Offline Directory Review, Git Changes & Worktree Helpers ----
        case 'twiglane_start_directory_review': {
          const directory = String(args.directory ?? '');
          const title = (args.title as string | null) ?? null;
          twiglaneDirectoryReviews.push({ directory, title });
          return {
            handled: true,
            value: {
              reviewId: nextId('dir-review'),
              sessionId: '11111111-2222-4333-8444-555555555555',
              worktreePath: directory,
              baseline: null,
              status: 'opening',
              reason: null,
              outcome: null,
              headOid: null,
              createdAt: nowMs(),
            },
          };
        }
        case 'workspace_list_files': {
          if (Array.isArray(workspaceFilesList)) {
            const query = String(args.query ?? '').trim().toLowerCase();
            const limit = Number(args.limit ?? 50);
            const matched = workspaceFilesList
              .filter((file) => !query || file.toLowerCase().includes(query))
              .slice(0, limit);
            return { handled: true, value: { files: matched, truncated: false, root: String(args.directory ?? '') } };
          }
          return { handled: false };
        }
        case 'workspace_git_changes': {
          const dir = String(args.directory ?? '');
          if (dir in workspaceGitChangesMap) {
            return { handled: true, value: structuredClone(workspaceGitChangesMap[dir]) };
          }
          return { handled: false };
        }
        case 'workspace_git_file_diff': {
          const dir = String(args.directory ?? '');
          const filePath = String(args.path ?? '');
          const compositeKey = `${dir}::${filePath}`;
          const pipeKey = `${dir}|${filePath}`;
          if (compositeKey in workspaceGitDiffsMap) {
            return { handled: true, value: structuredClone(workspaceGitDiffsMap[compositeKey]) };
          }
          if (pipeKey in workspaceGitDiffsMap) {
            return { handled: true, value: structuredClone(workspaceGitDiffsMap[pipeKey]) };
          }
          if (filePath in workspaceGitDiffsMap) {
            return { handled: true, value: structuredClone(workspaceGitDiffsMap[filePath]) };
          }
          return { handled: false };
        }
        case 'worktree_prepare': {
          const dir = String(args.directory ?? '');
          if (dir in worktreePrepareMap) {
            return { handled: true, value: worktreePrepareMap[dir] };
          }
          if (!previousInvoke) return { handled: true, value: null };
          return { handled: false };
        }
        case 'inspect_worktree_cleanup': {
          const dir = String(args.path ?? '');
          if (dir in worktreeCleanupMap) {
            return { handled: true, value: structuredClone(worktreeCleanupMap[dir]) };
          }
          return { handled: false };
        }
        case 'cleanup_worktree': {
          const dir = String(args.path ?? '');
          if (dir in worktreeCleanupMap) {
            cleanedWorktrees.push({ path: dir, confirm: Boolean(args.confirm) });
            return { handled: true, value: { removed: true, needsConfirmation: false, detail: '' } };
          }
          return { handled: false };
        }
        case 'acp_session': {
          const sid = String(args.sessionId ?? '');
          const rec = recoveredSessions.get(sid);
          if (rec && rec.launchMode === 'acp') {
            return {
              handled: true,
              value: {
                id: rec.id,
                hasSshOwner: false,
                toolId: rec.toolId,
                projectId: null,
                directory: rec.directory,
                mode: 'normal',
                interaction: 'acp',
                state: 'ready',
                nativeSessionId: null,
                resume: 'none',
                authError: null,
                timeline: [],
                pending: [],
                grants: [],
                terminals: [],
                omittedTerminalIds: [],
                plans: [],
                plan: [],
                commands: [],
                config: { modes: null, options: [], models: null },
                info: { title: rec.name, updatedAt: nowMs(), usage: null },
                agent: {
                  protocolVersion: 1,
                  agentInfo: null,
                  promptCapabilities: { image: true, audio: false, embeddedContext: true },
                  sessionCapabilities: { list: false, resume: true, delete: false, close: false, fork: false },
                  loadSession: true,
                  authMethods: [],
                  systemPrompt: { append: true, override: false },
                  logout: false,
                },
                connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
                foreground: { state: 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } },
                background: { known: false, items: [] },
                media: [],
                diagnostics: [],
                lastTurnReason: '',
                endReason: '',
                seq: 1,
                services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
                transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
                queue: { items: [], paused: false, error: '' },
                suggestions: [],
                autoApprove: false,
                autoApproveToggle: false,
                permissionProfile: 'workspace_safe',
                permissionProfileLocked: false,
                stoppingSince: null,
              },
            };
          }
          return { handled: false };
        }
        case 'list_workbench_sessions': {
          if (recoveredSessions.size > 0 && previousInvoke) {
            const base = ((await previousInvoke(cmd, args)) as Array<Record<string, unknown>>) ?? [];
            const seen = new Set(base.map((item) => String(item.id ?? '')));
            const extra = [...recoveredSessions.values()]
              .filter((rec) => !seen.has(rec.id))
              .map((rec) => ({
                id: rec.id,
                toolId: rec.toolId,
                projectId: null,
                directory: rec.directory,
                mode: 'normal',
                interaction: rec.launchMode,
                running: true,
                exitCode: null,
                startedAt: nowMs(),
              }));
            return { handled: true, value: [...base, ...extra] };
          }
          return { handled: false };
        }

        // ---- Workbench Meta & Compare Groups ----
        case 'read_workbench_meta':
          return { handled: true, value: structuredClone({
            compareGroups: [...compareGroups.values()], sessionMeta: [...sessionMeta.values()], legacyMigrated,
          }) };
        case 'apply_workbench_edits': {
          const edits = args.edits as WorkbenchEdit[];
          workbenchEdits.push(structuredClone(edits));
          for (const edit of edits) {
            if (edit.kind === 'patch') await handleCommand('upsert_workbench_session_meta', { meta: edit.meta });
            if (edit.kind === 'saveGroup') await handleCommand('save_workbench_compare_group', { group: edit.group });
            if (edit.kind === 'deleteGroup') compareGroups.delete(edit.id);
            if (edit.kind !== 'restore') continue;
            for (const [oldId, sessionId] of Object.entries(edit.restored)) {
              if (oldId === sessionId) continue;
              const old = sessionMeta.get(oldId);
              if (old) {
                sessionMeta.set(sessionId, { ...old, ...sessionMeta.get(sessionId), sessionId });
                sessionMeta.delete(oldId);
              }
              for (const row of sessionMeta.values()) {
                if (row.parentSessionId === oldId) row.parentSessionId = sessionId;
                if (row.handoffSourceId === oldId) row.handoffSourceId = sessionId;
              }
            }
          }
          return { handled: true, value: undefined };
        }
        case 'list_workbench_compare_groups':
          return { handled: true, value: structuredClone([...compareGroups.values()]) };
        case 'save_workbench_compare_group': {
          const group = args.group as WorkbenchCompareGroupRecord;
          const now = nowMs();
          const saved: WorkbenchCompareGroupRecord = {
            ...group,
            createdAt: group.createdAt || now,
            updatedAt: now,
          };
          compareGroups.set(saved.id, structuredClone(saved));
          return { handled: true, value: structuredClone(saved) };
        }
        case 'delete_workbench_compare_group':
          compareGroups.delete(String(args.id));
          return { handled: true, value: undefined };
        case 'list_workbench_session_meta':
          return { handled: true, value: structuredClone([...sessionMeta.values()]) };
        case 'upsert_workbench_session_meta': {
          const patch = args.meta as WorkbenchSessionMetaPatch;
          const prev = sessionMeta.get(patch.sessionId) ?? {
            sessionId: patch.sessionId,
            starred: false,
            pinned: false,
            sortOrder: null,
            archived: false,
            customName: null,
            parentSessionId: null,
            forkAnchorId: null,
            handoffSourceId: null,
            meta: {},
            updatedAt: 0,
          };
          const next: WorkbenchSessionMetaRecord = {
            ...prev,
            ...(patch.starred !== undefined ? { starred: patch.starred } : {}),
            ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
            ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
            ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
            ...(patch.customName !== undefined ? { customName: patch.customName } : {}),
            ...(patch.parentSessionId !== undefined ? { parentSessionId: patch.parentSessionId } : {}),
            ...(patch.forkAnchorId !== undefined ? { forkAnchorId: patch.forkAnchorId } : {}),
            ...(patch.handoffSourceId !== undefined ? { handoffSourceId: patch.handoffSourceId } : {}),
            ...(patch.meta !== undefined ? { meta: patch.meta } : {}),
            updatedAt: nowMs(),
          };
          sessionMeta.set(next.sessionId, structuredClone(next));
          return { handled: true, value: structuredClone(next) };
        }
        case 'delete_workbench_session_meta':
          sessionMeta.delete(String(args.sessionId));
          return { handled: true, value: undefined };
        case 'migrate_workbench_meta_from_legacy': {
          if (legacyMigrated) {
            const res: WorkbenchMetaMigrationResult = {
              importedCompareGroups: 0,
              importedSessionMeta: 0,
              alreadyMigrated: true,
            };
            return { handled: true, value: res };
          }
          const payload = (args.payload ?? { compareGroups: [], sessionMeta: [] }) as WorkbenchLegacyMetaMigration;
          let importedCompareGroups = 0;
          for (const g of payload.compareGroups ?? []) {
            if (!compareGroups.has(g.id)) {
              compareGroups.set(g.id, structuredClone(g));
              importedCompareGroups++;
            }
          }
          let importedSessionMeta = 0;
          for (const m of payload.sessionMeta ?? []) {
            if (!sessionMeta.has(m.sessionId)) {
              sessionMeta.set(m.sessionId, structuredClone(m));
              importedSessionMeta++;
            }
          }
          legacyMigrated = true;
          return {
            handled: true,
            value: {
              importedCompareGroups,
              importedSessionMeta,
              alreadyMigrated: false,
            } satisfies WorkbenchMetaMigrationResult,
          };
        }

        // ---- ACP `/btw` Side Question ----
        case 'acp_side_question': {
          const q = String(args.question ?? '');
          const base = init.sideQuestion as Partial<AcpSideQuestionResult>;
          const res: AcpSideQuestionResult = {
            supported: base.supported ?? true,
            question: q,
            answer: base.answer ?? `只读旁路解答：${q}`,
            thought: base.thought ?? null,
            truncated: base.truncated ?? false,
            latencyMs: base.latencyMs ?? 120,
            notice: base.notice ?? null,
          };
          return { handled: true, value: res };
        }

        // ---- Provider Batch Check ----
        case 'batch_check_registered_connections': {
          const toolId = String(args.toolId ?? 'codex');
          const preset = init.batchChecks as BatchConnectionCheckResult[];
          if (preset.length > 0) return { handled: true, value: structuredClone(preset) };
          const ids = (args.profileIds as string[] | null) ?? ['profile-default'];
          const now = Math.floor(Date.now() / 1000);
          return {
            handled: true,
            value: ids.map((id, idx) => ({
              id,
              toolId,
              check: {
                format: { state: 'passed', message: '配置格式有效' },
                connectivity: { state: 'passed', message: '连通正常', latencyMs: 85 + idx * 25, httpStatus: 200 },
                modelRequest: { state: 'skipped', message: '未发送模型请求' },
              },
              checkedAt: now,
              cancelled: false,
            })),
          };
        }
        case 'cancel_batch_connection_check':
          return { handled: true, value: undefined };

        // ---- Doctor & Fast Tool Scan ----
        case 'run_doctor': {
          const toolId = (args.toolId as string | null) ?? null;
          const report = structuredClone(init.doctorReport as DoctorReport);
          report.scopeToolId = toolId;
          return { handled: true, value: report };
        }
        case 'scan_installed_tools_fast':
          return { handled: true, value: structuredClone(init.installedTools) };

        // ---- MCP Probe ----
        case 'probe_mcp_server':
          return { handled: true, value: structuredClone(init.mcpProbe) };

        // ---- Remote Skills ----
        case 'inspect_github_skills':
          return { handled: true, value: structuredClone(init.githubSkills) };
        case 'preview_github_skill':
          return { handled: true, value: structuredClone(init.githubSkillPreview) };
        case 'import_github_skill': {
          const pkg: SkillPackage = {
            id: nextId('skill'),
            name: (init.githubSkillPreview as SkillImportPreview).name,
            description: 'Imported from GitHub',
            compatibility: null,
            source: String(args.source ?? ''),
            digest: (init.githubSkillPreview as SkillImportPreview).digest,
            fileCount: (init.githubSkillPreview as SkillImportPreview).fileCount,
            updatedAt: Math.floor(Date.now() / 1000),
            inLibrary: true,
            issues: [],
            sourceKind: String(args.sourceKind ?? 'github'),
            upstreamRepo: 'owner/skills-repo',
            upstreamRef: 'main',
            upstreamSubpath: (args.subpath as string | null) ?? 'skills/code-review',
            upstreamEtag: '"etag-1"',
            lastCheckedAt: Math.floor(Date.now() / 1000),
          };
          return { handled: true, value: pkg };
        }
        case 'search_public_skill_index':
          return { handled: true, value: structuredClone(init.publicSkillSearch) };
        case 'check_skill_updates': {
          const pkgId = String(args.packageId ?? '');
          const matched = (init.skillUpdates as SkillUpdateCheck[]).find((u) => u.packageId === pkgId);
          return {
            handled: true,
            value: matched ?? {
              packageId: pkgId,
              name: 'code-review',
              status: 'up_to_date',
              currentDigest: 'sha256:skill-cr-1',
              upstreamDigest: 'sha256:skill-cr-1',
              upstreamEtag: '"etag-1"',
              preview: null,
              error: null,
              checkedAt: Math.floor(Date.now() / 1000),
            },
          };
        }
        case 'check_all_skill_updates':
          return { handled: true, value: structuredClone(init.skillUpdates) };
        case 'apply_skill_update': {
          const pkg: SkillPackage = {
            id: String(args.packageId ?? 'skill-1'),
            name: 'code-review',
            description: 'Updated from GitHub',
            compatibility: null,
            source: 'https://github.com/owner/skills-repo',
            digest: String(args.expectedNew ?? 'sha256:skill-cr-2'),
            fileCount: 2,
            updatedAt: Math.floor(Date.now() / 1000),
            inLibrary: true,
            issues: [],
            sourceKind: 'github',
            upstreamRepo: 'owner/skills-repo',
            upstreamRef: 'main',
            upstreamSubpath: 'skills/code-review',
            upstreamEtag: '"etag-2"',
            lastCheckedAt: Math.floor(Date.now() / 1000),
          };
          return { handled: true, value: pkg };
        }

        // ---- Quota Alerts ----
        case 'save_skill_draft': {
          const name = String(args.name ?? 'draft-skill').trim() || 'draft-skill';
          const pkg: SkillPackage = {
            id: nextId('skill'),
            name,
            description: String(args.content ?? '').slice(0, 80),
            compatibility: null,
            source: `draft:${name}`,
            digest: `sha256:${nextId('digest')}`,
            fileCount: 1,
            updatedAt: Math.floor(Date.now() / 1000),
            inLibrary: true,
            sourceKind: 'draft',
          };
          return { handled: true, value: pkg };
        }
        case 'list_quota_alerts':
          return { handled: true, value: structuredClone(quotaAlerts) };

        // ---- History FTS5 & Batch Export ----
        case 'start_history_fts_backfill':
        case 'get_history_fts_backfill_progress':
          return { handled: true, value: structuredClone(init.ftsProgress) };
        case 'cancel_history_fts_backfill':
          return { handled: true, value: undefined };
        case 'export_history_sessions_batch': {
          const ids = (args.ids as string[]) ?? [];
          const base = init.batchExport as BatchExportResult;
          return {
            handled: true,
            value: {
              ...base,
              destination: String(args.destination ?? base.destination),
              format: String(args.format ?? base.format),
              requestedCount: ids.length || base.requestedCount,
              exportedCount: ids.length || base.exportedCount,
            },
          };
        }

        // ---- SSH Config Import & Remote Host Health ----
        case 'preview_ssh_config_import':
          return { handled: true, value: structuredClone(init.sshConfigPreview) };
        case 'import_ssh_config_hosts': {
          const selections = (args.selections as SshConfigImportSelection[]) ?? [];
          const preview = init.sshConfigPreview as SshConfigImportPreview;
          const now = nowMs();
          const result: SshConfigImportResult = {
            sourcePath: preview.sourcePath,
            imported: selections.map((sel) => {
              const cand = preview.candidates.find((c) => c.alias === sel.alias);
              return {
                id: nextId('remote'),
                name: sel.name ?? cand?.alias ?? sel.alias,
                host: cand?.hostName ?? sel.alias,
                port: sel.port ?? cand?.port ?? 22,
                user: sel.user ?? cand?.user ?? 'root',
                authMethod: 'key',
                identityFile: cand?.identityFile ?? null,
                sshConfig: cand?.sshConfig ?? null,
                defaultPath: sel.defaultPath ?? null,
                enabled: true,
                createdAt: now,
                updatedAt: now,
              };
            }),
            skipped: [],
            warnings: [],
          };
          return { handled: true, value: result };
        }
        case 'probe_remote_target_health': {
          const targetId = String(args.targetId ?? '');
          const map = init.remoteHealthProbes as Record<string, RemoteProbe>;
          const probe: RemoteProbe = map[targetId] ?? {
            targetId,
            stage: 'ready',
            reachable: true,
            identity: `ubuntu@${targetId}`,
            system: 'Linux',
            home: '/home/ubuntu',
            detail: null,
            os: 'linux',
            pathSep: '/',
            drives: null,
            agentVersion: '1.0.0',
            rttMs: 28,
          };
          return { handled: true, value: structuredClone(probe) };
        }

        case 'plugin:event|listen': {
          if (!hasUpstreamEventBus) {
            const eventName = String(args.event ?? '');
            const handlerId = Number(args.handler);
            if (eventName && Number.isFinite(handlerId)) {
              let set = localEventListeners.get(eventName);
              if (!set) {
                set = new Set();
                localEventListeners.set(eventName, set);
              }
              set.add(handlerId);
            }
            return { handled: true, value: handlerId };
          }
          return { handled: false };
        }
        case 'plugin:event|unlisten': {
          if (!hasUpstreamEventBus) {
            const eventName = String(args.event ?? '');
            const eventId = Number(args.eventId);
            if (eventName && Number.isFinite(eventId)) {
              localEventListeners.get(eventName)?.delete(eventId);
            }
            return { handled: true, value: null };
          }
          return { handled: false };
        }

        default:
          return { handled: false };
      }
    };

    const existing = win.__TAURI_INTERNALS__ ?? {};
    const previousTransform = existing.transformCallback?.bind(existing);
    win.__TAURI_INTERNALS__ = {
      ...existing,
      transformCallback: hasUpstreamEventBus && previousTransform
        ? previousTransform
        : (cb: (event: { payload: unknown }) => void) => {
            const id = ++nextLocalCallbackId;
            localCallbacks.set(id, cb);
            return id;
          },
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        const res = await handleCommand(cmd, args);
        if (res.handled) return withTeamSwitch(res.value);
        if (previousInvoke) return withTeamSwitch(await previousInvoke(cmd, args));
        return null;
      },
    };
  }, seed);
}

/** Emit a synthetic Tauri/DOM event into a page running desktop feature stubs (or browser mode). */
export async function emitSyntheticEvent(page: Page, name: string, payload: unknown): Promise<void> {
  await page.evaluate(
    ({ eventName, eventPayload }) => {
      const win = window as unknown as {
        __emitFeatureEvent?: (n: string, p: unknown) => void;
        __acpEmit?: (n: string, p: unknown) => void;
        __emitEvent?: (n: string, p: unknown) => void;
      };
      if (win.__emitFeatureEvent) {
        win.__emitFeatureEvent(eventName, eventPayload);
      } else if (win.__acpEmit) {
        win.__acpEmit(eventName, eventPayload);
      } else if (win.__emitEvent) {
        win.__emitEvent(eventName, eventPayload);
      } else {
        window.dispatchEvent(new CustomEvent(eventName, { detail: eventPayload }));
      }
    },
    { eventName: name, eventPayload: payload },
  );
}

/** Emit a synthetic `cliora:quota-alert` event (R8) in Playwright tests. */
export async function emitSyntheticQuotaAlert(page: Page, alert: QuotaAlert): Promise<void> {
  await page.evaluate((payload) => {
    const win = window as unknown as {
      __emitQuotaAlert?: (a: QuotaAlert) => void;
      __emitFeatureEvent?: (n: string, p: unknown) => void;
      __acpEmit?: (n: string, p: unknown) => void;
      __emitEvent?: (n: string, p: unknown) => void;
    };
    if (win.__emitQuotaAlert) {
      win.__emitQuotaAlert(payload);
    } else if (win.__emitFeatureEvent) {
      win.__emitFeatureEvent('cliora:quota-alert', payload);
    } else if (win.__acpEmit) {
      win.__acpEmit('cliora:quota-alert', payload);
    } else if (win.__emitEvent) {
      win.__emitEvent('cliora:quota-alert', payload);
    } else {
      window.dispatchEvent(new CustomEvent('cliora:quota-alert', { detail: payload }));
    }
  }, alert);
}

/** Emit a synthetic `cliora:tray-repair` event (e.g. `resourceView: 'quota'`) in Playwright tests. */
export async function emitSyntheticTrayRepair(
  page: Page,
  target: Omit<TrayRepairTarget, 'sequence'>,
): Promise<void> {
  await page.evaluate((payload) => {
    const win = window as unknown as {
      __emitTrayRepair?: (t: Omit<TrayRepairTarget, 'sequence'>) => void;
      __emitFeatureEvent?: (n: string, p: unknown) => void;
      __acpEmit?: (n: string, p: unknown) => void;
      __emitEvent?: (n: string, p: unknown) => void;
    };
    if (win.__emitTrayRepair) {
      win.__emitTrayRepair(payload);
    } else if (win.__emitFeatureEvent) {
      win.__emitFeatureEvent('cliora:tray-repair', payload);
    } else if (win.__acpEmit) {
      win.__acpEmit('cliora:tray-repair', payload);
    } else if (win.__emitEvent) {
      win.__emitEvent('cliora:tray-repair', payload);
    } else {
      window.dispatchEvent(new CustomEvent('cliora:tray-repair', { detail: payload }));
    }
  }, target);
}

/** Unfolds the optional steps of the form of a new team. */
export async function openOptional(form: Page | Locator) {
  for (const name of ['tasks', 'settings']) {
    const part = form.locator(`[data-team-optional="${name}"]`);
    if (!await part.evaluate((node) => (node as HTMLDetailsElement).open)) await part.locator('summary').click();
  }
}
