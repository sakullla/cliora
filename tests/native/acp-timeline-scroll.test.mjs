import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  extractChangedFiles,
} from '../../src/features/sessions/acp/changedFilesModel.ts';
import {
  buildSegments,
  createSegmentBuilder,
  findSubagentInTree,
  flattenSubagentSegments,
  groupIdByItem,
  locateTimelineAnchor,
  processRichEntries,
  resolveActivePlan,
  subagentHasPendingBlockingCard,
  subagentIsLive,
  subagentSegmentHasPendingBlockingCard,
} from '../../src/features/sessions/acp/timelineModel.ts';
import {
  reduceStickyScroll,
  STICKY_BOTTOM_SLACK,
} from '../../src/features/sessions/acp/useStickyScroll.ts';
import {
  abnormalStopReasonKey,
  armJumpInertia,
  beginFollowBurst,
  clearFollowBurst,
  createFollowBurstState,
  createJumpInertiaState,
  evaluateConvergenceStep,
  evaluateScrollFollowTransition,
  heightAfterShift,
  isFollowBurstActive,
  isJumpInertiaActive,
  recordFollowWrite,
  releaseJumpInertia,
  resolveSubagentOutcome,
  settleFollowBurst,
  subagentOutcomeLabelKey,
  trackJumpInertia,
} from '../../src/features/sessions/acp/acpView.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const user = (id, text = 'prompt', turnId = 'turn-1') => ({
  kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null,
});
const agent = (id, text = 'reply', turnId = 'turn-1', extra = {}) => ({
  kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null, ...extra,
});
const thought = (id, text = 'thinking', turnId = 'turn-1') => ({
  kind: 'message', id, role: 'thought', text, truncated: false, turnId, subagent: null,
});
const sessionMsg = (id, text, extra = {}) => ({
  kind: 'message', id, role: 'session', text, truncated: false, turnId: 'turn-1', subagent: null, ...extra,
});
const tool = (id, extra = {}) => ({
  kind: 'tool',
  id,
  callId: `call-${id}`,
  title: `Run ${id}`,
  toolKind: 'read',
  status: 'completed',
  content: [],
  locations: [],
  rawInput: null,
  capabilities: [],
  turnId: 'turn-1',
  subagent: null,
  permission: null,
  ...extra,
});
const subagent = (id, sessionId, extra = {}) => ({
  kind: 'subagent',
  id,
  sessionId,
  parent: null,
  title: null,
  description: null,
  state: 'completed',
  stopReason: 'end_turn',
  summary: '',
  cwd: null,
  additionalDirectories: null,
  capabilities: [],
  plan: [],
  config: [],
  usage: null,
  turnId: 'turn-1',
  ...extra,
});
const compaction = (id, status = 'completed', extra = {}) => ({
  kind: 'compaction',
  id,
  compactionId: id,
  status,
  summary: 'Earlier context compacted',
  truncated: false,
  progress: null,
  turnId: 'turn-1',
  subagent: null,
  ...extra,
});

/* ---------- R2/R3: Subagent position constancy, parallel grouping, parent nesting & running process ---------- */

test('R3: subagents never fold into AcpProcess, stay in fixed position on completion, and group >=2 parallel subagents into subagentGroup', () => {
  const timeline = [
    user('u1', 'Audit auth flow'),
    thought('th1', 'Planning exploration'),
    tool('t1', { toolKind: 'search' }),
    sessionMsg('d1', 'Explore src/auth/ for token refresh edge cases', { sender: '27', recipient: '27' }),
    subagent('sub:27', '27', { title: 'Auth explorer', state: 'completed', stopReason: 'end_turn' }),
    tool('ct1', { subagent: '27', toolKind: 'read' }),
    sessionMsg('d2', 'Verify test coverage in tests/auth', { sender: '01a27e63', recipient: '01a27e63' }),
    subagent('sub:01a27e63', '01a27e63-abcd', { title: 'Test auditor', state: 'running', stopReason: null }),
    compaction('cmp-1', 'completed'),
    agent('reply-1', 'Here is the consolidated audit result.'),
  ];

  const segments = buildSegments(timeline, { turnOpen: true, unifiedProcess: true });
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ['item', 'process', 'subagentGroup', 'item'],
    'both subagents stay outside AcpProcess in fixed position and merge into a parallel subagentGroup',
  );
  assert.equal(segments[0].item.id, 'u1');
  assert.equal(segments[3].item.id, 'reply-1');

  const proc = segments[1];
  assert.equal(proc.summary.subagents, undefined);
  const rich = processRichEntries(proc);
  assert.deepEqual(
    rich.map((entry) => (entry.kind === 'subagent' ? `subagent:${entry.id}` : entry.id)),
    ['th1', 't1', 'cmp-1'],
  );

  const group = segments[2];
  assert.equal(group.kind, 'subagentGroup');
  assert.equal(group.id, 'subagent-group:sub:27');
  assert.deepEqual(group.subagents.map((s) => s.id), ['sub:27', 'sub:01a27e63']);
  assert.equal(group.subagents[0].dispatch?.id, 'd1');
  assert.match(group.subagents[0].dispatch?.summary ?? '', /Explore src\/auth/);
  assert.deepEqual(group.subagents[0].children.map((c) => c.id), ['ct1']);
  assert.equal(group.subagents[1].dispatch?.id, 'd2');

  // groupIdByItem maps all grouped subagents, dispatches, and children to the subagentGroup id.
  const byItem = groupIdByItem(segments);
  assert.equal(byItem.get('sub:27'), group.id);
  assert.equal(byItem.get('d1'), group.id);
  assert.equal(byItem.get('ct1'), group.id);
  assert.equal(byItem.get('sub:01a27e63'), group.id);
  assert.equal(byItem.get('d2'), group.id);
  assert.equal(byItem.get('cmp-1'), proc.id);

  // createSegmentBuilder stays identical to buildSegments under unifiedProcess: true.
  const builder = createSegmentBuilder();
  assert.deepEqual(builder(timeline, { turnOpen: true, unifiedProcess: true }), segments);

  // Once the running subagent finishes (`idle`) in an ended round, segment layout & position stay identical (no jump!).
  const finishedTimeline = timeline.map((item) => (
    item.id === 'sub:01a27e63' ? { ...item, state: 'idle', stopReason: 'end_turn' } : item
  ));
  const settledSegments = buildSegments(finishedTimeline, { turnOpen: false, unifiedProcess: true });
  assert.deepEqual(settledSegments.map((s) => s.kind), ['item', 'process', 'subagentGroup', 'item']);
  assert.equal(settledSegments[2].id, 'subagent-group:sub:27');
  assert.deepEqual(settledSegments[2].subagents.map((s) => s.id), ['sub:27', 'sub:01a27e63']);
  assert.deepEqual(builder(finishedTimeline, { turnOpen: false, unifiedProcess: true }), settledSegments);
});

