import { memo, useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { containDialogScroll } from '../../../lib/dialogScroll';
import { sanitizeMermaidSvg } from '../../../lib/mathGuard';
import { AcpCopyButton } from './AcpCopyButton';
import { splitMatchRuns } from './acpSearch';
import { visibleControls } from './acpView';
import { useViewMemory } from './acpRenderCache';
import styles from './AcpMermaidBlock.module.css';

const MAX_MERMAID_SOURCE_LENGTH = 30_000;
const MAX_MERMAID_CACHE = 48;
const LIGHTBOX_MIN_SCALE = 0.4;
const LIGHTBOX_MAX_SCALE = 4;

const svgCache = new Map<string, string>();
let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let initializedTheme: 'dark' | 'light' | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;

function readCache(key: string): string | null {
  const hit = svgCache.get(key);
  if (hit === undefined) return null;
  svgCache.delete(key);
  svgCache.set(key, hit);
  return hit;
}

function writeCache(key: string, svg: string) {
  if (svgCache.has(key)) svgCache.delete(key);
  svgCache.set(key, svg);
  if (svgCache.size > MAX_MERMAID_CACHE) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function enqueueMermaidRender(code: string, isDark: boolean): Promise<string | null> {
  const run = async (): Promise<string | null> => {
    const mod = await loadMermaid();
    const mermaid = mod.default;
    const targetTheme: 'dark' | 'light' = isDark ? 'dark' : 'light';
    if (initializedTheme !== targetTheme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme: isDark ? 'dark' : 'default',
        fontFamily: 'inherit',
      });
      initializedTheme = targetTheme;
    }

    const parsed = await mermaid.parse(code, { suppressErrors: true });
    if (!parsed) return null;

    const id = `cliora-mermaid-${++renderSeq}`;
    try {
      const { svg } = await mermaid.render(id, code);
      return sanitizeMermaidSvg(svg);
    } finally {
      if (typeof document !== 'undefined') {
        document.getElementById(`d${id}`)?.remove();
      }
    }
  };

  const result = renderQueue.then(run, run);
  renderQueue = result.then(() => undefined, () => undefined);
  return result;
}

