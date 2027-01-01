import i18n from '../i18n';
import { isProgramError, reportProgramError } from './programError.ts';
import type { LaunchStage } from '../types/domain';
import type { RemoteAgentErrorStage, RemoteFailure } from '../types/remote';

export const REMOTE_AGENT_ERROR_STAGES = [
  'agent_unsupported_platform',
  'agent_download_failed',
  'agent_verify_failed',
  'agent_remote_permission',
  'agent_handshake_failed',
] as const satisfies readonly RemoteAgentErrorStage[];

export type RemoteAgentFailure = RemoteFailure & { stage: RemoteAgentErrorStage };

export function isRemoteAgentErrorStage(value: unknown): value is RemoteAgentErrorStage {
  return typeof value === 'string' && (REMOTE_AGENT_ERROR_STAGES as readonly string[]).includes(value);
}

/**
 * Extract structured remote Agent lifecycle failure metadata (platform
 * unsupported, download failed, signature verification failed, remote
 * permission denied, or protocol handshake failed) from an IPC error or bare
 * `RemoteFailure`.
 */
export function extractRemoteAgentFailure(error: unknown): RemoteAgentFailure | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = 'remote' in error && (error as { remote?: unknown }).remote && typeof (error as { remote?: unknown }).remote === 'object'
    ? (error as { remote: Partial<RemoteFailure> }).remote
    : (error as Partial<RemoteFailure>);
  const stage = isRemoteAgentErrorStage(candidate.stage)
    ? candidate.stage
    : isRemoteAgentErrorStage(candidate.reason)
      ? candidate.reason
      : null;
  if (!stage) return null;
  const topMessage = typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message : '';
  const topAction = typeof (error as { action?: unknown }).action === 'string' ? (error as { action: string }).action : '';
  return {
    code: typeof candidate.code === 'string' ? candidate.code : `remote_${stage}`,
    stage,
    reason: typeof candidate.reason === 'string' ? candidate.reason : stage,
    message: typeof candidate.message === 'string' && candidate.message.trim() ? candidate.message : topMessage,
    action: typeof candidate.action === 'string' && candidate.action.trim() ? candidate.action : topAction,
    requestId: candidate.requestId ?? null,
    targetId: candidate.targetId ?? null,
    targetRevision: candidate.targetRevision ?? null,
    outcome: candidate.outcome === 'unknown' ? 'unknown' : 'failed',
    retryable: Boolean(candidate.retryable ?? (stage === 'agent_download_failed' || stage === 'agent_handshake_failed')),
    exitCode: candidate.exitCode ?? null,
    ...(candidate.receipt ? { receipt: candidate.receipt } : {}),
    ...(typeof candidate.agentTarget === 'string' && candidate.agentTarget ? { agentTarget: candidate.agentTarget } : {}),
    ...(typeof candidate.releaseUrl === 'string' && candidate.releaseUrl ? { releaseUrl: candidate.releaseUrl } : {}),
  };
}

// Joining punctuation follows the active UI language. Backend message bodies
// stay untouched (R7); Chinese joining matches the pre-i18n formatter.
function english(): boolean {
  return (i18n.resolvedLanguage ?? i18n.language ?? '').toLowerCase().startsWith('en');
}
function terminator(): string {
  return english() ? '.' : '。';
}
function separator(): string {
  return english() ? '. ' : '。';
}
function ended(text: string): boolean {
  return english() ? /[。！？.!?]$/.test(text) : /[。！？]$/.test(text);
}
function stripEnded(text: string): string {
  return english() ? text.replace(/[。！？.!?]+$/u, '').replace(/\s+$/, '') : text.replace(/[。！？\s]+$/, '');
}
function genericMessage(): string {
  return i18n.t('common.nativeError.operationFailed');
}
function genericAction(): string {
  return i18n.t('common.nativeError.retry');
}
function isGenericMessage(text: string): boolean {
  if (text.replace(/[。！？，,\s]/g, '') === '操作失败请重试' || /^操作失败[。！]?$/.test(text) || text === genericMessage()) return true;
  if (!english()) return false;
  const strip = (value: string) => value.replace(/[.!?\s]+$/g, '');
  const generic = strip(genericMessage());
  return generic !== '' && strip(text) === generic;
}
function isGenericAction(text: string): boolean {
  if (/^请重试[。！]?$/.test(text) || text === genericAction()) return true;
  if (!english()) return false;
  const strip = (value: string) => value.replace(/[.!?\s]+$/g, '');
  const generic = strip(genericAction());
  return generic !== '' && strip(text) === generic;
}
function finish(text: string): string {
  return ended(text) ? text : `${text}${terminator()}`;
}

