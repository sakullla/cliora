#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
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
  'android.permission.POST_NOTIFICATIONS',
]);

export const OPTIONAL_ANDROID_FEATURES = Object.freeze([
  'android.hardware.camera',
]);

export const REQUIRED_IOS_PLIST_STRINGS = Object.freeze({
  NSLocalNetworkUsageDescription:
    'Discover and connect directly to your paired Cliora desktop on LAN or Tailscale.',
  NSCameraUsageDescription:
    'Scan Cliora desktop pairing QR codes and capture photos to attach to ACP prompts.',
  NSPhotoLibraryUsageDescription:
    'Attach photos from your library to ACP prompts.',
});

export const REQUIRED_IOS_BONJOUR_SERVICES = Object.freeze([
  '_cliora-remote._tcp',
]);

export const MOBILE_ICON_SOURCE_REL_PATH = 'mobile-app/src-tauri/icons/icon.png';
export const MOBILE_ICON_BG_COLOR = '#e5f3eb';

export const ANDROID_NATIVE_ICON_SPECS = Object.freeze([
  Object.freeze({ relPath: 'mipmap-mdpi/ic_launcher.png', size: 48, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-mdpi/ic_launcher_round.png', size: 48, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-mdpi/ic_launcher_foreground.png', size: 108, kind: 'foreground' }),
  Object.freeze({ relPath: 'mipmap-hdpi/ic_launcher.png', size: 72, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-hdpi/ic_launcher_round.png', size: 72, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-hdpi/ic_launcher_foreground.png', size: 162, kind: 'foreground' }),
  Object.freeze({ relPath: 'mipmap-xhdpi/ic_launcher.png', size: 96, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xhdpi/ic_launcher_round.png', size: 96, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xhdpi/ic_launcher_foreground.png', size: 216, kind: 'foreground' }),
  Object.freeze({ relPath: 'mipmap-xxhdpi/ic_launcher.png', size: 144, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xxhdpi/ic_launcher_round.png', size: 144, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xxhdpi/ic_launcher_foreground.png', size: 324, kind: 'foreground' }),
  Object.freeze({ relPath: 'mipmap-xxxhdpi/ic_launcher.png', size: 192, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xxxhdpi/ic_launcher_round.png', size: 192, kind: 'legacy' }),
  Object.freeze({ relPath: 'mipmap-xxxhdpi/ic_launcher_foreground.png', size: 432, kind: 'foreground' }),
]);

export const ANDROID_NATIVE_ICON_XML_FILES = Object.freeze([
  'mipmap-anydpi-v26/ic_launcher.xml',
  'values/ic_launcher_background.xml',
]);

export const IOS_NATIVE_ICON_SPECS = Object.freeze([
  Object.freeze({ fileName: 'AppIcon-20x20@1x.png', size: 20 }),
  Object.freeze({ fileName: 'AppIcon-20x20@2x.png', size: 40 }),
  Object.freeze({ fileName: 'AppIcon-20x20@2x-1.png', size: 40 }),
  Object.freeze({ fileName: 'AppIcon-20x20@3x.png', size: 60 }),
  Object.freeze({ fileName: 'AppIcon-29x29@1x.png', size: 29 }),
  Object.freeze({ fileName: 'AppIcon-29x29@2x.png', size: 58 }),
  Object.freeze({ fileName: 'AppIcon-29x29@2x-1.png', size: 58 }),
  Object.freeze({ fileName: 'AppIcon-29x29@3x.png', size: 87 }),
  Object.freeze({ fileName: 'AppIcon-40x40@1x.png', size: 40 }),
  Object.freeze({ fileName: 'AppIcon-40x40@2x.png', size: 80 }),
  Object.freeze({ fileName: 'AppIcon-40x40@2x-1.png', size: 80 }),
  Object.freeze({ fileName: 'AppIcon-40x40@3x.png', size: 120 }),
  Object.freeze({ fileName: 'AppIcon-60x60@2x.png', size: 120 }),
  Object.freeze({ fileName: 'AppIcon-60x60@3x.png', size: 180 }),
  Object.freeze({ fileName: 'AppIcon-76x76@1x.png', size: 76 }),
  Object.freeze({ fileName: 'AppIcon-76x76@2x.png', size: 152 }),
  Object.freeze({ fileName: 'AppIcon-83.5x83.5@2x.png', size: 167 }),
  Object.freeze({ fileName: 'AppIcon-512@2x.png', size: 1024 }),
]);

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const nativeIconBundleCache = new Map();

function paethPredictor(left, up, upLeft) {
  const estimate = left + up - upLeft;
  const leftDist = Math.abs(estimate - left);
  const upDist = Math.abs(estimate - up);
  const diagDist = Math.abs(estimate - upLeft);
  if (leftDist <= upDist && leftDist <= diagDist) return left;
  if (upDist <= diagDist) return up;
  return upLeft;
}

function decodePngRgba(buffer, label = 'PNG') {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label}: invalid PNG signature`);
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (width <= 0 || height <= 0) {
    throw new Error(`${label}: missing or empty PNG IHDR dimensions`);
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`${label}: expected 8-bit non-interlaced PNG (got bitDepth=${bitDepth}, interlace=${interlace})`);
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) {
    throw new Error(`${label}: unsupported PNG color type ${colorType}`);
  }

  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) {
    throw new Error(`${label}: unexpected PNG inflated byte length (${raw.length})`);
  }

  const rgba = new Uint8Array(width * height * 4);
  const previous = Buffer.alloc(stride);
  const row = Buffer.alloc(stride);
  let source = 0;

  for (let y = 0; y < height; y += 1) {
    const filter = raw[source];
    source += 1;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? row[i - channels] : 0;
      const up = previous[i];
      const upLeft = i >= channels ? previous[i - channels] : 0;
      const value = raw[source + i];
      if (filter === 0) row[i] = value;
      else if (filter === 1) row[i] = (value + left) & 255;
      else if (filter === 2) row[i] = (value + up) & 255;
      else if (filter === 3) row[i] = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) row[i] = (value + paethPredictor(left, up, upLeft)) & 255;
      else throw new Error(`${label}: unsupported PNG filter ${filter}`);
    }
    source += stride;
    previous.set(row);

    for (let x = 0; x < width; x += 1) {
      const inp = x * channels;
      const out = (y * width + x) * 4;
      rgba[out] = row[inp];
      rgba[out + 1] = row[inp + 1];
      rgba[out + 2] = row[inp + 2];
      rgba[out + 3] = channels === 4 ? row[inp + 3] : 255;
    }
  }

  return { width, height, rgba };
}

export function inspectNativeMobileIconPng(buffer, label = 'mobile icon') {
  const { width, height, rgba } = decodePngRgba(buffer, label);
  let minAlpha = 255;
  let edgeMinAlpha = 255;
  let edgeNonLightCount = 0;
  let opaqueCount = 0;
  let greenCount = 0;
  let darkVeinCount = 0;
  let tauriYellowCount = 0;
  let tauriCyanCount = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let maxForegroundRadius = 0;
  const cx = width / 2;
  const cy = height / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const a = rgba[idx + 3];

      if (a < minAlpha) minAlpha = a;
      if (a === 255) opaqueCount += 1;

      const isEdge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      if (isEdge) {
        if (a < edgeMinAlpha) edgeMinAlpha = a;
        if (r < 185 || g < 205 || b < 195) {
          edgeNonLightCount += 1;
        }
      }

      if (a > 128) {
        if (r > 210 && g > 160 && b < 90) tauriYellowCount += 1;
        if (r < 80 && g > 175 && b > 195) tauriCyanCount += 1;

        const isLeafGreen = g > r + 20 && g > b + 8 && g < 175;
        const isVeinDark = r < 70 && g < 85 && b < 80;
        if (isLeafGreen) greenCount += 1;
        if (isVeinDark) darkVeinCount += 1;

        if (isLeafGreen || isVeinDark) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          const radius = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
          if (radius > maxForegroundRadius) maxForegroundRadius = radius;
        }
      }
    }
  }

  const centerIdx = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
  const centerAlpha = rgba[centerIdx + 3];
  const minMarginRatio =
    maxX >= minX
      ? Math.min(minX, width - 1 - maxX, minY, height - 1 - maxY) / width
      : 0;
  const maxDiameterRatio = (maxForegroundRadius * 2) / width;

  return {
    width,
    height,
    minAlpha,
    edgeMinAlpha,
    edgeNonLightCount,
    centerAlpha,
    opaqueCount,
    greenCount,
    darkVeinCount,
    tauriYellowCount,
    tauriCyanCount,
    minMarginRatio,
    maxDiameterRatio,
  };
}

export function verifyNativeMobileIconPng(buffer, options) {
  const {
    label = 'mobile icon',
    expectedSize,
    requireOpaque = true,
    maxDiameterRatio = 0.62,
  } = options;
  const stats = inspectNativeMobileIconPng(buffer, label);

  if (expectedSize !== undefined && (stats.width !== expectedSize || stats.height !== expectedSize)) {
    throw new Error(
      `${label}: expected ${expectedSize}x${expectedSize}, got ${stats.width}x${stats.height}`,
    );
  }
  if (stats.tauriYellowCount > 0 || stats.tauriCyanCount > 0) {
    throw new Error(
      `${label}: appears to contain Tauri default yellow/cyan logo pixels (yellow=${stats.tauriYellowCount}, cyan=${stats.tauriCyanCount})`,
    );
  }
  if (stats.greenCount === 0 || stats.darkVeinCount === 0) {
    throw new Error(
      `${label}: missing Cliora jade leaf or dark vein pixels (green=${stats.greenCount}, vein=${stats.darkVeinCount})`,
    );
  }
  if (requireOpaque) {
    if (stats.minAlpha !== 255 || stats.edgeMinAlpha !== 255) {
      throw new Error(
        `${label}: must be fully opaque without transparency (minAlpha=${stats.minAlpha}, edgeMinAlpha=${stats.edgeMinAlpha})`,
      );
    }
    if (stats.edgeNonLightCount !== 0) {
      throw new Error(
        `${label}: perimeter must stay on the light jade-ivory plate (nonLightEdgePixels=${stats.edgeNonLightCount})`,
      );
    }
  } else {
    if (stats.centerAlpha !== 255 || stats.opaqueCount < Math.floor(stats.width * stats.height * 0.5)) {
      throw new Error(
        `${label}: legacy launcher icon must have an opaque body (centerAlpha=${stats.centerAlpha}, opaqueCount=${stats.opaqueCount})`,
      );
    }
  }
  if (stats.minMarginRatio < 0.18) {
    throw new Error(
      `${label}: foreground safe-zone margin ${(stats.minMarginRatio * 100).toFixed(1)}% is below 18%`,
    );
  }
  if (stats.maxDiameterRatio > maxDiameterRatio) {
    throw new Error(
      `${label}: foreground diameter ${(stats.maxDiameterRatio * 100).toFixed(1)}% exceeds safe-zone limit ${(maxDiameterRatio * 100).toFixed(1)}%`,
    );
  }

  return stats;
}

function resolveTauriCliScript(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
    path.join(REPO_ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`@tauri-apps/cli entrypoint not found (checked ${candidates.join(', ')})`);
}

function generateIsolatedNativeMobileIcons(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const iconSourcePath = path.resolve(
    options.iconSourcePath ?? path.join(repoRoot, MOBILE_ICON_SOURCE_REL_PATH),
  );
  const bgColor = String(options.bgColor ?? MOBILE_ICON_BG_COLOR).trim();
  if (!fs.existsSync(iconSourcePath)) {
    throw new Error(`Cliora mobile icon source not found at ${iconSourcePath}`);
  }

  const sourceBytes = fs.readFileSync(iconSourcePath);
  verifyNativeMobileIconPng(sourceBytes, {
    label: path.relative(repoRoot, iconSourcePath) || iconSourcePath,
    expectedSize: 1024,
    requireOpaque: true,
    maxDiameterRatio: 0.62,
  });

  const iconSourceSha256 = sha256Hex(sourceBytes);
  const cacheKey = `${iconSourcePath}|${bgColor}|${iconSourceSha256}`;
  const cached = nativeIconBundleCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const tauriCliScript = resolveTauriCliScript(repoRoot);
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-mobile-icons-'));
  try {
    const outDir = path.join(scratchDir, 'out');
    const manifestPath = path.join(scratchDir, 'icon-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ default: iconSourcePath, bg_color: bgColor }),
      'utf8',
    );
    // Run `tauri icon` inside an isolated temp cwd + output dir so tracked files under
    // `mobile-app/src-tauri/icons/` are never overwritten or dirtied.
    execFileSync(
      process.execPath,
      [tauriCliScript, 'icon', manifestPath, '-o', outDir],
      { cwd: scratchDir, stdio: 'pipe' },
    );

    const androidFiles = new Map();
    for (const spec of ANDROID_NATIVE_ICON_SPECS) {
      const src = path.join(outDir, 'android', spec.relPath);
      if (!fs.existsSync(src)) {
        throw new Error(`tauri icon did not generate expected Android icon: ${spec.relPath}`);
      }
      androidFiles.set(spec.relPath, fs.readFileSync(src));
    }
    for (const relPath of ANDROID_NATIVE_ICON_XML_FILES) {
      const src = path.join(outDir, 'android', relPath);
      if (!fs.existsSync(src)) {
        throw new Error(`tauri icon did not generate expected Android XML: ${relPath}`);
      }
      androidFiles.set(relPath, fs.readFileSync(src));
    }

    const iosFiles = new Map();
    for (const spec of IOS_NATIVE_ICON_SPECS) {
      const src = path.join(outDir, 'ios', spec.fileName);
      if (!fs.existsSync(src)) {
        throw new Error(`tauri icon did not generate expected iOS icon: ${spec.fileName}`);
      }
      iosFiles.set(spec.fileName, fs.readFileSync(src));
    }

    const bundle = Object.freeze({
      iconSourcePath,
      iconSourceSha256,
      bgColor,
      androidFiles,
      iosFiles,
    });
    nativeIconBundleCache.set(cacheKey, bundle);
    return bundle;
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

function writeBufferIfChanged(destPath, buffer) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    const existing = fs.readFileSync(destPath);
    if (existing.equals(buffer)) {
      return false;
    }
  }
  fs.writeFileSync(destPath, buffer);
  return true;
}

export function syncAndroidNativeIcons(androidDir, options = {}) {
  const resDir = path.join(path.resolve(androidDir), 'app', 'src', 'main', 'res');
  const bundle = generateIsolatedNativeMobileIcons(options);
  const syncedFiles = [];
  let changedCount = 0;

  for (const [relPath, bytes] of bundle.androidFiles.entries()) {
    const destPath = path.join(resDir, relPath);
    if (writeBufferIfChanged(destPath, bytes)) {
      changedCount += 1;
    }
    syncedFiles.push(relPath);
  }

  const roundAdaptiveXmlPath = path.join(resDir, 'mipmap-anydpi-v26', 'ic_launcher_round.xml');
  if (fs.existsSync(roundAdaptiveXmlPath)) {
    const adaptiveXml = bundle.androidFiles.get('mipmap-anydpi-v26/ic_launcher.xml');
    if (writeBufferIfChanged(roundAdaptiveXmlPath, adaptiveXml)) {
      changedCount += 1;
    }
    syncedFiles.push('mipmap-anydpi-v26/ic_launcher_round.xml');
  }

  for (const spec of ANDROID_NATIVE_ICON_SPECS) {
    const destPath = path.join(resDir, spec.relPath);
    verifyNativeMobileIconPng(fs.readFileSync(destPath), {
      label: `android/${spec.relPath}`,
      expectedSize: spec.size,
      requireOpaque: spec.kind === 'foreground',
      maxDiameterRatio: spec.kind === 'foreground' ? 0.615 : 0.62,
    });
  }

  const adaptiveXmlText = fs.readFileSync(
    path.join(resDir, 'mipmap-anydpi-v26', 'ic_launcher.xml'),
    'utf8',
  );
  if (
    !adaptiveXmlText.includes('@mipmap/ic_launcher_foreground') ||
    !adaptiveXmlText.includes('@color/ic_launcher_background')
  ) {
    throw new Error('android/mipmap-anydpi-v26/ic_launcher.xml must reference @mipmap/ic_launcher_foreground and @color/ic_launcher_background');
  }
  const bgXmlText = fs.readFileSync(
    path.join(resDir, 'values', 'ic_launcher_background.xml'),
    'utf8',
  );
  if (!bgXmlText.toLowerCase().includes(bundle.bgColor.toLowerCase())) {
    throw new Error(
      `android/values/ic_launcher_background.xml must define color ${bundle.bgColor}`,
    );
  }

  return {
    resDir,
    iconSourcePath: bundle.iconSourcePath,
    iconSourceSha256: bundle.iconSourceSha256,
    syncedFiles,
    changedCount,
    changed: changedCount > 0,
  };
}

export function syncIosNativeIcons(appleDir, options = {}) {
  const appIconSetDir = path.join(
    path.resolve(appleDir),
    'Assets.xcassets',
    'AppIcon.appiconset',
  );
  const bundle = generateIsolatedNativeMobileIcons(options);
  const syncedFiles = [];
  let changedCount = 0;

  for (const [fileName, bytes] of bundle.iosFiles.entries()) {
    const destPath = path.join(appIconSetDir, fileName);
    if (writeBufferIfChanged(destPath, bytes)) {
      changedCount += 1;
    }
    syncedFiles.push(fileName);
  }

  for (const spec of IOS_NATIVE_ICON_SPECS) {
    const destPath = path.join(appIconSetDir, spec.fileName);
    verifyNativeMobileIconPng(fs.readFileSync(destPath), {
      label: `ios/${spec.fileName}`,
      expectedSize: spec.size,
      requireOpaque: true,
      maxDiameterRatio: 0.62,
    });
  }

  return {
    appIconSetDir,
    iconSourcePath: bundle.iconSourcePath,
    iconSourceSha256: bundle.iconSourceSha256,
    syncedFiles,
    changedCount,
    changed: changedCount > 0,
  };
}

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

export function patchAndroidProject(androidDir, options = {}) {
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
  const icons = syncAndroidNativeIcons(androidDir, options);
  return {
    manifestPath,
    rulesPath,
    icons,
    changed: updated !== original || rulesChanged || icons.changed,
  };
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
  if (!plistXml.includes('<key>NSBonjourServices</key>')) {
    const items = REQUIRED_IOS_BONJOUR_SERVICES.map(
      (svc) => `\t\t<string>${escapeXmlText(svc)}</string>`,
    ).join('\n');
    additions.push(`\t<key>NSBonjourServices</key>\n\t<array>\n${items}\n\t</array>`);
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

export function patchIosProject(appleDir, options = {}) {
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
  const icons = syncIosNativeIcons(appleDir, options);
  return {
    plists: patched,
    icons,
    changed: patched.some((entry) => entry.changed) || icons.changed,
  };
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
    const result = patchAndroidProject(flags['android-dir'], {
      iconSourcePath: flags.icon,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'patch-ios') {
    const result = patchIosProject(flags['apple-dir'], {
      iconSourcePath: flags.icon,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'sync-android-icons') {
    const result = syncAndroidNativeIcons(flags['android-dir'], {
      iconSourcePath: flags.icon,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'sync-ios-icons') {
    const result = syncIosNativeIcons(flags['apple-dir'], {
      iconSourcePath: flags.icon,
    });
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
    `Unknown command: ${command ?? '(none)'}. Expected patch-android | patch-ios | sync-android-icons | sync-ios-icons | pack-relay | verify-relay | check-versions | check-assets`,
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
