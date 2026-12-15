import test from 'node:test';
import assert from 'node:assert/strict';

import {
  acpRunPhase,
  activeCompaction,
  computeFoldAnchorScrollTop,
  evaluateScrollFollowTransition,
} from '../../src/features/sessions/acp/acpView.ts';

const compactionItem = (id, status = 'running', extra = {}) => ({
  kind: 'compaction',
  id,
  compactionId: id,
  status,
  summary: '',
  truncated: false,
  progress: null,
  turnId: 'turn-1',
  subagent: null,
  ...extra,
});

test('R5: activeCompaction and acpRunPhase surface running main-session compaction without mutating normal phases', () => {
  const idle = acpRunPhase({ state: 'ready', pending: [], timeline: [] });
  assert.deepEqual(idle, {
    phase: 'idle',
    labelKey: 'sessions.stateIdle',
    action: 'send',
    waitingFor: null,
    asksQuestion: false,
  });
  assert.equal('compaction' in idle, false);

  const runningCompaction = compactionItem('c1', 'running', { progress: 1200 });
  const duringRun = acpRunPhase({
    state: 'running',
    pending: [],
    timeline: [runningCompaction],
  });
  assert.equal(duringRun.phase, 'output');
  assert.equal(duringRun.labelKey, 'sessions.acpCompactionRunning');
  assert.equal(duringRun.compaction?.compactionId, 'c1');
  assert.equal(duringRun.compaction?.progress, 1200);

  // Ready state with an active auto-compaction still surfaces compaction for Layer-2 status.
  const duringReady = acpRunPhase({
    state: 'ready',
    pending: [],
    timeline: [runningCompaction],
  });
  assert.equal(duringReady.phase, 'idle');
  assert.equal(duringReady.labelKey, 'sessions.acpCompactionRunning');
  assert.equal(duringReady.compaction?.id, 'c1');

  // Subagent compactions, terminal compactions, and closed/failed sessions do not trigger root compaction status.
  assert.equal(
    activeCompaction({ state: 'running', timeline: [compactionItem('c-sub', 'running', { subagent: 'child-1' })] }),
    null,
  );
  assert.equal(
    activeCompaction({ state: 'running', timeline: [compactionItem('c-done', 'completed')] }),
    null,
  );
  assert.equal(
    activeCompaction({ state: 'running', timeline: [compactionItem('c-fail', 'failed')] }),
    null,
  );
  assert.equal(
    activeCompaction({ state: 'closed', timeline: [runningCompaction] }),
    null,
  );
  assert.equal(
    activeCompaction({ state: 'failed', timeline: [runningCompaction] }),
    null,
  );
});

