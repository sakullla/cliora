import type { PromptContext, PromptQuery, PromptPage, PromptDocument, PromptDraft, PromptBatch, PromptBatchResult, PromptImportInput, PromptImportPreview } from '../types/prompts';
import type { EnvGroupDocument, EnvGroupDraft, EnvGroupPage, EnvGroupQuery, LaunchEnvironmentSelection } from '../types/envVars';
import type { BusinessWorkspace, WorkspaceScan, WorkspaceMemberResult, WorkspaceManifestPreview, WorkspaceSessionContext } from '../types/workspaces';
import { afterPending, inOrder } from './orderedCommands';
import { getWriteFaults, getWriteReceipts, rememberWriteFault, rememberWriteReceipt, requestWriteRecovery, unresolvedWrite } from '../features/remote/writeReceipts';
import { detectRemotePathStyle, isAbsoluteRemotePath, isAnchoredRemotePath, isWindowsAbsolutePath, isWindowsDriveLike, normalizeRemotePath, parseRemoteOs, sameRemotePath } from '../features/remote/remotePath';
import { RemoteOperations, remoteCacheDomain, type RemoteCacheDomain, type RemoteOperationOptions } from './remoteOperations';
import type { RemoteApiError } from '../types/native';
import type { MaintenanceResult } from '../types/native';
import type { ConfigurationAction, ConfigurationDescriptor, ConfigurationDraft } from '../types/configuration';
import type { RegisteredToolContext } from '../types/native';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { AccountCapability, AccountImpact, AccountReapplyRequest, AuthAccount, NativeLoginSnapshot } from '../types/accounts';
import type { AgentSnapshot, AgentRequest, AgentResult, PluginTarget, PluginRequest, PluginSnapshot, PluginResult, PluginContents, PluginFile } from '../types/resources';
import type { Bootstrap, CliId, Theme } from '../types/domain';
import type { AttentionSnapshot, NotificationPreferences, NotificationStatus } from '../types/attention';
import type { AcpDependencyChangedEvent, AcpDependencyProbe, AdapterCatalog, ApplyComparison, ApplyOutcome, BatchConnectionCheckResult, CliMaintenanceAction, CommonConfig, CommonSaveResult, Connection, ConnectionCheck, DoctorReport, InstalledToolScanItem, MemoryAggregate, MemoryReadRequest, MemoryReadResult, MemoryDelete, MemoryDocument, MemoryEnable, MemoryList, MemorySave, MemoryTarget, ModelDirectory, NativeImport, NativeInspection, NativePreview, NativeProfile, PreservedProfile, ProfileChoice, RegisteredCommon, RegisteredCommonSaveResult, RegisteredProfile, RegisteredToolWorkspace, Scope, ToolWorkspace } from '../types/native';
import type { CompanionTerminalSnapshot, GitRootInfo, InteractionMode, LaunchMode, LaunchPreview, LaunchRequest, LaunchResult, LaunchSettings, Project, SavedWorkbenchSession, TerminalId, TrayStatus, TwiglaneFeedbackPreview, TwiglaneFeedbackSendOutcome, TwiglaneLinkOutcome, TwiglaneReviewState, WorkbenchCodeStatus, WorkbenchGitContext, WorkbenchWorktree, WorkbenchReplay, WorkbenchSession, WorkbenchTerminalSize, RemoteSessionIndexEntry, WorktreeBase, WorktreeBasePreview, WorktreeCleanupInspection, WorktreeCleanupReport, WorktreeCleanupTarget, WorktreeCopyFiles, WorktreeLedgerEntry, WorktreeMenuStatus, WorktreePrepareCommand, WorktreeDefaultBase } from '../types/launch';
import type { AcpAccessKind, AcpAttachment, AcpCustomAgent, AcpCustomAgentSummary, AcpDraftAttachment, AcpPermissionProfile, AcpPermissionRule, AcpProtocolPreference, AcpRegistryEntry, AcpRegistryFetchResult, AcpRegistrySource, AcpForkPrompt, AcpCheckpointList, AcpQueueChange, AcpQueueOp, AcpRevertPreview, AcpRevertResult, AcpHunkRange, AcpHunkRevertResult, AcpReviewFileDiff, AcpReviewScope, AcpSideQuestionResult, AcpSubagentHistory, AcpUndoResult, AcpWorktreeChanges, AcpWorktreeFileDiff, AcpEndpointSettings, AcpEndpointSummary, CustomAgentHandshakeResult, CustomAgentLaunchOptions, EndpointLaunchOptions, EndpointTest, AcpEvent, AcpFileList, AcpImageFile, AcpMediaBlob, AcpNativeSessionPage, AcpOutgoingRequest, AcpSessionSnapshot, GitHunkActionResult } from '../types/acp';
import type { AcpCatalogSelector, AcpConfigCatalog } from '../features/sessions/acp/acpConfigCatalog';
import type { AcpLaunchPreset, AcpLaunchPresetDraft } from '../types/acpPresets';
import type { LibraryDraft, LibraryItem, LibraryTitle, LibraryKind } from '../types/library';
import type { ScriptAccessOptions, NewSecretExecutor, PromptSecret, PromptSecretPage, PromptSecretReference, SecretAuditEntry, SecretBrokerStatus, SecretCliContext, SecretExecutor, SecretGrant, SecretInstallation, SecretInstallationKind, SecretMcpState, SecretMcpTarget } from '../types/secrets';
import type { GitHubSkillDiscovery, SelectedSkill, SkillImportOutcome, McpDefinition, McpDraft, McpDraftPreview, McpDraftTargetRequest, McpCommitResult, McpPlacement, McpProbeResult, McpProbeTarget, McpTargetRequest, McpTargetResult, NativeMcpStore, NativeRuleFile, PublicSkillSearchResult, RuleTarget, RulePreview, RuleApplyResult, RulePlacement, RuleClientSelection, RuleSyncResult, SkillPackage, SkillImportPreview, SkillInstallation, SkillTargetResult, SkillUpdateCheck, NativeSkillDocument, NativeSkillEntry, SkillTargetPreview, SkillRecoveryIssue, SkillManifest, SkillFileListing, SkillFilePreview } from '../types/resources';
import type { BatchExportResult, FtsBackfillProgress, HistoryDetail, HistoryFilter, HistoryPrice, HistorySearchPreview, HistorySession, RemoteHistorySnapshot, ScanStatus, UsageReport } from '../types/history';
import type { ConflictPreview, PortableImportReport, PortableItem, PortablePreview, SyncStatus, WebdavSetup } from '../types/portable';
import type { QueryConfig, QuotaAlert, UsageCache, UsagePreset, UsageSample, DeleteQueryResult, DraftTestReport, SaveQueryResult, UsageError, UsageQuery, UsageQueryDraft } from '../types/usage';
import type { DirectoryReceipt, LocalRemoteAgentInfo, RemoteCliProbe, RemoteDirectoryListing, RemoteHostPlatform, RemoteProbe, RemoteProject, RemoteTarget, RemoteToolStore, RemoteWriteReceipt, SshConfigImportPreview, SshConfigImportResult, SshConfigImportSelection } from '../types/remote';
import type { ClaimOutcome, CompleteTaskResult, CreateTeamInput, CreateTeamMemberInput, CreateTeamTaskInput, LeaseConflict, MailboxKind, OrchestrationMode, SendMessageResult, SkipTaskMode, TeamActivity, TeamActivityCursor, TeamGraph, TeamListItem, TeamOverview, TeamRecoveryReport, TeamTaskView, TeamBoard, TeamBoardQuery, TeamTaskChoices, TeamUpdate, TeamCreateTasksResult, TeamDetail, TeamLimitsUpdate, TeamMailboxNotice, TeamMailboxRecord, TeamMemberLaunchResult, TeamMemberRecord, TeamRecord, TeamResumeResult, TeamTaskActionResult, TeamTaskRecord, UpdateTeamMemberInput, UpdateTeamTaskInput } from '../types/team';
import type { WorkbenchCompareGroupRecord, WorkbenchEdit, WorkbenchMetaSnapshot, WorkbenchLegacyMetaMigration, WorkbenchMetaMigrationResult, WorkbenchSessionMetaPatch, WorkbenchSessionMetaRecord } from '../types/workbenchMeta';
import type { AcpWorktreeChangedEvent, DevicePermission, IssuedPairingTicket, MobileRemoteChangedEvent, MobileRemoteConfigUpdate, MobileDiagnosticStage, MobileRemoteDiagnosis, MobileRemoteStatus, NotifyChannelDraft, NotifyChannelRecord, NotifyDeliveryResult, PairedDeviceRecord, PtyGridState, RemoteAuditEntry } from '../types/mobileRemote';
import type { GitCommitDraft, GitCommitRequest, GitCommitResult, GitCreatePrRequest, GitCreatePrResult, GitDeliveryStatus, GitMergeWorktreeRequest, GitMergeWorktreeResult, GitPushRequest, GitPushResult } from '../types/gitDelivery';
import type { WorkspaceFileContent, WorkspaceTreeListing } from '../types/workspaceFiles';
import i18n, { bindLanguagePersist } from '../i18n';
import { prepareLocalSecretPrompt } from './secretCommands';
import { errorMessage, PROGRAM_ERROR_CODE } from './feedback';
import { isProgramError, reportProgramError } from './programError';

export function localSessionPrompt(body: string, toolId: string) {
  return prepareLocalSecretPrompt(body, references => command<ScriptAccessOptions>('secret_access_options', { references, toolId }), i18n.language.startsWith('en'));
}

export const nativeAvailable = isTauri();

export const LAUNCH_SETTINGS_EVENT = 'cliora:launch-settings-changed';
/** Emitted when a raw read needs consent. The payload contains display metadata. */
export const SECRET_APPROVAL_EVENT = 'cliora:secret-approval-request';
export const SESSION_CREATED_EVENT = 'cliora:session-created';
export const SESSION_CLOSED_EVENT = 'cliora:session-closed';
export const SESSION_GRID_EVENT = 'cliora:session-grid';
export const ACP_WORKTREE_CHANGED_EVENT = 'cliora:acp-worktree-changed';
export const ACP_DEPENDENCY_CHANGED_EVENT = 'cliora:acp-dependency-changed';
export const MOBILE_REMOTE_CHANGED_EVENT = 'cliora:mobile-remote-changed';
export const TEAM_UPDATED_EVENT = 'cliora:team-updated';
export const TEAM_MAILBOX_EVENT = 'cliora:team-mailbox';
export const USAGE_UPDATED_EVENT = 'cliora:usage-updated';
export const QUOTA_ALERT_EVENT = 'cliora:quota-alert';
function notifyLaunchSettings(settings: LaunchSettings) {
  window.dispatchEvent(new CustomEvent<LaunchSettings>(LAUNCH_SETTINGS_EVENT, { detail: settings }));
}
/** Launch settings edited in the Settings modal stay valid for pages that remain mounted underneath. */
export function onLaunchSettingsChange(listener: (settings: LaunchSettings) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<LaunchSettings>).detail);
  window.addEventListener(LAUNCH_SETTINGS_EVENT, handler);
  return () => window.removeEventListener(LAUNCH_SETTINGS_EVENT, handler);
}

function readError(error: unknown): RemoteApiError {
  if (isProgramError(error)) {
    reportProgramError(error);
    return { code: PROGRAM_ERROR_CODE, message: i18n.t('common.nativeError.program'), action: i18n.t('common.nativeError.programNext') };
  }
  if (typeof error === 'string') {
    return { code: 'native_error', message: error.trim() ? error : i18n.t('common.nativeError.operationFailed'), action: i18n.t('common.nativeError.checkAndRetry') };
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const value = error as Partial<RemoteApiError> & { launchStage?: unknown };
    const rawStage = typeof value.launch_stage === 'string' ? value.launch_stage : typeof value.launchStage === 'string' ? value.launchStage : '';
    const stage = rawStage.trim().toLowerCase();
    const launchStage = stage === 'project_directory' || stage === 'configuration' || stage === 'skills' || stage === 'tool' || stage === 'terminal' ? stage : null;
    return {
      code: typeof value.code === 'string' ? value.code : 'native_error',
      message: typeof value.message === 'string' && value.message.trim() ? value.message
        : typeof value.remote?.message === 'string' && value.remote.message.trim() ? value.remote.message
          : i18n.t('common.nativeError.operationFailed'),
      action: typeof value.action === 'string' ? value.action : i18n.t('common.nativeError.retry'),
      data_directory: typeof value.data_directory === 'string' ? value.data_directory : null,
      ...(launchStage ? { launch_stage: launchStage } : {}),
      ...(value.remote ? { remote: value.remote, action: value.remote.action } : {}),
    };
  }
  return { code: 'native_error', message: i18n.t('common.nativeError.unavailable'), action: i18n.t('common.nativeError.reopen') };
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    const result = await invoke<T>(name, args);
    if (name === 'list_remote_directories') {
      const listing = result as RemoteDirectoryListing | null;
      const requested = typeof args?.parent === 'string' ? args.parent : '';
      const validParent = !!listing && typeof listing.parent === 'string' && (
        requested === ''
          ? (listing.parent === '' || isAbsoluteRemotePath(listing.parent))
          : isAnchoredRemotePath(requested)
            ? isAbsoluteRemotePath(listing.parent)
            : sameRemotePath(listing.parent, requested)
      );
      if (!listing || !validParent || !Array.isArray(listing.items) || listing.items.length > 200
        || listing.items.some(item => typeof item !== 'string') || typeof listing.truncated !== 'boolean') {
        throw { code: 'remote_directory_response', message: i18n.t('home.remote.invalidDirectoryResponse'), action: i18n.t('common.nativeError.checkAndRetry') };
      }
    }
    return result;
  } catch (error) {
    throw readError(error);
  }
}

/** The first key is submitted immediately. Later input, including quick input and protocol
 * replies, must wait for this session's preceding native write. */
const writeWorkbenchSession = (sessionId: string, dataBase64: string): Promise<void> =>
  inOrder(`workbench:${sessionId}`, () => command<void>('write_workbench_session', { sessionId, dataBase64 }));

/** All saved settings are one record; its writes return the whole record. */
const PREFERENCES = 'preferences';
const WEBDAV = 'webdav';
const draftKey = (sessionId: string) => `draft:${sessionId}`;
/** One folder's record never waits for another's; `directoryReceipts.ts` merges a late list by version. */
const receiptKey = (id: string) => `directory-receipt:${id}`;

/** Failures that say the host could not be reached or refused the login, not that one operation went wrong.
 * Includes both legacy reasons and T4 normalized probe stages (`auth_failed`, `timeout`, `unreachable`),
 * while intentionally excluding `remote_path` so path-only issues do not mark a reachable host offline. */
const hostUnreachable = new Set([
  'connect',
  'authentication',
  'host_key',
  'auth_failed',
  'timeout',
  'unreachable',
]);
/**
 * What this run already learned about each host. Results come from operations the user started; nothing
 * is probed to fill the map, and a host without an entry has not been checked.
 */
export type RemoteHostResult = 'ok' | 'failed';
export type RemoteHostHealth = {
  status: RemoteHostResult;
  rttMs?: number | null;
  stage?: string | null;
  detail?: string | null;
  probedAt?: number;
};
let remoteHostResults: ReadonlyMap<string, RemoteHostResult> = new Map();
let remoteHostHealthMap: ReadonlyMap<string, RemoteHostHealth> = new Map();
const remoteHostResultListeners = new Set<() => void>();
export const getRemoteHostResults = () => remoteHostResults;
export const getRemoteHostHealth = () => remoteHostHealthMap;
export const subscribeRemoteHostResults = (listener: () => void) => { remoteHostResultListeners.add(listener); return () => { remoteHostResultListeners.delete(listener); }; };
export const subscribeRemoteHostHealth = subscribeRemoteHostResults;
function setRemoteHostResult(
  targetId: string,
  result: RemoteHostResult | null,
  meta?: { rttMs?: number | null; stage?: string | null; detail?: string | null },
) {
  const prevResult = remoteHostResults.get(targetId) ?? null;
  const prevHealth = remoteHostHealthMap.get(targetId) ?? null;
  const nextHealth: RemoteHostHealth | null = result
    ? {
        status: result,
        rttMs: meta && 'rttMs' in meta ? (meta.rttMs ?? null) : (result === 'ok' ? (prevHealth?.rttMs ?? null) : null),
        stage: meta && 'stage' in meta ? (meta.stage ?? null) : (result === prevResult ? prevHealth?.stage ?? null : null),
        detail: meta && 'detail' in meta ? (meta.detail ?? null) : (result === prevResult ? prevHealth?.detail ?? null : null),
        probedAt: Date.now(),
      }
    : null;
  const healthChanged =
    (prevHealth?.status ?? null) !== (nextHealth?.status ?? null)
    || (prevHealth?.rttMs ?? null) !== (nextHealth?.rttMs ?? null)
    || (prevHealth?.stage ?? null) !== (nextHealth?.stage ?? null)
    || (prevHealth?.detail ?? null) !== (nextHealth?.detail ?? null);
  if (prevResult === result && !healthChanged && !meta) return;
  const next = new Map(remoteHostResults);
  const nextMap = new Map(remoteHostHealthMap);
  if (result && nextHealth) {
    next.set(targetId, result);
    nextMap.set(targetId, nextHealth);
  } else {
    next.delete(targetId);
    nextMap.delete(targetId);
  }
  remoteHostResults = next;
  remoteHostHealthMap = nextMap;
  for (const listener of remoteHostResultListeners) listener();
}
// The settings page and host switcher can ask about the same host at
// once. Share only the live request for the same saved connection.
const pendingHealth = new Map<string, Promise<RemoteProbe | null>>();
function probeRemoteTargetHealth(targetId: string): Promise<RemoteProbe | null> {
  const pending = pendingHealth.get(targetId);
  if (pending) return pending;
  const targetRevision = remoteRevisions.get(targetId);
  const current = () => remoteRevisions.get(targetId) === targetRevision && pendingHealth.get(targetId) === request;
  const request: Promise<RemoteProbe | null> = command<RemoteProbe>('probe_remote_target_health', { targetId, targetRevision })
    .then((probe) => {
      if (!current() || !probe || typeof probe.reachable !== 'boolean' || (probe.targetId && probe.targetId !== targetId)) return null;
      const connected = probe.reachable || probe.stage === 'remote_path';
      if (connected || hostUnreachable.has(probe.stage)) {
        setRemoteHostResult(targetId, connected ? 'ok' : 'failed', {
          rttMs: typeof probe.rttMs === 'number' ? probe.rttMs : null,
          stage: probe.stage ?? null,
          detail: probe.detail ?? null,
        });
      }
      return probe;
    }, (error) => {
      if (!current()) return null;
      const err = error as { remote?: { reason?: string; stage?: string; message?: string } } | null;
      const stage = err?.remote?.reason || err?.remote?.stage;
      if (stage && hostUnreachable.has(stage)) {
        setRemoteHostResult(targetId, 'failed', { rttMs: null, stage, detail: err?.remote?.message ?? null });
      }
      throw error;
    }).finally(() => {
      if (pendingHealth.get(targetId) === request) pendingHealth.delete(targetId);
    });
  pendingHealth.set(targetId, request);
  return request;
}

