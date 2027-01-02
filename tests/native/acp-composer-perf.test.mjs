import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACP_DRAFT_DEBOUNCE_MS,
  ACP_DRAFT_MAX_CHARS,
  ACP_DRAFT_MAX_ENTRIES,
  ACP_DRAFT_STORAGE_KEY,
  ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY,
  clearAcpDraft,
  clearUnsavedAcpDraftAttachments,
  hasUnsavedAcpDraftAttachments,
  invalidateAcpDraftCache,
  markUnsavedAcpDraftAttachments,
  readAcpDraft,
  remapAcpDraft,
  scheduleIdleDraftFlush,
  writeAcpDraft,
} from '../../src/features/sessions/acp/acpDraftStorage.ts';
import {
  activeCompletionCaret,
  draftReferences,
  draftTokens,
  findFileReferences,
  findImageReferences,
  findTextBlockReferences,
  hasCompletionTrigger,
  mentionQuery,
  slashQuery,
} from '../../src/features/sessions/acp/composerModel.ts';

const root = new URL('../../', import.meta.url);
const readSrc = (rel) => readFileSync(new URL(rel, root), 'utf8');

function createMockWindow(initialStorage = {}) {
  const data = new Map(Object.entries(initialStorage));
  const counts = { getItem: 0, setItem: 0, removeItem: 0, getByKey: new Map() };
  const listeners = new Map();
  const localStorage = {
    getItem(key) {
      counts.getItem += 1;
      counts.getByKey.set(key, (counts.getByKey.get(key) ?? 0) + 1);
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      counts.setItem += 1;
      data.set(key, String(value));
    },
    removeItem(key) {
      counts.removeItem += 1;
      data.delete(key);
    },
  };
  const win = {
    localStorage,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchStorage(key) {
      for (const fn of listeners.get('storage') ?? []) {
        fn({ key });
      }
    },
  };
  return { win, data, counts };
}

test('acpDraftStorage caches reads/writes in memory, skips identical writes, and invalidates on cross-window storage events', () => {
  const prevWindow = globalThis.window;
  const { win, data, counts } = createMockWindow({
    [ACP_DRAFT_STORAGE_KEY]: JSON.stringify({ s1: 'existing draft', s2: 'another draft' }),
  });
  globalThis.window = win;
  invalidateAcpDraftCache();
  try {
    assert.equal(readAcpDraft('s1'), 'existing draft');
    assert.equal(counts.getItem, 1, 'initial read hydrates cache once from localStorage');

    // Repeated reads and writes must never re-read localStorage.getItem or JSON.parse again.
    for (let i = 0; i < 25; i += 1) {
      writeAcpDraft('s1', `typed character ${i}`);
      assert.equal(readAcpDraft('s1'), `typed character ${i}`);
    }
    assert.equal(counts.getItem, 1, 'repeated writes and reads stay in memory cache with 0 extra getItem calls');
    assert.equal(counts.setItem, 25);

    // Writing the exact same tail value is a no-op and avoids redundant JSON.stringify + setItem.
    writeAcpDraft('s1', 'typed character 24');
    assert.equal(counts.setItem, 25, 'identical tail value skips redundant setItem');

    // LRU cap and max character length are enforced.
    const huge = 'x'.repeat(ACP_DRAFT_MAX_CHARS + 500);
    writeAcpDraft('s-huge', huge);
    assert.equal(readAcpDraft('s-huge').length, ACP_DRAFT_MAX_CHARS);

    for (let i = 0; i < ACP_DRAFT_MAX_ENTRIES + 5; i += 1) {
      writeAcpDraft(`lru-${i}`, `draft ${i}`);
    }
    assert.equal(readAcpDraft('s2'), '', 'oldest entries are evicted past ACP_DRAFT_MAX_ENTRIES');
    assert.equal(readAcpDraft(`lru-${ACP_DRAFT_MAX_ENTRIES + 4}`), `draft ${ACP_DRAFT_MAX_ENTRIES + 4}`);

    // Remap and clear keep cache and backing storage aligned.
    remapAcpDraft(`lru-${ACP_DRAFT_MAX_ENTRIES + 4}`, 'remapped-session');
    assert.equal(readAcpDraft(`lru-${ACP_DRAFT_MAX_ENTRIES + 4}`), '');
    assert.equal(readAcpDraft('remapped-session'), `draft ${ACP_DRAFT_MAX_ENTRIES + 4}`);
    clearAcpDraft('remapped-session');
    assert.equal(readAcpDraft('remapped-session'), '');

    // Cross-window storage event invalidates cache and reloads external edits.
    data.set(ACP_DRAFT_STORAGE_KEY, JSON.stringify({ external: 'from another window' }));
    win.dispatchStorage(ACP_DRAFT_STORAGE_KEY);
    assert.equal(readAcpDraft('external'), 'from another window');
    assert.equal(counts.getByKey.get(ACP_DRAFT_STORAGE_KEY), 2, 'only one reload of drafts key after cross-window storage invalidation');

    // Unsaved attachments list also caches in memory and invalidates on storage event.
    assert.equal(hasUnsavedAcpDraftAttachments('s-att'), false);
    const unsavedGetsBefore = counts.getByKey.get(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY) ?? 0;
    markUnsavedAcpDraftAttachments('s-att');
    assert.equal(hasUnsavedAcpDraftAttachments('s-att'), true);
    clearUnsavedAcpDraftAttachments('s-att');
    assert.equal(hasUnsavedAcpDraftAttachments('s-att'), false);
    assert.equal(counts.getByKey.get(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY) ?? 0, unsavedGetsBefore, 'unsaved attachment reads/writes stay in cache');

    data.set(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY, JSON.stringify(['s-remote-att']));
    win.dispatchStorage(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY);
    assert.equal(hasUnsavedAcpDraftAttachments('s-remote-att'), true);
    assert.equal(counts.getByKey.get(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY) ?? 0, unsavedGetsBefore + 1);
  } finally {
    invalidateAcpDraftCache();
    globalThis.window = prevWindow;
  }
});