test('R3: single subagent stays a top-level SubagentSegment in open and ended rounds without jumping into AcpProcess', () => {
  assert.equal(subagentIsLive({ state: 'running' }, true), true);
  assert.equal(subagentIsLive({ state: 'requires_action' }, true), true);
  assert.equal(subagentIsLive({ state: null }, false), true);
  assert.equal(subagentIsLive({ state: null }, true), false);
  assert.equal(subagentIsLive({ state: 'idle' }, false), false);
  assert.equal(subagentIsLive({ state: 'completed' }, false), false);

  const timeline = [
    user('u1', 'Spawn background worker'),
    tool('t1', { toolKind: 'read' }),
    subagent('sub:new', 'child-new', { title: 'Fresh worker', state: null }),
  ];
  const openSegs = buildSegments(timeline, { turnOpen: true, unifiedProcess: true });
  assert.deepEqual(openSegs.map((s) => s.kind), ['item', 'process', 'subagent']);
  assert.equal(openSegs[2].id, 'sub:new');

  const closedSegs = buildSegments(timeline, { turnOpen: false, unifiedProcess: true });
  assert.deepEqual(closedSegs.map((s) => s.kind), ['item', 'process', 'subagent']);
  assert.equal(closedSegs[2].id, 'sub:new');
});

test('R3: multi-level parent builds nestedSubagents tree with cycle guard, blocking detection, and anchor lookup', () => {
  const grandchildBlockingTool = tool('gc-perm', {
    subagent: 'grandchild-1',
    status: 'pending',
    permission: { requestId: 'req-gc-1', turnId: 'turn-1', options: [] },
  });
  const timeline = [
    user('u1', 'Run nested hierarchy'),
    subagent('sub:root', 'root-1', { title: 'Root Coordinator', state: 'running' }),
    subagent('sub:child', 'child-1', { parent: 'root-1', title: 'Child Worker', state: 'running' }),
    tool('child-t1', { subagent: 'child-1', toolKind: 'read' }),
    subagent('sub:grandchild', 'grandchild-1', { parent: 'child-1', title: 'Grandchild Auditor', state: 'requires_action' }),
    grandchildBlockingTool,
    // Cyclic pair must never cause infinite recursion: cycle breaks safely at second link.
    subagent('sub:cycA', 'cyc-A', { parent: 'cyc-B', title: 'Cycle A', state: 'completed' }),
    subagent('sub:cycB', 'cyc-B', { parent: 'cyc-A', title: 'Cycle B', state: 'completed' }),
  ];

  const segments = buildSegments(timeline, { turnOpen: true, pending: ['req-gc-1'], unifiedProcess: true });
  // Top-level subagents are sub:root and sub:cycB (since cycA attached to cycB and cycB's back-edge broke) -> grouped!
  const group = segments.find((s) => s.kind === 'subagentGroup');
  assert.ok(group);
  const flat = flattenSubagentSegments(segments);
  const rootSeg = flat.find((s) => s.id === 'sub:root');
  assert.ok(rootSeg);
  assert.equal(rootSeg.nestedSubagents?.length, 1);
  assert.equal(rootSeg.nestedSubagents[0].id, 'sub:child');
  assert.equal(rootSeg.nestedSubagents[0].nestedSubagents?.length, 1);
  assert.equal(rootSeg.nestedSubagents[0].nestedSubagents[0].id, 'sub:grandchild');

  // Recursive blocking card detection reaches grandchild.
  assert.equal(subagentHasPendingBlockingCard([grandchildBlockingTool], new Set(['req-gc-1'])), true);
  assert.equal(subagentSegmentHasPendingBlockingCard(rootSeg, new Set(['req-gc-1'])), true);
  assert.equal(subagentSegmentHasPendingBlockingCard(rootSeg, new Set()), false);

  // Tree lookup returns exact ancestor breadcrumb chain.
  const foundGc = findSubagentInTree(flat, 'grandchild-1');
  assert.ok(foundGc);
  assert.equal(foundGc.segment.id, 'sub:grandchild');
  assert.deepEqual(foundGc.ancestors.map((a) => a.id), ['sub:root', 'sub:child']);

  // groupIdByItem and locateTimelineAnchor both resolve nested grandchild items cleanly.
  const byItem = groupIdByItem(segments);
  assert.equal(byItem.get('gc-perm'), group.id);
  assert.equal(byItem.get('sub:grandchild'), group.id);
  const located = locateTimelineAnchor(segments, { key: 'old-key', itemId: 'gc-perm' }, timeline);
  assert.equal(located.index, segments.indexOf(group));

  // createSegmentBuilder stays identical across nested trees.
  const builder = createSegmentBuilder();
  assert.deepEqual(builder(timeline, { turnOpen: true, pending: ['req-gc-1'], unifiedProcess: true }), segments);
});

