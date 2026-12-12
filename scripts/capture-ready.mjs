import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { preview } from 'vite';

export const ACCEPTANCE_NOTE = 'Playwright 与合成 IPC 截图仅用于浏览器界面检查，不是 WebView2、真实桌面主题/焦点/键盘或原生 CLI/文件写入验收；未执行的平台行为均为未验证。';
export const ACCEPTANCE = {
  kind: 'playwright-synthetic-ipc',
  nativePlatform: 'unverified',
  webview2: 'unverified',
  desktopThemeFocusKeyboard: 'unverified',
  nativeCliAndFileWrites: 'unverified',
  note: ACCEPTANCE_NOTE,
};

/** Only prune PNGs owned by the previous gallery, after a successful replacement. */
export function previousCaptureCleanup(directory, manifestName) {
  const root = path.resolve(directory);
  let previous = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestName), 'utf8'));
    previous = (manifest.captures ?? manifest.shots ?? []).map((shot) => typeof shot === 'string' ? shot : shot.file ?? `${shot.name}.png`);
  } catch { /* A first run has no owned screenshots to remove. */ }
  return (files) => {
    if (!files.length) return;
    const keep = new Set(files);
    for (const file of previous) {
      if (typeof file !== 'string' || !file.endsWith('.png') || path.basename(file) !== file || keep.has(file)) continue;
      const target = path.resolve(root, file);
      if (path.dirname(target) !== root) continue;
      try { if (fs.lstatSync(target).isFile()) fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
}

/** Wait for paint/font work after a scenario has reached its observable UI state. */
export async function settleCapture(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/** Give each scene one theme per requested width, with both themes represented in the gallery. */
export function sceneTheme(themes, widths, width, index) {
  return themes[(widths.indexOf(width) + index) % themes.length];
}

/** Evaluable in-page check: visible elements crossing viewport edges, ignoring deliberately clipped scroll containers. */
export function findOverflow() {
  const hits = [...document.querySelectorAll('main,section,article,input,textarea,select,button')].filter((el) => {
    if (!el.getClientRects().length) return false;
    let { left, right } = el.getBoundingClientRect();
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(parent).overflowX)) {
        const rect = parent.getBoundingClientRect();
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
    }
    return right > left && (right > innerWidth + 1 || left < -1);
  }).map((el) => ({ tag: el.tagName, text: (el.textContent ?? '').trim().slice(0, 60) }));
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
    hits.push({ tag: 'HTML', text: 'scrollWidth>clientWidth' });
  }
  return hits;
}

