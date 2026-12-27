import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import gate from '../../.github/scripts/wait-for-main-ci.cjs';
import {
  MANIFEST_FILENAME,
  MANIFEST_SIGNATURE_FILENAME,
  REMOTE_AGENT_PROTOCOL_VERSION,
  REMOTE_AGENT_TARGETS,
  archiveFilename,
  assertDesktopConfigExcludesRemoteAgent,
  assertStaticLinuxAgent,
  createTarGz,
  createZip,
  elfInterpreter,
  generateReleaseManifest,
  getTargetSpec,
  packRemoteAgent,
  parseMinisignPubkey,
  readCargoPackageVersion,
  readDefaultPubkey,
  readDefaultVersion,
  readTarGz,
  readZip,
  signedManifestMessage,
  verifyMinisignSignature,
  verifyReleaseAssetNames,
  verifyRemoteAgentArchive,
} from '../../scripts/pack-remote-agent.mjs';
import {
  MOBILE_RELAY_TARGETS,
  OPTIONAL_ANDROID_FEATURES,
  REQUIRED_ANDROID_PERMISSIONS,
  REQUIRED_IOS_PLIST_STRINGS,
  checkMobileVersions,
  mobileAndroidApkFilename,
  mobileIosIpaFilename,
  mobileRelayArchiveFilename,
  mobileReleaseAssetNames,
  packMobileRelay,
  patchAndroidManifest,
  patchIosInfoPlist,
  verifyMobileRelayArchive,
  verifyMobileReleaseAssetNames,
} from '../../scripts/mobile-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pack-remote-agent.mjs');
const TAURI_CLI = path.join(REPO_ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

function generateTestKeypair(dir, password = '') {
  const keyPath = path.join(dir, password ? 'encrypted.key' : 'plain.key');
  const args = [TAURI_CLI, 'signer', 'generate', '-w', keyPath, '--ci'];
  if (password) {
    args.push('-p', password);
  }
  execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    keyPath,
    privateKey: fs.readFileSync(keyPath, 'utf8').trim(),
    publicKey: fs.readFileSync(`${keyPath}.pub`, 'utf8').trim(),
  };
}

const { waitForMainCi } = gate;
const success = {
  id: 1, head_sha: 'commit', head_branch: 'main', event: 'push',
  status: 'completed', conclusion: 'success', html_url: 'https://example.com/run/1',
};

function fixture(pages, status = 'identical') {
  let calls = 0;
  return {
    repo: { owner: 'owner', repo: 'repo' }, sha: 'commit', attempts: pages.length,
    log() {}, async sleep(ms) { assert.equal(ms, 15_000); },
    github: { rest: {
      actions: { async listWorkflowRuns(request) {
        assert.equal(request.workflow_id, 'ci.yml');
        assert.equal(request.branch, 'main');
        assert.equal(request.event, 'push');
        assert.equal(request.head_sha, 'commit');
        return { data: { workflow_runs: pages[calls++] } };
      } },
      repos: { async compareCommitsWithBasehead(request) {
        assert.equal(request.basehead, 'commit...main');
        return { data: { status } };
      } },
    } },
  };
}

test('waits for the exact main commit to finish CI before allowing release', async () => {
  const result = await waitForMainCi(fixture([[], [{ ...success, status: 'in_progress' }], [success]]));
  assert.equal(result.id, 1);
});

test('rejects unsuccessful completed main runs', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', null]) {
    await assert.rejects(waitForMainCi(fixture([[{ ...success, conclusion }]])), /did not succeed/);
  }
});

test('does not accept a different commit, branch, or PR', async () => {
  for (const overrides of [{ head_sha: 'other' }, { head_branch: 'feature' }, { event: 'pull_request' }]) {
    await assert.rejects(waitForMainCi(fixture([[{ ...success, ...overrides }]])), /Timed out/);
  }
});

test('a newer failure overrides an older successful run', async () => {
  await assert.rejects(waitForMainCi(fixture([[success, { ...success, id: 2, conclusion: 'failure' }]])), /did not succeed/);
});

test('a newer pending run must finish even when an older run succeeded', async () => {
  const pending = { ...success, id: 2, status: 'queued', conclusion: null };
  await assert.rejects(waitForMainCi(fixture([[pending, success]])), /Timed out/);
  const result = await waitForMainCi(fixture([[pending, success], [{ ...success, id: 2 }, success]]));
  assert.equal(result.id, 2);
});