test('scheduleIdleDraftFlush debounces at 600ms, uses requestIdleCallback when available, and cancels cleanly', async () => {
  assert.equal(ACP_DRAFT_DEBOUNCE_MS, 600);
  const prevWindow = globalThis.window;

  // 1. With requestIdleCallback: coalesces rapid typing and cancels pending idle callback on cancel.
  let idleSeq = 0;
  const idleCallbacks = new Map();
  let cancelledIdleIds = [];
  globalThis.window = {
    requestIdleCallback(cb, options) {
      assert.equal(typeof options?.timeout, 'number');
      const id = ++idleSeq;
      idleCallbacks.set(id, cb);
      return id;
    },
    cancelIdleCallback(id) {
      cancelledIdleIds.push(id);
      idleCallbacks.delete(id);
    },
  };
  try {
    let flushCount = 0;
    let cancel = scheduleIdleDraftFlush(() => { flushCount += 1; }, 20);
    // Simulate rapid typing cancelling previous scheduled flush.
    cancel();
    cancel = scheduleIdleDraftFlush(() => { flushCount += 1; }, 20);
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(flushCount, 0, 'waits for idle callback instead of blocking timer tick');
    assert.equal(idleCallbacks.size, 1, 'exactly one idle callback queued');

    // Cancelling while idle callback is pending cancels it and prevents flush.
    cancel();
    assert.equal(cancelledIdleIds.length, 1);
    assert.equal(idleCallbacks.size, 0);
    assert.equal(flushCount, 0);

    // Scheduling and letting idle callback fire runs flush exactly once.
    scheduleIdleDraftFlush(() => { flushCount += 1; }, 15);
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(idleCallbacks.size, 1);
    const [, runIdle] = [...idleCallbacks.entries()][0];
    runIdle({ didTimeout: false, timeRemaining: () => 16 });
    assert.equal(flushCount, 1);
  } finally {
    globalThis.window = prevWindow;
  }

  // 2. Fallback without requestIdleCallback: runs after debounce delay and cancels cleanly.
  globalThis.window = {};
  try {
    let fallbackFlushes = 0;
    const cancelEarly = scheduleIdleDraftFlush(() => { fallbackFlushes += 1; }, 20);
    cancelEarly();
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(fallbackFlushes, 0);

    scheduleIdleDraftFlush(() => { fallbackFlushes += 1; }, 15);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fallbackFlushes, 1);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('composerModel O(1) short-circuit and activeCompletionCaret prevent stale caret phantom menus while preserving /, @, and bracket parsing', () => {
  const plainProse = '请帮我排查这个会话输入框打字卡顿的原因，并保持中英文混排和换行正常。'.repeat(1500);
  assert.equal(hasCompletionTrigger(''), false);
  assert.equal(hasCompletionTrigger(plainProse), false);
  assert.equal(activeCompletionCaret(plainProse, plainProse.length), -1);
  assert.equal(slashQuery(plainProse, plainProse.length), null);
  assert.equal(mentionQuery(plainProse, plainProse.length), null);
  assert.equal(slashQuery('/review', -1), null, 'sentinel -1 short-circuits slashQuery to null');
  assert.equal(mentionQuery('@src/app.ts', -1), null, 'sentinel -1 short-circuits mentionQuery to null');
  assert.deepEqual(draftReferences(plainProse), []);
  assert.deepEqual(findFileReferences(plainProse, ['文件', 'File']), []);
  assert.deepEqual(findImageReferences(plainProse, ['图片', 'Image']), []);
  assert.deepEqual(findTextBlockReferences(plainProse, ['粘贴文本', 'Pasted text']), []);
  assert.deepEqual(draftTokens(plainProse, ['review', 'compact']), []);

  // Counterexample 1: typing prose BEFORE an existing `@` reference must clear/keep caret at -1
  // and never reopen a phantom `@` menu using an outdated caret offset.
  let syncedCaret = activeCompletionCaret('@src/app.ts', 11);
  assert.equal(syncedCaret, 11);
  // Move caret to index 0 before `@src/app.ts` (onSelect)
  syncedCaret = activeCompletionCaret('@src/app.ts', 0);
  assert.equal(syncedCaret, -1);
  // Type '请检查 ' before `@src/app.ts` (onChange)
  const typedBeforeMention = '请检查 @src/app.ts';
  syncedCaret = activeCompletionCaret(typedBeforeMention, 4);
  assert.equal(syncedCaret, -1);
  assert.equal(mentionQuery(typedBeforeMention, syncedCaret), null, 'no phantom @ menu when typing before existing @ reference');
  // Contrast: if the old caret=11 had been retained, it would have falsely triggered a mention inside @src/app.ts.
  assert.deepEqual(mentionQuery(typedBeforeMention, 11), { start: 4, query: 'src/ap' });
  // Moving caret back into `@src/app.ts` re-activates completion at the exact live offset.
  syncedCaret = activeCompletionCaret(typedBeforeMention, 11);
  assert.equal(syncedCaret, 11);
  assert.deepEqual(mentionQuery(typedBeforeMention, syncedCaret), { start: 4, query: 'src/ap' });

  // Counterexample 2: pressing Esc to dismiss `/` menu, then typing a space + arguments at the end
  // must reset caret to -1 so clearing `dismissed` onChange never reopens a phantom `/` menu or hijacks Enter.
  syncedCaret = activeCompletionCaret('/review', 7);
  assert.equal(syncedCaret, 7);
  assert.equal(slashQuery('/review', syncedCaret), 'review');
  // User dismisses with Esc, then types ' src/app.ts' at the end.
  const typedAfterSlash = '/review src/app.ts';
  syncedCaret = activeCompletionCaret(typedAfterSlash, typedAfterSlash.length);
  assert.equal(syncedCaret, -1);
  assert.equal(slashQuery(typedAfterSlash, syncedCaret), null, 'no phantom / menu after Esc + trailing input');
  // Contrast: if stale caret=7 had survived, slashQuery would have reopened `/review` and hijacked Enter.
  assert.equal(slashQuery(typedAfterSlash, 7), 'review');

  // Typing prose AFTER a completed `@src/app.ts ` keeps caret steadily at -1 (0 state updates).
  const afterMention = '@src/app.ts 请帮我重构这段代码并补充单测';
  assert.equal(hasCompletionTrigger(afterMention), true);
  assert.equal(activeCompletionCaret(afterMention, afterMention.length), -1);
  assert.equal(activeCompletionCaret(afterMention, 8), 8);
  assert.deepEqual(mentionQuery(afterMention, 8), { start: 0, query: 'src/app' });

  // Quoted mention with nested @, plus [文件 N], [图片 N], and [粘贴文本 N] still parse accurately.
  const rich = '/review @"docs/@team/spec v2.md" 请对照 [文件 1] 和 [图片 2] 以及 [粘贴文本 1 · 24 行]';
  assert.deepEqual(draftReferences(rich).map((r) => r.path), ['docs/@team/spec v2.md']);
  assert.deepEqual(findFileReferences(rich).map((r) => r.index), [1]);
  assert.deepEqual(findImageReferences(rich).map((r) => r.index), [2]);
  assert.deepEqual(findTextBlockReferences(rich).map((r) => r.index), [1]);
  assert.deepEqual(
    draftTokens(rich, ['review']).map((tok) => tok.kind),
    ['command', 'file', 'file', 'image', 'text'],
  );
});

test('AcpComposer removes JS fitInput reflow, uses CSS Grid mirror with local layout containment, memoizes subtrees, and stabilizes AcpConversation callbacks', () => {
  const composerSrc = readSrc('src/features/sessions/acp/AcpComposer.tsx');
  const composerCss = readSrc('src/features/sessions/acp/acpComposer.module.css');
  const settingsSrc = readSrc('src/features/sessions/acp/AcpSettings.tsx');
  const ringSrc = readSrc('src/features/sessions/acp/AcpContextRing.tsx');
  const queueSrc = readSrc('src/features/sessions/acp/AcpQueue.tsx');
  const suggestionsSrc = readSrc('src/features/sessions/acp/AcpSuggestions.tsx');
  const promptPickerSrc = readSrc('src/features/sessions/PromptPicker.tsx');
  const conversationSrc = readSrc('src/features/sessions/AcpConversation.tsx');

  // 1. Zero JS forced reflow for auto-sizing in AcpComposer.
  assert.doesNotMatch(composerSrc, /\bfunction\s+fitInput\b/, 'fitInput must be removed from AcpComposer');
  assert.doesNotMatch(composerSrc, /style\.height\s*=\s*['"]auto['"]/, 'no height:auto synchronous reflow in AcpComposer');
  assert.match(composerSrc, /className=\{styles\.inputGrid\}/);
  assert.match(composerSrc, /className=\{styles\.inputMirror\}\s+data-acp-input-mirror=""/);

  // 2. CSS Grid mirror & local containment without breaking position:fixed popovers on .composer.
  assert.match(composerCss, /\.inputGrid\s*\{[\s\S]*?display:\s*grid;[\s\S]*?contain:\s*layout style;/);
  assert.match(composerCss, /\.inputMirror\s*\{[\s\S]*?grid-area:\s*1\s*\/\s*1;[\s\S]*?visibility:\s*hidden;/);
  assert.match(composerCss, /\.input,\s*\n\.input:focus\s*\{[\s\S]*?grid-area:\s*1\s*\/\s*1;/);
  const composerBlock = composerCss.match(/\.composer\s*\{([^}]*)\}/);
  assert.ok(composerBlock, '.composer CSS block exists');
  assert.doesNotMatch(composerBlock[1], /contain:\s*[^;]*\blayout\b/, '.composer must not use contain:layout because popovers inside use position:fixed');

  // 3. Memoization boundaries across AcpComposer and all peripheral widgets.
  assert.match(composerSrc, /export const AcpComposer = memo\(forwardRef</);
  assert.match(settingsSrc, /export const AcpSettings = memo\(function AcpSettings/);
  assert.match(ringSrc, /export const AcpContextRing = memo\(function AcpContextRing/);
  assert.match(queueSrc, /export const AcpQueue = memo\(function AcpQueue/);
  assert.match(suggestionsSrc, /export const AcpSuggestions = memo\(function AcpSuggestions/);
  assert.match(promptPickerSrc, /export const PromptPicker = memo\(forwardRef</);

  // 4. Caret ref does not overwrite from stale caret state; all caret updates sync through activeCompletionCaret (-1 when outside completion).
  assert.doesNotMatch(composerSrc, /caretRef\.current\s*=\s*caret\s*;/);
  assert.match(composerSrc, /useState\(\(\) => activeCompletionCaret\(draft, draft\.length\)\)/);
  assert.match(composerSrc, /function syncCompletionCaret\(text: string, at: number\)\s*\{\s*const next = activeCompletionCaret\(text, at\);\s*setCaret\(\(prev\) => \(prev === next \? prev : next\)\);\s*\}/);
  assert.match(composerSrc, /if\s*\(!isComposing\)\s*\{\s*syncCompletionCaret\(nextValue,\s*nextPos\);\s*\}/);
  assert.match(composerSrc, /if\s*\(ime\.composingRef\.current\)\s*return;\s*syncCompletionCaret\(draftRef\.current,\s*nextPos\);/);
  const directSetCaretCalls = composerSrc.match(/\bsetCaret\(/g) ?? [];
  assert.equal(directSetCaretCalls.length, 1, 'only syncCompletionCaret calls setCaret directly');

  // 4b. Default empty workspaces props use module-level EMPTY_WORKSPACES constants to preserve React.memo.
  assert.doesNotMatch(composerSrc, /workspaces\s*=\s*\[\]/);
  assert.doesNotMatch(conversationSrc, /workspaces\s*=\s*\[\]/);
  assert.doesNotMatch(promptPickerSrc, /workspaces\s*=\s*\[\]/);
  assert.match(composerSrc, /const EMPTY_WORKSPACES: BusinessWorkspace\[\] = \[\];/);
  assert.match(conversationSrc, /const EMPTY_WORKSPACES: BusinessWorkspace\[\] = \[\];/);
  assert.match(promptPickerSrc, /const EMPTY_WORKSPACES: BusinessWorkspace\[\] = \[\];/);

  // 5. Draft persistence uses 600ms idle scheduling and keeps synchronous flushes on switch/pagehide/beforeunload/unmount.
  assert.match(composerSrc, /scheduleIdleDraftFlush\([\s\S]*?ACP_DRAFT_DEBOUNCE_MS\)/);
  assert.doesNotMatch(composerSrc, /window\.setTimeout\([\s\S]*?180\)/);
  assert.match(composerSrc, /window\.addEventListener\('pagehide',\s*flushIfDirty\)/);
  assert.match(composerSrc, /window\.addEventListener\('beforeunload',\s*flushIfDirty\)/);

  // 6. AcpComposer passes stable callbacks to PromptPicker, AcpQueue, and AcpSuggestions (no inline arrow props).
  assert.match(composerSrc, /<PromptPicker[\s\S]*?onPick=\{handlePromptPick\}/);
  assert.match(composerSrc, /<AcpQueue[\s\S]*?onChange=\{handleQueueChange\}[\s\S]*?onEdit=\{handleQueueEdit\}[\s\S]*?onResume=\{handleQueueResume\}[\s\S]*?onClearAll=\{handleQueueClearAll\}/);
  assert.match(composerSrc, /<AcpSuggestions\s+suggestions=\{shownSuggestions\}\s+onAccept=\{handleAcceptSuggestion\}\s*\/>/);

  // 7. AcpConversation passes stabilized callbacks & promptContext to AcpComposer.
  const composerJsx = conversationSrc.match(/<AcpComposer\b([\s\S]*?)\/>/);
  assert.ok(composerJsx, '<AcpComposer ... /> found in AcpConversation.tsx');
  assert.doesNotMatch(composerJsx[1], /=>/, '<AcpComposer /> receives no inline arrow callbacks from AcpConversation');
  assert.match(composerJsx[1], /promptContext=\{stablePromptContext\}/);
  assert.match(composerJsx[1], /onSend=\{composerOnSend\}/);
  assert.match(composerJsx[1], /onStop=\{composerOnStop\}/);
  assert.match(composerJsx[1], /onForceStop=\{composerOnForceStop\}/);
  assert.match(composerJsx[1], /onHistoryReference=\{composerOnHistoryReference\}/);
});