function remoteTransport<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = command<T>(name, args);
  const operation = args.operation as { targetId?: string; targetRevision?: number | null } | undefined;
  const targetId = operation?.targetId;
  const test = name === 'test_remote_target';
  if (!targetId || !(test || name === 'list_remote_sessions' || cachedRemoteReads.has(name))) return result;
  // An edited draft or a host saved again meanwhile is not the host this result describes.
  const current = () => remoteRevisions.has(targetId) && remoteRevisions.get(targetId) === operation.targetRevision;
  void result.then((payload) => {
    if (!current()) return;
    if (test && payload && typeof payload === 'object') {
      const probe = payload as Partial<RemoteProbe>;
      setRemoteHostResult(targetId, 'ok', {
        rttMs: typeof probe.rttMs === 'number' ? probe.rttMs : null,
        stage: probe.stage ?? null,
        detail: probe.detail ?? null,
      });
    } else {
      setRemoteHostResult(targetId, 'ok');
    }
  }, (error) => {
    const err = error as { message?: string; remote?: { reason?: string; stage?: string; message?: string } } | null;
    const reason = err?.remote?.reason ?? '';
    if (current() && (hostUnreachable.has(reason) || (test && reason !== 'cancelled'))) {
      setRemoteHostResult(targetId, 'failed', {
        rttMs: null,
        stage: reason || err?.remote?.stage || null,
        detail: err?.remote?.message || err?.message || null,
      });
    }
  });
  return result;
}

const remoteOperations = new RemoteOperations(remoteTransport);
const draftBaselines = new Map<string, Record<string, string>>();
const transactionalWrites = new Set(['save_prompt', 'apply_prompt_batch', 'delete_prompt', 'save_remote_library_item', 'delete_remote_library_item', 'sync_remote_rule_clients', 'save_remote_tool_store', 'delete_remote_tool_profile', 'save_remote_resource_store', 'import_remote_skill_directory', 'save_configuration_draft']);
const versionedReads = new Set(['query_prompts', 'get_prompt', 'preview_prompt_import', 'get_remote_tool_store', 'get_remote_resource_store', 'list_remote_resource_stores', 'list_remote_library_items', 'list_remote_rule_placements', 'begin_configuration_draft']);

const remoteIdentityListeners = new Set<() => void>();
export const subscribeRemoteIdentity = (listener: () => void) => { remoteIdentityListeners.add(listener); return () => { remoteIdentityListeners.delete(listener); }; };
const remoteViewIdentities = new Map<string, number>();
const remoteConnectionKeys = new Map<string, string>();
const rememberedRemoteTargets = new Map<string, RemoteTarget>();
const remoteHostPlatforms = new Map<string, RemoteHostPlatform>();
let remoteTargetObservation = 0;
let listedRemoteTargets: RemoteTarget[] = [];
/** Reading the list can change every host at once; subscribers hear about it once. */
let identityBatch: { changed: boolean } | null = null;
function notifyRemoteIdentity() {
  if (identityBatch) { identityBatch.changed = true; return; }
  for (const listener of remoteIdentityListeners) listener();
}
const remoteTargetObservations = new Map<string, number>();
export const getRemoteIdentity = (targetId: string | null | undefined) => `${targetId ?? 'local'}:${remoteViewIdentities.get(targetId ?? '') ?? ''}`;
export const getRemoteHostPlatform = (targetId: string | null | undefined): RemoteHostPlatform | null =>
  targetId ? (remoteHostPlatforms.get(targetId) ?? null) : null;
export function rememberRemoteHostPlatform(targetId: string, patch: Partial<RemoteHostPlatform>): RemoteHostPlatform | null {
  if (!targetId) return null;
  const existing = remoteHostPlatforms.get(targetId);
  const nextDrives = patch.drives
    ? [...new Set(patch.drives.filter(item => isWindowsDriveLike(item)).map(item => normalizeRemotePath(item, 'windows')))]
    : existing?.drives;
  const nextOs = patch.os ?? existing?.os ?? null;
  const nextHome = patch.home !== undefined ? patch.home : existing?.home;
  const nextStyle = patch.pathStyle
    ?? (nextOs === 'windows' ? 'windows' : nextOs ? 'posix' : undefined)
    ?? (nextDrives && nextDrives.length > 0 ? 'windows' : undefined)
    ?? (nextHome ? detectRemotePathStyle(nextHome) : undefined)
    ?? existing?.pathStyle
    ?? 'posix';
  const merged: RemoteHostPlatform = {
    os: nextOs,
    pathStyle: nextStyle,
    ...(nextHome !== undefined ? { home: nextHome } : {}),
    ...(nextDrives !== undefined ? { drives: nextDrives } : {}),
    ...(patch.agentVersion !== undefined ? { agentVersion: patch.agentVersion } : existing?.agentVersion !== undefined ? { agentVersion: existing.agentVersion } : {}),
  };
  remoteHostPlatforms.set(targetId, merged);
  return merged;
}
function rememberRemoteTarget(target: RemoteTarget, authenticationMayHaveChanged = true, observation = ++remoteTargetObservation) {
  const knownRevision = remoteRevisions.get(target.id);
  if (knownRevision !== undefined && (target.updatedAt < knownRevision
    || (target.updatedAt === knownRevision && observation < (remoteTargetObservations.get(target.id) ?? 0)))) return rememberedRemoteTargets.get(target.id) ?? target;
  remoteTargetObservations.set(target.id, observation);
  rememberedRemoteTargets.set(target.id, target);
  if (target.defaultPath && isWindowsAbsolutePath(target.defaultPath) && !remoteHostPlatforms.has(target.id)) {
    rememberRemoteHostPlatform(target.id, { pathStyle: 'windows' });
  }
  // Name-only saves preserve connection/recovery authority. Accept their
  // metadata without invalidating warm reads or notifying identity consumers.
  if (target.updatedAt === knownRevision) return target;
  const connectionKey = JSON.stringify([target.host, target.port, target.user, target.authMethod, target.identityFile, target.sshConfig, target.enabled]);
  if (remoteConnectionKeys.get(target.id) !== connectionKey || authenticationMayHaveChanged) remoteViewIdentities.set(target.id, target.updatedAt);
  remoteConnectionKeys.set(target.id, connectionKey);
  remoteRevisions.set(target.id, target.updatedAt);
  remoteHostPlatforms.delete(target.id);
  if (target.defaultPath && isWindowsAbsolutePath(target.defaultPath)) {
    rememberRemoteHostPlatform(target.id, { pathStyle: 'windows' });
  }
  remoteOperations.invalidate(target.id);
  pendingHealth.delete(target.id);
  setRemoteHostResult(target.id, null);
  notifyRemoteIdentity();
  return target;
}
const cachedRemoteReads = new Set(['query_prompts', 'list_remote_rule_placements', 'list_remote_library_items', 'list_remote_directories', 'probe_remote_cli', 'probe_remote_clis', 'acp_dependency_probe', 'get_remote_tool_store', 'get_remote_resource_store', 'list_remote_resource_stores', 'list_remote_native_history', 'list_remote_native_history_snapshot', 'get_remote_native_history']);
const remoteRevisions = new Map<string, number>();

function readDomainsFor(name: string, args: Record<string, unknown>): RemoteCacheDomain[] {
  switch (name) {
    case 'list_remote_directories':
      return [remoteCacheDomain.directories];
    case 'probe_remote_cli':
    case 'probe_remote_clis':
    case 'acp_dependency_probe':
      return [remoteCacheDomain.cliProbes];
    case 'get_remote_tool_store':
    case 'begin_configuration_draft': {
      const toolId = typeof args.toolId === 'string'
        ? args.toolId
        : typeof (args.request as { toolId?: unknown } | undefined)?.toolId === 'string'
          ? (args.request as { toolId: string }).toolId
          : '';
      return toolId ? [remoteCacheDomain.toolStore(toolId)] : [];
    }
    case 'get_remote_resource_store': {
      const toolId = typeof args.toolId === 'string' ? args.toolId : '';
      const kind = typeof args.kind === 'string' ? args.kind : '';
      return toolId && kind ? [remoteCacheDomain.resources(toolId, kind)] : [];
    }
    case 'list_remote_resource_stores': {
      const kind = typeof args.kind === 'string' ? args.kind : '';
      const toolIds = Array.isArray(args.toolIds) ? args.toolIds.filter((item): item is string => typeof item === 'string') : [];
      return kind ? toolIds.map(toolId => remoteCacheDomain.resources(toolId, kind)) : [];
    }
    case 'list_remote_library_items':
    case 'list_remote_rule_placements':
      return [remoteCacheDomain.libraryAndRules];
    case 'query_prompts':
    case 'get_prompt':
    case 'preview_prompt_import':
      return [remoteCacheDomain.prompts];
    case 'list_remote_native_history':
    case 'list_remote_native_history_snapshot':
    case 'get_remote_native_history':
      return [remoteCacheDomain.history];
    default:
      return [];
  }
}

function writeInvalidationFor(name: string, args: Record<string, unknown>): 'all' | RemoteCacheDomain[] {
  switch (name) {
    case 'create_remote_directory':
      return [remoteCacheDomain.directories];
    case 'maintain_remote_cli':
      return [remoteCacheDomain.cliProbes];
    case 'save_remote_tool_store': {
      const toolId = typeof args.toolId === 'string' ? args.toolId : '';
      return toolId ? [remoteCacheDomain.toolStore(toolId), remoteCacheDomain.resources(toolId, 'mcp')] : 'all';
    }
    case 'delete_remote_tool_profile': {
      const toolId = typeof args.toolId === 'string' ? args.toolId : '';
      return toolId ? [remoteCacheDomain.toolStore(toolId)] : 'all';
    }
    case 'save_configuration_draft': {
      const toolId = typeof (args.draft as { profile?: { tool?: unknown } } | undefined)?.profile?.tool === 'string'
        ? (args.draft as { profile: { tool: string } }).profile.tool
        : '';
      return toolId ? [remoteCacheDomain.toolStore(toolId), remoteCacheDomain.resources(toolId, 'mcp')] : 'all';
    }
    case 'save_remote_resource_store': {
      const toolId = typeof args.toolId === 'string' ? args.toolId : '';
      const kind = typeof args.kind === 'string' ? args.kind : '';
      if (!toolId || !kind) return 'all';
      return kind === 'mcp'
        ? [remoteCacheDomain.resources(toolId, kind), remoteCacheDomain.toolStore(toolId)]
        : [remoteCacheDomain.resources(toolId, kind)];
    }
    case 'operate_remote_plugin': {
      const toolId = (args.request as { target?: { toolId?: string } } | undefined)?.target?.toolId;
      return toolId ? ['plugins', 'skills', 'agents'].map(kind => remoteCacheDomain.resources(toolId, kind)) : 'all';
    }
    case 'import_remote_skill_directory': {
      const toolId = typeof args.toolId === 'string' ? args.toolId : '';
      return toolId ? [remoteCacheDomain.resources(toolId, 'skills')] : 'all';
    }
    case 'save_remote_library_item': {
      const kind = (args.draft as { kind?: unknown } | undefined)?.kind;
      return kind === 'rule'
        ? [remoteCacheDomain.libraryAndRules]
        : [remoteCacheDomain.libraryAndRules, remoteCacheDomain.prompts];
    }
    case 'delete_remote_library_item':
      return [remoteCacheDomain.libraryAndRules, remoteCacheDomain.prompts];
    case 'sync_remote_rule_clients':
      return [remoteCacheDomain.libraryAndRules];
    case 'save_prompt':
    case 'apply_prompt_batch':
    case 'delete_prompt':
      return [remoteCacheDomain.prompts, remoteCacheDomain.libraryAndRules];
    case 'launch_cli':
    case 'resume_remote_history_session':
    case 'close_workbench_session':
    case 'upload_session_files':
      return [];
    case 'inspect_remote_write':
      return 'all';
    default:
      return 'all';
  }
}

function remoteCommand<T>(name: string, args: Record<string, unknown>, kind: 'read' | 'write', options?: RemoteOperationOptions<T>): Promise<T> {
  const target = args.target as RemoteTarget | undefined;
  const targetId = typeof args.targetId === 'string' ? args.targetId : target?.id ?? options?.targetId ?? '';
  const cacheable = kind === 'read' && cachedRemoteReads.has(name);
  // Refresh is request policy, never part of the resource identity.
  const identityArgs = (name === 'list_remote_native_history' || name === 'list_remote_native_history_snapshot') ? { ...args, refresh: false } : args;
  const transactional = kind === 'write' && transactionalWrites.has(name);
  const unresolved = transactional && getWriteReceipts().find(item => item.targetId === targetId && unresolvedWrite(item));
  const undiscovered = transactional && getWriteFaults().some(item => item.targetId === targetId);
  if (unresolved || undiscovered) {
    const error = { message: i18n.t('common.remoteWrite.unknown'), action: i18n.t('common.remoteWrite.open'), ...(unresolved ? { remote: { receipt: unresolved } } : {}) };
    window.dispatchEvent(new CustomEvent('cliora:remote-write', { detail: { targetId, error } }));
    if (undiscovered) requestWriteRecovery(targetId);
    return Promise.reject(error);
  }
  const targetRevision = options?.targetRevision ?? target?.updatedAt ?? remoteRevisions.get(targetId);
  const readDomains = kind === 'read' ? (options?.domains ?? readDomainsFor(name, args)) : undefined;
  const invalidateAfterWrite = () => {
    if (!targetId) return;
    const scope = writeInvalidationFor(name, args);
    if (scope === 'all') remoteOperations.invalidate(targetId);
    else if (scope.length > 0) remoteOperations.invalidateDomains(targetId, scope);
  };
  const result = remoteOperations.start<T>(name, identityArgs, targetId, kind, {
    targetRevision: target?.updatedAt ?? remoteRevisions.get(targetId),
    ...(kind === 'write' ? { expectedFiles: {} } : {}),
    captureVersions: versionedReads.has(name) || transactionalWrites.has(name),
    ...(cacheable ? { shareKey: name, cacheTtlMs: 30_000, domains: readDomains } : {}),
    ...options,
    fresh: options?.fresh || args.refresh === true,
    onVersions: versions => {
      options?.onVersions?.(versions);
    },
  }).promise;
  return kind === 'write' ? result.then(value => { invalidateAfterWrite(); return value; }).catch(error => {
    if (error?.remote?.receipt || error?.remote?.outcome === 'unknown') invalidateAfterWrite();
    if (error?.remote?.receipt) rememberWriteReceipt(error.remote.receipt);
    else if (transactional && typeof targetRevision === 'number') rememberWriteFault(targetId, targetRevision);
    window.dispatchEvent(new CustomEvent('cliora:remote-write', { detail: { targetId, error } }));
    throw error;
  }) : result;
}

/** Resolve the managing target of a `remote:<id>` project key; '' when unknown.
 * Session-scoped remote commands reuse the same resolution as session close. */
async function remoteTargetIdForProject(projectId: string): Promise<string> {
  const projects = await command<RemoteProject[]>('list_remote_projects', { targetId: null });
  return projects.find(item => `remote:${item.id}` === projectId)?.targetId ?? '';
}

// Share only overlapping reads. Settled workspace data is always read again so
// external configuration edits and account bindings remain visible.
const installationScans = new Map<boolean, Promise<InstalledToolScanItem[]>>();

function sharedRead<K, V>(reads: Map<K, Promise<V>>, key: K, start: () => Promise<V>) {
  const existing = reads.get(key);
  if (existing) return existing;
  const request = start().finally(() => { if (reads.get(key) === request) reads.delete(key); });
  reads.set(key, request);
  return request;
}

const workspaceReads = new Map<string, Promise<RegisteredToolWorkspace>>();
const contextReads = new Map<string, Promise<RegisteredToolContext>>();
function readToolContext(toolId: string, scope: Scope, projectPath?: string, fresh = false) {
  const args = { toolId, scope, projectPath: projectPath || null };
  if (fresh) return command<RegisteredToolContext>('get_registered_tool_context', args);
  const key = JSON.stringify(args);
  return sharedRead(contextReads, key, () => command<RegisteredToolContext>('get_registered_tool_context', args));
}
function readWorkspace(toolId: string, scope: Scope, projectPath?: string, summary = false, fresh = false) {
  const args = { toolId, scope, projectPath: projectPath || null, summary, fresh };
  if (fresh) return command<RegisteredToolWorkspace>('get_registered_tool_workspace', args);
  const key = JSON.stringify(args);
  return sharedRead(workspaceReads, key, () => command<RegisteredToolWorkspace>('get_registered_tool_workspace', args));
}

/** Preserve quota-specific stage and retry metadata instead of reducing to ApiError. */
async function usageCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'stage' in error && 'code' in error && 'message' in error) {
      throw error;
    }
    const failure: UsageError = {
      code: 'storage', stage: 'ipc', message: errorMessage(readError(error)),
      retryAfterSeconds: null, metricId: null,
    };
    throw failure;
  }
}

