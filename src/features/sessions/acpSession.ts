import type { AcpEvent, AcpPlanItem, AcpSessionSnapshot, AcpTerminal, AcpTimelineItem, AcpUpdate } from '../../types/acp';
import type { WorkbenchSession } from '../../types/launch';

/** One conversation as the workbench renders it: the native snapshot, folded
 *  forward by the ordered events this window received. Two sessions never share
 *  one of these. Notices live in the snapshot's own timeline. */
export type AcpConversation = { snapshot: AcpSessionSnapshot };

/** A conversation the host still owns: it can accept a prompt or report a turn. */
export function acpIsLive(snapshot: Pick<AcpSessionSnapshot, 'state'>): boolean {
  return snapshot.state !== 'closed' && snapshot.state !== 'failed';
}

/** A turn is in flight: the composer waits instead of queueing a second prompt. */
export function acpTurnActive(snapshot: AcpSessionSnapshot): boolean {
  return snapshot.state === 'starting' || snapshot.state === 'running' || snapshot.state === 'stopping';
}

/** The rail row of a conversation. Only the fields the shared rail reads are set;
 *  a conversation has no exit code, so an ended one reports none instead of 0. */
type AcpRowFields = Pick<AcpSessionSnapshot, 'id' | 'toolId' | 'projectId' | 'directory' | 'mode' | 'state' | 'hasSshOwner' | 'endReason'>;

export function acpRow(snapshot: AcpRowFields): WorkbenchSession {
  return {
    id: snapshot.id,
    toolId: snapshot.toolId,
    projectId: snapshot.projectId,
    directory: snapshot.directory,
    mode: snapshot.mode,
    running: acpIsLive(snapshot),
    ...(snapshot.projectId?.startsWith('remote:') ? {
      connectionState: acpIsLive(snapshot) ? 'connected' : snapshot.hasSshOwner && snapshot.endReason === 'exited' ? 'disconnected' : 'remote_ended',
    } as const : {}),
    exitCode: null,
  };
}

/**
 * Where each id stands in a timeline. A timeline is never edited in place once it is
 * published, and an item never moves, so an index is shared by every timeline derived
 * from the same one: a replacement keeps every position, an append adds one. `length`
 * is the longest timeline the index was extended for; a timeline of another length that
 * appends again has branched off, so it gets an index of its own. A position read from
 * the index is trusted only when the timeline really holds that id there.
 */
type TimelineIndex = { ids: Map<string, number>; length: number };
const timelineIndexes = new WeakMap<readonly AcpTimelineItem[], TimelineIndex>();

function buildIndex(timeline: readonly AcpTimelineItem[]): TimelineIndex {
  const ids = new Map<string, number>();
  // The first occurrence wins, as a linear search would find it.
  timeline.forEach((item, position) => { if (!ids.has(item.id)) ids.set(item.id, position); });
  const index = { ids, length: timeline.length };
  timelineIndexes.set(timeline, index);
  return index;
}

function indexOf(timeline: readonly AcpTimelineItem[]): TimelineIndex {
  return timelineIndexes.get(timeline) ?? buildIndex(timeline);
}

/** The position of an id in a timeline, or -1. */
function locate(timeline: readonly AcpTimelineItem[], id: string): number {
  const position = indexOf(timeline).ids.get(id);
  return position !== undefined && position < timeline.length && timeline[position].id === id ? position : -1;
}

/** Timelines created inside one batch fold. Nobody else holds them until the batch
 *  returns, so the batch edits them in place instead of copying once per event. */
type Draft = WeakSet<AcpTimelineItem[]>;

/** A timeline this fold may edit: the one it already owns, or a copy sharing its index. */
function writable(timeline: AcpTimelineItem[], draft: Draft | null): AcpTimelineItem[] {
  if (draft?.has(timeline)) return timeline;
  const next = timeline.slice();
  const index = timelineIndexes.get(timeline);
  if (index) timelineIndexes.set(next, index);
  draft?.add(next);
  return next;
}

function replaceAt(timeline: AcpTimelineItem[], position: number, item: AcpTimelineItem, draft: Draft | null): AcpTimelineItem[] {
  const next = writable(timeline, draft);
  next[position] = item;
  return next;
}

