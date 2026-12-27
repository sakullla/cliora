import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  ICO_SIZES,
  ICO_TARGET_REL_PATH,
  MOBILE_PNG_TARGETS,
} from '../../scripts/generate-mobile-icons.mjs';
import {
  ANDROID_NATIVE_ICON_SPECS,
  IOS_NATIVE_ICON_SPECS,
  MOBILE_ICON_BG_COLOR,
  inspectNativeMobileIconPng,
  patchAndroidProject,
  patchIosProject,
  verifyNativeMobileIconPng,
} from '../../scripts/mobile-release.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function repoPath(relPath) {
  return path.join(REPO_ROOT, relPath);
}

function paeth(left, up, upLeft) {
  const estimate = left + up - upLeft;
  const leftDist = Math.abs(estimate - left);
  const upDist = Math.abs(estimate - up);
  const diagDist = Math.abs(estimate - upLeft);
  if (leftDist <= upDist && leftDist <= diagDist) return left;
  if (upDist <= diagDist) return up;
  return upLeft;
}

function decodePng(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(bytes.subarray(0, 8).equals(signature), 'invalid PNG signature');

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

  assert.equal(bitDepth, 8, 'expected 8-bit PNG');
  assert.equal(interlace, 0, 'expected non-interlaced PNG');
  const channels = { 2: 3, 6: 4 }[colorType];
  assert.ok(channels, `unsupported PNG color type ${colorType}`);

  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (stride + 1), 'unexpected PNG inflated byte length');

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
      else if (filter === 4) row[i] = (value + paeth(left, up, upLeft)) & 255;
      else assert.fail(`unsupported PNG filter ${filter}`);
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

function decodeIco(buffer) {
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO reserved header must be 0');
  assert.equal(buffer.readUInt16LE(2), 1, 'ICO type header must be 1');
  const count = buffer.readUInt16LE(4);
  assert.ok(count >= ICO_SIZES.length, `expected at least ${ICO_SIZES.length} ICO frames`);

  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const dir = 6 + i * 16;
    const width = buffer[dir] || 256;
    const height = buffer[dir + 1] || 256;
    const size = buffer.readUInt32LE(dir + 8);
    const offset = buffer.readUInt32LE(dir + 12);
    const chunk = buffer.subarray(offset, offset + size);
    const decoded = decodePng(chunk);
    assert.equal(decoded.width, width, `ICO frame #${i} width mismatch`);
    assert.equal(decoded.height, height, `ICO frame #${i} height mismatch`);
    frames.push(decoded);
  }
  return frames;
}

