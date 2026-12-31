import type { Scope } from './native';

export type PluginTarget = { toolId: string; scope: Scope; projectPath: string | null; contextId: string | null };
export type PluginAction = 'install' | 'update' | 'enable' | 'disable' | 'uninstall' | 'doctor';
export type PluginEntry = { id: string; name: string; source: string; version: string | null; scope: string; enabled: boolean | null; state: string; policy: string; readOnly: boolean; root: string | null; resources: { kind: string; path: string; ownerId: string }[] };
export type PluginSnapshot = { target: PluginTarget; capability: { version: string; sources: string; actions: PluginAction[]; project: boolean; detail: string }; entries: PluginEntry[]; baseline: string; detail: string; doctor?: string | null };
export type PluginRequest = { target: PluginTarget; action: PluginAction; source: string; baseline: string; trusted: boolean };
export type PluginResult = { status: string; detail: string; transactionId: string | null; snapshot: PluginSnapshot | null };
/** What a plugin bundles, named per item. `kind` follows the resource kind (agents, skills, commands, hooks, mcp, …). */
export type PluginManifest = { description: string | null; author: string | null; homepage: string | null; license: string | null; keywords: string[]; path: string | null };
export type PluginItem = { kind: string; name: string; description: string | null; path: string; location: string; format: string };
export type PluginContents = { pluginId: string; root: string | null; manifest: PluginManifest; items: PluginItem[]; truncated: boolean };
export type PluginFile = { path: string; content: string; format: string; truncated: boolean; editable: boolean };

/** http is Streamable HTTP. sse is the legacy standalone HTTP+SSE transport, kept for configuration compatibility only. */
export type McpTransport = 'stdio' | 'http' | 'sse';
export type McpDefinition = {
  id: string;
  name: string;
  transport: McpTransport;
  command: string;
  args: string[];
  /** Working directory of a stdio server; empty means unspecified. */
  cwd: string;
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  inLibrary: boolean;
  version: number;
  readonly updatedAt?: number;
};
export type McpDraft = Omit<McpDefinition, 'id' | 'version' | 'updatedAt'> & { id: string | null; expectedVersion: number | null };
export type McpPlacement = { contextId?: string | null; definitionId: string; toolId: string; scope: Scope; projectPath: string | null; enabled: boolean };
export type McpTargetRequest = { contextId?: string | null; toolId: string; scope: Scope; projectPath: string | null; enabled: boolean; baselineHash?: string | null; previewToken?: string | null; allowReplace?: boolean };
export type McpTargetOperation = 'write' | 'remove';
export type McpDraftTargetRequest = McpTargetRequest & { operation?: McpTargetOperation };
export type McpTargetResult = { contextId?: string | null; toolId: string; scope: Scope; projectPath: string | null; path: string | null; operation: McpTargetOperation; status: 'ready' | 'conflict' | 'unsupported' | 'written' | 'removed' | 'failed'; detail: string; baselineHash: string | null; previewToken: string | null; existing: unknown | null; proposed: unknown | null };
export type McpDraftPreview = { draft: McpDraft; definition: McpDefinition; targets: McpTargetResult[] };
export type McpCommitResult = { definition: McpDefinition; targets: McpTargetResult[] };
export type NativeMcpEntry = Omit<McpDefinition, 'id' | 'version'> & {
  enabled: boolean;
  protectedValues: boolean;
  /** Read-only source label when another tool or plugin owns the definition. */
  source?: string | null;
  /** True for externally discovered entries; Cliora never writes their file. */
  readOnly?: boolean;
  /** Native file/package that owns a read-only entry. */
  detail?: string | null;
  /** Per-entry parse or schema problem; the rest of the list stays usable. */
  issue?: string | null;
  /** The CLI has its own enable/disable override for this read-only entry. */
  switchable?: boolean;
};
/** One unreadable or malformed foreign MCP source. */
export type NativeMcpIssue = { kind: string; source: string; path: string; message: string };
export type NativeMcpStore = { entries: NativeMcpEntry[]; issues: NativeMcpIssue[] };

