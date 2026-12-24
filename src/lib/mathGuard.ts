/** Hard upper bound on a single LaTeX expression so hostile input cannot stall rendering. */
export const MAX_MATH_SOURCE_LENGTH = 8_000;

export type KatexRenderOptions = {
  displayMode: boolean;
  throwOnError: boolean;
  strict: boolean;
  trust: boolean;
  maxSize: number;
  maxExpand: number;
};

export type KatexRenderFn = (tex: string, options: KatexRenderOptions) => string;

const CJK_RE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const LATEX_CMD_RE = /\\[A-Za-z]+/;
const MATH_OP_RE = /[=<>^_+*/|()[\]{}]/;
const CURRENCY_LEAD_RE = /^\d[\d,]*(?:\.\d+)?(?:\s*(?:k|K|m|M|b|B|t|T|USD|EUR|GBP|JPY|CNY|RMB|HKD|CAD|AUD|元|美元|万|亿))?(?:[\s,，。；：、!！?？)\]）】]|$)/;
const PURE_NUMBER_MATH_RE = /^\d+(?:\.\d+)?(?:\s*\\%|%)?$/;

function isAsciiAlnum(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDigit(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function isAsciiIdentStart(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return char === '_' || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Returns true when the inner text between two `$` delimiters looks like inline
 * LaTeX rather than prose bridged between two currency amounts (e.g. `$100，公式是$`).
 */
export function isLikelyInlineMath(inner: string): boolean {
  if (!inner) return false;
  if (isWhitespace(inner[0]) || isWhitespace(inner[inner.length - 1])) return false;
  if (PURE_NUMBER_MATH_RE.test(inner)) return true;

  const hasLatexCmd = LATEX_CMD_RE.test(inner);
  const hasMathOp = MATH_OP_RE.test(inner);

  // Currency number followed by prose words or CJK punctuation without LaTeX commands/operators.
  if (CURRENCY_LEAD_RE.test(inner) && !hasLatexCmd && !hasMathOp) {
    return false;
  }
  // CJK characters inside inline LaTeX require an explicit LaTeX command (e.g. \text{...}).
  if (CJK_RE.test(inner) && !hasLatexCmd) {
    return false;
  }
  return true;
}

function matchFenceOpen(text: string, lineStart: number): { char: '`' | '~'; count: number; lineEnd: number } | null {
  let cursor = lineStart;
  let indent = 0;
  while (cursor < text.length && text[cursor] === ' ' && indent < 3) {
    cursor += 1;
    indent += 1;
  }
  const ch = text[cursor];
  if (ch !== '`' && ch !== '~') return null;
  let count = 0;
  while (cursor + count < text.length && text[cursor + count] === ch) count += 1;
  if (count < 3) return null;
  let lineEnd = text.indexOf('\n', cursor + count);
  if (lineEnd === -1) lineEnd = text.length;
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (ch === '`' && text.slice(cursor + count, lineEnd).includes('`')) return null;
  return { char: ch, count, lineEnd };
}

function isFenceClose(text: string, lineStart: number, fenceChar: '`' | '~', fenceCount: number): number | null {
  let cursor = lineStart;
  let indent = 0;
  while (cursor < text.length && text[cursor] === ' ' && indent < 3) {
    cursor += 1;
    indent += 1;
  }
  let count = 0;
  while (cursor + count < text.length && text[cursor + count] === fenceChar) count += 1;
  if (count < fenceCount) return null;
  cursor += count;
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\r')) cursor += 1;
  if (cursor === text.length || text[cursor] === '\n') return cursor < text.length ? cursor + 1 : cursor;
  return null;
}

/**
 * Escapes currency and shell-variable `$` occurrences outside code blocks, inline
 * code spans, URLs and `$$...$$` display math blocks so `remark-math` does not
 * misparse expressions like `$100 and $200` or `$10 与 $20` as inline LaTeX.
 * Also normalizes standalone single-line `$$expr$$` lines into multi-line `$$\nexpr\n$$`
 * so `remark-math` renders them in display mode.
 */
export function guardCurrencyMath(text: string): string {
  if (!text || !text.includes('$')) return text;

  const out: string[] = [];
  let i = 0;
  const len = text.length;
  let atLineStart = true;

  while (i < len) {
    // 1. Fenced code block at line start: copy verbatim until closing fence or EOF.
    if (atLineStart) {
      const fence = matchFenceOpen(text, i);
      if (fence) {
        let cursor = fence.lineEnd < len ? fence.lineEnd + 1 : len;
        while (cursor < len) {
          const closed = isFenceClose(text, cursor, fence.char, fence.count);
          if (closed !== null) {
            cursor = closed;
            break;
          }
          const nextNl = text.indexOf('\n', cursor);
          cursor = nextNl === -1 ? len : nextNl + 1;
        }
        out.push(text.slice(i, cursor));
        i = cursor;
        atLineStart = true;
        continue;
      }

      // Standalone single-line display math `$$expr$$` on its own line -> multi-line `$$\nexpr\n$$`.
      let lineEnd = text.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = len;
      const line = text.slice(i, lineEnd);
      const standalone = /^([ \t]*)\$\$([^$\r\n]+?)\$\$[ \t]*\r?$/.exec(line);
      if (standalone && standalone[2].trim()) {
        const indent = standalone[1];
        const body = standalone[2].trim();
        out.push(`${indent}$$\n${indent}${body}\n${indent}$$`);
        if (lineEnd < len) {
          out.push('\n');
          i = lineEnd + 1;
        } else {
          i = len;
        }
        atLineStart = true;
        continue;
      }
    }

    const ch = text[i];

    // 2. Inline code span: copy verbatim.
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && text[i + ticks] === '`') ticks += 1;
      const close = text.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        const end = close + ticks;
        out.push(text.slice(i, end));
        atLineStart = text[end - 1] === '\n';
        i = end;
        continue;
      }
      out.push(text.slice(i, i + ticks));
      i += ticks;
      atLineStart = false;
      continue;
    }

    // 3. Backslash escape: copy both characters verbatim.
    if (ch === '\\' && i + 1 < len) {
      out.push(text.slice(i, i + 2));
      atLineStart = text[i + 1] === '\n';
      i += 2;
      continue;
    }

    // 4. Bare http(s):// autolink: copy verbatim so `\$` is never injected into URLs.
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      let end = i;
      while (end < len && !/[\s<>()[\]"']/.test(text[end])) end += 1;
      out.push(text.slice(i, end));
      i = end;
      atLineStart = false;
      continue;
    }

    // 5. Display math `$$...$$`: copy entire block verbatim when closed.
    if (ch === '$' && text[i + 1] === '$') {
      let search = i + 2;
      let closeIdx = -1;
      while (search < len) {
        if (text[search] === '\\' && search + 1 < len) {
          search += 2;
          continue;
        }
        if (text[search] === '$' && text[search + 1] === '$') {
          closeIdx = search;
          break;
        }
        search += 1;
      }
      if (closeIdx !== -1) {
        const end = closeIdx + 2;
        out.push(text.slice(i, end));
        atLineStart = text[end - 1] === '\n';
        i = end;
        continue;
      }
      out.push('$$');
      i += 2;
      atLineStart = false;
      continue;
    }

    // 6. Single `$`: decide whether it opens valid inline math or must be escaped as literal currency.
    if (ch === '$') {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = text[i + 1];
      const validOpen = !isAsciiAlnum(prev) && !!next && !isWhitespace(next) && next !== '$';

      if (validOpen) {
        // Scan forward on the same line for the matching closing single `$`.
        let search = i + 1;
        let closeIdx = -1;
        while (search < len) {
          const cur = text[search];
          if (cur === '\n' || cur === '\r' || cur === '`') break;
          if (cur === '\\' && search + 1 < len) {
            search += 2;
            continue;
          }
          if (cur === '$') {
            if (text[search + 1] === '$') break;
            closeIdx = search;
            break;
          }
          search += 1;
        }

        if (closeIdx !== -1) {
          const inner = text.slice(i + 1, closeIdx);
          const beforeClose = text[closeIdx - 1];
          const afterClose = text[closeIdx + 1];
          const envVarPattern = (beforeClose === '/' || beforeClose === ':' || beforeClose === '.' || beforeClose === '-')
            && isAsciiIdentStart(afterClose);
          const validClose = !isWhitespace(beforeClose) && !isDigit(afterClose) && !envVarPattern;

          if (validClose && isLikelyInlineMath(inner)) {
            out.push(text.slice(i, closeIdx + 1));
            i = closeIdx + 1;
            atLineStart = false;
            continue;
          }
        }
      }

      // Escape non-math `$` so `remark-math` renders it as literal `$`.
      out.push('\\$');
      i += 1;
      atLineStart = false;
      continue;
    }

    out.push(ch);
    atLineStart = ch === '\n';
    i += 1;
  }

  return out.join('');
}

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: Record<string, unknown>;
};

