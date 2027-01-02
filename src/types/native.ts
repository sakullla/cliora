import type { AcpProtocolPreference } from './acp';
import type { ConfigurationDescriptor, EditingState } from './configuration';
import type { CliId } from './domain';

export type Scope = 'global' | 'project';
export type MemoryScopeSupport = { global: boolean; project: boolean };
export type MemoryTargetDimension = 'project' | 'account';
export type MemoryOperation = 'list' | 'open' | 'create' | 'edit' | 'delete' | 'master_switch' | 'item_enable';
export type MemoryManagement = {
  scope: MemoryScopeSupport;
  targets: MemoryTargetDimension[];
  operations: MemoryOperation[];
  limitation?: string;
};
export type MemoryTarget = {
  toolId: string;
  scope: Scope;
  projectPath: string | null;
  contextId?: string | null;
  /** Adapter-enumerated store directory; only a store the backend re-enumerates is accepted. */
  storeDirectory?: string | null;
};
export type MemoryEntry = { id: string; path: string; enabled: boolean; fingerprint: string; readError?: string; previewText?: string };
export type MemoryList = {
  inUse: boolean;
  detail: string;
  operations: MemoryOperation[];
  limitation: string;
  entries: MemoryEntry[];
};
export type MemoryDocument = {
  id: string;
  path: string;
  text: string;
  fingerprint: string;
  enabled: boolean;
  inUse: boolean;
  detail: string;
};
export type MemorySave = {
  target: MemoryTarget;
  id: string;
  text: string;
  baseline: string;
  expectedExists?: boolean;
  copySource?: MemoryReadRequest;
  confirmExternal: boolean;
};
export type MemoryDelete = { target: MemoryTarget; id: string; baseline: string };
export type MemoryEnable = { target: MemoryTarget; id?: string | null; enabled: boolean };
export type MemoryFailedSource = { label: string; reason: string };
export type MemoryStoreEntry = {
  id: string;
  path: string;
  enabled: boolean;
  fingerprint: string;
  sourceLabel: string;
  target: MemoryTarget;
  inUse: boolean;
  detail: string;
  readError?: string;
  /** Complete body reused from fingerprinting; absent when over the shared byte budget. */
  previewText?: string;
};
/** One listed store, including stores that hold no entry yet. */
export type MemoryStoreSummary = {
  label: string;
  directory: string;
  target: MemoryTarget;
  inUse: boolean;
  detail: string;
  entryCount: number;
};
export type MemoryReadRequest = { target: MemoryTarget; id: string };
export type MemoryReadResult = { document: MemoryDocument | null; error: string | null };
export type MemorySwitchGroup = { id: string; scope: Scope; enabled: boolean | null; detail: string };
export type MemoryAggregate = {
  toolId: string;
  entries: MemoryStoreEntry[];
  failedSources: MemoryFailedSource[];
  stores: MemoryStoreSummary[];
  /** One native switch governs every store of the CLI. */
  switchShared: boolean;
  switchGroups?: MemorySwitchGroup[];
  nativeFileNames?: boolean;
};
export type AdapterFacet = { state: 'available' | 'planned' | 'supported' | 'unsupported'; reason: string };
export type RemoteFacet = { state: 'supported' | 'unsupported'; reason: string };
export type RemoteCapabilities = { probe: RemoteFacet; configuration: RemoteFacet; accounts: RemoteFacet; resources: RemoteFacet; history: RemoteFacet; usage: RemoteFacet };
export type RemoteNativeDocument = { role: string; relative: string; format: 'toml' | 'json' | 'jsonc' | 'yaml' | string; scope: Scope };
/** Parent/child association. Omitted when the CLI does not provide usage records. */
export type AssociationFacet = { state: 'available' | 'unavailable'; reason: string };
export type AdapterDescriptor = {
  id: string;
  configuration?: ConfigurationDescriptor | null;
  name: string;
  interfaceFormats: InterfaceFormat[];
  projectModelOverride: boolean;
  yoloAvailable: boolean;
  resumeLatestAvailable?: boolean;
  /** Whether a new-session launch may carry an agent selection. */
  agentLaunchAvailable?: boolean;
  agentLaunchRange?: [string, string];
  /** Session-only launch parameters; selectors render only inside the published version range. */
  launchSessionOptions?: { id: string; label: string; labelEn?: string; choices: string[]; default?: string | null }[];
  launchSessionOptionsSince?: string;
  launchSessionOptionsBefore?: string;
  /** Installation range that publishes the project model override; absent means not version-shaped. */
  projectModelOverrideSince?: string;
  projectModelOverrideBefore?: string;
  launchForm: 'terminal' | 'desktop';
  nativeConfig: AdapterFacet;
  launch: AdapterFacet;
  resume: AdapterFacet;
  resources: AdapterFacet;
  history: AdapterFacet;
  association?: AssociationFacet;
  login?: { hint: string } | null;
  management?: { accounts: boolean; mcp: boolean; skills: boolean; agents: boolean; plugins: boolean; projectPlugins: boolean; rules?: { global: boolean; project: boolean; globalReason?: string; projectReason?: string; catalog?: boolean; catalogGlobal?: boolean }; memory?: MemoryManagement; memoryReason?: string };
  remote?: RemoteCapabilities;
  /**
   * The adapter's own declaration of secret-MCP support. `supported` is only
   * published after real tool acceptance; a written native entry is placement and
   * is reported by the secret MCP status instead of this field.
   */
  secretMcp?: { state: 'supported' | 'unverified' | 'unsupported'; reason: string };
  /**
   * The adapter's own declaration of an ACP conversation route. Published even
   * when unsupported so the launch setting keeps the terminal fallback and can
   * explain itself. 'supported' requires a recorded interactive turn; a
   * declared but untested entry stays 'unverified'.
   */
  acp?: AcpCapability;
  remoteNativeFiles?: RemoteNativeDocument[];
  remoteResources?: import('./remote').RemoteResourceLayout;
  remoteSkillDirectories?: import('./remote').RemoteSkillDirectory[];
};
/** Where an ACP entry point comes from: the product's own binary, a separately
 *  distributed vendor component, or a third-party bridge. */