/**
 * Launch failures carry the stable backend code `terminal_command_too_long` whose message
 * stays Chinese; display points route it to localized text instead of matching the message.
 */
export function launchFailureDetail(error: unknown): string | null {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'terminal_command_too_long') return null;
  return i18n.t('home.tools.terminalTooLongDetail');
}

const LAUNCH_STAGES: ReadonlySet<string> = new Set<LaunchStage>([
  'project_directory',
  'configuration',
  'skills',
  'tool',
  'terminal',
]);

/** Extracts the structured backend launch failure stage when present on an IPC error. */
export function extractLaunchStage(error: unknown): LaunchStage | null {
  if (!error || typeof error !== 'object') return null;
  const raw = (error as { launch_stage?: unknown; launchStage?: unknown }).launch_stage
    ?? (error as { launchStage?: unknown }).launchStage;
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return LAUNCH_STAGES.has(normalized) ? (normalized as LaunchStage) : null;
}

/** Whether the failure came from a remote host rather than from this machine. */
export function isRemoteFailure(error: unknown): boolean {
  return !!error && typeof error === 'object' && !!(error as { remote?: unknown }).remote;
}

/** Code of a program exception that crossed `lib/native.ts`. */
export const PROGRAM_ERROR_CODE = 'program_error';

/**
 * The text of a failure for the interface. A program exception (`TypeError` and the like) becomes a
 * general explanation with the next step and its original goes to the console. Backend failures,
 * strings and errors with a written message keep their words. `fallback` stands in for a value
 * without a message; without one the value itself is shown.
 */
export function errorMessage(error: unknown, fallback?: string): string {
  const general = () => `${i18n.t('common.nativeError.program')}${separator()}${i18n.t('common.nativeError.programNext')}`;
  if (isProgramError(error)) {
    reportProgramError(error);
    return general();
  }
  const value = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : null;
  if (value && value.message != null) return value.code === PROGRAM_ERROR_CODE ? general() : String(value.message);
  return fallback ?? (error == null ? '' : String(error));
}

/** A reason with the next step behind it, unless the reason already says it. */
export function withNextStep(reason: string, error: unknown): string {
  const action = error && typeof error === 'object' ? (error as { action?: unknown }).action : null;
  const next = typeof action === 'string' ? action.trim() : '';
  const plain = (text: string) => text.replace(/[\s，,。.！!]/g, '');
  return !next || plain(reason).includes(plain(next)) ? reason : `${reason} · ${next}`;
}

/** What went wrong without the suggested next step, for places that offer the step as a button. */
export function failureReason(error: unknown, fallback: string): string {
  if (isProgramError(error)) {
    reportProgramError(error);
    return fallback;
  }
  const value = typeof error === 'object' && error ? error as { message?: unknown; remote?: Partial<RemoteFailure> } : { message: error };
  const text = [value.message, value.remote?.message].find((item): item is string => typeof item === 'string' && !!item.trim() && !isGenericMessage(item.trim()));
  return text?.trim() ?? fallback;
}

export function formatFailure(error: unknown, objectText: string, nextText: string): string {
  const fallback = `${objectText}${separator()}${nextText}`;
  if (isProgramError(error)) {
    reportProgramError(error);
    return fallback;
  }
  if (typeof error === 'string') {
    const text = error.trim();
    return !text || isGenericMessage(text) ? fallback : text;
  }
  if (!error || typeof error !== 'object') return fallback;
  const value = error as { message?: unknown; action?: unknown; remote?: Partial<RemoteFailure> };
  const nestedMessage = typeof value.remote?.message === 'string' ? value.remote.message.trim() : '';
  const nestedAction = typeof value.remote?.action === 'string' ? value.remote.action.trim() : '';
  const topRaw = 'message' in value && value.message != null ? String(value.message).trim() : '';
  const raw = topRaw && !isGenericMessage(topRaw) ? topRaw : (nestedMessage || topRaw);
  const topAction = typeof value.action === 'string' ? value.action.trim() : '';
  const action = topAction && !isGenericAction(topAction) ? topAction : (nestedAction || topAction);
  if (!raw || isGenericMessage(raw)) {
    const next = action && !isGenericAction(action) ? action : nextText;
    return `${objectText}${separator()}${finish(next)}`;
  }
  const detail = stripEnded(raw);
  const next = action || nextText;
  const bare = stripEnded(next);
  if (!bare || detail.includes(bare)) return ended(raw) ? raw : `${detail}${terminator()}`;
  return `${detail}${separator()}${finish(next)}`;
}
