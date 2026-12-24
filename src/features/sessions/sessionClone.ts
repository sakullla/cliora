import {
  ACP_LEGACY_MODEL_CONFIG,
  normalizeAcpInitialSettings,
  type AcpEndpointSummary,
  type AcpInitialSetting,
  type AcpInitialSettingSelector,
  type AcpProtocolPreference,
  type AcpSessionConfig,
  type AcpSessionEnvironment,
  type AcpSessionSnapshot,
  type EndpointLaunchOptions,
} from '../../types/acp.ts';
import { launchYoloSupport, type AdapterDescriptor } from '../../types/native.ts';
import type { LaunchMode, LaunchRequest, WorkbenchSession } from '../../types/launch.ts';

const INITIAL_SELECTORS: readonly AcpInitialSettingSelector[] = ['mode', 'model', 'thought_level'];

export type CloneBinding = { workspaceId: string; repositoryId: string } | Record<string, never>;

export type CloneArrangement = {
  pinned: string[];
  order: string[];
};

function trimmedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text : null;
}

function isInitialSelector(value: unknown): value is AcpInitialSettingSelector {
  return INITIAL_SELECTORS.includes(value as AcpInitialSettingSelector);
}

/**
 * Extracts the active mode, model, and thought level from a live or ended ACP
 * session's declared configuration so a cloned conversation inherits them.
 * Mirrors the host's precedence: declared config options win over legacy v1
 * modes/models when present.
 */
export function initialSettingsFromConfig(config: AcpSessionConfig | null | undefined): AcpInitialSetting[] {
  if (!config) return [];
  const found = new Map<AcpInitialSettingSelector, AcpInitialSetting>();
  const options = (config.options ?? []).filter((option) => option.type === 'boolean' || option.options.length > 0);
  if (options.length > 0) {
    for (const option of options) {
      if (option.type !== 'select' || !isInitialSelector(option.category) || found.has(option.category)) continue;
      const value = trimmedText(option.currentValue);
      if (!value) continue;
      found.set(option.category, { selector: option.category, configId: option.id, value });
    }
  } else {
    const modeId = trimmedText(config.modes?.currentModeId);
    if (modeId) found.set('mode', { selector: 'mode', value: modeId });
    const modelId = trimmedText(config.models?.currentModelId);
    if (modelId) found.set('model', { selector: 'model', configId: ACP_LEGACY_MODEL_CONFIG, value: modelId });
  }
  const ordered = INITIAL_SELECTORS.flatMap((selector) => {
    const entry = found.get(selector);
    return entry ? [entry] : [];
  });
  return normalizeAcpInitialSettings(ordered);
}

/** Whether a workbench session / snapshot represents an ACP endpoint conversation. */
export function isEndpointSession(
  session: Pick<WorkbenchSession, 'toolId'>,
  snapshot?: Pick<AcpSessionSnapshot, 'transport'> | null,
): boolean {
  return snapshot?.transport?.target === 'endpoint' || session.toolId === 'endpoint';
}

/**
 * Resolves the stored endpoint id for an endpoint ACP conversation. Prefers the
 * authoritative `transport.endpointId`, falling back to matching saved endpoints
 * when reading an older snapshot or test fixture without `endpointId`.
 */
export function resolveEndpointId(
  snapshot: Pick<AcpSessionSnapshot, 'transport'> | null | undefined,
  endpoints: readonly AcpEndpointSummary[],
): string | null {
  if (snapshot?.transport?.target !== 'endpoint') return null;
  const direct = trimmedText(snapshot.transport.endpointId);
  if (direct) return direct;
  const { name, host, kind } = snapshot.transport;
  if (name && host) {
    const exact = endpoints.filter((item) => item.name === name && item.host === host && item.kind === kind);
    if (exact.length === 1) return exact[0].id;
    const byNameHost = endpoints.filter((item) => item.name === name && item.host === host);
    if (byNameHost.length === 1) return byNameHost[0].id;
  }
  if (name) {
    const byName = endpoints.filter((item) => item.name === name);
    if (byName.length === 1) return byName[0].id;
  }
  if (host) {
    const byHost = endpoints.filter((item) => item.host === host);
    if (byHost.length === 1) return byHost[0].id;
  }
  return null;
}

/**
 * Resolves the LaunchMode a cloned session should start with.
 * For ACP/endpoint sessions, a live `autoApprove` toggle overrides the original
 * start mode so toggling YOLO on/off mid-session is faithfully inherited.
 */
export function resolveCloneMode(
  session: Pick<WorkbenchSession, 'mode'>,
  snapshot: Pick<AcpSessionSnapshot, 'autoApprove' | 'mode'> | null | undefined,
  interaction: 'acp' | 'terminal',
  tool: AdapterDescriptor | null | undefined,
  isEndpoint = false,
): LaunchMode {
  const wantsYolo = interaction === 'acp'
    ? (typeof snapshot?.autoApprove === 'boolean'
      ? snapshot.autoApprove
      : (snapshot?.mode ?? session.mode) === 'yolo')
    : session.mode === 'yolo';
  if (!wantsYolo) return 'normal';
  if (isEndpoint) return 'yolo';
  return !tool || launchYoloSupport(tool, interaction).available ? 'yolo' : 'normal';
}

