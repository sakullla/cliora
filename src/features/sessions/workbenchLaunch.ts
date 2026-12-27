import { native, nativeAvailable } from '../../lib/native';
import type { HistorySession } from '../../types/history';
import { cappedLaunchMode, preferredLaunchMode, type LaunchEnvironmentSelection, type LaunchMode, type LaunchRequest, type LaunchResult, type LaunchSettings } from '../../types/launch';
import { launchYoloSupport, preferredYoloAvailable, type AdapterDescriptor } from '../../types/native';

export type WorkbenchRetry =
  | { kind: 'launch'; request: LaunchRequest }
  // A remote history record retries against its own host.
  | { kind: 'resume'; id: string; mode: LaunchMode; targetId?: string; interaction?: 'terminal' | 'acp'; directoryOverride?: string; environment?: LaunchEnvironmentSelection };
export type WorkbenchFailure = { detail: string; retry: WorkbenchRetry };
export type RemoteWorkbenchIntent = { token: number; toolId?: string; targetId?: string; quickLaunch?: boolean; chooseDirectory?: boolean };

/** The id of the session a launch really opened, whichever host owns it: a workbench
 *  terminal or an ACP conversation. A desktop or external terminal launch returns null. */
export function workbenchSessionId(result: LaunchResult): string | null {
  if (result.status !== 'session_started' && result.status !== 'acp_started') return null;
  return result.sessionId ?? null;
}

/** A conversation is not a PTY session: it publishes its own snapshot. */
export function isAcpLaunch(result: LaunchResult): boolean {
  return result.status === 'acp_started' || result.interaction === 'acp';
}

/** Home and the workbench preview the same route they launch. A later read can only reduce permissions. */
export function recentResumePlan(
  descriptor: AdapterDescriptor | undefined,
  settings: LaunchSettings | null,
  session: HistorySession | undefined,
  shown?: LaunchMode,
) {
  const modeFor = (available: boolean) => {
    const mode = preferredLaunchMode(settings, 'cli', available);
    return shown ? cappedLaunchMode(shown, mode) : mode;
  };
  const conversationMode = modeFor(launchYoloSupport(descriptor, 'acp').available);
  const request = session ? historyConversationRequest(descriptor, settings, session, conversationMode) : null;
  const mode = request ? conversationMode : modeFor(preferredYoloAvailable(descriptor, settings, { resume: true }));
  return { request, mode };
}

/**
 * The ACP conversation request that continues an indexed history session, when the
 * stored interaction preference is a conversation and the adapter's own ACP entry
 * declares it can load a previous native session. Otherwise null: the resume stays
 * the terminal launch it always was. A YOLO resume the ACP entry cannot express also
 * stays a terminal instead of silently dropping YOLO.
 */
export function historyConversationRequest(
  descriptor: AdapterDescriptor | null | undefined,
  settings: { interaction?: 'terminal' | 'acp'; interactionError?: string | null } | null | undefined,
  session: Pick<HistorySession, 'toolId' | 'nativeId' | 'cwd' | 'projectId'> & { effectiveCwd?: string | null },
  mode: LaunchMode,
  directoryOverride?: string | null,
): LaunchRequest | null {
  if (!descriptor || descriptor.launchForm === 'desktop') return null;
  if (settings?.interaction !== 'acp' || settings.interactionError) return null;
  const acp = descriptor.acp;
  if (!acp || acp.state === 'unsupported' || !acp.entry?.capabilities.resume) return null;
  const nativeId = session.nativeId?.trim();
  const explicitOverride = directoryOverride?.trim() || null;
  const directory = explicitOverride || session.effectiveCwd?.trim() || session.cwd?.trim();
  if (!nativeId || !directory) return null;
  if (mode === 'yolo' && !launchYoloSupport(descriptor, 'acp').available) return null;
  return {
    toolId: session.toolId,
    // An explicit recovery directory replaces the original/linked project path, so drop any stale project binding.
    projectId: explicitOverride ? null : session.projectId,
    sessionId: null,
    mode,
    directory,
    worktreeIntent: 'given',
    initialPrompt: null,
    resumeLatest: false,
    interaction: 'acp',
    resumeNativeId: nativeId,
  };
}

/**
 * Whether a remote SSH history session can continue directly as an ACP conversation
 * when the workbench interaction preference is `acp` and the adapter's ACP entry
 * supports remote resume in the requested launch mode.
 */
export function canResumeRemoteAsConversation(
  descriptor: AdapterDescriptor | null | undefined,
  settings: { interaction?: 'terminal' | 'acp'; interactionError?: string | null } | null | undefined,
  session: Pick<HistorySession, 'nativeId' | 'cwd'>,
  mode: LaunchMode,
): boolean {
  if (!descriptor || descriptor.launchForm === 'desktop') return false;
  if (settings?.interaction !== 'acp' || settings.interactionError) return false;
  const acp = descriptor.acp;
  if (!acp || acp.state === 'unsupported' || !acp.entry?.capabilities.resume || acp.remoteRefusal) return false;
  const nativeId = session.nativeId?.trim();
  const directory = session.cwd?.trim();
  if (!nativeId || !directory || !directory.startsWith('/') || /[\u0000-\u001f\u007f]/.test(directory)) return false;
  if (mode === 'yolo' && !launchYoloSupport(descriptor, 'acp').available) return false;
  return true;
}

/** A read of the launch settings that takes longer counts as failed, so nothing waits for it forever. */
export const LAUNCH_SETTINGS_LIMIT_MS = 8000;
/** `pending`, or a rejection once the limit has passed. */
export function withinSettingsLimit<T>(pending: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('launch settings: no answer')), LAUNCH_SETTINGS_LIMIT_MS);
    pending.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
}

/** Desktop launches never become workbench sessions. */
export async function failedInWorkbench(desktop = false): Promise<boolean> {
  if (desktop || !nativeAvailable) return false;
  try { return (await withinSettingsLimit(native.getLaunchSettings())).selected === 'workbench'; }
  catch { return false; }
}