test('R4: resolveActivePlan selects the single latest top-level plan and ignores subagent plans', () => {
  const mainEntries = [{ content: 'Main step', priority: 'high', status: 'in_progress' }];
  const subEntries = [{ content: 'Child step', priority: 'low', status: 'in_progress' }];

  // Legacy snapshot.plan used when no top-level timeline plan exists (even if a subagent plan exists).
  const legacyOnly = resolveActivePlan({
    plan: mainEntries,
    timeline: [{ kind: 'plan', id: 'sp1', planId: 'sp1', entries: subEntries, markdown: null, turnId: 't1', subagent: 'child-1' }],
  });
  assert.equal(legacyOnly?.id, 'legacy-plan');
  assert.deepEqual(legacyOnly?.entries, mainEntries);

  // Top-level timeline plan wins over legacy snapshot.plan; latest top-level plan wins over earlier ones.
  const withTop = resolveActivePlan({
    plan: mainEntries,
    timeline: [
      { kind: 'plan', id: 'p1', planId: 'p1', entries: [{ content: 'Old', priority: 'low', status: 'completed' }], markdown: null, turnId: 't1', subagent: null },
      { kind: 'plan', id: 'p2', planId: 'p2', entries: [{ content: 'Latest', priority: 'high', status: 'in_progress' }], markdown: 'Details', turnId: 't2', subagent: null },
    ],
  });
  assert.equal(withTop?.id, 'p2');
  assert.equal(withTop?.entries[0].content, 'Latest');
  assert.equal(withTop?.markdown, 'Details');

  // Empty latest top-level plan hides the anchor cleanly.
  const cleared = resolveActivePlan({
    plan: mainEntries,
    timeline: [
      { kind: 'plan', id: 'p1', planId: 'p1', entries: [], markdown: null, turnId: 't1', subagent: null },
    ],
  });
  assert.equal(cleared, null);
});

test('R5: failed compaction stays outside process as an alert, and a trailing compaction never swallows the main reply', () => {
  const timeline = [
    user('u1', 'Summarize repo'),
    tool('t1', { toolKind: 'read' }),
    agent('reply-1', 'Main summary answer.'),
    compaction('cmp-after', 'completed'),
    compaction('cmp-fail', 'failed'),
  ];
  const segments = buildSegments(timeline, { turnOpen: false, unifiedProcess: true });
  const replySeg = segments.find((segment) => segment.kind === 'item' && segment.item.id === 'reply-1');
  assert.ok(replySeg, 'main agent reply must stay on the mainline');
  const failSeg = segments.find((segment) => segment.kind === 'item' && segment.item.id === 'cmp-fail');
  assert.ok(failSeg, 'failed compaction must stay visible outside process');
});