/** Feature modules add named wrappers here; components never invoke arbitrary commands. */
const MAX_PROMPT_BASELINES = 256;
const promptBaselines = new Map<string, Record<string, string>>();
function setPromptBaseline(key: string, value: Record<string, string>) {
  if (promptBaselines.has(key)) promptBaselines.delete(key);
  promptBaselines.set(key, value);
  while (promptBaselines.size > MAX_PROMPT_BASELINES) {
    const oldest = promptBaselines.keys().next().value;
    if (oldest === undefined) break;
    promptBaselines.delete(oldest);
  }
}
const promptPaths = ['$HOME/.cliora/library.json', '$HOME/.cliora/prompts-v1.json'];
function promptCommand<T>(name: string, context: PromptContext, args: Record<string, unknown>, kind: 'read' | 'write', options?: RemoteOperationOptions<T>): Promise<T> {
  const targetId = context.targetId && context.targetId !== 'local' ? context.targetId : null;
  if (!targetId) return command<T>(name, { ...args, targetId: null });
  const identity = getRemoteIdentity(targetId);
  const sourceKey = `${identity}:source`;
  const draft = args.draft as PromptDraft | undefined;
  const batch = args.batch as PromptBatch | undefined;
  const id = draft?.id ?? args.id;
  const version = draft?.expectedVersion ?? args.expectedVersion;
  const documentKey = typeof id === 'string' && typeof version === 'number' ? `${identity}:document:${id}:${version}` : '';
  const writeKey = batch ? `${identity}:batch:${batch.operationId}` : documentKey || sourceKey;
  const expectedFiles = kind === 'write' ? options?.expectedFiles ?? promptBaselines.get(writeKey) ?? promptBaselines.get(sourceKey) : undefined;
  if (kind === 'write' && (!expectedFiles || promptPaths.some(path => !(path in expectedFiles)))) {
    return Promise.reject({ message: i18n.t('prompts.baselineMissing'), action: i18n.t('prompts.retry') });
  }
  if (kind === 'write' && batch && expectedFiles && !promptBaselines.has(writeKey)) setPromptBaseline(writeKey, { ...expectedFiles });
  let observed: Record<string, string> = {};
  return remoteCommand<T>(name, { ...args, targetId }, kind, { ...options, ...(expectedFiles ? { expectedFiles } : {}), onVersions: versions => { observed = { ...versions }; options?.onVersions?.(versions); } }).then(value => {
    if (getRemoteIdentity(targetId) !== identity || promptPaths.some(path => !(path in observed))) return value;
    const result = value as { id?: string; version?: number; operationId?: string; writeApplied?: boolean } | null;
    // A read/confirmed write may inform future actions. An unsuccessful or receipt-only
    // batch must not silently rebase an existing preview onto unrelated remote changes.
    if (kind === 'read' || name !== 'apply_prompt_batch' || result?.writeApplied) {
      setPromptBaseline(sourceKey, observed);
      if (result?.id && typeof result.version === 'number') setPromptBaseline(`${identity}:document:${result.id}:${result.version}`, observed);
      if (result?.operationId) setPromptBaseline(`${identity}:batch:${result.operationId}`, observed);
    }
    return value;
  });
}