function readDarkTheme(node: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const termHost = node?.closest<HTMLElement>('[data-term-theme]');
  const termTheme = termHost?.getAttribute('data-term-theme');
  if (termTheme === 'dark') return true;
  if (termTheme === 'light') return false;
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function useMermaidDarkTheme(rootRef: RefObject<HTMLDivElement | null>): boolean {
  const [dark, setDark] = useState(() => readDarkTheme(null));
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const node = rootRef.current;
    const termHost = node?.closest<HTMLElement>('[data-term-theme]') ?? null;
    const sync = () => setDark(readDarkTheme(rootRef.current));
    sync();
    if (typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(sync);
    if (termHost) {
      observer.observe(termHost, { attributes: true, attributeFilter: ['data-term-theme'] });
    }
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [rootRef]);
  return dark;
}

function renderSourceText(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

type RenderState =
  | { status: 'rendering'; svg: string | null }
  | { status: 'ready'; svg: string }
  | { status: 'error'; svg: null };

function MermaidLightbox({
  svg,
  isZh,
  onClose,
}: {
  svg: string;
  isZh: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        setScale((cur) => Math.min(LIGHTBOX_MAX_SCALE, Math.round((cur + 0.25) * 100) / 100));
      } else if (event.key === '-') {
        event.preventDefault();
        setScale((cur) => Math.max(LIGHTBOX_MIN_SCALE, Math.round((cur - 0.25) * 100) / 100));
      } else if (event.key === '0') {
        event.preventDefault();
        setScale(1);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const zoomBy = useCallback((delta: number) => {
    setScale((cur) => Math.max(LIGHTBOX_MIN_SCALE, Math.min(LIGHTBOX_MAX_SCALE, Math.round((cur + delta) * 100) / 100)));
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // React listens for wheel passively, so zooming needs its own listener to refuse the scroll.
  // The guard on the backdrop keeps the wheel from reaching the timeline this portal belongs to.
  useEffect(() => {
    const backdrop = backdropRef.current;
    const stage = stageRef.current;
    if (!backdrop || !stage) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY) zoomBy(event.deltaY < 0 ? 0.15 : -0.15);
    };
    const release = containDialogScroll(backdrop);
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => { release(); stage.removeEventListener('wheel', onWheel); };
  }, [zoomBy]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
    setDragging(true);
  }, [pan.x, pan.y]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    setPan({ x: start.panX + (event.clientX - start.x), y: start.panY + (event.clientY - start.y) });
  }, []);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current) {
      dragStartRef.current = null;
      setDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  }, []);

  return createPortal(
    <div
      ref={backdropRef}
      className={styles.lightboxBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? 'Mermaid 图表预览' : 'Mermaid diagram preview'}
      data-mermaid-lightbox=""
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={styles.lightboxFrame}>
        <div className={styles.lightboxToolbar}>
          <span className={styles.mermaidLanguage}>mermaid</span>
          <span className={styles.lightboxHint}>{isZh ? '滚轮缩放 · 拖拽平移' : 'Scroll to zoom · Drag to pan'}</span>
          <div className={styles.lightboxControls}>
            <button
              type="button"
              className={styles.lightboxBtn}
              data-mermaid-zoom-out=""
              aria-label={isZh ? '缩小' : 'Zoom out'}
              onClick={() => zoomBy(-0.25)}
            >
              −
            </button>
            <button
              type="button"
              className={styles.lightboxBtn}
              data-mermaid-zoom-reset=""
              aria-label={isZh ? '重置缩放' : 'Reset zoom'}
              onClick={resetView}
            >
              {`${Math.round(scale * 100)}%`}
            </button>
            <button
              type="button"
              className={styles.lightboxBtn}
              data-mermaid-zoom-in=""
              aria-label={isZh ? '放大' : 'Zoom in'}
              onClick={() => zoomBy(0.25)}
            >
              +
            </button>
            <button
              ref={closeRef}
              type="button"
              className={styles.lightboxBtn}
              data-mermaid-lightbox-close=""
              aria-label={t('common.dialog.close')}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
        <div
          ref={stageRef}
          className={styles.lightboxStage}
          data-dragging={dragging ? 'true' : undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          <div
            className={styles.lightboxCanvas}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Safe lazy-loaded Mermaid diagram renderer for fenced `mermaid` blocks (R2/R7).
 * Runs Mermaid with `securityLevel: 'strict'` (initialized once per theme), passes the
 * output SVG through a strict DOMParser whitelist sanitizer, supports diagram/source
 * toggling (including manual switch back to Diagram while search is active), click-to-open
 * zoom/pan lightbox, and graceful fallback to source on parse errors.
 */
export const AcpMermaidBlock = memo(function AcpMermaidBlock({
  code,
  searchQuery = '',
  searchCase = false,
}: {
  code: string;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isDark = useMermaidDarkTheme(rootRef);
  const trimmed = code.trim();
  const cacheKey = `${isDark ? 'dark' : 'light'}\0${trimmed}`;
  const cachedSvg = trimmed && trimmed.length <= MAX_MERMAID_SOURCE_LENGTH ? readCache(cacheKey) : null;

  const [mode, setMode] = useViewMemory<'diagram' | 'source'>(`mermaid-mode:${trimmed.slice(0, 200)}`, 'diagram');
  // When search highlights source, allow the user to toggle back to Diagram freely (R2).
  const [searchOverride, setSearchOverride] = useState<{ query: string; mode: 'diagram' | 'source' } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [rendered, setRendered] = useState<{ key: string; state: RenderState }>(() => (
    cachedSvg
      ? { key: cacheKey, state: { status: 'ready', svg: cachedSvg } }
      : { key: cacheKey, state: { status: 'rendering', svg: null } }
  ));
  const bodyId = useId();

  useEffect(() => {
    if (!trimmed || trimmed.length > MAX_MERMAID_SOURCE_LENGTH) {
      setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      return undefined;
    }
    const hit = readCache(cacheKey);
    if (hit) {
      setRendered({ key: cacheKey, state: { status: 'ready', svg: hit } });
      return undefined;
    }
    let live = true;
    setRendered((prev) => ({
      key: cacheKey,
      state: { status: 'rendering', svg: prev.state.svg },
    }));
    void enqueueMermaidRender(trimmed, isDark)
      .then((cleanSvg) => {
        if (!live) return;
        if (cleanSvg) {
          writeCache(cacheKey, cleanSvg);
          setRendered({ key: cacheKey, state: { status: 'ready', svg: cleanSvg } });
        } else {
          setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
        }
      })
      .catch(() => {
        if (!live) return;
        setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      });
    return () => { live = false; };
  }, [cacheKey, trimmed, isDark]);

  const currentState: RenderState = cachedSvg
    ? { status: 'ready', svg: cachedSvg }
    : rendered.key === cacheKey
      ? rendered.state
      : { status: 'rendering', svg: rendered.state.svg };

  const normalizedQuery = `${searchCase ? '1' : '0'}:${searchQuery.trim()}`;
  const searchMatches = !!searchQuery.trim()
    && (searchCase ? code.includes(searchQuery) : code.toLowerCase().includes(searchQuery.toLowerCase()));
  const canShowDiagram = currentState.status === 'ready' || (currentState.status === 'rendering' && !!currentState.svg);
  const activeSearchChoice = searchOverride && searchOverride.query === normalizedQuery ? searchOverride.mode : null;
  const effectiveMode: 'diagram' | 'source' = !canShowDiagram
    ? 'source'
    : searchMatches
      ? (activeSearchChoice ?? 'source')
      : mode;

  const chooseMode = (next: 'diagram' | 'source') => {
    setMode(next);
    if (searchMatches) {
      setSearchOverride({ query: normalizedQuery, mode: next });
    }
  };

  const lineCount = code ? code.split('\n').length : 0;
  const wrapLabel = t('sessions.acpCodeWrap');
  const wrapTitle = wrap ? t('sessions.acpCodeNoWrap') : wrapLabel;
  const diagramLabel = isZh ? '图表' : 'Diagram';
  const sourceLabel = isZh ? '源码' : 'Source';
  const zoomLabel = isZh ? '放大预览' : 'Zoom diagram';
  const renderingLabel = isZh ? '正在渲染图表…' : 'Rendering diagram…';
  const fallbackLabel = trimmed.length > MAX_MERMAID_SOURCE_LENGTH
    ? (isZh ? '图表源码过长，已显示源码' : 'Diagram too large; showing source')
    : (isZh ? '图表语法暂无法渲染，已回退显示源码' : 'Unable to render diagram; showing source');

  return (
    <div
      ref={rootRef}
      className={styles.mermaidBlock}
      data-acp-code=""
      data-acp-mermaid=""
      data-language="mermaid"
      data-mermaid-mode={effectiveMode}
      data-mermaid-state={currentState.status}
    >
      <div className={styles.mermaidHead}>
        <span className={styles.mermaidLanguage}>mermaid</span>
        {lineCount > 1 && <span className={styles.mermaidLines}>{t('sessions.acpCodeLines', { count: lineCount })}</span>}
        {currentState.status === 'rendering' && !currentState.svg && (
          <span className={styles.mermaidState} data-state="rendering">{renderingLabel}</span>
        )}
        <span className={styles.mermaidActions}>
          {canShowDiagram && (
            <span className={styles.modeGroup} role="group" aria-label="Mermaid">
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={effectiveMode === 'diagram'}
                data-mermaid-view="diagram"
                onClick={() => chooseMode('diagram')}
              >
                {diagramLabel}
              </button>
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={effectiveMode === 'source'}
                data-mermaid-view="source"
                onClick={() => chooseMode('source')}
              >
                {sourceLabel}
              </button>
            </span>
          )}
          {effectiveMode === 'diagram' && currentState.svg && (
            <button
              type="button"
              className={styles.wrapToggle}
              data-mermaid-zoom=""
              aria-label={zoomLabel}
              title={zoomLabel}
              onClick={() => setLightboxOpen(true)}
            >
              <Icon name="maximize" size={11} />
            </button>
          )}
          {effectiveMode === 'source' && (
            <button
              type="button"
              className={styles.wrapToggle}
              aria-pressed={wrap}
              aria-label={wrapLabel}
              data-code-wrap={wrap ? 'true' : 'false'}
              title={wrapTitle}
              onClick={() => setWrap((value) => !value)}
            >
              {wrapLabel}
            </button>
          )}
          <AcpCopyButton text={code} label={t('sessions.acpCopyCode')} />
        </span>
      </div>
      {currentState.status === 'error' && (
        <div className={styles.fallbackHint} data-mermaid-fallback="error" role="status">
          {fallbackLabel}
        </div>
      )}
      {effectiveMode === 'diagram' && currentState.svg ? (
        <div
          id={bodyId}
          className={styles.diagramBody}
          data-mermaid-diagram=""
          role="button"
          tabIndex={0}
          aria-label={zoomLabel}
          title={zoomLabel}
          onClick={() => setLightboxOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setLightboxOpen(true);
            }
          }}
          dangerouslySetInnerHTML={{ __html: currentState.svg }}
        />
      ) : (
        <pre id={bodyId} className={styles.sourceBody} data-wrap={wrap || undefined} data-mermaid-source="">
          <code>{renderSourceText(code, searchQuery, searchCase)}</code>
        </pre>
      )}
      {lightboxOpen && currentState.svg && (
        <MermaidLightbox svg={currentState.svg} isZh={isZh} onClose={() => setLightboxOpen(false)} />
      )}
    </div>
  );
});
