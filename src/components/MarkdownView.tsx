import { Children, cloneElement, createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import Markdown, { defaultUrlTransform, type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { useTranslation } from 'react-i18next';
import { writeClipboard } from '../lib/clipboard';
import { headingSlug, isFileLinkHref, isRelativeHref, looksLikeFilePath, scrollToAnchor, splitAnchor } from '../lib/markdownLinks';
import { guardCurrencyMath, isAllowedMarkdownImageSrc, isSafeResolvedImageUrl, remarkMathGuard, renderLatexToHtml, type KatexRenderFn } from '../lib/mathGuard';
import { literalPieces, splitMarkdown } from '../lib/markdownBlocks';
import { useAcpContextTarget } from '../features/sessions/acp/acpContextTarget';
import { TextLink } from './TextLink';
import styles from './MarkdownView.module.css';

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

export type MarkdownHighlight = {
  query: string;
  caseSensitive: boolean;
};

function highlightString(text: string, query: string, caseSensitive: boolean): ReactNode {
  const trimmed = query.trim();
  if (!trimmed || !text) return text;
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  if (!needle || hay.length !== text.length) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor <= hay.length - needle.length) {
    const index = hay.indexOf(needle, cursor);
    if (index < 0) break;
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(<mark key={key++} className={styles.findMark}>{text.slice(index, index + needle.length)}</mark>);
    cursor = index + needle.length;
  }
  if (!parts.length) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function highlightNodes(nodes: ReactNode, highlight?: MarkdownHighlight): ReactNode {
  const query = highlight?.query.trim() ?? '';
  if (!query || nodes == null || typeof nodes === 'boolean') return nodes;
  const caseSensitive = !!highlight?.caseSensitive;
  return Children.map(nodes, (child) => {
    if (typeof child === 'string') return highlightString(child, query, caseSensitive);
    if (isValidElement<{ children?: ReactNode }>(child)) {
      if (child.type === 'mark' || child.type === 'pre') return child;
      if (child.props.children == null) return child;
      return cloneElement(child as ReactElement<{ children?: ReactNode }>, undefined, highlightNodes(child.props.children, highlight));
    }
    return child;
  });
}

const wikiPrefix = '#wiki:';

/** `[[target]]` and `[[target|label]]` become in-app links when a resolver is given. */
function withWikiLinks(text: string): string {
  return text.replace(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g, (_match, target: string, label?: string) => {
    const name = target.trim();
    const shown = (label ?? name).trim().replace(/[[\]]/g, '');
    return `[${shown}](${wikiPrefix}${encodeURIComponent(name)})`;
  });
}

/**
 * Local files a document refers to. `resolve` returns the openable path for a
 * link or inline-code target, `null` when it names no readable file, and
 * `undefined` while that is not known yet.
 */
export type MarkdownFileLinks = {
  resolve: (target: string, source?: 'link' | 'code') => string | null | undefined;
  open: (path: string, anchor: string | null) => void;
  /** Also pass `file://` URLs and Windows drive paths to `resolve` (used in ACP chat replies). */
  acceptAbsolute?: boolean;
};

/**
 * A local-file link in a chat reply, registered as a `path` context target (ADR-6/ADR-11) so a
 * right-click offers copy path, mention as @ file and open, like a tool card's locations do.
 */
function ContextFileLink({ path, open, children }: { path: string; open: () => void; children: ReactNode }) {
  const contextRef = useAcpContextTarget<HTMLSpanElement>(() => ({ kind: 'path', path, openPath: open }));
  return <span ref={contextRef} data-acp-ctx="path" data-acp-ctx-path={path}>{children}</span>;
}

type HastNode = {
  type?: string; tagName?: string; value?: string; properties?: { className?: unknown }; children?: HastNode[];
  data?: { meta?: unknown }; position?: { start: { offset?: number }; end: { offset?: number } };
};
function textOf(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

function codeClasses(node: HastNode | undefined): string[] {
  const code = node?.children?.find((child) => child.tagName === 'code');
  const classes = code?.properties?.className;
  return Array.isArray(classes) ? classes.map(String) : typeof classes === 'string' ? classes.split(/\s+/) : [];
}

/** The fenced language of a `<pre><code class="language-x">` block. */
function fenceLanguage(node: HastNode | undefined): string | null {
  const found = codeClasses(node).find((name) => name.startsWith('language-'));
  return found ? found.slice('language-'.length) || null : null;
}

/** What a fenced block's source says beyond its text and language. */
export type MarkdownFence = {
  /** The text ends inside this fence: a streamed block that is still growing. */
  open: boolean;
  /** The info string after the language. */
  meta: string | null;
};

/** Read from the parsed position, so a fence inside a list item or a quote counts too. */
function fenceOf(node: HastNode, source: string): MarkdownFence {
  const code = node.children?.find((child) => child.tagName === 'code');
  const meta = typeof code?.data?.meta === 'string' ? code.data.meta : null;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || source.slice(end).trim()) return { open: false, meta };
  const lines = source.slice(start, end).trimEnd().split(/\r?\n/);
  const marker = /^(`{3,}|~{3,})/.exec(lines[0])?.[1];
  if (!marker) return { open: false, meta };
  const last = lines.length > 1 ? lines[lines.length - 1].replace(/^[\s>]+/, '') : '';
  const closed = last.length >= marker.length && last === marker[0].repeat(last.length);
  return { open: !closed, meta };
}

function isDisplayMathPre(node: HastNode | undefined): boolean {
  return codeClasses(node).includes('math-display');
}

function ControlledMarkdownImage({ src, alt, resolveImage }: {
  src?: string;
  alt?: string;
  resolveImage?: (src: string) => string | null;
}) {
  const { t } = useTranslation();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const resolved = resolveImage && src && isAllowedMarkdownImageSrc(src) ? resolveImage(src) : null;
  const safeUrl = resolved && isSafeResolvedImageUrl(resolved) ? resolved : null;

  if (!safeUrl || failedUrl === safeUrl) {
    return <span className={styles.imageNote}>{t('records.markdown.image', { alt: alt || t('records.markdown.noAlt') })}</span>;
  }

  return <span className={styles.controlledImageWrap} data-markdown-image="controlled">
    <img
      className={styles.controlledImage}
      src={safeUrl}
      alt={alt || ''}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedUrl(safeUrl)}
    />
  </span>;
}

type MdNode = { type: string; value?: string; children?: MdNode[] };

/** Control characters other than line breaks and tabs, as their Unicode control pictures. */
function controlPictures(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (char) => {
    const code = char.charCodeAt(0);
    return String.fromCharCode(code === 0x7f ? 0x2421 : 0x2400 + code);
  });
}

/** Literal text: raw HTML stays visible as text instead of being dropped or run, and
 *  escape sequences (OSC, CSI) read as visible control pictures. Fenced code keeps
 *  its source; its renderer decides how to show it. */
function remarkLiteralText() {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      if (node.type === 'html') node.type = 'text';
      if ((node.type === 'text' || node.type === 'inlineCode') && typeof node.value === 'string') node.value = controlPictures(node.value);
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

function decoded(value: string) {
  try { return decodeURI(value); } catch { return value; }
}

/** What the element renderers below read. They live outside the component, so React sees
 *  the same types on every render: a renderer created per render would remount each code
 *  block on every streamed chunk, losing its DOM, its inner scroll and its state (R2). */
type MarkdownViewState = {
  t: ReturnType<typeof useTranslation>['t'];
  root: RefObject<HTMLDivElement | null>;
  katexRender: KatexRenderFn | null;
  tone?: 'chat' | 'terminal';
  resolve?: (target: string) => boolean;
  onOpen?: (target: string) => void;
  files?: MarkdownFileLinks;
  onOpenExternal?: (url: string) => void;
  resolveImage?: (src: string) => string | null;
  codeBlock?: (code: string, language: string | null, fence: MarkdownFence) => ReactNode;
  highlight?: MarkdownHighlight;
};

const MarkdownViewContext = createContext<MarkdownViewState | null>(null);
/** The text the positions of the surrounding block refer to. */
const MarkdownSourceContext = createContext('');

function useMarkdownView(): MarkdownViewState {
  const view = useContext(MarkdownViewContext);
  if (!view) throw new Error('Markdown elements render inside MarkdownView only');
  return view;
}

function Highlighted({ children }: { children?: ReactNode }) {
  const { highlight } = useMarkdownView();
  return <>{highlight ? highlightNodes(children, highlight) : children}</>;
}

function lookupFile(files: MarkdownFileLinks | undefined, target: string, source: 'link' | 'code') {
  if (!files) return undefined;
  // Markdown hands over percent-encoded hrefs; the source text holds the plain form.
  const direct = files.resolve(target, source);
  return direct || decoded(target) === target ? direct : files.resolve(decoded(target), source) ?? direct;
}

/** Only a chat reply sits inside a conversation whose context menu reads these targets. */
function fileTarget(tone: MarkdownViewState['tone'], path: string, open: () => void, link: ReactNode) {
  return tone === 'chat' ? <ContextFileLink path={path} open={open}>{link}</ContextFileLink> : link;
}

const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => function MarkdownHeading({ children, node }: { children?: ReactNode } & ExtraProps) {
  return <Tag data-anchor={headingSlug(textOf(node as HastNode))}><Highlighted>{children}</Highlighted></Tag>;
};

const MARKDOWN_COMPONENTS: Components = {
  img: function MarkdownImage({ src, alt }) {
    const { resolveImage } = useMarkdownView();
    return <ControlledMarkdownImage src={src} alt={alt} resolveImage={resolveImage} />;
  },
  a: function MarkdownLink({ href, children }) {
    const { t, root, tone, resolve, onOpen, files, onOpenExternal } = useMarkdownView();
    const content = <Highlighted>{children}</Highlighted>;
    if (href?.startsWith(wikiPrefix)) {
      const target = decodeURIComponent(href.slice(wikiPrefix.length));
      const found = resolve?.(target) ?? false;
      return <TextLink href={href} className={styles.wikiLink} missing={!found} title={found ? t('common.memory.openLinked', { name: target }) : t('common.memory.missingLinked', { name: target })} onActivate={found ? () => onOpen?.(target) : undefined}>{content}</TextLink>;
    }
    if (!href) return <span>{content}</span>;
    if (files && href.startsWith('#') && href.length > 1) {
      const anchor = href.slice(1);
      return <TextLink href={href} className={styles.fileLink} title={t('records.markdown.anchor', { anchor: decoded(anchor) })} onActivate={() => scrollToAnchor(root.current, anchor)}>{content}</TextLink>;
    }
    if (files && (isRelativeHref(href) || (files.acceptAbsolute && isFileLinkHref(href)))) {
      const path = lookupFile(files, href, 'link');
      const { anchor } = splitAnchor(href);
      if (path) {
        const open = () => files.open(path, anchor);
        return fileTarget(tone, path, open, <TextLink href={href} className={styles.fileLink} title={t('records.markdown.openFile', { path })} onActivate={open}>{content}</TextLink>);
      }
      if (path === null) return <TextLink href={href} className={styles.fileLink} missing title={t('records.markdown.missingFile', { target: decoded(href) })}>{content}</TextLink>;
    }
    if (onOpenExternal && /^https?:\/\//i.test(href)) {
      return <TextLink href={href} className={styles.externalLink} openable title={t('records.markdown.openExternal', { href })} onActivate={() => onOpenExternal(href)}>{content}</TextLink>;
    }
    return <TextLink href={href} className={styles.externalLink} title={t('records.markdown.link', { href })} onActivate={() => void writeClipboard(href)}>{content}</TextLink>;
  },
  code: function MarkdownCode({ className, children }) {
    const { t, tone, files, katexRender } = useMarkdownView();
    const value = typeof children === 'string' ? children : null;
    const classes = className ? className.split(/\s+/) : [];
    if (classes.includes('math-inline') && value !== null) {
      const html = katexRender ? renderLatexToHtml(value, false, katexRender) : null;
      if (html) {
        return <span className={styles.mathInline} data-markdown-math="inline" dangerouslySetInnerHTML={{ __html: html }} />;
      }
      return <code className={className}>{value}</code>;
    }
    const content = !className ? <Highlighted>{children}</Highlighted> : children;
    if (!files || className || value === null || value.includes('\n') || !looksLikeFilePath(value)) return <code className={className}>{content}</code>;
    const path = lookupFile(files, value.trim(), 'code');
    if (!path) return <code>{content}</code>;
    const open = () => files.open(path, splitAnchor(value.trim()).anchor);
    return fileTarget(tone, path, open, <TextLink href={value} className={styles.codeLink} title={t('records.markdown.openFile', { path })} onActivate={open}><code>{content}</code></TextLink>);
  },
  p: ({ children }) => <p><Highlighted>{children}</Highlighted></p>,
  li: ({ children }) => <li><Highlighted>{children}</Highlighted></li>,
  td: ({ children }) => <td><Highlighted>{children}</Highlighted></td>,
  th: ({ children }) => <th><Highlighted>{children}</Highlighted></th>,
  blockquote: ({ children }) => <blockquote><Highlighted>{children}</Highlighted></blockquote>,
  h1: heading('h1'), h2: heading('h2'), h3: heading('h3'), h4: heading('h4'), h5: heading('h5'), h6: heading('h6'),
  pre: function MarkdownPre({ children, node }) {
    const view = useMarkdownView();
    const blockSource = useContext(MarkdownSourceContext);
    const hastNode = node as HastNode;
    if (isDisplayMathPre(hastNode)) {
      const source = textOf(hastNode);
      const html = view.katexRender ? renderLatexToHtml(source, true, view.katexRender) : null;
      if (html) {
        return <div className={styles.mathDisplay} data-markdown-math="display" dangerouslySetInnerHTML={{ __html: html }} />;
      }
      return <pre className={styles.codeBlock}>{children}</pre>;
    }
    if (!view.codeBlock) return <pre className={styles.codeBlock}>{children}</pre>;
    const source = textOf(hastNode);
    return <>{view.codeBlock(source.endsWith('\n') ? source.slice(0, -1) : source, fenceLanguage(hastNode), fenceOf(hastNode, blockSource))}</>;
  },
  table: ({ children }) => <div className={styles.tableScroll}><table>{children}</table></div>,
};

const PLUGINS = [remarkGfm, remarkMath, remarkMathGuard];
const LITERAL_PLUGINS = [...PLUGINS, remarkLiteralText];

/** Parsed again only when its own text changes: a streamed reply grows in its last block. */
const MarkdownBlockView = memo(function MarkdownBlockView({ text, literalText, urlTransform }: {
  text: string;
  literalText: boolean;
  urlTransform?: (url: string) => string;
}) {
  return <MarkdownSourceContext.Provider value={text}><Markdown remarkPlugins={literalText ? LITERAL_PLUGINS : PLUGINS} urlTransform={urlTransform} skipHtml components={MARKDOWN_COMPONENTS}>{text}</Markdown></MarkdownSourceContext.Provider>;
});

const LiteralPiece = memo(function LiteralPiece({ text }: { text: string }) {
  return <span><Highlighted>{controlPictures(text)}</Highlighted></span>;
});

/** A paragraph too dense to parse, shown as it was written. */
const LiteralBlockView = memo(function LiteralBlockView({ text }: { text: string }) {
  return <p className={styles.literalBlock} data-markdown-literal="">{literalPieces(text.trimEnd()).map((piece, index) => <LiteralPiece key={index} text={piece} />)}</p>;
});

/**
 * Local Markdown reading: no HTML, no external tracking images, no navigation away
 * from the app. Links copy their target; wiki links open another document through
 * `onOpen`; with `files`, relative links and path-like inline code open local files,
 * and `#anchor` links scroll to their heading. Inline (`$...$`) and display (`$$...$$`)
 * LaTeX render through KaTeX (`trust: false`) with currency guards. Optional
 * `resolveImage` permits controlled previews only for allowlisted session media or
 * safe local relative image paths.
 *
 * `tone="chat"` reads inside an ACP conversation pane: it uses the application's
 * native Quiet Studio tokens (`--text`, `--acp-*`), keeps raw HTML and control
 * sequences visible as literal text, and lets `codeBlock` render fenced blocks
 * (language label, copy, Mermaid diagrams) instead of the plain `<pre>`.
 * `tone="terminal"` is retained as a compatible alias for literal-text rendering.
 */
export default function MarkdownView({ text, resolve, onOpen, files, onOpenExternal, resolveImage, tone, codeBlock, highlight }: {
  text: string;
  resolve?: (target: string) => boolean;
  onOpen?: (target: string) => void;
  files?: MarkdownFileLinks;
  /** Open `http://` / `https://` links externally instead of copying them. */
  onOpenExternal?: (url: string) => void;
  /** Controlled image resolver for allowlisted media/local paths (external URLs stay blocked). */
  resolveImage?: (src: string) => string | null;
  tone?: 'chat' | 'terminal';
  /** Renders one fenced block from its source text, fence language and fence state. */
  codeBlock?: (code: string, language: string | null, fence: MarkdownFence) => ReactNode;
  /** Optional plain-text search highlight (renders safe React <mark> nodes). */
  highlight?: MarkdownHighlight;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const wiki = !!onOpen;
  const literalText = tone === 'chat' || tone === 'terminal';
  const preparedText = useMemo(() => guardCurrencyMath(wiki ? withWikiLinks(text) : text), [text, wiki]);
  const blocks = useMemo(() => splitMarkdown(preparedText), [preparedText]);
  const mayHaveMath = preparedText.includes('$');
  const [katexRender, setKatexRender] = useState<KatexRenderFn | null>(() => cachedKatexRender);
  useEffect(() => {
    if (!mayHaveMath || katexRender) return;
    let alive = true;
    void loadKatex().then((render) => {
      if (alive) setKatexRender(() => render);
    });
    return () => { alive = false; };
  }, [mayHaveMath, katexRender]);
  const acceptAbsolute = !!files?.acceptAbsolute;
  const acceptMedia = !!resolveImage;
  const urlTransform = useMemo(() => (acceptAbsolute || acceptMedia
    ? (url: string) => {
      if (acceptAbsolute && isFileLinkHref(url)) return url;
      if (acceptMedia && /^(?:cliora-media|media):/i.test(url)) return url;
      return defaultUrlTransform(url);
    }
    : undefined), [acceptAbsolute, acceptMedia]);
  const query = highlight?.query.trim() ? highlight : undefined;
  // One value while nothing but the text changes, so finished blocks are left alone.
  const view = useMemo<MarkdownViewState>(() => ({
    t, root, katexRender, tone, resolve, onOpen, files, onOpenExternal, resolveImage, codeBlock, highlight: query,
  }), [t, katexRender, tone, resolve, onOpen, files, onOpenExternal, resolveImage, codeBlock, query]);
  return <MarkdownViewContext.Provider value={view}><div ref={root} className={styles.prose} data-tone={tone}>{blocks.map((block, index) => (block.literal
    ? <LiteralBlockView key={index} text={block.text} />
    : <MarkdownBlockView key={index} text={block.text} literalText={literalText} urlTransform={urlTransform} />))}</div></MarkdownViewContext.Provider>;
}