export const native = {
  queryPrompts: (context: PromptContext, query: PromptQuery, options?: RemoteOperationOptions<PromptPage>) => promptCommand<PromptPage>('query_prompts', context, { query: { ...query, workspaceId: context.workspaceId ?? query.workspaceId ?? null, repositoryId: context.repositoryId ?? query.repositoryId ?? null } }, 'read', options),
  getPrompt: (context: PromptContext, id: string, expectedVersion: number | null = null, options?: RemoteOperationOptions<PromptDocument>) => promptCommand<PromptDocument>('get_prompt', context, { id, expectedVersion }, 'read', options),
  savePrompt: (context: PromptContext, draft: PromptDraft, options?: RemoteOperationOptions<PromptDocument>) => promptCommand<PromptDocument>('save_prompt', context, { draft }, 'write', options),
  applyPromptBatch: (context: PromptContext, batch: PromptBatch, options?: RemoteOperationOptions<PromptBatchResult>) => promptCommand<PromptBatchResult>('apply_prompt_batch', context, { batch }, 'write', options),
  previewPromptImport: (context: PromptContext, input: PromptImportInput, options?: RemoteOperationOptions<PromptImportPreview>) => promptCommand<PromptImportPreview>('preview_prompt_import', context, { input }, 'read', options),
  deletePrompt: (context: PromptContext, id: string, expectedVersion: number, options?: RemoteOperationOptions) => promptCommand<void>('delete_prompt', context, { id, expectedVersion }, 'write', options),
  recordPromptUsage: (context: PromptContext, id: string, favorite: boolean | null, used: boolean) => command<void>('record_prompt_usage', { targetId: context.targetId && context.targetId !== 'local' ? context.targetId : null, id, favorite, used }),
  // Environment variable groups: plain entries live in SQLite, secret-flagged entries live strictly
  // in the local CredentialStore and are revealed only on explicit user action during editing.
  queryEnvGroups: (query: EnvGroupQuery = {}) => command<EnvGroupPage>('query_env_groups', { query }),
  getEnvGroup: (id: string, expectedVersion: number | null = null) =>
    command<EnvGroupDocument>('get_env_group', expectedVersion !== null ? { id, expectedVersion } : { id }),
  saveEnvGroup: (draft: EnvGroupDraft) => command<EnvGroupDocument>('save_env_group', { draft }),
  deleteEnvGroup: (id: string, expectedVersion: number | null = null) =>
    command<void>('delete_env_group', expectedVersion !== null ? { id, expectedVersion } : { id }),
  recordEnvGroupUsage: (id: string, options: { favorite?: boolean; used?: boolean } = {}) =>
    command<void>('record_env_group_usage', {
      id,
      ...(options.favorite !== undefined ? { favorite: options.favorite } : {}),
      ...(options.used !== undefined ? { used: options.used } : {}),
    }),
  setEnvGroupAutoAttach: (id: string, autoAttach: boolean) =>
    command<EnvGroupDocument>('set_env_group_auto_attach', { id, autoAttach }),
  revealEnvGroupSecret: (id: string, key: string) => command<string>('reveal_env_group_secret', { id, key }),
  // Prompt secrets are device-local: these wrappers never carry a target id, so a
  // remote library context cannot create, list or resolve a local secret.
  listPromptSecretPage: (search: string, offset: number, references: string) => command<PromptSecretPage>('list_prompt_secret_page', { search, offset, references }),
  listPromptSecrets: () => command<PromptSecret[]>('list_prompt_secrets'),
  createPromptSecret: (alias: string, value: string, referenceId?: string) => command<PromptSecret>('create_prompt_secret', { alias, value, referenceId }),
  renamePromptSecret: (id: string, expectedVersion: number, alias: string) => command<PromptSecret>('rename_prompt_secret', { id, expectedVersion, alias }),
  updatePromptSecretValue: (id: string, expectedVersion: number, value: string) => command<PromptSecret>('update_prompt_secret_value', { id, expectedVersion, value }),
  deletePromptSecret: (id: string, expectedVersion: number) => command<void>('delete_prompt_secret', { id, expectedVersion }),
  resolvePromptSecretReferences: (body: string) => command<PromptSecretReference[]>('resolve_prompt_secret_references', { body }),
  // Broker registry. Executors, installations and grants are local metadata; none
  // of these wrappers takes or returns a secret value.
  listSecretExecutors: () => command<SecretExecutor[]>('list_secret_executors'),
  saveSecretExecutor: (executor: NewSecretExecutor) => command<SecretExecutor>('save_secret_executor', { executor }),
  deleteSecretExecutor: (id: string) => command<void>('delete_secret_executor', { id }),
  listSecretInstallations: () => command<SecretInstallation[]>('list_secret_installations'),
  createSecretInstallation: (label: string, kind: SecretInstallationKind, targetId: string | null) => command<SecretInstallation>('create_secret_installation', { label, kind, targetId }),
  revokeSecretInstallation: (id: string) => command<void>('revoke_secret_installation', { id }),
  restoreCliInstallation: (id: string) => command<void>('restore_cli_installation', { id }),
  deleteCliInstallation: (id: string) => command<void>('delete_cli_installation', { id }),
  listSecretGrants: (secretId?: string) => command<SecretGrant[]>('list_secret_grants', { secretId }),
  grantSecretUsage: (installationId: string, secretId: string, executorId: string) => command<void>('grant_secret_usage', { installationId, secretId, executorId }),
  revokeSecretUsage: (installationId: string, secretId: string, executorId: string) => command<void>('revoke_secret_usage', { installationId, secretId, executorId }),
  secretBrokerStatus: () => command<SecretBrokerStatus>('secret_broker_status'),
  /** Answers one read approval by id. A repeated or unknown id answers nothing. */
  answerPromptSecretApproval: (approvalId: string, accepted: boolean, rememberSession?: boolean) =>
    command<void>('answer_prompt_secret_approval', { approvalId, accepted, ...(rememberSession && { rememberSession: true }) }),
  listSecretAudit: (limit: number) => command<SecretAuditEntry[]>('list_secret_audit', { limit }),
  secretAccessOptions: (secretId?: string) => command<ScriptAccessOptions>('secret_access_options', { secretId }),
  setSecretDirectRead: (secretId: string, enabled: boolean) => command<void>('set_secret_direct_read', { secretId, enabled }),
  secretCliContext: () => command<SecretCliContext>('secret_cli_context'),
  // The secret MCP entry is per target and goes through the shared MCP preview,
  // commit and compare-and-swap flow. Status keeps placement, protocol health and
  // registry capability apart, so no wrapper turns a written entry into a claim.
  secretMcpStatus: (target: SecretMcpTarget) => command<SecretMcpState>('secret_mcp_status', { target }),
  setSecretMcpEnabled: (target: SecretMcpTarget, enabled: boolean) => command<SecretMcpState>('set_secret_mcp_enabled', { target, enabled }),
  checkSecretMcpHealth: (target: SecretMcpTarget) => command<SecretMcpState>('check_secret_mcp_health', { target }),
  revokeSecretMcpInstallation: (target: SecretMcpTarget) => command<SecretMcpState>('revoke_secret_mcp_installation', { target }),
  previewWorkspaceLink: (url: string) => command<WorkspaceManifestPreview>('preview_workspace_link', { url }),
  listBusinessWorkspaces: () => command<BusinessWorkspace[]>('list_business_workspaces'),
  createBusinessWorkspace: (name: string) => command<BusinessWorkspace>('create_business_workspace', { name }),
  renameBusinessWorkspace: (workspaceId: string, name: string, expectedVersion: number) => command<BusinessWorkspace>('rename_business_workspace', { workspaceId, name, expectedVersion }),
  deleteBusinessWorkspace: (workspaceId: string) => command<void>('delete_business_workspace', { workspaceId }),
  scanWorkspaceRepositories: (paths: string[], operationId: string, recursive: boolean) => command<WorkspaceScan>('scan_workspace_repositories', { paths, operationId, recursive }),
  cancelWorkspaceScan: (operationId: string) => command<void>('cancel_workspace_scan', { operationId }),
  addWorkspaceRepositories: (workspaceId: string, paths: string[], expectedVersion: number) => command<WorkspaceMemberResult[]>('add_workspace_repositories', { workspaceId, paths, expectedVersion }),
  removeWorkspaceRepository: (workspaceId: string, repositoryId: string, expectedVersion: number) => command<BusinessWorkspace>('remove_workspace_repository', { workspaceId, repositoryId, expectedVersion }),
  favoriteWorkspaceRepository: (workspaceId: string, repositoryId: string, favorite: boolean) => command<BusinessWorkspace>('favorite_workspace_repository', { workspaceId, repositoryId, favorite }),
  relinkWorkspaceRepository: (workspaceId: string, repositoryId: string, path: string, expectedVersion: number) => command<BusinessWorkspace>('relink_workspace_repository', { workspaceId, repositoryId, path, expectedVersion }),
  previewWorkspaceManifest: (path: string) => command<WorkspaceManifestPreview>('preview_workspace_manifest', { path }),
  attachWorkspaceManifest: (path: string, expectedDigest: string, replace: boolean) => command<BusinessWorkspace>('attach_workspace_manifest', { path, expectedDigest, replace }),
  exportWorkspaceManifest: (workspaceId: string, path: string, expectedVersion: number) => command<BusinessWorkspace>('export_workspace_manifest', { workspaceId, path, expectedVersion }),
  refreshWorkspaceManifest: (workspaceId: string) => command<BusinessWorkspace>('refresh_workspace_manifest', { workspaceId }),
  listWorkspaceSessionContexts: () => command<WorkspaceSessionContext[]>('list_workspace_session_contexts'),
  openExternalUrl: (url: string) => command<void>('open_external_url', { url }),
  openWorkbenchPath: (sessionId: string, path: string, allowOutside?: boolean) =>
    command<void>('open_workbench_path', allowOutside ? { sessionId, path, allowOutside } : { sessionId, path }),
  scanNativeAgents: (target: PluginTarget) => command<AgentSnapshot>('scan_native_agents', { target }),
  operateNativeAgent: (request: AgentRequest) => command<AgentResult>('operate_native_agent', { request }),
  scanNativePlugins: (target: PluginTarget) => command<PluginSnapshot>('scan_native_plugins', { target }),
  previewNativePlugins: (target: PluginTarget) => command<PluginSnapshot | null>('preview_native_plugins', { target }),
  operateNativePlugin: (request: PluginRequest) => command<PluginResult>('operate_native_plugin', { request }),
  operateRemotePlugin: (targetId: string, request: PluginRequest) => remoteCommand<PluginResult>('operate_remote_plugin', { targetId, request }, 'write', { timeoutMs: 90_000 }),
  inspectRemotePlugin: (targetId: string, scope: PluginTarget, pluginId: string, installScope: string, options?: RemoteOperationOptions<PluginContents>) => remoteCommand<PluginContents>('inspect_remote_plugin', { targetId, scope, pluginId, installScope, path: null }, 'read', options),
  discoverRemoteNativeLogins: (targetId: string, toolId: string, options?: RemoteOperationOptions<NativeLoginSnapshot>) => remoteCommand<NativeLoginSnapshot>('discover_remote_native_logins', { targetId, toolId }, 'read', options),
  readRemotePluginFile: (targetId: string, scope: PluginTarget, pluginId: string, installScope: string, path: string, options?: RemoteOperationOptions<PluginFile>) => remoteCommand<PluginFile>('inspect_remote_plugin', { targetId, scope, pluginId, installScope, path }, 'read', options),
  inspectNativePlugin: (target: PluginTarget, pluginId: string) => command<PluginContents>('inspect_native_plugin', { target, pluginId }),
  readNativePluginFile: (target: PluginTarget, pluginId: string, path: string) => command<PluginFile>('read_native_plugin_file', { target, pluginId, path }),
  revealNativePluginPath: (target: PluginTarget, pluginId: string, path: string | null) => command<void>('reveal_native_plugin_path', { target, pluginId, path }),
  saveNativePluginFile: (target: PluginTarget, pluginId: string, path: string, original: string, edited: string) => command<ApplyOutcome>('save_native_plugin_file', { target, pluginId, path, original, edited }),
  accountCapabilities: () => command<AccountCapability[]>('account_capabilities'),
  discoverNativeLogins: (toolId: string, includeQuota = false) => command<NativeLoginSnapshot>('discover_native_logins', { toolId, ...(includeQuota ? { includeQuota } : {}) }),
  adoptNativeCodexAccount: (label: string) => command<AuthAccount>('adopt_native_codex_account', { label }),
  adoptNativeAccount: (toolId: string, label: string) => command<AuthAccount>('adopt_native_account', { toolId, label }),
  listAccounts: () => command<AuthAccount[]>('list_accounts'),
  accountImpact: (id: string) => command<AccountImpact>('account_impact', { id }),
  reapplyAccountProfile: (request: AccountReapplyRequest) => command<ApplyOutcome>('reapply_account_profile', { request }),
  createAccount: (toolId: string, label: string) => command<AuthAccount>('create_account', { toolId, label }),
  renameAccount: (id: string, expectedVersion: number, label: string) => command<AuthAccount>('rename_account', { id, expectedVersion, label }),
  deleteAccount: (id: string, expectedVersion: number) => command<void>('delete_account', { id, expectedVersion }),
  openAccountLoginLink: (id: string, attemptId: string) => command<void>('open_account_login_link', { id, attemptId }),
  startAccountLogin: (id: string, expectedVersion: number, method: 'browser' | 'device') => command<AuthAccount>('start_account_login', { id, expectedVersion, method }),
  cancelAccountLogin: (id: string, attemptId: string) => command<AuthAccount>('cancel_account_login', { id, attemptId }),
  checkAccount: (id: string) => command<AuthAccount>('check_account', { id }),
  logoutAccount: (id: string, expectedVersion: number) => command<AuthAccount>('logout_account', { id, expectedVersion }),
  usagePresets: () => usageCommand<UsagePreset[]>('usage_presets'),
  ensureProfileUsage: (profileId: string, expectedProfileVersion: number) => usageCommand<UsageQuery | null>('ensure_profile_usage', { profileId, expectedProfileVersion }),
  usageBuiltinScript: (config: QueryConfig) => usageCommand<string>('usage_builtin_script', { config }),
  listUsageCache: () => usageCommand<UsageCache[]>('list_usage_cache'),
  listUsageSamples: (queryId: string) => usageCommand<UsageSample[]>('list_usage_samples', { queryId }),
  cancelUsageRefresh: (id: string) => usageCommand<void>('cancel_usage_refresh', { id }),
  refreshUsageQuery: (id: string, waitForCompletion = false) =>
    usageCommand<void>('refresh_usage_query', waitForCompletion ? { id, waitForCompletion } : { id }),
  listUsageQueries: () => usageCommand<UsageQuery[]>('list_usage_queries'),
  createUsageTest: () => usageCommand<string>('create_usage_test'),
  cancelUsageTest: (executionId: string) => usageCommand<void>('cancel_usage_test', { executionId }),
  testUsageQuery: (executionId: string, draftRevision: number, draft: UsageQueryDraft) => usageCommand<DraftTestReport>('test_usage_query', { executionId, draftRevision, draft }),
  getUsageQuery: (id: string) => usageCommand<UsageQuery>('get_usage_query', { id }),
  saveUsageQuery: (draft: UsageQueryDraft) => usageCommand<SaveQueryResult>('save_usage_query', { draft }),
  deleteUsageQuery: (id: string, expectedVersion: number) => usageCommand<DeleteQueryResult>('delete_usage_query', { id, expectedVersion }),
  listPortableItems: () => command<PortableItem[]>('list_portable_items'),
  // The command still accepts `selected` but ignores it and exports every migratable item.
  exportPortableBundle: (destination: string, password: string) => command<number>('export_portable_bundle', { destination, password, selected: [] }),
  previewPortableBundle: (source: string, password: string) => command<PortablePreview>('preview_portable_bundle', { source, password }),
  // Restore keeps conflicts local and applies the rest. Selection, links, and targets are ignored.
  applyPortableBundle: (previewId: string) => command<PortableImportReport>('apply_portable_bundle', { previewId, selected: [], projectLinks: [], applyTargets: [] }),
  cancelPortablePreview: () => command<void>('cancel_portable_preview'),
  getWebdavStatus: () => afterPending(WEBDAV, () => command<SyncStatus>('get_webdav_status')),
  configureWebdav: (setup: WebdavSetup) => command<SyncStatus | { replacementSpaceId: string }>('configure_webdav', { setup }),
  setWebdavEnabled: (enabled: boolean) => inOrder(WEBDAV, () => command<SyncStatus>('set_webdav_enabled', { enabled })),
  syncWebdavNow: () => command<SyncStatus>('sync_webdav_now'),
  retryRestoreBlocker: (key: string) => command<SyncStatus>('retry_restore_blocker', { key }),
  resolveWebdavConflict: (key: string, chosenVersionId: string | null) => command<SyncStatus>('resolve_webdav_conflict', { key, chosenVersionId }),
  previewWebdavConflict: (key: string) => command<ConflictPreview>('preview_webdav_conflict', { key }),
  cancelHistoryRefresh: () => command<void>('cancel_history_refresh'),
  getHistoryScanProgress: () => command<{ running: boolean; toolId: string; completedSources: number; totalSources: number }>('get_history_scan_progress'),
  listHistoryScans: () => command<ScanStatus[]>('list_history_scans'),
  refreshHistory: () => command<ScanStatus[]>('refresh_history'),
  listHistorySessions: (filter: HistoryFilter) => command<HistorySession[]>('list_history_sessions', { filter }),
  historySearchPreviews: (ids: string[], query: string) => command<HistorySearchPreview[]>('history_search_previews', { ids, query }),
  getHistorySession: (id: string) => command<HistoryDetail>('get_history_session', { id }),
  setHistoryFavorite: (id: string, favorite: boolean) => command<void>('set_history_favorite', { id, favorite }),
  setHistoryProject: (id: string, projectId: string | null) => command<void>('set_history_project', { id, projectId }),
  getUsageReport: (filter: HistoryFilter) => command<UsageReport>('get_usage_report', { filter }),
  listHistoryPrices: () => command<HistoryPrice[]>('list_history_prices'),
  saveHistoryPrice: (price: HistoryPrice) => command<HistoryPrice>('save_history_price', { price }),
  copyHistoryResumeCommand: (id: string, mode: LaunchRequest['mode'], directoryOverride?: string | null) =>
    command<string>('copy_history_resume_command', directoryOverride ? { id, mode, directoryOverride } : { id, mode }),
  // Both launch commands record the first-run launch fact here, at their definition site,
  // so destructured aliases stay tracked as well; failures never mark the fact.
  resumeHistorySession: async (
    id: string,
    mode: LaunchRequest['mode'],
    directoryOverride?: string | null,
    recreateMissingDir?: boolean,
    environment?: LaunchEnvironmentSelection | null,
  ) => {
    const payload: {
      id: string;
      mode: LaunchRequest['mode'];
      directoryOverride?: string;
      recreateMissingDir?: boolean;
      environment?: LaunchEnvironmentSelection;
    } = { id, mode };
    if (directoryOverride) payload.directoryOverride = directoryOverride;
    if (recreateMissingDir) payload.recreateMissingDir = true;
    // An explicitly empty selection opts out of auto-attach for this resume.
    if (environment) payload.environment = environment;
    const result = await command<LaunchResult>('resume_history_session', payload);
    return result;
  },
  recreateHistoryDirectory: (id: string) =>
    command<void>('set_history_project', { id, projectId: null, recreateMissingDir: true }),
  exportHistorySession: (id: string, format: 'markdown' | 'json', destination: string) => command<string>('export_history_session', { id, format, destination }),
  listMcpDefinitions: () => command<McpDefinition[]>('list_mcp_definitions'),
  listMcpPlacements: () => command<McpPlacement[]>('list_mcp_placements'),
  saveMcpDefinition: (draft: McpDraft) => command<McpDefinition>('save_mcp_definition', { draft }),
  deleteMcpDefinition: (id: string, expectedVersion: number) => command<void>('delete_mcp_definition', { id, expectedVersion }),
  removeNativeMcp: (target: McpTargetRequest, name: string) => command<void>('remove_native_mcp', { target, name }),
  setExternalMcpEnabled: (target: McpTargetRequest, name: string, enabled: boolean) => command<void>('set_external_mcp_enabled', { target, name, enabled }),
  listNativeMcp: (target: McpTargetRequest) => command<NativeMcpStore>('list_native_mcp', { target }),
  getManagedMcpEnabled: (definitionId: string, target: McpTargetRequest) => command<boolean | null>('get_managed_mcp_enabled', {definitionId,target}),
  previewMcpTargets: (definitionId: string, targets: McpTargetRequest[]) => command<McpTargetResult[]>('preview_mcp_targets', { definitionId, targets }),
  previewMcpDraft: (draft: McpDraft, targets: McpDraftTargetRequest[]) => command<McpDraftPreview>('preview_mcp_draft', { draft, targets }),
  commitMcpDraft: (draft: McpDraft, targets: McpDraftTargetRequest[]) => command<McpCommitResult>('commit_mcp_draft', { draft, targets }),
  distributeMcp: (definitionId: string, targets: McpTargetRequest[]) => command<McpTargetResult[]>('distribute_mcp', { definitionId, targets }),
  previewRuleTargets: (ruleId: string, targets: RuleTarget[]) => command<RulePreview[]>('preview_rule_targets', { ruleId, targets }),
  applyRuleTargets: (ruleId: string, expectedVersion: number, targets: RuleTarget[]) => command<RuleApplyResult[]>('apply_rule_targets', { ruleId, expectedVersion, targets }),
  listRulePlacements: () => command<RulePlacement[]>('list_rule_placements'),
  syncRuleClients: (ruleId: string, expectedVersion: number, selection: RuleClientSelection) => command<RuleSyncResult[]>('sync_rule_clients', { ruleId, expectedVersion, selection }),
  listRemoteRulePlacements: (targetId: string, options?: RemoteOperationOptions<RulePlacement[]>) => remoteCommand<RulePlacement[]>('list_remote_rule_placements', { targetId }, 'read', options),
  syncRemoteRuleClients: (targetId: string, ruleId: string, expectedVersion: number, selection: RuleClientSelection, options?: RemoteOperationOptions) => remoteCommand<RuleSyncResult[]>('sync_remote_rule_clients', { targetId, ruleId, expectedVersion, selection }, 'write', options),
  listSkillPackages: () => command<SkillPackage[]>('list_skill_packages'),
  setSkillInLibrary: (id: string, inLibrary: boolean) => command<void>('set_skill_in_library', { id, inLibrary }),
  previewSkillLocal: (source: string) => command<SkillImportPreview>('preview_skill_local', { source }),
  importSkillLocal: (source: string, expectedNew: string | null, expectedExisting: string | null) => command<SkillPackage>('import_skill_local', { source, expectedNew, expectedExisting }),
  previewSkillDraft: (name: string, content: string) => command<SkillImportPreview>('preview_skill_draft', { name, content }),
  saveSkillDraft: (name: string, content: string, expectedExisting: string | null = null) => command<SkillPackage>('save_skill_draft', { name, content, expectedExisting }),
  previewSkillHttpsZip: (source: string, subdirectory: string | null) => command<SkillImportPreview>('preview_skill_https_zip', { source, subdirectory }),
  listSkillZipEntries: (source: string, local: boolean) => command<string[]>('list_skill_zip_entries', { source, local }),
  previewSkillLocalZip: (source: string, subdirectory: string | null) => command<SkillImportPreview>('preview_skill_local_zip', { source, subdirectory }),
  importSkillLocalZip: (source: string, subdirectory: string | null, expectedNew: string | null, expectedExisting: string | null) => command<SkillPackage>('import_skill_local_zip', { source, subdirectory, expectedNew, expectedExisting }),
  importSkillHttpsZip: (source: string, subdirectory: string | null, expectedNew: string | null, expectedExisting: string | null) => command<SkillPackage>('import_skill_https_zip', { source, subdirectory, expectedNew, expectedExisting }),
  listSkillInstallations: (packageId: string) => command<SkillInstallation[]>('list_skill_installations', { packageId }),
  listSkillRecoveryIssues: () => command<SkillRecoveryIssue[]>('list_skill_recovery_issues'),
  scanNativeSkills: (toolId: string, scope: Scope, projectPath: string | null) => command<NativeSkillEntry[]>('scan_native_skills', { toolId, scope, projectPath }),
  readNativeSkill: (toolId: string, scope: Scope, projectPath: string | null, directory: string) => command<NativeSkillDocument>('read_native_skill', { toolId, scope, projectPath, directory }),
  listNativeSkillFiles: (toolId: string, scope: Scope, projectPath: string | null, directory: string) => command<SkillFileListing>('list_native_skill_files', { toolId, scope, projectPath, directory }),
  readNativeSkillFile: (toolId: string, scope: Scope, projectPath: string | null, directory: string, path: string) => command<SkillFilePreview>('read_native_skill_file', { toolId, scope, projectPath, directory, path }),
  /** Paths relative to the skill directory, aligned with `targets`; null when a target is not a readable file. */
  resolveNativeSkillReferences: (toolId: string, scope: Scope, projectPath: string | null, directory: string, from: string, targets: string[]) => command<Array<string | null>>('resolve_native_skill_references', { toolId, scope, projectPath, directory, from, targets }),
  /** A file the skill references, by a path from `resolveNativeSkillReferences` or the attachment list. */
  readNativeSkillReference: (toolId: string, scope: Scope, projectPath: string | null, directory: string, path: string) => command<SkillFilePreview>('read_native_skill_reference', { toolId, scope, projectPath, directory, path }),
  analyzeSkillDocument: (directoryName: string, content: string) => command<SkillManifest>('analyze_skill_document', { directoryName, content }),
  saveNativeSkill: (toolId: string, scope: Scope, projectPath: string | null, directory: string, baseline: string, content: string) => command<void>('save_native_skill', { toolId, scope, projectPath, directory, baseline, content }),
  previewSkillTarget: (packageId: string, toolId: string, scope: Scope, projectPath: string | null) => command<SkillTargetPreview>('preview_skill_target', { packageId, toolId, scope, projectPath }),
  installSkill: (packageId: string, toolId: string, scope: Scope, projectPath: string | null, previewToken: string | null, allowTakeover: boolean) => command<SkillTargetResult>('install_skill', { packageId, toolId, scope, projectPath, previewToken, allowTakeover }),
  removeSkill: (packageId: string, toolId: string, scope: Scope, projectPath: string | null, expectedContextId: string | null = null) => command<SkillTargetResult>('remove_skill', { expectedContextId, packageId, toolId, scope, projectPath }),
  deleteSkillPackage: (packageId: string) => command<void>('delete_skill_package', { packageId }),
  listLibraryTitles: (kind: LibraryKind) => command<LibraryTitle[]>('list_library_titles', { kind }),
  listLibraryItems: (kind: LibraryKind, projectId: string | null, search: string) => command<LibraryItem[]>('list_library_items', { kind, projectId, search }),
  saveLibraryItem: (draft: LibraryDraft) => command<LibraryItem>('save_library_item', { draft }),
  deleteLibraryItem: (id: string, expectedVersion: number) => command<void>('delete_library_item', { id, expectedVersion }),
  listRemoteLibraryItems: (targetId: string, kind: LibraryKind, search: string, options?: RemoteOperationOptions<LibraryItem[]>) => remoteCommand<LibraryItem[]>('list_remote_library_items', { targetId, kind, search }, 'read', options),
  saveRemoteLibraryItem: (targetId: string, draft: LibraryDraft, options?: RemoteOperationOptions) => remoteCommand<LibraryItem>('save_remote_library_item', { targetId, draft }, 'write', options),
  deleteRemoteLibraryItem: (targetId: string, id: string, expectedVersion: number, options?: RemoteOperationOptions) => remoteCommand<void>('delete_remote_library_item', { targetId, id, expectedVersion }, 'write', options),
  getBootstrap: () => afterPending(PREFERENCES, () => command<Bootstrap>('get_bootstrap')),
  syncAttentionSnapshot: (snapshot: AttentionSnapshot) => command<NotificationStatus>('sync_attention_snapshot', { snapshot }),
  notifyTurnCompleted: (transition: { sessionId: string; targetId?: string | null; toolName: string; place: string; completedAtMs: number }) => command<void>('notify_turn_completed', transition),
  setNotificationSettings: (settings: NotificationPreferences) => inOrder(PREFERENCES, () => command<Bootstrap>('set_notification_settings', { settings })),
  /** Keep the system awake while an ACP turn generates (ADR-8); returns the saved preferences. */
  setPowerSettings: (keepAwakeWhileGenerating: boolean) => inOrder(PREFERENCES, () => command<Bootstrap>('set_power_settings', { keepAwakeWhileGenerating })),
  notificationStatus: () => command<NotificationStatus>('notification_status'),
  requestNotificationPermission: () => command<string>('request_notification_permission'),
  /** Off pauses every running team first. Turning it on again resumes none. */
  setAgentTeamsEnabled: (enabled: boolean) => inOrder(PREFERENCES, () => command<Bootstrap>('set_agent_teams_enabled', { enabled })),
  setAgentTeamsAutoResume: (enabled: boolean) => inOrder(PREFERENCES, () => command<Bootstrap>('set_agent_teams_auto_resume', { enabled })),
  setRemoteSshEnabled: (enabled: boolean) => inOrder(PREFERENCES, () => command<Bootstrap>('set_remote_ssh_enabled', { enabled })),
  listRemoteTargets: async () => {
    const observation = ++remoteTargetObservation;
    const targets = await command<RemoteTarget[]>('list_remote_targets');
    const batch = identityBatch = { changed: false };
    let next: RemoteTarget[];
    try {
      next = targets.map(target => {
        const known = rememberedRemoteTargets.get(target.id);
        const latest = rememberRemoteTarget(target, true, observation);
        if (known && latest === target && JSON.stringify(known) === JSON.stringify(target)) {
          rememberedRemoteTargets.set(target.id, known);
          return known;
        }
        return latest;
      });
    } finally { identityBatch = null; }
    if (batch.changed) notifyRemoteIdentity();
    // An unchanged list keeps its identity, so re-reading it on a host switch re-renders nothing.
    if (next.length !== listedRemoteTargets.length || next.some((target, index) => target !== listedRemoteTargets[index])) listedRemoteTargets = next;
    return listedRemoteTargets;
  },
  /** `password` goes to the local credential store; omit or pass '' to keep the saved one. */
  saveRemoteTarget: async (target: RemoteTarget, password?: string | null) => {
    const saved = await command<RemoteTarget>('save_remote_target', { target, password: password || null });
    // A confirmed save supersedes every list already in flight, including
    // snapshots captured while that save was still pending.
    return rememberRemoteTarget(saved, !!password);
  },
  /** Which of these hosts have a saved password. Each one is looked up in the credential store, so ask only for hosts on screen. */
  listRemoteSavedPasswords: (targetIds: string[]) => command<string[]>('list_remote_saved_passwords', { targetIds }),
  deleteRemoteTarget: async (id: string) => { remoteOperations.invalidate(id); await command<void>('delete_remote_target', { id }); pendingHealth.delete(id); remoteRevisions.delete(id); remoteViewIdentities.delete(id); remoteConnectionKeys.delete(id); rememberedRemoteTargets.delete(id); remoteTargetObservations.delete(id); remoteHostPlatforms.delete(id); setRemoteHostResult(id, null); notifyRemoteIdentity(); },
  listLocalRemoteAgents: () => command<LocalRemoteAgentInfo[]>('list_local_remote_agents'),
  importLocalRemoteAgent: (path: string) => command<LocalRemoteAgentInfo>('import_local_remote_agent', { path }),
  listRemoteProjects: (targetId?: string) => command<RemoteProject[]>('list_remote_projects', { targetId: targetId ?? null }),
  listRemoteDirectories: (targetId: string, parent: string, options?: RemoteOperationOptions<RemoteDirectoryListing>) =>
    remoteCommand<RemoteDirectoryListing>('list_remote_directories', { targetId, parent }, 'read', options).then(listing => {
      if (targetId) {
        if (listing.parent === '' && listing.items.some(isWindowsDriveLike)) {
          rememberRemoteHostPlatform(targetId, { pathStyle: 'windows', drives: listing.items });
        } else if (isWindowsAbsolutePath(listing.parent)) {
          rememberRemoteHostPlatform(targetId, { pathStyle: 'windows' });
        } else if (listing.parent.startsWith('/')) {
          rememberRemoteHostPlatform(targetId, { pathStyle: 'posix' });
        }
      }
      return listing;
    }),
  createRemoteDirectory: (targetId: string, path: string, options?: RemoteOperationOptions, receiptId?: string) => remoteCommand<void>('create_remote_directory', { targetId, path, receiptId }, 'write', options),
  listRemoteDirectoryReceipts: () => command<DirectoryReceipt[]>('list_remote_directory_receipts'),
  saveRemoteDirectoryReceipt: (receipt: DirectoryReceipt) => inOrder(receiptKey(receipt.id), () => command<void>('save_remote_directory_receipt', { receipt })),
  saveRemoteProject: (project: RemoteProject) => command<RemoteProject>('save_remote_project', { project }),
  deleteRemoteProject: (id: string) => command<void>('delete_remote_project', { id }),
  testRemoteTarget: (target: RemoteTarget, password?: string | null, options?: RemoteOperationOptions<RemoteProbe>) => {
    const listed = remoteRevisions.has(target.id);
    if (remoteRevisions.get(target.id) === target.updatedAt) pendingHealth.delete(target.id);
    return remoteCommand<RemoteProbe>('test_remote_target', { target, password: password || null }, 'read', options).then(probe => {
      const targetId = probe.targetId || target.id;
      // A saved host can be probed before its first listing. An editor draft
      // (revision zero), a deleted host or a superseded revision cannot update it.
      const revision = remoteRevisions.get(targetId);
      const current = revision === undefined ? !listed : revision === target.updatedAt;
      if (targetId && targetId === target.id && probe.reachable && target.updatedAt > 0 && current) {
        const os = parseRemoteOs(probe.os ?? probe.system);
        const pathStyle = detectRemotePathStyle(probe.home, { os: probe.os ?? probe.system, pathSep: probe.pathSep, drives: probe.drives });
        rememberRemoteHostPlatform(targetId, {
          os,
          pathStyle,
          home: probe.home ?? null,
          ...(probe.drives ? { drives: probe.drives } : {}),
          ...(probe.agentVersion ? { agentVersion: probe.agentVersion } : {}),
        });
      }
      return probe;
    });
  },
  probeRemoteCli: (targetId: string, toolId: string, options?: RemoteOperationOptions<RemoteCliProbe>) => remoteCommand<RemoteCliProbe>('probe_remote_cli', { targetId, toolId }, 'read', options),
  probeRemoteClis: (targetId: string, toolIds: string[], options?: RemoteOperationOptions<RemoteCliProbe[]>) => remoteCommand<RemoteCliProbe[]>('probe_remote_clis', { targetId, toolIds }, 'read', options),
  getRemoteToolStore: (targetId: string, toolId: string, scope?: string | null, projectPath?: string | null, options?: RemoteOperationOptions<RemoteToolStore>) => remoteCommand<RemoteToolStore>('get_remote_tool_store', { targetId, toolId, scope: scope ?? null, projectPath: projectPath ?? null }, 'read', options),
  listRemoteWriteReceipts: (targetId: string, options?: RemoteOperationOptions<RemoteWriteReceipt[]>) => remoteCommand<RemoteWriteReceipt[]>('list_remote_write_receipts', { targetId }, 'read', options),
  inspectRemoteWrite: (targetId: string, receiptId: string, rollback: boolean, options?: RemoteOperationOptions<RemoteWriteReceipt>, receipt?: RemoteWriteReceipt) => remoteCommand<RemoteWriteReceipt>('inspect_remote_write', { targetId, receiptId, rollback, receipt }, rollback ? 'write' : 'read', options),
  saveRemoteToolStore: (targetId: string, toolId: string, store: RemoteToolStore, scope?: string | null, projectPath?: string | null, options?: RemoteOperationOptions) => remoteCommand<void>('save_remote_tool_store', { targetId, toolId, store, scope: scope ?? null, projectPath: projectPath ?? null }, 'write', options),
  deleteRemoteToolProfile: (targetId: string, toolId: string, profileId: string, options?: RemoteOperationOptions) => remoteCommand<void>('delete_remote_tool_profile', { targetId, toolId, profileId }, 'write', options),
  getRemoteResourceStore: (targetId: string, toolId: string, kind: string, options?: RemoteOperationOptions<unknown>, projectPath?: string | null) => remoteCommand<unknown>('get_remote_resource_store', { targetId, toolId, kind, ...(projectPath ? { projectPath } : {}) }, 'read', options),
  listRemoteResourceStores: (targetId: string, toolIds: string[], kind: string, options?: RemoteOperationOptions<{ stores?: Record<string, unknown> }>) => remoteCommand<{ stores?: Record<string, unknown> }>('list_remote_resource_stores', { targetId, toolIds, kind }, 'read', options),
  saveRemoteResourceStore: (targetId: string, toolId: string, kind: string, value: unknown, options?: RemoteOperationOptions) => remoteCommand<void>('save_remote_resource_store', { targetId, toolId, kind, value }, 'write', options),
  importRemoteSkillDirectory: (targetId: string, toolId: string, source: string, options?: RemoteOperationOptions) => remoteCommand<void>('import_remote_skill_directory', { targetId, toolId, source }, 'write', options),
  listProjects: () => command<Project[]>('list_projects'),
  addProject: (projectPath: string, name?: string, preferredTool?: string) => command<Project>('add_project', { projectPath, name: name || null, preferredTool: preferredTool || null }),
  renameProject: (projectId: string, name: string) => command<Project>('rename_project', { projectId, name }),
  removeProject: (projectId: string) => command<void>('remove_project', { projectId }),
  relinkProject: (projectId: string, projectPath: string) => command<Project>('relink_project', { projectId, projectPath }),
  openProjectDirectory: (projectId: string) => command<void>('open_project_directory', { projectId }),
  setProjectTool: (projectId: string, toolId: string | null) => command<Project>('set_project_tool', { projectId, toolId }),
  setProjectModelOverride: (projectId: string, toolId: string, model: string | null) => command<Project>('set_project_model_override', { projectId, toolId, model }),
  getLaunchSettings: () => command<LaunchSettings>('get_launch_settings'),
  setPreferredTerminal: (terminal: TerminalId) => command<LaunchSettings>('set_preferred_terminal', { terminal }).then((next) => { notifyLaunchSettings(next); return next; }),
  setCustomTerminal: (program: string, args: string[]) => command<LaunchSettings>('set_custom_terminal', { program, args }).then((next) => { notifyLaunchSettings(next); return next; }),
  setDefaultLaunchMode: (target: 'cli' | 'project', mode: LaunchMode) => command<LaunchSettings>('set_default_launch_mode', { target, mode }).then((next) => { notifyLaunchSettings(next); return next; }),
  setWorktreeLaunch: (mode: 'direct' | 'worktree') => command<LaunchSettings>('set_worktree_launch', { mode }).then((next) => { notifyLaunchSettings(next); return next; }),
  /** What this launch will run, without starting it. The confirmation dialog for an
   *  interactive login reads the program, arguments, directory and target here; the
   *  same planner builds the launch, so what is shown is what runs. */
  previewLaunch: async (request: LaunchRequest, options?: RemoteOperationOptions) => {
    if (request.projectId?.startsWith('remote:')) {
      const projects = await command<RemoteProject[]>('list_remote_projects', { targetId: null });
      const targetId = projects.find(item => `remote:${item.id}` === request.projectId)?.targetId ?? '';
      return remoteCommand<LaunchPreview>('preview_launch', { request, targetId }, 'read', options);
    }
    return command<LaunchPreview>('preview_launch', { request });
  },
  launchCli: async (request: LaunchRequest, options?: RemoteOperationOptions) => {
    let result: LaunchResult;
    if (request.projectId?.startsWith('remote:')) {
      const projects = await command<RemoteProject[]>('list_remote_projects', { targetId: null });
      const targetId = projects.find(item => `remote:${item.id}` === request.projectId)?.targetId ?? '';
      result = await remoteCommand<LaunchResult>('launch_cli', { request, targetId }, 'write', options);
    } else {
      // A local first prompt holding {{cliora-secret:…}} references gets the same local
      // access instructions every later message gets (promptConversation, the terminal
      // composer): a conversation's agent reaches the broker through its own local
      // session just like a terminal one. The host still forwards the text verbatim and
      // resolves nothing; remote launches and resumed sessions send it unchanged.
      if (request.initialPrompt && !request.remoteIntent && !request.resumeNativeId) {
        request = { ...request, initialPrompt: await localSessionPrompt(request.initialPrompt, request.toolId) };
      }
      result = request.workspaceId && request.repositoryId
        ? await command<LaunchResult>('launch_workspace_cli', { workspaceId: request.workspaceId, repositoryId: request.repositoryId, request })
        : await command<LaunchResult>('launch_cli', { request });
    }
    return result;
  },
  listWorkbenchSessions: () => command<WorkbenchSession[]>('list_workbench_sessions'),
  /** Read-only saved records: they become the pending rows before anything is restored. */
  listWorkbenchRestoreSessions: () => command<SavedWorkbenchSession[]>('list_workbench_restore_sessions'),
  restoreWorkbenchSessions: () => command<import('../types/launch').WorkbenchRestoreReport>('restore_workbench_sessions'),
  restoreWorkbenchSession: (sessionId: string, nativeId: string | null = null) => command<import('../types/launch').WorkbenchRestoreReport>('restore_workbench_session', { sessionId, nativeId }),
  checkpointWorkbenchSessions: () => command<void>('checkpoint_workbench_sessions'),
  forgetWorkbenchRestore: (sessionId: string) => command<void>('forget_workbench_restore', { sessionId }),
  getWorkbenchGridLayout: () => command<{ topology: string; panes: string[]; ratio: number } | null>('get_workbench_grid_layout'),
  saveWorkbenchGridLayout: (layout: { topology: string; panes: string[]; ratio: number }) => command<void>('save_workbench_grid_layout', { layout }),
  /** What runs on the host right now. Overlapping calls share one request, and a settled answer is never reused. */
  listRemoteSessions: (targetId: string, options?: RemoteOperationOptions<RemoteSessionIndexEntry[]>) =>
    remoteCommand<RemoteSessionIndexEntry[]>('list_remote_sessions', { targetId }, 'read', { shareKey: 'list_remote_sessions', cacheTtlMs: 0, ...options }),
  listRemoteHistory: () => command<RemoteSessionIndexEntry[]>('list_remote_history'),
  listRemoteNativeHistory: (targetId: string, refresh = false, options?: RemoteOperationOptions<HistorySession[]>) => remoteCommand<HistorySession[]>('list_remote_native_history', { targetId, refresh }, 'read', options),
  /** What resuming a remote history record runs, without starting it: the same remote planner builds the launch. */
  copyRemoteHistoryResumeCommand: (targetId: string, id: string, mode: LaunchRequest['mode'], options?: RemoteOperationOptions) => remoteCommand<string>('copy_remote_history_resume_command', { targetId, id, mode }, 'read', options),
  // A launch like resumeHistorySession: it records the first-run launch fact here, at its definition site.
  resumeRemoteHistorySession: async (
    targetId: string,
    id: string,
    mode: LaunchRequest['mode'],
    interaction?: 'terminal' | 'acp',
    environment?: LaunchEnvironmentSelection | null,
  ) => {
    const payload: {
      targetId: string;
      id: string;
      mode: LaunchRequest['mode'];
      interaction?: 'terminal' | 'acp';
      environment?: LaunchEnvironmentSelection;
    } = interaction ? { targetId, id, mode, interaction } : { targetId, id, mode };
    // An explicitly empty selection opts out of auto-attach for this resume.
    if (environment) payload.environment = environment;
    const result = await remoteCommand<LaunchResult>('resume_remote_history_session', payload, 'write');
    return result;
  },
  listRemoteNativeHistorySnapshot: (targetId: string, refresh = false, options?: RemoteOperationOptions<RemoteHistorySnapshot>) => remoteCommand<RemoteHistorySnapshot>('list_remote_native_history_snapshot', { targetId, refresh }, 'read', options),
  getRemoteNativeHistory: (targetId: string, id: string, options?: RemoteOperationOptions<HistoryDetail>) => remoteCommand<HistoryDetail>('get_remote_native_history', { targetId, id }, 'read', options),
  replayWorkbenchSession: (sessionId: string) => command<WorkbenchReplay | string>('replay_workbench_session', { sessionId }),
  workbenchGitContext: (sessionId: string) => command<WorkbenchGitContext | null>('workbench_git_context', { sessionId }),
  /** Outside a repository this is an empty list; a repository that cannot be read rejects. */
  gitWorktrees: (directory: string) => command<WorkbenchWorktree[]>('git_worktrees', { directory }),
  /** Resolve local directories (main checkouts and linked worktrees) to their canonical repository main checkout. */
  resolveGitRoots: (directories: string[]) => command<Record<string, GitRootInfo>>('resolve_git_roots', { directories }),
  /** Directory-scoped file listing for pre-session launcher `@` mentions (local only). */
  workspaceListFiles: (directory: string, query = '', limit = 50) => command<AcpFileList>('workspace_list_files', { directory, query, limit }),
  /** Directory-scoped read-only Git worktree changes for pre-session launcher `@` mentions (local only). */
  workspaceGitChanges: (directory: string) => command<AcpWorktreeChanges>('workspace_git_changes', { directory }),
  /** Directory-scoped read-only Git worktree diff for one relative path (local Git only). */
  workspaceGitFileDiff: (directory: string, path: string) => command<AcpWorktreeFileDiff>('workspace_git_file_diff', { directory, path }),
  /** Read-only file diff comparing the same path across two local Git candidate directories (Candidate A vs B, R3). */
  workspaceCompareFileDiff: (leftDirectory: string, rightDirectory: string, path: string) =>
    command<AcpWorktreeFileDiff>('workspace_compare_file_diff', { leftDirectory, rightDirectory, path }),
  /** Open an isolated local companion PTY terminal bound to a live local owner session. */
  openCompanionTerminal: (ownerSessionId: string) => command<CompanionTerminalSnapshot>('open_companion_terminal', { ownerSessionId }),
  /** List companion terminals currently bound to `ownerSessionId`. */
  listCompanionTerminals: (ownerSessionId: string) => command<CompanionTerminalSnapshot[]>('list_companion_terminals', { ownerSessionId }),
  /** Close one companion terminal by id. */
  closeCompanionTerminal: (terminalId: string) => command<void>('close_companion_terminal', { terminalId }),
  /** The base a creation would really use, with its short commit and the branch the
   *  creation would allocate for `taskText`; `base` absent means the repository default. */
  worktreeBasePreview: (directory: string, base?: WorktreeBase | null, taskText?: string | null) => command<WorktreeBasePreview>('worktree_base_preview', { directory, base: base ?? null, taskText: taskText ?? null }),
  /** Refresh only the selected remote base. A failure leaves the cached preview and the main checkout unchanged. */
  worktreeBaseUpdate: (directory: string, base?: WorktreeBase | null) => command<WorktreeBasePreview>('worktree_base_update', { directory, base: base ?? null }),
  /** Ledger environment plus real Git status of one checkout; unknown stays unknown, never zero. */
  worktreeStatus: (directory: string) => command<WorktreeMenuStatus>('worktree_status', { directory }),
  /** Real branch, HEAD and full uncommitted count; the native side rejects remote sessions. */
  workbenchCodeStatus: (sessionId: string) => command<WorkbenchCodeStatus>('workbench_code_status', { sessionId }),
  /** Every call creates a new reviewId: an explicit retry never reuses the previous one. */
  twiglaneStartReview: (sessionId: string) => command<TwiglaneReviewState>('twiglane_start_review', { sessionId }),
  twiglaneStartDirectoryReview: (directory: string, title: string | null = null) =>
    command<TwiglaneReviewState>('twiglane_start_directory_review', { directory, title }),
  twiglaneReviewState: (sessionId: string) => command<TwiglaneReviewState | null>('twiglane_review_state', { sessionId }),
  /** Hand one inbound cliora://review link to native; invalid links are ignored there. */
  twiglaneReviewLink: (url: string) => command<TwiglaneLinkOutcome>('twiglane_review_link', { url }),
  /** Read and validate one feedback-v1 handoff; resolves to a preview only, never a write. */
  twiglaneFeedbackLink: (url: string) => command<TwiglaneFeedbackPreview>('twiglane_feedback_link', { url }),
  /** Send one already-received batch to its original session; the native side writes at most once. */
  /** One confirmed write of a staged batch; `sessionId` names the session on screen, and native
   *  still resolves and re-checks the real target (a restore replaces the saved session id). */
  twiglaneFeedbackSend: (feedbackId: string, sessionId?: string) => command<TwiglaneFeedbackSendOutcome>('twiglane_feedback_send', { feedbackId, sessionId }),
  /** Drop the runtime preview of a batch; nothing is written and the id stays consumed. */
  twiglaneFeedbackDismiss: (feedbackId: string) => command<boolean>('twiglane_feedback_dismiss', { feedbackId }),
  worktreePrepare: (directory: string) => command<string | null>('worktree_prepare', { directory }),
  saveWorktreePrepare: (directory: string, commandText: string) => command<WorktreePrepareCommand>('save_worktree_prepare', { directory, command: commandText }),
  worktreeCopyFiles: (directory: string) => command<string[]>('worktree_copy_files', { directory }),
  saveWorktreeCopyFiles: (directory: string, paths: string[]) => command<WorktreeCopyFiles>('save_worktree_copy_files', { directory, paths }),
  worktreeDefaultBase: (directory: string) => command<string | null>('worktree_default_base', { directory }),
  saveWorktreeDefaultBase: (directory: string, reference: string) => command<WorktreeDefaultBase>('save_worktree_default_base', { directory, reference }),
  listWorktreeLedger: () => command<WorktreeLedgerEntry[]>('list_worktree_ledger'),
  inspectWorktreeCleanup: (path: string, excludeSessionId: string | null = null) => command<WorktreeCleanupInspection>('inspect_worktree_cleanup', { path, excludeSessionId }),
  cleanupWorktree: (path: string, confirm: boolean, row?: Pick<WorktreeLedgerEntry, 'mainCheckout' | 'branch' | 'missing'>) => {
    const expected: WorktreeCleanupTarget | undefined = row
      ? { mainCheckout: row.mainCheckout, branch: row.branch, missing: !!row.missing }
      : undefined;
    return command<WorktreeCleanupReport>('cleanup_worktree', { path, confirm, ...(expected && { expected }) });
  },
  gitDeliveryStatus: (directory: string) => command<GitDeliveryStatus>('git_delivery_status', { directory }),
  gitDeliveryDraftCommit: (directory: string) => command<GitCommitDraft>('git_delivery_draft_commit', { directory }),
  gitDeliveryStage: (directory: string, paths: string[] | null = null, expectedRevision?: string | null) => command<GitDeliveryStatus>('git_delivery_stage', { directory, paths, expectedRevision }),
  gitDeliveryUnstage: (directory: string, paths: string[] | null = null) => command<GitDeliveryStatus>('git_delivery_unstage', { directory, paths }),
  gitDeliveryStageHunk: (directory: string, path: string, baseRef: string, expectedHash: string, hunk: AcpHunkRange) =>
    command<GitHunkActionResult>('git_delivery_stage_hunk', { directory, path, baseRef, expectedHash, hunk }),
  gitDeliveryUnstageHunk: (directory: string, path: string, baseRef: string, expectedHash: string, hunk: AcpHunkRange) =>
    command<GitHunkActionResult>('git_delivery_unstage_hunk', { directory, path, baseRef, expectedHash, hunk }),
  gitDeliveryCommit: (directory: string, request: GitCommitRequest) => command<GitCommitResult>('git_delivery_commit', { directory, request }),
  gitDeliveryMergeWorktree: (directory: string, request: GitMergeWorktreeRequest) => command<GitMergeWorktreeResult>('git_delivery_merge_worktree', { directory, request }),
  gitDeliveryPush: (directory: string, request: GitPushRequest = {}) => command<GitPushResult>('git_delivery_push', { directory, request }),
  gitDeliveryCreatePr: (directory: string, request: GitCreatePrRequest) => command<GitCreatePrResult>('git_delivery_create_pr', { directory, request }),
  workspaceListTree: (
    directory: string,
    options?: { relativePath?: string | null; showHidden?: boolean; query?: string | null; limit?: number | null },
  ) => command<WorkspaceTreeListing>('workspace_list_tree', {
    directory,
    relativePath: options?.relativePath ?? null,
    showHidden: options?.showHidden ?? false,
    query: options?.query ?? null,
    limit: options?.limit ?? null,
  }),
  workspaceReadFile: (
    directory: string,
    relativePath: string,
    options?: { startLine?: number | null; maxLines?: number | null; maxBytes?: number | null },
  ) => command<WorkspaceFileContent>('workspace_read_file', {
    directory,
    relativePath,
    startLine: options?.startLine ?? null,
    maxLines: options?.maxLines ?? null,
    maxBytes: options?.maxBytes ?? null,
  }),
  setWorkbenchDirectory: (sessionId: string, directory: string) => command<string>('set_workbench_directory', { sessionId, directory }),
  writeWorkbenchSession,
  resizeWorkbenchSession: (sessionId: string, cols: number, rows: number) => command<void>('resize_workbench_session', { sessionId, cols, rows }),
  closeWorkbenchSession: async (sessionId: string, options?: RemoteOperationOptions) => {
    const sessions = await command<WorkbenchSession[]>('list_workbench_sessions');
    const projectId = sessions.find(item => item.id === sessionId)?.projectId;
    if (!projectId?.startsWith('remote:')) return command<void>('close_workbench_session', { sessionId });
    const targetId = await remoteTargetIdForProject(projectId);
    return remoteCommand<void>('close_workbench_session', { sessionId, targetId }, 'write', options);
  },
  /** Upload local files into the remote project's .cliora/uploads/ and return
   * the claimed absolute remote paths in input order. Write semantics: the
   * request is never replayed automatically; retry is user-driven only. */
  uploadRemoteSessionFiles: async (sessionId: string, projectId: string, localPaths: string[], options?: RemoteOperationOptions) => {
    const targetId = await remoteTargetIdForProject(projectId);
    // Uploads are the one request class with the dedicated 600-second deadline;
    // the explicit ceiling lifts the ordinary 120-second clamp on both sides.
    return remoteCommand<string[]>('upload_session_files', { sessionId, projectId, targetId, localPaths, inlineFiles: null }, 'write', { timeoutMs: 600_000, timeoutCeilingMs: 600_000, ...options });
  },
  /** Upload a bounded batch of inlined clipboard files through one transfer. */
  uploadRemoteSessionByteFiles: async (sessionId: string, projectId: string, inlineFiles: { name: string; bytesBase64: string }[]) => {
    const targetId = await remoteTargetIdForProject(projectId);
    return remoteCommand<string[]>('upload_session_files', { sessionId, projectId, targetId, localPaths: null, inlineFiles }, 'write', { timeoutMs: 600_000, timeoutCeilingMs: 600_000 });
  },
  stageSessionPasteFiles: (sessionId: string, inlineFiles: { name: string; bytesBase64: string }[]) => command<string[]>('stage_session_paste_files', { sessionId, inlineFiles }),
  reattachWorkbenchSession: (sessionId: string, size?: WorkbenchTerminalSize) => command<void>('reattach_workbench_session', { sessionId, ...size }),
  cliLatestVersion: (toolId: string, version?: string) => command<string>('cli_latest_version', { toolId, version: version || null }),
  cancelCliMaintenance: (toolId: string) => command<void>('cancel_cli_maintenance', { toolId }),
  maintainRegisteredCli: (toolId: string, action: CliMaintenanceAction, source?: string, version?: string) => command<MaintenanceResult>('maintain_registered_cli', { toolId, action, source: source ?? null, version: version || null }),
  maintainRemoteCli: (targetId: string, toolId: string, action: CliMaintenanceAction, source?: string, version?: string, options?: RemoteOperationOptions) => remoteCommand<MaintenanceResult>('maintain_remote_cli', { targetId, toolId, action, source: source ?? null, version: version || null }, 'write', options),
  getTrayStatus: () => command<TrayStatus>('get_tray_status'),
  quitApp: () => command<void>('quit_app'),
  startWindowDragging: () => command<void>('window_start_dragging'),
  listCliAdapters: () => afterPending(PREFERENCES, () => command<AdapterCatalog>('list_cli_adapters')),
  setRegisteredManagedTools: (managedIds: string[]) => inOrder(PREFERENCES, () => command<AdapterCatalog>('set_registered_managed_tools', { managedIds })),
  listProfileChoices: () => afterPending(PREFERENCES, () => command<ProfileChoice[]>('list_profile_choices')),
  getRegisteredToolWorkspace: readWorkspace,
  /** After a change: the next read starts anew instead of joining one that began before it. */
  dropWorkspaceReads: () => workspaceReads.clear(),
  getRegisteredToolContext: readToolContext,
  setRegisteredCustomCliPath: (toolId: string, path: string | null) => command<void>('set_registered_custom_cli_path', { toolId, path }),
  saveRegisteredNativeProfile: (profile: RegisteredProfile, expectedVersion: number | null) => command<RegisteredProfile>('save_registered_native_profile', { profile, expectedVersion }),
  saveRegisteredCommonConfig: (common: RegisteredCommon, expectedVersion: number | null) => command<RegisteredCommonSaveResult>('save_registered_common_config', { common, expectedVersion }),
  applyRegisteredNativeProfile: (toolId: string, profileId: string, scope: Scope, projectPath: string | undefined, allowTakeover: boolean) => command<ApplyOutcome>('apply_registered_native_profile', { toolId, profileId, scope, projectPath: projectPath || null, allowTakeover }),
  compareRegisteredApplication: (profileId: string, scope: Scope, projectPath: string) => command<ApplyComparison>('compare_registered_application', {profileId,scope,projectPath:projectPath || null}),
  applyComparedApplication: (comparison: ApplyComparison, scope: Scope, projectPath: string) => command<ApplyOutcome>('apply_compared_application',{comparison,scope,projectPath:projectPath || null}),
  inspectRegisteredNativeDraft: (toolId: string, files: Record<string, string>) => command<NativeInspection>('inspect_registered_native_draft', { toolId, files }),
  prepareRegisteredNativeImport: (toolId: string, files: Record<string, string>) => command<NativeImport>('prepare_registered_native_import', { toolId, files }),
  prepareRegisteredNativeImportFromDisk: (toolId: string, scope: Scope, projectPath: string, roles: string[], files: Record<string, string>) => command<NativeImport>('prepare_registered_native_import_from_disk', { toolId, scope, projectPath: projectPath || null, roles, files }),
  readRegisteredNativeFileForEdit: (toolId: string, scope: Scope, projectPath: string, role: string) => command<string>('read_registered_native_file_for_edit', { toolId, scope, projectPath: projectPath || null, role }),
  listNativeBackups: (toolId: string, scope: Scope, projectPath: string, role: string) => command<{ transactionId: string; path: string; createdAt: number }[]>('list_native_backups', { toolId, scope, projectPath: projectPath || null, role }),
  previewNativeBackup: (toolId: string, scope: Scope, projectPath: string, role: string, transactionId: string) => command<{ transactionId: string; current: string; original: string }>('preview_native_backup', { toolId, scope, projectPath: projectPath || null, role, transactionId }),
  restoreNativeBackup: (toolId: string, scope: Scope, projectPath: string, role: string, transactionId: string, current: string, expectedContextId: string | null = null) => command<ApplyOutcome>('restore_native_backup', { expectedContextId, toolId, scope, projectPath: projectPath || null, role, transactionId, current }),
  saveRegisteredNativeFile: (toolId: string, scope: Scope, projectPath: string, role: string, original: string, edited: string, expectedContextId: string | null = null) => command<ApplyOutcome>('save_registered_native_file', { expectedContextId, toolId, scope, projectPath: projectPath || null, role, original, edited }),
  mergeRegisteredNativeEdits: (toolId: string, role: string, original: string, edited: string, current: string) => command<string>('merge_registered_native_edits', { toolId, role, original, edited, current }),
  previewRegisteredNativeProfile: (profile: RegisteredProfile, scope: Scope) => command<NativePreview>('preview_registered_native_profile', { profile, scope }),
  listPreservedProfiles: (toolId: string) => command<PreservedProfile[]>('list_preserved_profiles', { toolId }),
  setManagedTools: (managedTools: CliId[]) => inOrder(PREFERENCES, () => command<Bootstrap>('set_managed_tools', { managedTools })),
  setToolIcon: (toolId: string, dataUrl: string | null) => inOrder(PREFERENCES, () => command<Bootstrap>('set_tool_icon', { toolId, dataUrl })),
  setTheme: (theme: Theme) => inOrder(PREFERENCES, () => command<Bootstrap>('set_theme', { theme })),
  setLanguage: (language: 'zh' | 'en') => inOrder(PREFERENCES, () => command<Bootstrap>('set_language', { language })),
  getToolWorkspace: (tool: CliId, scope: Scope, projectPath?: string) => command<ToolWorkspace>('get_tool_workspace', { tool, scope, projectPath: projectPath || null }),
  setCustomCliPath: (tool: CliId, path: string | null) => command<void>('set_custom_cli_path', { tool, path }),
  saveNativeProfile: (profile: NativeProfile, expectedVersion: number | null) => command<NativeProfile>('save_native_profile', { profile, expectedVersion }),
  deleteNativeProfile: (id: string, expectedVersion: number, expectedRevision: string) => command<void>('delete_native_profile', { id, expectedVersion, expectedRevision }),
  saveCommonConfig: (common: CommonConfig, expectedVersion: number | null) => command<CommonSaveResult>('save_common_config', { common, expectedVersion }),
  applyNativeProfile: (tool: CliId, profileId: string, scope: Scope, projectPath: string | undefined, allowTakeover: boolean) => command<ApplyOutcome>('apply_native_profile', { tool, profileId, scope, projectPath: projectPath || null, allowTakeover }),
  recoverNativeTransactions: () => command<string[]>('recover_native_transactions'),
  getSkillEnabled: (packageId: string, toolId: string, scope: Scope, projectPath: string | null) => command<boolean>('get_skill_enabled', { packageId, toolId, scope, projectPath }),
  setSkillEnabled: (packageId: string, toolId: string, scope: Scope, projectPath: string | null, enabled: boolean, expectedContextId: string | null = null) => command<void>('set_skill_enabled', { expectedContextId, packageId, toolId, scope, projectPath, enabled }),
  setObservedSkillEnabled: (name: string, path: string, toolId: string, scope: Scope, projectPath: string | null, enabled: boolean, expectedContextId: string | null = null) => command<void>('set_observed_skill_enabled', { expectedContextId, name, path, toolId, scope, projectPath, enabled }),
  getNativeRuleEnabled: (target: RuleTarget) => command<boolean>('get_native_rule_enabled', { target }),
  setNativeRuleEnabled: (target: RuleTarget, enabled: boolean) => command<void>('set_native_rule_enabled', { target, enabled }),
  readNativeRule: (target: RuleTarget) => command<{ contextId: string | null; path: string; text: string; fingerprint: string }>('read_native_rule', { target }),
  saveNativeRule: (target: RuleTarget, original: string, edited: string) => command<ApplyOutcome>('save_native_rule', { target, original, edited }),
  listNativeRuleFiles: (target: RuleTarget) => command<NativeRuleFile[]>('list_native_rule_files', { target }),
  saveNativeRuleFile: (target: RuleTarget, path: string, original: string, edited: string) => command<ApplyOutcome>('save_native_rule_file', { target, path, original, edited }),
  createNativeRuleFile: (target: RuleTarget, name: string, text: string) => command<ApplyOutcome>('create_native_rule_file', { target, name, text }),
  deleteNativeRuleFile: (target: RuleTarget, path: string, original: string) => command<ApplyOutcome>('delete_native_rule_file', { target, path, original }),
  setNativeRuleFileEnabled: (target: RuleTarget, path: string, enabled: boolean, original: string) => command<ApplyOutcome>('set_native_rule_file_enabled', { target, path, enabled, original }),
  launchCliLogin: (toolId: string) => command<LaunchResult>('launch_cli_login', { toolId }),
  getConnectionSecret: (secretRef: string) => command<string>('get_connection_secret', { secretRef }),
  setConnectionSecret: (secret: string) => command<string>('set_connection_secret', { secret }),
  listProviderModels: (connection: Connection, force: boolean, query = '') => command<ModelDirectory>('list_provider_models', { connection, force, query }),
  testProviderConnection: (tool: CliId, connection: Connection, allowModelRequest: boolean) => command<ConnectionCheck>('test_provider_connection', { tool, connection, allowModelRequest }),
  testRegisteredProviderConnection: (toolId: string, connection: Connection, allowModelRequest: boolean) => command<ConnectionCheck>('test_registered_provider_connection', { toolId, connection, allowModelRequest }),
  inspectNativeDraft: (tool: CliId, files: Record<string, string>) => command<NativeInspection>('inspect_native_draft', { tool, files }),
  prepareNativeImport: (tool: CliId, files: Record<string, string>) => command<NativeImport>('prepare_native_import', { tool, files }),
  prepareNativeImportFromDisk: (tool: CliId, scope: Scope, projectPath: string, roles: string[], files: Record<string, string>) => command<NativeImport>('prepare_native_import_from_disk', { tool, scope, projectPath: projectPath || null, roles, files }),
  readNativeFileForEdit: (tool: CliId, scope: Scope, projectPath: string, role: string) => command<string>('read_native_file_for_edit', { tool, scope, projectPath: projectPath || null, role }),
  setCodexReasoningEffort: (text: string, effort: string | null) => command<string>('set_codex_reasoning_effort', { text, effort }),
  previewNativeProfile: (profile: NativeProfile, scope: Scope) => command<NativePreview>('preview_native_profile', { profile, scope }),
  listMemories: (target: MemoryTarget) => command<MemoryList>('list_memories', { target }),
  listAllMemories: (toolId: string) => command<MemoryAggregate>('list_all_memories', { toolId }),
  readMemories: (requests: MemoryReadRequest[]) => command<MemoryReadResult[]>('read_memories', { requests }),
  setMemorySwitchGroup: (toolId: string, groupId: string, enabled: boolean) => command<void>('set_memory_switch_group', { toolId, groupId, enabled }),
  readMemory: (target: MemoryTarget, id: string) => command<MemoryDocument>('read_memory', { target, id }),
  inspectMemoryDestination: (target: MemoryTarget, id: string) =>
    command<MemoryDocument | null>('read_memory', { target, id, missingOk: true }),
  saveMemory: (request: MemorySave) => command<MemoryDocument>('save_memory', { request }),
  deleteMemory: (request: MemoryDelete) => command<void>('delete_memory', { request }),
  setMemoryEnabled: (request: MemoryEnable) => command<MemoryList>('set_memory_enabled', { request }),
  /** Persist first-run onboarding completion/dismissal flag in SQLite preferences (R5). */
  setOnboardingCompleted: (completed: boolean) => inOrder(PREFERENCES, () => command<Bootstrap>('set_onboarding_completed', { completed })),
  /** Non-billing batch connectivity speed check across saved profiles for one CLI (R4). */
  batchCheckRegisteredConnections: (toolId: string, profileIds: string[] | null = null, batchId: string | null = null) =>
    command<BatchConnectionCheckResult[]>('batch_check_registered_connections', { toolId, profileIds, batchId }),
  cancelBatchConnectionCheck: (batchId: string) =>
    command<void>('cancel_batch_connection_check', { batchId }),
  /** Read-only diagnostics of one CLI, or of the computer without one. Never shared: a new round must not get an answer asked for by the last one. */
  runDoctor: (toolId: string | null = null, projectPath: string | null = null) =>
    command<DoctorReport>('run_doctor', { toolId, projectPath }),
  /** Fast non-intrusive installed CLI & capability scan for onboarding and settings (R5). */
  scanInstalledToolsFast: (probeVersions = true) =>
    sharedRead(installationScans, probeVersions, () =>
      command<InstalledToolScanItem[]>('scan_installed_tools_fast', { probeVersions })),
  /** On-demand runtime MCP liveness & tools probe (10s timeout, process-group isolated) (R6). */
  probeMcpServer: (target: McpProbeTarget) =>
    command<McpProbeResult>('probe_mcp_server', { target }),
  /** Remote Skill discovery, GitHub import, public directory search, and upstream updates (R7). */
  inspectGithubSkills: (source: string) =>
    command<GitHubSkillDiscovery>('inspect_github_skills', { source }),
  previewGithubSelection: (source: string, subpaths: string[]) =>
    command<SkillImportPreview[]>('preview_github_selection', { source, subpaths }),
  importGithubSelection: (source: string, selections: SelectedSkill[]) =>
    command<SkillImportOutcome[]>('import_github_selection', { source, selections }),
  previewGithubSkill: (source: string, subpath: string | null = null, sourceKind: string | null = null) =>
    command<SkillImportPreview>('preview_github_skill', { source, subpath, sourceKind }),
  importGithubSkill: (
    source: string,
    subpath: string | null = null,
    sourceKind: string | null = null,
    expectedNew: string | null = null,
    expectedExisting: string | null = null,
  ) =>
    command<SkillPackage>('import_github_skill', {
      source,
      subpath,
      sourceKind,
      expectedNew,
      expectedExisting,
    }),
  searchPublicSkillIndex: (query: string, indexUrl: string | null = null) =>
    command<PublicSkillSearchResult>('search_public_skill_index', { query, indexUrl }),
  checkSkillUpdates: (packageId: string) =>
    command<SkillUpdateCheck>('check_skill_updates', { packageId }),
  applySkillUpdate: (packageId: string, expectedNew: string, expectedExisting: string) =>
    command<SkillPackage>('apply_skill_update', { packageId, expectedNew, expectedExisting }),
  /** Evaluate current deduplicated quota & budget alerts across all configured queries (R8). */
  listQuotaAlerts: (includeBudgets = true) => command<QuotaAlert[]>('list_quota_alerts', { includeBudgets }),
  /** History FTS5 incremental backfill control & multi-session batch export (R11). */
  startHistoryFtsBackfill: () => command<FtsBackfillProgress>('start_history_fts_backfill'),
  getHistoryFtsBackfillProgress: () => command<FtsBackfillProgress>('get_history_fts_backfill_progress'),
  cancelHistoryFtsBackfill: () => command<void>('cancel_history_fts_backfill'),
  exportHistorySessionsBatch: (ids: string[], format: 'markdown' | 'json', destination: string) =>
    command<BatchExportResult>('export_history_sessions_batch', { ids, format, destination }),
  /** Read-only ~/.ssh/config import preview, batch import, and host RTT health probe (R12). */
  previewSshConfigImport: (path: string | null = null) =>
    command<SshConfigImportPreview>('preview_ssh_config_import', { path }),
  importSshConfigHosts: (selections: SshConfigImportSelection[], path: string | null, previewRevision: string) =>
    command<SshConfigImportResult>('import_ssh_config_hosts', { path, selections, previewRevision }).then((result) => {
      for (const target of result.imported) rememberRemoteTarget(target);
      return result;
    }),
  probeRemoteTargetHealth,

};

