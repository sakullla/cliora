import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Guards no browser test fails without yet. Replace a line with a test of the behavior when one is written.
const read = (file) => readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');

test('workbench guards without a browser test stay in place', () => {
  const process = read('features/sessions/acp/AcpProcess.tsx');
  assert.match(process, /choice \?\? \(detail \|\| hasLiveBlockingCard\)/, 'a waiting card opens its steps');
  assert.match(process, /observer\.disconnect\(\);\s*onTailOpenChange\(false\);/, 'steps that go away no longer count as open');

  assert.match(read('features/sessions/acp/AcpAskUserDock.tsx'), /if \(hasAsk && !hasApprovals && activeSection !== 'ask'\) \{\s*setActiveSection\('ask'\);/, 'the dock turns to the question once no approval is left');

  const launcher = read('features/sessions/WorkbenchLauncher.tsx');
  assert.match(launcher, /sessions\.acpPresetSaveFailed/, 'a preset that was not saved says so');
  assert.match(launcher, /sessions\.acpPresetDeleteFailed/, 'a preset that was not deleted says so');

  const workbench = read('features/sessions/SessionWorkbench.tsx');
  assert.match(workbench, /function startRenameSession\([\s\S]*?if \(focusMode\) setFocusMode\(false\);/, 'renaming leaves focus mode, which hides the field');
  assert.match(workbench, /if \(!active \|\| launcherOpen\) setWorktreeMenuOpen\(false\);/, 'the worktree menu closes under the launcher');
  assert.match(read('features/sessions/SessionRail.tsx'), /CSS\.escape\(current\.group\)/, 'a group with quotes in its path can be dragged');

  assert.doesNotMatch(read('features/sessions/GlobalInboxPopover.tsx'), /if \(totalCount === 0\) return null;/, 'an empty inbox keeps its place in the bar');
  assert.match(read('App.tsx'), /const registerWorkbenchPaletteCommands = useCallback\([\s\S]*?prev\.length === 0 && items\.length === 0/, 'registering no commands again renders nothing');
});
