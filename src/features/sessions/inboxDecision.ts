import type { AcpInboxRequest } from './acpStore';

const jumpOnly = { approve: false, deny: false };

export function inlineActions(request?: AcpInboxRequest) {
  if (request?.kind !== 'approval' || !request.id || request.redline || request.redlineReason) return jumpOnly;
  // What is hidden, could not be read or did not arrive whole cannot be judged here. Refusing stays possible.
  const readable = !request.preview?.masked && !request.preview?.incomplete && (request.preview?.raw ?? null) === null;
  if (request.actionKind === 'access') return { approve: readable, deny: true };
  if (request.actionKind !== 'permission') return jumpOnly;
  return { approve: readable && !!request.allowOptionId, deny: !!request.rejectOptionId };
}

/** Compares what the agent sent, whole. The readable form (`preview`) is left out on purpose. */
export function sameInboxApproval(shown: AcpInboxRequest, live: AcpInboxRequest): boolean {
  return shown.kind === 'approval' && live.kind === 'approval' && !live.redline
    && shown.id === live.id && shown.cardId === live.cardId && shown.turnId === live.turnId
    && shown.actionKind === live.actionKind && shown.summary === live.summary && shown.label === live.label
    && shown.allowOptionId === live.allowOptionId && shown.rejectOptionId === live.rejectOptionId
    && (shown.source === live.source || JSON.stringify(shown.source) === JSON.stringify(live.source));
}

export function requestKindLabel(request: AcpInboxRequest) {
  return request.kind === 'approval' ? 'sessions.inboxApproval'
    : request.kind === 'question' ? 'sessions.inboxQuestion' : 'sessions.inboxLogin';
}

export type InboxKey = 'approve' | 'deny' | 'open' | 'next' | 'previous';
type KeyPress = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean; keyCode?: number };

/** What a key means in the inbox. Text that is being composed never decides anything. */
export function inboxKey(event: KeyPress, mac: boolean): InboxKey | null {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return null;
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (mod) return event.key === 'Enter' ? 'approve' : event.key === 'Backspace' ? 'deny' : null;
  if (event.ctrlKey || event.metaKey) return null;
  return event.key === 'Enter' ? 'open' : event.key === 'ArrowDown' ? 'next' : event.key === 'ArrowUp' ? 'previous' : null;
}

/**
 * One press answers one request. After a decision the key has to come up before the next one
 * counts, also where the system sends a held key as new presses. macOS reports no release of a
 * key while Command is down, so there the release of Command counts too.
 */
export function createDecisionGate(mac: boolean) {
  let locked = false;
  return {
    press(repeat: boolean): boolean {
      const fresh = !repeat && !locked;
      locked = true;
      return fresh;
    },
    release(key: string) {
      if (key === 'Enter' || key === 'Backspace' || (mac && key === 'Meta')) locked = false;
    },
    reset() { locked = false; },
    get locked() { return locked; },
  };
}

export function jumpReason(request?: AcpInboxRequest) {
  switch (request?.redlineReason) {
    case 'prompt_secret_redline': return 'sessions.inboxJumpOnlySecret';
    case 'question': return 'sessions.inboxJumpOnlyQuestion';
    case 'elicitation': return 'sessions.inboxJumpOnlyElicitation';
    case 'auth': return 'sessions.inboxJumpOnlyAuth';
    case 'ambiguous_options': return 'sessions.inboxJumpOnlyComplex';
    default: return null;
  }
}
