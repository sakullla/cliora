export type RemoteTarget = {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authMethod: 'key' | 'password';
  identityFile?: string | null;
  sshConfig?: string | null;
  defaultPath?: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
};

export type RemoteProject = {
  id: string;
  targetId: string;
  name: string;
  path: string;
  preferredTool?: string | null;
  updatedAt: number;
};

export type RemoteDirectoryListing = {
  parent: string;
  items: string[];
  truncated: boolean;
};

/** One inlined upload payload (for example a pasted image re-encoded as PNG).
 * The backend stages it as a local temporary file, then it follows the same
 * SFTP channel as dropped local paths. */
export type RemoteInlineUploadFile = {
  name: string;
  bytesBase64: string;
};

export type DirectoryReceipt = {
  id: string;
  target: Pick<RemoteTarget, 'id' | 'name' | 'host' | 'port' | 'user' | 'updatedAt'>;
  path: string;
  outcome: 'pending' | 'created' | 'failed' | 'unknown';
  detail: string;
  inspection?: { state: 'checking' | 'exists' | 'missing' | 'failed'; detail: string };
  /** Native process still owns this dispatched operation (not a stored flag). */
  active?: boolean;
};

export type RemoteOs = 'linux' | 'macos' | 'windows';
export type RemotePathStyle = 'posix' | 'windows';

export type RemoteHostPlatform = {
  os?: RemoteOs | null;
  pathStyle: RemotePathStyle;
  home?: string | null;
  drives?: string[];
  agentVersion?: string | null;
};

export type RemoteAgentErrorStage =
  | 'agent_unsupported_platform'
  | 'agent_download_failed'
  | 'agent_verify_failed'
  | 'agent_remote_permission'
  | 'agent_handshake_failed';

export type LocalRemoteAgentInfo = {
  version: string;
  protocol: number;
  target: string;
  sha256: string;
  sizeBytes: number;
  cachedPath: string;
  source: string;
  verified: boolean;
};

export type RemoteProbe = {
  targetId: string;
  stage: string;
  reachable: boolean;
  identity?: string | null;
  system?: string | null;
  home?: string | null;
  detail?: string | null;
  os?: RemoteOs | string | null;
  pathSep?: '/' | '\\' | string | null;
  drives?: string[] | null;
  agentVersion?: string | null;
  /** End-to-end SSH probe round-trip latency in milliseconds (R12). */
  rttMs?: number | null;
};

export type RemoteCliProbe = {
  targetId: string;
  toolId: string;
  executable: string;
  installed: boolean;
  version?: string | null;
  detail?: string | null;
};
import type { RegisteredCommon, RegisteredProfile } from './native';


export type RemoteToolStore = {
  profiles: RegisteredProfile[];
  common: RegisteredCommon | null;
  currentFiles: Record<string, string>;
};

export type RemoteOperationKind = 'read' | 'write';
export type RemotePriority = 'interactive' | 'background';
export type RemoteOperationRequest = {
  requestId: string;
  cancelToken: string;
  targetId: string;
  targetRevision: number | null;
  kind: RemoteOperationKind;
  priority: RemotePriority;
  deadlineUnixMs: number;
  /** Explicit per-request admission ceiling for deadlineUnixMs, bounded to
   * 600 seconds by the backend. Upload requests opt in; every other operation
   * keeps the 120-second default. */
  deadlineCeilingMs?: number;
  refresh?: boolean;
  /** Complete frozen read baseline: at most 16384 paths / 4 MiB of path+hash
   * bytes. A transaction separately allows at most 512 changed files. */
  expectedFiles?: Record<string, string>;
};
export type RemoteFailure = {
  code: string;
  stage: string;
  reason: string;
  message: string;
  action: string;
  requestId: string | null;
  targetId: string | null;
  targetRevision: number | null;
  outcome: 'failed' | 'unknown';
  retryable: boolean;
  exitCode: number | null;
  receipt?: RemoteWriteReceipt;
  agentTarget?: string | null;
  releaseUrl?: string | null;
};

export type RemoteWriteReceipt = {
  id: string;
  targetId: string;
  targetRevision: number;
  identity: string;
  outcome: string;
  items: { path: string; state: string; before: string; after: string; observed: 'before' | 'after' | 'conflict' | null }[];
};
export type RemoteResourceLayout = {
  mcp: { relative: string; format: string; table: string; nested: boolean } | null;
  skillRoot: string | null;
  agentRoot: string | null;
  agentExtension: string | null;
};

export type RemoteSkillDirectory = { relative: string; readOnly: boolean; detail: string };

/** One concrete host parsed from ~/.ssh/config for read-only import preview (R12). */
export type SshConfigImportCandidate = {
  alias: string;
  hostName: string;
  user: string;
  userInferred: boolean;
  port: number;
  identityFile?: string | null;
  proxyJump?: string | null;
  sshConfig?: string | null;
  unsupportedDirectives: string[];
  sourceFile: string;
  duplicate: boolean;
  duplicateUsesPassword: boolean;
  duplicateTargetId?: string | null;
  duplicateReason?: string | null;
};

export type SshConfigImportPreview = {
  revision: string;
  sourcePath: string;
  candidates: SshConfigImportCandidate[];
  skippedPatterns: string[];
  warnings: string[];
};

export type SshConfigImportSelection = {
  alias: string;
  name?: string | null;
  user?: string | null;
  port?: number | null;
  defaultPath?: string | null;
  overwriteDuplicate?: boolean;
};

export type SshConfigImportSkipped = {
  alias: string;
  reason: string;
};

export type SshConfigImportResult = {
  sourcePath: string;
  imported: RemoteTarget[];
  skipped: SshConfigImportSkipped[];
  warnings: string[];
};
