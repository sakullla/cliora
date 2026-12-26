import assert from 'node:assert/strict';
import test from 'node:test';
import { maskPlainSecrets } from '../../src/features/prompts/plainSecrets.ts';
import { acpFailureCause } from '../../src/features/sessions/acpSession.ts';

test('labelled passwords are hidden and everything else stays', () => {
  assert.deepEqual(maskPlainSecrets('账号：demo\n密码：sample-pass-1\n地址：https://test.example.com'), { text: '账号：demo\n密码：••••••\n地址：https://test.example.com', count: 1 });
  assert.equal(maskPlainSecrets('password = sample-pass-1, API key: sample-key-2').count, 2);
  for (const text of ['使用 {{cliora-secret:00000000-0000-4000-8000-000000000000}} 登录', '密码：{{cliora-secret:00000000-0000-4000-8000-000000000000}}', '不要把密码写进报告', 'the token count is 12', '密码：\n下一行']) assert.deepEqual(maskPlainSecrets(text), { text, count: 0 });
});

test('a failed turn names its cause only where the words are clear', () => {
  for (const text of ['Internal error: write EPIPE', 'Internal error: Cannot call write after a stream was destroyed', 'spawn demo ENOENT']) assert.equal(acpFailureCause(text), 'program', text);
  assert.equal(acpFailureCause('Internal error: Demo CLI process exited with code 1: Not logged in'), 'login');
  for (const text of ['Rate limit reached', 'The model is overloaded', '']) assert.equal(acpFailureCause(text), null, text);
});
