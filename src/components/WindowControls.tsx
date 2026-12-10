import { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';
import { native } from '../lib/native';

/**
 * How the native window frame is drawn. macOS keeps its traffic lights over the app (Overlay);
 * Windows and Linux run undecorated (see `src-tauri/src/lib.rs`) and the app draws the caption
 * buttons. Null in the browser preview, where there is no window to control.
 */
export type WindowChrome = 'macos' | 'windows' | 'linux';

const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'tablist',
  'textbox',
  'toolbar',
  'treeitem',
]);

type DragNodeLike = {
  nodeType?: number;
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  parentElement?: DragNodeLike | null;
  parentNode?: DragNodeLike | null;
};

function isElementLike(node: unknown): node is DragNodeLike & { tagName: string; getAttribute: (name: string) => string | null } {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as DragNodeLike;
  if (candidate.nodeType !== undefined && candidate.nodeType !== 1) return false;
  return typeof candidate.tagName === 'string' && typeof candidate.getAttribute === 'function';
}

function isInteractiveElement(el: { tagName: string; getAttribute: (name: string) => string | null }): boolean {
  if (INTERACTIVE_TAGS.has(el.tagName.toUpperCase())) return true;
  const editable = el.getAttribute('contenteditable');
  if (editable !== null && editable.toLowerCase() !== 'false') return true;
  const tabIndex = el.getAttribute('tabindex');
  if (tabIndex !== null) {
    const parsed = Number.parseInt(tabIndex.trim(), 10);
    if (!Number.isNaN(parsed) && parsed !== -1) return true;
  }
  const role = el.getAttribute('role');
  if (role) {
    for (const token of role.trim().toLowerCase().split(/\s+/)) {
      if (INTERACTIVE_ROLES.has(token)) return true;
    }
  }
  return false;
}

function dragChain(target: EventTarget | null, path?: readonly EventTarget[]): readonly unknown[] {
  if (path && path.length > 0) return path;
  const chain: DragNodeLike[] = [];
  let current = target as DragNodeLike | null;
  while (current) {
    chain.push(current);
    current = current.parentElement ?? current.parentNode ?? null;
  }
  return chain;
}

/**
 * Returns the drag-region attribute for a top-bar container (ADR-11).
 * macOS/Linux keep Tauri's native `data-tauri-drag-region`; Windows uses
 * `data-window-drag-region` so Tauri's built-in drag script does not invoke
 * `tao 0.38.0`'s sticky `start_dragging` path.
 */
export function windowDragRegionProps(
  chrome: WindowChrome | null,
  mode: 'deep' | 'self' = 'deep',
): Record<string, string> {
  if (!chrome) return {};
  if (chrome === 'windows') return { 'data-window-drag-region': mode };
  return { 'data-tauri-drag-region': mode === 'deep' ? 'deep' : '' };
}

/**
 * Checks whether a mousedown target inside a Windows custom drag region should
 * initiate window dragging, excluding interactive controls and explicit opt-outs.
 */
export function isWindowDragTarget(target: EventTarget | null, path?: readonly EventTarget[]): boolean {
  const chain = dragChain(target, path);
  let firstElement: DragNodeLike | null = null;
  for (const node of chain) {
    if (!isElementLike(node)) continue;
    if (!firstElement) firstElement = node;
    if (isInteractiveElement(node)) return false;
    const winRegion = node.getAttribute('data-window-drag-region');
    const tauriRegion = node.getAttribute('data-tauri-drag-region');
    if (winRegion === 'false' || tauriRegion === 'false') return false;
    if (winRegion === 'deep') return true;
    if (winRegion !== null && (winRegion === '' || winRegion === 'self') && node === firstElement) {
      return true;
    }
  }
  return false;
}

/**
 * Installs the Windows custom drag & double-click maximize handler once on `document` (ADR-11).
 * macOS/Linux keep native `data-tauri-drag-region` handling.
 */