function append(timeline: AcpTimelineItem[], item: AcpTimelineItem, draft: Draft | null): AcpTimelineItem[] {
  const next = writable(timeline, draft);
  let index = indexOf(next);
  // Another timeline sharing this index already appended past this one.
  if (index.length !== next.length) index = buildIndex(next);
  next.push(item);
  index.ids.set(item.id, next.length - 1);
  index.length = next.length;
  return next;
}

/** Rename one timeline item's id in place (e.g. a v2 prompt confirmed with the
 *  agent's messageId) without resending the whole conversation. */
function rekeyItem(timeline: AcpTimelineItem[], from: string, to: string, draft: Draft | null): AcpTimelineItem[] {
  if (!from || !to || from === to) return timeline;
  const position = locate(timeline, from);
  if (position < 0) return timeline;
  const current = timeline[position];
  const next = writable(timeline, draft);
  next[position] = { ...current, id: to };
  buildIndex(next);
  return next;
}

/** Insert an item at the end, or replace the item with the same id where it stands:
 *  an item's place in the timeline is fixed when it first appears. */
function upsertItem(timeline: AcpTimelineItem[], item: AcpTimelineItem, draft: Draft | null): AcpTimelineItem[] {
  const position = locate(timeline, item.id);
  return position < 0 ? append(timeline, item, draft) : replaceAt(timeline, position, item, draft);
}

type ChunkEvent = AcpEvent & { kind: 'chunk' };

/** The message each snapshot last received a chunk for. A view throttles exactly the
 *  reply that is still arriving, even when a tool call of another turn has already been
 *  placed below it: what streams is decided by the events, never guessed from the row
 *  position. Only a hint for how often the body repaints, so a snapshot that replaces
 *  the conversation simply has none.*/
const streamingIn = new WeakMap<AcpSessionSnapshot, string>();

/** A turn is still open, so a reply may still be arriving. */
function turnMayStream(snapshot: Pick<AcpSessionSnapshot, 'state'>): boolean {
  return acpTurnActive(snapshot as AcpSessionSnapshot) || snapshot.state === 'waiting_permission';
}

/** The message a snapshot was last streaming into, or null. Null once the turn settled. */
export function streamingMessageId(snapshot: AcpSessionSnapshot): string | null {
  if (!turnMayStream(snapshot)) return null;
  return streamingIn.get(snapshot) ?? null;
}

/** Append a chunk to exactly one message. A message id the view does not hold yet
 *  starts a new message at the end, exactly where the host placed it. */
function appendChunk(timeline: AcpTimelineItem[], chunk: ChunkEvent, draft: Draft | null): AcpTimelineItem[] {
  const position = locate(timeline, chunk.messageId);
  if (position < 0) {
    return append(timeline, {
      kind: 'message', id: chunk.messageId, role: chunk.role, text: chunk.text, truncated: !!chunk.truncated,
      turnId: typeof chunk.turnId === 'string' ? chunk.turnId : '', subagent: chunk.subagent ?? null,
    }, draft);
  }
  const current = timeline[position];
  if (current.kind !== 'message') return timeline;
  return replaceAt(timeline, position, { ...current, text: current.text + chunk.text, truncated: current.truncated || !!chunk.truncated }, draft);
}

type TerminalOutputUpdate = Extract<AcpUpdate, { kind: 'terminalOutput' }>;

/** Insert a terminal, or replace the one with the same id where it stands. */
function upsertTerminal(terminals: AcpTerminal[], terminal: AcpTerminal): AcpTerminal[] {
  const index = terminals.findIndex((entry) => entry.terminalId === terminal.terminalId);
  if (index < 0) return [...terminals, terminal];
  const next = [...terminals];
  next[index] = terminal;
  return next;
}

/** Append a terminal's output exactly as the host did: the appended text goes on
 *  the end, then `dropped` UTF-16 code units leave the head so the view keeps the
 *  same bounded tail. Exit and release ride on the same event. */