test('rejects commits removed from main and accepts tested ancestors of main', async () => {
  for (const status of ['diverged', 'behind']) {
    await assert.rejects(waitForMainCi(fixture([[success]], status)), /no longer on main/);
  }
  assert.equal((await waitForMainCi(fixture([[success]], 'ahead'))).id, 1);
});

test('missing main CI times out without allowing release', async () => {
  await assert.rejects(waitForMainCi(fixture([[], []])), /Timed out/);
});

test('API errors fail closed instead of allowing release', async () => {
  const input = fixture([[success]]);
  input.github.rest.actions.listWorkflowRuns = async () => { throw new Error('API unavailable'); };
  await assert.rejects(waitForMainCi(input), /API unavailable/);
});

test("default gate allows a full 60 minutes before the final check", async () => {
  const options = fixture([...Array.from({ length: 240 }, () => []), [success]]);
  delete options.attempts;
  let elapsed = 0;
  options.sleep = async (ms) => { elapsed += ms; };
  assert.equal((await waitForMainCi(options)).id, 1);
  assert.equal(elapsed, 60 * 60 * 1000);
});

test('packs, signs, verifies all supported remote agent targets and generates signed release manifest', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-pack-agent-test-'));
  try {
    const version = readDefaultVersion(REPO_ROOT);
    const plainKey = generateTestKeypair(tmpDir, '');
    const encryptedKey = generateTestKeypair(tmpDir, 'cliora-release-passphrase');
    const outDir = path.join(tmpDir, 'dist');

    for (const [index, spec] of REMOTE_AGENT_TARGETS.entries()) {
      const binPath = path.join(tmpDir, `${spec.triple}-${spec.binaryName}`);
      fs.writeFileSync(binPath, Buffer.from(`cliora-remote-agent-test-binary-${spec.triple}-${index}`));
      const useEncrypted = index === REMOTE_AGENT_TARGETS.length - 1;
      const key = useEncrypted ? encryptedKey : plainKey;

      const packed = packRemoteAgent({
        repoRoot: REPO_ROOT,
        target: spec.triple,
        binaryPath: binPath,
        version,
        expectedTag: `v${version}`,
        checkCargoVersion: true,
        outDir,
        privateKey: key.privateKey,
        password: useEncrypted ? 'cliora-release-passphrase' : '',
        pubkey: key.publicKey,
      });

      assert.equal(packed.target, spec.triple);
      assert.equal(packed.version, version);
      assert.equal(packed.protocol, REMOTE_AGENT_PROTOCOL_VERSION);
      assert.equal(packed.archiveName, archiveFilename(version, spec.triple));
      assert.equal(packed.binaryName, spec.binaryName);

      // Verify exact archive entries (strictly 3 files, no stray metadata).
      const archiveBytes = fs.readFileSync(packed.archivePath);
      const entries = spec.archiveExt === 'zip' ? readZip(archiveBytes) : readTarGz(archiveBytes);
      assert.deepEqual(
        entries.map((entry) => entry.name).sort(),
        [spec.binaryName, 'manifest.json', 'manifest.json.sig'].sort(),
      );
      const manifestJson = JSON.parse(entries.find((e) => e.name === 'manifest.json').data.toString('utf8'));
      assert.deepEqual(manifestJson, {
        version,
        protocol: REMOTE_AGENT_PROTOCOL_VERSION,
        target: spec.triple,
        sha256: packed.binarySha256,
      });

      // Re-pack the encrypted target with plainKey as well so all targets share one release authority for manifest generation.
      if (useEncrypted) {
        packRemoteAgent({
          repoRoot: REPO_ROOT,
          target: spec.triple,
          binaryPath: binPath,
          version,
          outDir,
          privateKey: plainKey.privateKey,
          password: '',
          pubkey: plainKey.publicKey,
        });
      }
    }

    // Generate aggregate manifest + .minisig via CLI and verify via CLI.
    const manifestPath = path.join(outDir, MANIFEST_FILENAME);
    const sigPath = path.join(outDir, MANIFEST_SIGNATURE_FILENAME);
    execFileSync(
      process.execPath,
      [
        PACK_SCRIPT,
        'manifest',
        '--dir', outDir,
        '--version', version,
        '--tag', `v${version}`,
        '--repo', 'sakullla/cliora',
        '--out', manifestPath,
        '--pubkey', plainKey.publicKey,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TAURI_SIGNING_PRIVATE_KEY: plainKey.privateKey,
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    assert.ok(fs.existsSync(manifestPath));
    assert.ok(fs.existsSync(sigPath));
    assert.equal(fs.existsSync(`${manifestPath}.sig`), false, 'manifest signature must use .minisig, not .sig');

    execFileSync(
      process.execPath,
      [
        PACK_SCRIPT,
        'verify-manifest',
        '--manifest', manifestPath,
        '--signature', sigPath,
        '--version', version,
        '--pubkey', plainKey.publicKey,
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(parsedManifest.version, version);
    assert.equal(parsedManifest.protocol, REMOTE_AGENT_PROTOCOL_VERSION);
    assert.deepEqual(
      Object.keys(parsedManifest.targets),
      REMOTE_AGENT_TARGETS.map((entry) => entry.triple),
    );
    for (const spec of REMOTE_AGENT_TARGETS) {
      const targetEntry = parsedManifest.targets[spec.triple];
      assert.equal(targetEntry.archive, archiveFilename(version, spec.triple));
      assert.equal(
        targetEntry.url,
        `https://github.com/sakullla/cliora/releases/download/v${version}/${archiveFilename(version, spec.triple)}`,
      );
      assert.match(targetEntry.archiveSha256, /^[0-9a-f]{64}$/);
      assert.match(targetEntry.binarySha256, /^[0-9a-f]{64}$/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rejects tampered archives, wrong keys, extra entries, and missing targets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-pack-reject-test-'));
  try {
    const version = readDefaultVersion(REPO_ROOT);
    const keyA = generateTestKeypair(tmpDir, '');
    const keyB = generateTestKeypair(tmpDir, 'other-key');
    const outDir = path.join(tmpDir, 'dist');
    const binPath = path.join(tmpDir, 'cliora-remote-agent');
    fs.writeFileSync(binPath, Buffer.from('authentic-linux-agent'));

    const packed = packRemoteAgent({
      repoRoot: REPO_ROOT,
      target: 'x86_64-unknown-linux-musl',
      binaryPath: binPath,
      version,
      outDir,
      privateKey: keyA.privateKey,
      pubkey: keyA.publicKey,
    });

    // Wrong public key fails verification.
    assert.throws(
      () => verifyRemoteAgentArchive(packed.archivePath, { pubkey: keyB.publicKey }),
      /key ID|verification failed/i,
    );

    // Tampered binary inside tar.gz fails SHA-256 verification.
    const entries = readTarGz(fs.readFileSync(packed.archivePath));
    const tamperedTar = createTarGz(
      entries.map((entry) => (
        entry.name === 'cliora-remote-agent'
          ? { name: entry.name, data: Buffer.from('tampered-binary'), mode: 0o755 }
          : { name: entry.name, data: entry.data, mode: 0o644 }
      )),
    );
    const tamperedTarPath = path.join(tmpDir, 'tampered.tar.gz');
    fs.writeFileSync(tamperedTarPath, tamperedTar);
    assert.throws(
      () => verifyRemoteAgentArchive(tamperedTarPath, { pubkey: keyA.publicKey }),
      /SHA-256 mismatch/,
    );

    // Unexpected extra entry (e.g. macOS ._cliora-remote-agent) is rejected.
    const extraEntryTar = createTarGz([
      ...entries.map((entry) => ({ name: entry.name, data: entry.data, mode: 0o644 })),
      { name: '._cliora-remote-agent', data: Buffer.from('appledouble'), mode: 0o644 },
    ]);
    const extraPath = path.join(tmpDir, 'extra.tar.gz');
    fs.writeFileSync(extraPath, extraEntryTar);
    assert.throws(
      () => verifyRemoteAgentArchive(extraPath, { pubkey: keyA.publicKey }),
      /Unexpected file/,
    );

    // Tampered binary inside zip fails SHA-256 verification.
    const winBinPath = path.join(tmpDir, 'cliora-remote-agent.exe');
    fs.writeFileSync(winBinPath, Buffer.from('authentic-windows-agent'));
    const packedWin = packRemoteAgent({
      repoRoot: REPO_ROOT,
      target: 'x86_64-pc-windows-msvc',
      binaryPath: winBinPath,
      version,
      outDir,
      privateKey: keyA.privateKey,
      pubkey: keyA.publicKey,
    });
    const winEntries = readZip(fs.readFileSync(packedWin.archivePath));
    const tamperedZip = createZip(
      winEntries.map((entry) => (
        entry.name === 'cliora-remote-agent.exe'
          ? { name: entry.name, data: Buffer.from('tampered-win'), mode: 0o755 }
          : { name: entry.name, data: entry.data, mode: 0o644 }
      )),
    );
    const tamperedZipPath = path.join(tmpDir, 'tampered.zip');
    fs.writeFileSync(tamperedZipPath, tamperedZip);
    assert.throws(
      () => verifyRemoteAgentArchive(tamperedZipPath, { pubkey: keyA.publicKey }),
      /SHA-256 mismatch/,
    );

    // Aggregate manifest generation fails when any supported platform is missing.
    assert.throws(
      () => generateReleaseManifest({
        repoRoot: REPO_ROOT,
        dir: outDir,
        version,
        tag: `v${version}`,
        repo: 'sakullla/cliora',
        privateKey: keyA.privateKey,
        pubkey: keyA.publicKey,
      }),
      /Missing remote agent archive/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifies Rust agent_store.rs minisign test vectors for cross-implementation parity', () => {
  const testPubkey = 'RWQRIjNEVWZ3iCW03jCXMxfj4ZtLhjL47nAemOZMn4pQehOopvlm/edL';
  const linuxDigest = '4fe57748658d6b9cbee5533af5dffb27b9c334451887186a477115daddc2e0d3';
  const linuxSigB64 = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIGNsaW9yYSB0ZXN0IGtleQpSVVFSSWpORVZXWjNpTGRHTlJIWER2QnByajNZZCtsaitDclZsZ1VldUV2U1hmdHRKUkZMb0d6RjduTm91SVJWZXhzU1kvZUsrM2wwZGF4MXNrOU9Gc1ZqK1pyNzREYnF5QTQ9CnRydXN0ZWQgY29tbWVudDogdGltZXN0YW1wOjE3OTUyMTIzMDEJZmlsZTptYW5pZmVzdC5qc29uCmFPOG5adCtvRDZDME1DNmxjTVZqZFk0MlhEZFh4dy93Q29FT3JYNmZhdzRhL3c4UGZrMS9zNFUrSHd1K2VtV0JHaXBwZEFZd2toaFR5T2Z3emcrU0RnPT0K';
  const msg = Buffer.from(signedManifestMessage('0.4.189', 'x86_64-unknown-linux-musl', linuxDigest), 'utf8');
  verifyMinisignSignature(testPubkey, msg, linuxSigB64);

  // Confirm production pubkey in tauri.conf.json matches agent_store.rs CLIORA_AGENT_PUBKEY.
  const { keyLine } = parseMinisignPubkey(readDefaultPubkey(REPO_ROOT));
  const agentStoreSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src-tauri', 'crates', 'cliora-remote-core', 'src', 'agent_store.rs'),
    'utf8',
  );
  assert.ok(agentStoreSource.includes(`CLIORA_AGENT_PUBKEY: &str = "${keyLine}"`));
});

test('release asset gate enforces the supported remote agents and isolates .minisig from desktop updater *.sig', () => {
  const version = readDefaultVersion(REPO_ROOT);
  const fullAssets = [
    `Cliora_${version}_x64-setup.exe`,
    `Cliora_${version}_x64-setup.exe.sig`,
    `Cliora_${version}_aarch64.dmg`,
    `Cliora_${version}_aarch64.app.tar.gz`,
    `Cliora_${version}_aarch64.app.tar.gz.sig`,
    `Cliora_${version}_amd64.deb`,
    `Cliora_${version}_amd64.deb.sig`,
    `Cliora_${version}_amd64.AppImage`,
    `Cliora_${version}_amd64.AppImage.sig`,
    ...REMOTE_AGENT_TARGETS.map((spec) => archiveFilename(version, spec.triple)),
    MANIFEST_FILENAME,
    MANIFEST_SIGNATURE_FILENAME,
  ];

  assert.equal(verifyReleaseAssetNames(fullAssets, { version, requireManifest: true }), true);

  // Missing any single remote agent target fails the gate.
  for (const spec of REMOTE_AGENT_TARGETS) {
    const missingName = archiveFilename(version, spec.triple);
    assert.throws(
      () => verifyReleaseAssetNames(fullAssets.filter((name) => name !== missingName), { version }),
      new RegExp(missingName.replaceAll('.', '\\.')),
    );
  }

  // Accidentally uploading a .sig file for remote agent fails the gate so updater *.sig is never polluted.
  assert.throws(
    () => verifyReleaseAssetNames([...fullAssets, `${MANIFEST_FILENAME}.sig`], { version }),
    /\.minisig instead of \.sig/,
  );

  // Missing aggregate manifest or .minisig fails when requireManifest is true.
  assert.throws(
    () => verifyReleaseAssetNames(fullAssets.filter((name) => name !== MANIFEST_SIGNATURE_FILENAME), {
      version,
      requireManifest: true,
    }),
    /cliora-remote-agent-manifest\.json\.minisig/,
  );
});

test('release.yml, ci.yml, tauri.conf.json, Cargo.toml, and .gitignore enforce remote agent release contract', () => {
  assertDesktopConfigExcludesRemoteAgent(REPO_ROOT);

  const version = readDefaultVersion(REPO_ROOT);
  assert.equal(readCargoPackageVersion(path.join(REPO_ROOT, 'remote-agent', 'Cargo.toml')), version);
  const tauriCargoPath = path.join(REPO_ROOT, 'src-tauri', 'Cargo.toml');
  assert.equal(readCargoPackageVersion(tauriCargoPath), version);
  const tauriCargoToml = fs.readFileSync(tauriCargoPath, 'utf8');
  const workspacePackageMatch = tauriCargoToml.match(
    /\[workspace\.package\][\s\S]*?(?=\r?\n\[|$)/,
  );
  assert.ok(workspacePackageMatch, 'src-tauri/Cargo.toml must define [workspace.package]');
  assert.match(
    workspacePackageMatch[0],
    new RegExp(`^version\\s*=\\s*"${version.replaceAll('.', '\\.')}"\\s*$`, 'm'),
    'src-tauri/Cargo.toml [workspace.package] version must match tauri.conf.json',
  );
  const cratesDir = path.join(REPO_ROOT, 'src-tauri', 'crates');
  const crateDirs = fs
    .readdirSync(cratesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(crateDirs.length > 0, 'src-tauri/crates must contain workspace member crates');
  for (const crateDir of crateDirs) {
    const memberTomlPath = path.join(cratesDir, crateDir, 'Cargo.toml');
    const memberToml = fs.readFileSync(memberTomlPath, 'utf8');
    const memberPackageMatch = memberToml.match(/\[package\][\s\S]*?(?=\r?\n\[|$)/);
    assert.ok(memberPackageMatch, `${memberTomlPath} must define [package]`);
    assert.match(
      memberPackageMatch[0],
      /^version(?:\.workspace\s*=\s*true|\s*=\s*\{\s*workspace\s*=\s*true\s*\})\s*$/m,
      `${memberTomlPath} must inherit workspace version via version.workspace = true`,
    );
  }

  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(releaseYml, /^\s{2}build-remote-agents:/m);
  assert.match(releaseYml, /^\s{2}build-mobile-android:/m);
  assert.match(releaseYml, /^\s{2}build-mobile-ios:/m);
  assert.match(releaseYml, /^\s{2}build-mobile-relay:/m);
  assert.match(releaseYml, /^\s{2}publish-mobile-relay-image:/m);
  assert.match(
    releaseYml,
    /needs:\s*\[gate,\s*prepare,\s*release,\s*build-remote-agents,\s*build-mobile-android,\s*build-mobile-ios,\s*build-mobile-relay\]/,
  );
  for (const spec of REMOTE_AGENT_TARGETS) {
    assert.ok(releaseYml.includes(spec.triple), `release.yml missing target ${spec.triple}`);
  }
  assert.doesNotMatch(releaseYml, /target: x86_64-apple-darwin/);
  assert.ok(!REMOTE_AGENT_TARGETS.some(spec => spec.triple === 'x86_64-apple-darwin'));
  assert.ok(releaseYml.includes('musl-gcc'));
  assert.ok(releaseYml.includes('cargo zigbuild'));
  assert.match(releaseYml, /uses:\s*mlugg\/setup-zig@v2\r?\n\s+with:\r?\n\s+version:\s*'0\.14\.1'/);
  assert.match(releaseYml, /uses:\s*taiki-e\/install-action@v2\r?\n\s+with:\r?\n\s+tool:\s*cargo-zigbuild\b/);
  assert.doesNotMatch(
    releaseYml,
    /uses:\s*taiki-e\/install-action@v2[\s\S]{0,120}tool:[^\r\n]*\bzig\b/,
    'taiki-e/install-action@v2 has no zig manifest; Zig must be installed via mlugg/setup-zig',
  );
  assert.doesNotMatch(
    releaseYml,
    /if\s+[^\r\n]*(remote-agent|\(NEEDED\))[^\r\n]*\|\s*grep\s+-[a-zA-Z]*q/,
    'negative validation checks under set -o pipefail must not pipe into grep -q',
  );
  assert.ok(releaseYml.includes('target-feature=+crt-static'));
  assert.ok(releaseYml.includes('codesign --force --options runtime'));
  assert.ok(releaseYml.includes('cliora-remote-agent-manifest.json.minisig'));
  assert.ok(releaseYml.includes('assertDesktopConfigExcludesRemoteAgent'));

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('cargo test --locked --manifest-path remote-agent/Cargo.toml'));
  assert.ok(ciYml.includes('cargo clippy --locked --manifest-path remote-agent/Cargo.toml --all-targets -- -D warnings'));

  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^remote-agent\/target\/$/m);
});

test('packs and verifies static Linux mobile relay archives and rejects dynamic ELF interpreters', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-mobile-relay-pack-'));
  try {
    const version = readDefaultVersion(REPO_ROOT);
    const outDir = path.join(tmpDir, 'dist');

    for (const spec of MOBILE_RELAY_TARGETS) {
      const binPath = path.join(tmpDir, `${spec.triple}-cliora-mobile-relay`);
      fs.writeFileSync(binPath, Buffer.from(`static-relay-test-binary-${spec.triple}`));
      const packed = packMobileRelay({
        repoRoot: REPO_ROOT,
        target: spec.triple,
        binaryPath: binPath,
        version,
        expectedTag: `v${version}`,
        checkCargoVersion: true,
        outDir,
      });

      assert.equal(packed.archiveName, mobileRelayArchiveFilename(version, spec.triple));
      assert.equal(packed.binaryName, 'cliora-mobile-relay');
      const entries = readTarGz(fs.readFileSync(packed.archivePath));
      assert.deepEqual(entries.map((entry) => entry.name), ['cliora-mobile-relay']);

      const reverified = verifyMobileRelayArchive(packed.archivePath, { expectedTarget: spec.triple });
      assert.equal(reverified.binarySha256, packed.binarySha256);
    }

    // Minimal ELF64 with PT_INTERP must be rejected before packing.
    const interp = Buffer.from('/lib/ld-musl-x86_64.so.1\0');
    const phoff = 64;
    const phentsize = 56;
    const dataStart = phoff + phentsize;
    const dynamicElf = Buffer.alloc(dataStart + interp.length);
    dynamicElf.writeUInt32BE(0x7f454c46, 0);
    dynamicElf[4] = 2;
    dynamicElf[5] = 1;
    dynamicElf.writeBigUInt64LE(BigInt(phoff), 32);
    dynamicElf.writeUInt16LE(phentsize, 54);
    dynamicElf.writeUInt16LE(1, 56);
    dynamicElf.writeUInt32LE(3, phoff);
    dynamicElf.writeBigUInt64LE(BigInt(dataStart), phoff + 8);
    dynamicElf.writeBigUInt64LE(BigInt(interp.length), phoff + 32);
    interp.copy(dynamicElf, dataStart);

    const dynamicBinPath = path.join(tmpDir, 'dynamic-relay');
    fs.writeFileSync(dynamicBinPath, dynamicElf);
    assert.throws(
      () => packMobileRelay({
        repoRoot: REPO_ROOT,
        target: 'x86_64-unknown-linux-musl',
        binaryPath: dynamicBinPath,
        version,
        outDir,
      }),
      /program interpreter \/lib\/ld-musl-x86_64\.so\.1/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mobile manifest/plist patchers are idempotent and add required permissions', () => {
  const sampleManifest = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '    <application android:label="Cliora Mobile">',
    '    </application>',
    '</manifest>',
  ].join('\n');

  const patchedManifest = patchAndroidManifest(sampleManifest);
  for (const perm of REQUIRED_ANDROID_PERMISSIONS) {
    const matches = patchedManifest.match(new RegExp(`android:name="${perm.replaceAll('.', '\\.')}"`, 'g')) ?? [];
    assert.equal(matches.length, 1, `expected single permission entry for ${perm}`);
  }
  for (const feat of OPTIONAL_ANDROID_FEATURES) {
    assert.ok(patchedManifest.includes(`android:name="${feat}" android:required="false"`));
  }
  assert.equal(patchAndroidManifest(patchedManifest), patchedManifest);

  const samplePlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>CFBundleIdentifier</key>',
    '\t<string>com.cliora.mobile</string>',
    '</dict>',
    '</plist>',
  ].join('\n');

  const patchedPlist = patchIosInfoPlist(samplePlist);
  for (const key of Object.keys(REQUIRED_IOS_PLIST_STRINGS)) {
    assert.ok(patchedPlist.includes(`<key>${key}</key>`), `missing iOS plist key ${key}`);
  }
  assert.ok(patchedPlist.includes('<key>ITSAppUsesNonExemptEncryption</key>'));
  assert.equal(patchIosInfoPlist(patchedPlist), patchedPlist);
});

test('mobile/relay release asset gate, version sync, GHCR compose, and workflow contract stay consistent', () => {
  const version = readDefaultVersion(REPO_ROOT);
  assert.deepEqual(checkMobileVersions(version, REPO_ROOT), { ok: true, version });

  const mobilePkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mobile-app', 'package.json'), 'utf8'));
  assert.equal(mobilePkg.scripts?.tauri, 'node ../node_modules/@tauri-apps/cli/tauri.js');

  const mobileAssets = mobileReleaseAssetNames(version);
  assert.ok(mobileAssets.includes(mobileAndroidApkFilename(version)));
  assert.ok(mobileAssets.includes(mobileIosIpaFilename(version)));
  for (const spec of MOBILE_RELAY_TARGETS) {
    assert.ok(mobileAssets.includes(mobileRelayArchiveFilename(version, spec.triple)));
  }
  assert.equal(verifyMobileReleaseAssetNames(mobileAssets, { version }), true);

  for (const missing of mobileAssets) {
    assert.throws(
      () => verifyMobileReleaseAssetNames(mobileAssets.filter((name) => name !== missing), { version }),
      new RegExp(missing.replaceAll('.', '\\.')),
    );
  }
  assert.throws(
    () => verifyMobileReleaseAssetNames([...mobileAssets, `${mobileAndroidApkFilename(version)}.sig`], { version }),
    /must not end with \.sig/,
  );

  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(releaseYml.includes('ANDROID_KEYSTORE_BASE64'));
  assert.ok(releaseYml.includes('ANDROID_KEYSTORE_PASSWORD'));
  assert.ok(releaseYml.includes('ANDROID_KEY_ALIAS'));
  assert.ok(releaseYml.includes('ANDROID_KEY_PASSWORD'));
  assert.ok(releaseYml.includes('cliora-mobile-sideload'));
  assert.ok(releaseYml.includes('android build --apk --split-per-abi --target aarch64 --ci'));
  assert.ok(releaseYml.includes('CODE_SIGNING_ALLOWED=NO'));
  assert.ok(releaseYml.includes('ios-unsigned.ipa'));
  assert.ok(releaseYml.includes('mobile-relay/Dockerfile.release'));
  assert.ok(releaseYml.includes('ghcr.io/${{ github.repository_owner }}/cliora-mobile-relay'));
  assert.ok(releaseYml.includes('docker/setup-qemu-action@v3'));
  assert.ok(releaseYml.includes('platforms: linux/amd64,linux/arm64'));
  assert.ok(releaseYml.includes('packages: write'));
  assert.ok(releaseYml.includes('node scripts/mobile-release.mjs check-assets --version "$version"'));

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('cargo test --locked --manifest-path mobile-protocol/Cargo.toml'));
  assert.ok(ciYml.includes('cargo test --locked --manifest-path mobile-relay/Cargo.toml'));

  const composeYml = fs.readFileSync(path.join(REPO_ROOT, 'mobile-relay', 'docker-compose.yml'), 'utf8');
  assert.ok(composeYml.includes('ghcr.io/sakullla/cliora-mobile-relay:'));
  assert.ok(composeYml.includes('CLIORA_RELAY_TOKEN_FILE: "/run/secrets/relay_token"'));
  assert.match(composeYml, /CLIORA_RELAY_WEB_DIR:\s*"\$\{CLIORA_RELAY_WEB_DIR:-\/usr\/share\/cliora-mobile-web\}"/);

  const releaseDockerfile = fs.readFileSync(path.join(REPO_ROOT, 'mobile-relay', 'Dockerfile.release'), 'utf8');
  assert.ok(releaseDockerfile.includes('ARG TARGETARCH'));
  assert.ok(releaseDockerfile.includes('prebuilt/${TARGETARCH}/cliora-mobile-relay'));
  assert.ok(releaseDockerfile.includes('COPY web /usr/share/cliora-mobile-web'));
  assert.ok(releaseDockerfile.includes('ENV CLIORA_RELAY_WEB_DIR="/usr/share/cliora-mobile-web"'));

  const publishRelayJob = releaseYml.split(/^\s{2}publish-mobile-relay-image:/m)[1];
  assert.ok(publishRelayJob, 'release.yml must define publish-mobile-relay-image');
  assert.ok(publishRelayJob.includes('npm --prefix mobile-app run build'));
  assert.ok(publishRelayJob.includes('cp -R mobile-app/dist/. docker-ctx/web/'));
  assert.ok(publishRelayJob.includes('test -f docker-ctx/web/index.html'));
});

test('relay source image installs shared UI and mobile dependencies before bundling the companion', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'mobile-relay', 'Dockerfile'), 'utf8');
  const web = source.split(/AS web-builder\s/i)[1].split(/^FROM /m)[0];
  assert.match(web, /COPY package\.json package-lock\.json \.\/[\s\S]*RUN npm ci\b[\s\S]*RUN npm --prefix mobile-app run build/);
  assert.match(web, /COPY mobile-app\/package\.json mobile-app\/package-lock\.json[\s\S]*RUN npm --prefix mobile-app ci\b[\s\S]*RUN npm --prefix mobile-app run build/);
});

test('static Linux remote agent loader check refuses PT_INTERP and accepts static ELF', () => {
  const buildElf = (headers) => {
    const phoff = 64;
    const phentsize = 56;
    const dataStart = phoff + phentsize * headers.length;
    const payloads = headers.map((header) => Buffer.from(header.data ?? ''));
    const buffer = Buffer.alloc(dataStart + payloads.reduce((sum, item) => sum + item.length, 0));
    buffer.writeUInt32BE(0x7f454c46, 0);
    buffer[4] = 2;
    buffer[5] = 1;
    buffer.writeBigUInt64LE(BigInt(phoff), 32);
    buffer.writeUInt16LE(phentsize, 54);
    buffer.writeUInt16LE(headers.length, 56);
    let cursor = dataStart;
    headers.forEach((header, index) => {
      const at = phoff + index * phentsize;
      buffer.writeUInt32LE(header.type, at);
      buffer.writeBigUInt64LE(BigInt(cursor), at + 8);
      buffer.writeBigUInt64LE(BigInt(payloads[index].length), at + 32);
      payloads[index].copy(buffer, cursor);
      cursor += payloads[index].length;
    });
    return buffer;
  };
  const dynamicPie = buildElf([{ type: 6 }, { type: 3, data: '/lib/ld-musl-x86_64.so.1\0' }, { type: 1 }]);
  assert.equal(elfInterpreter(dynamicPie), '/lib/ld-musl-x86_64.so.1');
  assert.throws(() => assertStaticLinuxAgent(getTargetSpec('x86_64-unknown-linux-musl'), dynamicPie), /program interpreter \/lib\/ld-musl-x86_64\.so\.1/);
  assert.throws(() => assertStaticLinuxAgent(getTargetSpec('aarch64-unknown-linux-musl'), dynamicPie), /must be fully static/);
  const fullyStatic = buildElf([{ type: 1 }, { type: 1 }]);
  assert.equal(elfInterpreter(fullyStatic), null);
  assert.doesNotThrow(() => assertStaticLinuxAgent(getTargetSpec('x86_64-unknown-linux-musl'), fullyStatic));
  assert.doesNotThrow(() => assertStaticLinuxAgent(getTargetSpec('aarch64-apple-darwin'), buildElf([{ type: 3, data: '/usr/lib/dyld\0' }])));
  assert.equal(elfInterpreter(Buffer.from('not an elf image')), null);
});
