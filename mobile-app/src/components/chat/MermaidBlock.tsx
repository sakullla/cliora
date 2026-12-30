import {
  Fragment,
  memo,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { sanitizeMermaidSvg } from '@cliora/lib/mathGuard';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { ZoomViewer } from './ZoomViewer';
import { copyTextToClipboard } from '../clipboard';
import { IconCheck, IconCopy, IconMaximize } from '../Icons';
import styles from './MermaidBlock.module.css';

const MAX_MERMAID_SOURCE_LENGTH = 30_000;
const MAX_MERMAID_CACHE = 32;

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
        <ZoomViewer kind="mermaid" title={t('chat.mermaid.previewTitle')} onClose={() => setLightboxOpen(false)}>
          <div dangerouslySetInnerHTML={{ __html: currentState.svg }} />
        </ZoomViewer>
      )}
    </div>
  );
});