function applyTerminalOutput(terminals: AcpTerminal[], update: TerminalOutputUpdate): AcpTerminal[] | null {
  const index = terminals.findIndex((entry) => entry.terminalId === update.terminalId);
  if (index < 0) return null;
  const current = terminals[index];
  const joined = current.output + (typeof update.text === 'string' ? update.text : '');
  const dropped = Number.isFinite(update.dropped) && update.dropped > 0 ? update.dropped : 0;
  const next = [...terminals];
  next[index] = {
    ...current,
    output: dropped ? joined.slice(dropped) : joined,
    truncated: current.truncated || !!update.truncated,
    exitStatus: update.exitStatus ?? current.exitStatus,
    released: current.released || !!update.released,
  };
  return next;
}

function validItem(item: unknown): item is AcpTimelineItem {
  return !!item && typeof (item as { id?: unknown }).id === 'string' && typeof (item as { kind?: unknown }).kind === 'string';
}

function extractPlans(timeline: readonly AcpTimelineItem[]): AcpPlanItem[] {
  return timeline.filter((item): item is Extract<AcpTimelineItem, { kind: 'plan' }> => item.kind === 'plan');
}

function upsertPlan(
  plans: readonly AcpPlanItem[] | undefined,
  timeline: readonly AcpTimelineItem[],
  item: AcpPlanItem,
): AcpPlanItem[] {
  const current = Array.isArray(plans) ? plans : extractPlans(timeline);
  const index = current.findIndex((entry) => entry.id === item.id);
  if (index < 0) return [...current, item];
  const next = current.slice();
  next[index] = item;
  return next;
}

type PlanRemovalTarget = {
  id?: unknown;
  planId?: unknown;
  subagent?: unknown;
};

function matchesPlanRemoval(item: AcpPlanItem, target: PlanRemovalTarget): boolean {
  const targetSubagent = typeof target.subagent === 'string' && target.subagent ? target.subagent : null;
  const itemSubagent = item.subagent ?? null;
  if (typeof target.planId === 'string' && target.planId) {
    return item.planId === target.planId && itemSubagent === targetSubagent;
  }
  if (typeof target.id === 'string' && target.id) {
    return item.id === target.id;
  }
  return false;
}

function removePlan(
  snapshot: AcpSessionSnapshot,
  base: AcpSessionSnapshot,
  target: PlanRemovalTarget,
): AcpSessionSnapshot {
  const hasTarget = (typeof target.planId === 'string' && target.planId.length > 0)
    || (typeof target.id === 'string' && target.id.length > 0);
  if (!hasTarget) return snapshot;
  const removedPlans: AcpPlanItem[] = [];
  const nextTimeline = snapshot.timeline.filter((item) => {
    if (item.kind === 'plan' && matchesPlanRemoval(item, target)) {
      removedPlans.push(item);
      return false;
    }
    return true;
  });
  const currentPlans = Array.isArray(snapshot.plans) ? snapshot.plans : extractPlans(snapshot.timeline);
  const nextPlans = currentPlans.filter((entry) => {
    if (matchesPlanRemoval(entry, target)) {
      if (!removedPlans.some((removed) => removed.id === entry.id)) removedPlans.push(entry);
      return false;
    }
    return true;
  });
  if (nextTimeline.length === snapshot.timeline.length && nextPlans.length === currentPlans.length) {
    return base;
  }
  if (nextTimeline.length !== snapshot.timeline.length) buildIndex(nextTimeline);
  const removedTopLevel = removedPlans.some((entry) => entry.subagent == null);
  const nextPlan = removedTopLevel
    ? nextPlans.filter((entry) => entry.subagent == null).flatMap((entry) => entry.entries)
    : snapshot.plan;
  return {
    ...base,
    timeline: nextTimeline,
    plans: nextPlans,
    plan: nextPlan,
  };
}

/** Whether the timeline already carries a top-level (non-subagent) plan item,
 *  in which case legacy `snapshot.plan` fallback must stay suppressed. */
export function acpHasTopLevelTimelinePlan(
  snapshot: Pick<AcpSessionSnapshot, 'timeline'>,
): boolean {
  return Array.isArray(snapshot.timeline)
    && snapshot.timeline.some((item) => item.kind === 'plan' && item.subagent == null);
}

