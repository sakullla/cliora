import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';

type PendingSnapshot = Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>;
const cache = new WeakMap<AcpTimelineItem[], { ids: string[]; cards: AcpTimelineItem[] }>();
const empty: readonly AcpTimelineItem[] = [];

export function pendingRequest(item: AcpTimelineItem): string | null {
  switch (item.kind) {
    case 'tool': return item.permission?.requestId ?? null;
    case 'access': return item.decision === 'pending' ? item.requestId : null;
    case 'elicitation': return item.decision === 'pending' ? item.requestId : null;
    default: return null;
  }
}

/** Published timelines are immutable. Resolve the newest live card for each
 * request once, then share the ordered result across status, badges and inbox.
 * Streaming output normally leaves the active cards close to the tail. */
export function pendingCards(snapshot: PendingSnapshot): readonly AcpTimelineItem[] {
  const { timeline, pending, state } = snapshot;
  if (state === 'closed' || state === 'failed' || !pending.length || !Array.isArray(timeline)) return empty;
  const cached = cache.get(timeline);
  if (cached && cached.ids === pending) return cached.cards;
  const missing = new Set(pending);
  const cards: AcpTimelineItem[] = [];
  for (let index = timeline.length - 1; index >= 0 && missing.size; index--) {
    const item = timeline[index];
    const id = pendingRequest(item);
    if (id && missing.delete(id)) cards.push(item);
  }
  cards.reverse();
  cache.set(timeline, { ids: pending, cards });
  return cards;
}
