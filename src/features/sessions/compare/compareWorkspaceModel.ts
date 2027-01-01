import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { acpTerminal } from '../acpSession.ts';
import { parseCommandOutput } from '../acp/acpView.ts';
import { toolDetail } from '../acp/toolTitle.ts';
import type { BroadcastOutcome } from './compareBroadcast';
import type { CompareCandidateRecord, CompareGroup } from './compareGroupModel';

export type CompareViewState = {
  /** The one candidate shown where the columns do not fit beside each other. */
  candidateId: string | null;
  promptOpen: boolean;
  /** The adopted candidate whose review was opened. */
  reviewed: string | null;
  text: string;
  /** Candidates the user unticked for follow-ups. */
  excluded: readonly string[];
  /** Set after a partial failure: the message still in the field goes to these only. */
  targets: readonly string[] | null;
  /** Rejected worktrees the user unticked for the cleanup. */
  kept: readonly string[];
  /** Whether the layered worktree cleanup side panel is open. */
  cleanupOpen: boolean;
  diff: { open: boolean; left: string; right: string; path: string };
};

/** A message that was not confirmed everywhere while the user already wrote the next one. */
export type UnsentFollowup = { id: number; text: string; ids: readonly string[]; failed: BroadcastOutcome['failed'] };

export type CompareFollowupState = {
  busy: boolean;
  outcome: BroadcastOutcome | null;
  error: string;
  unsent: readonly UnsentFollowup[];
};

export type CleanupResult = { label: string; path: string; outcome: 'removed' | 'failed' | 'skipped'; detail: string };
export type CompareCleanupState = { running: boolean; error: string; results: Readonly<Record<string, CleanupResult>> };

export type CompareView = { state: CompareViewState; followup: CompareFollowupState; cleanup: CompareCleanupState };

/**
 * One comparison's page, kept in the workbench until the app closes. A message or a cleanup can
 * outlast the page that started it, so every change goes through `changeCompareView`.
 */
export type CompareViewMemory = {
  view: CompareView;
  /** The page was left: the cleanup finishes the worktree it is at and starts no other. */
  stop: boolean;
  /** The message on its way out of the field. `kept` ends when the field no longer begins with it. */
  sending: { text: string; kept: boolean } | null;
  scroll: Record<string, number>;
  listeners: Set<() => void>;
};

export function newCompareViewMemory(): CompareViewMemory {
  return {
    view: {
      state: {
        candidateId: null, promptOpen: false, reviewed: null, text: '', excluded: [], targets: null, kept: [], cleanupOpen: false,
        diff: { open: false, left: '', right: '', path: '' },
      },
      followup: { busy: false, outcome: null, error: '', unsent: [] },
      cleanup: { running: false, error: '', results: {} },
    },
    stop: false,
    sending: null,
    scroll: {},
    listeners: new Set(),
  };
}

export function changeCompareView(memory: CompareViewMemory, patch: {
  state?: Partial<CompareViewState>; followup?: Partial<CompareFollowupState>; cleanup?: Partial<CompareCleanupState>;
}) {
  const { state, followup, cleanup } = memory.view;
  memory.view = {
    state: patch.state ? { ...state, ...patch.state } : state,
    followup: patch.followup ? { ...followup, ...patch.followup } : followup,
    cleanup: patch.cleanup ? { ...cleanup, ...patch.cleanup } : cleanup,
  };
  for (const listener of memory.listeners) listener();
}

/** Whether the lists of sessions have answered. Until then nobody can say that a session is gone. */
export type SessionsRead = 'loading' | 'failed' | 'known';

/** Listed without a session too, until the rest is cleaned up or the user removes it. */
export function compareGroupListed(group: CompareGroup): boolean {
  return !group.adoptedCandidateId
    || group.candidates.some((item) => item.id !== group.adoptedCandidateId && !!item.worktreePath && !item.cleanedUp);
}

/** Who gets the message in the field. */
export function followupTargets(state: CompareViewState, available: readonly CompareCandidateRecord[]): string[] {
  return available.map((item) => item.id).filter((id) => state.targets ? state.targets.includes(id) : !state.excluded.includes(id));
}

export function toggleFollowupTarget(memory: CompareViewMemory, id: string, checked: boolean) {
  const { targets, excluded } = memory.view.state;
  const without = (list: readonly string[]) => list.filter((item) => item !== id);
  changeCompareView(memory, { state: targets
    ? { targets: checked ? [...without(targets), id] : without(targets) }
    : { excluded: checked ? without(excluded) : [...without(excluded), id] } });
}

