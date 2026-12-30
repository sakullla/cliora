import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode, type SyntheticEvent } from 'react';
import styles from './PromptCodeEditor.module.css';

type Format = 'markdown' | 'json';

function highlightMarkdownLine(line: string, lineIndex: number): ReactNode {
  if (/^\s*#{1,6}\s/.test(line)) {
    return <span key={lineIndex} className={styles.tokenHeading}>{line}</span>;
  }
  if (/^\s*```/.test(line)) {
    return <span key={lineIndex} className={styles.tokenComment}>{line}</span>;
  }
  const pattern = /(\{\{cliora-secret:(?:urn:uuid:)?[0-9a-fA-F-]{32,36}\}\}|\$\{[^${}\n]{1,80}\}|`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  const parts: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of line.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(line.slice(last, start));
    const token = match[0];
    const cls = token.startsWith('{{cliora-secret:')
      ? styles.tokenSecret
      : token.startsWith('${')
        ? styles.tokenLiteral
        : token.startsWith('`')
          ? styles.tokenString
          : styles.tokenHeading;
    parts.push(<span key={`${lineIndex}-${key++}`} className={cls}>{token}</span>);
    last = start + token.length;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts.length ? parts : line;
}

function highlightMarkdown(text: string): ReactNode[] {
  const lines = text.split('\n');
  let inFence = false;
  const out: ReactNode[] = [];
  lines.forEach((line, index) => {
    const fence = /^\s*```/.test(line);
    if (fence) {
      out.push(<span key={`l-${index}`} className={styles.tokenComment}>{line}</span>);
      inFence = !inFence;
    } else if (inFence) {
      out.push(<span key={`l-${index}`} className={styles.tokenString}>{line}</span>);
    } else {
      out.push(<span key={`l-${index}`}>{highlightMarkdownLine(line, index)}</span>);
    }
    if (index < lines.length - 1) out.push('\n');
  });
  // Keep one trailing newline so empty trailing lines match the textarea scroll height.
  out.push('\n');
  return out;
}

function highlightJson(text: string): ReactNode[] {
  const pattern = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const out: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const full = match[0];
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        out.push(<span key={key++} className={styles.tokenProperty}>{match[1]}</span>);
        out.push(match[2]);
      } else {
        out.push(<span key={key++} className={styles.tokenString}>{match[1]}</span>);
      }
    } else {
      out.push(<span key={key++} className={styles.tokenLiteral}>{full}</span>);
    }
    last = start + full.length;
  }
  if (last < text.length) out.push(text.slice(last));
  out.push('\n');
  return out;
}

/**
 * CodeEditor-styled native textarea for prompts and prompt JSON import.
 * Keeps native HTMLTextAreaElement semantics (value, selectionStart/End, scrollTop)
 * while matching the shared .code-editor visual surface and --acp-syn-* syntax tokens.
 */
export function PromptCodeEditor({
  value,
  onChange,
  format = 'markdown',
  ariaLabel,
  placeholder = '',
  disabled = false,
  rows = 12,
  compact = false,
  textareaRef,
  onSelect,
}: {
  value: string;
  onChange: (value: string, event: SyntheticEvent<HTMLTextAreaElement>) => void;
  format?: Format;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  rows?: number;
  compact?: boolean;
  textareaRef?: (node: HTMLTextAreaElement | null) => void;
  onSelect?: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
}) {
  const innerRef = useRef<HTMLTextAreaElement | null>(null);
  const backdropRef = useRef<HTMLPreElement | null>(null);

  const syncScroll = useCallback(() => {
    const area = innerRef.current;
    const backdrop = backdropRef.current;
    if (!area || !backdrop) return;
    backdrop.scrollTop = area.scrollTop;
    backdrop.scrollLeft = area.scrollLeft;
  }, []);

  const bindRef = useCallback((node: HTMLTextAreaElement | null) => {
    innerRef.current = node;
    textareaRef?.(node);
    if (node) syncScroll();
  }, [textareaRef, syncScroll]);

  useLayoutEffect(() => {
    syncScroll();
  }, [value, syncScroll]);

  const highlighted = useMemo(
    () => (format === 'json' ? highlightJson(value) : highlightMarkdown(value)),
    [format, value],
  );

  return (
    <div
      className={`code-editor ${styles.wrap}${compact ? ' code-editor-compact' : ''}`}
      data-format={format}
      data-disabled={disabled || undefined}
      data-prompt-code-editor=""
      data-field-frame=""
    >
      <div className={styles.stage} data-editor-stage="">
        <pre ref={backdropRef} className={styles.backdrop} aria-hidden="true">
          {highlighted}
        </pre>
        <textarea
          ref={bindRef}
          className={styles.textarea}
          data-prompt-code-editor-input=""
          aria-label={ariaLabel}
          rows={rows}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          spellCheck={false}
          onScroll={syncScroll}
          onSelect={onSelect}
          onChange={(event) => onChange(event.target.value, event)}
        />
      </div>
    </div>
  );
}
