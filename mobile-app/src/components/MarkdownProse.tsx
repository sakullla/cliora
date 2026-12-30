import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isUnclosedMermaidFence, MAX_MATH_SOURCE_LENGTH, type KatexRenderFn } from '@cliora/lib/mathGuard';
import { useMobileI18n } from '../i18n/mobileI18n';
import { highlightCodeAsync, type HighlightRun } from '../lib/codeHighlight';
import {
  markdownContainsMath,
  parseInlineMarkdown,
  parseLightweightMarkdown,
  parseTaskListItem,
  type MarkdownInlineToken,
} from '../models/companionModels';
import { copyTextToClipboard } from './clipboard';
import { MermaidBlock } from './chat/MermaidBlock';
import { whenUnselected } from './chat/useTextSelection';
import { IconCheck, IconCopy, IconWrapText } from './Icons';
import styles from './MarkdownProse.module.css';

const LONG_CODE_LINE_CHARS = 44;

function highlightQueryText(text: string, query: string): ReactNode {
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

function renderInline(
  tokens: readonly MarkdownInlineToken[],
  katexRender: KatexRenderFn | null,
  searchQuery: string,
) {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case 'code':
        return (
          <code key={idx} className={styles.inlineCode}>
            {highlightQueryText(tok.text, searchQuery)}
          </code>
        );
      case 'math': {
        const html = katexRender ? renderSafeLatex(tok.text, false, katexRender) : null;
        if (html) {
          return (
            <span
              key={idx}
              className={styles.mathInline}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        }
        return (
          <code key={idx} className={styles.inlineCode}>
            ${highlightQueryText(tok.text, searchQuery)}$
          </code>
        );
      }
      case 'bold':
        return <strong key={idx}>{highlightQueryText(tok.text, searchQuery)}</strong>;
      case 'italic':
        return <em key={idx}>{highlightQueryText(tok.text, searchQuery)}</em>;
      case 'strike':
        return <del key={idx}>{highlightQueryText(tok.text, searchQuery)}</del>;
      case 'link':
        return (
          <a
            key={idx}
            className={styles.link}
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {highlightQueryText(tok.label, searchQuery)}
          </a>
        );
      default:
        return <Fragment key={idx}>{highlightQueryText(tok.text, searchQuery)}</Fragment>;
    }
  });
}

function renderLines(text: string, katexRender: KatexRenderFn | null, searchQuery: string) {
  const lines = text.split('\n');
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {renderInline(parseInlineMarkdown(line), katexRender, searchQuery)}
      {idx < lines.length - 1 && <br />}
    </Fragment>
  ));
}

