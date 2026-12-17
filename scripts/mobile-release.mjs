#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTarGz,
  elfInterpreter,
  readCargoPackageVersion,
  readDefaultVersion,
  readTarGz,
  sha256Hex,
} from './pack-remote-agent.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const MAX_RELAY_BINARY_BYTES = 64 * 1024 * 1024;
export const MAX_RELAY_ARCHIVE_BYTES = 64 * 1024 * 1024;

export const MOBILE_RELAY_TARGETS = Object.freeze([
  Object.freeze({
    triple: 'x86_64-unknown-linux-musl',
    binaryName: 'cliora-mobile-relay',
    archiveExt: 'tar.gz',
    platform: 'linux',
    arch: 'x86_64',
    dockerArch: 'amd64',
  }),
  Object.freeze({
    triple: 'aarch64-unknown-linux-musl',
    binaryName: 'cliora-mobile-relay',
    archiveExt: 'tar.gz',
    platform: 'linux',
    arch: 'aarch64',
    dockerArch: 'arm64',
  }),
]);

const RELAY_TARGET_BY_TRIPLE = new Map(
  MOBILE_RELAY_TARGETS.map((entry) => [entry.triple, entry]),
);

export const REQUIRED_ANDROID_PERMISSIONS = Object.freeze([
  'android.permission.INTERNET',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.POST_NOTIFICATIONS',
]);

export const OPTIONAL_ANDROID_FEATURES = Object.freeze([
  'android.hardware.camera',
  'android.hardware.microphone',
]);

export const REQUIRED_IOS_PLIST_STRINGS = Object.freeze({
  NSLocalNetworkUsageDescription:
    'Discover and connect directly to your paired Cliora desktop on LAN or Tailscale.',
  NSCameraUsageDescription:
    'Scan Cliora desktop pairing QR codes and capture photos to attach to ACP prompts.',
  NSPhotoLibraryUsageDescription:
    'Attach photos from your library to ACP prompts.',
  NSMicrophoneUsageDescription:
    'Capture voice dictation for ACP prompt input.',
  NSSpeechRecognitionUsageDescription:
    'Transcribe voice dictation for ACP prompt input.',
});

export function getMobileRelayTargetSpec(triple) {
  const spec = RELAY_TARGET_BY_TRIPLE.get(String(triple ?? '').trim());
  if (!spec) {
    throw new Error(`Unsupported mobile relay target: ${triple}`);
  }
  return spec;
}

export function mobileAndroidApkFilename(version) {
  const clean = String(version ?? '').trim();
  if (!clean) throw new Error('mobileAndroidApkFilename requires version');
  return `Cliora-Mobile_${clean}_arm64.apk`;
}

export function mobileIosIpaFilename(version) {
  const clean = String(version ?? '').trim();
  if (!clean) throw new Error('mobileIosIpaFilename requires version');
  return `Cliora-Mobile_${clean}_ios-unsigned.ipa`;
}

export function mobileRelayArchiveFilename(version, triple) {
  const clean = String(version ?? '').trim();
  if (!clean) throw new Error('mobileRelayArchiveFilename requires version');
  const spec = getMobileRelayTargetSpec(triple);
  return `cliora-mobile-relay_${clean}_${spec.triple}.${spec.archiveExt}`;
}

export function mobileReleaseAssetNames(version) {
  return [
    mobileAndroidApkFilename(version),
    mobileIosIpaFilename(version),
    ...MOBILE_RELAY_TARGETS.map((spec) => mobileRelayArchiveFilename(version, spec.triple)),
  ];
}

export function verifyMobileReleaseAssetNames(assetNames, options) {
  const version = String(options?.version ?? '').trim();
  if (!version) {
    throw new Error('verifyMobileReleaseAssetNames requires version');
  }
  const names = [...assetNames];
  const nameSet = new Set(names);

  for (const expected of mobileReleaseAssetNames(version)) {
    if (!nameSet.has(expected)) {
      throw new Error(`Release is missing mobile/relay asset ${expected}`);
    }
  }
  for (const name of names) {
    if ((name.startsWith('Cliora-Mobile') || name.startsWith('cliora-mobile-relay')) && name.endsWith('.sig')) {
      throw new Error(`Mobile/relay asset must not end with .sig to isolate desktop updater *.sig: ${name}`);
    }
  }
  return true;
}

export function assertStaticLinuxRelay(spec, bytes) {
  if (spec.platform !== 'linux') return;
  const interpreter = elfInterpreter(bytes);
  if (interpreter) {
    throw new Error(
      `Linux mobile relay for ${spec.triple} requests program interpreter ${interpreter}; it must be fully static (build with -C target-feature=+crt-static -C relocation-model=static)`,
    );
  }
}

