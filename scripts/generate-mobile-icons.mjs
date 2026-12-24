#!/usr/bin/env node
/**
 * Deterministically generates all Cliora Mobile Companion icon assets (PWA, iOS,
 * Android / Tauri) from the single vector source `mobile-app/assets/icon-source.svg`.
 *
 * All generated PNG/ICO assets carry a full-bleed opaque jade-ivory gradient plate
 * (alpha === 255 on every pixel) with the Cliora jade leaf optically centered inside
 * the center ~60% safe zone (strictly within Android Adaptive Icon 66/108 and PWA
 * maskable 80% circular safe areas).
 *
 * Usage:
 *   node scripts/generate-mobile-icons.mjs
 *   node scripts/generate-mobile-icons.mjs --preview /tmp/mobile-icon-preview.png
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const SOURCE_SVG_PATH = path.join(REPO_ROOT, 'mobile-app/assets/icon-source.svg');

export const MOBILE_PNG_TARGETS = Object.freeze([
  Object.freeze({ relPath: 'mobile-app/public/icons/apple-touch-icon.png', size: 180 }),
  Object.freeze({ relPath: 'mobile-app/public/icons/icon-192.png', size: 192 }),
  Object.freeze({ relPath: 'mobile-app/public/icons/icon-512.png', size: 512 }),
  Object.freeze({ relPath: 'mobile-app/public/icons/icon-maskable-512.png', size: 512 }),
  Object.freeze({ relPath: 'mobile-app/src-tauri/icons/32x32.png', size: 32 }),
  Object.freeze({ relPath: 'mobile-app/src-tauri/icons/128x128.png', size: 128 }),
  Object.freeze({ relPath: 'mobile-app/src-tauri/icons/128x128@2x.png', size: 256 }),
  Object.freeze({ relPath: 'mobile-app/src-tauri/icons/icon.png', size: 1024 }),
]);

export const ICO_TARGET_REL_PATH = 'mobile-app/src-tauri/icons/icon.ico';
export const ICO_SIZES = Object.freeze([16, 24, 32, 48, 64, 256]);

export function buildIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...frames.map((frame) => frame.png)]);
}

function buildRenderHtml(svgBase64) {
  return `<!doctype html>
<html>
<body style="margin:0;background:transparent">
<script>
window.renderSizes = (sizes) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => {
    try {
      // Master 1024x1024 opaque raster
      const master = document.createElement('canvas');
      master.width = 1024;
      master.height = 1024;
      const mctx = master.getContext('2d', { alpha: false });
      mctx.imageSmoothingEnabled = true;
      mctx.imageSmoothingQuality = 'high';
      mctx.drawImage(img, 0, 0, 1024, 1024);

      const results = sizes.map((side) => {
        if (side === 1024) {
          return { side, dataUrl: master.toDataURL('image/png') };
        }
        // Stepwise high-quality downscale from 1024 prevents aliasing on small icons (16-64px)
        let src = master;
        let cur = 1024;
        while (cur / 2 >= side * 1.5 && cur > side) {
          const next = Math.max(side, Math.round(cur / 2));
          const step = document.createElement('canvas');
          step.width = next;
          step.height = next;
          const sctx = step.getContext('2d', { alpha: false });
          sctx.imageSmoothingEnabled = true;
          sctx.imageSmoothingQuality = 'high';
          sctx.drawImage(src, 0, 0, next, next);
          src = step;
          cur = next;
        }
        const out = document.createElement('canvas');
        out.width = side;
        out.height = side;
        const octx = out.getContext('2d', { alpha: false });
        octx.imageSmoothingEnabled = true;
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(src, 0, 0, side, side);
        return { side, dataUrl: out.toDataURL('image/png') };
      });
      resolve(results);
    } catch (err) {
      reject(err);
    }
  };
  img.onerror = () => reject(new Error('Failed to load icon-source.svg'));
  img.src = 'data:image/svg+xml;base64,${svgBase64}';
});
</script>
</body>
</html>`;
}

function buildPreviewHtml(png512Base64, png180Base64, png32Base64) {
  const src512 = `data:image/png;base64,${png512Base64}`;
  const src180 = `data:image/png;base64,${png180Base64}`;
  const src32 = `data:image/png;base64,${png32Base64}`;
  const row = (bg, labelColor, title) => `
    <div style="margin-bottom:16px">
      <div style="font-size:13px;font-weight:600;color:${labelColor};margin-bottom:8px">${title}</div>
      <div style="display:flex;gap:22px;align-items:center;padding:20px;background:${bg};border-radius:16px">
        <div style="text-align:center">
          <img src="${src512}" style="width:128px;height:128px;display:block;box-shadow:0 2px 10px rgba(0,0,0,0.14)"/>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">Full Square</div>
        </div>
        <div style="text-align:center">
          <img src="${src180}" style="width:128px;height:128px;border-radius:28.6px;display:block;box-shadow:0 2px 10px rgba(0,0,0,0.14)"/>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">iOS Squircle</div>
        </div>
        <div style="text-align:center">
          <img src="${src512}" style="width:128px;height:128px;border-radius:18px;display:block;box-shadow:0 2px 10px rgba(0,0,0,0.14)"/>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">Rounded Rect</div>
        </div>
        <div style="text-align:center">
          <div style="width:128px;height:128px;border-radius:50%;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,0.14)">
            <img src="${src512}" style="width:160px;height:160px;margin:-16px 0 0 -16px;display:block"/>
          </div>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">PWA Maskable 80%</div>
        </div>
        <div style="text-align:center">
          <div style="width:128px;height:128px;border-radius:50%;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,0.14)">
            <img src="${src512}" style="width:192px;height:192px;margin:-32px 0 0 -32px;display:block"/>
          </div>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">Android Adaptive 72dp</div>
        </div>
        <div style="text-align:center">
          <img src="${src180}" style="width:60px;height:60px;border-radius:13.5px;display:block;margin:0 auto;box-shadow:0 1px 4px rgba(0,0,0,0.16)"/>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">60px Home</div>
        </div>
        <div style="text-align:center">
          <img src="${src32}" style="width:32px;height:32px;border-radius:7px;display:block;margin:0 auto;box-shadow:0 1px 3px rgba(0,0,0,0.16)"/>
          <div style="font-size:11px;color:${labelColor};margin-top:6px">32px Small</div>
        </div>
      </div>
    </div>`;
  return `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#20242b;font-family:-apple-system,BlinkMacSystemFont,sans-serif">
  ${row('#ffffff', '#3b4252', 'Light Wallpaper (#ffffff)')}
  ${row('#eef1f5', '#3b4252', 'Soft Gray Wallpaper (#eef1f5)')}
  ${row('#111418', '#c6cbd6', 'Dark Wallpaper (#111418)')}
</body>
</html>`;
}

export async function generateMobileIcons(options = {}) {
  const svgPath = options.sourceSvgPath ?? SOURCE_SVG_PATH;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const svgRaw = fs.readFileSync(svgPath);
  const svgBase64 = svgRaw.toString('base64');

  const allSizes = [...new Set([
    ...MOBILE_PNG_TARGETS.map((t) => t.size),
    ...ICO_SIZES,
  ])].sort((a, b) => a - b);

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
    await page.setContent(buildRenderHtml(svgBase64));
    const rendered = await page.evaluate((sizes) => window.renderSizes(sizes), allSizes);
    const pngBySize = new Map(
      rendered.map(({ side, dataUrl }) => [side, Buffer.from(dataUrl.split(',')[1], 'base64')]),
    );

    const written = [];
    for (const target of MOBILE_PNG_TARGETS) {
      const outPath = path.join(repoRoot, target.relPath);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const buf = pngBySize.get(target.size);
      if (!buf) throw new Error(`Missing rendered PNG for size ${target.size}`);
      fs.writeFileSync(outPath, buf);
      written.push(target.relPath);
    }

    const icoBuf = buildIco(ICO_SIZES.map((size) => ({ size, png: pngBySize.get(size) })));
    const icoPath = path.join(repoRoot, ICO_TARGET_REL_PATH);
    fs.mkdirSync(path.dirname(icoPath), { recursive: true });
    fs.writeFileSync(icoPath, icoBuf);
    written.push(ICO_TARGET_REL_PATH);

    if (options.previewPath) {
      const previewPage = await browser.newPage({ viewport: { width: 1080, height: 760 }, deviceScaleFactor: 1 });
      await previewPage.setContent(
        buildPreviewHtml(
          pngBySize.get(512).toString('base64'),
          pngBySize.get(180).toString('base64'),
          pngBySize.get(32).toString('base64'),
        ),
      );
      fs.mkdirSync(path.dirname(path.resolve(options.previewPath)), { recursive: true });
      await previewPage.screenshot({ path: options.previewPath, fullPage: true });
      await previewPage.close();
    }

    await page.close();
    return { written };
  } finally {
    await browser.close();
  }
}

function parseCliArgs(argv) {
  let previewPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--preview' && argv[i + 1]) {
      previewPath = argv[i + 1];
      i += 1;
    }
  }
  return { previewPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { previewPath } = parseCliArgs(process.argv.slice(2));
  const { written } = await generateMobileIcons({ previewPath });
  for (const rel of written) {
    console.log(rel);
  }
  if (previewPath) {
    console.log(`preview: ${previewPath}`);
  }
}
