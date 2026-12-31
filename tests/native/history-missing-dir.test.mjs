import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';
import { feedbackUrl, programErrorUrl } from './helpers/feedback-module.mjs';

const transpilePath = async rel => (await transformWithOxc(readFileSync(new URL(rel, import.meta.url), 'utf8'), rel)).code;
const transpile = name => transpilePath(`../../src/lib/${name}.ts`);
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

async function loadNative() {
  const [nativeCode, remoteOpsCode, remotePathCode, secretCommandsCode] = await Promise.all([
    transpile('native'),
    transpile('remoteOperations'),
    transpilePath('../../src/features/remote/remotePath.ts'),
    transpile('secretCommands'),
  ]);
  const feedback = await feedbackUrl();
  const code = nativeCode.replace(/^import .+;$/gm, line => {
    if (line.includes('./remoteOperations')) return `const { RemoteOperations, remoteCacheDomain } = await import('${moduleUrl(remoteOpsCode)}');`;
    if (line.includes('../features/remote/remotePath')) return `const { detectRemotePathStyle, isAbsoluteRemotePath, isAnchoredRemotePath, isWindowsAbsolutePath, isWindowsDriveLike, normalizeRemotePath, parseRemoteOs, sameRemotePath } = await import('${moduleUrl(remotePathCode)}');`;
    if (line.includes('./feedback')) return `const { errorMessage, PROGRAM_ERROR_CODE } = await import('${feedback}');`;
    if (line.includes('./programError')) return `const { isProgramError, reportProgramError } = await import('${programErrorUrl}');`;
    if (line.includes('./orderedCommands')) return `const { afterPending, inOrder } = await import('${new URL('../../src/lib/orderedCommands.ts', import.meta.url)}');`;
    if (line.includes('./secretCommands')) return `const { prepareLocalSecretPrompt } = await import('${moduleUrl(secretCommandsCode)}');`;
    if (line.includes('@tauri-apps/api/core')) return 'const invoke = (...args) => globalThis.__historyMissingDirInvoke(...args); const isTauri = () => true;';
    if (line.includes('./onboarding')) return 'const markOnboardingLaunched = () => {};';
    if (line.includes('../i18n')) return "const i18n = { language: 'zh', t: key => key }; const bindLanguagePersist = () => {};";
    if (line.includes('remote/writeReceipts')) return 'const getWriteReceipts = () => []; const getWriteFaults = () => []; const rememberWriteReceipt = () => {}; const unresolvedWrite = () => false; const rememberWriteFault = () => {}; const requestWriteRecovery = () => {};';
    throw new Error(`Unexpected runtime dependency: ${line}`);
  });
  return import(moduleUrl(code));
}

async function loadWorkbenchLaunch() {
  const [launchCode, nativeTypesCode, launchTypesCode] = await Promise.all([
    transpilePath('../../src/features/sessions/workbenchLaunch.ts'),
    transpilePath('../../src/types/native.ts'),
    transpilePath('../../src/types/launch.ts'),
  ]);
  const code = launchCode.replace(/^import .+;$/gm, line => {
    if (line.includes('../../types/native')) return `const { launchYoloSupport, preferredYoloAvailable } = await import('${moduleUrl(nativeTypesCode)}');`;
    if (line.includes('../../types/launch')) return `const { cappedLaunchMode, preferredLaunchMode } = await import('${moduleUrl(launchTypesCode)}');`;
    if (line.includes('../../lib/native')) return 'const native = {}; const nativeAvailable = true;';
    throw new Error(`Unexpected runtime dependency: ${line}`);
  });
  return import(moduleUrl(code));
}

