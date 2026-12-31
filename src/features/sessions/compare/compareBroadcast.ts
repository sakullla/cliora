import { mapSettled } from '../../../lib/mapSettled.ts';
import { deliveryUncertain } from '../acp/acpBatchApproval.ts';
import { COMPARE_MAX_CANDIDATES, type CompareCandidateRecord } from './compareGroupModel.ts';

export type BroadcastOutcome = {
  sent: number;
  queued: number;
  failed: Array<{ id: string; label: string; reason: string; uncertain: boolean }>;
};

/** Resumed or migrated groups can refer to one live session more than once.
 * Each recipient gets one attempt. A timeout is never an automatic retry. */
export async function broadcastToCandidates(
  candidates: readonly CompareCandidateRecord[],
  ids: readonly string[],
  deliver: (sessionId: string, candidate: CompareCandidateRecord) => Promise<'sent' | 'queued'>,
  explain: (error: unknown, uncertain: boolean) => string,
): Promise<BroadcastOutcome> {
  const wanted = new Set(ids);
  const recipients = new Map<string, CompareCandidateRecord>();
  for (const item of candidates) {
    if (!wanted.has(item.id) || !item.sessionId || item.cleanedUp || item.launchError) continue;
    if (!recipients.has(item.sessionId)) recipients.set(item.sessionId, item);
  }
  const entries = [...recipients];
  const results = await mapSettled(entries, COMPARE_MAX_CANDIDATES, ([id, candidate]) => deliver(id, candidate));
  const report: BroadcastOutcome = { sent: 0, queued: 0, failed: [] };
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      report[result.value] += 1;
      return;
    }
    const { id, label } = entries[index][1];
    const uncertain = deliveryUncertain(result.reason);
    report.failed.push({ id, label, reason: explain(result.reason, uncertain), uncertain });
  });
  return report;
}

/** A terminal can interpret tabs, escape sequences and line breaks as actions.
 * Only the final carriage return submits. Local secret instructions may introduce
 * newlines, which require the receiving terminal's bracketed paste mode. */
export function terminalBroadcastInput(text: string, bracketedPaste: boolean): string | null {
  if (!text.trim() || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text)) return null;
  if (!text.includes('\n')) return text + '\r';
  return bracketedPaste ? '\x1b[200~' + text + '\x1b[201~\r' : null;
}
