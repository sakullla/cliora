import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { acpHeaderLabelKey, acpRunPhase } from '../../src/features/sessions/acp/acpView.ts';
import { codeFold, splitImageSources } from '../../src/features/sessions/acp/acpView.ts';
import {
  ACP_DRAFT_ATTACHMENTS_MOVED_EVENT,
  ACP_DRAFT_MAX_CHARS,
  ACP_DRAFT_STORAGE_KEY,
  ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY,
  clearAcpDraft,
  clearUnsavedAcpDraftAttachments,
  hasUnsavedAcpDraftAttachments,
  markUnsavedAcpDraftAttachments,
  readAcpDraft,
  remapAcpDraft,
  writeAcpDraft,
} from '../../src/features/sessions/acp/acpDraftStorage.ts';
import {
  INLINE_BUDGET_HYSTERESIS,
  INLINE_PILL_WIDTH,
  MORE_BUTTON_WIDTH,
  RATE_HIDE_ROOM,
  RATE_SHOW_ROOM,
  ACP_PASTE_BLOCK_CHARS,
  ACP_PASTE_BLOCK_LINES,
  composePromptWithContexts,
  composerAttachmentsFromDraft,
  draftAttachmentsOf,
  draftTokens,
  expandTextBlock,
  expandTextBlocks,
  findTextBlockReferences,
  fittedInlineBudget,
  foldsPastedText,
  insertTextBlock,
  pastedFirstLine,
  pastedLineCount,
  removeTextBlock,
  submittedImageText,
  inlineSettingBudget,
  nextRateFits,
  partitionAcpSettings,
  compactSettingsSummary,
  mentionHeadKey,
  mentionLabelMono,
} from '../../src/features/sessions/acp/composerModel.ts';
import { translationResources } from '../../src/i18n/catalog.ts';

const report = [
  'status: complete',
  'decision: proceed',
  'summary: >',
  ...Array.from({ length: 20 }, (_, index) => `  line ${index}`),
  'evidence_refs:',
  '  - /tmp/a.md',
].join('\n');

test('an agent report folds by default and names its status and decision', () => {
  const fold = codeFold(report, 'yaml');
  assert.equal(fold.foldable, true);
  assert.equal(fold.report, true);
  assert.equal(fold.summary, 'status: complete · decision: proceed');
  const json = ['{', '  "status": "failed",', '  "result": "rework",', ...Array.from({ length: 14 }, (_, i) => `  "k${i}": ${i},`), '}'].join('\n');
  assert.equal(codeFold(json, 'json').report, true);
  assert.equal(codeFold(json, 'json').summary, 'status: failed · result: rework');
});

test('ordinary long code only offers a fold, short code none', () => {
  const ts = Array.from({ length: 30 }, (_, i) => `const status${i} = ${i};`).join('\n');
  assert.deepEqual({ ...codeFold(ts, 'ts'), summary: '' }, { foldable: true, report: false, summary: '' });
  assert.equal(codeFold('status: ok\ndecision: go', 'yaml').foldable, false);
  // YAML that is configuration rather than a result is not folded away.
  const config = ['name: app', 'version: 2', ...Array.from({ length: 20 }, (_, i) => `key${i}: ${i}`)].join('\n');
  assert.equal(codeFold(config, 'yaml').report, false);
});

test('draft marks cover a known command, file references and image references without overlap', () => {
  const draft = '/team8-dev:verify check @src/app.ts and [图片 1] then @"a b.md"';
  const tokens = draftTokens(draft, ['team8-dev:verify'], ['图片']);
  assert.deepEqual(tokens.map((token) => [token.kind, draft.slice(token.start, token.end)]), [
    ['command', '/team8-dev:verify'],
    ['file', '@src/app.ts'],
    ['image', '[图片 1]'],
    ['file', '@"a b.md"'],
  ]);
  // An unknown command or a path is not marked as a command.
  assert.deepEqual(draftTokens('/unknown do', ['review'], ['图片']), []);
  assert.deepEqual(draftTokens('/usr/bin/env', ['usr'], ['图片']), []);
});