export function useWindowDragHandler(chrome: WindowChrome | null): void {
  useEffect(() => {
    if (chrome !== 'windows') return;
    const onMouseDown = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || (event.buttons !== 0 && event.buttons !== 1)) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : undefined;
      if (!isWindowDragTarget(event.target, path)) return;
      if (event.detail === 2) {
        event.preventDefault();
        try { void getCurrentWindow().toggleMaximize().catch(() => {}); } catch { void 0; }
        return;
      }
      if (event.detail > 2) return;
      event.preventDefault();
      void native.startWindowDragging().catch(() => {});
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [chrome]);
}

export function detectWindowChrome(): WindowChrome | null {
  const internals = (window as Window & { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__;
  if (!internals?.metadata) return null;
  const agent = navigator.userAgent;
  if (/Mac/i.test(agent)) return 'macos';
  if (/Windows/i.test(agent)) return 'windows';
  if (/Linux|X11|CrOS/i.test(agent)) return 'linux';
  return null;
}

/** Tracks the maximized state so the middle button can offer Restore and the frame can drop its edge. */
export function useWindowMaximized(enabled: boolean): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const appWindow = getCurrentWindow();
    const read = () => { void appWindow.isMaximized().then((value) => { if (!disposed) setMaximized(value); }).catch(() => {}); };
    read();
    void appWindow.onResized(read).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [enabled]);
  return maximized;
}

/** Glyphs follow the platform: thin Fluent-style strokes on Windows, the GNOME/Adwaita set on Linux. */
function Glyph({ name, chrome }: { name: 'minimize' | 'maximize' | 'restore' | 'close'; chrome: WindowChrome }) {
  const size = chrome === 'linux' ? 12 : 10;
  const common = { width: size, height: size, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', strokeWidth: chrome === 'linux' ? 1.4 : 1, 'aria-hidden': true } as const;
  if (name === 'minimize') return <svg {...common}><path d="M0 5.5h10" /></svg>;
  if (name === 'maximize') return <svg {...common}><rect x=".5" y=".5" width="9" height="9" rx={chrome === 'linux' ? 1 : 0} /></svg>;
  if (name === 'restore') return <svg {...common}><rect x=".5" y="2.5" width="7" height="7" /><path d="M2.5 2.5V.5h7v7h-2" /></svg>;
  return <svg {...common}><path d="M.5.5l9 9M9.5.5l-9 9" /></svg>;
}

/**
 * Minimize, maximize/restore and close for an undecorated window. Close goes through the normal
 * close request, so the tray keeps the window the same way the native button did.
 * The buttons stay out of the Tab order, as native caption buttons do; the keyboard keeps the
 * system shortcuts (Alt+F4, Win+arrows).
 */
export function WindowControls({ chrome, maximized }: { chrome: WindowChrome; maximized: boolean }) {
  const { t } = useTranslation();
  if (chrome === 'macos') return null;
  const run = (action: (win: ReturnType<typeof getCurrentWindow>) => Promise<void>) => () => {
    try { void action(getCurrentWindow()).catch(() => {}); } catch { void 0; }
  };
  const toggleLabel = maximized ? t('common.shell.windowRestore') : t('common.shell.windowMaximize');
  return <div className="window-controls" data-chrome={chrome} data-tauri-drag-region="false" data-window-drag-region="false" role="group" aria-label={t('common.shell.windowControls')}>
    <button type="button" className="window-control" tabIndex={-1} aria-label={t('common.shell.windowMinimize')} title={t('common.shell.windowMinimize')} onClick={run((win) => win.minimize())}><Glyph name="minimize" chrome={chrome} /></button>
    <button type="button" className="window-control" tabIndex={-1} aria-label={toggleLabel} title={toggleLabel} onClick={run((win) => win.toggleMaximize())}><Glyph name={maximized ? 'restore' : 'maximize'} chrome={chrome} /></button>
    <button type="button" className="window-control" data-action="close" tabIndex={-1} aria-label={t('common.shell.windowClose')} title={t('common.shell.windowClose')} onClick={run((win) => win.close())}><Glyph name="close" chrome={chrome} /></button>
  </div>;
}