export type RuleTarget = { contextId?: string | null; toolId: string; scope: Scope; projectPath: string | null; baselineHash?: string | null };
export type NativeRuleFile = { id: string; path: string; name: string; kind: 'mdc' | 'inert' | 'agents' | 'gemini' | string; enabled: boolean; writable: boolean; removable: boolean; toggleable: boolean; detail: string; text: string; fingerprint: string };
export type RulePreview = { target: RuleTarget; path: string | null; status: 'ready' | 'unsupported'; detail: string; existing: string; proposed: string; changed: boolean };
export type RuleApplyResult = { target: RuleTarget; path: string | null; status: 'written' | 'failed'; detail: string };
export type RulePlacement = { contextId?: string | null; ruleId: string; toolId: string; scope: Scope; projectPath: string | null; state?: 'current' | 'drifted' | 'unavailable' };
export type RuleClientSelection = { toolIds: string[]; scope: Scope; projectPath: string | null; allowReplace?: boolean };
export type RuleSyncResult = { toolId: string; path: string | null; status: 'written' | 'conflict' | 'failed' | 'unchanged'; detail: string; existing: string; proposed: string };

/** Agent Skills specification issue codes reported by the backend reader. Display only; never blocking. `duplicate_name` is a scan-level marker: the same skill name exists in several discovered sources. */
export type SkillIssueCode = 'frontmatter_missing' | 'yaml_invalid' | 'name_missing' | 'name_invalid' | 'name_mismatch' | 'description_missing' | 'description_too_long' | 'compatibility_empty' | 'compatibility_too_long' | 'metadata_invalid' | 'too_many_lines' | 'duplicate_name';
export type SkillIssue = { code: SkillIssueCode; limit: number | null; actual: number | null };
export type SkillManifestField = { key: string; value: string };
/** SKILL.md read by `analyze_skill_document`; `bodyLine` is the zero-based line where Markdown starts (lines split on \n). */
export type SkillManifest = { name: string | null; description: string; license: string | null; compatibility: string | null; metadata: SkillManifestField[]; allowedTools: string[]; extra: SkillManifestField[]; bodyLine: number; issues: SkillIssue[] };
// `issues` is absent on remote stores saved before the field existed; treat as empty.
export type SkillPackage = {
  id: string;
  name: string;
  description: string;
  compatibility: string | null;
  source: string;
  digest: string;
  fileCount: number;
  updatedAt: number;
  inLibrary: boolean;
  issues?: SkillIssueCode[];
  sourceKind?: string;
  upstreamRepo?: string | null;
  upstreamRef?: string | null;
  upstreamSubpath?: string | null;
  upstreamEtag?: string | null;
  lastCheckedAt?: number | null;
};
export type SkillFileChange = { path: string; before: string | null; after: string | null; beforeSize: number | null; afterSize: number | null; beforeDigest: string | null; afterDigest: string | null };
export type SkillImportPreview = { name: string; source: string; digest: string; fileCount: number; compatibility: string | null; manifest?: SkillManifest; existingDigest: string | null; changedFiles: string[]; changes: SkillFileChange[] };
export type SkillInstallation = { contextId?: string | null; packageId: string; toolId: string; scope: Scope; projectPath: string | null; targetPath: string; digest: string; state: 'current' | 'update_available' | 'missing' | 'conflict' | 'unavailable' | 'disabled' };
export type SkillTargetResult = { toolId: string; scope: Scope; projectPath: string | null; path: string | null; status: 'installed' | 'removed' | 'already_current' | 'failed'; detail: string };
export type SkillRecoveryIssue = { contextId?: string | null; operationId: string; toolId: string; scope: Scope; projectPath: string | null; targetPath: string; backupPath: string; detail: string };
// digest is null for document-only inventory (unmanaged/read-only directories),
// as well as failed package reads. Use state to determine readability.
export type NativeSkillEntry = { name: string; path: string; digest: string | null; state: 'managed' | 'external' | 'unreadable' | 'read_only'; detail: string; packageId: string | null; source?: 'writable' | 'read_only' | 'plugin'; pluginName?: string | null; pluginEnabled?: boolean | null; issues?: SkillIssueCode[]; switchable?: boolean; enabled?: boolean };
export type NativeSkillDocument = { name: string; path: string; content: string };
/** Attachment beside SKILL.md; `path` is relative to the skill directory with `/` separators. */
export type SkillFileEntry = { path: string; size: number | null; readable: boolean; detail: string };
export type SkillFileListing = { files: SkillFileEntry[]; truncated: boolean };
/** `text` only for UTF-8 files up to 256 KiB without NUL; `digest` is null over the 12 MiB read limit. */
export type SkillFilePreview = { path: string; size: number; digest: string | null; text: string | null };
export type SkillTargetPreview = { path: string; status: 'ready' | 'conflict'; detail: string; previewToken: string | null; existingDigest: string | null; packageDigest: string; changes: SkillFileChange[] };

