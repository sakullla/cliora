import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  SUGGESTIONS_MAX,
  suggestionKeyAction,
  suggestionsKey,
  visibleSuggestions,
} from '../../src/features/sessions/acp/suggestionsModel.ts';

const list = [
  { label: '运行测试', prompt: '运行 npm test 并汇总失败用例' },
  { label: '提交说明', prompt: '为本轮改动写一段提交说明' },
  { label: '解释改动', prompt: '逐个文件解释这次改了什么' },
  { label: '第四条', prompt: '不会显示的第四条建议' },
];

const base = { suggestions: list, idle: true, draft: '', hasAttachments: false, dismissedKey: null, consumedKey: null };

test('G4: suggestions show only for an idle conversation with an empty input, at most three', () => {
  const shown = visibleSuggestions(base);
  assert.equal(SUGGESTIONS_MAX, 3);
  assert.deepEqual(shown.map((entry) => entry.label), ['运行测试', '提交说明', '解释改动']);
  assert.deepEqual(visibleSuggestions({ ...base, idle: false }), [], 'a running turn hides them');
  assert.deepEqual(visibleSuggestions({ ...base, draft: 'x' }), [], 'a typed character hides them');
  assert.deepEqual(visibleSuggestions({ ...base, draft: ' ' }), [], 'even whitespace is the person typing');
  assert.deepEqual(visibleSuggestions({ ...base, hasAttachments: true }), [], 'a tray with attachments is a draft');
});

test('G4: capability-gated — an empty or missing list renders nothing, and empty prompts are dropped', () => {
  assert.deepEqual(visibleSuggestions({ ...base, suggestions: [] }), []);
  assert.deepEqual(visibleSuggestions({ ...base, suggestions: undefined }), []);
  assert.deepEqual(visibleSuggestions({ ...base, suggestions: [{ label: '空', prompt: '   ' }] }), []);
  assert.deepEqual(visibleSuggestions({ ...base, suggestions: [{ label: '', prompt: '只有提示' }] }), [{ label: '只有提示', prompt: '只有提示' }]);
});

test('G4: a dismissed list stays hidden, a list a new turn answered retires, and a newer list shows again', () => {
  const key = suggestionsKey(list);
  assert.ok(key);
  assert.equal(suggestionsKey([...list]), key, 'the key follows content, not identity');
  assert.equal(suggestionsKey([]), '');
  assert.deepEqual(visibleSuggestions({ ...base, dismissedKey: key }), []);
  assert.deepEqual(visibleSuggestions({ ...base, consumedKey: key }), []);
  const next = [{ label: '继续', prompt: '继续下一步' }];
  assert.deepEqual(visibleSuggestions({ ...base, suggestions: next, dismissedKey: key, consumedKey: key }), next);
});

test('G4: Tab accepts and Esc dismisses, never inside the / or @ menu, an IME composition or with modifiers', () => {
  assert.equal(suggestionKeyAction({ key: 'Tab' }, 2), 'accept');
  assert.equal(suggestionKeyAction({ key: 'Escape' }, 2), 'dismiss');
  assert.equal(suggestionKeyAction({ key: 'Tab' }, 0), null, 'nothing shown: Tab keeps its default');
  assert.equal(suggestionKeyAction({ key: 'Tab', menuOpen: true }, 2), null);
  assert.equal(suggestionKeyAction({ key: 'Tab', composing: true }, 2), null);
  assert.equal(suggestionKeyAction({ key: 'Escape', composing: true }, 2), null);
  assert.equal(suggestionKeyAction({ key: 'Tab', shiftKey: true }, 2), null, 'Shift+Tab still moves focus back');
  assert.equal(suggestionKeyAction({ key: 'Tab', ctrlKey: true }, 2), null);
  assert.equal(suggestionKeyAction({ key: 'Enter' }, 2), null, 'Enter sends what is typed, never a suggestion');
  assert.equal(suggestionKeyAction({ key: 'a' }, 2), null);
});

test('G4: accepting a suggestion only fills the draft; the composer never sends from it', () => {
  const source = readFileSync(new URL('../../src/features/sessions/acp/AcpComposer.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function acceptSuggestion'), source.indexOf('const slash = commands.length'));
  assert.match(body, /setText\(suggestion\.prompt\)/);
  assert.doesNotMatch(body, /submit\(|onSend\(|submitText|submitPlainText/);
});