/**
 * Secondary remark AST guard: if any `inlineMath` node still looks like currency
 * or prose (e.g. from unusual punctuation), turn it back into literal `$...$` text.
 */
export function remarkMathGuard() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (node.type === 'inlineMath' && typeof node.value === 'string' && !isLikelyInlineMath(node.value)) {
        node.type = 'text';
        node.value = `$${node.value}$`;
        delete node.data;
        return;
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

/**
 * Renders one LaTeX expression to static KaTeX HTML with `trust: false` and DoS bounds.
 * Accepts `katex.renderToString` as a parameter so `mathGuard.ts` stays zero-dependency
 * and KaTeX stays isolated inside the lazy-loaded `MarkdownView` chunk.
 * Returns null when the input is empty or exceeds `MAX_MATH_SOURCE_LENGTH`.
 */
export function renderLatexToHtml(
  source: string,
  displayMode: boolean,
  renderToString: KatexRenderFn,
): string | null {
  const trimmed = source.trim();
  if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return null;
  try {
    return renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      maxSize: 500,
      maxExpand: 1000,
    });
  } catch {
    return null;
  }
}

const CONTROLLED_MEDIA_PREFIX_RE = /^(?:cliora-media|media):[A-Za-z0-9._-]+$/;
const SAFE_RASTER_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * Validates whether a Markdown image `src` is eligible for controlled preview lookup.
 * External URLs (`http://`, `https://`, `//`), active schemes (`javascript:`, `data:`),
 * absolute paths, path traversals (`..`), and SVG files are strictly rejected.
 */
