import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  HIGHLIGHT_LIMIT,
  highlight,
  highlightLanguage,
  type HighlightRun,
} from '@cliora/features/sessions/acp/acpHighlight';
import { splitMatchRuns } from '@cliora/features/sessions/acp/acpSearch';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  parseInlineMarkdown,
  parseLightweightMarkdown,
  type MarkdownInlineToken,
} from '../models/companionModels';
import { copyTextToClipboard } from './clipboard';
import { IconCheck, IconCopy } from './Icons';

type MarkdownContentProps = {
  text: string;
  searchQuery?: string;
  onToast?: (message: string) => void;
};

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

function renderInline(tokens: readonly MarkdownInlineToken[], searchQuery?: string) {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case 'code':
        return (
          <code key={idx} className="md-inline-code">
            {renderSearchMarkedText(tok.text, searchQuery)}
          </code>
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

function renderLinesWithInline(text: string, searchQuery?: string) {
  const lines = text.split('\n');
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {renderInline(parseInlineMarkdown(line), searchQuery)}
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

/**
 * Lightweight, injection-safe Markdown renderer for mobile ACP conversations.
 * Supports CodeMirror/Lezer syntax-highlighted fenced code blocks with mobile
 * soft-wrap/scroll toggle and one-tap copy, in-body `<mark>` search highlighting,
 * responsive GFM tables, inline code, bold/italic, headings, lists, blockquotes,
 * and http(s) links without dangerouslySetInnerHTML.
 */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  searchQuery,
  onToast,
}: MarkdownContentProps) {
  const blocks = useMemo(() => parseLightweightMarkdown(text), [text]);

  if (blocks.length === 0) {
    return <div className="msg-bubble__text">{renderSearchMarkedText(text, searchQuery)}</div>;
  }

  return (
    <div className="md-body">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'code':
            return (
              <CodeBlock
                key={idx}
                language={block.language}
                code={block.code}
                searchQuery={searchQuery}
                onToast={onToast}
              />
            );
          case 'heading': {
            const cls = `md-heading md-heading--${block.level}`;
            return (
              <div key={idx} className={cls}>
                {renderInline(parseInlineMarkdown(block.text), searchQuery)}
              </div>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={idx} className="md-quote">
                {renderLinesWithInline(block.text, searchQuery)}
              </blockquote>
            );
          case 'list':
            return block.ordered ? (
              <ol key={idx} className="md-list">
                {block.items.map((item, i) => (
                  <li key={i}>{renderInline(parseInlineMarkdown(item), searchQuery)}</li>
                ))}
              </ol>
            ) : (
              <ul key={idx} className="md-list">
                {block.items.map((item, i) => (
                  <li key={i}>{renderInline(parseInlineMarkdown(item), searchQuery)}</li>
                ))}
              </ul>
            );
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
                            {renderInline(parseInlineMarkdown(header), searchQuery)}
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
                                {renderInline(parseInlineMarkdown(cell), searchQuery)}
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
                {renderLinesWithInline(block.text, searchQuery)}
              </p>
            );
        }
      })}
    </div>
  );
});