test("history handles missing session directories cleanly", async () => {
  // recent resumes use the permission available for the actual route and never exceed the mode on screen
  await (async() => {
  const { recentResumePlan } = await loadWorkbenchLaunch();
  const session = { toolId: 'example', nativeId: 'thread-1', cwd: '/work', projectId: 'p1' };
  const settings = { interaction: 'acp', cliMode: 'yolo' };
  const descriptor = {
    launchForm: 'terminal',
    yoloAvailable: false,
    acp: { state: 'ready', entry: { capabilities: { resume: true }, yolo: { modeId: 'fast' } } },
  };
  const shown = recentResumePlan(descriptor, settings, session);
  assert.equal(shown.mode, 'yolo');
  assert.equal(shown.request.mode, shown.mode);
  assert.equal(shown.request.interaction, 'acp');
  assert.equal(shown.request.resumeNativeId, 'thread-1');
  for (const [cliMode, limit] of [['yolo', 'normal'], ['normal', 'yolo']]) {
    const plan = recentResumePlan(descriptor, { ...settings, cliMode }, session, limit);
    assert.equal(plan.mode, 'normal');
    assert.equal(plan.request.mode, plan.mode);
  }
  const fallback = recentResumePlan(descriptor, settings, { ...session, cwd: '' }, shown.mode);
  assert.deepEqual(fallback, { request: null, mode: 'normal' });

  const terminal = { ...descriptor, yoloAvailable: true, acp: { state: 'unsupported' } };
  assert.deepEqual(recentResumePlan(terminal, settings, session), { request: null, mode: 'yolo' });
  assert.deepEqual(recentResumePlan(terminal, settings, session, 'normal'), { request: null, mode: 'normal' });
  assert.deepEqual(recentResumePlan(terminal, null, session, 'yolo'), { request: null, mode: 'normal' });
  })();

  // historyConversationRequest prioritizes directoryOverride, then effectiveCwd, then session.cwd
  await (async() => {
  const { historyConversationRequest } = await loadWorkbenchLaunch();
  const descriptor = {
    id: 'codex',
    launchForm: 'cli',
    yoloAvailable: true,
    acp: {
      state: 'ready',
      entry: {
        capabilities: { resume: true },
        yolo: { available: true, reason: '' },
      },
    },
  };
  const settings = { interaction: 'acp', interactionError: null };
  const session = {
    toolId: 'codex',
    nativeId: 'thread-9988',
    cwd: '/deleted/original',
    effectiveCwd: '/linked/project',
    projectId: 'proj-1',
  };

  const withOverride = historyConversationRequest(descriptor, settings, session, 'normal', '/picked/dir');
  assert.equal(withOverride?.directory, '/picked/dir');
  assert.equal(withOverride?.projectId, null);
  assert.equal(withOverride?.resumeNativeId, 'thread-9988');
  assert.equal(withOverride?.interaction, 'acp');

  const withEffective = historyConversationRequest(descriptor, settings, session, 'normal');
  assert.equal(withEffective?.directory, '/linked/project');
  assert.equal(withEffective?.projectId, 'proj-1');

  const fallbackOriginal = historyConversationRequest(
    descriptor,
    settings,
    { ...session, effectiveCwd: null },
    'normal',
  );
  assert.equal(fallbackOriginal?.directory, '/deleted/original');
  assert.equal(fallbackOriginal?.projectId, 'proj-1');

  const noDir = historyConversationRequest(
    descriptor,
    settings,
    { ...session, cwd: null, effectiveCwd: null },
    'normal',
  );
  assert.equal(noDir, null);
  })();

  // native history commands forward optional directoryOverride and recreateMissingDir while keeping legacy payloads minimal
  await (async() => {
  const calls = [];
  globalThis.__historyMissingDirInvoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'copy_history_resume_command') return 'codex resume thread-1';
    if (name === 'resume_history_session') return { status: 'terminal_requested', mode: args.mode };
    return null;
  };
  try {
    const { native } = await loadNative();
    await native.copyHistoryResumeCommand('hist-1', 'normal');
    await native.copyHistoryResumeCommand('hist-1', 'normal', '/picked/dir');
    await native.resumeHistorySession('hist-1', 'normal');
    await native.resumeHistorySession('hist-1', 'normal', '/picked/dir');
    await native.resumeHistorySession('hist-1', 'yolo', null, true);
    await native.recreateHistoryDirectory('hist-1');

    assert.deepEqual(calls, [
      { name: 'copy_history_resume_command', args: { id: 'hist-1', mode: 'normal' } },
      { name: 'copy_history_resume_command', args: { id: 'hist-1', mode: 'normal', directoryOverride: '/picked/dir' } },
      { name: 'resume_history_session', args: { id: 'hist-1', mode: 'normal' } },
      { name: 'resume_history_session', args: { id: 'hist-1', mode: 'normal', directoryOverride: '/picked/dir' } },
      { name: 'resume_history_session', args: { id: 'hist-1', mode: 'yolo', recreateMissingDir: true } },
      { name: 'set_history_project', args: { id: 'hist-1', projectId: null, recreateMissingDir: true } },
    ]);
  } finally {
    delete globalThis.__historyMissingDirInvoke;
  }
  })();
});