test('R2/R3: source contracts keep running processes open in place, remove route chips and inline subagent changed-files strip', () => {
  const msgSrc = read('src/features/sessions/acp/AcpMessage.tsx');
  assert.doesNotMatch(msgSrc, /structuredRoute|data-acp-message-route|AcpSessionIdChip/);

  const subSrc = read('src/features/sessions/acp/AcpSubagentCard.tsx');
  const viewSrc = read('src/features/sessions/acp/acpView.ts');
  assert.doesNotMatch(subSrc, /sessions\.acpSubagentStopped/);
  assert.doesNotMatch(subSrc, /<AcpChangedFilesStrip\b/);
  assert.match(subSrc, /resolveSubagentOutcome/);
  assert.match(viewSrc, /NORMAL_SUBAGENT_STOP_REASONS/);
  assert.match(viewSrc, /acpSubagentStopCancelled/);
  assert.match(subSrc, /data-acp-subagent-inspect=/);
  // Expanded subagent card keeps concise summary visible even alongside inline child steps.
  assert.match(subSrc, /data-acp-subagent-summary=""/);
  assert.doesNotMatch(subSrc, /item\.summary && !visibleInlineChildren\.length/);

  const procSrc = read('src/features/sessions/acp/AcpProcess.tsx');
  assert.match(procSrc, /choice \?\? \(detail \|\| hasLiveBlockingCard\)/);
  assert.match(procSrc, /observer\.disconnect\(\);\s*onTailOpenChange\(false\);/);
  assert.match(procSrc, /onInspectSubagent=\{onInspectSubagent\}/);
  assert.match(procSrc, /data-acp-process-inspect=\{segment\.id\}/);
  assert.doesNotMatch(procSrc, /sessions\.acpProcessKinds/);

  const bgSrc = read('src/features/sessions/acp/AcpBackgroundBar.tsx');
  // Background stop action must strictly follow protocol-reported capabilities (no unlinked fallback).
  assert.match(bgSrc, /&& \(linked\.canCancel \|\| canCancelTerminal\)/);
  assert.doesNotMatch(bgSrc, /!linked\.itemId && \(item\.kind === 'tool'/);

  const runStatusSrc = read('src/features/sessions/acp/AcpRunStatus.tsx');
  assert.match(runStatusSrc, /liveProcessVisible/);
});

test('R5: matchDispatchesInRange Pass 2 never cross-assigns subagent A reports or mismatched-recipient messages to subagent B', () => {
  const timeline = [
    user('u1', 'Run parallel tasks'),
    sessionMsg('dA', 'Task for worker A', { sender: 'main', recipient: 'sub-A' }),
    subagent('sub:A', 'sub-A', { title: 'Worker A', state: 'completed' }),
    // Completion report from sub-A back to main (sender already matches sub-A!)
    sessionMsg('reportA', 'Worker A finished with 0 errors', { sender: 'sub-A', recipient: 'main' }),
    // Separate message explicitly addressed to a third recipient not matching sub-B
    sessionMsg('otherMsg', 'Note for sub-C', { sender: 'main', recipient: 'sub-C' }),
    // Unclaimed subagent B (no dispatch of its own)
    subagent('sub:B', 'sub-B', { title: 'Worker B', state: 'completed' }),
    agent('reply-1', 'Done.'),
  ];

  const segments = buildSegments(timeline, { turnOpen: false, unifiedProcess: true });
  const proc = segments.find((segment) => segment.kind === 'process');
  assert.ok(proc);
  const rich = processRichEntries(proc);
  // Both unmatched session messages remain preserved inside the process rather than dropped or misassigned.
  assert.ok(rich.some((entry) => entry.kind === 'message' && entry.id === 'reportA'));
  assert.ok(rich.some((entry) => entry.kind === 'message' && entry.id === 'otherMsg'));

  const subs = flattenSubagentSegments(segments);
  const subA = subs.find((entry) => entry.id === 'sub:A');
  const subB = subs.find((entry) => entry.id === 'sub:B');
  assert.ok(subA && subB);
  assert.equal(subA.dispatch?.id, 'dA');
  assert.equal(subB.dispatch, undefined, 'subagent B must NOT absorb subagent A report or mismatched-recipient message');

  // Legitimate fallback still works for unaddressed dispatches and temporary projected subagent IDs.
  const fallbackTimeline = [
    user('u2', 'Delegate'),
    sessionMsg('d-anon', 'Inspect config', { sender: null, recipient: null }),
    subagent('sub:anon', 'sub-real', { title: 'Inspector' }),
    sessionMsg('d-self', 'Inspect logs', { sender: '27', recipient: '27' }),
    subagent('sub:proj', 'subagent:call-9', { title: 'Log reader', referenceSessionId: null }),
  ];
  const fallbackSegments = buildSegments(fallbackTimeline, { turnOpen: false, unifiedProcess: true });
  const fallbackSubs = flattenSubagentSegments(fallbackSegments);
  const anonSub = fallbackSubs.find((e) => e.id === 'sub:anon');
  const projSub = fallbackSubs.find((e) => e.id === 'sub:proj');
  assert.equal(anonSub.dispatch?.id, 'd-anon');
  assert.equal(projSub.dispatch?.id, 'd-self');
});

/* ---------- R7: Programmatic Follow Epoch, Streaming Jump-to-Latest & Tab/Page Restore ---------- */

test('R7: Programmatic Follow Epoch preserves floorTop during settling, refreshes post-settle floorTop, and never intercepts non-wheel upward scrolls', () => {
  let burst = createFollowBurstState();
  // Tab switch / restore starts at stale scrollTop 0 (or total - 2000).
  burst = beginFollowBurst(burst, { now: 1000, currentTop: 0, durationMs: 700, settling: true });
  assert.equal(burst.epoch, 1);
  assert.equal(burst.floorTop, 0);
  assert.equal(burst.settling, true);

  // While settling, a second synchronous scrollToBottomNow write in the same frame sees post-write scrollTop 4200:
  // floorTop MUST remain 0 so delayed pre-write scrollTop=0 events are still absorbed.
  burst = recordFollowWrite(burst, { now: 1002, beforeTop: 4200, graceMs: 120 });
  assert.equal(burst.floorTop, 0);
  assert.equal(isFollowBurstActive(burst, { now: 1010, scrollTop: 0, userUp: false, scrollbarDrag: false }), true);

  // Delayed browser scroll event reporting stale scrollTop=0 during burst stays pinned and snaps to bottom.
  const staleDecision = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 0,
    scrollHeight: 5000,
    clientHeight: 800,
    prevTop: 4200,
    prevHeight: 5000,
    prevClientHeight: 800,
    userUp: false,
    userDown: false,
    scrollbarDrag: false,
    pinning: isFollowBurstActive(burst, { now: 1015, scrollTop: 0, userUp: false, scrollbarDrag: false }),
  });
  assert.deepEqual(staleDecision, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  // Genuine user upward scroll immediately breaks out of burst protection.
  assert.equal(isFollowBurstActive(burst, { now: 1020, scrollTop: 0, userUp: true, scrollbarDrag: false }), false);
  assert.equal(isFollowBurstActive(burst, { now: 1020, scrollTop: 0, userUp: false, scrollbarDrag: true }), false);

  // Settling updates floorTop to the settled bottom position (4200) and keeps only a short tail grace.
  let settled = settleFollowBurst(burst, { now: 1150, currentTop: 4200, tailGraceMs: 120 });
  assert.equal(settled.settling, false);
  assert.equal(settled.floorTop, 4200);
  assert.equal(isFollowBurstActive(settled, { now: 1200, scrollTop: 4200, userUp: false, scrollbarDrag: false }), true);
  // A non-wheel upward scroll (e.g. el.scrollTop = 40 or scrollIntoViewIfNeeded) below floorTop - 4 is NOT intercepted!
  assert.equal(isFollowBurstActive(settled, { now: 1200, scrollTop: 40, userUp: false, scrollbarDrag: false }), false);
  assert.equal(isFollowBurstActive(settled, { now: 1300, scrollTop: 4200, userUp: false, scrollbarDrag: false }), false);

  // Post-settle streaming writes advance floorTop cleanly instead of sticking at 0.
  settled = recordFollowWrite(settled, { now: 1230, beforeTop: 4400, graceMs: 120 });
  assert.equal(settled.floorTop, 4400);
  assert.equal(isFollowBurstActive(settled, { now: 1240, scrollTop: 4400, userUp: false, scrollbarDrag: false }), true);
  assert.equal(isFollowBurstActive(settled, { now: 1240, scrollTop: 40, userUp: false, scrollbarDrag: false }), false);

  // clearFollowBurst disables protection completely.
  const cleared = clearFollowBurst(burst);
  assert.equal(isFollowBurstActive(cleared, { now: 1020, scrollTop: 4200, userUp: false, scrollbarDrag: false }), false);
});

