import type { TurnPrompt } from './turnOutlineModel.ts';
import { processRichEntries, type ProcessRichEntry, type TimelineSegment } from './timelineModel.ts';

type ProcessSegment = Extract<TimelineSegment, { kind: 'process' }>;

/** One conversation turn as the Steps view lists it: all of its process segments together. */
export type StepTurn = {
  /** Stable while the turn grows and while later turns arrive. */
  key: string;
  /** 1-based position among the turns that have steps. */
  index: number;
  /** One-line question; empty when no prompt can be matched. */
  prompt: string;
  segments: ProcessSegment[];
  steps: number;
  failed: number;
};

function entryItemId(entry: ProcessRichEntry): string {
  return entry.kind === 'subagent' ? entry.item.id : entry.id;
}

/** Joins the process segments of one turn and names each turn by its question. A replayed history has
 *  no turn ids: there the prompt a step follows tells the turns apart. */
export function buildStepTurns(segments: readonly ProcessSegment[], prompts: readonly TurnPrompt[]): StepTurn[] {
  const byItem = new Map<string, TurnPrompt>();
  const byTurn = new Map<string, TurnPrompt>();
  for (const turn of prompts) {
    if (!byTurn.has(turn.turnId)) byTurn.set(turn.turnId, turn);
    for (const id of turn.itemIds) byItem.set(id, turn);
  }
  const turns: StepTurn[] = [];
  for (const segment of segments) {
    const entry = processRichEntries(segment)[0];
    const asked = (segment.turnId ? byTurn.get(segment.turnId) : undefined) ?? (entry ? byItem.get(entryItemId(entry)) : undefined);
    const key = segment.turnId || asked?.itemId || segment.id;
    let turn = turns[turns.length - 1];
    if (turn?.key !== key) {
      turn = { key, index: turns.length + 1, prompt: asked?.prompt ?? '', segments: [], steps: 0, failed: 0 };
      turns.push(turn);
    }
    turn.segments.push(segment);
    turn.steps += segment.summary.steps;
    turn.failed += segment.summary.failed;
  }
  return turns;
}

/** The turn to show: the one holding the chosen segment, else the latest. */
export function shownStepTurn(turns: readonly StepTurn[], processId: string | null): StepTurn | null {
  const chosen = processId ? turns.find((turn) => turn.segments.some((segment) => segment.id === processId)) : undefined;
  return chosen ?? turns[turns.length - 1] ?? null;
}


/** Rows displayed in the inspector. Folded access records count as steps, just like in
 * the timeline. Notices and replies are already readable in the conversation itself. */
type InspectorEntry = Extract<ProcessRichEntry, { kind: 'tool' | 'access' | 'message' | 'subagent' }>;
export type InspectorStep = {
  entry: InspectorEntry;
  partStart?: string;
  ended: boolean;
  failed: boolean;
};

export function inspectorSteps(parts: readonly { id: string; ended: boolean; entries: readonly ProcessRichEntry[] }[]): InspectorStep[] {
  const steps: InspectorStep[] = [];
  for (const { id, ended, entries } of parts) {
    let first = true;
    for (const entry of entries) {
      if (entry.kind !== 'tool' && entry.kind !== 'access' && entry.kind !== 'subagent'
        && !(entry.kind === 'message' && entry.role === 'thought')) continue;
      const failed = entry.kind === 'tool' ? entry.status === 'failed'
        : entry.kind === 'subagent' && (entry.item.state === 'failed' || entry.item.stopReason === 'failed');
      steps.push({ entry, partStart: first ? id : undefined, ended, failed });
      first = false;
    }
  }
  return steps;
}
