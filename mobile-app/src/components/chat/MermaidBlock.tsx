import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { sanitizeMermaidSvg } from '@cliora/lib/mathGuard';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import { copyTextToClipboard } from '../clipboard';
import { IconCheck, IconCopy, IconMaximize, IconX } from '../Icons';
import styles from './MermaidBlock.module.css';

const MAX_MERMAID_SOURCE_LENGTH = 30_000;
const MAX_MERMAID_CACHE = 32;
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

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

    const id = `cliora-m-mermaid-${++renderSeq}`;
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

function useDocumentDarkTheme(): boolean {
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark',
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    const sync = () => setDark(document.documentElement.getAttribute('data-theme') === 'dark');
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function highlightSource(text: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle || !text) return text;
  const lower = text.toLowerCase();
  let at = lower.indexOf(needle);
  if (at === -1) return text;
  const parts: ReactNode[] = [];
  let from = 0;
  for (; at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(<Fragment key={`t${from}`}>{text.slice(from, at)}</Fragment>);
    from = at + needle.length;
    parts.push(<mark key={`m${at}`} className={styles.mark}>{text.slice(at, from)}</mark>);
  }
  if (from < text.length) parts.push(<Fragment key="end">{text.slice(from)}</Fragment>);
  return parts;
}

function clampScale(next: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round(next * 100) / 100));
}

function MermaidLightbox({ svg, onClose }: { svg: string; onClose: () => void }) {
  const { t } = useMobileI18n();
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const closeRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchStartRef = useRef<{ dist: number; scale: number } | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const lastTapRef = useRef(0);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const panRef = useRef(pan);
  panRef.current = pan;

  useBackHandler(BACK_PRIORITY.LIGHTBOX, true, () => {
    onCloseRef.current();
    return true;
  }, { id: 'mermaid-lightbox' });

  const zoomBy = useCallback((delta: number) => {
    setScale((cur) => clampScale(cur + delta));
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const before = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomBy(0.25);
      } else if (event.key === '-') {
        event.preventDefault();
        zoomBy(-0.25);
      } else if (event.key === '0') {
        event.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [resetView, zoomBy]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY) zoomBy(event.deltaY < 0 ? 0.15 : -0.15);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomBy]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      pinchStartRef.current = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, scale: scaleRef.current };
      dragStartRef.current = null;
      setDragging(false);
      return;
    }

    if (pointersRef.current.size === 1) {
      const now = performance.now();
      if (now - lastTapRef.current < 280) {
        lastTapRef.current = 0;
        if (scaleRef.current > 1.1) resetView();
        else setScale(2);
        return;
      }
      lastTapRef.current = now;
      dragStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        panX: panRef.current.x,
        panY: panRef.current.y,
      };
      setDragging(true);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const [a, b] = Array.from(pointersRef.current.values());
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      setScale(clampScale(pinchStartRef.current.scale * (dist / pinchStartRef.current.dist)));
      return;
    }

    const start = dragStartRef.current;
    if (start && pointersRef.current.size === 1) {
      setPan({ x: start.panX + (event.clientX - start.x), y: start.panY + (event.clientY - start.y) });
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (pointersRef.current.size < 2) pinchStartRef.current = null;
    if (pointersRef.current.size === 0) {
      dragStartRef.current = null;
      setDragging(false);
    }
  };

  return createPortal(
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label={t('chat.mermaid.previewTitle')}
      data-testid="mermaid-lightbox"
    >
      <div className={styles.toolbar}>
        <span className={styles.toolbarTitle}>{t('chat.mermaid.previewTitle')}</span>
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('chat.mermaid.zoomOut')}
            onClick={() => zoomBy(-0.25)}
            data-testid="mermaid-zoom-out"
          >
            −
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('chat.mermaid.zoomReset')}
            onClick={resetView}
            data-testid="mermaid-zoom-reset"
          >
            {`${Math.round(scale * 100)}%`}
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('chat.mermaid.zoomIn')}
            onClick={() => zoomBy(0.25)}
            data-testid="mermaid-zoom-in"
          >
            +
          </button>
          <button
            ref={closeRef}
            type="button"
            className={styles.toolBtn}
            aria-label={t('common.close')}
            onClick={onClose}
            data-testid="mermaid-lightbox-close"
          >
            <IconX size={20} />
          </button>
        </div>
      </div>
      <div
        ref={stageRef}
        className={styles.stage}
        data-dragging={dragging ? 'true' : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div
          className={styles.canvas}
          style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>,
    document.body,
  );
}

type RenderState =
  | { status: 'rendering'; svg: string | null }
  | { status: 'ready'; svg: string }
  | { status: 'error'; svg: null };

/**
 * Lazy-loaded, DOM-sanitized Mermaid diagram block for mobile Markdown prose.
 * Zero bundle cost until a fenced `mermaid` block is rendered; supports Diagram/Source toggle,
 * graceful error/size fallback, theme sync, and fullscreen touch pinch/pan preview.
 */
