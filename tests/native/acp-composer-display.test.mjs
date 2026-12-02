import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeFold, splitImageSources } from '../../src/features/sessions/acp/acpView.ts';
import { draftTokens } from '../../src/features/sessions/acp/composerModel.ts';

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