export type AcpOrigin = 'native' | 'vendor' | 'bridge';

/** A program the entry needs but does not ship. */
export type AcpDependency = {
  name: string;
  program?: string;
  installer?: 'npm' | 'pipx' | null;
  /** Retired npm package that shipped the same executable name, when applicable. */
  obsoletePackage?: string;
  installHint: string;
  helpUrl: string;
};

export type AcpDependencyProbeStatus = 'missing' | 'installed' | 'obsolete' | 'manual';

/** Structured status of one adapter's external ACP bridge package on a local or remote target. */
export type AcpDependencyProbe = {
  status: AcpDependencyProbeStatus;
  packageName: string;
  executable: string;
  path: string | null;
  version: string | null;
  managed: boolean;
  obsoletePackage: string | null;
  obsoletePath: string | null;
  detail: string | null;
};

/** `cliora:acp-dependency-changed` payload emitted after ACP bridge install/upgrade/uninstall/migrate. */
export type AcpDependencyChangedEvent = {
  toolId: string;
  targetId: string | null;
  action: string;
  version: string | null;
};

export type CliMaintenanceAction =
  | 'install_acp'
  | 'upgrade_acp'
  | 'uninstall_acp'
  | 'migrate_acp'
  | 'install'
  | 'upgrade'
  | 'install_native'
  | 'uninstall_npm'
  | 'upgrade_major';

/** Environment contract for one ACP entry, applied before the first frame. */
export type AcpEnvironmentPolicy = {
  set: [string, string][];
  /** Variables bound to the installation the user selected, so ACP never runs
   *  a different identity than the terminal launch. */
  bindInstallation: string[];
  /** Variables that must not reach the agent. */
  remove: string[];
};

/** What this entry point can do, as far as the recorded evidence shows. */
export type AcpCapabilities = {
  session: boolean;
  authorization: boolean;
  cancel: boolean;
  resume: boolean;
};

/** How an ACP entry runs YOLO: 'client' means Cliora approves through the protocol;
 *  'args' adds launch arguments; 'mode' switches the session mode once it exists. */
export type AcpYolo = { kind: 'client' } | { kind: 'args'; args: string[] } | { kind: 'mode'; modeId: string };