/**
 * Fold one ordered event into a conversation. A snapshot replaces the whole state
 * (it is what a view that mounts late reads); a chunk appends to exactly one message
 * id; a tool or item update replaces that one timeline entry in place; plan, commands,
 * config, info and pending replace their own field. An event the view already
 * applied, or an older one that arrived after a newer snapshot, is ignored instead of
 * replayed, so a remount or a switching pane never duplicates a reply.
 */
export function applyAcpEvent(current: AcpConversation | undefined, event: AcpEvent): AcpConversation | null {
  return applyEvent(current, event, null);
}

function applyEvent(current: AcpConversation | undefined, event: AcpEvent, draft: Draft | null): AcpConversation | null {
  if (!event || typeof event.sessionId !== 'string' || typeof event.seq !== 'number') return null;
  if (event.kind === 'snapshot') {
    const snapshot = event.snapshot;
    if (!snapshot || snapshot.id !== event.sessionId) return null;
    if (current && event.seq < current.snapshot.seq) return current;
    // The host may have trimmed the timeline: positions are read again from scratch.
    if (Array.isArray(snapshot.timeline)) buildIndex(snapshot.timeline);
    return { snapshot };
  }
  if (!current) return null;
  const previous = current.snapshot;
  if (event.seq <= previous.seq) return current;
  const next = update(previous, event, draft);
  if (next === previous) return current;
  // Whatever this event was, the message the batch is streaming into keeps streaming: a
  // tool call arriving after a chunk in the same frame does not end the reply's stream.
  // Once the turn has settled (ready, ended, a login wait) nothing streams any more: a
  // status-only end of turn must not leave the reply looking like it is still typing.
  const streaming = streamingIn.get(previous);
  if (streaming && !streamingIn.has(next) && turnMayStream(next)) streamingIn.set(next, streaming);
  return { snapshot: next };
}

/** One event applied to a snapshot; the same snapshot when it carries nothing this view
 *  can place. */
function update(snapshot: AcpSessionSnapshot, event: AcpEvent, draft: Draft | null): AcpSessionSnapshot {
  const base = { ...snapshot, seq: event.seq };
  switch (event.kind) {
    case 'chunk': {
      if (typeof event.messageId !== 'string' || typeof event.text !== 'string') return snapshot;
      const role = event.role ?? 'agent';
      const next = { ...base, timeline: appendChunk(snapshot.timeline, { ...event, role }, draft) };
      streamingIn.set(next, event.messageId);
      return next;
    }
    case 'tool': {
      if (!event.call || typeof event.call.id !== 'string') return snapshot;
      return { ...base, timeline: upsertItem(snapshot.timeline, { kind: 'tool', ...event.call }, draft) };
    }
    case 'item': {
      const raw = event.item as { kind?: unknown; id?: unknown; planId?: unknown; subagent?: unknown } | null | undefined;
      if (raw && raw.kind === 'plan_removed') {
        return removePlan(snapshot, base, raw);
      }
      if (!validItem(event.item)) return snapshot;
      const timeline = upsertItem(snapshot.timeline, event.item, draft);
      if (event.item.kind === 'plan') {
        const plans = upsertPlan(snapshot.plans, timeline, event.item);
        return {
          ...base,
          timeline,
          plans,
          ...(event.item.subagent == null ? { plan: event.item.entries } : {}),
        };
      }
      return { ...base, timeline };
    }
    case 'plan': {
      if (!Array.isArray(event.entries)) return snapshot;
      return { ...base, plan: event.entries };
    }
    case 'commands': {
      if (!Array.isArray(event.commands)) return snapshot;
      return { ...base, commands: event.commands };
    }
    case 'config': {
      if (!event.config || !Array.isArray(event.config.options)) return snapshot;
      return { ...base, config: event.config };
    }
    case 'info': {
      if (!event.info) return snapshot;
      return { ...base, info: event.info };
    }
    case 'status': {
      // The run state only: the history, terminals and media stay as they are.
      const status = event.status;
      if (!status || typeof status.state !== 'string' || !status.foreground || !status.background || !Array.isArray(status.pending)) return snapshot;
      return {
        ...base,
        state: status.state,
        foreground: status.foreground,
        background: status.background,
        pending: status.pending,
        lastTurnReason: status.lastTurnReason,
        endReason: status.endReason,
        ...(status.stoppingSince !== undefined ? { stoppingSince: status.stoppingSince } : {}),
      };
    }
    case 'pending': {
      if (!Array.isArray(event.pending)) return snapshot;
      // A withdrawn request is no longer answerable; the turn state stays whatever
      // the host last reported, so a stop still reads as stopping until it answers.
      return { ...base, pending: event.pending };
    }
    case 'terminal': {
      if (!event.terminal || typeof event.terminal.terminalId !== 'string') return snapshot;
      return { ...base, terminals: upsertTerminal(snapshot.terminals ?? [], event.terminal) };
    }
    case 'terminalOutput': {
      if (typeof event.terminalId !== 'string') return snapshot;
      // Output for a terminal the view never saw cannot be placed; the next snapshot
      // carries it whole.
      const terminals = applyTerminalOutput(snapshot.terminals ?? [], event);
      return terminals ? { ...base, terminals } : base;
    }
    case 'media': {
      if (!Array.isArray(event.records)) return snapshot;
      return { ...base, media: event.records };
    }
    case 'queue': {
      if (!event.queue || !Array.isArray(event.queue.items)) return snapshot;
      return { ...base, queue: event.queue };
    }
    case 'rekey': {
      if (typeof event.from !== 'string' || typeof event.to !== 'string') return snapshot;
      const timeline = rekeyItem(snapshot.timeline, event.from, event.to, draft);
      return timeline === snapshot.timeline ? base : { ...base, timeline };
    }
    case 'suggestions': {
      if (!Array.isArray(event.suggestions)) return snapshot;
      return { ...base, suggestions: event.suggestions };
    }
    default: {
      const raw = event as { kind?: unknown; id?: unknown; planId?: unknown; subagent?: unknown };
      if (raw.kind === 'plan_removed') {
        return removePlan(snapshot, base, raw);
      }
      return snapshot;
    }
  }
}