export function checkMobileVersions(expectedVersion, repoRoot = REPO_ROOT) {
  const version = String(expectedVersion ?? readDefaultVersion(repoRoot)).trim();
  if (!version) {
    throw new Error('checkMobileVersions requires a non-empty version');
  }

  const checks = [
    {
      label: 'mobile-app/package.json',
      actual: JSON.parse(fs.readFileSync(path.join(repoRoot, 'mobile-app', 'package.json'), 'utf8')).version,
    },
    {
      label: 'mobile-app/src-tauri/tauri.conf.json',
      actual: JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'mobile-app', 'src-tauri', 'tauri.conf.json'), 'utf8'),
      ).version,
    },
    {
      label: 'mobile-app/src-tauri/Cargo.toml',
      actual: readCargoPackageVersion(path.join(repoRoot, 'mobile-app', 'src-tauri', 'Cargo.toml')),
    },
    {
      label: 'mobile-protocol/Cargo.toml',
      actual: readCargoPackageVersion(path.join(repoRoot, 'mobile-protocol', 'Cargo.toml')),
    },
    {
      label: 'mobile-relay/Cargo.toml',
      actual: readCargoPackageVersion(path.join(repoRoot, 'mobile-relay', 'Cargo.toml')),
    },
  ];

  for (const item of checks) {
    if (String(item.actual ?? '').trim() !== version) {
      throw new Error(`${item.label} version (${item.actual}) does not match release version (${version})`);
    }
  }
  return { ok: true, version };
}

export function patchAndroidManifest(xml) {
  const appIndex = xml.indexOf('<application');
  if (appIndex < 0) {
    throw new Error('AndroidManifest.xml is missing <application> element');
  }

  const additions = [];
  for (const permission of REQUIRED_ANDROID_PERMISSIONS) {
    if (!xml.includes(`android:name="${permission}"`)) {
      additions.push(`    <uses-permission android:name="${permission}" />`);
    }
  }
  for (const feature of OPTIONAL_ANDROID_FEATURES) {
    if (!xml.includes(`android:name="${feature}"`)) {
      additions.push(`    <uses-feature android:name="${feature}" android:required="false" />`);
    }
  }

  if (additions.length === 0) {
    return xml;
  }

  const insertBlock = `${additions.join('\n')}\n\n    `;
  return `${xml.slice(0, appIndex)}${insertBlock}${xml.slice(appIndex)}`;
}

export function patchAndroidProject(androidDir) {
  const appDir = path.join(path.resolve(androidDir), 'app');
  const manifestPath = path.join(appDir, 'src', 'main', 'AndroidManifest.xml');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`AndroidManifest.xml not found at ${manifestPath}`);
  }
  const original = fs.readFileSync(manifestPath, 'utf8');
  const updated = patchAndroidManifest(original);
  if (updated !== original) {
    fs.writeFileSync(manifestPath, updated, 'utf8');
  }
  const rulesPath = path.join(appDir, 'cliora-mlkit.pro');
  const rules = '-keep class com.google.mlkit.** implements com.google.firebase.components.ComponentRegistrar { public <init>(); }\n';
  const rulesChanged = !fs.existsSync(rulesPath) || fs.readFileSync(rulesPath, 'utf8') !== rules;
  if (rulesChanged) {
    fs.writeFileSync(rulesPath, rules, 'utf8');
  }
  return { manifestPath, rulesPath, changed: updated !== original || rulesChanged };
}

function escapeXmlText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function patchIosInfoPlist(plistXml) {
  const closingDictIdx = plistXml.lastIndexOf('</dict>');
  if (closingDictIdx < 0) {
    throw new Error('Info.plist is missing closing </dict> tag');
  }

  const additions = [];
  for (const [key, description] of Object.entries(REQUIRED_IOS_PLIST_STRINGS)) {
    if (!plistXml.includes(`<key>${key}</key>`)) {
      additions.push(`\t<key>${key}</key>\n\t<string>${escapeXmlText(description)}</string>`);
    }
  }
  if (!plistXml.includes('<key>ITSAppUsesNonExemptEncryption</key>')) {
    additions.push('\t<key>ITSAppUsesNonExemptEncryption</key>\n\t<false/>');
  }

  if (additions.length === 0) {
    return plistXml;
  }

  const prefix = plistXml.slice(0, closingDictIdx).replace(/[ \t]*$/, '');
  const separator = prefix.endsWith('\n') ? '' : '\n';
  return `${prefix}${separator}${additions.join('\n')}\n${plistXml.slice(closingDictIdx)}`;
}

function findInfoPlists(rootDir) {
  const results = [];
  const skipDirs = new Set(['Pods', 'build', 'DerivedData', '.git', 'Assets.xcassets']);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.endsWith('.xcodeproj') || entry.name.endsWith('.xcworkspace')) {
          continue;
        }
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name === 'Info.plist') {
        results.push(path.join(dir, entry.name));
      }
    }
  };
  walk(path.resolve(rootDir));
  return results;
}

export function patchIosProject(appleDir) {
  const plists = findInfoPlists(appleDir);
  if (plists.length === 0) {
    throw new Error(`No Info.plist found under ${appleDir}`);
  }
  const patched = [];
  for (const plistPath of plists) {
    const original = fs.readFileSync(plistPath, 'utf8');
    if (!original.includes('<key>CFBundleIdentifier</key>') && !original.includes('<key>CFBundleExecutable</key>')) {
      continue;
    }
    const updated = patchIosInfoPlist(original);
    if (updated !== original) {
      fs.writeFileSync(plistPath, updated, 'utf8');
    }
    patched.push({ plistPath, changed: updated !== original });
  }
  if (patched.length === 0) {
    throw new Error(`No app Info.plist (with CFBundleIdentifier/CFBundleExecutable) found under ${appleDir}`);
  }
  return patched;
}

