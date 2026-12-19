import { Fragment, memo, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  HIGHLIGHT_LIMIT,
  highlight,
  highlightLanguage,
  type HighlightRun,
} from '@cliora/features/sessions/acp/acpHighlight';
import { splitMatchRuns } from '@cliora/features/sessions/acp/acpSearch';
import {
  isUnclosedMermaidFence,
  MAX_MATH_SOURCE_LENGTH,
  sanitizeMermaidSvg,
  type KatexRenderFn,
} from '@cliora/lib/mathGuard';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  parseInlineMarkdown,
  parseLightweightMarkdown,
  parseTaskListItem,
  type MarkdownInlineToken,
} from '../models/companionModels';
import { copyTextToClipboard } from './clipboard';
import { IconCheck, IconCopy } from './Icons';

type MarkdownContentProps = {
  text: string;
  searchQuery?: string;
  onToast?: (message: string) => void;
};

// ---------------------------------------------------------------------------
// Lazy KaTeX loader (loaded on demand only when a message contains math)
// ---------------------------------------------------------------------------

let cachedKatexRender: KatexRenderFn | null = null;
let katexLoadPromise: Promise<KatexRenderFn> | null = null;

function loadKatex(): Promise<KatexRenderFn> {
  if (cachedKatexRender) return Promise.resolve(cachedKatexRender);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => {
      cachedKatexRender = mod.default.renderToString;
      return cachedKatexRender;
    });
  }
  return katexLoadPromise;
}

function renderSafeLatex(
  source: string,
  displayMode: boolean,
  renderToString: KatexRenderFn,
): string | null {
  const trimmed = source.trim();
  if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return null;
  try {
    return renderToString(trimmed, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
      maxSize: 500,
      maxExpand: 1000,
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Lazy Mermaid loader + serialized render queue + LRU cache (desktop parity)
// ---------------------------------------------------------------------------

const MAX_MERMAID_SOURCE_LENGTH = 30_000;
const MAX_MERMAID_CACHE = 48;

const mermaidSvgCache = new Map<string, string>();
let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderSeq = 0;

function readMermaidCache(key: string): string | null {
  const hit = mermaidSvgCache.get(key);
  if (hit === undefined) return null;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, hit);
  return hit;
}

function writeMermaidCache(key: string, svg: string) {
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  if (mermaidSvgCache.size > MAX_MERMAID_CACHE) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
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

    const id = `cliora-mobile-mermaid-${++mermaidRenderSeq}`;
    try {
      const { svg } = await mermaid.render(id, code);
      return sanitizeMermaidSvg(svg);
    } finally {
      if (typeof document !== 'undefined') {
        document.getElementById(`d${id}`)?.remove();
      }
    }
  };

  const result = mermaidRenderQueue.then(run, run);
  mermaidRenderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function useDocumentDarkTheme(): boolean {
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark',
  );
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const sync = () => setDark(document.documentElement.getAttribute('data-theme') === 'dark');
    sync();
    if (typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);
  return dark;
}

/**
 * Splits plain text into React nodes with safe `<mark className="acp-search-mark">`
 * highlights whenever an in-session search query is active (R5).
 */
export function renderSearchMarkedText(text: string, searchQuery?: string): ReactNode {
  const trimmed = searchQuery?.trim() ?? '';
  if (!trimmed || !text) return text;
  const runs = splitMatchRuns(text, trimmed, false);
  if (runs.length === 1 && !runs[0].hit) return text;
  return runs.map((run, idx) =>
    run.hit ? (
      <mark key={idx} className="acp-search-mark">
        {run.text}
      </mark>
    ) : (
      <Fragment key={idx}>{run.text}</Fragment>
    ),
  );
}

function queryMatchesText(text: string, searchQuery?: string): boolean {
  const trimmed = searchQuery?.trim() ?? '';
  if (!trimmed || !text) return false;
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

const MobileMathInline = memo(function MobileMathInline({
  latex,
  katexRender,
  searchQuery,
}: {
  latex: string;
  katexRender: KatexRenderFn | null;
  searchQuery?: string;
}) {
  const searchHit = queryMatchesText(latex, searchQuery);
  const html = useMemo(() => {
    if (searchHit || !katexRender) return null;
    return renderSafeLatex(latex, false, katexRender);
  }, [latex, katexRender, searchHit]);

  if (html) {
    return (
      <span
        className="md-math-inline"
        data-testid="md-math-inline"
        data-markdown-math="inline"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <code
      className="md-inline-code md-math-fallback"
      data-testid="md-math-inline-fallback"
      data-markdown-math-fallback="source"
    >
      {renderSearchMarkedText(`$${latex}$`, searchQuery)}
    </code>
  );
});

const MobileMathDisplay = memo(function MobileMathDisplay({
  latex,
  katexRender,
  searchQuery,
}: {
  latex: string;
  katexRender: KatexRenderFn | null;
  searchQuery?: string;
}) {
  const searchHit = queryMatchesText(latex, searchQuery);
  const html = useMemo(() => {
    if (searchHit || !katexRender) return null;
    return renderSafeLatex(latex, true, katexRender);
  }, [latex, katexRender, searchHit]);

  if (html) {
    return (
      <div
        className="md-math-display"
        data-testid="md-math-display"
        data-markdown-math="display"
        style={{ overflowX: 'auto', maxWidth: '100%' }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <pre
      className="md-math-display md-math-display--fallback"
      data-testid="md-math-display-fallback"
      data-markdown-math-fallback="source"
    >
      <code>{renderSearchMarkedText(latex, searchQuery)}</code>
    </pre>
  );
});

function renderInline(
  tokens: readonly MarkdownInlineToken[],
  katexRender: KatexRenderFn | null,
  searchQuery?: string,
) {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case 'code':
        return (
          <code key={idx} className="md-inline-code">
            {renderSearchMarkedText(tok.text, searchQuery)}
          </code>
        );
      case 'math':
        return (
          <MobileMathInline
            key={idx}
            latex={tok.text}
            katexRender={katexRender}
            searchQuery={searchQuery}
          />
        );
      case 'bold':
        return <strong key={idx}>{renderSearchMarkedText(tok.text, searchQuery)}</strong>;
      case 'italic':
        return <em key={idx}>{renderSearchMarkedText(tok.text, searchQuery)}</em>;
      case 'link':
        return (
          <a
            key={idx}
            className="md-link"
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderSearchMarkedText(tok.label, searchQuery)}
          </a>
        );
      default:
        return <Fragment key={idx}>{renderSearchMarkedText(tok.text, searchQuery)}</Fragment>;
    }
  });
}

function renderLinesWithInline(
  text: string,
  katexRender: KatexRenderFn | null,
  searchQuery?: string,
) {
  const lines = text.split('\n');
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {renderInline(parseInlineMarkdown(line), katexRender, searchQuery)}
      {idx < lines.length - 1 && <br />}
    </Fragment>
  ));
}

