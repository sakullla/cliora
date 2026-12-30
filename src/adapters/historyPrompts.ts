import { antigravityHistoryPrompt } from './antigravity/historyPrompt.ts';

/** Display-only adapter for native prompts with attached context. Return null
 * when the original input should be shown as written. No change to indexing,
 * message identity, native transcripts, or the text used for resume. */
export interface HistoryPromptAdapter {
  toolId: string;
  question: (original: string) => string | null;
}

// This small composition root is shared with the phone. It must not import
// desktop editors, their styles or the native bridge.
const adapters = new Map([antigravityHistoryPrompt].map(adapter => [adapter.toolId, adapter]));

export function historyQuestion(toolId: string, text: string): string | null {
  return adapters.get(toolId)?.question(text) ?? null;
}

/** A search that hits only the attached context must still land on visible text. */
export function needsOriginal(text: string, question: string | null, query: string): boolean {
  if (!question || !query.trim()) return false;
  const needle = query.trim().toLowerCase();
  return !question.toLowerCase().includes(needle) && text.toLowerCase().includes(needle);
}
