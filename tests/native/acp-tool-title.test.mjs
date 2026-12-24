import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { detailAddsToHeadline, runningCall, runningTitleText, toolDetail, toolHeadline, toolTitleText } from '../../src/features/sessions/acp/toolTitle.ts';
import { buildStepTurns, shownStepTurn } from '../../src/features/sessions/acp/stepTurnsModel.ts';
import { extractTurnPrompts } from '../../src/features/sessions/acp/turnOutlineModel.ts';
import { buildSegments } from '../../src/features/sessions/acp/timelineModel.ts';

const words = {
  'sessions.acpPatchAdd': 'Add {{file}}', 'sessions.acpPatchUpdate': 'Edit {{file}}', 'sessions.acpPatchDelete': 'Delete {{file}}',
  'sessions.acpPatchMove': 'Rename {{file}}', 'sessions.acpPatchMixed': 'Change {{file}}', 'sessions.acpPatchMore': '{{title}} of {{total}}',
  'sessions.acpProcessRunning': 'Running {{title}}', 'sessions.acpProcessRunningPatch': 'Running: {{title}}',
};
const t = (key, options = {}) => words[key].replace(/\{\{(\w+)\}\}/g, (_, name) => String(options[name]));
const call = (title, extra = {}) => ({ callId: 'c1', title, content: [], ...extra });
const patch = (...lines) => ["apply_patch <<'PATCH'", '*** Begin Patch', ...lines, '*** End Patch', 'PATCH'].join('\n');
const line = (title, extra) => toolTitleText(call(title, extra), t);

test('a patch reads as what it does to which file', () => {
  assert.equal(line(patch('*** Add File: src/new.ts', '+a')), 'Add new.ts');
  assert.equal(line(patch('*** Update File: /work/src/Panel.tsx', '@@', '-a', '+b')), 'Edit Panel.tsx');
  assert.equal(line(patch('*** Delete File: C:\\work\\old name.ts')), 'Delete old name.ts');
  assert.equal(line(patch('*** Update File: src/a.ts', '*** Move to: src/b.ts', '@@', '-a', '+b')), 'Rename b.ts');
  assert.equal(line(patch('*** Update File: a.ts', '-a', '*** Update File: b.ts', '-b', '*** Update File: c.ts', '-c')), 'Edit a.ts of 3');
  assert.equal(line(patch('*** Update File: a.ts', '-a', '*** Add File: b.ts', '+b')), 'Change a.ts of 2');
  // Without the command word, inside a shell, after a cd, and with its line breaks lost.
  assert.equal(line('*** Begin Patch\n*** Add File: x.md\n+x\n*** End Patch'), 'Add x.md');
  assert.equal(line(`bash -lc "${patch('*** Update File: src/a.ts', '-a')}"`), 'Edit a.ts');
  assert.equal(line(`/bin/zsh -lc "${patch('*** Update File: src/a.ts', '-a').slice(0, 70)}`), 'Edit a.ts');
  assert.equal(line(`cd /work && ${patch('*** Update File: src/a.ts', '-a')}`), 'Edit a.ts');
  assert.equal(line(patch('*** Update File: /work/a.ts', '@@ fn', '-a', '*** Add File: b.ts', '+b').replace(/\n/g, ' ')), 'Change a.ts of 2');
});

test('a patch is recognised behind shell setup, from a pipe and as a PowerShell here-string', () => {
  const body = ['*** Begin Patch', '*** Update File: src/a.ts', '@@', '-a', '+b', '*** End Patch'].join('\n');
  const here = `apply_patch <<'EOF'\n${body}\nEOF`;
  const cat = `cat <<'EOF' | apply_patch\n${body}\nEOF`;
  const applied = [
    `set -e\ncd /w\n${here}`,
    `set -euo pipefail; cd /w && ${here}`,
    `set -e -o pipefail\n${here}`,
    `cd "/my dir/x" && ${here}`,
    `cd '/my dir/x'\n${here}`,
    `cd /my\\ dir/x && ${here}`,
    cat,
    `cat <<"EOF" | apply_patch\n${body}\nEOF`,
    `cat <<EOF |apply_patch\n${body}\nEOF`,
    `set -e\ncd "/my dir"\n${cat}`,
    `@'\n${body}\n'@ | apply_patch`,
    `@"\r\n${body.replace(/\n/g, '\r\n')}\r\n"@ | apply_patch`,
    `Set-Location "C:\\my dir"; @'\n${body}\n'@ | apply_patch`,
    `$patch = @'\n${body}\n'@\n$patch | apply_patch`,
    `$patch = @'\n${body}\n'@; apply_patch $patch`,
  ];
  for (const command of applied) {
    assert.equal(line(command), 'Edit a.ts', command);
    assert.equal(line(command.replace(/\r?\n/g, ' ')), 'Edit a.ts', `flat: ${command}`);
    assert.equal(line(`bash -lc "${command}`), 'Edit a.ts', `cut: ${command}`);
  }
  // A cut here-string reads its files, and where it goes, from the whole input.
  const long = (tail) => `@'\n${body.replace('+b', `+${'b'.repeat(1200)}\n*** Update File: src/c.ts\n-c`)}\n'@ | ${tail}`;
  const cut = (command) => line(command.slice(0, 1000), { rawInput: JSON.stringify({ command }) });
  assert.equal(cut(long('apply_patch')), 'Edit a.ts of 2');
  assert.equal(cut(long('Set-Content notes.patch')), "@' …");
});

