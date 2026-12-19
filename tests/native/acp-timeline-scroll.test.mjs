import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildSegments,
  createSegmentBuilder,
  groupIdByItem,
  processRichEntries,
  subagentHasPendingBlockingCard,
  subagentIsLive,
} from '../../src/features/sessions/acp/timelineModel.ts';
import {
  beginFollowBurst,
  clearFollowBurst,
  createFollowBurstState,
  evaluateConvergenceStep,
  evaluateScrollFollowTransition,
  isFollowBurstActive,
  recordFollowWrite,
  settleFollowBurst,
  shouldIgnoreJumpInertia,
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

/* ---------- R5: Mainline clarity, dispatch + subagent merging & unified process folding ---------- */

test('R5/R15: completed subagents fold into unified process while live running subagents stay directly visible outside it', () => {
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
    ['item', 'process', 'subagent', 'item'],
    'completed subagent folds into process while running subagent stays directly visible outside AcpProcess',
  );
  assert.equal(segments[0].item.id, 'u1');
  assert.equal(segments[2].id, 'sub:01a27e63');
  assert.equal(segments[2].dispatch?.id, 'd2');
  assert.equal(segments[3].item.id, 'reply-1');

  const proc = segments[1];
  assert.equal(proc.summary.subagents, 1);
  const rich = processRichEntries(proc);
  assert.deepEqual(
    rich.map((entry) => (entry.kind === 'subagent' ? `subagent:${entry.id}` : entry.id)),
    ['th1', 't1', 'subagent:sub:27', 'cmp-1'],
  );

  const firstSub = rich[2];
  assert.equal(firstSub.kind, 'subagent');
  assert.equal(firstSub.dispatch?.id, 'd1');
  assert.match(firstSub.dispatch?.summary ?? '', /Explore src\/auth/);
  assert.deepEqual(firstSub.children.map((c) => c.id), ['ct1']);

  // groupIdByItem maps folded subagents to the process, and live subagents' dispatch to the live subagent segment.
  const byItem = groupIdByItem(segments);
  assert.equal(byItem.get('sub:27'), proc.id);
  assert.equal(byItem.get('d1'), proc.id);
  assert.equal(byItem.get('ct1'), proc.id);
  assert.equal(byItem.get('d2'), 'sub:01a27e63');
  assert.equal(byItem.get('cmp-1'), proc.id);

  // createSegmentBuilder stays identical to buildSegments under unifiedProcess: true.
  const builder = createSegmentBuilder();
  assert.deepEqual(builder(timeline, { turnOpen: true, unifiedProcess: true }), segments);

  // Once the running subagent finishes (`idle`) in an ended round, BOTH subagents fold smoothly into AcpProcess.
  const finishedTimeline = timeline.map((item) => (
    item.id === 'sub:01a27e63' ? { ...item, state: 'idle', stopReason: 'end_turn' } : item
  ));
  const settledSegments = buildSegments(finishedTimeline, { turnOpen: false, unifiedProcess: true });
  assert.deepEqual(settledSegments.map((s) => s.kind), ['item', 'process', 'item']);
  assert.equal(settledSegments[1].summary.subagents, 2);
  assert.deepEqual(
    processRichEntries(settledSegments[1]).map((entry) => (entry.kind === 'subagent' ? `subagent:${entry.id}` : entry.id)),
    ['th1', 't1', 'subagent:sub:27', 'subagent:sub:01a27e63', 'cmp-1'],
  );
  assert.deepEqual(builder(finishedTimeline, { turnOpen: false, unifiedProcess: true }), settledSegments);
});

test('R15: freshly announced subagent with state=null stays visible during open round and folds once round ends', () => {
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
  assert.ok(openSegs.some((s) => s.kind === 'subagent' && s.id === 'sub:new'), 'state=null in open round must stay outside AcpProcess');

  const closedSegs = buildSegments(timeline, { turnOpen: false, unifiedProcess: true });
  assert.equal(closedSegs.some((s) => s.kind === 'subagent'), false, 'state=null in ended round folds into AcpProcess');
  const proc = closedSegs.find((s) => s.kind === 'process');
  assert.equal(proc?.summary.subagents, 1);
});

