import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';

const transpile = async rel => (await transformWithOxc(readFileSync(new URL(rel, import.meta.url), 'utf8'), rel)).code;
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

const remotePath = await import(moduleUrl(await transpile('../../src/features/remote/remotePath.ts')));

async function loadFeedback() {
  const code = (await transpile('../../src/lib/feedback.ts')).replace(/^import .+;$/gm, line => {
    if (line.includes('../i18n')) {
      return "const i18n = { language: 'zh', resolvedLanguage: 'zh', t: key => key };";
    }
    throw new Error(`Unexpected runtime dependency: ${line}`);
  });
  return import(moduleUrl(code));
}

test("POSIX and Windows remote path normalization, joins, parents, and breadcrumbs", () => {
  // POSIX path normalization, joining, parent, baseName, breadcrumbs, and childOnTheWay
  (() => {
  assert.equal(remotePath.normalizeRemotePath('/srv//project/./app/', 'posix'), '/srv/project/app');
  assert.equal(remotePath.normalizeRemotePath('///', 'posix'), '/');
  assert.equal(remotePath.normalizeRemotePath('/srv/my project/', 'posix'), '/srv/my project');
  assert.equal(remotePath.isRemoteRoot('/', 'posix'), true);
  assert.equal(remotePath.isRemoteRoot('/srv', 'posix'), false);
  assert.equal(remotePath.remoteJoin('/', 'srv', 'posix'), '/srv');
  assert.equal(remotePath.remoteJoin('/srv', 'my app', 'posix'), '/srv/my app');
  assert.equal(remotePath.remoteParent('/srv/my app', 'posix'), '/srv');
  assert.equal(remotePath.remoteParent('/srv', 'posix'), '/');
  assert.equal(remotePath.remoteParent('/', 'posix'), '/');
  assert.equal(remotePath.remoteBaseName('/srv/my app', 'posix'), 'my app');
  assert.equal(remotePath.remoteBaseName('/', 'posix'), '');
  assert.deepEqual(remotePath.remotePathSegments('/srv/work', 'posix'), [
    { label: '/', path: '/', isRoot: true },
    { label: 'srv', path: '/srv', isRoot: false },
    { label: 'work', path: '/srv/work', isRoot: false },
  ]);
  assert.equal(remotePath.childOnTheWay('/srv', '/srv/work/sub', 'posix'), '/srv/work');
  assert.equal(remotePath.childOnTheWay('/', '/srv/work', 'posix'), '/srv');
  })();

  // Windows path normalization, drives, joining, parent, breadcrumbs, completion, and childOnTheWay
  (() => {
  assert.equal(remotePath.normalizeRemotePath('c:/Users//Alice Smith/./work/', 'windows'), 'C:\\Users\\Alice Smith\\work');
  assert.equal(remotePath.normalizeRemotePath('d:', 'windows'), 'D:\\');
  assert.equal(remotePath.normalizeRemotePath('d:/', 'windows'), 'D:\\');
  assert.equal(remotePath.isRemoteRoot('C:\\', 'windows'), true);
  assert.equal(remotePath.isRemoteRoot('C:\\Users', 'windows'), false);
  assert.equal(remotePath.remoteDriveRoot('c:/Users/Alice'), 'C:\\');
  assert.equal(remotePath.remoteDriveRoot('/srv/work'), null);
  assert.equal(remotePath.remoteJoin('C:\\', 'Users', 'windows'), 'C:\\Users');
  assert.equal(remotePath.remoteJoin('C:\\Users', 'Alice Smith', 'windows'), 'C:\\Users\\Alice Smith');
  assert.equal(remotePath.remoteParent('C:\\Users\\Alice', 'windows'), 'C:\\Users');
  assert.equal(remotePath.remoteParent('C:\\Users', 'windows'), 'C:\\');
  assert.equal(remotePath.remoteParent('C:\\', 'windows'), 'C:\\');
  assert.equal(remotePath.remoteBaseName('C:\\Users\\Alice', 'windows'), 'Alice');
  assert.equal(remotePath.remoteBaseName('C:\\', 'windows'), '');
  assert.deepEqual(remotePath.remotePathSegments('c:/Users/Alice', 'windows'), [
    { label: 'C:\\', path: 'C:\\', isRoot: true },
    { label: 'Users', path: 'C:\\Users', isRoot: false },
    { label: 'Alice', path: 'C:\\Users\\Alice', isRoot: false },
  ]);
  assert.equal(remotePath.childOnTheWay('C:\\', 'c:\\users\\alice', 'windows'), 'C:\\users');
  assert.equal(remotePath.childOnTheWay('C:\\Users', 'C:\\users\\Alice\\work', 'windows'), 'C:\\Users\\Alice');
  assert.deepEqual(remotePath.remoteParentAndPartial('C:\\Users\\Al', 'windows'), { parent: 'C:\\Users', partial: 'Al' });
  assert.deepEqual(remotePath.remoteParentAndPartial('c:/Us', 'windows'), { parent: 'C:\\', partial: 'Us' });
  assert.deepEqual(remotePath.remoteParentAndPartial('/srv/pro', 'posix'), { parent: '/srv', partial: 'pro' });
  })();

  // folder name and path validation enforce POSIX and Windows rules including reserved names and illegal chars
  (() => {
  assert.deepEqual(remotePath.validateRemoteFolderName('my project', 'posix'), { valid: true });
  assert.deepEqual(remotePath.validateRemoteFolderName('CON', 'posix'), { valid: true });
  assert.deepEqual(remotePath.validateRemoteFolderName('a/b', 'posix'), { valid: false, reason: 'separator' });
  assert.deepEqual(remotePath.validateRemoteFolderName('..', 'posix'), { valid: false, reason: 'traversal' });

  assert.deepEqual(remotePath.validateRemoteFolderName('My Project', 'windows'), { valid: true });
  assert.deepEqual(remotePath.validateRemoteFolderName('bad:name', 'windows'), { valid: false, reason: 'illegal_char' });
  assert.deepEqual(remotePath.validateRemoteFolderName('bad*name', 'windows'), { valid: false, reason: 'illegal_char' });
  assert.deepEqual(remotePath.validateRemoteFolderName('bad|name', 'windows'), { valid: false, reason: 'illegal_char' });
  assert.deepEqual(remotePath.validateRemoteFolderName('CON', 'windows'), { valid: false, reason: 'reserved_name' });
  assert.deepEqual(remotePath.validateRemoteFolderName('nul.txt', 'windows'), { valid: false, reason: 'reserved_name' });
  assert.deepEqual(remotePath.validateRemoteFolderName('COM1', 'windows'), { valid: false, reason: 'reserved_name' });
  assert.deepEqual(remotePath.validateRemoteFolderName('LPT9.log', 'windows'), { valid: false, reason: 'reserved_name' });
  assert.deepEqual(remotePath.validateRemoteFolderName('trailing.', 'windows'), { valid: false, reason: 'trailing_dot_or_space' });
  assert.deepEqual(remotePath.validateRemoteFolderName('trailing ', 'windows'), { valid: false, reason: 'trailing_dot_or_space' });

  assert.equal(remotePath.validateRemotePath('C:\\Users\\Alice Smith\\proj', 'windows').valid, true);
  assert.equal(remotePath.validateRemotePath('\\\\server\\share\\dir', 'windows').valid, false);
  assert.equal(remotePath.validateRemotePath('C:relative\\dir', 'windows').valid, false);
  assert.equal(remotePath.validateRemotePath('C:\\Users\\..\\Windows', 'windows').valid, false);
  assert.equal(remotePath.validateRemotePath('C:\\Users\\CON', 'windows').valid, false);
  assert.equal(remotePath.validateRemotePath('~/work', 'posix').valid, false);
  assert.equal(remotePath.validateRemotePath('/srv/../etc', 'posix').valid, false);
  assert.equal(remotePath.validateRemotePath('$APPDATA/devin/config.json', 'windows').valid, true);
  })();
});

