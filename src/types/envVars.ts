/** Ownership scope matching `PromptScope`'s wire format (`global` | `workspace` | `repository`). */
export type EnvScope =
  | { kind: 'global' }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'repository'; repositoryId: string };

/** Availability of a secret-flagged entry in the local `CredentialStore`. */
export type EnvSecretStatus = 'available' | 'missing' | 'unreadable';

/** IPC view of one variable inside an `EnvGroupDocument` (never carries a secret value). */
export type EnvEntryView = {
  key: string;
  secret: boolean;
  value?: string;
  secretStatus?: EnvSecretStatus;
};

/** Write payload for one variable inside `EnvGroupDraft`. */
export type EnvEntryDraft = {
  key: string;
  secret: boolean;
  /** Plain entries store `value ?? ''`. Secret entries: `string` writes to `CredentialStore`; `null`/`undefined` keeps existing secret ref. */
  value?: string | null;
};

/** Create/update payload for an environment variable group. */
export type EnvGroupDraft = {
  id?: string | null;
  name: string;
  description: string;
  scope: EnvScope;
  tags: string[];
  entries: EnvEntryDraft[];
  autoAttach?: boolean;
  expectedVersion?: number | null;
};

/** Full read view returned by `get_env_group` and `save_env_group`. */
export type EnvGroupDocument = {
  id: string;
  name: string;
  description: string;
  scope: EnvScope;
  tags: string[];
  entries: EnvEntryView[];
  autoAttach?: boolean;
  version: number;
  updatedAt: number;
};

/** Summary row returned by `query_env_groups` (zero secret plaintext). */
export type EnvGroupSummary = {
  id: string;
  name: string;
  description: string;
  scope: EnvScope;
  tags: string[];
  keys: string[];
  entryCount: number;
  secretCount: number;
  missingSecretCount: number;
  autoAttach?: boolean;
  version: number;
  updatedAt: number;
  favorite: boolean;
  lastUsed: number;
};

/** Filter/pagination query for `query_env_groups`. */
export type EnvGroupQuery = {
  workspaceId?: string | null;
  repositoryId?: string | null;
  search?: string;
  tags?: string[];
  scopeFilter?: EnvScope | null;
  includeOtherScopes?: boolean;
  favoritesOnly?: boolean;
  recentOnly?: boolean;
  autoAttachOnly?: boolean;
  offset?: number;
  limit?: number;
};

export type EnvGroupPage = {
  items: EnvGroupSummary[];
  total: number;
  defaultCount?: number;
  nextOffset: number | null;
  tags: string[];
};

/** Ephemeral per-launch inline key/value override (never persisted to disk). */
export type InlineEnvOverride = {
  key: string;
  value: string;
  secret?: boolean;
};

/** Backward-compatible launch environment configuration attached to session launches and resumes. */
export type LaunchEnvironmentSelection = {
  groupIds: string[];
  inlineOverrides: InlineEnvOverride[];
  /** Client-only marker: true when the user explicitly edited or cleared defaults for this launch. */
  explicit?: boolean;
};

/** Non-secret key metadata surfaced in `LaunchPreview` and `LaunchResult`. */
export type AppliedEnvKey = {
  key: string;
  secret: boolean;
  /** Group display name or `"inline"`. */
  source: string;
};

/** Non-secret summary of user environment injection for previews and results. */
export type LaunchEnvSummary = {
  appliedKeys?: AppliedEnvKey[];
  skippedProtectedKeys?: string[];
};