export const SyntaxCodeRuns = memo(function SyntaxCodeRuns({
  code,
  language,
  searchQuery,
}: {
  code: string;
  language?: string | null;
  searchQuery?: string;
}) {
  const canonicalLang = useMemo(() => highlightLanguage(language ?? null), [language]);
  const eligible = Boolean(canonicalLang && code.length > 0 && code.length <= HIGHLIGHT_LIMIT);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    lang: string;
    runs: HighlightRun[];
  } | null>(null);

  useEffect(() => {
    if (!eligible || !canonicalLang) {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    void highlight(code, canonicalLang)
      .then((result) => {
        if (!cancelled) {
          setHighlighted(result ? { code, lang: canonicalLang, runs: result } : null);
        }
      })
      .catch(() => {
        if (!cancelled) setHighlighted(null);
      });
    return () => {
      cancelled = true;
    };
  }, [code, canonicalLang, eligible]);

  const activeRuns =
    eligible &&
    highlighted &&
    highlighted.code === code &&
    highlighted.lang === canonicalLang
      ? highlighted.runs
      : null;

  if (!activeRuns || activeRuns.length === 0) {
    return <code data-highlighted="false">{renderSearchMarkedText(code, searchQuery)}</code>;
  }

  return (
    <code data-highlighted="true" data-highlight-lang={canonicalLang ?? undefined}>
      {activeRuns.map((run, idx) =>
        run.className ? (
          <span key={idx} className={run.className}>
            {renderSearchMarkedText(run.text, searchQuery)}
          </span>
        ) : (
          <Fragment key={idx}>{renderSearchMarkedText(run.text, searchQuery)}</Fragment>
        ),
      )}
    </code>
  );
});

