import type { HistoryMessage } from '../../types/history';

/** Text a program put into the conversation. Its adapter says so; nobody typed it. */
export const isInjected = (item: HistoryMessage) => !!item.kind && item.kind !== 'conversation';

/** What the person asked: the entries of the outline, the steps and the questions-only view. */
export const isQuestion = (item: HistoryMessage) => item.role === 'user' && !isInjected(item);