export function isAllowedMarkdownImageSrc(src: string | null | undefined): boolean {
  if (!src) return false;
  const trimmed = src.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (CONTROLLED_MEDIA_PREFIX_RE.test(trimmed)) return true;

  // Reject any URL scheme, protocol-relative URL, absolute path or Windows drive path.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.startsWith('//')) return false;

  // Strip query/hash before checking path segments and extension.
  const cleanPath = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (!cleanPath) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(cleanPath)) return false;

  return SAFE_RASTER_EXT_RE.test(cleanPath);
}

/**
 * Validates the URL returned by `resolveImage`: only local `blob:` URLs or safe raster
 * base64 `data:image/*` URLs are allowed (never `http(s):`, `javascript:`, or `image/svg+xml`).
 */
export function isSafeResolvedImageUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith('blob:')) return true;
  return SAFE_DATA_IMAGE_RE.test(trimmed);
}

/**
 * Returns true when `markdown` ends inside an unclosed `mermaid` fenced code block
 * whose current body matches `code`. Used during streaming so incomplete diagrams
 * stay in clean source view without flickering or flashing parse errors.
 */
export function isUnclosedMermaidFence(markdown: string, code: string): boolean {
  if (!markdown) return false;
  const lines = markdown.split(/\r?\n/);
  let open: { char: '`' | '~'; count: number; lang: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (match) {
        const fence = match[1];
        const info = match[2].trim();
        if (fence[0] === '`' && info.includes('`')) continue;
        const lang = (info.split(/\s+/, 1)[0] ?? '').toLowerCase();
        open = { char: fence[0] as '`' | '~', count: fence.length, lang, bodyLines: [] };
      }
    } else {
      const closeRe = open.char === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = closeRe.exec(line);
      if (closeMatch && closeMatch[1].length >= open.count) {
        open = null;
      } else {
        open.bodyLines.push(line);
      }
    }
  }

  if (!open || open.lang !== 'mermaid') return false;
  const body = open.bodyLines.join('\n');
  const normalizedCode = code.endsWith('\n') ? code.slice(0, -1) : code;
  const normalizedBody = body.endsWith('\n') ? body.slice(0, -1) : body;
  return normalizedCode === normalizedBody;
}

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'style',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath',
  'marker', 'clippath', 'mask', 'pattern', 'lineargradient', 'radialgradient', 'stop',
  'filter', 'fedropshadow', 'fegaussianblur', 'feoffset', 'femerge', 'femergenode',
  'feblend', 'fecolormatrix', 'feflood', 'fecomposite',
  'foreignobject',
]);