/** The adapter-owned declaration of one ACP entry point. */
export type AcpEntry = {
  executable: string;
  args: string[];
  origin: AcpOrigin;
  dependency?: AcpDependency;
  environment: AcpEnvironmentPolicy;
  /** Compatible CLI line as [since, before); absent when not version-shaped. */
  versionRange?: [string, string];
  versionRangeReason: string;
  capabilities: AcpCapabilities;
  /** Windows only: the name also names a system program, so a candidate
   *  outside the adapter's own installs is refused. */
  rejectsSystemProgram: boolean;
  /** Absent: YOLO is unavailable over ACP for this entry. */
  yolo?: AcpYolo;
};

export type AcpCapability = {
  state: 'supported' | 'unverified' | 'unsupported';
  evidence: 'interactive' | 'handshake' | 'documented' | 'none';
  reason: string;
  entry?: AcpEntry;
  /** Protocol preference used when a launch does not specify one; absent means v1. */
  defaultProtocol?: AcpProtocolPreference;
  /** Present when this ACP route cannot run on a remote SSH host. */
  remoteRefusal?: string;
};

/** The adapter-declared default ACP protocol preference when a launch does not override it. */
export function defaultAcpProtocol(descriptor: AdapterDescriptor | null | undefined): AcpProtocolPreference {
  return descriptor?.acp?.defaultProtocol ?? 'v1';
}

/** Why an ACP launch cannot start. The code is a closed set. */
export type AcpFailureCode =
  | 'unsupported'
  | 'version-unsupported'
  | 'dependency-missing'
  | 'not-installed'
  | 'system-program'
  | 'obsolete-package'
  | 'identity-unresolved';

export type AcpFailure = { code: AcpFailureCode; reason: string; help: string };

/** Whether a CLI adapter declares an ACP chat entry (`supported` or `unverified`, never `unsupported`). */
export function hasAcpChat(descriptor: Pick<AdapterDescriptor, 'acp'> | null | undefined): boolean {
  return !!descriptor?.acp && descriptor.acp.state !== 'unsupported';
}

/**
 * Whether a launch can run in YOLO mode. A conversation follows the ACP entry's own
 * YOLO declaration; a terminal launch follows the adapter's YOLO arguments. The reason
 * says which one is missing, so the dialog can explain itself.
 */
export function launchYoloSupport(descriptor: AdapterDescriptor | null | undefined, interaction: 'terminal' | 'acp'): { available: boolean; reason: 'terminal' | 'acp' | null } {
  if (!descriptor) return { available: false, reason: 'terminal' };
  if (interaction === 'acp' && descriptor.launchForm === 'terminal') {
    const declared = descriptor.acp?.state !== 'unsupported' && !!descriptor.acp?.entry?.yolo;
    return { available: declared, reason: declared ? null : 'acp' };
  }
  return { available: !!descriptor.yoloAvailable, reason: descriptor.yoloAvailable ? null : 'terminal' };
}

/**
 * The interaction a launch from a shared entry point will actually get, mirroring the
 * backend: the stored preference applies only to a new session of a terminal-form
 * CLI. A resume, a desktop app or an unreadable stored value runs as a
 * terminal.
 */
export function launchInteraction(
  descriptor: AdapterDescriptor | null | undefined,
  settings: { interaction?: 'terminal' | 'acp'; interactionError?: string | null } | null | undefined,
  context: { remote?: boolean; resume?: boolean } = {},
): 'terminal' | 'acp' {
  if (!descriptor || descriptor.launchForm === 'desktop' || context.resume) return 'terminal';
  return settings?.interaction === 'acp' && !settings.interactionError ? 'acp' : 'terminal';
}

/** Whether the preferred YOLO mode can apply to such a launch: `launchYoloSupport` for its actual interaction. */
export function preferredYoloAvailable(
  descriptor: AdapterDescriptor | null | undefined,
  settings: { interaction?: 'terminal' | 'acp'; interactionError?: string | null } | null | undefined,
  context: { remote?: boolean; resume?: boolean } = {},
): boolean {
  return launchYoloSupport(descriptor, launchInteraction(descriptor, settings, context)).available;
}

export type AdapterCatalog = {
  registered: AdapterDescriptor[];
  managedIds: string[];
  preservedUnknown: { id: string; profileCount: number; readOnly: true; reason: string }[];
};
export type PreservedProfile = { id: string; toolId: string; version: number; data: unknown };
export type InterfaceFormat = 'openai_completions' | 'openai_responses' | 'anthropic_messages';