export const MermaidBlock = memo(function MermaidBlock({
  language,
  code,
  unclosed = false,
  searchQuery = '',
  onToast,
}: {
  language: string;
  code: string;
  unclosed?: boolean;
  searchQuery?: string;
  onToast?: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const isDark = useDocumentDarkTheme();
  const trimmed = code.trim();
  const tooLarge = trimmed.length > MAX_MERMAID_SOURCE_LENGTH;
  const cacheKey = `${isDark ? 'dark' : 'light'}\0${trimmed}`;
  const cachedSvg = !unclosed && trimmed && !tooLarge ? readCache(cacheKey) : null;

  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [searchOverride, setSearchOverride] = useState<{ query: string; mode: 'diagram' | 'source' } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [rendered, setRendered] = useState<{ key: string; state: RenderState }>(() => (
    cachedSvg
      ? { key: cacheKey, state: { status: 'ready', svg: cachedSvg } }
      : { key: cacheKey, state: { status: 'rendering', svg: null } }
  ));

  useEffect(() => {
    if (unclosed) return undefined;
    if (!trimmed || tooLarge) {
      setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      return undefined;
    }
    const hit = readCache(cacheKey);
    if (hit) {
      setRendered({ key: cacheKey, state: { status: 'ready', svg: hit } });
      return undefined;
    }
    let alive = true;
    setRendered((prev) => ({ key: cacheKey, state: { status: 'rendering', svg: prev.state.svg } }));
    void enqueueMermaidRender(trimmed, isDark)
      .then((cleanSvg) => {
        if (!alive) return;
        if (cleanSvg) {
          writeCache(cacheKey, cleanSvg);
          setRendered({ key: cacheKey, state: { status: 'ready', svg: cleanSvg } });
        } else {
          setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
        }
      })
      .catch(() => {
        if (!alive) return;
        setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      });
    return () => {
      alive = false;
    };
  }, [cacheKey, trimmed, tooLarge, unclosed, isDark]);

  const currentState: RenderState = unclosed
    ? { status: 'rendering', svg: null }
    : cachedSvg
      ? { status: 'ready', svg: cachedSvg }
      : rendered.key === cacheKey
        ? rendered.state
        : { status: 'rendering', svg: rendered.state.svg };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const searchMatches = Boolean(normalizedQuery && code.toLowerCase().includes(normalizedQuery));
  const canShowDiagram = !unclosed
    && (currentState.status === 'ready' || (currentState.status === 'rendering' && Boolean(currentState.svg)));
  const activeSearchChoice = searchOverride && searchOverride.query === normalizedQuery ? searchOverride.mode : null;
  const effectiveMode: 'diagram' | 'source' = !canShowDiagram
    ? 'source'
    : searchMatches
      ? (activeSearchChoice ?? 'source')
      : mode;

  const toggleMode = () => {
    const next: 'diagram' | 'source' = effectiveMode === 'diagram' ? 'source' : 'diagram';
    setMode(next);
    if (searchMatches) setSearchOverride({ query: normalizedQuery, mode: next });
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      onToast?.(t('common.copied'));
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      onToast?.(t('common.copyFailed'));
    }
  };

  return (
    <div
      className={styles.block}
      data-swipe-back-ignore="true"
      data-testid="mermaid-block"
      data-mermaid-mode={effectiveMode}
      data-mermaid-state={currentState.status}
    >
      <div className={styles.head}>
        <span className={styles.lang}>{language}</span>
        <div className={styles.actions}>
          {canShowDiagram && (
            <button
              type="button"
              className={styles.modeBtn}
              onClick={toggleMode}
              data-testid="mermaid-mode-toggle"
            >
              {effectiveMode === 'diagram' ? t('chat.mermaid.source') : t('chat.mermaid.diagram')}
            </button>
          )}
          {effectiveMode === 'diagram' && currentState.svg && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('chat.mermaid.zoom')}
              title={t('chat.mermaid.zoom')}
              onClick={() => setLightboxOpen(true)}
              data-testid="mermaid-zoom-btn"
            >
              <IconMaximize size={16} />
            </button>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => void handleCopy()}
            aria-label={copied ? t('common.copied') : t('common.copy')}
          >
            {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
          </button>
        </div>
      </div>

      {!unclosed && currentState.status === 'rendering' && !currentState.svg && (
        <div className={styles.status} role="status">{t('chat.mermaid.rendering')}</div>
      )}
      {!unclosed && currentState.status === 'error' && (
        <div className={styles.status} role="status" data-testid="mermaid-fallback">
          {tooLarge ? t('chat.mermaid.tooLarge') : t('chat.mermaid.fallback')}
        </div>
      )}

      {effectiveMode === 'diagram' && currentState.svg ? (
        <div
          className={styles.diagram}
          role="button"
          tabIndex={0}
          aria-label={t('chat.mermaid.zoom')}
          onClick={() => setLightboxOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setLightboxOpen(true);
            }
          }}
          data-testid="mermaid-diagram"
          dangerouslySetInnerHTML={{ __html: currentState.svg }}
        />
      ) : (
        <pre className={styles.source} data-testid="mermaid-source">
          <code>{highlightSource(code, searchQuery)}</code>
        </pre>
      )}

      {lightboxOpen && currentState.svg && (
        <MermaidLightbox svg={currentState.svg} onClose={() => setLightboxOpen(false)} />
      )}
    </div>
  );
});
