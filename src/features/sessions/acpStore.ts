import { needsSecretReview } from './acp/approvalPolicy.ts';
import { pendingCards } from './acp/pendingCards.ts';
import { requestPreview, type RequestPreview, type RequestSource } from './requestPreview.ts';
import { hideSecrets } from './acp/requestSecrets.ts';
import type { AcpEvent, AcpSessionSnapshot, AcpTimelineItem } from '../../types/acp';
import { acpLivePendingCount, acpPendingAttentionKind, applyAcpEvents, type AcpConversation } from './acpSession.ts';
import { acpRunPhase, isAskUserItem, pendingRequest, type AcpRunPhase } from './acp/acpView.ts';
import { findOnceAllowOption, findOnceRejectOption } from './acp/acpBatchApproval.ts';
import { migrateAcpImagesOnTimelineChange, releaseAcpImages } from './acp/acpImageCache.ts';
import { clearAcpRenderCache } from './acp/acpRenderCache.ts';

/** What the workbench frame (rail, titles, tones, menus) reads of a conversation.
 *  It changes only when one of these fields does, never on a streamed chunk. */
export type AcpSummary = Pick<AcpSessionSnapshot, 'id' | 'toolId' | 'projectId' | 'directory' | 'mode' | 'state' | 'hasSshOwner' | 'endReason'> & {
  /** Open answerable requests still waiting in the timeline; 0 once closed or orphaned (R8). */
  pendingCount: number;
  /** Whether live waiting requests ask for an approval or an answer (or login); null when none (R8). */
  attentionKind: 'approval' | 'question' | null;
  /** The title the agent reported, if any. */
  title: string | null;
  /** The one phase every surface words the same way (R21), computed from the full
   *  snapshot here so the rail and stage bar never judge a moment differently from
   *  the timeline and the input. */
  phase: Pick<AcpRunPhase, 'phase' | 'labelKey' | 'action'>;
  /** Whether the host approves without asking right now (ADR-9). */
  autoApprove: boolean;
  /** Whether the conversation may switch `autoApprove` while it runs. */
  autoApproveToggle: boolean;
};

/** Runs `flush` once, later; the returned function cancels it. */
export type AcpFlushScheduler = (flush: () => void) => () => void;

/** Told when one session's buffered events could not be applied. */
export type AcpFoldErrorReporter = (sessionId: string, error: unknown) => void;

const consoleReporter: AcpFoldErrorReporter = (sessionId, error) => {
  console.error(`ACP events for session ${sessionId} could not be applied; its conversation keeps its previous state.`, error);
};

/**
 * The conversations one workbench holds, outside React. Events are buffered and folded
 * once per frame per session; a view subscribes to its own session and is notified only
 * when that session changed, and the workbench frame subscribes to the derived summaries.
 */
export type AcpStore = {
  get: (sessionId: string) => AcpConversation | undefined;
  has: (sessionId: string) => boolean;
  /** Held, or a snapshot of it is waiting in the buffer. */
  known: (sessionId: string) => boolean;
  /** Registers a native snapshot at once, with the events that arrived before it and are
   *  not in it. A held conversation with a newer sequence is kept: an older read must not
   *  undo output that already arrived. */
  register: (snapshot: AcpSessionSnapshot | null | undefined) => void;
  /** The seq each conversation is held at. One whose events could not be applied is left
   *  out, so the next read brings it whole. */
  held: () => Record<string, number>;
  /** Buffers one ordered event; it is applied with the others at the next frame. */
  push: (event: AcpEvent) => void;
  /** Applies every buffered event now. */
  flush: () => void;
  /** The conversation was closed: its data, buffered events and view cache are dropped,
   *  and a later snapshot or event for it is ignored. */
  retire: (sessionId: string) => void;
  retired: (sessionId: string) => boolean;
  subscribe: (sessionId: string, listener: () => void) => () => void;
  subscribeSummaries: (listener: () => void) => () => void;
  /** A new map only when a summary changed. */
  summaries: () => ReadonlyMap<string, AcpSummary>;
  /** Cancels a scheduled flush; buffered events stay until the next push or flush. */
  dispose: () => void;
  /** How many times a session's events could not be applied (each one was reported). */
  foldFailures: () => number;
};

