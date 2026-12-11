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

function renderCodeText(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/**
 * One fenced block of an agent reply: its language, a wrap toggle, a copy
 * button that copies the source exactly, and static highlighting for a fixed
 * set of languages, loaded only when a block needs it. Other languages and long
 * blocks stay plain text. A highlighted block is remembered for its session, so a
 * reply that scrolls back into the rendered range shows its colors at once, without
 * highlighting again.
 *
 * `mermaid` blocks lazily load `AcpMermaidBlock` once closed (streaming/unclosed
 * blocks stay in source view until closed).
 *
 * A long block folds from its header. A YAML/JSON report an agent or a subtask
 * returns starts folded and tells its leading fields (`status · decision`); a find
 * that matches inside a folded block opens it.
 */
export const AcpCodeBlock = memo(function AcpCodeBlock({
  code,
  language,
  searchQuery = '',
  searchCase = false,
  streaming = false,
}: {
  code: string;
  language: string | null;
  searchQuery?: string;
  searchCase?: boolean;
  /** True while this fenced block is still streaming / unclosed. */
  streaming?: boolean;
}) {
  const isMermaid = language?.trim().toLowerCase() === 'mermaid';
  if (isMermaid && !streaming) {
    return (
      <Suspense fallback={<AcpSourceCodeBlock code={code} language={language} searchQuery={searchQuery} searchCase={searchCase} />}>
        <LazyAcpMermaidBlock code={code} searchQuery={searchQuery} searchCase={searchCase} />
      </Suspense>
    );
  }
  return (
    <AcpSourceCodeBlock
      code={code}
      language={language}
      searchQuery={searchQuery}
      searchCase={searchCase}
      mermaidStreaming={isMermaid && streaming}
    />
  );
});

const AcpSourceCodeBlock = memo(function AcpSourceCodeBlock({
  code,
  language,
  searchQuery = '',
  searchCase = false,
  mermaidStreaming = false,
}: {
  code: string;
  language: string | null;
  searchQuery?: string;
  searchCase?: boolean;
  mermaidStreaming?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? 'zh').toLowerCase().startsWith('zh');
  const sessionId = useContext(AcpSessionContext);
  const [wrap, setWrap] = useState(false);
  const [runs, setRuns] = useState<{ code: string; language: string | null; runs: HighlightRun[] } | null>(null);
  const cached = language ? readHighlight(sessionId, code, language) : null;
  useEffect(() => {
    if (!language || readHighlight(sessionId, code, language)) return;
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
  }, [sessionId, code, language]);
  const current = cached ?? (runs && runs.code === code && runs.language === language ? runs.runs : null);
  const lineCount = code ? code.split('\n').length : 0;
  const fold = useMemo(() => codeFold(code, language), [code, language]);
  const firstLinePreview = useMemo(() => {
    if (fold.summary || !fold.foldable) return '';
    const line = code.split('\n').map((entry) => entry.trim()).find(Boolean) ?? '';
    return line.length > 72 ? `${line.slice(0, 71)}…` : line;
  }, [code, fold.foldable, fold.summary]);
  const foldSummary = fold.summary || firstLinePreview;
  const bodyId = useId();
  const [foldChoice, setFoldChoice] = useViewMemory<boolean | null>(`code-fold:${codeKey(code)}`, null);
  const matches = !!searchQuery.trim() && (searchCase ? code.includes(searchQuery) : code.toLowerCase().includes(searchQuery.toLowerCase()));
  const folded = fold.foldable && !matches && (foldChoice ?? fold.report);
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
    {lineCount > 1 && <span className={styles.codeLines}>{t('sessions.acpCodeLines', { count: lineCount })}</span>}
    {mermaidStreaming && <span className={styles.codeLines} data-mermaid-streaming="true">{isZh ? '流式输出中…' : 'Streaming…'}</span>}
  </>;
  return <div ref={contextRef} className={styles.codeBlock} data-acp-code="" data-acp-ctx="code" data-language={language ?? undefined} data-wrap={wrap || undefined} data-folded={folded || undefined} data-report={fold.report || undefined} data-mermaid-streaming={mermaidStreaming ? 'true' : undefined}>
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
        : head}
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
    {!folded && <pre id={bodyId} className={styles.codeBody} data-wrap={wrap || undefined}><code>{current
      ? current.map((run, index) => run.className
        ? <span key={index} className={run.className}>{renderCodeText(run.text, searchQuery, searchCase)}</span>
        : renderCodeText(run.text, searchQuery, searchCase))
      : renderCodeText(code, searchQuery, searchCase)}</code></pre>}
  </div>;
});