/** Builds a terminal clone request: always stays in terminal mode and the source directory. */
export function buildCloneTerminalRequest(params: {
  session: Pick<WorkbenchSession, 'toolId' | 'projectId' | 'directory' | 'mode'>;
  tool?: AdapterDescriptor | null;
  binding?: CloneBinding;
}): LaunchRequest {
  const { session, tool = null, binding = {} } = params;
  const isRemote = !!session.projectId?.startsWith('remote:');
  return {
    ...binding,
    toolId: session.toolId,
    projectId: session.projectId,
    sessionId: null,
    mode: resolveCloneMode(session, null, 'terminal', tool, false),
    directory: session.directory || null,
    worktreeIntent: 'given',
    initialPrompt: null,
    resumeLatest: false,
    interaction: 'terminal',
    ...(isRemote ? { remoteIntent: { kind: 'new' as const } } : {}),
  };
}

/** Builds an ACP conversation clone request inheriting protocol, mode, settings, and environment. */
export function buildCloneAcpRequest(params: {
  session: Pick<WorkbenchSession, 'toolId' | 'projectId' | 'directory' | 'mode'>;
  snapshot?: AcpSessionSnapshot | null;
  tool?: AdapterDescriptor | null;
  binding?: CloneBinding;
  inheritedEnvironment?: AcpSessionEnvironment | null;
}): LaunchRequest {
  const { session, snapshot = null, tool = null, binding = {}, inheritedEnvironment = null } = params;
  const isRemote = !!session.projectId?.startsWith('remote:');
  const protocol: AcpProtocolPreference | undefined = snapshot?.connection?.preference;
  const initialSettings = initialSettingsFromConfig(snapshot?.config);
  const additionalDirectories = inheritedEnvironment?.additionalDirectories?.filter((item) => !!item.trim()) ?? [];
  const systemPrompt = inheritedEnvironment?.systemPrompt?.text?.trim() ? inheritedEnvironment.systemPrompt : null;
  const mcpServers = inheritedEnvironment?.mcpServers?.length ? inheritedEnvironment.mcpServers : [];

  return {
    ...binding,
    toolId: session.toolId,
    projectId: session.projectId,
    sessionId: null,
    mode: resolveCloneMode(session, snapshot, 'acp', tool, false),
    directory: session.directory || null,
    worktreeIntent: 'given',
    initialPrompt: null,
    resumeLatest: false,
    interaction: 'acp',
    ...(isRemote ? { remoteIntent: { kind: 'new' as const } } : {}),
    ...(protocol ? { protocol } : {}),
    ...(initialSettings.length ? { acpInitialSettings: initialSettings } : {}),
    ...(additionalDirectories.length ? { additionalDirectories } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(mcpServers.length ? { mcpServers } : {}),
  };
}

/** Builds `EndpointLaunchOptions` for cloning an endpoint ACP conversation. */
export function buildCloneEndpointOptions(params: {
  session: Pick<WorkbenchSession, 'mode'>;
  snapshot?: AcpSessionSnapshot | null;
  inheritedEnvironment?: AcpSessionEnvironment | null;
}): EndpointLaunchOptions {
  const { session, snapshot = null, inheritedEnvironment = null } = params;
  const protocol: AcpProtocolPreference = snapshot?.connection?.preference ?? 'auto';
  const mode = resolveCloneMode(session, snapshot, 'acp', null, true);
  const initialSettings = initialSettingsFromConfig(snapshot?.config);
  const additionalDirectories = inheritedEnvironment?.additionalDirectories?.filter((item) => !!item.trim()) ?? [];
  const systemPrompt = inheritedEnvironment?.systemPrompt?.text?.trim() ? inheritedEnvironment.systemPrompt : null;
  const mcpServers = inheritedEnvironment?.mcpServers?.length ? inheritedEnvironment.mcpServers : [];
  const hasEnvironment = initialSettings.length > 0 || additionalDirectories.length > 0 || !!systemPrompt || mcpServers.length > 0;

  return {
    protocol,
    mode,
    ...(hasEnvironment ? {
      sessionEnvironment: {
        ...(additionalDirectories.length ? { additionalDirectories } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(mcpServers.length ? { mcpServers } : {}),
        ...(initialSettings.length ? { initialSettings } : {}),
      },
    } : {}),
  };
}

/**
 * Places `newId` immediately after `sourceId` in the rail arrangement so a cloned
 * session appears right beneath the session it was cloned from. When `sourceId` is
 * pinned, `newId` joins the top of the unpinned order (just below pinned items)
 * without silently auto-pinning the clone.
 */
export function insertAfterInArrangement(
  current: CloneArrangement,
  sourceId: string,
  newId: string,
  maxOrderLimit = 200,
  seedOrder?: readonly string[],
): CloneArrangement {
  if (!newId || sourceId === newId) return current;
  const pinnedSet = new Set(current.pinned);
  const baseOrder = current.order.filter((id) => id !== newId);
  if (seedOrder?.length) {
    const known = new Set([...baseOrder, ...pinnedSet, newId]);
    for (const id of seedOrder) {
      if (id && !known.has(id)) {
        baseOrder.push(id);
        known.add(id);
      }
    }
  }
  const sourceOrderIndex = baseOrder.indexOf(sourceId);
  let nextOrder: string[];
  if (sourceOrderIndex >= 0) {
    nextOrder = [
      ...baseOrder.slice(0, sourceOrderIndex + 1),
      newId,
      ...baseOrder.slice(sourceOrderIndex + 1),
    ];
  } else if (pinnedSet.has(sourceId)) {
    nextOrder = [newId, ...baseOrder];
  } else {
    nextOrder = [...baseOrder, newId];
  }
  if (nextOrder.length > maxOrderLimit) {
    for (let index = nextOrder.length - 1; nextOrder.length > maxOrderLimit && index >= 0; index -= 1) {
      if (nextOrder[index] !== sourceId && nextOrder[index] !== newId) {
        nextOrder.splice(index, 1);
      }
    }
  }
  return { ...current, order: nextOrder };
}