/** Whether a terminal output update changes only the text, so consecutive ones for one
 *  terminal compose into a single append. A dropped prefix, a truncation flag, an exit
 *  status or a release each change what applying the update means, so they end the run. */
function plainOutput(event: AcpEvent | null | undefined): event is AcpEvent & TerminalOutputUpdate {
  return !!event && event.kind === 'terminalOutput'
    && typeof event.terminalId === 'string' && typeof event.text === 'string'
    && !event.dropped && !event.truncated && !event.released && event.exitStatus == null;
}

/** Fold an ordered batch; used when several events arrived before one render. The
 *  result equals folding them one by one, but the timeline is copied once per batch
 *  instead of once per event, and a run of chunks into one message or of output into one
 *  terminal is joined and applied once (R24). An event the sequence guard would drop never
 *  joins a run that is applied, so a late duplicate cannot be smuggled back in. */
export function applyAcpEvents(current: AcpConversation | undefined, events: AcpEvent[]): AcpConversation | null {
  const draft: Draft = new WeakSet();
  let next = current ?? null;
  /** A run of chunks into one message, waiting to be applied as one append. The texts are
   *  kept apart and joined once: a burst of chunks into the same reply joins thousands of
   *  pieces, and appending to one growing string would copy each of them again. */
  let head: { event: ChunkEvent; parts: string[]; accepted: boolean } | null = null;
  /** A run of output into one terminal, joined the same way: a host that stopped reporting
   *  and then delivers its backlog sends thousands of updates for one command, and each of
   *  them would copy the whole output the terminal already holds. */
  let output: { event: AcpEvent & TerminalOutputUpdate; parts: string[]; accepted: boolean } | null = null;
  const flush = () => {
    const run = head;
    const parts = run?.parts;
    head = null;
    if (run && parts) next = applyEvent(next ?? undefined, parts.length > 1 ? { ...run.event, text: parts.join('') } : run.event, draft) ?? next;
    const stream = output;
    const texts = stream?.parts;
    output = null;
    if (stream && texts) next = applyEvent(next ?? undefined, texts.length > 1 ? { ...stream.event, text: texts.join('') } : stream.event, draft) ?? next;
  };
  for (const event of events) {
    if (plainOutput(event)) {
      if (output && output.accepted && event.seq > output.event.seq
        && output.event.sessionId === event.sessionId && output.event.terminalId === event.terminalId) {
        output.parts.push(event.text);
        output.event = { ...output.event, seq: event.seq };
        continue;
      }
      flush();
      output = { event, parts: [event.text], accepted: !!next && event.seq > next.snapshot.seq };
      continue;
    }
    if (!event || event.kind !== 'chunk') {
      flush();
      next = applyEvent(next ?? undefined, event, draft) ?? next;
      continue;
    }
    const role = event.role ?? 'agent';
    if (head && head.accepted && event.seq > head.event.seq && head.event.sessionId === event.sessionId
      && head.event.messageId === event.messageId && head.event.role === role
      && head.event.turnId === event.turnId && head.event.subagent === event.subagent) {
      head.parts.push(event.text);
      head.event = { ...head.event, seq: event.seq, truncated: !!head.event.truncated || !!event.truncated };
      continue;
    }
    flush();
    head = {
      event: { ...event, role },
      parts: [event.text],
      accepted: !!next && typeof event.messageId === 'string' && typeof event.text === 'string' && event.seq > next.snapshot.seq,
    };
  }
  flush();
  return next;
}

