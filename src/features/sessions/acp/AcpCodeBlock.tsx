import { lazy, memo, Suspense, useContext, useEffect, useId, useMemo, useState } from 'react';
import { Icon } from '../../../components/Icon';
import { useTranslation } from 'react-i18next';
import type { HighlightRun } from './acpHighlight';
import { AcpCopyButton } from './AcpCopyButton';
import { useAcpContextTarget } from './acpContextTarget';
import { AcpSessionContext } from './acpImageCache';
import { WrapIcon } from './AcpTerminalOutput';
import { readHighlight, useViewMemory, writeHighlight } from './acpRenderCache';
import { splitMatchRuns } from './acpSearch';
import { codeFold, visibleControls } from './acpView';
import styles from './acp.module.css';

const LazyAcpMermaidBlock = lazy(() => import('./AcpMermaidBlock').then((module) => ({ default: module.AcpMermaidBlock })));

/** A short stable key for one block's text, so its fold survives a remount. */
function codeKey(code: string): string {
  let hash = 5381;
  for (let index = 0; index < code.length; index += 1) hash = ((hash << 5) + hash + code.charCodeAt(index)) | 0;
  return `${code.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

/** Validates a relative workspace path extracted from a code fence header (never allows traversal or absolute escape). */
export function sanitizeWorkspaceCodePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim().replace(/^['"`]|['"`]$/g, '').trim();
  if (!candidate || candidate.length > 260) return null;
  // Strip optional line/column anchor for validation (keep clean path).
  const anchorIdx = candidate.search(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/);
  if (anchorIdx > 0) candidate = candidate.slice(0, anchorIdx);
  candidate = candidate.replace(/\\/g, '/');
  if (
    /[\u0000-\u001f\u007f\s]/.test(candidate)
    || candidate.startsWith('/')
    || candidate.startsWith('~')
    || /^[A-Za-z]:/.test(candidate)
    || /^[a-z][a-z0-9+.-]*:/i.test(candidate)
  ) {
    return null;
  }
  const segments = candidate.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const leaf = segments[segments.length - 1];
  const hasExt = /\.[A-Za-z0-9_-]{1,16}$/.test(leaf);
  const knownNamed = /^(?:Dockerfile|Containerfile|Makefile|CMakeLists\.txt|Justfile|Procfile|Gemfile|Rakefile)$/i.test(leaf);
  if (!hasExt && !knownNamed) return null;
  if (!/^[A-Za-z0-9._/@+-]+$/.test(candidate)) return null;
  return candidate;
}

/** Splits fence language like `ts:src/App.tsx` into `{ language: 'ts', filePath: 'src/App.tsx' }`. */
export function parseCodeBlockHeader(
  rawLanguage: string | null,
  code: string,
  declaredPath?: string | null,
): { language: string | null; filePath: string | null } {
  let language = rawLanguage?.trim() || null;
  let filePath = sanitizeWorkspaceCodePath(declaredPath);
  if (language) {
    const colon = language.indexOf(':');
    if (colon > 0 && colon < language.length - 1) {
      const langPart = language.slice(0, colon).trim();
      const pathPart = sanitizeWorkspaceCodePath(language.slice(colon + 1));
      if (pathPart) {
        language = langPart || null;
        if (!filePath) filePath = pathPart;
      }
    }
  }
  if (!filePath && code) {
    const firstLine = code.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const commentMatch = /^(?:\/\/|#|;|--|\/\*|<!--)\s*(?:file:\s*)?([^\s*<>]+)\s*(?:\*\/|-->)?$/i.exec(firstLine);
    if (commentMatch) {
      const extracted = sanitizeWorkspaceCodePath(commentMatch[1]);
      if (extracted && extracted.includes('/')) {
        filePath = extracted;
      }
    }
  }
  return { language, filePath };
}

function splitRunsByLine(runs: readonly HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i]) lines[lines.length - 1].push({ text: parts[i], className: run.className });
    }
  }
  return lines;
}