test('R3: only the decaying wheel stream that was running when latest was pressed is ignored', () => {
  /** Feeds ticks 16ms apart from `at`; returns the state and which ticks were ignored. */
  const feed = (state, at, deltas) => {
    const ignored = [];
    for (const deltaY of deltas) {
      const step = trackJumpInertia(state, { at, deltaY });
      state = step.state;
      ignored.push(step.ignored);
      at += 16;
    }
    return { state, at, ignored };
  };
  const before = feed(createJumpInertiaState(), 1000, [-90, -84, -78]);
  assert.deepEqual(before.ignored, [false, false, false]);
  const armed = armJumpInertia(before.state, before.at);

  // Large ticks, whole-pixel plateaus and the 1px tail are all the same old stream.
  const decay = Array.from({ length: 60 }, (_, index) => -Math.max(1, Math.round(72 * 0.95 ** index)));
  const tail = feed(armed, before.at, decay);
  assert.ok(tail.ignored.every(Boolean));
  assert.equal(isJumpInertiaActive(tail.state, tail.at), true);

  // A pause, a speed-up, a turn or a steady drive is a new gesture.
  assert.deepEqual(feed(armed, before.at + 200, [-4]).ignored, [false]);
  assert.deepEqual(feed(armed, before.at, [-60, -50, -90, -80]).ignored, [true, true, false, false]);
  assert.deepEqual(feed(armed, before.at, [-60, 5, -4]).ignored, [true, false, false]);
  assert.equal(feed(armed, before.at, Array(8).fill(-60)).ignored.at(-1), false);
  // Never for longer than the limit, however smoothly it goes on.
  assert.equal(feed(armed, before.at, Array(140).fill(-2)).ignored.at(-1), false);

  // Nothing upward was running: the first tick after the press already counts.
  assert.deepEqual(feed(armJumpInertia(createJumpInertiaState(), 2000), 2010, [-4]).ignored, [false]);
  const down = feed(createJumpInertiaState(), 1000, [40, 30]);
  assert.deepEqual(feed(armJumpInertia(down.state, down.at), down.at, [-4]).ignored, [false]);
  // A key, a touch or the scrollbar ends it from outside.
  assert.deepEqual(feed(releaseJumpInertia(armed), before.at, [-60]).ignored, [false]);
});

test('R2: content that shrinks up to the reader does not resume follow; a pane that grows over the rest does', () => {
  const base = { following: false, followHold: false, clientHeight: 500, prevClientHeight: 500, userUp: false, userDown: false, scrollbarDrag: false };
  const shrunk = { ...base, scrollTop: 700, scrollHeight: 1200, prevTop: 900, prevHeight: 2000 };
  assert.deepEqual(evaluateScrollFollowTransition(shrunk), { atBottom: false, snapToBottom: false, clearFollowHold: false });
  assert.equal(evaluateScrollFollowTransition({ ...shrunk, userDown: true }).atBottom, true);
  const grown = { ...base, scrollTop: 900, scrollHeight: 1500, prevTop: 900, prevHeight: 1500, clientHeight: 600 };
  assert.equal(evaluateScrollFollowTransition(grown).atBottom, true);
  assert.equal(evaluateScrollFollowTransition({ ...grown, followHold: true }).atBottom, false);
});