test('saved-picture lines become sources and leave the rest of the text', () => {
  const split = splitImageSources('Took a screenshot.\n\n[Image: source: /Users/me/.claude/x/shot.png]\n');
  assert.deepEqual(split.sources, ['/Users/me/.claude/x/shot.png']);
  assert.equal(split.text, 'Took a screenshot.');
  assert.deepEqual(splitImageSources('plain [Image] text').sources, []);
});

function makeSetting(key, category) {
  return {
    key,
    target: { kind: 'config', configId: key },
    name: key,
    description: null,
    category,
    type: 'select',
    value: 'a',
    options: [
      { value: 'a', name: 'A', description: null, group: null },
      { value: 'b', name: 'B', description: null, group: null },
    ],
  };
}

test('fittedInlineBudget applies hysteresis deadband to prevent critical-width pill oscillation (R12)', () => {
  const withOverflow = [
    makeSetting('mode', 'mode'),
    makeSetting('model', 'model'),
    makeSetting('thought', 'thought_level'),
    makeSetting('fast', null),
  ];
  const twoCollapse = 2 * INLINE_PILL_WIDTH + MORE_BUTTON_WIDTH;
  const twoExpand = twoCollapse + INLINE_BUDGET_HYSTERESIS;
  const oneCollapse = INLINE_PILL_WIDTH + MORE_BUTTON_WIDTH;
  const oneExpand = oneCollapse + INLINE_BUDGET_HYSTERESIS;

  // First measurement (no previousBudget) uses exact collapse thresholds.
  assert.equal(fittedInlineBudget(withOverflow, 3, twoCollapse), 2);
  assert.equal(fittedInlineBudget(withOverflow, 3, twoCollapse - 1), 1);
  assert.equal(fittedInlineBudget(withOverflow, 3, oneCollapse - 1), 0);
  assert.equal(fittedInlineBudget(withOverflow, 3, null), 3);

  // Collapsing from 2 -> 1 enters deadband: jittering back into [twoCollapse, twoExpand - 1] stays at 1.
  let budget = fittedInlineBudget(withOverflow, 3, twoCollapse + 4, null);
  assert.equal(budget, 2);
  budget = fittedInlineBudget(withOverflow, 3, twoCollapse - 2, budget);
  assert.equal(budget, 1);
  for (const jitterWidth of [twoCollapse, twoCollapse + 5, twoExpand - 1, twoCollapse - 1, twoExpand - 2]) {
    budget = fittedInlineBudget(withOverflow, 3, jitterWidth, budget);
    assert.equal(budget, 1, `should stay collapsed at width ${jitterWidth}`);
  }
  // Expanding back to 2 requires clearing the full expand threshold.
  budget = fittedInlineBudget(withOverflow, 3, twoExpand, budget);
  assert.equal(budget, 2);
  // Once at 2, slight dips inside the deadband stay at 2 until below twoCollapse.
  assert.equal(fittedInlineBudget(withOverflow, 3, twoCollapse + 2, budget), 2);
  assert.equal(fittedInlineBudget(withOverflow, 3, twoCollapse, budget), 2);
  assert.equal(fittedInlineBudget(withOverflow, 3, twoCollapse - 1, budget), 1);

  // Same hysteresis applies across the 1 <-> 0 (menu-only) boundary.
  budget = fittedInlineBudget(withOverflow, 3, oneCollapse - 1, 1);
  assert.equal(budget, 0);
  assert.equal(fittedInlineBudget(withOverflow, 3, oneExpand - 1, budget), 0);
  assert.equal(fittedInlineBudget(withOverflow, 3, oneExpand, budget), 1);
});

test('fittedInlineBudget handles no-overflow hysteresis without false collapse when baseBudget grows (R12)', () => {
  const twoPrimary = [makeSetting('mode', 'mode'), makeSetting('model', 'model')];
  const allCollapse = 2 * INLINE_PILL_WIDTH;
  const allExpand = allCollapse + INLINE_BUDGET_HYSTERESIS;

  // Fits all inline with no More button at exact threshold.
  assert.equal(fittedInlineBudget(twoPrimary, 2, allCollapse, null), 2);
  // Raising baseBudget from 2 to 3 while already showing all 2 inline must not collapse them.
  assert.equal(fittedInlineBudget(twoPrimary, 3, allCollapse + 4, 2), 3);

  // Dropping below 256px collapses to 1 + More; returning to [256, 275] stays at 1 until >= 276.
  let budget = fittedInlineBudget(twoPrimary, 3, allCollapse - 1, 2);
  assert.equal(budget, 1);
  assert.equal(fittedInlineBudget(twoPrimary, 3, allCollapse + 10, budget), 1);
  assert.equal(fittedInlineBudget(twoPrimary, 3, allExpand - 1, budget), 1);
  assert.equal(fittedInlineBudget(twoPrimary, 3, allExpand, budget), 3);
});