function renderCodeText(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/**
 * One fenced block of an agent reply: its language, safe workspace file path header,
 * line numbers, a wrap toggle, a copy button that copies the source exactly, and static
 * highlighting for a fixed set of languages (deferred until streaming completes so
 * chunks never thrash the highlighter or pollute the cache).
 *
 * `mermaid` blocks lazily load `AcpMermaidBlock` once closed (streaming/unclosed
 * blocks stay in source view until closed).
 *
 * A long block folds from its header once settled. A YAML/JSON report an agent or a
 * subtask returns starts folded and tells its leading fields (`status · decision`),
 * unless the reader watched it arrive: a block that streamed here stays open once closed.
 * A find that matches inside a folded block opens it.
 */
export const AcpCodeBlock = memo(function AcpCodeBlock({
  code,
  language: rawLanguage,
  filePath: declaredPath = null,
  onOpenPath,
  searchQuery = '',
  searchCase = false,
  streaming = false,
}: {
  code: string;
  language: string | null;
  filePath?: string | null;
  onOpenPath?: (path: string) => void;
  searchQuery?: string;
  searchCase?: boolean;
  /** True while this fenced block is still streaming / unclosed. */
  streaming?: boolean;
}) {
  const { language, filePath } = useMemo(
    () => parseCodeBlockHeader(rawLanguage, code, declaredPath),
    [rawLanguage, code, declaredPath],
  );
  const isMermaid = language?.trim().toLowerCase() === 'mermaid';
  if (isMermaid && !streaming) {
    return (
      <Suspense fallback={<AcpSourceCodeBlock code={code} language={language} filePath={filePath} onOpenPath={onOpenPath} searchQuery={searchQuery} searchCase={searchCase} />}>
        <LazyAcpMermaidBlock code={code} searchQuery={searchQuery} searchCase={searchCase} />
      </Suspense>
    );
  }
  return (
    <AcpSourceCodeBlock
      code={code}
      language={language}
      filePath={filePath}
      onOpenPath={onOpenPath}
      searchQuery={searchQuery}
      searchCase={searchCase}
      streaming={streaming}
      mermaidStreaming={isMermaid && streaming}
    />
  );
});

const AcpSourceCodeBlock = memo(function AcpSourceCodeBlock({
  code,
  language,
  filePath = null,
  onOpenPath,
  searchQuery = '',
  searchCase = false,
  streaming = false,
  mermaidStreaming = false,
}: {
  code: string;
  language: string | null;
  filePath?: string | null;
  onOpenPath?: (path: string) => void;
  searchQuery?: string;
  searchCase?: boolean;
  streaming?: boolean;
  mermaidStreaming?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const sessionId = useContext(AcpSessionContext);
  const [wrap, setWrap] = useViewMemory(`code-wrap:${streaming ? 'streaming' : codeKey(code)}`, false);
  const [runs, setRuns] = useState<{ code: string; language: string | null; runs: HighlightRun[] } | null>(null);
  const cached = !streaming && language ? readHighlight(sessionId, code, language) : null;
  useEffect(() => {
    // Never thrash the syntax highlighter or pollute the global cache while streaming.
    if (streaming || !language || readHighlight(sessionId, code, language)) return;
    let live = true;
    void import('./acpHighlight')
      .then((module) => module.highlight(code, language))
      .then((found) => {
        // Unmounted (scrolled away or the session closed): nothing is kept for it.
        if (!found || !live) return;
        writeHighlight(sessionId, code, language, found);
        setRuns({ code, language, runs: found });
      })
      .catch(() => {});
    return () => { live = false; };
  }, [sessionId, code, language, streaming]);
  const current = streaming ? null : (cached ?? (runs && runs.code === code && runs.language === language ? runs.runs : null));
  const rawLines = useMemo(() => (code ? code.split('\n') : ['']), [code]);
  const lineCount = code ? rawLines.length : 0;
  const showLineNumbers = lineCount >= 2;
  const highlightedLines = useMemo(
    () => (showLineNumbers && current ? splitRunsByLine(current) : null),
    [showLineNumbers, current],
  );
  const fold = useMemo(() => (streaming ? { foldable: false, report: false, summary: '' } : codeFold(code, language)), [code, language, streaming]);
  const firstLinePreview = useMemo(() => {
    if (fold.summary || !fold.foldable) return '';
    const line = rawLines.map((entry) => entry.trim()).find(Boolean) ?? '';
    return line.length > 72 ? `${line.slice(0, 71)}…` : line;
  }, [rawLines, fold.foldable, fold.summary]);
  const foldSummary = fold.summary || firstLinePreview;
  const bodyId = useId();
  const [foldChoice, setFoldChoice] = useViewMemory<boolean | null>(`code-fold:${streaming ? 'streaming' : codeKey(code)}`, null);
  // Folding a report the moment its fence closes would pull the page by its whole height.
  // Kept in the view memory too, so a row mounted again keeps the height it had.
  const [arrivedOpen, setArrivedOpen] = useViewMemory(`code-live:${streaming ? 'streaming' : codeKey(code)}`, false);
  const [streamedHere, setStreamedHere] = useState(streaming);
  if (streaming && !streamedHere) setStreamedHere(true);
  useEffect(() => {
    if (streamedHere && !streaming && fold.report && !arrivedOpen) setArrivedOpen(true);
  }, [streamedHere, streaming, fold.report, arrivedOpen, setArrivedOpen]);
  const matches = !!searchQuery.trim() && (searchCase ? code.includes(searchQuery) : code.toLowerCase().includes(searchQuery.toLowerCase()));
  const folded = !streaming && fold.foldable && !matches && (foldChoice ?? (fold.report && !streamedHere && !arrivedOpen));
  const wrapLabel = t('sessions.acpCodeWrap');
  const wrapTitle = wrap ? t('sessions.acpCodeNoWrap') : wrapLabel;
  // A right-click on the block copies or quotes its source and switches its wrap (ADR-6).
  const contextRef = useAcpContextTarget<HTMLDivElement>(() => ({
    kind: 'code',
    text: code,
    wrap: folded ? undefined : { on: wrap, toggle: () => setWrap((value) => !value) },
    open: fold.foldable ? { on: !folded, toggle: () => setFoldChoice(!folded) } : undefined,
  }));
  const head = <>
    <span className={styles.codeLanguage}>{language || t('sessions.acpCodePlain')}</span>
    {filePath && (
      onOpenPath ? (
        <button
          type="button"
          className={styles.codePathBtn}
          data-code-path={filePath}
          data-code-path-open=""
          title={t('sessions.acpLocationOpen', { path: filePath })}
          onClick={(event) => {
            event.stopPropagation();
            onOpenPath(filePath);
          }}
        >
          <Icon name="file" size={11} />
          <span className={styles.codePathText}>{filePath}</span>
          <Icon name="arrowUpRight" size={10} />
        </button>
      ) : (
        <span className={styles.codePath} data-code-path={filePath} title={filePath}>
          <Icon name="file" size={11} />
          <span className={styles.codePathText}>{filePath}</span>
        </span>
      )
    )}
    {lineCount > 1 && <span className={styles.codeLines}>{t('sessions.acpCodeLines', { count: lineCount })}</span>}
    {mermaidStreaming && <span className={styles.codeLines} data-mermaid-streaming="true">{isZh ? '流式输出中…' : 'Streaming…'}</span>}
  </>;
  return <div
    ref={contextRef}
    className={styles.codeBlock}
    data-acp-code=""
    data-acp-ctx="code"
    data-language={language ?? undefined}
    data-code-streaming={streaming ? 'true' : undefined}
    data-wrap={wrap || undefined}
    data-folded={folded || undefined}
    data-report={fold.report || undefined}
    data-mermaid-streaming={mermaidStreaming ? 'true' : undefined}
  >
    <div className={styles.codeHead}>
      {fold.foldable
        ? <button
          type="button"
          className={styles.codeFold}
          aria-expanded={!folded}
          aria-controls={bodyId}
          title={folded ? t('sessions.acpCodeExpand') : t('sessions.acpCodeCollapse')}
          data-code-fold=""
          onClick={() => setFoldChoice(!folded)}
        >
          <Icon name="chevronRight" size={12} className={styles.codeFoldChevron} />
          {head}
          {folded && foldSummary && <span className={styles.codeSummary} title={foldSummary}>{foldSummary}</span>}
        </button>
        : <div className={styles.codeHeadStart}>{head}</div>}
      <span className={styles.codeActions}>
        {!folded && <button
          type="button"
          className={styles.iconAction}
          aria-pressed={wrap}
          aria-label={wrapLabel}
          data-code-wrap={wrap ? 'true' : 'false'}
          title={wrapTitle}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapIcon />
        </button>}
        <AcpCopyButton text={code} label={t('sessions.acpCopyCode')} />
      </span>
    </div>
    {!folded && <pre
      id={bodyId}
      className={styles.codeBody}
      data-wrap={wrap || undefined}
      data-code-line-numbers={showLineNumbers ? 'true' : undefined}
    ><code>{showLineNumbers
      ? rawLines.map((lineText, lineIndex) => {
        const lineRuns = highlightedLines?.[lineIndex];
        return <span key={lineIndex} className={styles.codeLine}>
          <span className={styles.codeLineNo} aria-hidden="true">{lineIndex + 1}</span>
          <span className={styles.codeLineContent}>
            {lineRuns
              ? (lineRuns.length > 0
                ? lineRuns.map((run, runIndex) => run.className
                  ? <span key={runIndex} className={run.className}>{renderCodeText(run.text, searchQuery, searchCase)}</span>
                  : renderCodeText(run.text, searchQuery, searchCase))
                : ' ')
              : (lineText ? renderCodeText(lineText, searchQuery, searchCase) : ' ')}
          </span>
        </span>;
      })
      : (current
        ? current.map((run, index) => run.className
          ? <span key={index} className={run.className}>{renderCodeText(run.text, searchQuery, searchCase)}</span>
          : renderCodeText(run.text, searchQuery, searchCase))
        : renderCodeText(code, searchQuery, searchCase))}</code></pre>}
  </div>;
});
