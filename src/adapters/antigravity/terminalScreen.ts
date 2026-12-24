import type { TerminalSemantics } from '../contract';

/**
 * Antigravity's status line and prompts, read from the current screen only.
 *
 * The wording comes from the CLI's own strings and changelog (1.4.0 to 1.5.x), not from captured
 * screens: the status line shows `esc to cancel` during a turn and `? for shortcuts` at rest.
 * Menus and questions print the cancel hint too, and the selected row of a long list can be out of
 * view. Hiding a request behind "working" is the worse mistake, so the hint alone proves nothing:
 * the composer or a progress line has to sit right above it, with no trace of a choice around.
 * Everything else is unknown rather than guessed.
 */
type View = { title: string; lines: readonly string[] };

const frame = /^[\s│┃|╭╰╮╯─━]+|[\s│┃|╭╰╮╯─━]+$/gu;
/** A selection marker, a number or a checkbox in front of a row. */
const bullet = /^(?:[>❯›▸●○◉◯]\s*)?(?:\d+[.)]\s*|\[[ \w✓]?\]\s*)?/u;
const yes = /^Yes(?:$|, (?:allow|and always|grant|accept|proceed|I trust)\b)/;
const no = /^No(?:$|, )/;
/** Full option texts that need no question beside them to be recognized. */
const nativeYes = /^Yes, (?:allow|and always|grant|I trust)\b/;
const nativeNo = /^No, (?:deny|exit)\b/;
const request = /^(?:Do you want to proceed\?|Run this command\?|Allow [\w ]+\?|Requesting permission (?:for|to)\b|Do you trust the contents of this project\?)/;
const question = /^Question \d+\/\d+:?/;
const writeIn = /^write-in\b/i;
const approve = /^Approve\b/;
const requestChanges = /\bRequest changes\b/i;
const menuHint = /\benter\s+(?:to\s+)?(?:confirm|select|submit)\b|\S\/\S+ navigate\b/i;
/** Weak traces: also found in replies and in earlier prompts of the transcript. */
const choice = /^(?:[>❯›▸●○◉◯]\s*\S|\d+[.)]\s|\[[ \w✓]?\]\s)/u;
const asking = /[?？]["'”’)*_\s]*$/u;
const workingHint = /^esc to cancel(?:$|\s{2,}|\s*[·•|│])/i;
const restingHint = /^\? for shortcuts(?:$|\s{2,}|\s*[·•|│])/i;
const background = /\b[1-9]\d* (?:subagent|task)s?\b/i;
const composer = /^[>❯›]$/u;
/** `Thinking... 12s`: the changelog documents the label and its timer. */
const progress = /^(?:[^\w\s]\s*)?[A-Z][^?]*(?:\.\.\.|…)(?:\s+\(?(?:\d+[hms]\s*)+\)?)?$/u;
const timed = /(?:\.\.\.|…)\s+\(?(?:\d+[hms]\s*)+\)?$/u;

function lastMatch(lines: readonly string[], pattern: RegExp): number {
  let last = -1;
  lines.forEach((line, index) => { if (pattern.test(line)) last = index; });
  return last;
}

function read(lines: readonly string[]) {
  const screen = lines.map((line) => line.replace(frame, '')).filter(Boolean);
  // A custom status line may be stacked under the built-in one. The lowest hint is the current one:
  // the same words higher up belong to the transcript.
  const from = Math.max(0, screen.length - 3);
  let footer = -1;
  for (let index = from; index < screen.length; index += 1) {
    if (workingHint.test(screen[index]) || restingHint.test(screen[index])) footer = index;
  }
  const hinted = footer >= 0 && workingHint.test(screen[footer]);
  const resting = footer >= 0 && !hinted;
  const above = footer > 0 ? screen[footer - 1] : '';
  const live = hinted && (composer.test(above) || progress.test(above));

  const rows = screen.map((line) => line.replace(bullet, ''));
  const has = (pattern: RegExp) => rows.some((row) => pattern.test(row));
  const requested = screen.some((line) => request.test(line));
  const accepts = has(yes);
  const declines = has(no);
  const reviewed = has(approve) && has(requestChanges);
  const asked = lastMatch(screen, question);
  const writes = has(writeIn);
  const menu = screen.slice(-3).some((line) => menuHint.test(line));
  const chooses = menu || screen.slice(asked + 1).some((line) => choice.test(line));

  // A running timer closes the transcript above it, so replies there are not open questions.
  const timer = lastMatch(screen, timed);
  const traces = screen.slice(timer + 1).some((line) => choice.test(line) || asking.test(line));
  const approval = (has(nativeYes) && has(nativeNo)) || reviewed
    || (requested && (accepts || declines))
    || (accepts && declines && (chooses || screen.some((line) => asking.test(line))));
  return {
    status: screen.slice(from),
    resting,
    approval,
    question: !resting && ((asked >= 0 && writes) || ((asked >= 0 || writes) && (chooses || (hinted && !live)))),
    working: live && !requested && !accepts && !declines && !has(approve) && !has(requestChanges)
      && asked < 0 && !writes && !menu && !traces,
    key: screen.join('\n'),
  };
}

export function antigravityTerminalActivity({ lines }: View): boolean | null {
  const view = read(lines);
  if (view.approval) return null;
  if (view.resting) {
    // The composer is back, but background work may still be running behind it.
    return view.status.some((line) => background.test(line)) ? null : false;
  }
  return view.working ? true : null;
}

/**
 * Only requests are reported. `inputReady` stays false: older releases also printed the shortcut
 * hint inside full-screen panels, so it does not prove that typed text would reach the composer.
 */
export function antigravityTerminalSemantics({ lines }: View): TerminalSemantics | null {
  const view = read(lines);
  const attention = view.approval ? 'approval' : view.question ? 'question' : null;
  if (!attention) return null;
  return { attention, inputReady: false, screenKey: view.key };
}
