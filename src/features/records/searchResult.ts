import type { HistoryMessage, HistorySession } from '../../types/history';
import { isInjected } from './messageKind';

export type RecordVisit = { id: string; query: string; messageId?: string; token: number };

/** When a match is beyond the ellipsis keep some context on each side of it. */
export function searchLabel(label: string, query: string) {
  if (!query) return label;
  const lower = label.toLowerCase();
  const at = lower.indexOf(query.toLowerCase());
  if (at < 14 || lower.length !== label.length) return label;
  const before = Array.from(label.slice(Math.max(0, at - 14), at));
  return `…${before.slice(-7).join('')}${label.slice(at)}`;
}

export function matchSource(item: HistorySession, query: string, remote: boolean) {
  if (!query) return null;
  const needle = query.toLowerCase();
  if (item.title.toLowerCase().includes(needle)) return 'title';
  if (item.nativeId?.toLowerCase().includes(needle)) return 'id';
  if (!remote) return 'body';
  if (item.model?.toLowerCase().includes(needle)) return 'model';
  if (item.cwd?.toLowerCase().includes(needle)) return 'directory';
  return null;
}

/** Return the index among the reader's matching messages. Recheck excerpts against the actual
 * detail: a rescan can have replaced it, and the detail may arrive before any preview. */
export function findVisit(messages: readonly HistoryMessage[], visit: RecordVisit) {
  const lower = visit.query.toLowerCase();
  let index = 0;
  let first = -1;
  for (const message of messages) {
    if (!message.text.toLowerCase().includes(lower)) continue;
    if (!isInjected(message) && (message.role === 'user' || message.role === 'assistant')) {
      if (message.id === visit.messageId || !visit.messageId) return index;
      if (first < 0) first = index;
    }
    index++;
  }
  return first;
}