/** The longest pause after one expensive frame; streamed text stays visibly alive. */
const MAX_REST_MS = 500;
let restUntil = 0;

/** Measures the frame a flush caused, its render and layout included, and leaves the same
 *  time to input and scrolling before the next one. A cheap frame asks for no pause. */
function restAfter(started: number) {
  if (typeof MessageChannel === 'undefined' || typeof document === 'undefined' || document.hidden) return;
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    const now = performance.now();
    restUntil = now + Math.min(MAX_REST_MS, now - started);
  };
  channel.port2.postMessage(null);
}

/** One flush per animation frame, fewer while frames are expensive. A hidden window runs no
 *  frames, so a timer still drains the buffer there instead of letting it grow. */
export const frameScheduler: AcpFlushScheduler = (flush) => {
  let done = false;
  let frame = 0;
  let resting: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    if (done) return;
    done = true;
    cancel();
    const started = performance.now();
    try { flush(); } finally { restAfter(started); }
  };
  const nextFrame = () => { if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(run); };
  const rest = Math.min(MAX_REST_MS, Math.max(0, restUntil - performance.now()));
  const timer = setTimeout(run, 120 + rest);
  // Less than a frame is waited for by the frame itself.
  if (rest > 16) resting = setTimeout(nextFrame, rest);
  else nextFrame();
  function cancel() {
    clearTimeout(timer);
    clearTimeout(resting);
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  }
  return () => {
    done = true;
    cancel();
  };
};

/** A fold of one session never applies more than this many events at once. A burst that
 *  arrives while the page was hidden, or a host that reports faster than frames, becomes
 *  several bounded folds instead of one long task; the rest stays buffered in order and
 *  is applied at the next frame. */
export const FOLD_SLICE_EVENTS = 400;

/** Nor does one frame fold for longer than this, however cheap the events are. */
export const FOLD_SLICE_MS = 8;

/** Events kept for a conversation whose first snapshot is still being read: it may be older
 *  than what arrived meanwhile. What is dropped beyond this is read again. */
const EARLY_EVENTS = 4_096;

export type AcpInboxActionKind = 'permission' | 'access' | 'question' | 'elicitation' | 'auth';

export type AcpInboxRedlineReason =
  | 'prompt_secret_redline'
  | 'question'
  | 'elicitation'
  | 'auth'
  | 'ambiguous_options';

export type AcpInboxRequest = {
  kind: 'approval' | 'question' | 'login';
  actionKind: AcpInboxActionKind;
  id?: string;
  cardId?: string;
  turnId?: string;
  label: string;
  /** Compact raw summary. With `source` it identifies the request; `preview` is what is shown. */
  summary?: string;
  /** The whole request as the agent sent it, compared before an answer is sent. Never shown. */
  source?: RequestSource;
  /** The readable form. It is made from `source` and takes no part in the identity.
   *  Absent for a secret request, which shows nothing of its content. */
  preview?: RequestPreview;
  /** Explicit one-time allow option id (only populated when safe inline approval is permitted). */
  allowOptionId?: string | null;
  /** Explicit one-time reject option id (only populated when safe inline rejection is permitted). */
  rejectOptionId?: string | null;
  /** Whether inline blind approval is strictly prohibited (must jump to full context). */
  redline?: boolean;
  /** Reason inline approval is disallowed. */
  redlineReason?: AcpInboxRedlineReason;
};

function compactInboxSummary(raw: string | null | undefined, maxLen = 280): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

const SIGN_IN: AcpInboxRequest = { kind: 'login', actionKind: 'auth', label: '', redline: true, redlineReason: 'auth' };

