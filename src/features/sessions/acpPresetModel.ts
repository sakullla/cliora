import {
  normalizeAcpInitialSettings,
  type AcpInitialSetting,
  type AcpMcpServer,
  type AcpMcpTransport,
  type AcpProtocolPreference,
  type AcpSystemPromptMode,
} from '../../types/acp.ts';
import type { McpDefinition } from '../../types/resources';

/** One MCP server as the new-session dialog edits it; launch and presets sanitize into AcpMcpServer. */
export type AcpServerDraft = {
  name: string;
  transport: AcpMcpTransport;
  command: string;
  args: string;
  url: string;
};

/**
 * Reusable ACP launch preset, matching `src/types/acpPresets.ts` and the Rust
 * serde(rename_all = "camelCase") domain contract. Credentials (MCP env/headers)
 * are never stored in a preset.
 */
export type AcpLaunchPreset = {
  id: string;
  name: string;
  protocol: AcpProtocolPreference;
  additionalDirectories: string[];
  systemPrompt: { mode: AcpSystemPromptMode; text: string } | null;
  mcpServers: AcpMcpServer[];
  endpointId: string | null;
  /** Mode, model and thought level chosen before launch; absent on an older preset. */
  initialSettings?: AcpInitialSetting[];
  updatedAt: number;
};

/** Draft payload sent when creating or updating a preset. */
export type AcpLaunchPresetDraft = {
  id?: string;
  name: string;
  protocol: AcpProtocolPreference;
  additionalDirectories: string[];
  systemPrompt: { mode: AcpSystemPromptMode; text: string } | null;
  mcpServers: AcpMcpServer[];
  endpointId: string | null;
  initialSettings?: AcpInitialSetting[];
};

/** Injectable persistence adapter so integration can plug in `acpPresetsApi.ts` directly. */
export type AcpPresetStore = {
  loadPresets: () => Promise<AcpLaunchPreset[]>;
  savePreset: (draft: AcpLaunchPresetDraft) => Promise<AcpLaunchPreset>;
  deletePreset: (id: string) => Promise<void>;
};

/** Dialog-side editable ACP advanced configuration snapshot. */
export type AcpAdvancedState = {
  protocol: AcpProtocolPreference;
  additionalDirectories: string[];
  systemPromptText: string;
  systemPromptMode: AcpSystemPromptMode;
  mcpServers: AcpServerDraft[];
  endpointId: string;
  /** Mode, model and thought level for the launcher's "Default" entry; empty keeps every default. */
  initialSettings: AcpInitialSetting[];
};

export type AcpServerValidationCode =
  | 'name_missing'
  | 'command_missing'
  | 'url_missing'
  | 'url_invalid'
  | 'sse_in_v2';

export type AcpServerValidationIssue = {
  code: AcpServerValidationCode;
  severity: 'error' | 'warning';
};

export type AdvancedSummaryBadgeKind =
  | 'settings'
  | 'protocol'
  | 'dirs'
  | 'prompt'
  | 'mcp'
  | 'endpoint'
  | 'worktree'
  | 'resume';

export type AdvancedSummaryBadge = {
  kind: AdvancedSummaryBadgeKind;
  count?: number;
};

export type AdvancedConfigSummary = {
  activeCount: number;
  badges: AdvancedSummaryBadge[];
};

export type LaunchSummaryBadgeTone = 'neutral' | 'accent' | 'warning';

export type LaunchSummaryBadgeKind =
  | 'endpoint'
  | 'access_acp'
  | 'access_terminal'
  | 'acp_dependency'
  | 'mode_yolo'
  | 'place_worktree'
  | 'resume'
  | 'settings'
  | 'protocol'
  | 'dirs'
  | 'prompt'
  | 'mcp';

export type LaunchSummaryBadge = {
  kind: LaunchSummaryBadgeKind;
  tone: LaunchSummaryBadgeTone;
  count?: number;
  label?: string;
};

export type LaunchOverviewInput = {
  endpointId: string;
  endpointName?: string;
  interaction: 'terminal' | 'acp';
  savedInteraction: 'terminal' | 'acp';
  acpUsable: boolean;
  acpState: 'supported' | 'unverified' | 'unsupported';
  acpManualDependency?: string | null;
  launchMode: 'normal' | 'yolo';
  isRemote: boolean;
  place: 'direct' | 'worktree';
  resumeOption: boolean;
  resumeLatest: boolean;
  acpOptions: boolean;
  defaultProtocol: AcpProtocolPreference;
  protocol: AcpProtocolPreference;
  additionalDirectories: readonly string[];
  systemPromptText: string;
  mcpServers: readonly AcpServerDraft[];
  initialSettings?: readonly AcpInitialSetting[];
  worktreeOptions: boolean;
  hasCustomWorktree: boolean;
};