test('a command that only mentions a patch keeps its own first line', () => {
  const body = '*** Begin Patch\n*** Update File: src/a.ts\n-a\n*** End Patch';
  for (const [command, shown] of [
    [`cat <<'EOF' > notes.patch\n${body}\nEOF`, "cat <<'EOF' > notes.patch …"],
    [`cat <<'EOF' | tee notes.patch\n${body}\nEOF`, "cat <<'EOF' | tee notes.patch …"],
    [`echo "${body}"`, 'echo "*** Begin Patch …'],
    [`set -e\ngrep -rn '*** Begin Patch' docs`, "grep -rn '*** Begin Patch' docs …"],
    [`cd "/my dir" && rg '*** Begin Patch *** Update File: a.ts'`, `cd "/my dir" && rg '*** Begin Patch *** Update File: a.ts'`],
    [`@'\n${body}\n'@ | Set-Content notes.patch`, "@' …"],
    [`$note = @'\n${body}\n'@\n$note | Out-File notes.patch`, "$note = @' …"],
    ['cat fix.patch | apply_patch', 'cat fix.patch | apply_patch'],
  ]) assert.equal(line(command), shown, command);
});

test('the files of a cut patch come from the whole input, and text that only mentions a patch stays text', () => {
  const whole = patch('*** Update File: src/a.ts', ...Array.from({ length: 80 }, (_, index) => `+line number ${index}`), '*** Update File: src/b.ts', '-b');
  const cut = Array.from(whole).slice(0, 1000).join('');
  assert.equal(line(cut), 'Edit a.ts');
  for (const input of [{ command: ['bash', '-lc', whole] }, { command: whole }, { input: whole }, { tool: 'shell', arguments: { cmd: whole } }]) {
    assert.equal(line(cut, { rawInput: JSON.stringify(input) }), 'Edit a.ts of 2');
  }
  assert.equal(line('apply_patch', { rawInput: JSON.stringify({ patch: whole }) }), 'Edit a.ts of 2');
  assert.equal(line('Read notes.md', { rawInput: JSON.stringify({ command: whole }) }), 'Read notes.md');
  assert.equal(line("rg '\\*\\*\\* Begin Patch' docs"), "rg '\\*\\*\\* Begin Patch' docs");
  assert.equal(line('apply_patch --help'), 'apply_patch --help');
  assert.equal(line('apply_patch.py --check'), 'apply_patch.py --check');
});

test('any other command shows its first meaningful line', () => {
  assert.equal(line('npm run build'), 'npm run build');
  assert.equal(line('编辑 auth.ts'), '编辑 auth.ts');
  assert.equal(line("bash -lc 'npm test'"), 'npm test');
  assert.equal(line('`npm test`'), 'npm test');
  assert.equal(line('echo `date` and `id`'), 'echo `date` and `id`');
  assert.equal(line('python __init__.py'), 'python __init__.py');
  assert.equal(line("set -euo pipefail\n# prepare\ncd /work\n\nnode   scripts/check.mjs\nnpm test"), 'node scripts/check.mjs …');
  assert.equal(line("python3 - <<'PY'\nprint(1)\nPY"), "python3 - <<'PY' …");
  assert.equal(line('# only\n# comments'), '# only …');
  assert.equal(line(''), 'c1');
  for (const title of ['a\nb', patch('*** Update File: a.ts'), 'x\u0007y', '\n\n']) assert.doesNotMatch(line(title), /[\n\u0007]/);
});

test('the running line says the verb once and finds the call its title belongs to', () => {
  assert.equal(runningTitleText(call('运行 npm test'), t), 'Running npm test');
  assert.equal(runningTitleText(call(patch('*** Update File: a.ts')), t), 'Running: Edit a.ts');
  const items = [{ kind: 'tool', ...call('same', { callId: 'old' }) }, { kind: 'tool', ...call('same', { callId: 'new' }) }, { kind: 'message', title: 'same' }];
  assert.equal(runningCall(items, 'same').callId, 'new');
  assert.deepEqual(runningCall([], 'gone'), { title: 'gone', callId: 'gone' });
});

