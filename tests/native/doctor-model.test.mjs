import assert from 'node:assert/strict';
import test from 'node:test';
import { translationResources } from '../../src/i18n/catalog.ts';
import { FINDING_CATEGORIES, KNOWN_FINDINGS, findings } from '../../src/features/tools/diagnostics/doctorModel.ts';
import { busy, createDoctorRun, stageOf, unchecked } from '../../src/features/tools/diagnostics/doctorRun.ts';
import { onboardingStart } from '../../src/lib/onboarding.ts';

const everywhere = () => true;
const item = (id, severity, rest = {}) => ({ id, category: 'environment', severity, title: `标题 ${severity}`, detail: `说明 ${severity}`, toolId: null, actions: [], ...rest });
const own = (toolId, id, severity, rest = {}) => item(id, severity, { toolId, toolName: toolId, category: 'configuration', ...rest });
const checked = (...lists) => lists.map((items, index) => ({ items, startedAt: index + 1 }));

test('every known finding, category, fallback and action has words in both languages', () => {
  for (const language of ['zh', 'en']) {
    const words = translationResources[language].translation.tools.doctor;
    for (const [key, group] of Object.entries(KNOWN_FINDINGS)) {
      const [name, severity] = key.split('.');
      const entry = words.items[name]?.[severity];
      assert.ok(entry?.title, `${language} ${key}`);
      if (group !== 'ok') assert.ok(entry.impact, `${language} ${key} impact`);
    }
    // And no entry that nothing uses.
    assert.deepEqual(Object.entries(words.items).flatMap(([name, item]) => Object.keys(item).map(severity => `${name}.${severity}`)).sort(), Object.keys(KNOWN_FINDINGS).sort());
    for (const category of [...FINDING_CATEGORIES, 'other']) assert.ok(words.categories[category]);
    for (const group of ['fix', 'review', 'ok']) assert.ok(words.unknown[group].title);
    for (const kind of ['install', 'config', 'recovery', 'accounts', 'mcp', 'copy', 'link']) assert.ok(words.actions[kind]);
  }
  assert.doesNotMatch(JSON.stringify(translationResources.en.translation.tools.doctor), /[\u4e00-\u9fff]/);
});

test('one shared id counts once, the most severe answer leads and the others stay readable', () => {
  const list = findings(checked([item('env:toolchain', 'ok')], [item('env:toolchain', 'warning')], [item('env:toolchain', 'warning')]), everywhere);
  assert.equal(list.length, 1);
  assert.equal(list[0].group, 'review');
  assert.deepEqual(list[0].messages.map(message => message.title), ['标题 warning', '标题 ok']);
  // The same id of two CLIs are two findings.
  assert.equal(findings(checked([own('a', 'mcp-ok', 'ok')], [own('b', 'mcp-ok', 'ok')]), everywhere).length, 2);
});

test('what needs fixing comes first, then what is worth a look, then what is fine', () => {
  const list = findings(checked([own('a', 'install:a', 'ok'), own('a', 'config-perm:a', 'warning'), own('a', 'config-conflict:a', 'warning'), own('a', 'config-syntax:a', 'error')]), everywhere);
  assert.deepEqual(list.map(entry => [entry.group, entry.text.known]), [['fix', 'config-syntax.error'], ['fix', 'config-conflict.warning'], ['review', 'config-perm.warning'], ['ok', 'install.ok']]);
});

test('unknown ids, severities and actions still say something and never offer a dead button', () => {
  const [odd] = findings(checked([own('a', 'quantum:a', 'fatal', { category: 'quantum', actions: [{ kind: 'teleport' }, { kind: 'open_url', url: 'javascript:alert(1)' }, { kind: 'copy_command', command: ' ' }] })]), everywhere);
  assert.equal(odd.text.known, null);
  assert.equal(odd.group, 'review');
  assert.deepEqual([odd.primary, odd.others], [{ kind: 'config', toolId: 'a' }, []]);
  const [stuck] = findings(checked([item('env:path', 'error')]), everywhere);
  assert.equal(stuck.primary, null);
  const [gone] = findings(checked([own('a', 'account-managed:a', 'warning', { actions: [{ kind: 'open_accounts' }] })]), () => false);
  assert.equal(gone.primary, null);
});

test('a repair names the CLI it is about, and recovery has a place of its own', () => {
  const [conflict] = findings(checked([own('a', 'config-conflict:a', 'warning', { actions: [{ kind: 'copy_command', command: 'x' }, { kind: 'open_config', toolId: 'b' }] })]), everywhere);
  assert.deepEqual(conflict.primary, { kind: 'config', toolId: 'b' });
  assert.deepEqual(conflict.others, [{ kind: 'copy', toolId: 'a', command: 'x' }]);
  const [pending] = findings(checked([item('config:pending-transactions', 'error', { actions: [{ kind: 'open_recovery' }] })]), everywhere);
  assert.deepEqual(pending.primary, { kind: 'recovery', toolId: null });
});

const tick = () => new Promise(resolve => setImmediate(resolve));
function manual() {
  const calls = [];
  const check = id => new Promise((resolve, reject) => calls.push({ id, answer: (items = []) => resolve({ items }), fail: reject }));
  return { calls, run: createDoctorRun(check) };
}
const tools = ['a', 'b', 'c'].map(id => ({ id, name: id }));