const ALLOWED_FOREIGN_HTML_TAGS = new Set([
  'div', 'span', 'p', 'br', 'b', 'i', 'em', 'strong', 'small', 'sub', 'sup',
  'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'hr', 'blockquote',
]);

const FORBIDDEN_ATTR_NAMES = new Set([
  'srcdoc', 'formaction', 'xlink:actuate', 'xlink:show', 'ping', 'src', 'srcset', 'data',
]);

const UNSAFE_URI_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html|data\s*:\s*image\/svg/i;
const UNSAFE_STYLE_RE = /@import|expression\s*\(|-moz-binding|behavior\s*:|javascript\s*:|vbscript\s*:|url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:|javascript:|vbscript:)/i;

export type SanitizeAttrLike = { name: string; value: string };
export type SanitizeNodeLike = {
  nodeType: number;
  tagName?: string;
  textContent: string | null;
  attributes?: ArrayLike<SanitizeAttrLike>;
  childNodes: ArrayLike<SanitizeNodeLike>;
  removeAttribute?: (name: string) => void;
  removeChild: (child: SanitizeNodeLike) => unknown;
};

/**
 * Sanitizes `<style>` content inside a Mermaid SVG, removing `<` (preventing
 * `</style>` breakout in HTML5 serialization while keeping `>` child combinators)
 * and any directive or URL capable of external network fetches or script execution.
 */
