import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  STEP_MEMORY,
  rememberStep,
  resetStepMemory,
  stepMemorySizes,
  stepRunning,
} from '../../src/features/sessions/acp/acpStepMemory.ts';

// R18: 每一步的耗时由界面自己计时（协议没有时间戳）。运行中的步骤记开始时间，结束后改记耗时。
// 这两份记忆都必须有界：一次很长的会话也不能让它们无限增长。

test('a running step counts up, then settles into a duration instead of counting again', () => {
  resetStepMemory();
  assert.equal(stepRunning('in_progress'), true);
  assert.equal(stepRunning('paused'), true);
  assert.equal(stepRunning('completed'), false);

  assert.equal(rememberStep('a1:t1', 'in_progress', 1000), 0);
  assert.equal(rememberStep('a1:t1', 'in_progress', 3000), 2000);
  assert.deepEqual(stepMemorySizes(), { starts: 1, takes: 0 });

  // Settling moves the key: one number per step, never both.
  assert.equal(rememberStep('a1:t1', 'completed', 4500), 3500);
  assert.deepEqual(stepMemorySizes(), { starts: 0, takes: 1 });
  assert.equal(rememberStep('a1:t1', 'completed', 90000), 3500, '已结束的耗时不再变化');

  // A step the view never saw running has no duration to claim.
  assert.equal(rememberStep('a1:t2', 'completed', 100), null);
  resetStepMemory();
  assert.deepEqual(stepMemorySizes(), { starts: 0, takes: 0 });
});

test('both step memories stay bounded: a long conversation keeps the newest numbers only', () => {
  resetStepMemory();
  const total = STEP_MEMORY + 25;
  for (let index = 0; index < total; index += 1) rememberStep(`a1:t${index}`, 'in_progress', 1000);
  assert.deepEqual(stepMemorySizes(), { starts: STEP_MEMORY, takes: 0 });
  // The oldest running entries were dropped, so they no longer count from a start.
  assert.equal(rememberStep('a1:t0', 'completed', 2000), null);

  // The finished durations are bounded the same way: settling more than the limit keeps
  // the newest ones and never grows past it.
  resetStepMemory();
  for (let index = 0; index < total; index += 1) {
    rememberStep(`a1:s${index}`, 'in_progress', 0);
    rememberStep(`a1:s${index}`, 'completed', 10);
  }
  assert.deepEqual(stepMemorySizes(), { starts: 0, takes: STEP_MEMORY });
  assert.equal(rememberStep(`a1:s${total - 1}`, 'completed', 0), 10, '最近的耗时仍在记忆里');
  assert.equal(rememberStep('a1:s0', 'completed', 0), null, '最旧的已丢弃，不会无限增长');
  resetStepMemory();
});
