import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { codeFold, splitImageSources } from '../../src/features/sessions/acp/acpView.ts';
import {
  INLINE_BUDGET_HYSTERESIS,
  INLINE_PILL_WIDTH,
  MORE_BUTTON_WIDTH,
  RATE_HIDE_ROOM,
  RATE_SHOW_ROOM,
  draftTokens,
  fittedInlineBudget,
  inlineSettingBudget,
  nextRateFits,
  partitionAcpSettings,
} from '../../src/features/sessions/acp/composerModel.ts';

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

test('T2 component contracts: lightweight process link, unified context chips, single + menu, 3-action queue, and labeled send-now', () => {
  const processSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpProcess.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(processSrc, /<AcpChangedFilesStrip\b/);
  assert.doesNotMatch(processSrc, /processPulse|processLiveNow/);
  assert.match(processSrc, /data-acp-process-files-link=/);
  assert.match(processSrc, /data-acp-changed-files=\{segment\.id\}/);

  const toolCardSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpToolCard.tsx', import.meta.url), 'utf8');
  assert.match(toolCardSrc, /!receiptDocked && \(answerable \|\| call\.status === 'in_progress' \|\| call\.status === 'pending'\)/);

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
  assert.match(composerSrc, /acpSendNowInterruptHint/);
  assert.doesNotMatch(composerSrc, /buttonIcon[^>\n]*data-acp-send-now=/);

  const queueSrc = readFileSync(new URL('../../src/features/sessions/acp/AcpQueue.tsx', import.meta.url), 'utf8');
  assert.match(queueSrc, /data-acp-queue-edit=/);
  assert.match(queueSrc, /data-acp-queue-now=/);
  assert.match(queueSrc, /data-acp-queue-delete=/);
  assert.doesNotMatch(queueSrc, /data-acp-queue-up=/);
  assert.doesNotMatch(queueSrc, /data-acp-queue-down=/);
});
