import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { writeClipboard } from '../../lib/clipboard';
import { Icon } from '../../components/Icon';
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

export default function MessageMarkdown({ text }: { text: string }) {
  const { t } = useTranslation();
  return <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{
    // Historical messages are read locally; remote images never load implicitly.
    img: ({ alt }) => <span className={styles.imageNote}>{t('records.markdown.image', { alt: alt || t('records.markdown.noAlt') })}</span>,
    a: ({ href, children }) => href
      ? <TextLink href={href} className={styles.link} title={t('records.markdown.link', { href })} onActivate={() => void writeClipboard(href)}>{children}</TextLink>
      : <span>{children}</span>,
    pre: ({ children, node }) => {
      const code = node?.children.find((item) => item.type === 'element' && item.tagName === 'code');
      const value = code?.type === 'element' ? code.children.filter((item) => item.type === 'text').map((item) => item.value).join('') : '';
      const rawClass = code?.type === 'element' ? String(code.properties.className ?? '') : '';
      const language = rawClass.split(/\s+/).find((part) => part.startsWith('language-'))?.slice('language-'.length) ?? '';
      return <CodeBlock language={language} value={value}>{children}</CodeBlock>;
    },
    table: ({ children }) => <div className={styles.tableScroll}><table>{children}</table></div>,
  }}>{text}</Markdown>;
}