test('the details hold the whole command as written, and say so when only its beginning is known', () => {
  const whole = patch('*** Update File: src/a.ts', ...Array.from({ length: 200 }, (_, index) => `+"line" ${index}\t值`));
  const cut = Array.from(whole).slice(0, 1000).join('');
  const from = (extra, terminal) => toolDetail(call(cut, extra), terminal);
  assert.deepEqual(from({ rawInput: JSON.stringify({ command: ['bash', '-lc', whole] }) }), { text: whole, complete: true });
  assert.deepEqual(from({}, whole), { text: whole, complete: true });
  assert.deepEqual(from({ content: [{ type: 'text', text: 'note', truncated: false }, { type: 'text', text: whole, truncated: false }] }), { text: whole, complete: true, contentIndex: 1 });
  // Only the title is there: shown as it is, and marked.
  assert.deepEqual(from({}), { text: cut, complete: false });
  assert.deepEqual(from({ rawInput: JSON.stringify({ command: 'something else' }) }), { text: cut, complete: false });
  assert.equal(detailAddsToHeadline(call(cut), from({})), true);
  // The host cuts a long input too: as much as there is, still marked, with no broken escape at its end.
  const raw = JSON.stringify({ command: ['bash', '-lc', whole] });
  for (let size = 2600; size < 2630; size += 1) {
    const partial = from({ rawInput: `${raw.slice(0, size)}…` });
    assert.equal(partial.complete, false);
    assert.ok(partial.text.length > cut.length && whole.startsWith(partial.text), String(size));
  }
  // A title that lost its line breaks gets them back from the input.
  const script = 'set -e\nnpm run build\nnpm test';
  assert.equal(toolDetail(call(script.replace(/\n/g, ' '), { rawInput: JSON.stringify({ command: script }) })).text, script);
  const plain = call('npm test', { rawInput: JSON.stringify({ command: 'npm test' }) });
  assert.equal(detailAddsToHeadline(plain, toolDetail(plain)), false);
  assert.equal(toolHeadline(plain), toolHeadline(plain));
});

const user = (id, text, turnId) => ({ kind: 'message', id, role: 'user', text, truncated: false, turnId, subagent: null });
const tool = (id, turnId, status = 'completed') => ({ kind: 'tool', id, callId: id, title: id, toolKind: 'read', status, content: [], locations: [], permission: null, turnId, subagent: null, rawInput: null });
const reply = (id, turnId) => ({ kind: 'message', id, role: 'agent', text: 'ok', truncated: false, turnId, subagent: null });
const processes = (timeline) => buildSegments(timeline, { unifiedProcess: true, foldCompletedSubagents: true }).filter((segment) => segment.kind === 'process');
const turnsOf = (timeline) => buildStepTurns(processes(timeline), extractTurnPrompts(timeline));

test('steps are listed by turn: parts of one turn join, and each turn carries its question and counts', () => {
  const timeline = [user('u1', '**First** question\nmore', 't1'), tool('a', 't1'), tool('b', 't1', 'failed'), reply('r1', 't1'), user('u2', 'No tools here', 't2'), reply('r2', 't2'), user('u3', 'Third', 't3'), tool('c', 't3'), reply('r3', 't3')];
  const turns = turnsOf(timeline);
  assert.deepEqual(turns.map(({ index, prompt, steps, failed }) => ({ index, prompt, steps, failed })), [
    { index: 1, prompt: 'First question', steps: 2, failed: 1 }, { index: 2, prompt: 'Third', steps: 1, failed: 0 },
  ]);
  const [first] = processes(timeline);
  const split = buildStepTurns([first, { ...first, id: 'process:later' }], extractTurnPrompts(timeline));
  assert.equal(split.length, 1);
  assert.deepEqual([split[0].segments.length, split[0].steps, split[0].failed], [2, 4, 2]);
  assert.equal(shownStepTurn(turns, turns[0].segments[0].id), turns[0]);
  assert.equal(shownStepTurn(turns, null), turns[1]);
  assert.equal(shownStepTurn(turns, 'gone'), turns[1]);
  assert.equal(shownStepTurn([], null), null);
});

test('a replayed history without turn ids keeps its turns apart, and a turn without a question is still listed', () => {
  const replayed = turnsOf([user('u1', 'One', ''), tool('a', ''), reply('r1', ''), user('u2', 'Two', ''), tool('b', ''), reply('r2', '')]);
  assert.deepEqual(replayed.map((turn) => turn.prompt), ['One', 'Two']);
  const [segment] = processes([user('u1', 'One', 't1'), tool('a', 't1'), reply('r1', 't1')]);
  assert.deepEqual(buildStepTurns([segment], []).map(({ index, prompt, steps }) => ({ index, prompt, steps })), [{ index: 1, prompt: '', steps: 1 }]);
});

test('the desktop views share one title, and the phone does not load it', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  for (const file of ['AcpProcess', 'AcpRunStatus', 'AcpStep', 'AcpToolBody']) assert.match(read(`src/features/sessions/acp/${file}.tsx`), /from '\.\/toolTitle'/, file);
  for (const file of ['timelineModel', 'acpView']) assert.doesNotMatch(read(`src/features/sessions/acp/${file}.ts`), /toolTitle/, file);
});
