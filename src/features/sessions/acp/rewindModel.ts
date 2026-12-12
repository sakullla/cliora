import { createContext } from 'react';
import type { AcpCheckpointList, AcpMessage } from '../../../types/acp';

/**
 * "回到此处" (ADR-6): going back to the moment before one of the person's prompts.
 * The code goes back through the turn's local Git checkpoint; the conversation forks
 * at that prompt with its text put back in the draft. Either part needs its own
 * capability, so each option says whether it is available and, if not, why.
 */

export type AcpRewindMode = 'both' | 'code' | 'conversation';

export type AcpRewindCodeReason =
  /** The checkpoint list is still being read. */
  | 'loading'
  /** It could not be read at all. */
  | 'unknown'
  | 'remote'
  | 'endpoint'
  | 'not_git'
  | 'git_missing'
  /** The turn has no checkpoint: older than the kept window, or none was taken. */
  | 'outside_window';

export type AcpRewindConversationReason =
  /** The agent did not declare `sessionCapabilities.fork`. */
  | 'no_fork'
  /** The conversation has no native session id to fork from. */
  | 'no_native'
  /** The agent never named this prompt's id, so it cannot fork there. */
  | 'not_forkable';

export type AcpRewindPart<R> = { available: true; reason: null } | { available: false; reason: R };

export type AcpRewindOption = {
  mode: AcpRewindMode;
  available: boolean;
  reason: AcpRewindCodeReason | AcpRewindConversationReason | null;
};

export type AcpRewindTarget = 'local' | 'remote' | 'endpoint' | null | undefined;

const ok = { available: true, reason: null } as const;

/** Whether the code of `turnId` can go back to before that turn. */
export function rewindCodePart(input: {
  turnId: string | null | undefined;
  target: AcpRewindTarget;
  checkpoints: AcpCheckpointList | null;
  loading?: boolean;
}): AcpRewindPart<AcpRewindCodeReason> {
  // A remote or endpoint conversation keeps no local checkpoint: no need to ask.
  if (input.target === 'remote') return { available: false, reason: 'remote' };
  if (input.target === 'endpoint') return { available: false, reason: 'endpoint' };
  const list = input.checkpoints;
  if (!list) return { available: false, reason: input.loading ? 'loading' : 'unknown' };
  if (!list.available) {
    switch (list.reason) {
      case 'ssh_unsupported': return { available: false, reason: 'remote' };
      case 'endpoint_unsupported': return { available: false, reason: 'endpoint' };
      case 'git_missing': return { available: false, reason: 'git_missing' };
      default: return { available: false, reason: 'not_git' };
    }
  }
  if (!input.turnId || !list.items.some((item) => item.turnId === input.turnId)) {
    return { available: false, reason: 'outside_window' };
  }
  return ok;
}

/** Whether the conversation can fork at `message`. */
export function rewindConversationPart(input: {
  fork: boolean;
  nativeSessionId: string | null | undefined;
  message: Pick<AcpMessage, 'role' | 'subagent' | 'protocolBound' | 'id'>;
}): AcpRewindPart<AcpRewindConversationReason> {
  if (!input.fork) return { available: false, reason: 'no_fork' };
  if (!input.nativeSessionId) return { available: false, reason: 'no_native' };
  const message = input.message;
  if (message.role !== 'user' || message.subagent || message.protocolBound !== true || !message.id) {
    return { available: false, reason: 'not_forkable' };
  }
  return ok;
}

/** The three choices in the order the dialog lists them; "both" fails with the code's
 *  reason first, then the conversation's. */
export function rewindOptions(
  code: AcpRewindPart<AcpRewindCodeReason>,
  conversation: AcpRewindPart<AcpRewindConversationReason>,
): AcpRewindOption[] {
  return [
    {
      mode: 'both',
      available: code.available && conversation.available,
      reason: code.reason ?? conversation.reason ?? null,
    },
    { mode: 'code', available: code.available, reason: code.reason },
    { mode: 'conversation', available: conversation.available, reason: conversation.reason },
  ];
}

/** The option chosen when the dialog opens: the first one available. */
export function defaultRewindMode(options: readonly AcpRewindOption[]): AcpRewindMode | null {
  return options.find((option) => option.available)?.mode ?? null;
}

/** Keeps a choice the reader made while it stays available, else falls back. */
export function resolveRewindMode(options: readonly AcpRewindOption[], chosen: AcpRewindMode | null): AcpRewindMode | null {
  if (chosen && options.some((option) => option.mode === chosen && option.available)) return chosen;
  return defaultRewindMode(options);
}

export function rewindTouchesCode(mode: AcpRewindMode | null): boolean {
  return mode === 'both' || mode === 'code';
}

export function rewindTouchesConversation(mode: AcpRewindMode | null): boolean {
  return mode === 'both' || mode === 'conversation';
}

/**
 * Whether a conversation can have "回到此处" on any prompt: a local one may have
 * checkpoints, and one that can fork may go back in the conversation. A cheap gate
 * before each prompt is decided with `rewindOffered`.
 */
export function rewindPossible(input: { target: AcpRewindTarget; fork: boolean; nativeSessionId: string | null | undefined }): boolean {
  return input.target === 'local' || (input.fork && !!input.nativeSessionId);
}

/**
 * Whether one prompt shows "回到此处": at least one of its parts can run. A checkpoint
 * list that is still unknown (loading or unreadable) counts as unavailable, so a prompt
 * whose conversation cannot fork stays without the entry until the list is read.
 */
export function rewindOffered(
  code: AcpRewindPart<AcpRewindCodeReason>,
  conversation: AcpRewindPart<AcpRewindConversationReason>,
): boolean {
  return code.available || conversation.available;
}

/** The prompt a rewind can start from: one of the person's own with a turn id. */
export function rewindableMessage(message: Pick<AcpMessage, 'role' | 'subagent' | 'turnId'>): boolean {
  return message.role === 'user' && !message.subagent && !!message.turnId;
}

export const REWIND_REASON_KEYS: Record<AcpRewindCodeReason | AcpRewindConversationReason, string> = {
  loading: 'sessions.acpRewindReasonLoading',
  unknown: 'sessions.acpRewindReasonUnknown',
  remote: 'sessions.acpRewindReasonRemote',
  endpoint: 'sessions.acpRewindReasonEndpoint',
  not_git: 'sessions.acpRewindReasonNotGit',
  git_missing: 'sessions.acpRewindReasonGitMissing',
  outside_window: 'sessions.acpRewindReasonOutsideWindow',
  no_fork: 'sessions.acpRewindReasonNoFork',
  no_native: 'sessions.acpRewindReasonNoNative',
  not_forkable: 'sessions.acpRewindReasonNotForkable',
};

/** What a prompt's action bar needs: whether this prompt has the entry, open the
 *  dialog, or why it cannot now. */
export type AcpRewindContextValue = {
  offered: (message: AcpMessage) => boolean;
  open: (message: AcpMessage) => void;
  /** Set while the conversation is busy or not ready: the action stays visible, disabled. */
  disabledReason: string | null;
};

/** Provided by a conversation that offers "回到此处"; absent elsewhere. */
export const AcpRewindContext = createContext<AcpRewindContextValue | null>(null);
