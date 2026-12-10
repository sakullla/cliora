import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/components/WindowControls.tsx', import.meta.url), 'utf8')
  .replace("import { useEffect, useState } from 'react';", 'const useEffect = () => {}; const useState = (v) => [v, () => {}];')
  .replace("import { getCurrentWindow } from '@tauri-apps/api/window';", 'const getCurrentWindow = () => ({});')
  .replace("import { useTranslation } from 'react-i18next';", 'const useTranslation = () => ({ t: (k) => k });')
  .replace("import { native } from '../lib/native';", 'const native = { startWindowDragging: async () => {} };');

const js = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
  },
}).outputText;

const { isWindowDragTarget, windowDragRegionProps } = await import(
  `data:text/javascript;base64,${Buffer.from(js).toString('base64')}`
);

function el(tagName, attrs = {}, parent = null) {
  const normalized = Object.fromEntries(
    Object.entries(attrs).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    nodeType: 1,
    tagName,
    parentElement: parent,
    parentNode: parent,
    getAttribute(name) {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(normalized, key) ? normalized[key] : null;
    },
  };
}

function textNode(parent) {
  return {
    nodeType: 3,
    parentElement: parent,
    parentNode: parent,
  };
}

function chainOf(node) {
  const path = [];
  let cur = node;
  while (cur) {
    path.push(cur);
    cur = cur.parentNode ?? null;
  }
  path.push({ nodeType: 9 }, {});
  return path;
}

test('windowDragRegionProps emits Windows custom attr and preserves native attr on macOS/Linux', () => {
  assert.deepEqual(windowDragRegionProps(null), {});
  assert.deepEqual(windowDragRegionProps('windows'), { 'data-window-drag-region': 'deep' });
  assert.deepEqual(windowDragRegionProps('windows', 'self'), { 'data-window-drag-region': 'self' });
  assert.deepEqual(windowDragRegionProps('macos'), { 'data-tauri-drag-region': 'deep' });
  assert.deepEqual(windowDragRegionProps('macos', 'self'), { 'data-tauri-drag-region': '' });
  assert.deepEqual(windowDragRegionProps('linux'), { 'data-tauri-drag-region': 'deep' });
  assert.deepEqual(windowDragRegionProps('linux', 'self'), { 'data-tauri-drag-region': '' });
});

test('isWindowDragTarget handles deep, self, empty, and false regions', () => {
  assert.equal(isWindowDragTarget(null), false);

  const deepBar = el('HEADER', { 'data-window-drag-region': 'deep' });
  const titleSpan = el('SPAN', {}, deepBar);
  const titleText = textNode(titleSpan);
  assert.equal(isWindowDragTarget(deepBar, chainOf(deepBar)), true);
  assert.equal(isWindowDragTarget(titleSpan, chainOf(titleSpan)), true);
  assert.equal(isWindowDragTarget(titleText, chainOf(titleText)), true);
  // Also works without explicit composedPath by walking parent links.
  assert.equal(isWindowDragTarget(titleText), true);

  // Self and empty-string modes only drag when the direct element (or its direct text node) is hit.
  for (const mode of ['self', '']) {
    const selfBar = el('DIV', { 'data-window-drag-region': mode });
    const directText = textNode(selfBar);
    const child = el('SPAN', {}, selfBar);
    const childText = textNode(child);
    assert.equal(isWindowDragTarget(selfBar, chainOf(selfBar)), true, `direct hit on ${mode}`);
    assert.equal(isWindowDragTarget(directText, chainOf(directText)), true, `direct text on ${mode}`);
    assert.equal(isWindowDragTarget(child, chainOf(child)), false, `child element inside ${mode}`);
    assert.equal(isWindowDragTarget(childText, chainOf(childText)), false, `child text inside ${mode}`);
  }

  // Opt-out via either data-window-drag-region="false" or data-tauri-drag-region="false".
  const optOutWin = el('SPAN', { 'data-window-drag-region': 'false' }, deepBar);
  const optOutWinChild = el('STRONG', {}, optOutWin);
  assert.equal(isWindowDragTarget(optOutWin, chainOf(optOutWin)), false);
  assert.equal(isWindowDragTarget(optOutWinChild, chainOf(optOutWinChild)), false);

  const optOutTauri = el('SPAN', { 'data-tauri-drag-region': 'false' }, deepBar);
  const optOutTauriChild = el('svg', {}, optOutTauri);
  assert.equal(isWindowDragTarget(optOutTauri, chainOf(optOutTauri)), false);
  assert.equal(isWindowDragTarget(optOutTauriChild, chainOf(optOutTauriChild)), false);

  // Native-only data-tauri-drag-region="deep" does not activate the Windows handler.
  const nativeOnly = el('DIV', { 'data-tauri-drag-region': 'deep' });
  assert.equal(isWindowDragTarget(nativeOnly, chainOf(nativeOnly)), false);

  // Closest region wins when a deep region is explicitly nested inside an opt-out wrapper.
  const nestedDeep = el('DIV', { 'data-window-drag-region': 'deep' }, optOutWin);
  const nestedLeaf = el('SPAN', {}, nestedDeep);
  assert.equal(isWindowDragTarget(nestedLeaf, chainOf(nestedLeaf)), true);
});

