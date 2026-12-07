import { memo, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { sanitizeMermaidSvg } from '../../../lib/mathGuard';
import { AcpCopyButton } from './AcpCopyButton';
import { splitMatchRuns } from './acpSearch';
import { visibleControls } from './acpView';
import styles from './AcpMermaidBlock.module.css';

const MAX_MERMAID_SOURCE_LENGTH = 30_000;
const MAX_MERMAID_CACHE = 48;

const svgCache = new Map<string, string>();
let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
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
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: isDark ? 'dark' : 'default',
      fontFamily: 'inherit',
    });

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

/**
 * Safe lazy-loaded Mermaid diagram renderer for fenced `mermaid` blocks (R7).
 * Runs Mermaid with `securityLevel: 'strict'`, passes the output SVG through a
 * strict DOMParser whitelist sanitizer, supports diagram/source toggling and
 * exact source copying, and gracefully falls back to source on parse errors.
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

  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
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

  const searchMatches = !!searchQuery.trim()
    && (searchCase ? code.includes(searchQuery) : code.toLowerCase().includes(searchQuery.toLowerCase()));
  const canShowDiagram = currentState.status === 'ready' || (currentState.status === 'rendering' && !!currentState.svg);
  const effectiveMode: 'diagram' | 'source' = searchMatches
    ? 'source'
    : canShowDiagram
      ? mode
      : 'source';

  const lineCount = code ? code.split('\n').length : 0;
  const wrapLabel = t('sessions.acpCodeWrap');
  const wrapTitle = wrap ? t('sessions.acpCodeNoWrap') : wrapLabel;
  const diagramLabel = isZh ? '图表' : 'Diagram';
  const sourceLabel = isZh ? '源码' : 'Source';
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
          {canShowDiagram && !searchMatches && (
            <span className={styles.modeGroup} role="group" aria-label="Mermaid">
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={effectiveMode === 'diagram'}
                data-mermaid-view="diagram"
                onClick={() => setMode('diagram')}
              >
                {diagramLabel}
              </button>
              <button
                type="button"
                className={styles.modeBtn}
                aria-pressed={effectiveMode === 'source'}
                data-mermaid-view="source"
                onClick={() => setMode('source')}
              >
                {sourceLabel}
              </button>
            </span>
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
          dangerouslySetInnerHTML={{ __html: currentState.svg }}
        />
      ) : (
        <pre id={bodyId} className={styles.sourceBody} data-wrap={wrap || undefined} data-mermaid-source="">
          <code>{renderSourceText(code, searchQuery, searchCase)}</code>
        </pre>
      )}
    </div>
  );
});