/** Published timeline items are immutable, so the request of a card is read once. */
const inboxRequestCache = new WeakMap<AcpTimelineItem, AcpInboxRequest>();

/** Only IDs still attached to live cards can be deep-linked. */
export function acpInboxRequests(snapshot?: AcpSessionSnapshot): AcpInboxRequest[] {
  if (!snapshot || snapshot.state === 'closed' || snapshot.state === 'failed') return [];
  if (snapshot.state === 'auth_required') return [SIGN_IN];
  if (!snapshot.pending.length) return [];
  const result: AcpInboxRequest[] = [];
  for (const item of pendingCards(snapshot)) {
    const id = pendingRequest(item);
    if (!id) continue;
    let request = inboxRequestCache.get(item);
    if (!request) {
      const read = inboxRequest(item, id);
      if (!read) continue;
      request = read;
      inboxRequestCache.set(item, request);
    }
    result.push(request);
  }
  return result;
}

function inboxRequest(item: AcpTimelineItem, id: string): AcpInboxRequest | null {
  const secret = needsSecretReview(item);
  if (item.kind === 'elicitation' || (item.kind === 'tool' && item.permission && isAskUserItem(item))) {
    const actionKind = item.kind === 'elicitation' ? 'elicitation' as const : 'question' as const;
    const base = { id, kind: 'question' as const, actionKind, redline: true };
    if (secret) return { ...base, label: '', redlineReason: 'prompt_secret_redline' };
    const source: RequestSource = item.kind === 'elicitation'
      ? { kind: 'elicitation', title: item.message }
      : { kind: 'question', title: item.title, description: item.permission!.description, subject: item.permission!.subject,
        rawInput: item.rawInput, options: item.permission!.options };
    // A question is only ever opened, so its texts need no raw form.
    const summary = item.kind === 'elicitation' ? item.message : item.permission!.description ?? item.rawInput ?? item.title;
    return { ...base, label: hideSecrets(source.title).text, summary: compactInboxSummary(hideSecrets(summary, true).text),
      redlineReason: actionKind, preview: requestPreview(source) };
  }
  if (item.kind === 'access') {
    const complex = item.accessKind === 'write' && !!item.diff;
    const base = { id, cardId: item.id, turnId: item.turnId, kind: 'approval' as const, actionKind: 'access' as const };
    if (secret) return { ...base, label: '', redline: true, redlineReason: 'prompt_secret_redline' };
    const source: RequestSource = {
      kind: 'access', title: item.path,
      access: { kind: item.accessKind, path: item.path, detail: item.detail, userPath: item.userPath, environment: item.environment },
    };
    return {
      ...base,
      label: item.path,
      summary: compactInboxSummary([item.accessKind.toUpperCase(), item.path, item.detail].filter(Boolean).join(' · ')),
      source, preview: requestPreview(source),
      redline: complex,
      redlineReason: complex ? 'ambiguous_options' : undefined,
    };
  }
  if (item.kind !== 'tool' || !item.permission) return null;
  const base = { id, cardId: item.id, turnId: item.turnId, kind: 'approval' as const, actionKind: 'permission' as const };
  if (secret) return { ...base, label: '', allowOptionId: null, rejectOptionId: null, redline: true, redlineReason: 'prompt_secret_redline' };
  const { permission } = item;
  const allowOpt = findOnceAllowOption(permission.options);
  const rejectOpt = findOnceRejectOption(permission.options);
  const locationPaths = (item.locations ?? []).map((loc) => loc.path).join(', ');
  const source: RequestSource = {
    kind: 'permission', title: item.title, description: permission.description, subject: permission.subject, toolKind: item.toolKind,
    locations: item.locations, rawInput: item.rawInput, content: item.content, options: permission.options,
  };
  const ambiguous = !allowOpt && !rejectOpt;
  return {
    ...base,
    label: item.title,
    summary: compactInboxSummary([
      permission.description, permission.subject, locationPaths ? `Paths: ${locationPaths}` : '', item.rawInput,
    ].filter(Boolean).join('\n')),
    source, preview: requestPreview(source),
    allowOptionId: allowOpt?.optionId ?? null,
    rejectOptionId: rejectOpt?.optionId ?? null,
    redline: ambiguous,
    ...(ambiguous ? { redlineReason: 'ambiguous_options' as const } : {}),
  };
}