export type LaunchOverviewSummary = {
  activeCount: number;
  badges: LaunchSummaryBadge[];
};

export const ACP_PRESETS_STORAGE_KEY = 'cliora:acp-launch-presets';

const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

/** Normalize a directory string for duplicate detection without altering its display form. */
export function normalizeDirectoryKey(directory: string): string {
  const cleaned = directory.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return WINDOWS_DRIVE_PREFIX.test(cleaned) ? cleaned.toLowerCase() : cleaned;
}

/** Trim and append a directory unless an equivalent path is already present. */
export function uniqueDirectoryPush(directories: readonly string[], candidate: string): string[] {
  const trimmed = candidate.trim();
  if (!trimmed) return [...directories];
  const key = normalizeDirectoryKey(trimmed);
  if (directories.some((item) => normalizeDirectoryKey(item) === key)) return [...directories];
  return [...directories, trimmed];
}

/** Deduplicate and trim a list of directories while preserving first-seen order. */
export function normalizeDirectories(directories: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of directories) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeDirectoryKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Parse whitespace-separated CLI args string into an array. */
export function splitArgsString(args: string): string[] {
  return args.trim().split(/\s+/).filter(Boolean);
}

/** Convert an editable MCP server draft into a sanitized AcpMcpServer (no secrets). */
export function serverDraftToSpec(draft: AcpServerDraft): AcpMcpServer | null {
  const name = draft.name.trim();
  if (!name) return null;
  if (draft.transport === 'stdio') {
    return {
      name,
      transport: 'stdio',
      command: draft.command.trim(),
      args: splitArgsString(draft.args),
    };
  }
  return {
    name,
    transport: draft.transport,
    url: draft.url.trim(),
  };
}

/**
 * Strip sensitive runtime-only fields (`environment`, `headers`) from an AcpMcpServer
 * before persisting into a preset or comparing normalized configs.
 */
export function sanitizeMcpServerForPreset(server: AcpMcpServer): AcpMcpServer | null {
  const name = server.name.trim();
  if (!name) return null;
  if (server.transport === 'stdio') {
    return {
      name,
      transport: 'stdio',
      command: (server.command ?? '').trim(),
      args: (server.args ?? []).map((item) => item.trim()).filter(Boolean),
    };
  }
  return {
    name,
    transport: server.transport === 'sse' ? 'sse' : 'http',
    url: (server.url ?? '').trim(),
  };
}

/** Convert a stored AcpMcpServer into a dialog-editable draft row. */
export function serverSpecToDraft(server: AcpMcpServer): AcpServerDraft {
  return {
    name: server.name ?? '',
    transport: server.transport === 'http' || server.transport === 'sse' ? server.transport : 'stdio',
    command: server.command ?? '',
    args: (server.args ?? []).join(' '),
    url: server.url ?? '',
  };
}

/**
 * Map a Cliora managed MCP library definition into a session draft row.
 * Intentionally excludes `env` and `headers` to preserve the secret boundary.
 */
export function mcpDefinitionToServerDraft(
  definition: Pick<McpDefinition, 'name' | 'transport' | 'command' | 'args' | 'url'>,
): AcpServerDraft {
  const transport: AcpMcpTransport = definition.transport === 'http' || definition.transport === 'sse'
    ? definition.transport
    : 'stdio';
  return {
    name: definition.name.trim(),
    transport,
    command: transport === 'stdio' ? (definition.command ?? '').trim() : '',
    args: transport === 'stdio' ? (definition.args ?? []).join(' ') : '',
    url: transport === 'stdio' ? '' : (definition.url ?? '').trim(),
  };
}

/** Whether a managed MCP definition carries env vars or headers that will NOT be copied. */
export function mcpDefinitionHasCredentials(
  definition: Pick<McpDefinition, 'env' | 'headers'>,
): boolean {
  return Object.keys(definition.env ?? {}).length > 0 || Object.keys(definition.headers ?? {}).length > 0;
}