/** An emptied field starts a new message, which goes to everybody the user has not unticked. */
export function writeFollowup(memory: CompareViewMemory, text: string) {
  const { sending } = memory;
  if (sending && !text.trimStart().startsWith(sending.text)) sending.kept = false;
  const { outcome } = memory.view.followup;
  changeCompareView(memory, {
    state: { text, ...(text ? {} : { targets: null }) },
    // What became of the last message is no news about this one.
    ...(outcome && (!text || !outcome.failed.length) && !memory.view.followup.busy ? { followup: { outcome: null } } : {}),
  });
}

let unsentIds = 0;

/**
 * What the field holds beyond the message that left it. The message is only cut off where it is still
 * there as it was sent: a longer word or another sentence that begins alike stays whole.
 */
function withoutSent(field: string, sending: { text: string; kept: boolean }): string {
  const start = field.trimStart();
  if (!sending.kept || !start.startsWith(sending.text)) return field;
  const rest = start.slice(sending.text.length);
  return !rest || /^(?:\s|[，。；：！？、…]|[,.;:!?](?=\s|$))/.test(rest) ? rest.trimStart() : field;
}

/**
 * Sends the field, or with `unsent` that one message again. The caller may be gone when the answer
 * comes: the state is the memory's, a second send is refused, and only what was sent leaves the field.
 */
export async function sendFollowup(
  memory: CompareViewMemory,
  ids: readonly string[],
  deliver: (ids: string[], text: string) => Promise<BroadcastOutcome>,
  explain: (error: unknown) => string,
  unsent?: UnsentFollowup,
): Promise<void> {
  const text = (unsent?.text ?? memory.view.state.text).trim();
  if (memory.view.followup.busy || !text || !ids.length) return;
  changeCompareView(memory, { followup: { busy: true, outcome: null, error: '' } });
  const sending = { text, kept: true };
  if (!unsent) memory.sending = sending;
  let outcome: BroadcastOutcome;
  try {
    outcome = await deliver([...ids], text);
  } catch (error) {
    changeCompareView(memory, { followup: { busy: false, error: explain(error) } });
    return;
  } finally {
    memory.sending = null;
  }
  const waiting = memory.view.followup.unsent.filter((item) => item.id !== unsent?.id);
  const failed = outcome.failed;
  // A missing answer is never tried again by itself.
  const again = failed.filter((item) => !item.uncertain).map((item) => item.id);
  const reached = outcome.sent + outcome.queued > 0;
  if (!failed.length && !reached) {
    changeCompareView(memory, { followup: { busy: false, outcome } });
    return;
  }
  if (unsent) {
    changeCompareView(memory, { followup: { busy: false, outcome, unsent: failed.length ? [...waiting, { ...unsent, ids: again, failed }] : waiting } });
    return;
  }
  const field = memory.view.state.text;
  if (failed.length && field.trim() === text) {
    changeCompareView(memory, { state: { targets: again }, followup: { busy: false, outcome } });
    return;
  }
  changeCompareView(memory, {
    state: { text: withoutSent(field, sending), targets: null },
    followup: { busy: false, outcome, unsent: failed.length ? [...waiting, { id: ++unsentIds, text, ids: again, failed }] : waiting },
  });
}

/** The last reply of the conversation itself, without its subagents and other sessions. */
export function latestReply(items: readonly AcpTimelineItem[]): { id: string; text: string; truncated: boolean } | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'message' && item.role === 'agent' && !item.subagent && !item.sender && item.text.trim()) return item;
  }
  return null;
}

/**
 * The most recent command with the exit code it reported. Without a code there is nothing to show:
 * an older command would pass for the last one, and no result is guessed from a status or a text.
 */
export function latestCommand(snapshot: Pick<AcpSessionSnapshot, 'timeline' | 'terminals'>): { text: string; exitCode: number } | null {
  for (let index = snapshot.timeline.length - 1; index >= 0; index -= 1) {
    const item = snapshot.timeline[index];
    if (item.kind !== 'tool') continue;
    const terminals = item.content.flatMap((part) => part.type === 'terminal' ? [acpTerminal(snapshot, part.terminalId)] : []);
    if (item.toolKind !== 'execute' && !terminals.length) continue;
    const terminal = terminals[terminals.length - 1];
    let exitCode = terminal?.exitStatus?.exitCode ?? null;
    if (!terminals.length) for (const part of item.content) {
      if (part.type === 'text') exitCode = parseCommandOutput(part.text).exitCode ?? exitCode;
    }
    return exitCode === null ? null : { text: toolDetail(item, terminal?.command).text, exitCode };
  }
  return null;
}