test('nextRateFits applies hysteresis deadband between hiding and expanding inline tok/s (R12)', () => {
  assert.ok(RATE_SHOW_ROOM > RATE_HIDE_ROOM);
  // Shown -> stays shown down to RATE_HIDE_ROOM, hides below it.
  assert.equal(nextRateFits(RATE_HIDE_ROOM, true), true);
  assert.equal(nextRateFits(RATE_HIDE_ROOM - 1, true), false);
  // Hidden -> stays hidden throughout the deadband [RATE_HIDE_ROOM, RATE_SHOW_ROOM - 1].
  assert.equal(nextRateFits(RATE_HIDE_ROOM, false), false);
  assert.equal(nextRateFits(RATE_SHOW_ROOM - 1, false), false);
  assert.equal(nextRateFits(RATE_SHOW_ROOM, false), true);
  // Non-finite values preserve previous state.
  assert.equal(nextRateFits(Number.NaN, true), true);
  assert.equal(nextRateFits(Number.NaN, false), false);
});

test('1360px desktop composer width keeps mode, model and thought_level directly inline alongside overflow controls (R5)', () => {
  const settings = [
    makeSetting('mode', 'mode'),
    makeSetting('model', 'model'),
    makeSetting('thought', 'thought_level'),
    makeSetting('fast', null),
  ];
  // 860px centered composer card at 1360px window width: ~450px available while running with draft,
  // ~630px idle, and ~360px even when narrow/inspector open.
  for (const [containerWidth, availableWidth] of [[860, 630], [860, 450], [700, 360]]) {
    const base = inlineSettingBudget(containerWidth, false);
    assert.equal(base, 3, `base budget at ${containerWidth}px should allow 3 inline primary settings`);
    const budget = fittedInlineBudget(settings, base, availableWidth, null);
    assert.equal(budget, 3, `fitted budget at container=${containerWidth} available=${availableWidth} should keep all 3 primary settings inline`);
    const partitioned = partitionAcpSettings(settings, budget);
    assert.deepEqual(partitioned.inline.map((s) => s.key), ['mode', 'model', 'thought']);
    assert.deepEqual(partitioned.overflow.map((s) => s.key), ['fast']);
  }
  // Compact / narrow pane folds cleanly into menu-only mode.
  assert.equal(inlineSettingBudget(500, true), 0);
  assert.equal(fittedInlineBudget(settings, inlineSettingBudget(380, false), 120, null), 0);
});