test("remote path validation, traversal guards, and feedback formatting", async () => {
  // path comparison and start path follow remote platform style without reading navigator.platform
  (() => {
  // POSIX stays case-sensitive; Windows folds case, slashes, and extended prefix.
  assert.equal(remotePath.sameRemotePath('/srv/App', '/srv/app'), false);
  assert.equal(remotePath.sameRemotePath('/srv/App/', '/srv/App'), true);
  assert.equal(remotePath.sameRemotePath('C:\\Users\\Alice\\App', 'c:/users/alice/app/'), true);
  assert.equal(remotePath.sameRemotePath('\\\\?\\C:\\Users\\Alice', 'c:\\users\\alice'), true);
  assert.equal(remotePath.sameRemotePath('C:\\App', '/App'), false);

  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: null }, { pathStyle: 'windows', home: 'C:\\Users\\Alice', drives: ['C:\\', 'D:\\'] }), 'C:\\Users\\Alice');
  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: null }, { pathStyle: 'windows', drives: ['D:\\'] }), 'D:\\');
  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: 'd:/work/' }, null), 'D:\\work');
  assert.equal(remotePath.remoteStartPath({ user: 'root', defaultPath: null }, null), '/root');
  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: null }, null), '/home/alice');

  const cliMarksSource = readFileSync(new URL('../../src/features/library/CliMarks.tsx', import.meta.url), 'utf8');
  assert.equal(cliMarksSource.includes('navigator.platform'), false, 'CliMarks must not depend on local navigator.platform');
  })();

  // feedback extracts all structured remote agent failure stages and preserves download metadata
  await (async() => {
  const feedback = await loadFeedback();
  for (const stage of [
    'agent_unsupported_platform',
    'agent_download_failed',
    'agent_verify_failed',
    'agent_remote_permission',
    'agent_handshake_failed',
  ]) {
    assert.equal(feedback.isRemoteAgentErrorStage(stage), true);
    const extracted = feedback.extractRemoteAgentFailure({
      code: 'remote_error',
      message: `stage ${stage}`,
      action: 'retry or import',
      remote: {
        code: `remote_${stage}`,
        stage,
        reason: stage,
        message: `detail ${stage}`,
        action: 'follow guidance',
        requestId: 'r1',
        targetId: 't1',
        targetRevision: 2,
        outcome: 'failed',
        retryable: stage === 'agent_download_failed',
        exitCode: null,
        agentTarget: stage === 'agent_download_failed' ? 'x86_64-unknown-linux-musl' : undefined,
        releaseUrl: stage === 'agent_download_failed' ? 'https://github.com/sakullla/cliora/releases/tag/v0.4.189' : undefined,
      },
    });
    assert.ok(extracted);
    assert.equal(extracted.stage, stage);
    if (stage === 'agent_download_failed') {
      assert.equal(extracted.agentTarget, 'x86_64-unknown-linux-musl');
      assert.match(extracted.releaseUrl, /releases/);
    }
  }
  assert.equal(feedback.extractRemoteAgentFailure({ code: 'remote_error', remote: { stage: 'connect', reason: 'connect' } }), null);
  })();

  // invalid-path detection matches real Rust RemoteError::InvalidPath and guessed POSIX start handles tilde defaultPath
  (() => {
  // Real Rust commands::native_error("远程路径无效") has code='native_error' and no .remote envelope.
  assert.equal(remotePath.isRemoteInvalidPathError({
    code: 'native_error',
    message: '远程路径无效',
    action: '检查工具版本、原生文件和作用范围后重试；原配置不会自动清空。',
    data_directory: null,
  }), true);
  assert.equal(remotePath.isRemoteInvalidPathError('远程路径无效'), true);
  assert.equal(remotePath.isRemoteInvalidPathError({ code: 'invalid_path', message: 'bad' }), true);
  assert.equal(remotePath.isRemoteInvalidPathError({ remote: { reason: 'invalid_path', message: '' } }), true);
  assert.equal(remotePath.isRemoteInvalidPathError({ message: 'Windows path requires drive prefix' }), true);

  // Unrelated remote failures must not trigger the Windows root-probe fallback.
  assert.equal(remotePath.isRemoteInvalidPathError({
    code: 'remote_error',
    message: '远程目录不存在',
    remote: { reason: 'directory_missing', message: 'not found' },
  }), false);
  assert.equal(remotePath.isRemoteInvalidPathError({
    code: 'remote_error',
    message: 'permission denied',
    remote: { reason: 'permission', message: 'permission denied' },
  }), false);
  assert.equal(remotePath.isRemoteInvalidPathError(null), false);

  // Unprobed hosts with empty or tilde defaultPath start from guessed /home/<user> and allow Windows fallback.
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: null }, undefined, null), true);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '' }, '', null), true);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '~' }, '', null), true);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '~/projects' }, '', null), true);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '~' }, '~', null), true);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '/srv/app' }, '', null), false);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: 'C:\\Work' }, '', null), false);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: null }, '/srv/app', null), false);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: null }, '', { os: 'linux', pathStyle: 'posix' }), false);
  assert.equal(remotePath.isGuessedPosixStartPath({ defaultPath: '~' }, '', { os: 'windows', pathStyle: 'windows', drives: ['C:\\'] }), false);
  })();

  // observed host platform locks picker pathStyle and rejects cross-OS navigation targets and stale defaults
  (() => {
  const winPlatform = { os: 'windows', pathStyle: 'windows', home: 'C:\\Users\\Alice', drives: ['C:\\', 'D:\\'] };
  const linuxPlatform = { os: 'linux', pathStyle: 'posix', home: '/home/alice' };

  // Known Windows host stays locked to Windows even with stale POSIX cwd/initialPath/defaultPath.
  assert.equal(remotePath.resolvePickerPathStyle({ platform: winPlatform, cwd: '/tmp', initialPath: '/srv', defaultPath: '/home/alice' }), 'windows');
  assert.equal(remotePath.resolvePickerNavigationTarget('/tmp', { platform: winPlatform, fallbackStyle: 'windows' }), null);
  assert.deepEqual(remotePath.resolvePickerNavigationTarget('d:/work/', { platform: winPlatform, fallbackStyle: 'windows' }), {
    path: 'D:\\work',
    style: 'windows',
  });
  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: '/home/alice' }, winPlatform), 'C:\\Users\\Alice');

  // Known POSIX host stays locked to POSIX and rejects Windows drive paths instead of flipping the UI.
  assert.equal(remotePath.resolvePickerPathStyle({ platform: linuxPlatform, cwd: 'C:\\Users', initialPath: 'D:\\work', defaultPath: 'C:\\' }), 'posix');
  assert.equal(remotePath.resolvePickerNavigationTarget('C:\\Users', { platform: linuxPlatform, fallbackStyle: 'posix' }), null);
  assert.deepEqual(remotePath.resolvePickerNavigationTarget('/var/log/', { platform: linuxPlatform, fallbackStyle: 'posix' }), {
    path: '/var/log',
    style: 'posix',
  });
  assert.equal(remotePath.remoteStartPath({ user: 'alice', defaultPath: 'C:\\Users\\Alice' }, linuxPlatform), '/home/alice');

  // While platform is unobserved (null), path-based inference still allows switching styles.
  assert.equal(remotePath.resolvePickerPathStyle({ platform: null, cwd: '/home/alice' }), 'posix');
  assert.equal(remotePath.resolvePickerPathStyle({ platform: null, cwd: 'C:\\Users\\Alice' }), 'windows');
  assert.deepEqual(remotePath.resolvePickerNavigationTarget('C:\\Users\\Alice', { platform: null, fallbackStyle: 'posix' }), {
    path: 'C:\\Users\\Alice',
    style: 'windows',
  });
  assert.deepEqual(remotePath.resolvePickerNavigationTarget('/srv/work', { platform: null, fallbackStyle: 'windows' }), {
    path: '/srv/work',
    style: 'posix',
  });
  })();
});