function inspectMobileIcon(image) {
  const { width, height, rgba } = image;
  let minAlpha = 255;
  let edgeMinAlpha = 255;
  let edgeNonLightCount = 0;
  let greenCount = 0;
  let darkVeinCount = 0;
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

      const isEdge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      if (isEdge) {
        if (a < edgeMinAlpha) edgeMinAlpha = a;
        // Edge pixels must belong to the light jade-ivory plate (no black fill or leaf bleeding to edge)
        if (r < 185 || g < 205 || b < 195) {
          edgeNonLightCount += 1;
        }
      }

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

  const minMarginRatio =
    maxX >= minX
      ? Math.min(minX, width - 1 - maxX, minY, height - 1 - maxY) / width
      : 0;
  const maxDiameterRatio = (maxForegroundRadius * 2) / width;

  return {
    minAlpha,
    edgeMinAlpha,
    edgeNonLightCount,
    greenCount,
    darkVeinCount,
    minMarginRatio,
    maxDiameterRatio,
  };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeSyntheticRgbaPng(width, height, pixelFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelFn(x, y);
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function snapshotTrackedIcons() {
  const iconsDir = repoPath('mobile-app/src-tauri/icons');
  const entries = fs.readdirSync(iconsDir).sort();
  return Object.fromEntries(
    entries.map((name) => {
      const fullPath = path.join(iconsDir, name);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) return [name, 'dir'];
      const hash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
      return [name, hash];
    }),
  );
}

test("mobile app icon generation and release asset consistency", (context) => {
  // mobile icon vector source exists and defines full-bleed opaque plate with leaf and vein paths
  (() => {
  const svgFile = repoPath('mobile-app/assets/icon-source.svg');
  assert.ok(fs.existsSync(svgFile), 'mobile-app/assets/icon-source.svg must exist');
  const svg = fs.readFileSync(svgFile, 'utf8');
  assert.match(svg, /<svg[^>]*viewBox="0 0 1024 1024"/);
  assert.match(svg, /<rect[^>]*width="1024"[^>]*height="1024"/);
  const paths = [...svg.matchAll(/<path\b/g)];
  assert.ok(paths.length >= 2, 'icon-source.svg must define leaf and vein paths');
  })();

  // all generated mobile PNG icons exist with exact sizes, opaque edges (alpha=255), brand mark, and ~60% safe-zone clearance
  (() => {
  const expectedRelPaths = [
    'mobile-app/public/icons/apple-touch-icon.png',
    'mobile-app/public/icons/icon-192.png',
    'mobile-app/public/icons/icon-512.png',
    'mobile-app/public/icons/icon-maskable-512.png',
    'mobile-app/src-tauri/icons/32x32.png',
    'mobile-app/src-tauri/icons/128x128.png',
    'mobile-app/src-tauri/icons/128x128@2x.png',
    'mobile-app/src-tauri/icons/icon.png',
  ];
  assert.deepEqual(
    MOBILE_PNG_TARGETS.map((item) => item.relPath),
    expectedRelPaths,
    'generator target list must cover all required mobile PNG assets',
  );

  for (const { relPath, size } of MOBILE_PNG_TARGETS) {
    const absPath = repoPath(relPath);
    assert.ok(fs.existsSync(absPath), `missing mobile icon asset: ${relPath}`);
    const image = decodePng(fs.readFileSync(absPath));
    assert.equal(image.width, size, `${relPath} width must be ${size}`);
    assert.equal(image.height, size, `${relPath} height must be ${size}`);

    const stats = inspectMobileIcon(image);
    assert.equal(stats.edgeMinAlpha, 255, `${relPath} edges must be fully opaque (alpha=255)`);
    assert.equal(stats.minAlpha, 255, `${relPath} must not contain any transparent pixels`);
    assert.equal(stats.edgeNonLightCount, 0, `${relPath} perimeter must stay on the light jade-ivory plate`);
    assert.ok(stats.greenCount > 0, `${relPath} must contain the Cliora jade-green leaf`);
    assert.ok(stats.darkVeinCount > 0, `${relPath} must contain the dark leaf vein`);

    // Safe-zone clearance: >= 18% outer margin on every side and strictly inside Android Adaptive 66/108 (61.1%)
    // and PWA maskable (80%) circular safe zones.
    assert.ok(
      stats.minMarginRatio >= 0.18,
      `${relPath} safe-zone margin ${(stats.minMarginRatio * 100).toFixed(1)}% must be >= 18%`,
    );
    assert.ok(
      stats.maxDiameterRatio <= 0.62,
      `${relPath} foreground diameter ${(stats.maxDiameterRatio * 100).toFixed(1)}% must stay within ~60% safe zone (<= 62%)`,
    );
  }
  })();

  // mobile-app/src-tauri/icons/icon.ico contains opaque multi-resolution frames with brand leaf
  (() => {
  const icoPath = repoPath(ICO_TARGET_REL_PATH);
  assert.ok(fs.existsSync(icoPath), 'missing mobile-app/src-tauri/icons/icon.ico');
  const frames = decodeIco(fs.readFileSync(icoPath));
  assert.deepEqual(
    frames.map((frame) => frame.width),
    [...ICO_SIZES],
    'icon.ico must embed all expected sizes',
  );

  for (const frame of frames) {
    const stats = inspectMobileIcon(frame);
    assert.equal(stats.edgeMinAlpha, 255, `icon.ico ${frame.width}x${frame.height} edges must be opaque`);
    assert.equal(stats.minAlpha, 255, `icon.ico ${frame.width}x${frame.height} must have zero transparent pixels`);
    assert.equal(stats.edgeNonLightCount, 0, `icon.ico ${frame.width}x${frame.height} perimeter must remain light plate`);
    assert.ok(stats.greenCount > 0, `icon.ico ${frame.width}x${frame.height} must retain the green leaf`);
    if (frame.width >= 32) {
      assert.ok(stats.darkVeinCount > 0, `icon.ico ${frame.width}x${frame.height} must retain the dark vein`);
    }
  }
  })();

  // manifest.webmanifest separates any and maskable icons and matches actual PNG files, index.html, and tauri.conf.json
  (() => {
  const manifestPath = repoPath('mobile-app/public/manifest.webmanifest');
  const htmlPath = repoPath('mobile-app/index.html');
  const tauriConfPath = repoPath('mobile-app/src-tauri/tauri.conf.json');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const anyIcons = manifest.icons.filter((icon) => icon.purpose === 'any');
  const maskableIcons = manifest.icons.filter((icon) => icon.purpose === 'maskable');
  assert.ok(anyIcons.length >= 2, 'manifest must declare dedicated purpose="any" icons (192 and 512)');
  assert.ok(maskableIcons.length >= 1, 'manifest must declare a dedicated purpose="maskable" icon');
  for (const icon of manifest.icons) {
    assert.ok(
      icon.purpose === 'any' || icon.purpose === 'maskable',
      `manifest icon ${icon.src} must separate any and maskable purposes (got "${icon.purpose}")`,
    );
    const rel = icon.src.replace(/^\/+/, '');
    const filePath = repoPath(path.join('mobile-app/public', rel));
    assert.ok(fs.existsSync(filePath), `manifest icon missing on disk: ${icon.src}`);
    const decoded = decodePng(fs.readFileSync(filePath));
    assert.equal(`${decoded.width}x${decoded.height}`, icon.sizes, `manifest size mismatch for ${icon.src}`);
  }
  assert.ok(
    maskableIcons.some((icon) => icon.src === '/icons/icon-maskable-512.png' && icon.sizes === '512x512'),
    'manifest must reference /icons/icon-maskable-512.png (512x512) for maskable purpose',
  );

  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.match(html, /<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"\s*\/>/);
  assert.match(html, /<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="\/icons\/apple-touch-icon\.png"\s*\/>/);

  const iconLinks = [...html.matchAll(/<link\b[^>]*rel="(?:icon|apple-touch-icon)"[^>]*>/g)];
  assert.ok(iconLinks.length >= 2, 'index.html must link standard icon and apple-touch-icon');
  for (const [tag] of iconLinks) {
    const hrefMatch = tag.match(/href="(\/[^"]+)"/);
    const sizesMatch = tag.match(/sizes="(\d+x\d+)"/);
    assert.ok(hrefMatch, `icon link missing href: ${tag}`);
    const filePath = repoPath(path.join('mobile-app/public', hrefMatch[1].replace(/^\/+/, '')));
    assert.ok(fs.existsSync(filePath), `index.html icon link missing on disk: ${hrefMatch[1]}`);
    if (sizesMatch) {
      const decoded = decodePng(fs.readFileSync(filePath));
      assert.equal(`${decoded.width}x${decoded.height}`, sizesMatch[1], `index.html size mismatch for ${hrefMatch[1]}`);
    }
  }

  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
  const bundleIcons = tauriConf?.bundle?.icon ?? [];
  assert.ok(Array.isArray(bundleIcons) && bundleIcons.length >= 4);
  for (const rel of bundleIcons) {
    const filePath = repoPath(path.join('mobile-app/src-tauri', rel));
    assert.ok(fs.existsSync(filePath), `tauri.conf.json bundle icon missing: ${rel}`);
    assert.ok(fs.statSync(filePath).size > 0, `tauri.conf.json bundle icon empty: ${rel}`);
  }
  })();

  // native project regeneration restores ML Kit rules and platform icons without changing tracked icons
  (() => {
  const beforeTrackedIcons = snapshotTrackedIcons();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-mobile-native-icons-'));
  context.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // Synthetic placeholder PNG mimicking Tauri default yellow/cyan colors.
  const tauriPlaceholderPng = encodeSyntheticRgbaPng(16, 16, (x) =>
    x < 8 ? [255, 193, 49, 255] : [36, 200, 219, 255],
  );

  // 1. Mock Android gen/android directory with default placeholder icons.
  const mockAndroidDir = path.join(tmpRoot, 'gen', 'android');
  const mockAndroidRes = path.join(mockAndroidDir, 'app', 'src', 'main', 'res');
  fs.mkdirSync(path.join(mockAndroidDir, 'app', 'src', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(mockAndroidDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:icon="@mipmap/ic_launcher" /></manifest>',
    'utf8',
  );
  for (const spec of ANDROID_NATIVE_ICON_SPECS) {
    const iconPath = path.join(mockAndroidRes, spec.relPath);
    fs.mkdirSync(path.dirname(iconPath), { recursive: true });
    fs.writeFileSync(iconPath, tauriPlaceholderPng);
  }
  fs.mkdirSync(path.join(mockAndroidRes, 'mipmap-anydpi-v26'), { recursive: true });
  fs.writeFileSync(
    path.join(mockAndroidRes, 'mipmap-anydpi-v26', 'ic_launcher_round.xml'),
    '<adaptive-icon><foreground android:drawable="@drawable/ic_launcher_foreground"/></adaptive-icon>',
    'utf8',
  );

  const app = path.join(mockAndroidDir, 'app');
  const existing = path.join(app, 'proguard-rules.pro');
  fs.writeFileSync(existing, '-keep class example.Custom');
  const androidResult = patchAndroidProject(mockAndroidDir);
  assert.equal(androidResult.changed, true);
  assert.equal(androidResult.icons.changed, true);
  assert.ok(androidResult.icons.syncedFiles.length >= ANDROID_NATIVE_ICON_SPECS.length + 2);

  for (const spec of ANDROID_NATIVE_ICON_SPECS) {
    const dest = path.join(mockAndroidRes, spec.relPath);
    assert.ok(fs.existsSync(dest), `missing synced Android icon: ${spec.relPath}`);
    const bytes = fs.readFileSync(dest);
    assert.equal(bytes.equals(tauriPlaceholderPng), false, `${spec.relPath} must overwrite placeholder icon`);
    const stats = inspectNativeMobileIconPng(bytes, spec.relPath);
    assert.equal(stats.width, spec.size, `${spec.relPath} width mismatch`);
    assert.equal(stats.height, spec.size, `${spec.relPath} height mismatch`);
    assert.equal(stats.tauriYellowCount, 0, `${spec.relPath} must not contain Tauri yellow pixels`);
    assert.equal(stats.tauriCyanCount, 0, `${spec.relPath} must not contain Tauri cyan pixels`);
    assert.ok(stats.greenCount > 0, `${spec.relPath} must contain Cliora jade leaf`);
    assert.ok(stats.darkVeinCount > 0, `${spec.relPath} must contain dark vein`);
    assert.ok(stats.minMarginRatio >= 0.18, `${spec.relPath} safe margin must be >= 18%`);
    if (spec.kind === 'foreground') {
      assert.equal(stats.minAlpha, 255, `${spec.relPath} adaptive foreground must be fully opaque`);
      assert.equal(stats.edgeMinAlpha, 255, `${spec.relPath} adaptive foreground edges must be opaque`);
      assert.equal(stats.edgeNonLightCount, 0, `${spec.relPath} perimeter must stay on jade-ivory plate`);
      assert.ok(
        stats.maxDiameterRatio <= 0.615,
        `${spec.relPath} foreground diameter ${(stats.maxDiameterRatio * 100).toFixed(1)}% must stay within Android Adaptive safe zone`,
      );
    } else {
      assert.equal(stats.centerAlpha, 255, `${spec.relPath} legacy launcher body must be opaque`);
      assert.ok(stats.opaqueCount > 0, `${spec.relPath} must have non-empty opaque pixels`);
    }
  }

  const adaptiveXml = fs.readFileSync(
    path.join(mockAndroidRes, 'mipmap-anydpi-v26', 'ic_launcher.xml'),
    'utf8',
  );
  assert.ok(adaptiveXml.includes('@mipmap/ic_launcher_foreground'));
  assert.ok(adaptiveXml.includes('@color/ic_launcher_background'));
  const roundAdaptiveXml = fs.readFileSync(
    path.join(mockAndroidRes, 'mipmap-anydpi-v26', 'ic_launcher_round.xml'),
    'utf8',
  );
  assert.equal(roundAdaptiveXml, adaptiveXml);
  const bgXml = fs.readFileSync(
    path.join(mockAndroidRes, 'values', 'ic_launcher_background.xml'),
    'utf8',
  );
  assert.ok(bgXml.toLowerCase().includes(MOBILE_ICON_BG_COLOR.toLowerCase()));

  const androidSecondRun = patchAndroidProject(mockAndroidDir);
  assert.equal(androidSecondRun.changed, false, 'patchAndroidProject must be idempotent');
  assert.equal(androidSecondRun.icons.changed, false);

  // Regeneration can remove the ML Kit rules alone, leaving every icon up to date.
  assert.equal(androidResult.rulesPath, path.join(app, 'cliora-mlkit.pro'));
  const rules = fs.readFileSync(androidResult.rulesPath, 'utf8');
  assert.match(rules, /-keep class com\.google\.mlkit\.\*\* implements com\.google\.firebase\.components\.ComponentRegistrar \{ public <init>\(\); \}/);
  fs.unlinkSync(androidResult.rulesPath);
  const restored = patchAndroidProject(mockAndroidDir);
  assert.equal(restored.changed, true);
  assert.equal(restored.icons.changed, false);
  assert.equal(fs.readFileSync(androidResult.rulesPath, 'utf8'), rules);
  assert.equal(fs.readFileSync(existing, 'utf8'), '-keep class example.Custom');

  // 2. Mock iOS gen/apple directory with default placeholder icons + Contents.json + Info.plist.
  const mockAppleDir = path.join(tmpRoot, 'gen', 'apple');
  const mockAppIconSet = path.join(mockAppleDir, 'Assets.xcassets', 'AppIcon.appiconset');
  fs.mkdirSync(mockAppIconSet, { recursive: true });
  const contentsJson = JSON.stringify({ images: [{ filename: 'AppIcon-512@2x.png', size: '1024x1024' }] });
  fs.writeFileSync(path.join(mockAppIconSet, 'Contents.json'), contentsJson, 'utf8');
  for (const spec of IOS_NATIVE_ICON_SPECS) {
    fs.writeFileSync(path.join(mockAppIconSet, spec.fileName), tauriPlaceholderPng);
  }
  fs.mkdirSync(path.join(mockAppleDir, 'cliora-mobile_iOS'), { recursive: true });
  fs.writeFileSync(
    path.join(mockAppleDir, 'cliora-mobile_iOS', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>com.cliora.mobile</string>\n</dict>\n</plist>\n',
    'utf8',
  );

  const iosResult = patchIosProject(mockAppleDir);
  assert.equal(iosResult.changed, true);
  assert.equal(iosResult.icons.changed, true);
  assert.equal(iosResult.icons.syncedFiles.length, IOS_NATIVE_ICON_SPECS.length);
  assert.equal(
    fs.readFileSync(path.join(mockAppIconSet, 'Contents.json'), 'utf8'),
    contentsJson,
    'patchIosProject must preserve AppIcon.appiconset/Contents.json',
  );

  for (const spec of IOS_NATIVE_ICON_SPECS) {
    const dest = path.join(mockAppIconSet, spec.fileName);
    assert.ok(fs.existsSync(dest), `missing synced iOS icon: ${spec.fileName}`);
    const bytes = fs.readFileSync(dest);
    assert.equal(bytes.equals(tauriPlaceholderPng), false, `${spec.fileName} must overwrite placeholder icon`);
    const stats = inspectNativeMobileIconPng(bytes, spec.fileName);
    assert.equal(stats.width, spec.size, `${spec.fileName} width mismatch`);
    assert.equal(stats.height, spec.size, `${spec.fileName} height mismatch`);
    assert.equal(stats.minAlpha, 255, `${spec.fileName} must have zero transparent pixels for iOS`);
    assert.equal(stats.edgeMinAlpha, 255, `${spec.fileName} edges must be opaque`);
    assert.equal(stats.edgeNonLightCount, 0, `${spec.fileName} perimeter must stay on jade-ivory plate`);
    assert.equal(stats.tauriYellowCount, 0, `${spec.fileName} must not contain Tauri yellow pixels`);
    assert.equal(stats.tauriCyanCount, 0, `${spec.fileName} must not contain Tauri cyan pixels`);
    assert.ok(stats.greenCount > 0, `${spec.fileName} must contain Cliora jade leaf`);
    assert.ok(stats.darkVeinCount > 0, `${spec.fileName} must contain dark vein`);
    assert.ok(stats.minMarginRatio >= 0.18, `${spec.fileName} safe margin must be >= 18%`);
    assert.ok(stats.maxDiameterRatio <= 0.62, `${spec.fileName} foreground diameter must stay within safe zone`);
  }

  const iosSecondRun = patchIosProject(mockAppleDir);
  assert.equal(iosSecondRun.changed, false, 'patchIosProject must be idempotent');
  assert.equal(iosSecondRun.icons.changed, false);

  // 3. Tracked files under mobile-app/src-tauri/icons must remain untouched.
  assert.deepEqual(
    snapshotTrackedIcons(),
    beforeTrackedIcons,
    'native icon sync must not modify or pollute mobile-app/src-tauri/icons/',
  );
  })();

  // verifyNativeMobileIconPng rejects Tauri default yellow/cyan logos, blank placeholders, and transparent iOS icons
  (() => {
  const tauriLike = encodeSyntheticRgbaPng(64, 64, (x) =>
    x < 32 ? [255, 193, 49, 255] : [36, 200, 219, 255],
  );
  assert.throws(
    () => verifyNativeMobileIconPng(tauriLike, { label: 'tauri-default', expectedSize: 64, requireOpaque: true }),
    /Tauri default yellow\/cyan logo/,
  );

  const blankPlate = encodeSyntheticRgbaPng(64, 64, () => [229, 243, 235, 255]);
  assert.throws(
    () => verifyNativeMobileIconPng(blankPlate, { label: 'blank-placeholder', expectedSize: 64, requireOpaque: true }),
    /missing Cliora jade leaf/,
  );

  const transparentEdge = encodeSyntheticRgbaPng(64, 64, (x, y) => {
    if (x === 0 && y === 0) return [229, 243, 235, 0];
    if (x >= 24 && x <= 40 && y >= 24 && y <= 34) return [23, 125, 88, 255];
    if (x >= 30 && x <= 34 && y >= 35 && y <= 40) return [22, 33, 28, 255];
    return [229, 243, 235, 255];
  });
  assert.throws(
    () => verifyNativeMobileIconPng(transparentEdge, { label: 'transparent-ios', expectedSize: 64, requireOpaque: true }),
    /fully opaque/,
  );
  })();

  // release.yml and MOBILE_BUILD.md invoke patch-android and patch-ios after native init and guard tracked icons
  (() => {
  const releaseYml = fs.readFileSync(repoPath('.github/workflows/release.yml'), 'utf8');
  const androidInitIdx = releaseYml.indexOf('tauri -- android init');
  const androidPatchIdx = releaseYml.indexOf(
    'node scripts/mobile-release.mjs patch-android --android-dir mobile-app/src-tauri/gen/android',
  );
  const androidBuildIdx = releaseYml.indexOf('tauri -- android build');
  assert.ok(androidInitIdx > 0, 'release.yml must run tauri android init');
  assert.ok(androidPatchIdx > androidInitIdx, 'release.yml must call patch-android after android init');
  assert.ok(androidBuildIdx > androidPatchIdx, 'release.yml must call patch-android before android build');

  const iosInitIdx = releaseYml.indexOf('tauri -- ios init');
  const iosPatchIdx = releaseYml.indexOf(
    'node scripts/mobile-release.mjs patch-ios --apple-dir mobile-app/src-tauri/gen/apple',
  );
  const iosBuildIdx = releaseYml.indexOf('tauri -- ios build');
  assert.ok(iosInitIdx > 0, 'release.yml must run tauri ios init');
  assert.ok(iosPatchIdx > iosInitIdx, 'release.yml must call patch-ios after ios init');
  assert.ok(iosBuildIdx > iosPatchIdx, 'release.yml must call patch-ios before ios build');

  const mobileBuildDoc = fs.readFileSync(repoPath('mobile-app/src-tauri/MOBILE_BUILD.md'), 'utf8');
  assert.ok(
    mobileBuildDoc.includes('node ../scripts/mobile-release.mjs patch-android --android-dir src-tauri/gen/android'),
    'MOBILE_BUILD.md must document patch-android after tauri android init',
  );
  assert.ok(
    mobileBuildDoc.includes('node ../scripts/mobile-release.mjs patch-ios --apple-dir src-tauri/gen/apple'),
    'MOBILE_BUILD.md must document patch-ios after tauri ios init',
  );
  })();

  // mobile-app/public/sw.js precaches /icons/icon-maskable-512.png alongside other manifest icons
  (() => {
  const swSource = fs.readFileSync(repoPath('mobile-app/public/sw.js'), 'utf8');
  const precacheMatch = swSource.match(/const\s+PRECACHE_SHELL_URLS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(precacheMatch, 'sw.js must define PRECACHE_SHELL_URLS');
  const precacheBody = precacheMatch[1];
  for (const expectedUrl of [
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-maskable-512.png',
    '/icons/apple-touch-icon.png',
  ]) {
    assert.ok(
      precacheBody.includes(`'${expectedUrl}'`) || precacheBody.includes(`"${expectedUrl}"`),
      `sw.js PRECACHE_SHELL_URLS must include ${expectedUrl}`,
    );
  }
  })();
});