function CodeBlock({
  language,
  code,
  searchQuery,
  onToast,
}: {
  language: string;
  code: string;
  searchQuery?: string;
  onToast?: (message: string) => void;
}) {
  const { locale, t } = useMobileI18n();
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(true);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      onToast?.(t('common.copied'));
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      onToast?.(t('common.copyFailed'));
    }
  };

  const wrapLabel =
    locale === 'zh'
      ? wrapped
        ? '软换行'
        : '横向滚动'
      : wrapped
        ? 'Wrap'
        : 'Scroll';

  return (
    <div
      className="md-code-card"
      data-testid="md-code-block"
      data-wrap={wrapped ? 'true' : 'false'}
    >
      <div className="md-code-card__head">
        <span className="md-code-card__lang">{language || t('acp.codeBlock')}</span>
        <div
          className="md-code-card__actions"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
        >
          <button
            type="button"
            className={`md-code-card__copy md-code-card__wrap-toggle${
              wrapped ? ' md-code-card__wrap-toggle--active' : ''
            }`}
            onClick={() => setWrapped((prev) => !prev)}
            aria-pressed={wrapped}
            data-testid="md-code-wrap-toggle"
          >
            <span>{wrapLabel}</span>
          </button>
          <button
            type="button"
            className="md-code-card__copy"
            onClick={() => void handleCopy()}
            data-testid="md-code-copy-btn"
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? t('common.copied') : t('common.copy')}</span>
          </button>
        </div>
      </div>
      <pre
        className={`md-code-card__pre${
          wrapped ? ' md-code-card__pre--wrap' : ' md-code-card__pre--scroll'
        }`}
        style={
          wrapped
            ? { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }
            : { whiteSpace: 'pre', overflowX: 'auto' }
        }
        data-testid="md-code-pre"
      >
        <SyntaxCodeRuns code={code} language={language} searchQuery={searchQuery} />
      </pre>
    </div>
  );
}

type MermaidRenderState =
  | { status: 'rendering'; svg: string | null }
  | { status: 'ready'; svg: string }
  | { status: 'error'; svg: null };