/** Return clean default ACP advanced state for resetting or initializing. */
export function defaultAdvancedState(defaultProtocol: AcpProtocolPreference = 'v1'): AcpAdvancedState {
  return {
    protocol: defaultProtocol,
    additionalDirectories: [],
    systemPromptText: '',
    systemPromptMode: 'append',
    mcpServers: [],
    endpointId: '',
    initialSettings: [],
  };
}

/** Convert current dialog advanced state into a sanitized preset draft ready for saving. */
export function stateToPresetDraft(
  state: AcpAdvancedState,
  name: string,
  id?: string,
): AcpLaunchPresetDraft {
  const promptText = state.systemPromptText.trim();
  const mcpServers = state.mcpServers
    .map(serverDraftToSpec)
    .filter((item): item is AcpMcpServer => item !== null)
    .map(sanitizeMcpServerForPreset)
    .filter((item): item is AcpMcpServer => item !== null);
  const endpointId = state.endpointId.trim() || null;
  return {
    ...(id ? { id } : {}),
    name: name.trim(),
    protocol: state.protocol === 'auto' ? 'auto' : 'v1',
    additionalDirectories: normalizeDirectories(state.additionalDirectories),
    systemPrompt: promptText
      ? { mode: state.systemPromptMode === 'override' ? 'override' : 'append', text: promptText }
      : null,
    mcpServers,
    endpointId,
    initialSettings: normalizeAcpInitialSettings(state.initialSettings ?? []),
  };
}

/** Hydrate dialog editable advanced state from a saved preset. */
export function presetToAdvancedState(preset: AcpLaunchPreset): AcpAdvancedState {
  return {
    protocol: preset.protocol === 'auto' ? 'auto' : 'v1',
    additionalDirectories: normalizeDirectories(preset.additionalDirectories ?? []),
    systemPromptText: preset.systemPrompt?.text ?? '',
    systemPromptMode: preset.systemPrompt?.mode === 'override' ? 'override' : 'append',
    mcpServers: (preset.mcpServers ?? [])
      .map(sanitizeMcpServerForPreset)
      .filter((item): item is AcpMcpServer => item !== null)
      .map(serverSpecToDraft),
    endpointId: preset.endpointId ?? '',
    initialSettings: normalizeAcpInitialSettings(preset.initialSettings ?? []),
  };
}

function normalizedPresetFingerprint(draft: Omit<AcpLaunchPresetDraft, 'id' | 'name'>): string {
  return JSON.stringify({
    protocol: draft.protocol,
    additionalDirectories: draft.additionalDirectories.map(normalizeDirectoryKey),
    systemPrompt: draft.systemPrompt
      ? { mode: draft.systemPrompt.mode, text: draft.systemPrompt.text.trim() }
      : null,
    mcpServers: draft.mcpServers.map((server) =>
      server.transport === 'stdio'
        ? { name: server.name, transport: 'stdio', command: server.command ?? '', args: server.args ?? [] }
        : { name: server.name, transport: server.transport, url: server.url ?? '' },
    ),
    endpointId: draft.endpointId ?? null,
    initialSettings: normalizeAcpInitialSettings(draft.initialSettings ?? [])
      .map((setting) => [setting.selector, setting.value]),
  });
}

/** Check whether the current dialog state matches a saved preset (ignoring formatting/whitespace). */
export function presetsStateEqual(state: AcpAdvancedState, preset: AcpLaunchPreset): boolean {
  const fromState = stateToPresetDraft(state, preset.name);
  const fromPreset: Omit<AcpLaunchPresetDraft, 'id' | 'name'> = {
    protocol: preset.protocol === 'auto' ? 'auto' : 'v1',
    additionalDirectories: normalizeDirectories(preset.additionalDirectories ?? []),
    systemPrompt: preset.systemPrompt?.text?.trim()
      ? { mode: preset.systemPrompt.mode === 'override' ? 'override' : 'append', text: preset.systemPrompt.text.trim() }
      : null,
    mcpServers: (preset.mcpServers ?? [])
      .map(sanitizeMcpServerForPreset)
      .filter((item): item is AcpMcpServer => item !== null),
    endpointId: preset.endpointId?.trim() || null,
    initialSettings: normalizeAcpInitialSettings(preset.initialSettings ?? []),
  };
  return normalizedPresetFingerprint(fromState) === normalizedPresetFingerprint(fromPreset);
}