/** Requests still waiting for this person. A closed conversation asks nothing. */
export function acpPendingCount(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending'>): number {
  return acpIsLive(snapshot) ? snapshot.pending.length : 0;
}

/** Open answerable requests that actually exist in the conversation timeline.
 *  Orphaned `snapshot.pending` ids with no matching open card are ignored so they
 *  never keep a session stuck in `needsYou` or pin a ghost Dock badge (R8). */
export function acpLivePendingCount(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>): number {
  if (!acpIsLive(snapshot) || !snapshot.pending.length) return 0;
  if (!Array.isArray(snapshot.timeline)) return snapshot.pending.length;
  const pending = new Set(snapshot.pending);
  let count = 0;
  for (const item of snapshot.timeline) {
    if (item.kind === 'tool' && item.permission?.requestId && pending.has(item.permission.requestId)) {
      pending.delete(item.permission.requestId);
      count += 1;
    } else if (item.kind === 'access' && item.decision === 'pending' && item.requestId && pending.has(item.requestId)) {
      pending.delete(item.requestId);
      count += 1;
    } else if (item.kind === 'elicitation' && item.decision === 'pending' && item.requestId && pending.has(item.requestId)) {
      pending.delete(item.requestId);
      count += 1;
    }
  }
  return count;
}

/** Whether live pending requests in the timeline ask for an approval or an answer. */
export function acpPendingAttentionKind(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'timeline'>): 'approval' | 'question' | null {
  if (!acpIsLive(snapshot)) return null;
  if (snapshot.pending.length > 0 && Array.isArray(snapshot.timeline)) {
    const pending = new Set(snapshot.pending);
    let hasApproval = false;
    let hasQuestion = false;
    for (const item of snapshot.timeline) {
      if (item.kind === 'tool' && item.permission?.requestId && pending.has(item.permission.requestId)) {
        if (item.permission.userQuestion) hasQuestion = true;
        else hasApproval = true;
      } else if (item.kind === 'access' && item.decision === 'pending' && item.requestId && pending.has(item.requestId)) {
        hasApproval = true;
      } else if (item.kind === 'elicitation' && item.decision === 'pending' && item.requestId && pending.has(item.requestId)) {
        hasQuestion = true;
      }
    }
    if (hasApproval) return 'approval';
    if (hasQuestion) return 'question';
  }
  return snapshot.state === 'auth_required' ? 'question' : null;
}

/** The open out-of-directory approval cards, in timeline order. */
export function acpOpenAccesses(snapshot: AcpSessionSnapshot) {
  return snapshot.timeline.filter((item): item is Extract<AcpTimelineItem, { kind: 'access' }> =>
    item.kind === 'access' && item.decision === 'pending' && !!item.requestId && snapshot.pending.includes(item.requestId));
}