/** Switch the active CLI inside the 工具 workspace header. */
export async function openCli(page, name) {
  const region = page.getByRole('region', { name: '工具' });
  if (!await region.isVisible()) await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const title = region.locator('[data-workspace-chrome] h2');
  await title.waitFor();
  const picker = title.getByRole('button', { name: /，切换 CLI$/ });
  if (await picker.count() && !(await picker.getAttribute('aria-label')).startsWith(`${name}，`)) {
    await picker.click();
    await page.getByRole('listbox', { name: /，切换 CLI$/ }).getByRole('option').filter({ has: page.getByText(name, { exact: true }) }).click();
  }
  await region.getByRole('heading', { level: 2, name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(，切换 CLI)?$`) }).waitFor();
}

export function resolveJobs(fallback = 3) {
  const raw = process.env.CLIORA_CAPTURE_JOBS;
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new Error(`CLIORA_CAPTURE_JOBS must be a positive integer, got "${raw}".`);
  return Number(raw.trim());
}

export function readOption(argv, flag, fallback) {
  const index = argv.indexOf(flag);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

export function parseCaptureArgs(argv, defaults = {}) {
  const themeOption = readOption(argv, '--theme', defaults.theme ?? 'all');
  if (!['all', 'light', 'dark'].includes(themeOption)) throw new Error('Invalid --theme; use all, light or dark');
  const themes = themeOption === 'all' ? ['light', 'dark'] : [themeOption];
  const full = argv.includes('--full');
  const compat640 = process.env.CLIORA_CAPTURE_640 === '1' || argv.includes('--compat-640');
  const defaultSizes = full ? (compat640 ? [1360, 900, 720, 640] : [1360, 900, 720]) : (defaults.widths ?? [1360]);
  const sizeOption = readOption(argv, '--size', defaults.size ?? (full ? 'all' : String(defaultSizes.join(','))));
  const widths = sizeOption === 'all'
    ? (compat640 ? [1360, 900, 720, 640] : [1360, 900, 720])
    : [...new Set(sizeOption.split(',').map(Number))];
  if (!widths.length || widths.some((width) => !Number.isFinite(width) || width <= 0)) {
    throw new Error('Invalid --size; use all or comma-separated widths (e.g. 1360 or 1360,720)');
  }
  const only = readOption(argv, '--only', '');
  const list = argv.includes('--list');
  const skipBuild = argv.includes('--skip-build');
  return { themeOption, themes, sizeOption, widths, full, only, list, skipBuild, jobs: resolveJobs(defaults.jobs ?? 3) };
}

export function compilePatterns(only) {
  const parts = String(only ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return [];
  return parts.map((pattern) => new RegExp('^' + pattern.split('').map((ch) => ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[\\^$+.[\]{}()|]/g, '\\$&')).join('') + '$'));
}

/** Plan exact (scene, theme, width) tasks without double-execution waste under --theme all. */
export function planTasks(scenes, { themes, widths, full = false, only = '' }) {
  const patterns = compilePatterns(only);
  const tasks = [];
  for (const width of widths) {
    for (const [index, scene] of scenes.entries()) {
      const targetWidth = scene.fixedWidth ?? width;
      const candidateThemes = full || patterns.length
        ? themes
        : [scene.fixedTheme && themes.includes(scene.fixedTheme) ? scene.fixedTheme : sceneTheme(themes, widths, width, index)];
      for (const theme of candidateThemes) {
        const shotName = `${scene.name}-${theme}-${targetWidth}`;
        if (patterns.length) {
          const matched = patterns.some((re) => re.test(scene.name) || re.test(shotName));
          if (!matched) continue;
        }
        tasks.push({ scene, theme, width: targetWidth, shotName });
      }
    }
  }
  // Deduplicate in case a scene pins fixedWidth and multiple widths were requested.
  const seen = new Set();
  return tasks.filter((task) => {
    if (seen.has(task.shotName)) return false;
    seen.add(task.shotName);
    return true;
  });
}

/** Bounded concurrent worker pool. */
export async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const next = items[cursor++];
      await worker(next);
    }
  }));
}

export async function waitReachable(url, attempts = 50) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch { /* waiting for preview */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** Reuse CLIORA_PREVIEW_URL if provided, otherwise start one ephemeral Vite preview server. */
export async function startPreview(root, buildDir = path.resolve(root, process.env.CLIORA_PRODUCT_BUILD_OUT ?? 'dist')) {
  const external = process.env.CLIORA_PREVIEW_URL;
  if (external) {
    if (!await waitReachable(external)) throw new Error(`预览服务未就绪：${external}。请先构建并启动 Vite preview，再运行捕获。`);
    return { url: external, close: async () => {} };
  }
  if (!fs.existsSync(path.join(buildDir, 'index.html'))) {
    throw new Error(`未找到构建产物：${path.join(buildDir, 'index.html')}。请先运行 npm run build。`);
  }
  const port = await new Promise((resolve, reject) => {
    const reservation = net.createServer();
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', () => {
      const address = reservation.address();
      reservation.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
  const server = await preview({ root, logLevel: 'warn', build: { outDir: buildDir }, preview: { host: '127.0.0.1', port, strictPort: true, open: false } });
  const url = `http://127.0.0.1:${port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.httpServer.closeAllConnections?.();
    await new Promise((resolve) => server.httpServer.close(() => resolve()));
  };
  return { url, close };
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/** Write unified manifest JSON, index.html gallery, and README.md, then prune obsolete PNGs on success. */
export function writeGallery(out, { title, manifestName, description = '', invocation = '', shots, failures, prune = null, extra = {} }) {
  fs.mkdirSync(out, { recursive: true });
  const success = failures.length === 0 && shots.length > 0;
  const manifest = {
    capturedAt: new Date().toISOString(),
    synthetic: true,
    acceptance: ACCEPTANCE,
    invocation,
    success,
    imageCount: shots.length,
    shots,
    failures,
    ...extra,
  };
  fs.writeFileSync(path.join(out, manifestName), JSON.stringify(manifest, null, 2) + '\n');
  const cards = shots.map((shot) => {
    const label = shot.title ?? shot.name;
    const problem = (shot.pageErrors?.length || shot.overflow || shot.actionError) ? ' · problem' : '';
    return `<figure data-scenario="${escapeHtml(shot.name)}" data-theme="${escapeHtml(shot.theme)}" data-width="${shot.width}"><a href="${escapeHtml(shot.file)}" target="_blank" rel="noopener"><img loading="lazy" src="${escapeHtml(shot.file)}" alt="${escapeHtml(label)}"></a><figcaption>${escapeHtml(label)}<small>${escapeHtml(shot.theme)} · ${shot.width}px${problem}</small>${shot.state ? `<small>${escapeHtml(shot.state)}</small>` : ''}</figcaption></figure>`;
  }).join('\n');
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;background:#111316;color:#eceef2;font:14px/1.5 system-ui}header{position:sticky;top:0;padding:18px 24px;background:#181b20;border-bottom:1px solid #2b303a;z-index:2}h1{font-size:20px;margin:0 0 6px}p{margin:4px 0;color:#9da5b4}a{color:#7dd3fc}main{padding:20px 24px;display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:18px}figure{margin:0;padding:10px;background:#181b20;border:1px solid #2b303a;border-radius:10px}img{width:100%;height:280px;object-fit:contain;background:#090a0d;border-radius:6px}figcaption{padding:8px 2px 0}small{display:block;color:#9da5b4;font-size:12px}</style></head><body><header><h1>${escapeHtml(title)}</h1><p>${success ? '捕获通过' : '捕获存在失败'} · ${shots.length} 张 · ${failures.length} 项失败 · <a href="${escapeHtml(manifestName)}">manifest</a></p><p>${escapeHtml(ACCEPTANCE_NOTE)}</p></header><main>${cards}</main></body></html>`);
  const rows = shots.map((shot) => `| ${shot.title ?? shot.name} | ${shot.theme} | ${shot.width} | [${shot.file}](${shot.file}) |`).join('\n');
  fs.writeFileSync(path.join(out, 'README.md'), `# ${title}\n\n[浏览图片画廊](index.html) · [机器可读清单](${manifestName})\n\n${description ? `${description}\n\n` : ''}${ACCEPTANCE_NOTE}\n\n本次共生成 ${shots.length} 张截图，${failures.length} 项失败。\n\n| 场景 | 主题 | 宽度 | 图片 |\n| --- | --- | --- | --- |\n${rows}\n`);
  if (success && prune) prune(shots.map((shot) => shot.file));
  return manifest;
}

export function isMainModule(metaUrl) {
  return Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === metaUrl;
}
