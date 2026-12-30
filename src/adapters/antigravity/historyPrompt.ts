import type { HistoryPromptAdapter } from '../historyPrompts';

const begin = '<USER_REQUEST>';
const end = '</USER_REQUEST>';
const metadata = '<ADDITIONAL_METADATA>';
const metadataEnd = '</ADDITIONAL_METADATA>';

/** Only a whole, unambiguous user-input envelope has a shorter reading view.
 * A quoted example, another question, or an incomplete capture stays intact. */
function question(original: string): string | null {
  const text = original.trim();
  if (!text.startsWith(begin)) return null;
  const stop = text.indexOf(end, begin.length);
  if (stop < 0 || text.includes(begin, begin.length) || text.includes(end, stop + end.length)) return null;
  const suffix = text.slice(stop + end.length).trimStart();
  if (suffix && (!suffix.startsWith(metadata) || !suffix.includes(metadataEnd, metadata.length))) return null;
  const body = text.slice(begin.length, stop).replace(/^\r?\n|\r?\n$/g, '');
  return body.trim() ? body : null;
}

export const antigravityHistoryPrompt: HistoryPromptAdapter = {
  toolId: 'antigravity',
  question,
};
