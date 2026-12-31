import type { TeamViewState } from './workspaceModel';

/** Someone a message can name. The whole team is one too, under its name in every language. */
export type MentionTarget = { id: string; name: string };
type Mention = { text: string; ids: string[] };
type Mail = TeamViewState['mail'];

// A letter of a script that puts spaces between words. After any other one, as in “@后端看一下”, a name can end anywhere.
const SPACED = '(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}])[\\p{L}\\p{M}\\p{N}_]';
const SPACED_END = new RegExp(`(?:${SPACED}|-)$`, 'u');
const SPACED_START = new RegExp(`^${SPACED}`, 'u');
/** What stands before the @ of an address, a path or code. */
const INSIDE = new RegExp(`(?:${SPACED}|[/\\\\@＠\`=~%])$`, 'u');
const WORD = /^[\p{L}\p{M}\p{N}_-]+/u;

/** `@scope/package` and `@file.ext` name nobody. */
function plainText(name: string, after: string) {
  return /^\.[\p{L}\p{N}]/u.test(after) || (SPACED_END.test(name) && /^[/\\](?![@＠\s]|$)/.test(after));
}

function startsAt(text: string, at: number) {
  return !INSIDE.test(text.slice(Math.max(0, at - 2), at));
}

/** Every @name in the text. The longest name wins; without `ids` nobody has that name. */
export function findMentions(text: string, targets: readonly MentionTarget[]): Mention[] {
  const found: Mention[] = [];
  let end = -1;
  for (const { index: at } of text.matchAll(/[@＠]/g)) {
    if (at < end) continue;
    const joined = end >= 0 && (at === end || (at === end + 1 && text[end] === '/'));
    if (!joined && !startsAt(text, at)) continue;
    const rest = text.slice(at + 1);
    let mention: Mention = { text: '', ids: [] };
    for (const { id, name: raw } of targets) {
      const name = raw.trim();
      const after = rest.slice(name.length);
      if (!name || name.length < mention.text.length || rest.slice(0, name.length).toLowerCase() !== name.toLowerCase()) continue;
      if (SPACED_START.test(after) || (SPACED_END.test(name) && after.startsWith('-')) || plainText(name, after)) continue;
      if (name.length > mention.text.length) mention = { text: name, ids: [] };
      if (!mention.ids.includes(id)) mention.ids.push(id);
    }
    if (!mention.ids.length) {
      const word = WORD.exec(rest)?.[0];
      if (!word) continue;
      const after = rest.slice(word.length);
      if (plainText(word, after) || /^[@＠(]/.test(after)) continue;
      mention = { text: word, ids: [] };
    }
    found.push(mention);
    end = at + 1 + mention.text.length;
  }
  return found;
}

const mentionKeys = (found: readonly Mention[]) => [...new Set(found.map(({ text, ids }) => ids.join() || '?' + text.toLowerCase()))];

export type MailRecipient = {
  /** Null: the text does not say it clearly, and the user has to. */
  to: string | null;
  /** The names in the text that a choice of the user was made for. */
  key: string;
  issue: { kind: 'unknown' | 'many' | 'same'; name: string; choices: string[] } | null;
};

/**
 * Who gets the message: a name in the text goes before the recipient chosen for the conversation.
 * A message has one recipient or goes to everyone, so several names are a question, never a guess.
 */
export function mailRecipient(mail: Pick<Mail, 'to' | 'body' | 'mention'>, targets: readonly MentionTarget[], everyone: string): MailRecipient {
  const known = (id: string) => targets.some((target) => target.id === id);
  const base = known(mail.to) ? mail.to : everyone;
  const found = findMentions(mail.body, targets);
  const keys = mentionKeys(found);
  const key = keys.join('|');
  if (!found.length) return { to: base, key, issue: null };
  if (mail.mention?.key === key && known(mail.mention.to)) return { to: mail.mention.to, key, issue: null };
  const named = [...new Set(found.flatMap(({ ids }) => ids))];
  const unknown = found.find(({ ids }) => !ids.length);
  if (!unknown && named.length === 1) return { to: named[0], key, issue: null };
  return {
    to: null, key,
    issue: {
      kind: unknown ? 'unknown' : keys.length > 1 ? 'many' : 'same', name: (unknown ?? found[0]).text,
      choices: [...new Set([...named, base, everyone])],
    },
  };
}

/** The name being typed at the caret. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = Math.max(before.lastIndexOf('@'), before.lastIndexOf('＠'));
  const query = before.slice(start + 1);
  return start < 0 || query.includes('\n') || !startsAt(text, start) ? null : { start, query };
}

export function mentionChoices<T extends MentionTarget>(query: string, targets: readonly T[]): T[] {
  const needle = query.toLowerCase();
  const starts = (target: T) => target.name.toLowerCase().startsWith(needle);
  return [...targets.filter(starts), ...targets.filter((target) => !starts(target) && target.name.toLowerCase().includes(needle))];
}

/** Puts the chosen name in place of what was typed for it. Two members can share a name, so the choice is kept. */
export function insertMention(body: string, caret: number, start: number, target: MentionTarget, targets: readonly MentionTarget[]) {
  const head = body.slice(0, start) + '@' + target.name.trim();
  const tail = body.slice(caret).replace(/^[A-Za-z0-9_-]+/, '');
  const next = head + (/^\s/.test(tail) ? '' : ' ') + tail;
  const found = findMentions(next, targets);
  const keys = mentionKeys(found);
  return {
    body: next,
    caret: head.length + 1,
    mention: keys.length === 1 && found[0].ids.includes(target.id) ? { to: target.id, key: keys[0] } : null,
  };
}