test('isWindowDragTarget excludes interactive tags, contenteditable, tabindex, and interactive roles', () => {
  const deepBar = el('HEADER', { 'data-window-drag-region': 'deep' });

  for (const tag of ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']) {
    const control = el(tag, {}, deepBar);
    const label = textNode(control);
    assert.equal(isWindowDragTarget(control, chainOf(control)), false, `tag ${tag} excluded`);
    assert.equal(isWindowDragTarget(label, chainOf(label)), false, `text inside ${tag} excluded`);
    // Even if an interactive tag mistakenly carries data-window-drag-region="deep", it stays excluded.
    const selfDeepControl = el(tag, { 'data-window-drag-region': 'deep' });
    assert.equal(isWindowDragTarget(selfDeepControl, chainOf(selfDeepControl)), false, `tag ${tag} with deep excluded`);
  }

  for (const editableVal of ['', 'true', 'TRUE', 'plaintext-only']) {
    const editable = el('DIV', { contenteditable: editableVal }, deepBar);
    assert.equal(isWindowDragTarget(editable, chainOf(editable)), false, `contenteditable="${editableVal}" excluded`);
  }
  const nonEditable = el('DIV', { contenteditable: 'false' }, deepBar);
  assert.equal(isWindowDragTarget(nonEditable, chainOf(nonEditable)), true);

  for (const tabVal of ['0', '1', ' 2 ']) {
    const focusable = el('DIV', { tabindex: tabVal }, deepBar);
    assert.equal(isWindowDragTarget(focusable, chainOf(focusable)), false, `tabindex="${tabVal}" excluded`);
  }
  const negTab = el('DIV', { tabindex: '-1' }, deepBar);
  assert.equal(isWindowDragTarget(negTab, chainOf(negTab)), true, 'tabindex="-1" stays draggable');

  for (const role of ['button', 'link', 'menuitem', 'tab', 'switch', 'checkbox', 'combobox', 'textbox', 'toolbar']) {
    const widget = el('DIV', { role }, deepBar);
    const inner = el('SPAN', {}, widget);
    assert.equal(isWindowDragTarget(widget, chainOf(widget)), false, `role="${role}" excluded`);
    assert.equal(isWindowDragTarget(inner, chainOf(inner)), false, `child of role="${role}" excluded`);
  }

  // Non-interactive structural roles inside a deep region remain draggable unless explicitly opted out.
  for (const role of ['img', 'presentation', 'group', 'banner']) {
    const nonInteractive = el('SPAN', { role }, deepBar);
    assert.equal(isWindowDragTarget(nonInteractive, chainOf(nonInteractive)), true, `role="${role}" allowed`);
  }
});

test('isWindowDragTarget bubbles through lowercase SVG elements and Text nodes', () => {
  const deepBar = el('DIV', { 'data-window-drag-region': 'deep' });

  // Non-interactive icon (e.g., brand glyph) inside deep drag region -> draggable.
  const iconWrap = el('SPAN', {}, deepBar);
  const svg = el('svg', {}, iconWrap);
  const path = el('path', {}, svg);
  assert.equal(isWindowDragTarget(path, chainOf(path)), true);

  // SVG inside a button -> NOT draggable.
  const button = el('BUTTON', { tabindex: '-1' }, deepBar);
  const btnSvg = el('svg', {}, button);
  const btnPath = el('path', {}, btnSvg);
  assert.equal(isWindowDragTarget(btnPath, chainOf(btnPath)), false);

  // SVG inside a stageIcon marked with data-tauri-drag-region="false" -> NOT draggable.
  const stageIcon = el('SPAN', { role: 'img', 'data-tauri-drag-region': 'false', 'data-window-drag-region': 'false' }, deepBar);
  const stageSvg = el('svg', {}, stageIcon);
  const stagePath = el('path', {}, stageSvg);
  assert.equal(isWindowDragTarget(stagePath, chainOf(stagePath)), false);
});
