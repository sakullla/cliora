/**
 * Synthetic captures of the redesigned library, memory, settings, sync, remote and dialog pages at a
 * realistic size: over a hundred entries, long names, empty and failed reads. Browser evidence only.
 * node scripts/capture-paper-pages.mjs [--only library-*] [--widths 1160,1440] [--themes light,dark] [--locale en] [--density relaxed]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { installPromptFixtureBridge } from './capture-prompt-fixtures.mjs';
import { compilePatterns, findOverflow, fixDensity, readOption, runPool, settleCapture, startPreview } from './capture-ready.mjs';
import { mock } from './capture-ui-mock.mjs';
import { paperPageScenes } from './capture-paper-pages-scenes.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const argv = process.argv.slice(2);
const list = (flag, fallback) => readOption(argv, flag, fallback).split(',').filter(Boolean);
const widths = list('--widths', '720,1160,1440,1920').map(Number);
const themes = list('--themes', 'light,dark');
const locale = readOption(argv, '--locale', 'zh');
const density = readOption(argv, '--density', '');
const only = readOption(argv, '--only', '');
const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/paper-white-pages-2026-12-25'));
const heights = { 1440: 900, 1920: 1080, 2560: 1440 };
const matches = only ? compilePatterns(only) : null;
const wanted = (name) => !matches || matches.some((pattern) => pattern.test(name));
const scenes = paperPageScenes.filter((scene) => wanted(scene.name));
const server = process.env.CLIORA_PREVIEW_URL ? null : await startPreview(root);
const browser = await chromium.launch();
if (density) fixDensity(browser, density);
const failures = [];
const metrics = [];
try {
  const tasks = scenes.flatMap((scene) => (scene.widths ?? widths).filter((width) => widths.includes(width)).flatMap((width) => (scene.themes ?? themes).filter((theme) => themes.includes(theme)).map((theme) => ({ scene, width, theme }))));
  await runPool(tasks, 3, async ({ scene, width, theme }) => {
    const label = `${scene.name}-${theme}-${width}${locale === 'en' ? '-en' : ''}${density ? `-${density}` : ''}`;
    const page = await browser.newPage({ viewport: { width, height: heights[width] ?? 780 }, locale: locale === 'en' ? 'en-US' : 'zh-CN', colorScheme: theme, reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    page.on('pageerror', (error) => failures.push(`${label}: ${error.message}`));
    try {
      await page.addInitScript((language) => localStorage.setItem('cliora:language', language), locale);
      await scene.install?.(page, { theme, locale }) ?? null;
      if (!scene.install) {
        await page.addInitScript(mock, theme);
        await page.addInitScript(scene.overrides, scene.data ?? null);
        await page.addInitScript(installPromptFixtureBridge);
        await page.addInitScript(() => { const { invoke } = window.__TAURI_INTERNALS__; window.__TAURI_INTERNALS__.invoke = (command, args) => invoke(command === 'set_language' ? 'get_bootstrap' : command, args); });
      }
      await page.goto(process.env.CLIORA_PREVIEW_URL ?? server.url);
      await scene.run(page, { width, theme, en: locale === 'en' });
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      if (over.length) failures.push(`${label}: overflow ${JSON.stringify(over).slice(0, 400)}`);
      const measured = await page.evaluate((selector) => {
        if (!selector) return null;
        const rows = [...document.querySelectorAll(selector)].filter((node) => node.getClientRects().length);
        const boxes = rows.map((node) => node.getBoundingClientRect());
        const clip = rows[0]?.closest('ul, [data-scroll-body]')?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
        return { rows: rows.length, height: [...new Set(boxes.map((box) => Math.round(box.height)))], full: boxes.filter((box) => box.top >= clip.top - 1 && box.bottom <= Math.min(clip.bottom, innerHeight) + 1).length };
      }, scene.rows ?? null);
      if (measured) metrics.push(`${label} ${JSON.stringify(measured)}`);
      const dir = path.join(out, scene.folder);
      fs.mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: path.join(dir, `${label}.png`), animations: 'disabled' });
    } catch (error) {
      failures.push(`${label}: ${String(error?.message ?? error).split('\n').slice(0, 3).join(' | ')}`);
      const dir = path.join(out, '_failed'); fs.mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: path.join(dir, `${label}.png`) }).catch(() => {});
    } finally { await page.close(); }
  });
} finally { await browser.close(); await server?.close(); }
console.log(metrics.sort().join('\n'));
console.log(failures.length ? `FAILED\n${failures.join('\n')}` : 'ok');
if (failures.length) process.exitCode = 1;