test('T2 component contracts: lightweight process link, unified context chips, single + menu, 3-action queue, and switchable send', () => {
  const processSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpProcess.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(processSrc, /<AcpChangedFilesStrip\b/);
  assert.doesNotMatch(processSrc, /processLiveNow/);
  assert.match(processSrc, /data-acp-process-files-link=/);
  assert.match(processSrc, /data-acp-changed-files=\{segment\.id\}/);
  assert.match(processSrc, /data-acp-process-inspect=\{segment\.id\}/);

  const composerSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpComposer.tsx', import.meta.url), 'utf8');
  assert.match(composerSrc, /data-acp-context-bar=/);
  assert.doesNotMatch(composerSrc, /className=\{styles\.references\}/);
  assert.match(composerSrc, /data-acp-add-context=/);
  assert.match(composerSrc, /data-acp-context-menu=/);
  assert.match(composerSrc, /data-acp-context-boundary=/);
  assert.doesNotMatch(composerSrc, /data-acp-attach-command=/);
  assert.doesNotMatch(composerSrc, /data-acp-attach-mention=/);
  assert.doesNotMatch(composerSrc, /data-acp-prompt-trigger=/);
  assert.match(composerSrc, /addMenuBtnRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*setAddMenuOpen\(false\);\s*promptPickerRef\.current\?\.open\(\);/);
  assert.match(composerSrc, /delivery\.control\(/);
  assert.doesNotMatch(composerSrc, /data-acp-send-now=/);
  const control = readFileSync(new URL('../../src/components/RunningSend.tsx', import.meta.url), 'utf8');
  assert.match(control, /data-acp-switch-send=/);
  assert.match(control, /data-acp-confirm-action=/);
  assert.match(control, /data-send-mode=\{selected\}/);
  const controlCss = readFileSync(new URL('../../src/components/RunningSend.module.css', import.meta.url), 'utf8');
  assert.match(controlCss, /border-radius:\s*var\(--radius-pill\)/);
  assert.match(controlCss, /\[data-send-mode='interrupt'\]/);

  const queueSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpQueue.tsx', import.meta.url), 'utf8');
  assert.match(queueSrc, /data-acp-queue-edit=/);
  assert.match(queueSrc, /data-acp-queue-now=/);
  assert.match(queueSrc, /data-acp-queue-delete=/);
  assert.doesNotMatch(queueSrc, /data-acp-queue-up=/);
  assert.doesNotMatch(queueSrc, /data-acp-queue-down=/);
});

// ---------------------------------------------------------------- pasted text blocks (ADR-6)

const zhLabels = { prefix: '粘贴文本', lines: (count) => `${count} 行` };
const enLabels = { prefix: 'Pasted text', lines: (count) => `${count} ${count === 1 ? 'line' : 'lines'}` };
const linesOf = (count, tag = 'row') => Array.from({ length: count }, (_, index) => `${tag} ${index + 1}`).join('\n');
let blockSeq = 0;
const nextBlock = (content) => ({ id: `block-${(blockSeq += 1)}`, content });

test('a paste folds at 20 lines or 2000 characters, and a shorter one stays typed text', () => {
  assert.equal(ACP_PASTE_BLOCK_LINES, 20);
  assert.equal(ACP_PASTE_BLOCK_CHARS, 2000);
  assert.equal(foldsPastedText(linesOf(19)), false);
  assert.equal(foldsPastedText(linesOf(20)), true);
  assert.equal(foldsPastedText(`${linesOf(19)}\n`), false, 'a final line break opens no line');
  assert.equal(foldsPastedText('x'.repeat(1999)), false);
  assert.equal(foldsPastedText('x'.repeat(2000)), true);
  assert.equal(foldsPastedText(''), false);
  assert.equal(pastedLineCount('a\r\nb\rc\nd'), 4);
  assert.equal(pastedLineCount('one\n'), 1);
  assert.equal(pastedFirstLine('\n\n   first real line  \nsecond'), 'first real line');
  assert.equal(pastedFirstLine('y'.repeat(100), 10), `${'y'.repeat(9)}…`);
});

test('a folded paste leaves a numbered reference and composes back byte for byte', () => {
  const pasted = `${linesOf(30, 'log')}\r\n\ttabs  and  spaces  \n[图片 1] and [粘贴文本 1 · 3 行] inside\n`;
  const first = insertTextBlock('请看 ', 3, 3, [], nextBlock(pasted), zhLabels);
  assert.equal(first.blocks.length, 1);
  assert.equal(first.blocks[0].index, 1);
  assert.equal(first.blocks[0].lines, 32);
  assert.equal(first.text, '请看 [粘贴文本 1 · 32 行] ');
  assert.equal(first.caret, first.text.length);
  assert.deepEqual(findTextBlockReferences(first.text).map((span) => span.index), [1]);
  // The expansion never reads the pasted text again: references inside it stay as pasted.
  const expanded = expandTextBlocks(first.text, first.blocks);
  assert.equal(expanded, `请看 ${pasted} `);
  // Through the one place a send, a queued prompt and a retry compose their text.
  const items = [{ id: 'ctx', type: 'context', kind: 'terminal', name: 't', label: 't', content: 'out', truncated: false }];
  const composed = composePromptWithContexts(submittedImageText(expanded.trim(), []), items, { zh: true });
  assert.ok(composed.includes(pasted.trim()), 'the pasted text arrives whole');
  assert.ok(composed.endsWith(`请看 ${pasted.trimEnd()}`));
  // A selection is replaced by the reference.
  const replaced = insertTextBlock('keep THIS text', 5, 9, [], nextBlock('x'.repeat(2500)), enLabels);
  assert.equal(replaced.text, 'keep [Pasted text 1 · 1 line] text');
  // A reference to no held block stays as typed.
  assert.equal(expandTextBlocks('[粘贴文本 9 · 2 行] hi', first.blocks), '[粘贴文本 9 · 2 行] hi');
  // Both languages' references are found and marked under the draft.
  const tokens = draftTokens('[Pasted text 2 · 40 lines] and [粘贴文本 1 · 3 行]', [], [], ['粘贴文本']);
  assert.deepEqual(tokens.map((token) => token.kind), ['text', 'text']);
});

test('several blocks are numbered in order, and removing or expanding one renumbers the rest', () => {
  let state = { text: '', caret: 0, blocks: [] };
  const contents = [linesOf(21, 'a'), linesOf(22, 'b'), linesOf(23, 'c')];
  for (const content of contents) {
    const at = state.text.length;
    state = insertTextBlock(state.text, at, at, state.blocks, nextBlock(content), zhLabels);
  }
  assert.equal(state.text, '[粘贴文本 1 · 21 行] [粘贴文本 2 · 22 行] [粘贴文本 3 · 23 行] ');
  assert.deepEqual(state.blocks.map((block) => block.index), [1, 2, 3]);
  // Removing the first: its reference goes, 2 and 3 become 1 and 2 with their texts.
  const removed = removeTextBlock(state.text, state.blocks, 1, zhLabels);
  assert.equal(removed.text, '[粘贴文本 1 · 22 行] [粘贴文本 2 · 23 行] ');
  assert.deepEqual(removed.blocks.map((block) => [block.index, block.content]), [[1, contents[1]], [2, contents[2]]]);
  assert.equal(removed.caret, 0);
  assert.equal(expandTextBlocks(removed.text, removed.blocks), `${contents[1]} ${contents[2]} `);
  // Expanding the (new) first one: it becomes ordinary text, the other is number 1.
  const expanded = expandTextBlock(removed.text, removed.blocks, 1, zhLabels);
  assert.equal(expanded.text, `${contents[1]} [粘贴文本 1 · 23 行] `);
  assert.equal(expanded.caret, contents[1].length);
  assert.deepEqual(expanded.blocks.map((block) => [block.index, block.content]), [[1, contents[2]]]);
  assert.equal(expandTextBlocks(expanded.text, expanded.blocks), `${contents[1]} ${contents[2]} `);
  // A new block after a removal takes the next number.
  const added = insertTextBlock(removed.text, removed.text.length, removed.text.length, removed.blocks, nextBlock(linesOf(20)), zhLabels);
  assert.equal(added.blocks.at(-1).index, 3);
  // A block whose reference the person deleted by hand is not sent.
  assert.equal(expandTextBlocks('just text', state.blocks), 'just text');
});

test('a draft is saved with its folded pastes expanded, up to the prompt bound', () => {
  const memory = new Map();
  globalThis.window = { localStorage: { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: (key) => memory.delete(key) } };
  try {
    assert.equal(ACP_DRAFT_MAX_CHARS, 200_000);
    const pasted = linesOf(4000, 'long');
    const draft = insertTextBlock('前缀 ', 3, 3, [], nextBlock(pasted), zhLabels);
    writeAcpDraft('s-paste', expandTextBlocks(draft.text, draft.blocks));
    assert.equal(readAcpDraft('s-paste'), `前缀 ${pasted} `);
    assert.ok(!JSON.parse(memory.get(ACP_DRAFT_STORAGE_KEY))['s-paste'].includes('[粘贴文本'), 'no reference is saved');
  } finally {
    delete globalThis.window;
  }
});

test('a draft keeps its pictures and files for the host, and a missing file comes back marked', () => {
  const items = [
    { id: 'i', type: 'image', name: '图片 1', mimeType: 'image/png', dataBase64: 'AAAA', size: 3, index: 1, dataUrl: 'data:image/png;base64,AAAA' },
    { id: 'f', type: 'file', name: 'a.md', path: 'C:/work/a.md' },
    { id: 'm', type: 'file', name: 'b.md', path: 'src/b.md', fromMention: true },
    { id: 'c', type: 'context', kind: 'terminal', name: 't', label: 't', content: 'x', truncated: false },
  ];
  const kept = draftAttachmentsOf(items);
  assert.deepEqual(kept, [
    { type: 'image', name: '图片 1', mimeType: 'image/png', dataBase64: 'AAAA', size: 3, index: 1 },
    { type: 'file', name: 'a.md', path: 'C:/work/a.md' },
    { type: 'file', name: 'b.md', path: 'src/b.md', fromMention: true },
  ], 'no data URL, no context chip');
  let seq = 0;
  const restored = composerAttachmentsFromDraft([...kept.slice(0, 2), { ...kept[1], path: 'C:/gone.md', missing: true }], () => `r-${(seq += 1)}`);
  assert.equal(restored.length, 3);
  assert.equal(restored[0].dataUrl, 'data:image/png;base64,AAAA');
  assert.equal(restored[0].index, 1);
  assert.equal(restored[1].missing, undefined);
  assert.equal(restored[2].missing, true);
  assert.deepEqual(restored.map((item) => item.id), ['r-1', 'r-2', 'r-3']);
});

test('R6 / ADR-10: unsaved oversized draft attachment flag remaps on restore and clears with clearAcpDraft unless kept', () => {
  const memory = new Map();
  const dispatched = [];
  globalThis.window = {
    localStorage: {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => memory.set(key, value),
      removeItem: (key) => memory.delete(key),
    },
    dispatchEvent: (event) => {
      dispatched.push([event.type, event.detail]);
      return true;
    },
  };
  try {
    // Remapping moves the unsaved flag even when there is no plain-text draft.
    markUnsavedAcpDraftAttachments('old-only-attachments');
    assert.equal(hasUnsavedAcpDraftAttachments('old-only-attachments'), true);
    remapAcpDraft('old-only-attachments', 'new-only-attachments');
    assert.equal(hasUnsavedAcpDraftAttachments('old-only-attachments'), false);
    assert.equal(hasUnsavedAcpDraftAttachments('new-only-attachments'), true);
    assert.deepEqual(dispatched, [[ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, 'new-only-attachments']]);

    // Clearing only the text draft keeps the unsaved-attachments flag intact.
    writeAcpDraft('new-only-attachments', 'some text');
    clearAcpDraft('new-only-attachments', { keepUnsavedAttachments: true });
    assert.equal(readAcpDraft('new-only-attachments'), '');
    assert.equal(hasUnsavedAcpDraftAttachments('new-only-attachments'), true);

    // Full clearAcpDraft clears both text and unsaved flag.
    clearAcpDraft('new-only-attachments');
    assert.equal(hasUnsavedAcpDraftAttachments('new-only-attachments'), false);
    assert.equal(memory.has(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY), false);

    // Explicit clear helper is idempotent.
    markUnsavedAcpDraftAttachments('s-forget');
    clearUnsavedAcpDraftAttachments('s-forget');
    clearUnsavedAcpDraftAttachments('s-forget');
    assert.equal(hasUnsavedAcpDraftAttachments('s-forget'), false);
  } finally {
    delete globalThis.window;
  }
});

test('D4: the @ menu heading follows the selected category and only machine text is monospace', () => {
  assert.equal(mentionHeadKey('all', true), 'sessions.acpMentionHeadAll');
  assert.equal(mentionHeadKey('all', false), 'sessions.acpMentionHeadContext');
  assert.equal(mentionHeadKey('files', true), 'sessions.acpMentionHeadFiles');
  assert.equal(mentionHeadKey('git', true), 'sessions.acpMentionHeadGit');
  assert.equal(mentionHeadKey('terminal', false), 'sessions.acpMentionHeadTerminal');
  assert.equal(mentionHeadKey('prompts', false), 'sessions.acpMentionHeadPrompts');
  const heads = new Set(['all', 'files', 'git', 'terminal', 'prompts'].map((category) => mentionHeadKey(category, true)));
  assert.equal(heads.size, 5, 'each category names itself');
  const zh = translationResources.zh.translation.sessions;
  for (const key of heads) assert.ok(zh[key.replace('sessions.', '')], `${key} 有中文文案`);

  assert.equal(mentionLabelMono({ kind: 'file', path: 'src/a.ts' }), true);
  assert.equal(mentionLabelMono({ kind: 'directory', path: 'src' }), true);
  assert.equal(mentionLabelMono({ kind: 'terminal', path: 'terminal:t1' }), true);
  assert.equal(mentionLabelMono({ kind: 'git_diff', path: 'src/a.ts', sourceId: 'src/a.ts' }), true);
  assert.equal(mentionLabelMono({ kind: 'git_diff', path: 'git:summary', sourceId: 'worktree:summary' }), false);
  assert.equal(mentionLabelMono({ kind: 'prompt', path: 'prompt:p1', sourceId: 'p1' }), false);
});

test('D10: a folded settings trigger keeps the thought level marked so it reads with its sparkle', () => {
  const value = (setting) => setting.value;
  const thoughtOnly = compactSettingsSummary([makeSetting('thought', 'thought_level')], value);
  assert.deepEqual(thoughtOnly.parts.map((part) => [part.key, part.thought]), [['thought', true]]);
  assert.equal(thoughtOnly.thoughtLead, true);

  const modeFirst = compactSettingsSummary([makeSetting('mode', 'mode'), makeSetting('thought', 'thought_level'), makeSetting('model', 'model')], value);
  assert.deepEqual(modeFirst.parts.map((part) => [part.key, part.thought]), [['mode', false], ['thought', true]]);
  assert.equal(modeFirst.thoughtLead, false);

  assert.deepEqual(compactSettingsSummary([], value), { parts: [], thoughtLead: false });
});

test('the stage bar words a phase by its kind, never as the status line words it (R1)', () => {
  const header = (state, pending = [], timeline = [], extra = {}) => acpHeaderLabelKey(acpRunPhase({ state, pending, timeline, ...extra }));
  const approval = { kind: 'tool', id: 'tool:c1', permission: { requestId: 'r1', options: [] } };
  const form = { kind: 'elicitation', id: 'e1', decision: 'pending', requestId: 'q1', requestedSchema: { type: 'object', properties: {} } };
  assert.equal(header('running'), 'sessions.running');
  assert.equal(header('stopping'), 'sessions.running');
  assert.equal(header('waiting_permission', ['r1'], [approval]), 'sessions.acpStateWaiting');
  assert.equal(header('waiting_permission'), 'sessions.acpStateWaiting');
  assert.equal(header('running', ['q1'], [form]), 'sessions.acpStateWaiting');
  assert.equal(header('ready'), 'sessions.stateIdle');
  assert.equal(header('starting'), 'sessions.acpStateStarting');
  assert.equal(header('auth_required'), 'sessions.acpStateLogin');
  assert.equal(header('closed'), 'sessions.taskEnded');
  assert.equal(header('closed', [], [], { hasSshOwner: true, endReason: 'exited' }), 'sessions.taskEnded');
  assert.equal(header('failed'), 'sessions.acpStateFailed');
  for (const [state, pending, timeline] of [['running', [], []], ['stopping', [], []], ['waiting_permission', ['r1'], [approval]], ['running', ['q1'], [form]]]) {
    const phase = acpRunPhase({ state, pending, timeline });
    assert.notEqual(acpHeaderLabelKey(phase), phase.labelKey, state);
  }
});

test('R3/R4 workbench polish contracts: steady GlobalInboxTrigger slot, CompareSummaryDrawer dialog lifecycle & skeleton/retry', () => {
  const inboxSrc = readFileSync(new URL('../../src/features/sessions/GlobalInboxPopover.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(inboxSrc, /if \(totalCount === 0\) return null;/);
  assert.match(inboxSrc, /data-empty=\{totalCount === 0 \|\| undefined\}/);

  const summarySrc = readFileSync(new URL('../../src/features/sessions/compare/CompareSummaryDrawer.tsx', import.meta.url), 'utf8');
  assert.match(summarySrc, /<dialog\b/);
  assert.match(summarySrc, /data-compare-prompt-toggle=/);
  assert.match(summarySrc, /data-compare-metrics-skeleton=/);
  assert.match(summarySrc, /data-compare-cleanup-retry=/);

  const compareCss = readFileSync(new URL('../../src/features/sessions/compare/Compare.module.css', import.meta.url), 'utf8');
  assert.match(compareCss, /@media \(max-width: 720px\)/);
});