export type Installation = { path: string; version: string | null; source: string; status: 'available' | 'probe_failed'; detail: string | null };
export type NativeFile = { role: string; path: string; format: 'toml' | 'json' | 'jsonc' | 'yaml'; writable: boolean; reason: string | null; sensitive: boolean };
export type Capability = { state: 'supported' | 'unknown' | 'unsupported'; reason: string; evidence: string };
export type ApiKeyWrite = { state: 'writable' | 'scope_denied' | 'unsupported'; reason: string };
export type ProviderAddressWrite = { state: 'configurable' | 'unsupported'; reason: string };
export type ConnectionProjection = 'provider_models' | 'current_model' | 'single_connection';
export type ConnectionPolicy = { apiKey: ApiKeyWrite; providerAddress: ProviderAddressWrite; projection: ConnectionProjection };
export type ModelRecord = { id: string; fields: Record<string, unknown> };
export type MajorUpgradeAction = { label: string; command: string | null; guidance?: string | null };
export type ToolProbe = { latestVersionSupported?: boolean; tool: CliId; installations: Installation[]; selectedPath: string | null; nativeFiles: NativeFile[]; nativeWrites: Capability; interfaceFormats: InterfaceFormat[]; installUrl: string; upgradeHint: string; dependencies: { name: string; status: 'found' | 'missing' | 'outdated'; detail: string; helpUrl: string }[]; installCommand: string | null; upgradeCommand: string | null; majorUpgrade?: MajorUpgradeAction | null; nativeInstallCommand: string | null; npmInstallCommand: string | null; providerPresets: { id: string; label: string; baseUrl: string; interfaceFormat: InterfaceFormat; sourceUrl: string }[]; connectionPolicy: ConnectionPolicy };
export type Connection = { providerId: string; interfaceFormat: InterfaceFormat | string; baseUrl: string; model: string; secretRef: string | null; authEnvVar: string | null; modelRecords?: ModelRecord[] };
export type ProfileAuthentication = { kind: 'native' | 'api_key' | 'rebind_required' } | { kind: 'oauth'; accountId: string };
export type NativeProfile = { editing?: EditingState; authentication?: ProfileAuthentication; id: string; tool: CliId; name: string; version: number; revision?: string; inheritCommon: boolean; files: Record<string, string>; suppressed: Record<string, string[]>; connection: Connection | null; nativeCredentials: Record<string, Record<string, string>> };
export type ProfileChoice = { toolId: string; profileId: string; profileName: string; active: boolean; model: string };
export type RegisteredProfile = Omit<NativeProfile, 'tool'> & { tool: string };
export type CommonConfig = { tool: CliId; version: number; revision?: string; files: Record<string, string> };
export type RegisteredCommon = Omit<CommonConfig, 'tool'> & { tool: string };
export type CommonSaveResult = { common: CommonConfig; applications: { scopeKey: string; status: string; detail: string | null }[] };
export type RegisteredCommonSaveResult = Omit<CommonSaveResult, 'common'> & { common: RegisteredCommon };
export type AppliedBinding = { contextId?: string | null; scopeKey: string; tool: string; profileId: string; profileVersion: number; managed: Record<string, Record<string, unknown>>; commonVersion?: number | null; commonRevision?: string | null; appliedProfileAvailable?: boolean; appliedSummary?: AppliedSummary | null };
export type NativeSnapshot = { role: string; text: string | null; fingerprint: string | null; error: string | null };
export type ApplyComparison = {contextId?: string | null;profile:RegisteredProfile;common:RegisteredCommon|null;files:{role:string;format:'json'|'jsonc'|'toml'|'yaml';current:string;proposed:unknown;proposedText:string}[]};
export type NativePreview = { documents: Record<string, unknown>; rendered: Record<string, string>; sources: Record<string, Record<string, string>> };
export type ToolWorkspace = { effectiveContextId: string | null; nativeContextError?: string | null; probe: ToolProbe; customPath: string | null; profiles: NativeProfile[]; common: CommonConfig | null; binding: AppliedBinding | null; snapshots: NativeSnapshot[]; recoveryNeeded: string[] };
export type RegisteredToolWorkspace = Omit<ToolWorkspace, 'probe' | 'profiles' | 'common'> & {
  probe: Omit<ToolProbe, 'tool'> & { tool: string };
  profiles: RegisteredProfile[];
  common: RegisteredCommon | null;
  profileModelSummaries?: Record<string, ModelSummary | null>;
  /** Advisory check of the last committed non-secret fields; absent on older hosts. */
  appliedFileState?: 'unchecked' | 'unchanged' | 'changed' | 'unknown';
};
export type ModelSummary = { providerId: string | null; model: string };
/** Lightweight scope lookup; does not probe installations or read native documents. */
export type RegisteredToolContext = { effectiveContextId: string | null; nativeContextError: string | null };
export type ApplyOutcome = { transactionId: string; changedFiles: string[]; status: 'written_for_next_session' | 'already_matching' };
export type ModelDirectory = { models: string[]; status: 'ready' | 'empty' | 'stale' | 'error'; fetchedAt: number | null; error: string | null; source: string };
export type CheckStep = {
  state: 'passed' | 'partial' | 'failed' | 'skipped';
  message: string;
  /** End-to-end HTTP probe latency in milliseconds (R4). */
  latencyMs?: number | null;
  /** HTTP status code observed during non-billing probe (R4). */
  httpStatus?: number | null;
};
export type ConnectionCheck = { format: CheckStep; connectivity: CheckStep; modelRequest: CheckStep };
export type BatchConnectionCheckItem = { id: string; toolId: string; connection: Connection };
export type BatchConnectionCheckResult = {
  id: string;
  toolId: string;
  check: ConnectionCheck;
  checkedAt: number;
  cancelled: boolean;
};