/** Validate a single MCP server draft card and return inline issues/warnings. */
export function validateServerDraft(
  server: AcpServerDraft,
  protocol: AcpProtocolPreference,
): AcpServerValidationIssue[] {
  const issues: AcpServerValidationIssue[] = [];
  if (!server.name.trim()) {
    issues.push({ code: 'name_missing', severity: 'error' });
  }
  if (server.transport === 'stdio') {
    if (!server.command.trim()) {
      issues.push({ code: 'command_missing', severity: 'error' });
    }
  } else {
    const url = server.url.trim();
    if (!url) {
      issues.push({ code: 'url_missing', severity: 'error' });
    } else if (!/^https?:\/\/\S+/i.test(url)) {
      issues.push({ code: 'url_invalid', severity: 'error' });
    }
    if (server.transport === 'sse' && protocol === 'auto') {
      issues.push({ code: 'sse_in_v2', severity: 'warning' });
    }
  }
  return issues;
}

/** Compute compact summary badges for the collapsed "Advanced Settings" button. */
export function summarizeAdvancedConfig(input: {
  acpOptions: boolean;
  defaultProtocol: AcpProtocolPreference;
  protocol: AcpProtocolPreference;
  additionalDirectories: readonly string[];
  systemPromptText: string;
  mcpServers: readonly AcpServerDraft[];
  initialSettings?: readonly AcpInitialSetting[];
  endpointId: string;
  worktreeOptions: boolean;
  hasCustomWorktree: boolean;
  resumeOption: boolean;
  resumeLatest: boolean;
}): AdvancedConfigSummary {
  const badges: AdvancedSummaryBadge[] = [];
  let activeCount = 0;

  if (input.endpointId) {
    badges.push({ kind: 'endpoint' });
    activeCount += 1;
  }
  if (input.acpOptions) {
    const settingsCount = normalizeAcpInitialSettings(input.initialSettings ?? []).length;
    if (settingsCount > 0) {
      badges.push({ kind: 'settings', count: settingsCount });
      activeCount += settingsCount;
    }
    if (input.protocol !== input.defaultProtocol || input.protocol === 'auto') {
      badges.push({ kind: 'protocol' });
      if (input.protocol !== input.defaultProtocol) activeCount += 1;
    }
    const dirCount = normalizeDirectories(input.additionalDirectories).length;
    if (dirCount > 0) {
      badges.push({ kind: 'dirs', count: dirCount });
      activeCount += 1;
    }
    if (input.systemPromptText.trim()) {
      badges.push({ kind: 'prompt' });
      activeCount += 1;
    }
    const serverCount = input.mcpServers.filter((item) => item.name.trim()).length;
    if (serverCount > 0) {
      badges.push({ kind: 'mcp', count: serverCount });
      activeCount += 1;
    }
  }
  if (input.worktreeOptions && input.hasCustomWorktree) {
    badges.push({ kind: 'worktree' });
    activeCount += 1;
  }
  if (input.resumeOption && input.resumeLatest) {
    badges.push({ kind: 'resume' });
    activeCount += 1;
  }

  return { activeCount, badges };
}

/**
 * Compute compact overview badges and non-default override count for the
 * collapsed "Advanced settings" trigger in the new-session form.
 */
export function summarizeLaunchOverview(input: LaunchOverviewInput): LaunchOverviewSummary {
  const inner = summarizeAdvancedConfig({
    acpOptions: input.acpOptions,
    defaultProtocol: input.defaultProtocol,
    protocol: input.protocol,
    additionalDirectories: input.additionalDirectories,
    systemPromptText: input.systemPromptText,
    mcpServers: input.mcpServers,
    initialSettings: input.initialSettings,
    endpointId: input.endpointId,
    worktreeOptions: input.worktreeOptions,
    hasCustomWorktree: input.hasCustomWorktree,
    resumeOption: input.resumeOption,
    resumeLatest: input.resumeLatest,
  });

  if (input.endpointId) {
    const badges: LaunchSummaryBadge[] = [
      {
        kind: 'endpoint',
        tone: 'accent',
        label: input.endpointName?.trim() || undefined,
      },
    ];
    let activeCount = Math.max(1, inner.activeCount);
    if (input.acpOptions) {
      if (input.launchMode === 'yolo') {
        badges.push({ kind: 'mode_yolo', tone: 'warning' });
        activeCount += 1;
      }
      for (const badge of inner.badges) {
        if (badge.kind === 'endpoint' || badge.kind === 'worktree' || badge.kind === 'resume') continue;
        badges.push({ kind: badge.kind, tone: 'accent', count: badge.count });
      }
    }
    return { activeCount, badges };
  }

  const badges: LaunchSummaryBadge[] = [];
  let activeCount = inner.activeCount;

  if (input.interaction === 'acp') {
    badges.push({
      kind: 'access_acp',
      tone: input.acpUsable ? 'accent' : 'warning',
    });
    const depName = input.acpManualDependency?.trim();
    if (input.acpUsable && depName) {
      badges.push({ kind: 'acp_dependency', tone: 'warning', label: depName });
    }
  } else {
    badges.push({ kind: 'access_terminal', tone: 'neutral' });
  }

  if (input.interaction !== input.savedInteraction) {
    activeCount += 1;
  }

  if (input.launchMode === 'yolo') {
    badges.push({ kind: 'mode_yolo', tone: 'warning' });
    activeCount += 1;
  }

  const worktreeSelected = !input.isRemote && !input.resumeLatest && input.place === 'worktree';
  if (worktreeSelected) {
    badges.push({ kind: 'place_worktree', tone: 'accent' });
    if (!(input.worktreeOptions && input.hasCustomWorktree)) {
      activeCount += 1;
    }
  }

  if (input.resumeOption && input.resumeLatest) {
    badges.push({ kind: 'resume', tone: 'accent' });
  }

  for (const badge of inner.badges) {
    if (badge.kind === 'endpoint' || badge.kind === 'worktree' || badge.kind === 'resume') continue;
    badges.push({ kind: badge.kind, tone: 'accent', count: badge.count });
  }

  return { activeCount, badges };
}