export type AgentEntry = { id: string; name: string; description: string; path: string; format: 'toml' | 'markdown' | 'json'; content: string; enabled: boolean; readOnly: boolean; builtin: boolean; owner: string; detail: string; /** Roster membership when the adapter verified launch-selection semantics; absent otherwise. */ launchable?: boolean | null };
export type AgentSnapshot = { target: PluginTarget; capability: { version: string; supported: boolean; format: 'toml' | 'markdown' | 'text'; detail: string; template: string }; entries: AgentEntry[]; baseline: string; detail: string };
export type AgentRequest = { target: PluginTarget; action: 'create' | 'save' | 'enable' | 'disable' | 'delete' | 'restore'; id: string | null; name: string; content: string; baseline: string; transactionId: string | null };
export type AgentResult = { transactionId: string; changedPaths: string[]; restorePath: string; snapshot: AgentSnapshot; detail: string };

/** On-demand MCP probe target resolved on the backend (R6). */
export type McpProbeTarget =
  | { kind: 'definition'; definitionId: string }
  | { kind: 'native'; target: McpTargetRequest; name: string }
  | {
      kind: 'spec';
      name: string;
      transport: McpTransport;
      command?: string;
      args?: string[];
      cwd?: string;
      url?: string;
      env?: Record<string, string>;
      headers?: Record<string, string>;
    };

export type McpProbedTool = {
  name: string;
  description?: string | null;
  parameters: string[];
  schemaBytes: number;
};

export type McpProbeResult = {
  ok: boolean;
  transport: McpTransport;
  latencyMs: number;
  serverName?: string | null;
  serverVersion?: string | null;
  protocolVersion?: string | null;
  tools: McpProbedTool[];
  resourceCount?: number | null;
  promptCount?: number | null;
  estimatedContextTokens: number;
  estimatedContextIsApproximate: boolean;
  errorCategory?: string | null;
  error?: string | null;
  stderrExcerpt?: string | null;
  checkedAt: number;
};

/** One valid skill package discovered inside a GitHub repository archive (R7). */
export type RemoteSkillEntry = {
  name: string;
  subpath: string;
  description: string;
  compatibility?: string | null;
  fileCount: number;
  digest: string;
  issues: string[];
};

export type SelectedSkill = { subpath: string; expectedNew: string; expectedExisting: string | null };
export type SkillImportOutcome = { package: SkillPackage | null; error: string | null };
export type GitHubSkillDiscovery = {
  repo: string;
  gitRef: string;
  etag?: string | null;
  skills: RemoteSkillEntry[];
};

export type PublicSkillEntry = {
  id: string;
  name: string;
  description: string;
  repo: string;
  gitRef?: string | null;
  subpath?: string | null;
  sourceUrl?: string | null;
  installs?: number | null;
};

export type PublicSkillSearchResult = {
  indexUrl: string;
  entries: PublicSkillEntry[];
  degraded: boolean;
  notice?: string | null;
};

export type SkillUpdateCheck = {
  packageId: string;
  name: string;
  status: 'up_to_date' | 'update_available' | 'unsupported_source' | 'error';
  currentDigest: string;
  upstreamDigest?: string | null;
  upstreamEtag?: string | null;
  preview?: SkillImportPreview | null;
  error?: string | null;
  checkedAt: number;
};