export function sanitizeSvgStyleText(css: string): string {
  return css
    .replace(/</g, '')
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/-moz-binding\s*:[^;]*;?/gi, '')
    .replace(/behavior\s*:[^;]*;?/gi, '')
    .replace(/url\s*\(\s*['"]?\s*(?!#)[^)]*\)/gi, 'none');
}

function isUnsafeAttributeValue(name: string, value: string): boolean {
  const lowerName = name.toLowerCase();
  const trimmed = value.trim();
  if (lowerName.startsWith('on') || FORBIDDEN_ATTR_NAMES.has(lowerName)) return true;

  // `href` and any namespaced `*:href` (e.g. `xlink:href`) may ONLY point to a local `#id`.
  if (lowerName === 'href' || lowerName.endsWith(':href')) {
    return !trimmed.startsWith('#');
  }

  if (lowerName === 'style') {
    return UNSAFE_STYLE_RE.test(trimmed);
  }

  if (UNSAFE_URI_RE.test(trimmed)) return true;

  // Reject external `url(http://...)` / `url(https://...)` / `url(//...)` / `url(data:...)` while keeping `url(#id)`.
  if (/url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:|javascript:|vbscript:)/i.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * In-place DOM whitelist sanitizer for a parsed SVG root element.
 * Strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<a>`, `<img>`, `<image>`,
 * event handler attributes (`on*`), `javascript:`/`data:text/html` URIs, external
 * resource references, and unsafe tags inside `<foreignObject>`.
 */
export function sanitizeSvgTree(root: SanitizeNodeLike): boolean {
  if (!root || root.nodeType !== 1 || (root.tagName ?? '').toLowerCase() !== 'svg') {
    return false;
  }

  const cleanElement = (el: SanitizeNodeLike, inForeignObject: boolean) => {
    const tag = (el.tagName ?? '').toLowerCase();

    // Clean attributes on surviving element.
    if (el.attributes && el.removeAttribute) {
      const attrs = Array.from(el.attributes);
      for (const attr of attrs) {
        if (isUnsafeAttributeValue(attr.name, attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }

    // Sanitize inline `<style>` text (only allowed at SVG level, never inside foreignObject).
    if (tag === 'style' && !inForeignObject) {
      if (typeof el.textContent === 'string') {
        el.textContent = sanitizeSvgStyleText(el.textContent);
      }
      return;
    }

    const nextForeign = inForeignObject || tag === 'foreignobject';
    const children = Array.from(el.childNodes);
    for (const child of children) {
      // Remove comment / processing instruction nodes (keep element=1 and text=3).
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) {
        el.removeChild(child);
        continue;
      }
      const childTag = (child.tagName ?? '').toLowerCase();
      const allowed = nextForeign
        ? ALLOWED_FOREIGN_HTML_TAGS.has(childTag)
        : ALLOWED_SVG_TAGS.has(childTag);
      if (!allowed) {
        el.removeChild(child);
        continue;
      }
      cleanElement(child, nextForeign);
    }
  };

  cleanElement(root, false);
  return true;
}

export type SvgDomRuntime = {
  parseSvg: (rawSvg: string) => SanitizeNodeLike | null;
  serializeSvg: (root: SanitizeNodeLike) => string;
};

function defaultSvgRuntime(): SvgDomRuntime | null {
  if (typeof DOMParser === 'undefined') return null;
  return {
    parseSvg: (rawSvg) => {
      // Parse as HTML5 so valid Mermaid v12 `<foreignObject>` HTML labels (including
      // void `<br>` elements) parse without XML `parsererror`, while requiring a single
      // `<svg>` root element and an empty `<head>`.
      const doc = new DOMParser().parseFromString(rawSvg, 'text/html');
      if (doc.head && doc.head.children.length > 0) return null;
      if (!doc.body || doc.body.children.length !== 1) return null;
      const root = doc.body.children[0];
      if (!root || root.tagName.toLowerCase() !== 'svg') return null;
      return root as unknown as SanitizeNodeLike;
    },
    serializeSvg: (root) => (root as unknown as Element).outerHTML,
  };
}

/**
 * Parses a Mermaid SVG string via HTML5 `DOMParser`, requires a single `<svg>`
 * root, applies strict DOM whitelist sanitization, and serializes back via
 * `outerHTML`. Fails closed (returns null) when root is not a single `<svg>`
 * or no DOM runtime is available.
 */
export function sanitizeMermaidSvg(rawSvg: string, runtime?: SvgDomRuntime): string | null {
  if (!rawSvg || !rawSvg.trim()) return null;
  const active = runtime ?? defaultSvgRuntime();
  if (!active) return null;
  const root = active.parseSvg(rawSvg);
  if (!root) return null;
  if (!sanitizeSvgTree(root)) return null;
  const serialized = active.serializeSvg(root);
  return serialized && serialized.toLowerCase().includes('<svg') ? serialized : null;
}