test('R5/R15: subagents with pending blocking approval/question cards or requires_action stay visible outside collapsed process', () => {
  const pendingTool = tool('sub-ask', {
    subagent: 'child-block',
    status: 'pending',
    permission: { requestId: 'req-sub-1', turnId: 'turn-1', options: [] },
  });
  const timeline = [
    user('u1', 'Run migration'),
    tool('t1', { toolKind: 'read' }),
    sessionMsg('d-block', 'Execute migration script', { sender: 'main', recipient: 'child-block' }),
    subagent('sub:block', 'child-block', { state: 'requires_action', title: 'Migration runner' }),
    pendingTool,
    tool('t2', { toolKind: 'search' }),
  ];

  assert.equal(subagentHasPendingBlockingCard([pendingTool], new Set(['req-sub-1'])), true);
  assert.equal(subagentHasPendingBlockingCard([pendingTool], new Set()), false);

  const blockedSegments = buildSegments(timeline, {
    turnOpen: true,
    pending: ['req-sub-1'],
    unifiedProcess: true,
  });
  const topSubagent = blockedSegments.find((segment) => segment.kind === 'subagent');
  assert.ok(topSubagent, 'blocking subagent must remain top-level outside the folded process');
  assert.equal(topSubagent.id, 'sub:block');
  assert.equal(topSubagent.dispatch?.id, 'd-block');

  // Once the approval is answered AND the subagent settles to idle, it folds cleanly into the turn process.
  const settledTimeline = timeline.map((item) => (
    item.id === 'sub:block' ? { ...item, state: 'idle', stopReason: 'end_turn' } : item
  ));
  const resolvedSegments = buildSegments(settledTimeline, {
    turnOpen: true,
    pending: [],
    unifiedProcess: true,
  });
  assert.equal(resolvedSegments.some((segment) => segment.kind === 'subagent'), false);
  const proc = resolvedSegments.find((segment) => segment.kind === 'process');
  assert.ok(proc);
  assert.equal(proc.summary.subagents, 1);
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

test('R5: source contracts remove route chips and normal end_turn noise, and collapse running processes by default', () => {
  const msgSrc = read('src/features/sessions/acp/AcpMessage.tsx');
  assert.doesNotMatch(msgSrc, /structuredRoute|data-acp-message-route|AcpSessionIdChip/);

  const subSrc = read('src/features/sessions/acp/AcpSubagentCard.tsx');
  assert.doesNotMatch(subSrc, /sessions\.acpSubagentStopped/);
  assert.match(subSrc, /NORMAL_STOP_REASONS/);
  assert.match(subSrc, /acpSubagentStopCancelled/);

  const procSrc = read('src/features/sessions/acp/AcpProcess.tsx');
  assert.match(procSrc, /choice \?\? \(detail \|\| hasLiveBlockingCard \|\| interrupted\)/);
  assert.doesNotMatch(procSrc, /processPulse/);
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
  const subA = rich.find((entry) => entry.kind === 'subagent' && entry.id === 'sub:A');
  const subB = rich.find((entry) => entry.kind === 'subagent' && entry.id === 'sub:B');
  assert.ok(subA && subA.kind === 'subagent');
  assert.ok(subB && subB.kind === 'subagent');
  assert.equal(subA.dispatch?.id, 'dA');
  assert.equal(subB.dispatch, undefined, 'subagent B must NOT absorb subagent A report or mismatched-recipient message');
  // Both unmatched session messages remain preserved inside the process rather than dropped or misassigned.
  assert.ok(rich.some((entry) => entry.kind === 'message' && entry.id === 'reportA'));
  assert.ok(rich.some((entry) => entry.kind === 'message' && entry.id === 'otherMsg'));

  // Legitimate fallback still works for unaddressed dispatches and temporary projected subagent IDs.
  const fallbackTimeline = [
    user('u2', 'Delegate'),
    sessionMsg('d-anon', 'Inspect config', { sender: null, recipient: null }),
    subagent('sub:anon', 'sub-real', { title: 'Inspector' }),
    sessionMsg('d-self', 'Inspect logs', { sender: '27', recipient: '27' }),
    subagent('sub:proj', 'subagent:call-9', { title: 'Log reader', referenceSessionId: null }),
  ];
  const fallbackSegments = buildSegments(fallbackTimeline, { turnOpen: false, unifiedProcess: true });
  const fallbackRich = processRichEntries(fallbackSegments.find((s) => s.kind === 'process'));
  const anonSub = fallbackRich.find((e) => e.kind === 'subagent' && e.id === 'sub:anon');
  const projSub = fallbackRich.find((e) => e.kind === 'subagent' && e.id === 'sub:proj');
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

test('R7: residual trackpad inertia after jumpToLatest is ignored within 300ms (< 12px) while real upward scrolls win', () => {
  const burst = beginFollowBurst(createFollowBurstState(), {
    now: 2000,
    currentTop: 600,
    durationMs: 700,
    settling: true,
    isJumpGesture: true,
  });
  assert.equal(shouldIgnoreJumpInertia(burst, { now: 2080, deltaY: -6 }), true);
  assert.equal(shouldIgnoreJumpInertia(burst, { now: 2250, deltaY: -11 }), true);
  assert.equal(shouldIgnoreJumpInertia(burst, { now: 2080, deltaY: -14 }), false, 'deliberate upward scroll breaks out');
  assert.equal(shouldIgnoreJumpInertia(burst, { now: 2350, deltaY: -4 }), false, 'past 300ms grace window');
  assert.equal(shouldIgnoreJumpInertia(burst, { now: 2080, deltaY: 5 }), false, 'downward scroll is never inertia');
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

test('R7: AcpTimeline & AcpConversation.module.css guard zero-rect, measure initial DOM height, deduplicate jump clicks, and lift floatDock', () => {
  const timelineSrc = read('src/features/sessions/acp/AcpTimeline.tsx');
  assert.match(timelineSrc, /rect\.height <= 0 \|\| rect\.width <= 0/);
  assert.match(timelineSrc, /if \(element\.isConnected\)[\s\S]*?getBoundingClientRect\(\)\.height/);
  assert.match(timelineSrc, /lastJumpPointerAtRef/);
  assert.doesNotMatch(timelineSrc, /onMouseDown=\{\(event\) => \{\s*if \(event\.button !== 0\) return;\s*event\.preventDefault\(\);\s*if \(!followRef\.current\) jumpToLatest\(\);/);

  const convCss = read('src/features/sessions/AcpConversation.module.css');
  assert.match(convCss, /\.floatDock\s*\{[^}]*z-index:\s*5;/);
  assert.match(convCss, /\.bottomDock\s*\{[^}]*z-index:\s*4;/);

  const acpCss = read('src/features/sessions/acp/acp.module.css');
  assert.match(acpCss, /\.jumpLatest\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
});