test('R1: growth above the reader is not output at the end, output that came with it still is', () => {
  assert.equal(heightAfterShift(2000, 3500, 1500), 3500);
  assert.equal(heightAfterShift(2000, 3800, 1500), 3500, 'the other 300px are at the end');
  assert.equal(heightAfterShift(3500, 3500, 1500), 3500, 'a height already seen is not counted twice');
  assert.equal(heightAfterShift(2000, 1600, -400), 1600);
  assert.equal(heightAfterShift(1600, 1600, -400), 1600);

  const scrolled = { following: false, followHold: false, clientHeight: 500, prevClientHeight: 500, userUp: false, userDown: true, scrollbarDrag: false };
  const left = { atBottom: false, snapToBottom: false, clearFollowHold: false };
  // 840px from the end, a row above grew by 1500 and the view moved with it.
  assert.deepEqual(evaluateScrollFollowTransition({ ...scrolled, scrollTop: 2160, prevTop: 2160, scrollHeight: 3500, prevHeight: heightAfterShift(2000, 3500, 1500) }), left);
  // At the old end while 300px were streamed in the same frame: follow comes back.
  assert.equal(evaluateScrollFollowTransition({ ...scrolled, scrollTop: 3000, prevTop: 3000, scrollHeight: 3800, prevHeight: heightAfterShift(2000, 3800, 1500) }).snapToBottom, true);
});

test('R7: evaluateConvergenceStep settles cleanly at bottom during continuous streaming without timing out', () => {
  // While streaming adds 40px every frame but scrollToBottomNow keeps distance <= 2 and last row mounted:
  let stable = 0;
  for (let frame = 1; frame <= 3; frame += 1) {
    const step = evaluateConvergenceStep({
      distance: 0,
      lastRowMounted: true,
      heightDelta: 40,
      stableFrames: stable,
      totalFrames: frame,
      streaming: true,
    });
    stable = step.nextStable;
    assert.equal(step.done, frame === 3);
  }

  // If the last row is not mounted yet, keep converging instead of settling prematurely.
  const waitingRow = evaluateConvergenceStep({
    distance: 0,
    lastRowMounted: false,
    heightDelta: 0,
    stableFrames: 2,
    totalFrames: 4,
    streaming: true,
  });
  assert.deepEqual(waitingRow, { done: false, nextStable: 0 });
});

