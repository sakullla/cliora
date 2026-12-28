import { Fragment, memo, useEffect, useMemo, useState } from 'react';
import { MAX_MATH_SOURCE_LENGTH, type KatexRenderFn } from '@cliora/lib/mathGuard';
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
import { IconCheck, IconCopy } from './Icons';
import styles from './MarkdownProse.module.css';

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
) {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case 'code':
        return (
          <code key={idx} className={styles.inlineCode}>
            {tok.text}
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
            ${tok.text}$
          </code>
        );
      }
      case 'bold':
        return <strong key={idx}>{tok.text}</strong>;
      case 'italic':
        return <em key={idx}>{tok.text}</em>;
      case 'link':
        return (
          <a
            key={idx}
            className={styles.link}
            href={tok.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {tok.label}
          </a>
        );
      default:
        return <Fragment key={idx}>{tok.text}</Fragment>;
    }
  });
}

function renderLines(text: string, katexRender: KatexRenderFn | null) {
  const lines = text.split('\n');
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {renderInline(parseInlineMarkdown(line), katexRender)}
      {idx < lines.length - 1 && <br />}
    </Fragment>
  ));
}

function CodeBlock({
  language,
  code,
  onToast,
}: {
  language: string;
  code: string;
  onToast?: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const [copied, setCopied] = useState(false);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    language: string;
    runs: HighlightRun[] | null;
  } | null>(null);

  useEffect(() => {
    if (!language || !code) {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    void highlightCodeAsync(code, language).then((runs) => {
      if (!cancelled) setHighlighted({ code, language, runs });
    });
    return () => {
      cancelled = true;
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

  return (
    <div className={styles.codeBlock} data-swipe-back-ignore="true">
      {language && <div className={styles.codeLang}>{language}</div>}
      <button
        type="button"
        className={styles.copyBtn}
        onClick={() => void handleCopy()}
        aria-label={copied ? t('common.copied') : t('common.copy')}
      >
        {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
      </button>
      <pre className={styles.codePre}>
        <code data-highlighted={activeRuns ? 'true' : undefined}>
          {activeRuns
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
  onToast,
}: {
  text: string;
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
                {renderInline(parseInlineMarkdown(block.text), katexRender)}
              </Tag>
            );
          }
          case 'code':
            return (
              <CodeBlock
                key={idx}
                language={block.language}
                code={block.code}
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
                <code>{block.latex}</code>
              </pre>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={idx} className={styles.blockquote}>
                {renderLines(block.text, katexRender)}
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
                        <span>{renderInline(parseInlineMarkdown(task.text), katexRender)}</span>
                      </li>
                    );
                  }
                  return (
                    <li key={i}>{renderInline(parseInlineMarkdown(item), katexRender)}</li>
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
                        <th key={i}>{renderInline(parseInlineMarkdown(h), katexRender)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{renderInline(parseInlineMarkdown(cell), katexRender)}</td>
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
                {renderLines(block.text, katexRender)}
              </p>
            );
        }
      })}
    </div>
  );
});