/**
 * ACP conversation commands. They mirror the native names one to one; the event
 * payload carries the session id so a view only renders its own conversation.
 */
export const acpEventName = 'cliora:acp-event';
export const acpEventBatchName = 'cliora:acp-events';

export const acp = {
  dependencyProbe: (toolId: string, targetId: string | null = null, options?: RemoteOperationOptions<AcpDependencyProbe>) => targetId
    ? remoteCommand<AcpDependencyProbe>('acp_dependency_probe', { toolId, targetId }, 'read', options)
    : command<AcpDependencyProbe>('acp_dependency_probe', { toolId, targetId: null }),
  dependencyLatestVersion: (toolId: string) => command<string>('acp_dependency_latest_version', { toolId }),
  dependencyInstalled: (toolId: string, targetId: string | null) => targetId
    ? remoteCommand<boolean>('acp_dependency_installed', { toolId, targetId }, 'read', { fresh: true })
    : command<boolean>('acp_dependency_installed', { toolId, targetId: null }),
  /** The conversations this window lacks or lost updates of; `known` names what it holds by
   *  seq. One answer is bounded: ask again until nothing new comes. */
  list: (known: Record<string, number> = {}) => command<AcpSessionSnapshot[]>('list_acp_sessions', { known }),
  session: (sessionId: string) => command<AcpSessionSnapshot>('acp_session', { sessionId }),
  /** Submit one turn. Attachments: images only when the agent declared the image
   *  capability; a file outside the session directory waits for its approval card,
   *  so the call resolves once that card is answered. `idempotencyKey` is set only
   *  when the user explicitly retries one submission. */
  prompt: (sessionId: string, text: string, attachments: AcpAttachment[] = [], idempotencyKey: string | null = null) =>
    command<void>('acp_prompt', { sessionId, text, attachments, idempotencyKey }),
  /** One change to the conversation's queue of waiting prompts. The host sends the
   *  head when a turn ends (over SSH, the remote session kernel does, also while this
   *  desktop is away); `taken` is the prompt a removal took out, attachments included. */
  queue: (sessionId: string, op: AcpQueueOp) => command<AcpQueueChange>('acp_queue', { sessionId, op }),
  /** Log in with one of snapshot.agent.authMethods (type 'agent' only; a terminal
   *  method runs in a terminal). Rejects with the reason and leaves the session
   *  waiting for a login. */
  authenticate: (sessionId: string, methodId: string) => command<void>('acp_authenticate', { sessionId, methodId }),
  /** Answer an elicitation form once. Accepted content is checked against the
   *  schema again; a refusal keeps the form open. */
  respondElicitation: (sessionId: string, requestId: string, action: 'accept' | 'decline' | 'cancel', content: Record<string, unknown> | null = null) =>
    command<void>('acp_respond_elicitation', { sessionId, requestId, action, content }),
  /** Answer a url elicitation once: `accept` validates the address again and opens
   *  it in the desktop browser; the agent hears the same action either way, and a
   *  failed opening stays visible on the card. */
  respondUrlElicitation: (sessionId: string, requestId: string, action: 'accept' | 'decline' | 'cancel') =>
    command<void>('acp_respond_url_elicitation', { sessionId, requestId, action }),
  /** Try to open an accepted url request again after the browser refused it. */
  openElicitationUrl: (sessionId: string, elicitationId: string) =>
    command<void>('acp_open_elicitation_url', { sessionId, elicitationId }),
  /** Sign out with a declared method (v1 `logout`, v2 `auth/logout`). The agent
   *  must have published the capability; only this conversation's login ends. */
  logout: (sessionId: string, methodId: string | null = null) =>
    command<void>('acp_logout', { sessionId, methodId }),
  /** Ask the agent to stop one work item it published `cancel` for: a tool call,
   *  an agent-owned terminal or a child conversation. A tool call that is not
   *  unique without its `subagent` is refused by the host, never guessed. */
  cancelWorkItem: (sessionId: string, kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null = null) =>
    command<void>('acp_cancel_work_item', { sessionId, kind, target, subagent }),
  /** Withdraw one request this client sent: the agent receives `$/cancel_request`
   *  with that id and the caller waiting on it resolves as cancelled. */
  cancelRequest: (sessionId: string, requestId: number | string) =>
    command<void>('acp_cancel_request', { sessionId, requestId }),
  /** Request native context compaction (`session/compact`), strictly gated on `sessionCapabilities.compact`. */
  compact: (sessionId: string) => command<void>('acp_compact', { sessionId }),
  /** Lazily load bounded read-only history for a reference-backed subagent session. */
  loadSubagentHistory: (sessionId: string, childSessionId: string, offset: number | null = null, limit: number | null = null) =>
    command<AcpSubagentHistory>('acp_load_subagent_history', { sessionId, childSessionId, offset, limit }),
  /** The requests this conversation is still waiting on, so a caller can name the
   *  one it withdraws (a history list the user closed). */
  outgoingRequests: (sessionId: string) =>
    command<AcpOutgoingRequest[]>('acp_outgoing_requests', { sessionId }),
  /** Files inside the session directory for `@` references (relative paths only). */
  listFiles: (sessionId: string, query = '', limit = 50, refresh = false) =>
    command<AcpFileList>('acp_list_files', { sessionId, query, limit, refresh }),
  /** Read an image file dropped on the composer (a desktop drop delivers paths):
   *  declared image capability, PNG/JPEG/GIF/WebP whose header matches, within the
   *  image limit. A file outside the session directory waits for its approval card.
   *  Rejects with the reason. */
  readImage: (sessionId: string, path: string) => command<AcpImageFile>('acp_read_image', { sessionId, path }),
  /** Read a relative image file strictly inside a local session's workspace
   *  directory for Markdown preview. Refuses non-local sessions, absolute paths,
   *  parent traversal and symlinks without opening approval cards or requiring
   *  agent image prompt capability. */
  readWorkspaceImage: (sessionId: string, path: string) => command<AcpImageFile>('acp_read_workspace_image', { sessionId, path }),
  /** The bytes of one media record, for a preview that shows the real picture.
   *  Rejects with the reason the record could not be kept. */
  media: (sessionId: string, mediaId: string) => command<AcpMediaBlob>('acp_media', { sessionId, mediaId }),
  /** One page of the agent's own session history; rejects with the reason when the
   *  agent did not declare session listing. */
  nativeSessions: (sessionId: string, cursor: string | null = null) => command<AcpNativeSessionPage>('acp_native_sessions', { sessionId, cursor }),
  /** Delete one listed native session (declared capability only). */
  deleteNativeSession: (sessionId: string, nativeId: string) => command<void>('acp_delete_native_session', { sessionId, nativeId }),
  cancel: (sessionId: string) => command<void>('acp_cancel', { sessionId }),
  /** Force-stop a stuck turn that ignored `session/cancel` (ADR-12). */
  forceStop: (sessionId: string, turnId?: string) => command<void>('acp_force_stop', { sessionId, turnId }),
  respondPermission: (sessionId: string, requestId: string, optionId: string | null = null) =>
    command<void>('acp_respond_permission', { sessionId, requestId, optionId }),
  /** Switch to a mode the agent declared. A refusal rejects and the host republishes
   *  the unchanged snapshot, so the view returns to the previous mode. */
  setMode: (sessionId: string, modeId: string) => command<void>('acp_set_mode', { sessionId, modeId }),
  /** Set one declared option: a string for a select, a boolean for a toggle.
   *  `ACP_LEGACY_MODEL_CONFIG` addresses the legacy model list. */
  setConfig: (sessionId: string, configId: string, value: string | boolean) =>
    command<void>('acp_set_config', { sessionId, configId, value }),
  /** Answer an out-of-directory approval card once: allow this access, allow the
   *  category for the rest of the session, or deny. A late answer rejects. */
  respondAccess: (sessionId: string, accessId: string, decision: 'once' | 'session' | 'deny') =>
    command<void>('acp_respond_access', { sessionId, accessId, decision }),
  /** Revoke session grants; the next access of each category asks again. */
  revokeGrants: (sessionId: string, kinds: AcpAccessKind[]) => command<void>('acp_revoke_grants', { sessionId, kinds }),
  /** End a terminal's whole process tree; its output stays readable. */
  killTerminal: (sessionId: string, terminalId: string) => command<void>('acp_kill_terminal', { sessionId, terminalId }),
  close: (sessionId: string) => command<void>('acp_close', { sessionId }),
  /** The stored HTTP/WebSocket endpoints. A row carries the host, the transport
   *  and the credential reference; never a credential value. */
  endpoints: () => command<AcpEndpointSummary[]>('acp_endpoints'),
  saveEndpoint: (settings: AcpEndpointSettings) => command<AcpEndpointSummary>('acp_save_endpoint', { settings }),
  deleteEndpoint: (endpointId: string) => command<void>('acp_delete_endpoint', { endpointId }),
  /** Open a real conversation over one endpoint, report what it negotiated and
   *  close it again. The failure is stated, and a certificate problem is named. */
  testEndpoint: (endpointId: string) => command<EndpointTest>('acp_test_endpoint', { endpointId }),
  /** Test an unsaved endpoint draft in memory without saving it to SQLite. */
  testEndpointDraft: (settings: AcpEndpointSettings) => command<EndpointTest>('acp_test_endpoint_draft', { settings }),
  /** Start a real conversation over one saved endpoint. Protocol preference,
   *  mode, resume target, session environment and initial prompt are forwarded
   *  when supplied in `options`. */
  startEndpoint: (endpointId: string, initialPrompt: string | null = null, options: EndpointLaunchOptions | null = null) =>
    command<AcpSessionSnapshot>('acp_start_endpoint', { endpointId, initialPrompt, options }),
  /** Open a new connection generation for an endpoint conversation. Nothing the
   *  previous generation did not confirm is replayed. */
  reconnect: (sessionId: string) => command<AcpSessionSnapshot>('acp_reconnect', { sessionId }),
  /** Continue an endpoint conversation on the connection that replaced the one
   *  it started on: the agent resumes the session and replays its history. */
  resumeSession: (sessionId: string) => command<AcpSessionSnapshot>('acp_resume_session', { sessionId }),
  /** Read-only real Git worktree changes for one ACP session (R3). */
  worktreeChanges: (sessionId: string) => command<AcpWorktreeChanges>('acp_worktree_changes', { sessionId }),
  /** Read-only old/new diff for one changed worktree file (bounded to 512 KiB). */
  worktreeFileDiff: (sessionId: string, path: string) => command<AcpWorktreeFileDiff>('acp_worktree_file_diff', { sessionId, path }),
  /** Availability and list of local Git turn-level checkpoints (R5). */
  checkpoints: (sessionId: string) => command<AcpCheckpointList>('acp_checkpoints', { sessionId }),
  /** Dry-run preview before reverting a single file or whole turn checkpoint. */
  previewRevert: (sessionId: string, turnId: string, path: string | null = null) =>
    command<AcpRevertPreview>('acp_preview_revert', { sessionId, turnId, path }),
  /** Execute a local Git checkpoint revert and append a host timeline notice. */
  revertCheckpoint: (sessionId: string, turnId: string, path: string | null = null) =>
    command<AcpRevertResult>('acp_revert_checkpoint', { sessionId, turnId, path }),
  /** Checkpoint-net diff of one file for hunk review (local Git only; otherwise `available: false`). */
  reviewFileDiff: (sessionId: string, scope: AcpReviewScope, path: string) =>
    command<AcpReviewFileDiff>('acp_review_file_diff', { sessionId, scope, path }),
  /** Revert one reviewed hunk; nothing is written when the file no longer matches `expectedHash`. */
  revertHunk: (sessionId: string, scope: AcpReviewScope, path: string, baseRef: string, expectedHash: string, hunk: AcpHunkRange) =>
    command<AcpHunkRevertResult>('acp_revert_hunk', { sessionId, scope, path, baseRef, expectedHash, hunk }),
  /** Undo the latest revert when none of its files changed since. */
  undoRevert: (sessionId: string, undoId: string) => command<AcpUndoResult>('acp_undo_revert', { sessionId, undoId }),
  /** Read-only `/btw` side question against a compact snapshot of the conversation (R3). */
  sideQuestion: (sessionId: string, question: string) =>
    command<AcpSideQuestionResult>('acp_side_question', { sessionId, question }),
  /** Fork a session via declared `session/fork` capability and open a new independent conversation (R6).
   *  With `initialPrompt` the new conversation sends it once the fork is resumed (ADR-4); a
   *  failure after the agent forked carries the code `acp_fork_start_failed`. */
  forkSession: (sessionId: string, sourceNativeId: string | null = null, messageId: string | null = null, initialPrompt: AcpForkPrompt | null = null) =>
    command<AcpSessionSnapshot>('acp_fork_session', { sessionId, sourceNativeId, messageId, initialPrompt }),
  /** Safely write sanitized conversation Markdown to a user-selected file path (R9). */
  exportMarkdown: (destination: string, content: string) => command<void>('acp_export_markdown', { destination, content }),
  /** The pictures and files a draft keeps across a restart (local only; ADR-6). */
  draftAttachments: (draftKey: string) => command<AcpDraftAttachment[]>('acp_draft_attachments_get', { draftKey }),
  /** Replace what a draft keeps; an empty list forgets it, beyond 24 MiB it is refused. */
  setDraftAttachments: (draftKey: string, attachments: AcpDraftAttachment[]) =>
    command<void>('acp_draft_attachments_set', { draftKey, attachments }),
  deleteDraftAttachments: (draftKey: string) => command<void>('acp_draft_attachments_delete', { draftKey }),
  /** Switch auto-approval of a running conversation whose snapshot offers `autoApproveToggle`
   *  (ADR-9). The next request is decided by the new value; the restore record keeps it. */
  setAutoApprove: (sessionId: string, enabled: boolean) => command<void>('acp_set_auto_approve', { sessionId, enabled }),
  /** Switch the shared-service tiered permission profile (`manual` | `workspace_safe` | `auto_yolo`) (R14). */
  setPermissionProfile: (sessionId: string, profile: AcpPermissionProfile) =>
    command<void>('acp_set_permission_profile', { sessionId, profile }),
  /** Single authoritative SQLite ACP config catalog (R15). */
  configCatalogList: () => command<AcpConfigCatalog[]>('acp_config_catalog_list'),
  configCatalogRecord: (toolId: string, protocol: AcpProtocolPreference, selectors: AcpCatalogSelector[]) =>
    command<boolean>('acp_config_catalog_record', { toolId, protocol, selectors }),
  configCatalogImport: (entries: AcpConfigCatalog[]) =>
    command<AcpConfigCatalog[]>('acp_config_catalog_import', { entries }),
  /** Custom local stdio ACP agents (R16). */
  customAgents: () => command<AcpCustomAgent[]>('acp_custom_agents_list'),
  customAgentsEnabled: () => command<AcpCustomAgentSummary[]>('acp_custom_agents_enabled'),
  saveCustomAgent: (agent: AcpCustomAgent, secretValues: Record<string, string> | null = null) =>
    command<AcpCustomAgent>('acp_custom_agent_save', { agent, secretValues }),
  deleteCustomAgent: (id: string) => command<void>('acp_custom_agent_delete', { id }),
  storeCustomAgentSecret: (existingRef: string | null, secretValue: string) =>
    command<string>('acp_custom_agent_store_secret', { existingRef, secretValue }),
  testCustomAgent: (id: string) => command<CustomAgentHandshakeResult>('acp_custom_agent_test', { id }),
  startCustomAgent: (agentId: string, directory: string, options: CustomAgentLaunchOptions | null = null) =>
    command<AcpSessionSnapshot>('acp_start_custom_agent', { agentId, directory, options }),
  /** Official & private ACP Registry sources and fetcher (R16). */
  registrySources: () => command<AcpRegistrySource[]>('acp_registry_sources'),
  saveRegistrySource: (source: AcpRegistrySource) =>
    command<AcpRegistrySource[]>('acp_registry_save_source', { source }),
  deleteRegistrySource: (id: string) =>
    command<AcpRegistrySource[]>('acp_registry_delete_source', { id }),
  fetchRegistry: (cacheOnly = false) =>
    command<AcpRegistryFetchResult>('acp_registry_fetch', { cacheOnly }),
  installRegistryAgent: (entry: AcpRegistryEntry) =>
    command<AcpCustomAgent>('acp_registry_install_agent', { entry }),
  /** Save the rule a waiting request offered (`ruleCandidate`) and allow that request once. */
  addPermissionRule: (sessionId: string, requestId: string) =>
    command<AcpPermissionRule>('acp_add_permission_rule', { sessionId, requestId }),
  /** Every saved "always allow" rule on this machine (local only, never synced). */
  permissionRules: () => command<AcpPermissionRule[]>('acp_permission_rules_list'),
  /** Remove one rule; the next matching request asks again. */
  deletePermissionRule: (id: string) => command<void>('acp_permission_rule_delete', { id }),
  /** Reusable ACP launch presets (credentials are stripped before persistence). */
  listLaunchPresets: () => command<AcpLaunchPreset[]>('list_acp_launch_presets'),
  saveLaunchPreset: (draft: AcpLaunchPresetDraft) => command<AcpLaunchPreset>('save_acp_launch_preset', { draft }),
  deleteLaunchPreset: (id: string) => command<void>('delete_acp_launch_preset', { id }),
};