function sameRequests(a: readonly AcpInboxRequest[] | undefined, b: readonly AcpInboxRequest[]): boolean {
  return !!a && a.length === b.length && a.every((request, index) => request === b[index] || JSON.stringify(request) === JSON.stringify(b[index]));
}

export function acpSummary(snapshot: AcpSessionSnapshot): AcpSummary {
  const phase = acpRunPhase(snapshot);
  return {
    id: snapshot.id,
    toolId: snapshot.toolId,
    projectId: snapshot.projectId,
    directory: snapshot.directory,
    mode: snapshot.mode,
    state: snapshot.state,
    hasSshOwner: snapshot.hasSshOwner,
    endReason: snapshot.endReason,
    pendingCount: acpLivePendingCount(snapshot),
    attentionKind: acpPendingAttentionKind(snapshot),
    title: snapshot.info?.title ?? null,
    phase: { phase: phase.phase, labelKey: phase.labelKey, action: phase.action },
    autoApprove: !!snapshot.autoApprove,
    autoApproveToggle: !!snapshot.autoApproveToggle,
  };
}

function sameSummary(a: AcpSummary | undefined, b: AcpSummary): boolean {
  if (!a) return false;
  return a.id === b.id && a.toolId === b.toolId && a.projectId === b.projectId && a.directory === b.directory
    && a.mode === b.mode && a.state === b.state && a.hasSshOwner === b.hasSshOwner && a.endReason === b.endReason
    && a.pendingCount === b.pendingCount && a.attentionKind === b.attentionKind && a.title === b.title
    && a.phase.phase === b.phase.phase && a.phase.labelKey === b.phase.labelKey && a.phase.action === b.phase.action
    && a.autoApprove === b.autoApprove && a.autoApproveToggle === b.autoApproveToggle;
}

