import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import type { Element, Root, Text } from 'hast';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { writeClipboard } from '../../lib/clipboard';
import { Icon } from '../../components/Icon';
import { literalRuns } from '../../components/MatchedText';
import { TextLink } from '../../components/TextLink';
import styles from './SessionReader.module.css';

function CopyText({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const [result, setResult] = useState('');
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(''), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);
  return <button type="button" title={label} aria-label={result || label} className={styles.codeCopy}
    onClick={() => void writeClipboard(value).then((ok) => setResult(ok ? t('home.launcher.copied') : t('records.markdown.failed')))}>
    <Icon name={result === t('home.launcher.copied') ? 'check' : 'copy'} size={13} />{result || t('records.markdown.copyCode')}
  </button>;
}

function CodeBlock({ language, value, children }: { language: string; value: string; children: React.ReactNode }) {
  const { t } = useTranslation();
  const [wrapped, setWrapped] = useState(false);
  const lineCount = value ? value.replace(/\n$/, '').split('\n').length : 0;
  return (
    <div className={styles.codeBlock} data-wrapped={wrapped || undefined}>
      <div className={styles.codeHead}>
        <span className={styles.codeLanguage}>{language || t('records.markdown.code')}</span>
        {lineCount > 12 && <span className={styles.codeLines}>{t('records.markdown.codeLines', { count: lineCount })}</span>}
        <span className={styles.codeActions}>
          <button
            type="button"
            className={styles.codeToggle}
            aria-pressed={wrapped}
            onClick={() => setWrapped((current) => !current)}
          >
            {t('records.markdown.wrapCode')}
          </button>
          <CopyText value={value} label={t('records.markdown.copyCode')} />
        </span>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

// Mark text nodes after parsing. This leaves links inert, keeps syntax out of the marks and
// lets code copy use the original content. A match only in hidden syntax (e.g. a link URL)
// needs the source of this one reply, rendered as plain text.
function markMatches(text: string, query: string) {
  return () => (tree: Root) => {
    let marked = false;
    function split(value: string): (Text | Element)[] {
      return literalRuns(value, query).map(run => {
        const part: Text = { type: 'text', value: run.text };
        if (!run.hit) return part;
        marked = true;
        return { type: 'element', tagName: 'mark', properties: {}, children: [part] };
      });
    }
    function visit(parent: Element | Root) {
      const children = parent.children;
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (child.type === 'element') visit(child);
        else if (child.type === 'text' && child.value.trim()) {
          const parts = split(child.value);
          if (parts.length > 1 || parts[0].type === 'element') children.splice(index, 1, ...parts);
        }
      }
    }
    visit(tree);
    if (!marked) tree.children = [{ type: 'element', tagName: 'p', properties: { className: [styles.raw] }, children: split(text) }];
  };
}

function codeText(node: Element): string {
  return node.children.map(child => child.type === 'text' ? child.value : child.type === 'element' ? codeText(child) : '').join('');
}

export default function MessageMarkdown({ text, query = '' }: { text: string; query?: string }) {
  const { t } = useTranslation();
  return <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={query ? [markMatches(text, query)] : undefined} skipHtml components={{
    // Historical messages are read locally; remote images never load implicitly.
    img: ({ alt }) => <span className={styles.imageNote}>{t('records.markdown.image', { alt: alt || t('records.markdown.noAlt') })}</span>,
    a: ({ href, children }) => href
      ? <TextLink href={href} className={styles.link} title={t('records.markdown.link', { href })} onActivate={() => void writeClipboard(href)}>{children}</TextLink>
      : <span>{children}</span>,
    pre: ({ children, node }) => {
      const code = node?.children.find((item) => item.type === 'element' && item.tagName === 'code');
      const value = code?.type === 'element' ? codeText(code) : '';
      const rawClass = code?.type === 'element' ? String(code.properties.className ?? '') : '';
      const language = rawClass.split(/\s+/).find((part) => part.startsWith('language-'))?.slice('language-'.length) ?? '';
      return <CodeBlock language={language} value={value}>{children}</CodeBlock>;
    },
    table: ({ children }) => <div className={styles.tableScroll}><table>{children}</table></div>,
  }}>{text}</Markdown>;
}