/** How a local new session starts. Independent of the terminal type and of YOLO. */
export const setLaunchInteraction = (mode: InteractionMode) =>
  command<LaunchSettings>('set_launch_interaction', { mode }).then((next) => { notifyLaunchSettings(next); return next; });

/** Subscribe to streamed conversation events. The caller filters by session id. */
export async function onAcpEvent(listener: (event: AcpEvent) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const [disposeSingle, disposeBatch] = await Promise.all([
    listen<AcpEvent>(acpEventName, event => listener(event.payload)),
    listen<AcpEvent[] | { batch: number; events: AcpEvent[] }>(acpEventBatchName, event => {
      const events = Array.isArray(event.payload) ? event.payload : event.payload?.events;
      if (!Array.isArray(events)) return;
      try {
        for (const item of events) listener(item);
      } finally {
        // The host sends no more than this page takes; the rest joins up over there.
        if (!Array.isArray(event.payload)) void command<void>('acp_events_ack', { batch: event.payload.batch }).catch(() => {});
      }
    }),
  ]);
  return () => {
    disposeSingle();
    disposeBatch();
  };
}

/** Subscribe to worktree-changed sync events emitted after checkpoint/hunk revert or undo. */
export async function onAcpWorktreeChanged(listener: (event: AcpWorktreeChangedEvent) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<AcpWorktreeChangedEvent>(ACP_WORKTREE_CHANGED_EVENT, event => {
    if (event.payload && typeof event.payload.sessionId === 'string') listener(event.payload);
  });
  return () => { dispose(); };
}