function readPresetsFromStorage(): AcpLaunchPreset[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(ACP_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is AcpLaunchPreset =>
        !!item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string',
      )
      .map((item): AcpLaunchPreset => ({
        id: item.id,
        name: item.name.trim(),
        protocol: item.protocol === 'auto' ? 'auto' : 'v1',
        additionalDirectories: normalizeDirectories(Array.isArray(item.additionalDirectories) ? item.additionalDirectories : []),
        systemPrompt: item.systemPrompt?.text?.trim()
          ? { mode: item.systemPrompt.mode === 'override' ? 'override' : 'append', text: item.systemPrompt.text.trim() }
          : null,
        mcpServers: Array.isArray(item.mcpServers)
          ? item.mcpServers.map(sanitizeMcpServerForPreset).filter((entry): entry is AcpMcpServer => entry !== null)
          : [],
        endpointId: typeof item.endpointId === 'string' && item.endpointId.trim() ? item.endpointId.trim() : null,
        initialSettings: normalizeAcpInitialSettings(item.initialSettings),
        updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function writePresetsToStorage(presets: AcpLaunchPreset[]): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(ACP_PRESETS_STORAGE_KEY, JSON.stringify(presets));
}

function generatePresetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `acp-preset-${crypto.randomUUID()}`;
  }
  return `acp-preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Default browser/fallback preset store backed by `localStorage` under the
 * shared key `cliora:acp-launch-presets`. Replaced at integration time by
 * injecting `acpPresetsApi.ts` via `presetStore`.
 */
export const localStorageAcpPresetStore: AcpPresetStore = {
  async loadPresets(): Promise<AcpLaunchPreset[]> {
    return readPresetsFromStorage();
  },
  async savePreset(draft: AcpLaunchPresetDraft): Promise<AcpLaunchPreset> {
    const name = draft.name.trim();
    if (!name) throw new Error('Preset name is required');
    const existing = readPresetsFromStorage();
    const id = draft.id?.trim() || generatePresetId();
    const saved: AcpLaunchPreset = {
      id,
      name,
      protocol: draft.protocol === 'auto' ? 'auto' : 'v1',
      additionalDirectories: normalizeDirectories(draft.additionalDirectories),
      systemPrompt: draft.systemPrompt?.text?.trim()
        ? { mode: draft.systemPrompt.mode === 'override' ? 'override' : 'append', text: draft.systemPrompt.text.trim() }
        : null,
      mcpServers: draft.mcpServers
        .map(sanitizeMcpServerForPreset)
        .filter((entry): entry is AcpMcpServer => entry !== null),
      endpointId: draft.endpointId?.trim() || null,
      initialSettings: normalizeAcpInitialSettings(draft.initialSettings ?? []),
      updatedAt: Date.now(),
    };
    const next = [saved, ...existing.filter((item) => item.id !== id)];
    writePresetsToStorage(next);
    return saved;
  },
  async deletePreset(id: string): Promise<void> {
    const existing = readPresetsFromStorage();
    writePresetsToStorage(existing.filter((item) => item.id !== id));
  },
};
