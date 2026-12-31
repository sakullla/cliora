import type { AcpInboxRequest } from './acpStore';

const jumpOnly = { approve: false, deny: false };

export function inlineActions(request?: AcpInboxRequest) {
  if (request?.kind !== 'approval' || !request.id || request.redline || request.redlineReason) return jumpOnly;
  if (request.actionKind === 'access') return { approve: true, deny: true };
  if (request.actionKind !== 'permission') return jumpOnly;
  return { approve: !!request.allowOptionId, deny: !!request.rejectOptionId };
}

export function sameInboxApproval(shown: AcpInboxRequest, live: AcpInboxRequest): boolean {
  return shown.kind === 'approval' && live.kind === 'approval' && !live.redline
    && shown.id === live.id && shown.cardId === live.cardId && shown.turnId === live.turnId
    && shown.actionKind === live.actionKind && shown.summary === live.summary && shown.label === live.label
    && shown.allowOptionId === live.allowOptionId && shown.rejectOptionId === live.rejectOptionId;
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