/** Subscribe to ACP bridge package lifecycle changes (`install_acp`, `upgrade_acp`, `uninstall_acp`, `migrate_acp`). */
export async function onAcpDependencyChanged(listener: (event: AcpDependencyChangedEvent) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<AcpDependencyChangedEvent>(ACP_DEPENDENCY_CHANGED_EVENT, event => {
    const payload = event.payload;
    if (!payload || typeof payload.toolId !== 'string') return;
    if (payload.targetId) {
      remoteOperations.invalidateDomains(payload.targetId, [remoteCacheDomain.cliProbes]);
    }
    listener(payload);
  });
  return () => { dispose(); };
}

/** Subscribe to real-time desktop mobile remote state, pairing, connection, relay, and tunnel events. */
export async function onMobileRemoteChanged(listener: (event: MobileRemoteChangedEvent) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<MobileRemoteChangedEvent>(MOBILE_REMOTE_CHANGED_EVENT, event => {
    if (event.payload && typeof event.payload.kind === 'string') listener(event.payload);
  });
  return () => { dispose(); };
}

/** Desktop Mobile Remote Control settings, pairing, devices, notifications, audit, tunnel, diagnostics, and PTY width sync. */
export const mobileRemote = {
  status: () => command<MobileRemoteStatus>('mobile_remote_status'),
  updateConfig: (update: MobileRemoteConfigUpdate) => command<MobileRemoteStatus>('mobile_remote_update_config', { update }),
  issuePairingTicket: (
    ttlSeconds: number | null = null,
    targetSessionId: string | null = null,
    targetSessionKind: 'acp' | 'pty' | null = null,
  ) =>
    command<IssuedPairingTicket>('mobile_remote_issue_pairing_ticket', {
      ttlSeconds,
      targetSessionId,
      targetSessionKind,
    }),
  startQuickTunnel: () => command<MobileRemoteStatus>('mobile_remote_start_quick_tunnel'),
  stopQuickTunnel: () => command<MobileRemoteStatus>('mobile_remote_stop_quick_tunnel'),
  reconnectRelay: () => command<MobileRemoteStatus>('mobile_remote_reconnect_relay'),
  diagnose: (stage?: MobileDiagnosticStage, retryRelay = false) =>
    command<MobileRemoteDiagnosis>('mobile_remote_diagnose', { stage, retryRelay }),
  listDevices: (includeRevoked = false) => command<PairedDeviceRecord[]>('mobile_remote_list_devices', { includeRevoked }),
  setDevicePermission: (deviceId: string, permission: DevicePermission) => command<PairedDeviceRecord>('mobile_remote_set_device_permission', { deviceId, permission }),
  revokeDevice: (deviceId: string) => command<PairedDeviceRecord>('mobile_remote_revoke_device', { deviceId }),
  listNotifyChannels: () => command<NotifyChannelRecord[]>('mobile_remote_list_notify_channels'),
  saveNotifyChannel: (draft: NotifyChannelDraft) => command<NotifyChannelRecord>('mobile_remote_save_notify_channel', { draft }),
  deleteNotifyChannel: (channelId: string) => command<void>('mobile_remote_delete_notify_channel', { channelId }),
  testNotifyChannel: (channelId: string) => command<NotifyDeliveryResult>('mobile_remote_test_notify_channel', { channelId }),
  listAudit: (limit = 100) => command<RemoteAuditEntry[]>('mobile_remote_list_audit', { limit }),
  reclaimPtyWidth: (sessionId: string, cols: number | null = null, rows: number | null = null) =>
    command<PtyGridState>('mobile_remote_reclaim_pty_width', { sessionId, cols, rows }),
  listPtyGrids: () => command<PtyGridState[]>('mobile_remote_list_pty_grids'),
};