test('R7: useStickyScroll & AcpConversation.module.css guard zero-height restores, use clean z-index tokens, and keep tabular-nums on jump pill', () => {
  const scrollSrc = read('src/features/sessions/acp/useStickyScroll.ts');
  assert.match(scrollSrc, /clientHeight <= 0/);
  assert.match(scrollSrc, /new ResizeObserver/);

  const convCss = read('src/features/sessions/AcpConversation.module.css');
  assert.match(convCss, /\.floatDock\s*\{[^}]*z-index:\s*var\(--z-acp-sticky/);
  assert.match(convCss, /\.bottomDock\s*\{[^}]*z-index:\s*var\(--z-acp-composer/);

  const acpCss = read('src/features/sessions/acp/acp.module.css');
  assert.match(acpCss, /\.jumpLatest\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
});

/* ---------- R14: Unified subagent outcome copy & desktop completed-subagent folding ---------- */

test('R14: resolveSubagentOutcome unifies completed/idle copy and preserves running/action/failed/cancelled semantics', () => {
  assert.equal(resolveSubagentOutcome({ state: 'completed', stopReason: 'end_turn', summary: null }, false), 'done');
  assert.equal(resolveSubagentOutcome({ state: 'idle', stopReason: null, summary: null }, false), 'done');
  assert.equal(subagentOutcomeLabelKey('done', 'idle'), 'sessions.acpSubagentDone');
  assert.equal(resolveSubagentOutcome({ state: 'idle', stopReason: 'cancelled', summary: null }, false), 'cancelled');
  assert.equal(subagentOutcomeLabelKey('cancelled', 'idle'), 'sessions.acpSubagentCancelled');
  assert.equal(resolveSubagentOutcome({ state: 'cancelled', stopReason: null, summary: null }, false), 'cancelled');
  assert.equal(resolveSubagentOutcome({ state: 'failed', stopReason: null, summary: null }, false), 'failed');
  assert.equal(resolveSubagentOutcome({ state: 'running', stopReason: null, summary: null }, true), 'running');
  assert.equal(resolveSubagentOutcome({ state: 'requires_action', stopReason: null, summary: null }, true), 'action');
  assert.equal(resolveSubagentOutcome({ state: null, stopReason: null, summary: null }, true), 'running');
  assert.equal(resolveSubagentOutcome({ state: 'idle', stopReason: 'timeout', summary: null }, false), 'idle');
  assert.equal(abnormalStopReasonKey('timeout'), 'sessions.acpSubagentStopLimit');
  assert.equal(abnormalStopReasonKey('end_turn'), null);
});

test('R14: foldCompletedSubagents folds all-done subagents into AcpProcess on desktop while keeping mobile default false untouched', () => {
  const runningTimeline = [
    user('u1', 'Audit auth flow'),
    tool('t1', { toolKind: 'search' }),
    sessionMsg('d1', 'Explore src/auth', { sender: 'main', recipient: 'child-1' }),
    subagent('sub:1', 'child-1', { title: 'Auth explorer', state: 'completed', stopReason: 'end_turn' }),
    tool('ct1', { subagent: 'child-1', toolKind: 'read' }),
    sessionMsg('d2', 'Verify tests', { sender: 'main', recipient: 'child-2' }),
    subagent('sub:2', 'child-2', { title: 'Test auditor', state: 'running', stopReason: null }),
    agent('reply-1', 'Working on it.'),
  ];

  // While any parallel member is still running, desktop mode keeps the entire subagentGroup on main canvas.
  const desktopRunning = buildSegments(runningTimeline, { turnOpen: true, unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(desktopRunning.map((s) => s.kind), ['item', 'process', 'subagentGroup', 'item']);

  // Once all members finish normally (`completed` + `idle`), desktop folds them into AcpProcess,
  // while default (`foldCompletedSubagents: false`) preserves mobile standalone subagentGroup!
  const doneTimeline = runningTimeline.map((item) => (
    item.id === 'sub:2' ? { ...item, state: 'idle', stopReason: null } : item
  ));
  const mobileDefault = buildSegments(doneTimeline, { turnOpen: false, unifiedProcess: true });
  assert.deepEqual(mobileDefault.map((s) => s.kind), ['item', 'process', 'subagentGroup', 'item']);

  const desktopFolded = buildSegments(doneTimeline, { turnOpen: false, unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(desktopFolded.map((s) => s.kind), ['item', 'process', 'item']);
  const proc = desktopFolded[1];
  assert.equal(proc.summary.subagents, 2);
  const rich = processRichEntries(proc);
  assert.deepEqual(
    rich.map((entry) => (entry.kind === 'subagent' ? `subagent:${entry.id}` : entry.id)),
    ['t1', 'subagent:sub:1', 'subagent:sub:2'],
  );

  // Inspector & find-in-conversation still see every folded subagent and its child/dispatch items.
  const flat = flattenSubagentSegments(desktopFolded);
  assert.deepEqual(flat.map((s) => s.id), ['sub:1', 'sub:2']);
  const byItem = groupIdByItem(desktopFolded);
  assert.equal(byItem.get('sub:1'), proc.id);
  assert.equal(byItem.get('ct1'), proc.id);
  assert.equal(byItem.get('d1'), proc.id);
  assert.equal(byItem.get('sub:2'), proc.id);

  // Incremental createSegmentBuilder matches buildSegments across false -> true toggles.
  const builder = createSegmentBuilder();
  assert.deepEqual(builder(doneTimeline, { turnOpen: false, unifiedProcess: true }), mobileDefault);
  assert.deepEqual(builder(doneTimeline, { turnOpen: false, unifiedProcess: true, foldCompletedSubagents: true }), desktopFolded);

  // A turn with ONLY completed subagents (no other tools) still creates a compact AcpProcess.
  const subagentOnlyTimeline = [
    user('u2', 'Check status', 'turn-2'),
    subagent('sub:solo', 'child-solo', { title: 'Solo checker', state: 'completed', stopReason: 'end_turn', turnId: 'turn-2' }),
    agent('reply-2', 'All clear.', 'turn-2'),
  ];
  const soloFolded = buildSegments(subagentOnlyTimeline, { turnOpen: false, unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(soloFolded.map((s) => s.kind), ['item', 'process', 'item']);
  assert.equal(soloFolded[1].summary.subagents, 1);

  // Any failed, cancelled, or pending-blocking-card subagent stays visibly outside AcpProcess.
  const failedTimeline = doneTimeline.map((item) => (
    item.id === 'sub:2' ? { ...item, state: 'failed', stopReason: 'failed' } : item
  ));
  const desktopFailed = buildSegments(failedTimeline, { turnOpen: false, unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(desktopFailed.map((s) => s.kind), ['item', 'process', 'subagentGroup', 'item']);

  const cancelledTimeline = doneTimeline.map((item) => (
    item.id === 'sub:2' ? { ...item, state: 'cancelled', stopReason: 'cancelled' } : item
  ));
  const desktopCancelled = buildSegments(cancelledTimeline, { turnOpen: false, unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(desktopCancelled.map((s) => s.kind), ['item', 'process', 'subagentGroup', 'item']);

  const blockedTimeline = [
    user('u3', 'Needs approval', 'turn-3'),
    subagent('sub:blk', 'child-blk', { title: 'Blocked worker', state: 'completed', turnId: 'turn-3' }),
    tool('blk-perm', { subagent: 'child-blk', turnId: 'turn-3', status: 'pending', permission: { requestId: 'req-blk', turnId: 'turn-3', options: [] } }),
  ];
  const desktopBlocked = buildSegments(blockedTimeline, { turnOpen: false, pending: ['req-blk'], unifiedProcess: true, foldCompletedSubagents: true });
  assert.deepEqual(desktopBlocked.map((s) => s.kind), ['item', 'subagent']);

  // AcpTimeline enables foldCompletedSubagents: true on desktop.
  const timelineSrc = read('src/features/sessions/acp/AcpTimeline.tsx');
  assert.match(timelineSrc, /foldCompletedSubagents:\s*true/);
});

test('in-directory host access writes fold into AcpProcess and aggregate diffs while outside accesses stay standalone', () => {
  const insideWrite = (id, path, newText, turnId = 'turn-1') => ({
    kind: 'access',
    id,
    accessKind: 'write',
    path,
    detail: null,
    decision: 'inside',
    requestId: null,
    diff: { path, oldText: 'old\n', newText, truncated: false, previousOmitted: false },
    turnId,
    subagent: null,
    userPath: null,
  });
  const outsideAccess = {
    kind: 'access',
    id: 'acc-outside',
    accessKind: 'read',
    path: '/etc/hosts',
    detail: null,
    decision: 'allowed_once',
    requestId: null,
    diff: null,
    turnId: 'turn-1',
    subagent: null,
    userPath: null,
  };

  // 1. Multiple in-directory writes fold into ONE process segment even without separate tool calls.
  const soloWrites = [
    user('u1', 'Fix receiver page', 'turn-1'),
    insideWrite('acc-1', 'lib/casting/relay/relay_receiver_page.dart', 'old\nline1\n'),
    insideWrite('acc-2', 'lib/casting/relay/relay_receiver_page.dart', 'old\nline1\nline2\n'),
    insideWrite('acc-3', 'lib/app/app.dart', 'old\napp1\n'),
    outsideAccess,
    agent('m1', 'Done.', 'turn-1'),
  ];
  const segments = buildSegments(soloWrites, { turnOpen: false, unifiedProcess: true });
  assert.deepEqual(segments.map((s) => s.kind), ['item', 'process', 'item', 'item']);
  assert.equal(segments[1].kind, 'process');
  assert.deepEqual(processRichEntries(segments[1]).map((e) => e.id), ['acc-1', 'acc-2', 'acc-3']);
  assert.equal(segments[1].summary.steps, 3);
  assert.equal(segments[1].summary.files, 2);
  assert.equal(segments[2].item.id, 'acc-outside');

  // Incremental builder matches full buildSegments.
  const builder = createSegmentBuilder();
  assert.deepEqual(builder(soloWrites, { turnOpen: false, unifiedProcess: true }), segments);

  // Changed files extractor aggregates repeated host writes per distinct file.
  const changed = extractChangedFiles(processRichEntries(segments[1]));
  assert.equal(changed.length, 2);
  assert.equal(changed[0].path, 'lib/casting/relay/relay_receiver_page.dart');
  assert.equal(changed[0].count, 2);
  assert.equal(changed[0].diffs.length, 2);
  assert.equal(changed[1].path, 'lib/app/app.dart');
  assert.equal(changed[1].count, 1);

  // groupIdByItem maps folded inside-access entries to their process segment for Find / locate.
  const groupMap = groupIdByItem(segments);
  assert.equal(groupMap.get('acc-2'), segments[1].id);
});

test('sticky-bottom scroll engine: upward intent unlocks immediately, unpinned streaming never steals scroll, downward arrival re-pins', () => {
  // 1. Pinned + upward user intent unlocks immediately.
  assert.deepEqual(
    reduceStickyScroll({
      pinned: true,
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      prevScrollTop: 1200,
      prevScrollHeight: 2000,
      userUpIntent: true,
      userDownIntent: false,
      programmatic: false,
    }),
    { pinned: false, distanceFromBottom: 0 },
  );

  // 2. Unpinned + streaming content growth stays unpinned (never jumps back to bottom).
  assert.deepEqual(
    reduceStickyScroll({
      pinned: false,
      scrollTop: 400,
      scrollHeight: 2800,
      clientHeight: 800,
      prevScrollTop: 400,
      prevScrollHeight: 2000,
      userUpIntent: false,
      userDownIntent: false,
      programmatic: false,
    }),
    { pinned: false, distanceFromBottom: 1600 },
  );

  // 3. Unpinned + process collapse shrinks height so distance is small without downward scroll -> stays unpinned unless content fits.
  assert.deepEqual(
    reduceStickyScroll({
      pinned: false,
      scrollTop: 980,
      scrollHeight: 1800,
      clientHeight: 800,
      prevScrollTop: 980,
      prevScrollHeight: 2400,
      userUpIntent: false,
      userDownIntent: false,
      programmatic: false,
    }),
    { pinned: false, distanceFromBottom: 20 },
  );

  // 4. Unpinned + user scrolls down within STICKY_BOTTOM_SLACK -> re-pins cleanly.
  assert.deepEqual(
    reduceStickyScroll({
      pinned: false,
      scrollTop: 1200 - STICKY_BOTTOM_SLACK + 4,
      scrollHeight: 2000,
      clientHeight: 800,
      prevScrollTop: 1100,
      prevScrollHeight: 2000,
      userUpIntent: false,
      userDownIntent: true,
      programmatic: false,
    }),
    { pinned: true, distanceFromBottom: STICKY_BOTTOM_SLACK - 4 },
  );

  // 5. Pinned + programmatic bottom write stays pinned even if scrollTop lags slightly behind growth.
  assert.deepEqual(
    reduceStickyScroll({
      pinned: true,
      scrollTop: 1000,
      scrollHeight: 2200,
      clientHeight: 800,
      prevScrollTop: 1200,
      prevScrollHeight: 2000,
      userUpIntent: false,
      userDownIntent: false,
      programmatic: true,
    }),
    { pinned: true, distanceFromBottom: 400 },
  );

  // 6. AcpTimeline uses useStickyScroll and native overflow-anchor: auto.
  const timelineSrc = read('src/features/sessions/acp/AcpTimeline.tsx');
  const acpCss = read('src/features/sessions/acp/acp.module.css');
  assert.match(timelineSrc, /useStickyScroll\(/);
  assert.doesNotMatch(timelineSrc, /@tanstack\/react-virtual/);
  assert.match(acpCss, /overflow-anchor:\s*auto/);
});