export type DoctorSeverity = 'ok' | 'info' | 'warning' | 'error';
export type DoctorCategory = 'environment' | 'installation' | 'configuration' | 'acp' | 'account' | 'mcp';
export type DoctorFixAction = {
  kind: 'open_install' | 'open_config' | 'open_recovery' | 'open_accounts' | 'open_acp_bridge' | 'open_mcp' | 'copy_command' | 'open_url' | string;
  label: string;
  toolId?: string | null;
  command?: string | null;
  url?: string | null;
};
export type DoctorCheckItem = {
  id: string;
  category: DoctorCategory;
  severity: DoctorSeverity;
  toolId?: string | null;
  toolName?: string | null;
  title: string;
  detail: string;
  actions?: DoctorFixAction[];
};
export type DoctorSummary = {
  total: number;
  ok: number;
  info: number;
  warnings: number;
  errors: number;
};
export type DoctorReport = {
  checkedAt: number;
  scopeToolId?: string | null;
  summary: DoctorSummary;
  items: DoctorCheckItem[];
  /** Per CLI, read in the account context it uses. Absent for one whose installation could not be probed. */
  toolFiles: DoctorToolFiles[];
};
export type DoctorToolFiles = {
  toolId: string;
  /** Without the files that hold credentials. */
  nativeFiles: { role: string; path: string }[];
  appliedFileState: 'unchecked' | 'unchanged' | 'changed' | 'unknown';
};
export type ToolCapabilityTags = {
  acp: boolean;
  accounts: boolean;
  officialQuota: boolean;
  mcp: boolean;
  skills: boolean;
  memory: boolean;
};
export type InstalledToolScanItem = {
  toolId: string;
  name: string;
  installed: boolean;
  version?: string | null;
  executablePath?: string | null;
  launchForm: 'terminal' | 'desktop';
  managed: boolean;
  capabilities: ToolCapabilityTags;
};
export type NativeInspection = { providerId: string | null; model: string | null; connection: Connection | null; reasoningEffort: string | null; projectedModels: ModelRecord[] | null };
export type NativeImport = { files: Record<string, string>; inspection: NativeInspection; migratedSecret: boolean; nativeCredentials: Record<string, Record<string, string>> };

export function emptyProfile(tool: CliId): NativeProfile {
  return { id: '', tool, name: '', version: 0, inheritCommon: false, files: {}, suppressed: {}, connection: null, nativeCredentials: {} };
}

export type AppliedSummary = { authentication: ProfileAuthentication; providerId: string | null; baseUrl: string | null; model: string | null; contextId: string | null; profileVersion: number; profileRevision: string };

export type MaintenanceResult = { output: string; version: string | null };
export type MaintenanceProgress = { toolId: string; output: string };

export type RemoteApiError = import('./domain').ApiError & { remote?: import('./remote').RemoteFailure };