test('stopping starts nothing further, keeps the answers and can go on', async () => {
  const { calls, run } = manual();
  run.start(tools);
  calls[0].answer(); await tick();
  assert.equal(run.state().position, 2);
  run.stop();
  assert.equal(run.state().phase, 'stopping');
  calls[1].answer(); await tick();
  assert.equal(run.state().phase, 'stopped');
  assert.deepEqual(unchecked(run.state()).map(tool => tool.id), ['c']);
  run.resume();
  calls[2].answer(); await tick();
  assert.equal(run.state().phase, 'done');
  assert.deepEqual(calls.map(call => call.id), ['a', 'b', 'c']);
});

test('a failure stays with its CLI and is retried alone', async () => {
  const { calls, run } = manual();
  run.start(tools);
  calls[0].fail(new Error('x')); await tick();
  calls[1].answer(); await tick();
  calls[2].answer(null); await tick();
  assert.deepEqual([...run.state().failures.keys()], ['a', 'c']);
  run.retry('a');
  calls[3].answer(); await tick();
  assert.deepEqual([...run.state().failures.keys()], ['c']);
  assert.ok(run.state().checked.has('b'));
  assert.ok(!busy(run.state()));
});

test('an answer of an earlier round or after leaving changes nothing', async () => {
  const { calls, run } = manual();
  run.start(tools);
  run.start(tools);
  calls[0].answer([item('env:path', 'error')]); await tick();
  assert.equal(run.state().checked.size, 0);
  calls[1].answer(); await tick();
  run.dispose();
  calls[2].answer(); await tick();
  assert.equal(calls.length, 3);
  assert.equal(run.state().phase, 'idle');
});

test('a newer reading of the computer replaces the older shared answers only', async () => {
  const { calls, run } = manual();
  run.start(tools.slice(0, 1));
  calls[0].answer([item('config:pending-transactions', 'error'), own('a', 'config-conflict:a', 'warning')]); await tick();
  const reading = run.refreshShared();
  calls[1].answer([item('env:path', 'ok'), own('a', 'config-ok:a', 'ok')]);
  assert.equal((await reading).length, 1);
  const list = findings(run.state().checked.values(), everywhere, run.state().sharedSince);
  assert.deepEqual(list.map(entry => entry.text.known), ['config-conflict.warning', 'env_path.ok']);
});

test('after a restore nothing from before counts, also not an answer still on its way', async () => {
  const { calls, run } = manual();
  run.start(tools.slice(0, 2));
  calls[0].answer([item('config:pending-transactions', 'error'), own('a', 'config-syntax:a', 'error')]); await tick();
  run.expire();
  calls[1].answer([own('b', 'config-conflict:b', 'warning')]); await tick();
  assert.equal(run.state().expired, true);
  assert.equal(run.state().checked.size, 0);
  assert.equal(calls.length, 2);
  // The recovery page can still ask about the computer, and the next round starts clean.
  const reading = run.refreshShared();
  calls[2].answer([item('config:pending-transactions', 'error')]);
  assert.equal((await reading).length, 1);
  run.start(tools.slice(0, 1));
  assert.equal(run.state().expired, false);
  assert.equal(run.state().checked.size, 0);
});

test('a retry replaces the shared answers read before it, but a failed one does not', async () => {
  const { calls, run } = manual();
  run.start(tools.slice(0, 2));
  calls[0].answer([item('config:pending-transactions', 'error')]); await tick();
  calls[1].fail(new Error('x')); await tick();
  const reading = run.refreshShared();
  calls[2].answer([item('config:pending-transactions', 'error')]); await reading;
  const known = () => findings(run.state().checked.values(), everywhere, run.state().sharedSince).map(entry => entry.text.known);
  run.retry('b'); calls[3].fail(new Error('x')); await tick();
  assert.deepEqual(known(), ['config_pending-transactions.error']);
  run.retry('b'); calls[4].answer([item('env:path', 'ok')]); await tick();
  assert.deepEqual(known(), ['env_path.ok']);
});

test('the stage of a CLI never says done before its answer', async () => {
  const { calls, run } = manual();
  const stages = () => tools.map(tool => stageOf(run.state(), tool.id));
  run.start(tools);
  assert.deepEqual(stages(), ['checking', 'waiting', 'waiting']);
  calls[0].answer(); await tick();
  run.stop();
  calls[1].fail(new Error('x')); await tick();
  assert.deepEqual(stages(), ['done', 'failed', 'stopped']);
  run.retry('b');
  assert.equal(stages()[1], 'checking');
});

test('download pages are told apart by product', () => {
  const [found] = findings(checked([item('env:toolchain', 'warning', { actions: ['https://git-scm.com', 'https://nodejs.org', 'https://example.test'].map(url => ({ kind: 'open_url', url })) })]), everywhere);
  assert.deepEqual([found.primary, ...found.others].map(action => action.product), ['Git', 'Node.js', undefined]);
});

test('the guide only shows for a fresh database without a CLI and without an earlier close', () => {
  const start = (saved, local, managed) => onboardingStart({ saved, local, managed });
  assert.equal(start(false, false, 0), 'show');
  assert.equal(start(undefined, false, 0), 'check');
  assert.equal(start(true, false, 0), 'finish');
  assert.equal(start(true, true, 2), 'hide');
  assert.equal(start(false, true, 0), 'finish');
  assert.equal(start(false, false, 1), 'finish');
  assert.equal(start(undefined, true, 0), 'hide');
});