/** The open elicitation forms, in timeline order. */
export function acpOpenElicitations(snapshot: AcpSessionSnapshot) {
  return snapshot.timeline.filter((item): item is Extract<AcpTimelineItem, { kind: 'elicitation' }> =>
    item.kind === 'elicitation' && item.decision === 'pending' && !!item.requestId && snapshot.pending.includes(item.requestId));
}

/** The conversation waits for a login: the composer gives way to the login methods. */
export function acpNeedsLogin(snapshot: AcpSessionSnapshot): boolean {
  return snapshot.state === 'auth_required';
}

/** The login methods the host can answer through the protocol (type 'agent'); a
 *  terminal method is offered as "log in from a terminal" instead. */
export function acpProtocolLoginMethods(snapshot: AcpSessionSnapshot) {
  return (snapshot.agent?.authMethods ?? []).filter((method) => method.type === 'agent');
}

/** The terminal a tool call's terminal content names, if the view holds it. */
export function acpTerminal(snapshot: Pick<AcpSessionSnapshot, 'terminals'>, terminalId: string): AcpTerminal | null {
  return (snapshot.terminals ?? []).find((terminal) => terminal.terminalId === terminalId) ?? null;
}

/** The card is answered once: while a reply is in flight every option is disabled. */
export function acpCardAnswerable(snapshot: Pick<AcpSessionSnapshot, 'state' | 'pending'>, requestId: string): boolean {
  return snapshot.pending.includes(requestId) && acpIsLive(snapshot);
}

/** The end of a turn, worded from the closed set the host reports. Empty means no
 *  turn has ended yet, so there is nothing to say. */
export function acpTurnKey(reason: AcpSessionSnapshot['lastTurnReason']): string | null {
  switch (reason) {
    case 'end_turn': return 'sessions.acpTurnEnd';
    case 'limit': return 'sessions.acpTurnLimit';
    case 'refusal': return 'sessions.acpTurnRefusal';
    case 'cancelled': return 'sessions.acpTurnCancelled';
    case 'disconnected': return 'sessions.acpTurnDisconnected';
    case 'failed': return 'sessions.acpTurnFailed';
    case 'unknown': return 'sessions.acpTurnUnknown';
    default: return null;
  }
}

/** The conversation's own state, worded for the pane head and assistive tech. */
export function acpStateKey(state: AcpSessionSnapshot['state']): string {
  switch (state) {
    case 'starting': return 'sessions.acpStateStarting';
    case 'auth_required': return 'sessions.acpStateLogin';
    case 'ready': return 'sessions.acpStateReady';
    case 'running': return 'sessions.acpStateRunning';
    case 'stopping': return 'sessions.acpStateStopping';
    case 'waiting_permission': return 'sessions.acpStateWaiting';
    case 'closed': return 'sessions.acpStateClosed';
    default: return 'sessions.acpStateFailed';
  }
}

/** A restored conversation reports its own resume outcome; none of it is a claim
 *  the host has not made. */
export function acpResumeKey(resume: AcpSessionSnapshot['resume']): string | null {
  switch (resume) {
    // A resume without replay continues the same conversation as a replayed load.
    case 'loaded': return 'sessions.acpResumeLoaded';
    // Continued through session/resume: the same conversation, without a replay.
    case 'resumed': return 'sessions.acpResumeResumed';
    case 'failed': return 'sessions.acpResumeFailed';
    case 'unsupported': return 'sessions.acpResumeUnsupported';
    default: return null;
  }
}

export type AcpFailureCause = 'login' | 'program';

/**
 * Why a turn failed, where the agent's words leave no doubt. Many ACP agents only pass messages on to
 * a CLI installed apart from them: without it the connection and the session still work, and the first
 * message fails with a broken pipe that names neither the program nor what to do.
 */
export function acpFailureCause(detail: string): AcpFailureCause | null {
  if (/\bnot logged in\b|\bplease (?:log|sign) in\b|\b(?:login|authentication) required\b|未登录|需要登录/i.test(detail)) return 'login';
  if (/\bEPIPE\b|\bwrite after end\b|stream was destroyed|\bspawn \S+ (?:ENOENT|EACCES)\b|command not found/i.test(detail)) return 'program';
  return null;
}
