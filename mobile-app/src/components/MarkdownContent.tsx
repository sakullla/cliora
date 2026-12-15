import { Fragment, useMemo, useState } from 'react';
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
  const { t } = useMobileI18n();
  const [copied, setCopied] = useState(false);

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

  return (
    <div className="md-code-card" data-testid="md-code-block">
      <div className="md-code-card__head">
        <span className="md-code-card__lang">{language || t('acp.codeBlock')}</span>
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
      <pre className="md-code-card__pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Lightweight, injection-safe Markdown renderer for mobile ACP conversations.
 * Supports fenced code blocks with one-tap copy, inline code, bold/italic,
 * headings, lists, blockquotes, and http(s) links without dangerouslySetInnerHTML.
 */
export function MarkdownContent({ text, onToast }: MarkdownContentProps) {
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
}