/** Autonomous Cross-CLI Agent Team backend orchestration API (R1 / R2). */
export const agentTeam = {
  list: () => command<TeamListItem[]>('team_list'),
  getOverview: (teamId: string, offset = 0) => command<TeamOverview>('team_get_overview', { teamId, offset }),
  getGraph: (teamId: string) => command<TeamGraph>('team_get_graph', { teamId }),
  getTask: (teamId: string, taskId: string) => command<TeamTaskView>('team_get_task', { teamId, taskId }),
  getActivity: (teamId: string, memberId: string | null = null, cursor: TeamActivityCursor | null = null) =>
    command<TeamActivity>('team_get_activity', { teamId, memberId, cursor }),
  getBoard: (teamId: string, query: TeamBoardQuery) => command<TeamBoard>('team_get_board', { teamId, query }),
  taskChoices: (teamId: string, search: string, page: number) =>
    command<TeamTaskChoices>('team_task_choices', { teamId, search, page }),
  getDetail: (teamId: string) => command<TeamDetail>('team_get_detail', { teamId }),
  create: (input: CreateTeamInput) => command<TeamDetail>('team_create', { input }),
  addMember: (teamId: string, member: CreateTeamMemberInput) =>
    command<TeamMemberRecord>('team_add_member', { teamId, member }),
  updateMember: (teamId: string, memberId: string, patch: UpdateTeamMemberInput) =>
    command<TeamMemberRecord>('team_update_member', { teamId, memberId, patch }),
  removeMember: (teamId: string, memberId: string) =>
    command<void>('team_remove_member', { teamId, memberId }),
  launchMember: (teamId: string, memberId: string, request: LaunchRequest) =>
    command<TeamMemberLaunchResult>('team_launch_member', { teamId, memberId, request }),
  bindMemberSession: (teamId: string, memberId: string, sessionId: string) =>
    command<TeamMemberRecord>('team_bind_member_session', { teamId, memberId, sessionId }),
  stopMember: (teamId: string, memberId: string) =>
    command<TeamMemberRecord>('team_stop_member', { teamId, memberId }),
  updateLimits: (teamId: string, limits: TeamLimitsUpdate) =>
    command<TeamRecord>('team_update_limits', { teamId, limits }),
  setOrchestrationMode: (teamId: string, mode: OrchestrationMode) =>
    command<TeamRecord>('team_set_orchestration_mode', { teamId, mode }),
  dispatchReady: (teamId: string, taskId: string | null = null) =>
    command<string[]>('team_dispatch_ready', { teamId, taskId }),
  nudgeTerminalMember: (teamId: string, memberId: string, taskId: string | null = null) =>
    command<string>('team_nudge_terminal_member', { teamId, memberId, taskId }),
  recover: (teamId: string, memberIds: string[] | null = null) =>
    command<TeamRecoveryReport>('team_recover', { teamId, memberIds }),
  autoResumePending: () => command<TeamRecoveryReport[]>('team_auto_resume_pending'),
  pause: (teamId: string, reason: string | null = null) =>
    command<TeamRecord>('team_pause', { teamId, reason }),
  resume: (teamId: string) => command<TeamResumeResult>('team_resume', { teamId }),
  disband: (teamId: string) => command<TeamRecord>('team_disband', { teamId }),
  complete: (teamId: string) => command<TeamRecord>('team_complete', { teamId }),
  deleteTeam: (teamId: string) => command<void>('team_delete', { teamId }),
  createTasks: (teamId: string, tasks: CreateTeamTaskInput[]) =>
    command<TeamCreateTasksResult>('team_create_tasks', { teamId, tasks }),
  updateTask: (teamId: string, taskId: string, patch: UpdateTeamTaskInput) =>
    command<TeamTaskRecord>('team_update_task', { teamId, taskId, patch }),
  claimTask: (teamId: string, taskId: string, memberId: string) =>
    command<ClaimOutcome>('team_claim_task', { teamId, taskId, memberId }),
  completeTask: (
    teamId: string,
    taskId: string,
    resultSummary: string,
    options?: { actorMemberId?: string | null; reviewerDecision?: string | null; reviewerNotes?: string | null },
  ) =>
    command<CompleteTaskResult>('team_complete_task', {
      teamId,
      taskId,
      resultSummary,
      actorMemberId: options?.actorMemberId ?? null,
      reviewerDecision: options?.reviewerDecision ?? null,
      reviewerNotes: options?.reviewerNotes ?? null,
    }),
  approveTaskGate: (teamId: string, task: Pick<TeamTaskRecord, 'id' | 'startedAt' | 'gateRetries' | 'status'>, note: string | null = null) =>
    command<CompleteTaskResult>('team_approve_task_gate', {
      teamId, taskId: task.id, note,
      expected: { startedAt: task.startedAt, gateRetries: task.gateRetries, status: task.status },
    }),
  retryTask: (teamId: string, taskId: string, reassignMemberId?: string | null) =>
    command<TeamTaskActionResult>('team_retry_task', {
      teamId,
      taskId,
      ...(reassignMemberId === undefined
        ? {}
        : reassignMemberId === null
          ? { clearAssignee: true, reassignMemberId: null }
          : { clearAssignee: false, reassignMemberId }),
    }),
  reassignTask: (teamId: string, taskId: string, memberId: string | null) =>
    command<TeamTaskActionResult>('team_reassign_task', { teamId, taskId, memberId }),
  skipTask: (teamId: string, taskId: string, reason: string | null = null, mode: SkipTaskMode = 'bypass') =>
    command<TeamTaskRecord>('team_skip_task', { teamId, taskId, reason, mode }),
  sendMessage: (
    teamId: string,
    subject: string,
    body: string,
    options?: {
      fromMemberId?: string | null;
      toMemberId?: string | null;
      taskId?: string | null;
      kind?: MailboxKind | null;
      inboxOnly?: boolean;
    },
  ) =>
    command<SendMessageResult>('team_send_message', {
      teamId,
      fromMemberId: options?.fromMemberId ?? null,
      toMemberId: options?.toMemberId ?? null,
      taskId: options?.taskId ?? null,
      kind: options?.kind ?? null,
      inboxOnly: options?.inboxOnly ?? false,
      subject,
      body,
    }),
  listMailbox: (teamId: string, limit = 200) =>
    command<TeamMailboxRecord[]>('team_list_mailbox', { teamId, limit }),
  readInbox: (teamId: string, memberId: string, includeRead = false, markRead = true) =>
    command<TeamMailboxRecord[]>('team_read_inbox', { teamId, memberId, includeRead, markRead }),
  checkLeaseConflicts: (teamId: string, memberId: string, taskId: string) =>
    command<LeaseConflict[]>('team_check_lease_conflicts', { teamId, memberId, taskId }),
  recordMemberUsage: (teamId: string, memberId: string, deltaTokens: number, deltaCostUsd: number) =>
    command<boolean>('team_record_member_usage', { teamId, memberId, deltaTokens, deltaCostUsd }),
};

/** Local-only SQLite persistence for Compare groups and workbench session organization/lineage (R2 / R3). */
export const workbenchMeta = {
  read: () => command<WorkbenchMetaSnapshot>('read_workbench_meta'),
  apply: (edits: WorkbenchEdit[]) => command<void>('apply_workbench_edits', { edits }),
  listCompareGroups: () =>
    command<WorkbenchCompareGroupRecord[]>('list_workbench_compare_groups'),
  saveCompareGroup: (group: WorkbenchCompareGroupRecord) =>
    command<WorkbenchCompareGroupRecord>('save_workbench_compare_group', { group }),
  deleteCompareGroup: (id: string) =>
    command<void>('delete_workbench_compare_group', { id }),
  listSessionMeta: () =>
    command<WorkbenchSessionMetaRecord[]>('list_workbench_session_meta'),
  upsertSessionMeta: (meta: WorkbenchSessionMetaPatch) =>
    command<WorkbenchSessionMetaRecord>('upsert_workbench_session_meta', { meta }),
  deleteSessionMeta: (sessionId: string) =>
    command<void>('delete_workbench_session_meta', { sessionId }),
  migrateFromLegacy: (payload: WorkbenchLegacyMetaMigration) =>
    command<WorkbenchMetaMigrationResult>('migrate_workbench_meta_from_legacy', { payload }),
};

/** Subscribe to Agent Team state changes emitted by the local coordinator. */
export async function onTeamUpdated(listener: (payload: TeamUpdate) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<TeamUpdate>(TEAM_UPDATED_EVENT, (event) => {
    if (event.payload && typeof event.payload.teamId === 'string') listener(event.payload);
  });
  return () => { dispose(); };
}

/** A mailbox change carries routing metadata only. Read text from the requested page. */
export async function onTeamMailbox(listener: (record: TeamMailboxNotice) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<TeamMailboxNotice>(TEAM_MAILBOX_EVENT, (event) => {
    if (event.payload && typeof event.payload.id === 'string') listener(event.payload);
  });
  return () => { dispose(); };
}

/** Subscribe to background/manual quota refresh notifications emitted by `usage::scheduler`. */
export async function onUsageUpdated(listener: (payload: unknown) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const dispose = await listen<unknown>(USAGE_UPDATED_EVENT, (event) => {
    listener(event.payload);
  });
  return () => { dispose(); };
}

/** Subscribe to deduplicated quota/budget alert notifications emitted by `attention::notify_quota_alert`.
 *  Listens to Tauri `cliora:quota-alert` events in native mode and `window` CustomEvent
 *  `cliora:quota-alert` for browser/Playwright synthetic dispatch without double-firing. */
export async function onQuotaAlert(listener: (alert: QuotaAlert) => void): Promise<() => void> {
  let active = true;
  const dispatch = (payload: QuotaAlert | null | undefined) => {
    if (active && payload && typeof payload.key === 'string') {
      listener(payload);
    }
  };
  const domHandler = (event: Event) => {
    dispatch((event as CustomEvent<QuotaAlert>).detail);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener(QUOTA_ALERT_EVENT, domHandler);
  }
  let disposeNative: (() => void) | null = null;
  if (isTauri()) {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen<QuotaAlert>(QUOTA_ALERT_EVENT, (event) => {
        dispatch(event.payload);
      });
      if (active) {
        disposeNative = unlisten;
      } else {
        unlisten();
      }
    } catch {
      // Keep window CustomEvent fallback active when Tauri event plugin is unavailable.
    }
  }
  return () => {
    active = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener(QUOTA_ALERT_EVENT, domHandler);
    }
    disposeNative?.();
  };
}

export const describeConfiguration = (toolId: string, scope: Scope) => command<ConfigurationDescriptor | null>('describe_configuration', { toolId, scope });
export const openConfigurationDraft = (profile: RegisteredProfile, scope: Scope, sessionId: string) => inOrder(draftKey(sessionId), () => command<ConfigurationDraft>('open_configuration_draft', { profile, scope, sessionId }));
export const editConfigurationDraft = (draft: ConfigurationDraft, action: ConfigurationAction) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('edit_configuration_draft', { draft, action }));
export const replaceConfigurationText = (draft: ConfigurationDraft, files: Record<string, string>) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('replace_configuration_text', { draft, files }));

// Workspace drafts retain their source/baseline in Rust. Profile/common saves are DB only.
export const beginConfigurationDraft = (request: import('../types/configuration').ConfigurationBeginRequest, options?: RemoteOperationOptions<ConfigurationDraft>) => request.remoteTargetId
  ? remoteCommand<ConfigurationDraft>('begin_configuration_draft', { request, targetId: request.remoteTargetId }, 'read', { ...options, fresh: options?.fresh ?? false, onVersions: versions => { draftBaselines.set(request.sessionId, versions); options?.onVersions?.(versions); } }).catch(error => { void cancelConfigurationDraft(request.sessionId).catch(() => {}); throw error; })
  : command<ConfigurationDraft>('begin_configuration_draft', { request });
export const updateConfigurationDraft = (draft: ConfigurationDraft, profile: RegisteredProfile) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('update_configuration_draft', { draft, profile }));
export const selectConfigurationCredential = (draft: ConfigurationDraft, credential: import('../types/configuration').ConfigurationCredential) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('select_configuration_credential', { draft, credential }));
export const setConfigurationDraftSecret = (draft: ConfigurationDraft, secret: string) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('set_configuration_draft_secret', { draft, secret }));
export const cancelConfigurationDraft = (sessionId: string) => { draftBaselines.delete(sessionId); return inOrder(draftKey(sessionId), () => command<void>('cancel_configuration_draft', { sessionId })); };
export const cancelConfigurationRequests = (draft: ConfigurationDraft) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('cancel_configuration_requests', { draft }));
export const addConfigurationModels = (draft: ConfigurationDraft, ids: string[]) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('add_configuration_models', { draft, ids }));
export const listConfigurationModels = (draft: ConfigurationDraft, force = false, query = '') => command<import('../types/configuration').ConfigurationDirectoryResult>('list_configuration_models', { draft, force, query });
export const checkConfigurationConnection = (draft: ConfigurationDraft, allowModelRequest = false, options?: RemoteOperationOptions) => draft.remoteTargetId
  ? remoteCommand<import('../types/configuration').ConfigurationCheckResult>('check_configuration_connection', { draft, allowModelRequest, targetId: draft.remoteTargetId }, 'read', options)
  : command<import('../types/configuration').ConfigurationCheckResult>('check_configuration_connection', { draft, allowModelRequest });
export const saveConfigurationDraft = (draft: ConfigurationDraft, options?: RemoteOperationOptions) => draft.remoteTargetId
  ? remoteCommand<import('../types/configuration').ConfigurationSaveResult>('save_configuration_draft', { draft, targetId: draft.remoteTargetId }, 'write', { ...options, expectedFiles: draftBaselines.get(draft.sessionId) ?? {} }).then(value => { draftBaselines.delete(draft.sessionId); return value; })
  : command<import('../types/configuration').ConfigurationSaveResult>('save_configuration_draft', { draft });
export const commonInfluence = (toolId: string) => command<import('../types/configuration').CommonInfluence>('common_influence', { toolId });
export const applyCommonConfiguration = (common: RegisteredCommon, targets: import('../types/configuration').CommonInfluenceTarget[]) => command<import('../types/configuration').CommonApplicationResult[]>('apply_common_configuration', { common, targets });
export const removeConfigurationDraftSecret = (draft: ConfigurationDraft) => inOrder(draftKey(draft.sessionId), () => command<ConfigurationDraft>('remove_configuration_draft_secret', { draft }));
export const revealConfigurationDraftSecret = (draft: ConfigurationDraft) => afterPending(draftKey(draft.sessionId), () => command<string>('reveal_configuration_draft_secret', { draft }));
export const compareConfigurationCurrent = (draft: ConfigurationDraft) => command<import('../types/configuration').ConfigurationCurrentComparison>('compare_configuration_current', { draft });
export const rebaseConfigurationCurrent = (draft: ConfigurationDraft, comparisonId: string, files: Record<string, string>) => command<ConfigurationDraft>('rebase_configuration_current', { draft, comparisonId, files });
export const previewConfigurationBackup = (draft: ConfigurationDraft, role: string, transactionId: string) => command<import('../types/configuration').ConfigurationBackupPreview>('preview_configuration_backup', { draft, role, transactionId });
export const restoreConfigurationBackup = (draft: ConfigurationDraft, role: string, transactionId: string) => command<import('../types/configuration').ConfigurationSaveResult>('restore_configuration_backup', { draft, role, transactionId });

bindLanguagePersist((language) => {
  if (!nativeAvailable) return;
  void native.setLanguage(language).catch(() => {});
});