test('R4: evaluateScrollFollowTransition stays pinned during rapid streaming growth while respecting user upward scroll', () => {
  // Streaming appends 120px in one frame while already following: stays pinned and snaps.
  const streamBurst = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 1500,
    scrollHeight: 2120,
    clientHeight: 500,
    prevTop: 1500,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: false,
    userDown: false,
    scrollbarDrag: false,
  });
  assert.deepEqual(streamBurst, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  // User explicitly wheels upward during streaming: exits follow and never snaps back.
  const userScrollUp = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 1380,
    scrollHeight: 2120,
    clientHeight: 500,
    prevTop: 1500,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: true,
    userDown: false,
    scrollbarDrag: false,
  });
  assert.deepEqual(userScrollUp, { atBottom: false, snapToBottom: false, clearFollowHold: false });

  // User is scrolled up and scrolls down to the previous bottom while streaming adds 90px in the same frame:
  // reliably re-locks to bottom and snaps synchronously.
  const reachBottomUnderStreaming = evaluateScrollFollowTransition({
    following: false,
    followHold: true,
    scrollTop: 1500,
    scrollHeight: 2090,
    clientHeight: 500,
    prevTop: 1200,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: false,
    userDown: true,
    scrollbarDrag: false,
  });
  assert.deepEqual(reachBottomUnderStreaming, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  // User scrolls down in the middle of history while a huge streaming burst arrives:
  // did NOT reach the previous bottom, so must NOT hijack the reader's position.
  const midHistoryScrollDuringBurst = evaluateScrollFollowTransition({
    following: false,
    followHold: false,
    scrollTop: 1100,
    scrollHeight: 2500,
    clientHeight: 500,
    prevTop: 900,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: false,
    userDown: true,
    scrollbarDrag: false,
  });
  assert.deepEqual(midHistoryScrollDuringBurst, { atBottom: false, snapToBottom: false, clearFollowHold: false });

  // Even within the 400ms userUp window, actively scrolling downward back to the bottom re-locks cleanly.
  const quickDownAfterUp = evaluateScrollFollowTransition({
    following: false,
    followHold: false,
    scrollTop: 1500,
    scrollHeight: 2040,
    clientHeight: 500,
    prevTop: 1200,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: true,
    userDown: false,
    scrollbarDrag: false,
  });
  assert.deepEqual(quickDownAfterUp, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  // When followHold is active (e.g. after expanding earlier steps) and no downward user scroll occurs,
  // staying within slack does not accidentally re-enable follow.
  const heldAtBottom = evaluateScrollFollowTransition({
    following: false,
    followHold: true,
    scrollTop: 1490,
    scrollHeight: 2000,
    clientHeight: 500,
    prevTop: 1490,
    prevHeight: 2000,
    prevClientHeight: 500,
    userUp: false,
    userDown: false,
    scrollbarDrag: false,
  });
  assert.deepEqual(heldAtBottom, { atBottom: false, snapToBottom: false, clearFollowHold: false });

  // While an explicit jump-to-latest is still converging (pinning=true), a queued/stale scroll event
  // reporting an older scrollTop must not disengage follow; it snaps back to bottom.
  const staleScrollDuringPin = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 500,
    scrollHeight: 2400,
    clientHeight: 500,
    prevTop: 1900,
    prevHeight: 2400,
    prevClientHeight: 500,
    userUp: false,
    userDown: true,
    scrollbarDrag: false,
    pinning: true,
  });
  assert.deepEqual(staleScrollDuringPin, { atBottom: true, snapToBottom: true, clearFollowHold: true });

  // Genuine user upward scroll still immediately breaks out even while pinning is active.
  const userUpDuringPin = evaluateScrollFollowTransition({
    following: true,
    followHold: false,
    scrollTop: 1400,
    scrollHeight: 2400,
    clientHeight: 500,
    prevTop: 1900,
    prevHeight: 2400,
    prevClientHeight: 500,
    userUp: true,
    userDown: false,
    scrollbarDrag: false,
    pinning: true,
  });
  assert.deepEqual(userUpDuringPin, { atBottom: false, snapToBottom: false, clearFollowHold: false });
});

test('R6: computeFoldAnchorScrollTop aligns collapsed header with 16px margin and clamps cleanly', () => {
  // Header scrolled 336px above viewport top (scrollerTop = 100, headTop = -236) at scrollTop = 1336:
  // should bring header to scrollerTop + 16 -> delta = -352 -> scrollTop = 984.
  assert.equal(
    computeFoldAnchorScrollTop({
      headTop: -236,
      scrollerTop: 100,
      scrollTop: 1336,
      scrollHeight: 1836,
      clientHeight: 500,
    }),
    984,
  );

  // Clamps at 0 when header is near the very top of the log.
  assert.equal(
    computeFoldAnchorScrollTop({
      headTop: 60,
      scrollerTop: 100,
      scrollTop: 20,
      scrollHeight: 1200,
      clientHeight: 500,
    }),
    0,
  );

  // Returns null when already positioned within 1px of target.
  assert.equal(
    computeFoldAnchorScrollTop({
      headTop: 116,
      scrollerTop: 100,
      scrollTop: 400,
      scrollHeight: 1200,
      clientHeight: 500,
    }),
    null,
  );
});
