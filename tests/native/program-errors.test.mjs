import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { feedbackUrl } from './helpers/feedback-module.mjs';

const texts = {
  'common.nativeError.program': '程序出现意外错误，这一步可能没有完成',
  'common.nativeError.programNext': '请重试；仍然出错时重新打开应用。',
};
const GENERAL = `${texts['common.nativeError.program']}。${texts['common.nativeError.programNext']}`;
const { errorMessage, failureReason, formatFailure } = await import(await feedbackUrl({ texts }));

function withConsole(run) {
  const calls = [];
  const original = console.error;
  console.error = (...args) => { calls.push(args); };
  try { run(calls); } finally { console.error = original; }
  return calls;
}

test('program exceptions get a general explanation and go to the console once', () => {
  let typeError;
  try { undefined.missing(); } catch (error) { typeError = error; }
  for (const error of [typeError, new ReferenceError('x is not defined'), new RangeError('Invalid array length'), new SyntaxError('Unexpected token')]) {
    const calls = withConsole(() => {
      assert.equal(errorMessage(error), GENERAL);
      assert.equal(errorMessage(error, '读取失败'), GENERAL);
      assert.equal(failureReason(error, '读取失败'), '读取失败');
      assert.equal(formatFailure(error, '无法读取配置', '请刷新'), '无法读取配置。请刷新');
    });
    assert.equal(calls.length, 1, 'reported once');
    assert.equal(calls[0].length, 2);
    assert.equal(calls[0][1], error, 'the original, without anything added');
  }
});

test('backend failures, strings and written errors keep their words', () => {
  const api = { code: 'storage', message: '数据库正在使用', action: '请关闭其他窗口', data_directory: null };
  const calls = withConsole(() => {
    assert.equal(errorMessage(api, 'x'), '数据库正在使用');
    assert.equal(failureReason(api, 'x'), '数据库正在使用');
    assert.equal(formatFailure(api, '无法保存', '请重试'), '数据库正在使用。请关闭其他窗口。');
    assert.equal(errorMessage({ code: 'program_error', message: 'x', action: 'y' }), GENERAL, 'already classified by the native bridge');
    assert.equal(errorMessage(new Error('检查点已失效')), '检查点已失效');
    // A classified failure is not a program error, whatever its class.
    assert.equal(errorMessage(Object.assign(new TypeError('连接被拒绝'), { code: 'connect' })), '连接被拒绝');
    assert.equal(errorMessage({ message: '' }, 'x'), '');
    assert.equal(errorMessage('后端文字'), '后端文字');
    assert.equal(errorMessage('后端文字', '读取失败'), '读取失败');
    assert.equal(errorMessage(null), '');
    assert.equal(errorMessage(undefined, '读取失败'), '读取失败');
  });
  assert.deepEqual(calls, []);
});

/*
 * No component shows `error.message` itself: a TypeError would reach the reader. Files listed here use
 * the text for something else, or are waiting for the task that owns them.
 */
const root = new URL('../../', import.meta.url);
const decides = {
  'src/features/memory/memoryWrites.ts': 'recognizes an external change by its text',
  'src/features/sessions/acp/acpBatchApproval.ts': 'sorts failures into classes by code and text',
  'src/features/remote/remotePath.ts': 'recognizes an invalid path by its text',
  'src/features/sessions/acp/acpMediaModel.ts': 'drops the text of a program exception itself; the view states the plain reason',
  'src/components/CodeEditor.tsx': 'reads the module address out of a failed import',
};
const pending = {
  'src/features/sessions/acp/askUserModel.ts': 'a pure model without a translator: the dock has no words for a failure without text yet',
};
const NAMES = '(?:error|err|e|value|reason|cause|failure|caught|loginFailure)';
const shown = [
  // 'message' in x ? String(x.message)
  new RegExp(`'message' in (${NAMES})\\b[^;{}]{0,60}\\?\\s*String\\(\\(?\\1\\b[^;]{0,40}\\.message`),
  // String((x as { message?: string })?.message ?? x), and the same with || and a fallback
  new RegExp(`\\(${NAMES} as \\{ message\\??: \\w+ \\}(?: \\| null)?\\)\\??\\.message`),
  // x instanceof Error ? x.message
  new RegExp(`\\b(${NAMES}) instanceof Error(?: && \\1\\.message)? \\? \\1\\.message`),
  // typeof x === 'string' ? x : other?.message
  new RegExp(`typeof (${NAMES}) === 'string' \\? \\1 : \\w+\\?\\.message`),
  // setError(x as ApiError), which a banner then shows with .message
  new RegExp(`\\bset\\w*Error\\([^;]{0,120}\\b${NAMES} as ApiError\\)`),
];
export const showsRawMessage = (source) => shown.some((pattern) => pattern.test(source));

test('no component shows the raw message of an exception', () => {
  for (const bad of [
    "error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error)",
    "err && typeof err === 'object' && 'message' in err\n  ? String((err as { message?: unknown }).message ?? '') : ''",
    "setError(String((value as { message?: string })?.message ?? value))",
    "(error as { message?: string })?.message || t('x')",
    "err instanceof Error ? err.message : String(err)",
    "error instanceof Error && error.message ? error.message : t('x')",
    "typeof err === 'string' ? err : apiErr?.message ?? ''",
    "catch (value) { setError(value as ApiError); }",
    "setError(detail ? { code, message: detail } : value as ApiError)",
  ]) assert.equal(showsRawMessage(bad), true, bad);
  for (const good of ['errorMessage(error)', "failure instanceof Error ? errorMessage(failure) : t('x')", '<p>{issue.message}</p>']) assert.equal(showsRawMessage(good), false, good);

  const files = ['src/features/', 'src/components/', 'src/adapters/'].flatMap((dir) => readdirSync(new URL(dir, root), { recursive: true })
    .map((name) => dir + String(name).replaceAll('\\', '/')).filter((name) => /\.tsx?$/.test(name))).concat('src/App.tsx');
  assert.ok(files.length > 200);
  const found = files.filter((file) => showsRawMessage(readFileSync(new URL(file, root), 'utf8')));
  const allowed = { ...decides, ...pending };
  assert.deepEqual(found.filter((file) => !(file in allowed)), []);
  for (const file of Object.keys(pending)) assert.ok(found.includes(file), `${file} no longer needs its exception`);
});
