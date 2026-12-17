import { Fragment, memo, useMemo, useState } from 'react';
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
  onToast?: (message: string) => void;
};

function renderInline(tokens: readonly MarkdownInlineToken[]) {
  return tokens.map((tok, idx) => {
    switch (tok.type) {
      case 'code':
        return (
          <code key={idx} className="md-inline-code">
            {tok.text}
          </code>
        );
      case 'bold':
        return <strong key={idx}>{tok.text}</strong>;
      case 'italic':
        return <em key={idx}>{tok.text}</em>;
      case 'link':
        return (
          <a
            key={idx}
            className="md-link"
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

function renderLinesWithInline(text: string) {
  const lines = text.split('\n');
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {renderInline(parseInlineMarkdown(line))}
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
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Lightweight, injection-safe Markdown renderer for mobile ACP conversations.
 * Supports fenced code blocks with mobile soft-wrap/scroll toggle and one-tap copy,
 * responsive GFM tables, inline code, bold/italic, headings, lists, blockquotes,
 * and http(s) links without dangerouslySetInnerHTML.
 */
export const MarkdownContent = memo(function MarkdownContent({ text, onToast }: MarkdownContentProps) {
  const blocks = useMemo(() => parseLightweightMarkdown(text), [text]);

  if (blocks.length === 0) {
    return <div className="msg-bubble__text">{text}</div>;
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
                onToast={onToast}
              />
            );
          case 'heading': {
            const cls = `md-heading md-heading--${block.level}`;
            return (
              <div key={idx} className={cls}>
                {renderInline(parseInlineMarkdown(block.text))}
              </div>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={idx} className="md-quote">
                {renderLinesWithInline(block.text)}
              </blockquote>
            );
          case 'list':
            return block.ordered ? (
              <ol key={idx} className="md-list">
                {block.items.map((item, i) => (
                  <li key={i}>{renderInline(parseInlineMarkdown(item))}</li>
                ))}
              </ol>
            ) : (
              <ul key={idx} className="md-list">
                {block.items.map((item, i) => (
                  <li key={i}>{renderInline(parseInlineMarkdown(item))}</li>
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
                            {renderInline(parseInlineMarkdown(header))}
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
                                {renderInline(parseInlineMarkdown(cell))}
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
                {renderLinesWithInline(block.text)}
              </p>
            );
        }
      })}
    </div>
  );
});