export function verifyMobileRelayArchive(archivePath, options = {}) {
  const stats = fs.statSync(archivePath);
  if (!stats.isFile() || stats.size < 4 || stats.size > MAX_RELAY_ARCHIVE_BYTES) {
    throw new Error(`Invalid mobile relay archive size for ${archivePath}`);
  }
  const archiveBuf = fs.readFileSync(archivePath);
  const entries = readTarGz(archiveBuf);
  if (entries.length !== 1 || entries[0].name !== 'cliora-mobile-relay') {
    throw new Error(
      `Mobile relay archive must contain strictly cliora-mobile-relay, got: ${entries.map((e) => e.name).join(', ')}`,
    );
  }
  const binaryEntry = entries[0];
  if (binaryEntry.data.length === 0 || binaryEntry.data.length > MAX_RELAY_BINARY_BYTES) {
    throw new Error('Mobile relay binary is empty or exceeds size limit');
  }
  const spec = options.expectedTarget
    ? getMobileRelayTargetSpec(options.expectedTarget)
    : MOBILE_RELAY_TARGETS[0];
  assertStaticLinuxRelay(spec, binaryEntry.data);

  return {
    archivePath: path.resolve(archivePath),
    archiveName: path.basename(archivePath),
    archiveSha256: sha256Hex(archiveBuf),
    archiveSizeBytes: archiveBuf.length,
    binaryName: binaryEntry.name,
    binarySha256: sha256Hex(binaryEntry.data),
    binarySizeBytes: binaryEntry.data.length,
  };
}

export function packMobileRelay(options) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const spec = getMobileRelayTargetSpec(options.target);
  const version = String(options.version ?? readDefaultVersion(repoRoot)).trim();
  if (!version || /\s/.test(version)) {
    throw new Error(`Invalid mobile relay version: ${version}`);
  }
  if (options.expectedTag) {
    const tagVersion = String(options.expectedTag).trim().replace(/^v/, '');
    if (tagVersion !== version) {
      throw new Error(`Version mismatch: expectedTag=${options.expectedTag}, version=${version}`);
    }
  }
  if (options.checkCargoVersion) {
    const relayVersion = readCargoPackageVersion(path.join(repoRoot, 'mobile-relay', 'Cargo.toml'));
    if (relayVersion !== version) {
      throw new Error(`mobile-relay/Cargo.toml version (${relayVersion}) does not match release version (${version})`);
    }
    const protoVersion = readCargoPackageVersion(path.join(repoRoot, 'mobile-protocol', 'Cargo.toml'));
    if (protoVersion !== version) {
      throw new Error(`mobile-protocol/Cargo.toml version (${protoVersion}) does not match release version (${version})`);
    }
  }

  const binaryPath = path.resolve(options.binaryPath);
  const binStat = fs.lstatSync(binaryPath);
  if (!binStat.isFile() || binStat.isSymbolicLink() || binStat.size === 0 || binStat.size > MAX_RELAY_BINARY_BYTES) {
    throw new Error(`Invalid mobile relay binary at ${binaryPath}`);
  }
  const binaryBytes = fs.readFileSync(binaryPath);
  assertStaticLinuxRelay(spec, binaryBytes);

  const archiveBytes = createTarGz([
    { name: spec.binaryName, data: binaryBytes, mode: 0o755 },
  ]);

  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const archiveName = mobileRelayArchiveFilename(version, spec.triple);
  const archivePath = path.join(outDir, archiveName);
  fs.writeFileSync(archivePath, archiveBytes);

  return verifyMobileRelayArchive(archivePath, {
    expectedTarget: spec.triple,
  });
}

function parseCliArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0], positional: positional.slice(1), flags };
}

function runCli(argv) {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'patch-android') {
    const result = patchAndroidProject(flags['android-dir']);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'patch-ios') {
    const result = patchIosProject(flags['apple-dir']);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'pack-relay') {
    const result = packMobileRelay({
      target: flags.target,
      binaryPath: flags.binary,
      version: flags.version,
      expectedTag: flags.tag,
      checkCargoVersion: Boolean(flags['check-cargo-version']),
      outDir: flags['out-dir'],
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'verify-relay') {
    const result = verifyMobileRelayArchive(flags.archive, {
      expectedTarget: flags.target,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'check-versions') {
    const result = checkMobileVersions(flags.version);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'check-assets') {
    const assetsText = flags['assets-file']
      ? fs.readFileSync(flags['assets-file'], 'utf8')
      : fs.readFileSync(0, 'utf8');
    const names = assetsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    verifyMobileReleaseAssetNames(names, {
      version: flags.version,
    });
    console.log(JSON.stringify({ ok: true, checked: names.length }));
    return;
  }
  throw new Error(
    `Unknown command: ${command ?? '(none)'}. Expected patch-android | patch-ios | pack-relay | verify-relay | check-versions | check-assets`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