function CodeBlock({
  language,
  code,
  searchQuery,
  onToast,
}: {
  language: string;
  code: string;
  searchQuery: string;
  onToast?: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    language: string;
    runs: HighlightRun[] | null;
  } | null>(null);

  const canWrap = useMemo(
    () => code.split('\n').some((line) => line.length > LONG_CODE_LINE_CHARS),
    [code],
  );

  const preRef = useRef<HTMLPreElement | null>(null);
  useEffect(() => {
    if (!language || !code) {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    let stopWaiting = () => {};
    void highlightCodeAsync(code, language).then((runs) => {
      // The colors replace the text nodes, which would end a selection in them.
      if (!cancelled) stopWaiting = whenUnselected(preRef.current, () => setHighlighted({ code, language, runs }));
    });
    return () => {
      cancelled = true;
      stopWaiting();
    };
  }, [code, language]);

  const activeRuns =
    highlighted && highlighted.code === code && highlighted.language === language
      ? highlighted.runs
      : null;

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

  const hasHeader = Boolean(language || canWrap);
  const useSearchPlain = Boolean(searchQuery.trim() && code.toLowerCase().includes(searchQuery.trim().toLowerCase()));

  return (
    <div className={styles.codeBlock} data-swipe-back-ignore="true">
      {hasHeader ? (
        <div className={styles.codeHead}>
          <span className={styles.codeLangLabel} data-no-select>{language}</span>
          <div className={styles.codeActions}>
            {canWrap && (
              <button
                type="button"
                className={`${styles.codeActionBtn} ${wrapped ? styles.codeActionActive : ''}`}
                aria-pressed={wrapped}
                aria-label={wrapped ? t('chat.unwrapCode') : t('chat.wrapCode')}
                title={wrapped ? t('chat.unwrapCode') : t('chat.wrapCode')}
                onClick={() => setWrapped((prev) => !prev)}
                data-testid="code-wrap-btn"
              >
                <IconWrapText size={16} />
              </button>
            )}
            <button
              type="button"
              className={styles.codeActionBtn}
              onClick={() => void handleCopy()}
              aria-label={copied ? t('common.copied') : t('common.copy')}
            >
              {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={styles.copyBtn}
          onClick={() => void handleCopy()}
          aria-label={copied ? t('common.copied') : t('common.copy')}
        >
          {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
        </button>
      )}
      <pre
        ref={preRef}
        className={`${styles.codePre} ${hasHeader ? styles.codePreWithHead : ''} ${wrapped ? styles.codePreWrap : ''}`}
        data-wrapped={wrapped || undefined}
      >
        <code data-highlighted={!useSearchPlain && activeRuns ? 'true' : undefined}>
          {useSearchPlain
            ? highlightQueryText(code, searchQuery)
            : activeRuns
              ? activeRuns.map((run, i) =>
                run.className ? (
                  <span key={i} className={run.className}>{run.text}</span>
                ) : (
                  <Fragment key={i}>{run.text}</Fragment>
                ),
              )
              : code}
        </code>
      </pre>
    </div>
  );
}

export const MarkdownProse = memo(function MarkdownProse({
  text,
  searchQuery = '',
  onToast,
}: {
  text: string;
  searchQuery?: string;
  onToast?: (message: string) => void;
}) {
  const blocks = useMemo(() => parseLightweightMarkdown(text), [text]);
  const hasMath = useMemo(() => markdownContainsMath(text), [text]);
  const [katexRender, setKatexRender] = useState<KatexRenderFn | null>(() => cachedKatexRender);

  useEffect(() => {
    if (!hasMath || katexRender) return;
    let cancelled = false;
    void loadKatex()
      .then((fn) => {
        if (!cancelled) setKatexRender(() => fn);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hasMath, katexRender]);

  return (
    <div className={styles.prose}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'heading': {
            const Tag = block.level <= 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
            return (
              <Tag key={idx} className={styles[`h${Math.min(3, block.level)}` as 'h1' | 'h2' | 'h3']}>
                {renderInline(parseInlineMarkdown(block.text), katexRender, searchQuery)}
              </Tag>
            );
          }
          case 'hr':
            return <hr key={idx} className={styles.hr} />;
          case 'code':
            if (block.language.toLowerCase() === 'mermaid') {
              return (
                <MermaidBlock
                  key={idx}
                  language={block.language}
                  code={block.code}
                  unclosed={isUnclosedMermaidFence(text, block.code)}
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
          case 'math': {
            const html = katexRender ? renderSafeLatex(block.latex, true, katexRender) : null;
            if (html) {
              return (
                <div
                  key={idx}
                  className={styles.mathDisplay}
                  data-swipe-back-ignore="true"
                  dangerouslySetInnerHTML={{ __html: html }}
                />
              );
            }
            return (
              <pre key={idx} className={styles.codePre}>
                <code>{highlightQueryText(block.latex, searchQuery)}</code>
              </pre>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={idx} className={styles.blockquote}>
                {renderLines(block.text, katexRender, searchQuery)}
              </blockquote>
            );
          case 'list': {
            const ListTag = block.ordered ? 'ol' : 'ul';
            return (
              <ListTag key={idx} className={styles.list}>
                {block.items.map((item, i) => {
                  const task = parseTaskListItem(item);
                  if (task) {
                    return (
                      <li key={i} className={styles.taskItem}>
                        <span
                          className={`${styles.taskCheck} ${task.checked ? styles.taskChecked : ''}`}
                          aria-hidden="true"
                        >
                          {task.checked ? '✓' : ''}
                        </span>
                        <span>{renderInline(parseInlineMarkdown(task.text), katexRender, searchQuery)}</span>
                      </li>
                    );
                  }
                  return (
                    <li key={i}>{renderInline(parseInlineMarkdown(item), katexRender, searchQuery)}</li>
                  );
                })}
              </ListTag>
            );
          }
          case 'table':
            return (
              <div key={idx} className={styles.tableWrap} data-swipe-back-ignore="true">
                <table className={styles.table}>
                  <thead>
                    <tr>
                      {block.headers.map((h, i) => (
                        <th key={i}>{renderInline(parseInlineMarkdown(h), katexRender, searchQuery)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{renderInline(parseInlineMarkdown(cell), katexRender, searchQuery)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          default:
            return (
              <p key={idx} className={styles.paragraph}>
                {renderLines(block.text, katexRender, searchQuery)}
              </p>
            );
        }
      })}
    </div>
  );
});