export function createAcpStore(options: {
  schedule?: AcpFlushScheduler;
  onFoldError?: AcpFoldErrorReporter;
  onMediaChange?: (id: string, records: NonNullable<AcpSessionSnapshot['media']>) => void;
} = {}): AcpStore {
  const schedule = options.schedule ?? frameScheduler;
  const reportFoldError = options.onFoldError ?? consoleReporter;
  let failures = 0;
  /** Conversations that lost events, by the last seq they lost. */
  const damaged = new Map<string, number>();
  const conversations = new Map<string, AcpConversation>();
  const buffer = new Map<string, AcpEvent[]>();
  const retiredIds = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const summaryListeners = new Set<() => void>();
  let summaryMap: ReadonlyMap<string, AcpSummary> = new Map();
  const requestsShown = new Map<string, readonly AcpInboxRequest[]>();
  let cancelScheduled: (() => void) | null = null;

  function lose(id: string, events: readonly AcpEvent[]) {
    let last = damaged.get(id) ?? 0;
    for (const event of events) {
      // The event that cannot be applied may not even be readable.
      try { if (event.seq > last) last = event.seq; } catch { /* any newer read replaces it */ }
    }
    damaged.set(id, last);
  }

  function storeConversation(id: string, next: AcpConversation, previous: AcpConversation | undefined, replacedTimeline: boolean) {
    if (replacedTimeline && previous && next.snapshot.timeline !== previous.snapshot.timeline) {
      migrateAcpImagesOnTimelineChange(id, previous.snapshot.timeline, next.snapshot.timeline, next.snapshot.foreground?.insertion?.messageId);
    }
    conversations.set(id, next);
    if (next.snapshot.media !== previous?.snapshot.media) options.onMediaChange?.(id, next.snapshot.media ?? []);
  }

  /** Recomputes the summaries of the changed sessions, then notifies their subscribers. */
  function commit(changed: Iterable<string>) {
    const ids = [...changed];
    if (!ids.length) return;
    let nextSummaries: Map<string, AcpSummary> | null = null;
    for (const id of ids) {
      const conversation = conversations.get(id);
      const previous = summaryMap.get(id);
      if (!conversation) {
        requestsShown.delete(id);
        if (previous) {
          nextSummaries ??= new Map(summaryMap);
          nextSummaries.delete(id);
        }
        continue;
      }
      const summary = acpSummary(conversation.snapshot);
      // Replacing one request with another need not change the overall count.
      const requests = summary.pendingCount ? acpInboxRequests(conversation.snapshot) : [];
      if (sameSummary(previous, summary) && sameRequests(requestsShown.get(id), requests)) continue;
      requestsShown.set(id, requests);
      nextSummaries ??= new Map(summaryMap);
      nextSummaries.set(id, summary);
    }
    if (nextSummaries) summaryMap = nextSummaries;
    for (const id of ids) {
      const set = listeners.get(id);
      if (set) for (const listener of [...set]) listener();
    }
    if (nextSummaries) for (const listener of [...summaryListeners]) listener();
  }

  /** Folds a bounded slice of one session's buffered events, whole when asked to. A
   *  slice that cannot be applied is dropped and reported: that session keeps its previous
   *  conversation, and the other sessions of the same frame are not affected. */
  function fold(id: string, whole = false): { folded: boolean; rest: boolean } {
    const events = buffer.get(id);
    if (!events) return { folded: false, rest: false };
    // Keep buffered events in ascending seq order so an out-of-order later
    // event can never advance snapshot.seq past an earlier state transition.
    for (let i = 1; i < events.length; i += 1) {
      if (events[i].seq < events[i - 1].seq) {
        events.sort((a, b) => a.seq - b.seq);
        break;
      }
    }
    const current = conversations.get(id);
    if (!current && !events.some((event) => event.kind === 'snapshot')) {
      if (events.length > EARLY_EVENTS) lose(id, events.splice(0, events.length - EARLY_EVENTS));
      return { folded: false, rest: false };
    }
    let updated: AcpConversation | null = current ?? null;
    let replacedTimeline = false;
    const done = (rest: boolean) => {
      if (!updated || updated === current) return { folded: false, rest };
      storeConversation(id, updated, current, replacedTimeline);
      return { folded: true, rest };
    };
    const started = performance.now();
    for (;;) {
      const batch = events.splice(0, whole ? events.length : FOLD_SLICE_EVENTS);
      if (!batch.length) break;
      const beforeSeq = updated?.snapshot.seq ?? -Infinity;
      const beforeStoppingSince = updated?.snapshot.stoppingSince ?? null;
      try {
        replacedTimeline ||= batch.some((event) => event.kind === 'snapshot' || event.kind === 'rekey');
        updated = applyAcpEvents(updated ?? undefined, batch) ?? updated;
        // Propagate `status.stoppingSince` onto the folded snapshot (and clear it
        // whenever a status update leaves `stopping`) without cloning snapshots on
        // unrelated streaming/running updates (ADR-12).
        if (updated) {
          let effectiveSeq = beforeSeq;
          let seenSince: number | null = beforeStoppingSince;
          let needsPatch = false;
          for (const event of batch) {
            if (!event || typeof event.seq !== 'number') continue;
            if (event.kind === 'snapshot') {
              if (event.snapshot && event.snapshot.id === event.sessionId && event.seq >= effectiveSeq) {
                effectiveSeq = event.seq;
                seenSince = event.snapshot.stoppingSince ?? null;
                needsPatch = false;
              }
              continue;
            }
            if (event.seq <= effectiveSeq) continue;
            if (event.kind === 'status') {
              const status = event.status;
              if (status && typeof status.state === 'string' && status.foreground && status.background && Array.isArray(status.pending)) {
                effectiveSeq = event.seq;
                seenSince = status.state === 'stopping'
                  ? (typeof status.stoppingSince === 'number' ? status.stoppingSince : seenSince)
                  : null;
                needsPatch = true;
              }
            }
          }
          if (needsPatch && (updated.snapshot.stoppingSince ?? null) !== seenSince) {
            updated = { snapshot: { ...updated.snapshot, stoppingSince: seenSince } };
          }
        }
      } catch (error) {
        failures += 1;
        lose(id, [...batch, ...events]);
        try { reportFoldError(id, error); } catch { /* a failing reporter must not stop the frame */ }
        buffer.delete(id);
        return { folded: false, rest: false };
      }
      if (!events.length) {
        buffer.delete(id);
        return done(false);
      }
      if (!whole && performance.now() - started >= FOLD_SLICE_MS) return done(true);
    }
    buffer.delete(id);
    return done(false);
  }

  function flush() {
    cancelScheduled?.();
    cancelScheduled = null;
    if (!buffer.size) return;
    const changed: string[] = [];
    let rest = false;
    try {
      for (const id of [...buffer.keys()]) {
        const result = fold(id);
        if (result.folded) changed.push(id);
        if (result.rest) rest = true;
      }
    } finally {
      // Events left over from a sliced fold are applied at the next frame, in order.
      if (rest) cancelScheduled = schedule(flush);
      // Whatever was folded is published, even if something above went wrong.
      commit(changed);
    }
  }

  return {
    get: (id) => conversations.get(id),
    has: (id) => conversations.has(id),
    known: (id) => conversations.has(id) || !!buffer.get(id)?.some((event) => event.kind === 'snapshot'),
    register(snapshot) {
      if (!snapshot || typeof snapshot.id !== 'string' || retiredIds.has(snapshot.id)) return;
      const id = snapshot.id;
      // Events that arrived before this read are applied first, as they were received.
      const folded = fold(id, true).folded;
      const existing = conversations.get(id);
      if (existing && existing.snapshot.seq > snapshot.seq) {
        if (folded) commit([id]);
        return;
      }
      if (snapshot.seq >= (damaged.get(id) ?? 0)) damaged.delete(id);
      storeConversation(id, { snapshot }, existing, true);
      // What arrived before the first snapshot waited for it; the part it holds is skipped.
      fold(id, true);
      commit([id]);
    },
    held: () => Object.fromEntries([...conversations].filter(([id]) => !damaged.has(id)).map(([id, { snapshot }]) => [id, snapshot.seq])),
    push(event) {
      if (!event || typeof event.sessionId !== 'string' || retiredIds.has(event.sessionId)) return;
      const events = buffer.get(event.sessionId);
      if (events) events.push(event);
      else buffer.set(event.sessionId, [event]);
      cancelScheduled ??= schedule(flush);
    },
    flush,
    retire(id) {
      retiredIds.add(id);
      damaged.delete(id);
      buffer.delete(id);
      clearAcpRenderCache(id);
      releaseAcpImages(id);
      if (!conversations.delete(id) && !summaryMap.has(id)) return;
      commit([id]);
    },
    retired: (id) => retiredIds.has(id),
    subscribe(id, listener) {
      let set = listeners.get(id);
      if (!set) listeners.set(id, set = new Set());
      set.add(listener);
      return () => {
        const current = listeners.get(id);
        if (!current) return;
        current.delete(listener);
        if (!current.size) listeners.delete(id);
      };
    },
    subscribeSummaries(listener) {
      summaryListeners.add(listener);
      return () => { summaryListeners.delete(listener); };
    },
    summaries: () => summaryMap,
    dispose() {
      cancelScheduled?.();
      cancelScheduled = null;
    },
    foldFailures: () => failures,
  };
}
