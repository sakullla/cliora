import type { AcpPromptSuggestion } from '../../../types/acp';

/** At most this many suggestion chips sit above the input. */
export const SUGGESTIONS_MAX = 3;

/** One stable key for a published suggestion list: the same suggestions read the same
 *  key whether they come from an incremental update or a full snapshot reload. */
export function suggestionsKey(suggestions: readonly AcpPromptSuggestion[] | null | undefined): string {
  if (!suggestions?.length) return '';
  return suggestions.map((entry) => `${entry.label}\u0000${entry.prompt}`).join('\u0001');
}

/** Only suggestions that carry a prompt can become a draft; a label falls back to it. */
function usable(suggestions: readonly AcpPromptSuggestion[] | null | undefined): AcpPromptSuggestion[] {
  const out: AcpPromptSuggestion[] = [];
  for (const entry of suggestions ?? []) {
    const prompt = typeof entry?.prompt === 'string' ? entry.prompt.trim() : '';
    if (!prompt) continue;
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : prompt;
    out.push({ label, prompt });
  }
  return out;
}

export type SuggestionVisibility = {
  suggestions: readonly AcpPromptSuggestion[] | null | undefined;
  /** The conversation is live and takes a prompt now (no turn running, not starting). */
  idle: boolean;
  /** The input as typed. Suggestions only stand in for an empty input. */
  draft: string;
  /** Attachments, folded pastes or references the tray holds: a draft in all but text. */
  hasAttachments?: boolean;
  /** The key the person dismissed (Esc, typing, accepting): it stays hidden. */
  dismissedKey?: string | null;
  /** The key that was showing when a turn started: a new turn retires it until the
   *  agent publishes another list. */
  consumedKey?: string | null;
};

/**
 * Which suggestion chips show. Capability-gated: an agent that never publishes
 * `prompt_suggestions_update` leaves the list empty and nothing renders. They show only
 * while the conversation is idle and the input is empty, never for a list the person
 * dismissed or one a later turn has already answered.
 */
export function visibleSuggestions(input: SuggestionVisibility): AcpPromptSuggestion[] {
  const list = usable(input.suggestions);
  if (!list.length || !input.idle) return [];
  if (input.draft.length > 0 || input.hasAttachments) return [];
  const key = suggestionsKey(input.suggestions);
  if (input.dismissedKey && input.dismissedKey === key) return [];
  if (input.consumedKey && input.consumedKey === key) return [];
  return list.slice(0, SUGGESTIONS_MAX);
}

export type SuggestionKey = {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  /** An input method is composing: every key belongs to the composition. */
  composing?: boolean;
  /** The `/` or `@` menu is open: Tab picks its row, never a suggestion. */
  menuOpen?: boolean;
};

/** What a key does to the shown suggestions: Tab accepts the first into the draft
 *  (it never sends), Esc dismisses them, anything else leaves them to the input. */
export function suggestionKeyAction(event: SuggestionKey, visibleCount: number): 'accept' | 'dismiss' | null {
  if (visibleCount <= 0 || event.composing || event.menuOpen) return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === 'Tab' && !event.shiftKey) return 'accept';
  if (event.key === 'Escape' && !event.shiftKey) return 'dismiss';
  return null;
}