const MobileMermaidBlock = memo(function MobileMermaidBlock({
  code,
  searchQuery,
  onToast,
}: {
  code: string;
  searchQuery?: string;
  onToast?: (message: string) => void;
}) {
  const { locale, t } = useMobileI18n();
  const isDark = useDocumentDarkTheme();
  const trimmed = code.trim();
  const cacheKey = `${isDark ? 'dark' : 'light'}\0${trimmed}`;
  const cachedSvg =
    trimmed && trimmed.length <= MAX_MERMAID_SOURCE_LENGTH ? readMermaidCache(cacheKey) : null;

  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [copied, setCopied] = useState(false);
  const [rendered, setRendered] = useState<{ key: string; state: MermaidRenderState }>(() =>
    cachedSvg
      ? { key: cacheKey, state: { status: 'ready', svg: cachedSvg } }
      : { key: cacheKey, state: { status: 'rendering', svg: null } },
  );
  const bodyId = useId();

  useEffect(() => {
    if (!trimmed || trimmed.length > MAX_MERMAID_SOURCE_LENGTH) {
      setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      return undefined;
    }
    const hit = readMermaidCache(cacheKey);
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
          writeMermaidCache(cacheKey, cleanSvg);
          setRendered({ key: cacheKey, state: { status: 'ready', svg: cleanSvg } });
        } else {
          setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
        }
      })
      .catch(() => {
        if (!live) return;
        setRendered({ key: cacheKey, state: { status: 'error', svg: null } });
      });
    return () => {
      live = false;
    };
  }, [cacheKey, trimmed, isDark]);

  const currentState: MermaidRenderState = cachedSvg
    ? { status: 'ready', svg: cachedSvg }
    : rendered.key === cacheKey
      ? rendered.state
      : { status: 'rendering', svg: rendered.state.svg };

  const searchMatches = queryMatchesText(code, searchQuery);
  const canShowDiagram =
    currentState.status === 'ready' || (currentState.status === 'rendering' && !!currentState.svg);
  const effectiveMode: 'diagram' | 'source' = searchMatches
    ? 'source'
    : canShowDiagram
      ? mode
      : 'source';

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      setCopied(true);
      onToast?.(t('common.copied'));
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      onToast?.(t('common.copyFailed'));
    }
  };

  const isZh = locale === 'zh';
  const diagramLabel = isZh ? '图表' : 'Diagram';
  const sourceLabel = isZh ? '源码' : 'Source';
  const renderingLabel = isZh ? '渲染中…' : 'Rendering…';
  const fallbackLabel =
    trimmed.length > MAX_MERMAID_SOURCE_LENGTH
      ? isZh
        ? '图表源码过长，已显示源码'
        : 'Diagram too large; showing source'
      : isZh
        ? '图表语法暂无法渲染，已回退显示源码'
        : 'Unable to render diagram; showing source';

  return (
    <div
      className="md-code-card md-mermaid-card"
      data-testid="md-mermaid-block"
      data-mermaid-mode={effectiveMode}
      data-mermaid-state={currentState.status}
    >
      <div className="md-code-card__head">
        <span className="md-code-card__lang">
          mermaid
          {currentState.status === 'rendering' && !currentState.svg && (
            <span className="md-mermaid-card__status"> · {renderingLabel}</span>
          )}
        </span>
        <div
          className="md-code-card__actions"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
        >
          {canShowDiagram && !searchMatches && (
            <span className="md-mermaid-toggle" role="group" aria-label="Mermaid">
              <button
                type="button"
                className={`md-code-card__copy${
                  effectiveMode === 'diagram' ? ' md-code-card__wrap-toggle--active' : ''
                }`}
                aria-pressed={effectiveMode === 'diagram'}
                data-testid="md-mermaid-view-diagram"
                data-mermaid-view="diagram"
                onClick={() => setMode('diagram')}
              >
                {diagramLabel}
              </button>
              <button
                type="button"
                className={`md-code-card__copy${
                  effectiveMode === 'source' ? ' md-code-card__wrap-toggle--active' : ''
                }`}
                aria-pressed={effectiveMode === 'source'}
                data-testid="md-mermaid-view-source"
                data-mermaid-view="source"
                onClick={() => setMode('source')}
              >
                {sourceLabel}
              </button>
            </span>
          )}
          <button
            type="button"
            className="md-code-card__copy"
            onClick={() => void handleCopy()}
            data-testid="md-mermaid-copy-btn"
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? t('common.copied') : t('common.copy')}</span>
          </button>
        </div>
      </div>

      {currentState.status === 'error' && (
        <div
          className="md-mermaid-card__fallback"
          data-testid="md-mermaid-fallback"
          role="status"
        >
          {fallbackLabel}
        </div>
      )}

      {effectiveMode === 'diagram' && currentState.svg ? (
        <div
          id={bodyId}
          className="md-mermaid-card__diagram"
          data-testid="md-mermaid-diagram"
          style={{ overflowX: 'auto', maxWidth: '100%' }}
          dangerouslySetInnerHTML={{ __html: currentState.svg }}
        />
      ) : (
        <pre
          id={bodyId}
          className="md-code-card__pre md-code-card__pre--wrap"
          style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
          data-testid="md-mermaid-source"
        >
          <code>{renderSearchMarkedText(code, searchQuery)}</code>
        </pre>
      )}
    </div>
  );
});

