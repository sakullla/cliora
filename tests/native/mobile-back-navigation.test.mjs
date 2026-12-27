import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BACK_PRIORITY,
  createBackNavigationController,
  isBackSentinelState,
} from '../../mobile-app/src/lib/backNavigation.ts';
import {
  computeEdgeSwipeThreshold,
  isEdgeSwipeStartPoint,
  shouldTriggerEdgeSwipe,
} from '../../mobile-app/src/hooks/useEdgeSwipeBack.ts';

function createMockHistoryWindow({
  href = 'http://127.0.0.1:1421/?session=acp-1#hash',
  asyncBack = false,
} = {}) {
  const stack = [{ state: null, url: href }];
  let index = 0;
  const listeners = new Set();
  const timers = new Map();
  let nextTimerId = 1;
  let pushCalls = 0;
  let backCalls = 0;
  const pendingAsyncBacks = [];

  const emitPopstate = () => {
    for (const fn of [...listeners]) {
      fn({ type: 'popstate', state: stack[index].state });
    }
  };

  const win = {
    location: {
      get href() {
        return stack[index].url;
      },
    },
    history: {
      get state() {
        return stack[index].state;
      },
      pushState(data, _unused, url) {
        pushCalls += 1;
        stack.splice(index + 1);
        stack.push({ state: data, url: url ? String(url) : stack[index].url });
        index = stack.length - 1;
      },
      back() {
        backCalls += 1;
        if (index === 0) return;
        const doPop = () => {
          if (index > 0) {
            index -= 1;
            emitPopstate();
          }
        };
        if (asyncBack) {
          pendingAsyncBacks.push(doPop);
        } else {
          doPop();
        }
      },
    },
    addEventListener(type, listener) {
      if (type === 'popstate') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') listeners.delete(listener);
    },
    setTimeout(cb, ms) {
      const id = nextTimerId++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    // Test helpers
    get stackLength() {
      return stack.length;
    },
    get index() {
      return index;
    },
    get pushCalls() {
      return pushCalls;
    },
    get backCalls() {
      return backCalls;
    },
    replaceStateExternal(state) {
      stack[index] = { ...stack[index], state };
    },
    simulateUserBack() {
      assert.ok(index > 0, 'expected browser history to be able to go back');
      index -= 1;
      emitPopstate();
    },
    flushAsyncBacks() {
      while (pendingAsyncBacks.length > 0) {
        const fn = pendingAsyncBacks.shift();
        fn();
      }
    },
    flushTimers() {
      for (const [id, entry] of [...timers.entries()]) {
        timers.delete(id);
        entry.cb();
      }
    },
  };

  return win;
}

test("mobile back navigation layer stack, sentinel history bridge, and edge swipe geometry", async () => {
  // back navigation resolves layers by priority and LIFO order
  (() => {
  const ctrl = createBackNavigationController();
  const log = [];

  const offTab = ctrl.register(BACK_PRIORITY.TAB, () => {
    log.push('tab');
    offTab();
  });
  const offSession = ctrl.register(
    BACK_PRIORITY.SESSION,
    () => {
      log.push('session');
      offSession();
    },
    { swipeBack: true },
  );
  const offSheet1 = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    log.push('sheet-1');
    offSheet1();
  });
  const offSheet2 = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    log.push('sheet-2');
    offSheet2();
  });
  const offQr = ctrl.register(BACK_PRIORITY.QR_SCANNER, () => {
    log.push('qr');
    offQr();
  });

  // Topmost is QR_SCANNER -> edge swipe disabled
  assert.equal(ctrl.canEdgeSwipeBack(), false);
  assert.equal(ctrl.dispatchBack('popstate'), true);
  assert.deepEqual(log, ['qr']);

  // Equal priority LIFO: sheet-2 closes before sheet-1
  assert.equal(ctrl.canEdgeSwipeBack(), false);
  assert.equal(ctrl.dispatchBack('popstate'), true);
  assert.equal(ctrl.dispatchBack('popstate'), true);
  assert.deepEqual(log, ['qr', 'sheet-2', 'sheet-1']);

  // Session layer allows edge swipe
  assert.equal(ctrl.canEdgeSwipeBack(), true);
  assert.equal(ctrl.dispatchBack('edge-swipe'), true);
  assert.deepEqual(log, ['qr', 'sheet-2', 'sheet-1', 'session']);

  // Tab layer does NOT allow edge swipe, only hardware/system back
  assert.equal(ctrl.canEdgeSwipeBack(), false);
  assert.equal(ctrl.dispatchBack('popstate'), true);
  assert.deepEqual(log, ['qr', 'sheet-2', 'sheet-1', 'session', 'tab']);

  assert.equal(ctrl.canHandleBack(), false);
  assert.equal(ctrl.dispatchBack('popstate'), false);
  })();

  // single-sentinel history bridge pushes once, steps through layers, and exits cleanly at root
  await (async() => {
  const win = createMockHistoryWindow({
    href: 'http://127.0.0.1:1421/?deep=1#keep',
  });
  const ctrl = createBackNavigationController();
  const detach = ctrl.attachHistoryBridge(win);

  assert.equal(win.pushCalls, 0);
  assert.equal(win.index, 0);

  const steps = [];
  const offTab = ctrl.register(BACK_PRIORITY.TAB, () => {
    steps.push('tab');
    offTab();
  });
  assert.equal(win.pushCalls, 1);
  assert.equal(win.index, 1);
  assert.equal(isBackSentinelState(win.history.state), true);
  assert.equal(win.location.href, 'http://127.0.0.1:1421/?deep=1#keep');

  // Registering more layers must NOT push additional sentinels
  const offSession = ctrl.register(
    BACK_PRIORITY.SESSION,
    () => {
      steps.push('session');
      offSession();
    },
    { swipeBack: true },
  );
  const offModal = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    steps.push('modal');
    offModal();
  });
  assert.equal(win.pushCalls, 1);
  assert.equal(win.index, 1);

  // Back #1 closes modal and immediately re-arms sentinel
  win.simulateUserBack();
  assert.deepEqual(steps, ['modal']);
  assert.equal(win.index, 1);
  assert.equal(isBackSentinelState(win.history.state), true);

  // Back #2 closes session and re-arms sentinel (tab still active)
  win.simulateUserBack();
  assert.deepEqual(steps, ['modal', 'session']);
  assert.equal(win.index, 1);
  assert.equal(isBackSentinelState(win.history.state), true);

  // Back #3 closes tab -> count is 0 -> sentinel is NOT re-armed -> WebView canGoBack() === false
  win.simulateUserBack();
  assert.deepEqual(steps, ['modal', 'session', 'tab']);
  assert.equal(win.index, 0);
  assert.equal(isBackSentinelState(win.history.state), false);
  assert.equal(ctrl.getSentinelState(), 'idle');

  detach();
  })();

  // non-dismissible handler returning false keeps sentinel armed on popstate
  (() => {
  const win = createMockHistoryWindow();
  const ctrl = createBackNavigationController();
  const detach = ctrl.attachHistoryBridge(win);

  let blockedAttempts = 0;
  const off = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    blockedAttempts += 1;
    return false;
  });

  assert.equal(win.index, 1);
  win.simulateUserBack();
  assert.equal(blockedAttempts, 1);
  assert.equal(win.index, 1);
  assert.equal(isBackSentinelState(win.history.state), true);

  win.simulateUserBack();
  assert.equal(blockedAttempts, 2);
  assert.equal(win.index, 1);

  off();
  detach();
  })();

  // UI-driven close pops sentinel with suppressed popstate and avoids churn on simultaneous swap
  await (async() => {
  const win = createMockHistoryWindow();
  const ctrl = createBackNavigationController();
  const detach = ctrl.attachHistoryBridge(win);

  let invoked = 0;
  const offA = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    invoked += 1;
  });
  assert.equal(win.pushCalls, 1);
  assert.equal(win.index, 1);

  // Simultaneous swap (e.g. closing host popover and opening PairingSheet in same commit)
  offA();
  const offB = ctrl.register(BACK_PRIORITY.MODAL_OVERLAY, () => {
    invoked += 1;
  });
  await Promise.resolve();
  assert.equal(win.backCalls, 0);
  assert.equal(win.pushCalls, 1);
  assert.equal(win.index, 1);

  // Closing the last UI layer pops sentinel once without triggering handlers
  offB();
  await Promise.resolve();
  assert.equal(win.backCalls, 1);
  assert.equal(win.index, 0);
  assert.equal(invoked, 0);
  assert.equal(ctrl.getSentinelState(), 'idle');

  detach();
  })();

  // async history.back() race re-arms sentinel cleanly if a new layer opens before popstate settles
  await (async() => {
  const win = createMockHistoryWindow({ asyncBack: true });
  const ctrl = createBackNavigationController();
  const detach = ctrl.attachHistoryBridge(win);

  let bClosed = 0;
  const offA = ctrl.register(BACK_PRIORITY.SESSION, () => {}, { swipeBack: true });
  assert.equal(win.index, 1);

  // Close A -> schedules async history.back()
  offA();
  await Promise.resolve();
  assert.equal(ctrl.getSentinelState(), 'popping');
  assert.equal(win.backCalls, 1);

  // Before async popstate lands, user opens B
  const offB = ctrl.register(BACK_PRIORITY.SESSION, () => {
    bClosed += 1;
    offB();
  });
  // Flush the in-flight async popstate from closing A
  win.flushAsyncBacks();
  // B must NOT have been closed by A's cleanup popstate, and sentinel must now be active for B!
  assert.equal(bClosed, 0);
  assert.equal(ctrl.getSentinelState(), 'active');
  assert.equal(win.index, 1);
  assert.equal(isBackSentinelState(win.history.state), true);

  // Now real user Back closes B
  win.simulateUserBack();
  assert.equal(bClosed, 1);
  assert.equal(win.index, 0);

  detach();
  })();

  // UI-driven close skips history.back() when history.state was externally replaced
  await (async() => {
  const win = createMockHistoryWindow();
  const ctrl = createBackNavigationController();
  const detach = ctrl.attachHistoryBridge(win);

  const off = ctrl.register(BACK_PRIORITY.SESSION, () => {});
  assert.equal(win.index, 1);
  win.replaceStateExternal({ custom: true });

  off();
  await Promise.resolve();
  assert.equal(win.backCalls, 0);
  assert.equal(ctrl.getSentinelState(), 'idle');

  detach();
  })();

  // edge swipe geometry helpers enforce start zone, threshold, and flick velocity
  (() => {
  assert.equal(isEdgeSwipeStartPoint(12, 200, 844), true);
  assert.equal(isEdgeSwipeStartPoint(34, 200, 844), false);
  assert.equal(isEdgeSwipeStartPoint(10, 20, 844), false); // top bar zone
  assert.equal(isEdgeSwipeStartPoint(10, 830, 844), false); // bottom system gesture bar

  assert.equal(computeEdgeSwipeThreshold(390), Math.min(96, 390 * 0.24));
  assert.equal(computeEdgeSwipeThreshold(500), 96);

  assert.equal(shouldTriggerEdgeSwipe(96, 0.1, 390), true);
  assert.equal(shouldTriggerEdgeSwipe(50, 0.7, 390), true);
  assert.equal(shouldTriggerEdgeSwipe(30, 0.9, 390), false);
  assert.equal(shouldTriggerEdgeSwipe(50, 0.2, 390), false);
  })();
});