/**
 * Injection-safe rich Markdown renderer for mobile ACP conversations (R5).
 * Supports CodeMirror/Lezer syntax-highlighted fenced code blocks, responsive GFM
 * tables (locally scrollable), GFM task lists, lazy-loaded Mermaid diagrams (strict
 * security + DOM-whitelisted SVG sanitizer + diagram/source toggle), lazy-loaded
 * KaTeX inline & display math (`trust: false` + safe source fallback), inline code,
 * bold/italic, headings, lists, blockquotes, and http(s) links.
 */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  searchQuery,
  onToast,
}: MarkdownContentProps) {
  const blocks = useMemo(() => parseLightweightMarkdown(text), [text]);
  const hasMath = useMemo(
    () => blocks.some((b) => b.type === 'math') || text.includes('$'),
    [blocks, text],
  );
  const [katexRender, setKatexRender] = useState<KatexRenderFn | null>(() => cachedKatexRender);

  useEffect(() => {
    if (!hasMath || katexRender) return undefined;
    let alive = true;
    void loadKatex()
      .then((fn) => {
        if (alive) setKatexRender(() => fn);
      })
      .catch(() => {
        // Safe source fallback stays active if KaTeX fails to load
      });
    return () => {
      alive = false;
    };
  }, [hasMath, katexRender]);

  if (blocks.length === 0) {
    return <div className="msg-bubble__text">{renderSearchMarkedText(text, searchQuery)}</div>;
  }

  return (
    <div className="md-body">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'code': {
            if (
              block.language.toLowerCase() === 'mermaid' &&
              !isUnclosedMermaidFence(text, block.code)
            ) {
              return (
                <MobileMermaidBlock
                  key={idx}
                  code={block.code}
                  searchQuery={searchQuery}
                  onToast={onToast}
                />
              );
            }
            return (
              <CodeBlock
                key={idx}
                language={block.language}
                code={block.code}
                searchQuery={searchQuery}
                onToast={onToast}
              />
            );
          }
          case 'math':
            return (
              <MobileMathDisplay
                key={idx}
                latex={block.latex}
                katexRender={katexRender}
                searchQuery={searchQuery}
              />
            );
          case 'heading': {
            const cls = `md-heading md-heading--${block.level}`;
            return (
              <div key={idx} className={cls}>
                {renderInline(parseInlineMarkdown(block.text), katexRender, searchQuery)}
              </div>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={idx} className="md-quote">
                {renderLinesWithInline(block.text, katexRender, searchQuery)}
              </blockquote>
            );
          case 'list': {
            if (block.ordered) {
              return (
                <ol key={idx} className="md-list">
                  {block.items.map((item, i) => (
                    <li key={i}>
                      {renderInline(parseInlineMarkdown(item), katexRender, searchQuery)}
                    </li>
                  ))}
                </ol>
              );
            }
            const parsedTasks = block.items.map((item) => parseTaskListItem(item));
            const isTaskList = parsedTasks.some((tItem) => tItem !== null);
            return (
              <ul
                key={idx}
                className={isTaskList ? 'md-list md-task-list' : 'md-list'}
                data-testid={isTaskList ? 'md-task-list' : undefined}
              >
                {block.items.map((item, i) => {
                  const task = parsedTasks[i];
                  if (task) {
                    return (
                      <li
                        key={i}
                        className="md-task-item"
                        data-testid="md-task-item"
                        data-checked={task.checked ? 'true' : 'false'}
                      >
                        <input
                          type="checkbox"
                          className="md-task-checkbox"
                          checked={task.checked}
                          readOnly
                          disabled
                          aria-label={task.text}
                        />
                        <span
                          className={
                            task.checked ? 'md-task-text md-task-text--done' : 'md-task-text'
                          }
                        >
                          {renderInline(parseInlineMarkdown(task.text), katexRender, searchQuery)}
                        </span>
                      </li>
                    );
                  }
                  return (
                    <li key={i}>
                      {renderInline(parseInlineMarkdown(item), katexRender, searchQuery)}
                    </li>
                  );
                })}
              </ul>
            );
          }
          case 'table':
            return (
              <div
                key={idx}
                className="md-table-wrap"
                data-testid="md-table-wrap"
                style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}
              >
                <table
                  className="md-table"
                  data-testid="md-table"
                  style={{ borderCollapse: 'collapse', width: 'max-content', minWidth: '100%' }}
                >
                  <thead>
                    <tr>
                      {block.headers.map((header, colIdx) => {
                        const align = block.alignments[colIdx] ?? undefined;
                        return (
                          <th
                            key={colIdx}
                            className="md-table__th"
                            style={align ? { textAlign: align } : undefined}
                          >
                            {renderInline(parseInlineMarkdown(header), katexRender, searchQuery)}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  {block.rows.length > 0 && (
                    <tbody>
                      {block.rows.map((row, rowIdx) => (
                        <tr key={rowIdx}>
                          {block.headers.map((_, colIdx) => {
                            const cell = row[colIdx] ?? '';
                            const align = block.alignments[colIdx] ?? undefined;
                            return (
                              <td
                                key={colIdx}
                                className="md-table__td"
                                style={align ? { textAlign: align } : undefined}
                              >
                                {renderInline(parseInlineMarkdown(cell), katexRender, searchQuery)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  )}
                </table>
              </div>
            );
          case 'paragraph':
            return (
              <p key={idx} className="md-para">
                {renderLinesWithInline(block.text, katexRender, searchQuery)}
              </p>
            );
        }
      })}
    </div>
  );
});
