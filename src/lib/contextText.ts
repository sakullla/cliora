/** Shared by editable handoffs, knowledge drafts and exports. These operations
 * only see supplied text. Secret references remain references. */
const REFERENCE = /\{\{cliora-secret:[0-9a-f-]+\}\}/gi;
const EXACT_REFERENCE = /^\{\{cliora-secret:[0-9a-f-]+\}\}$/i;
const PEM = /-----BEGIN [^\r\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n-]*PRIVATE KEY-----|$)/g;
const AUTH = /(\b(?:Bearer|Basic)[ \t]+)([a-z0-9._~+/=-]{6,})/gi;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/:\s@]+:[^/\s@]+@/gi;
/** A word after the secret's name belongs to it (`SECRET_KEY_BASE`), unless it says where or how long. */
const ASSIGNMENT = /\{\{cliora-secret:[0-9a-f-]+\}\}|((?:\b|--)(?:[\w-]{1,128}[_-])?(?:api[_-]?key|(?:access|refresh|auth|id|session)[_-]?token|token|password|passwd|client[_-]?secret|secret[_-]?key|private[_-]?key|secret|authorization|secret[_-]?access[_-]?key|authorization[_-]?header|(?:api_?key|password|passwd|private_?key|secret)_(?!\w*(?:file|path|dir|name|id|count|length|size|limit|ttl|type|version|policy|url)\b)\w{1,64})["']?[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\{\{cliora-secret:[0-9a-f-]+\}\}|[^\s,;&"']+)/gi;
const LABELLED = /((?:密码|口令|密钥|\bpwd|\bapi key|\baccess token|\bauth token)[ \t]*(?:[:：=]|是)[ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s，。；、]+)/gi;
const FLAG = /(--(?:api[-_]key|(?:access[-_])?token|secret|password|passwd|client[-_]secret)[ \t]+)("[^"\r\n]*"|'[^'\r\n]*'|[^\s;&]+)/gi;
const TOKEN = /\b(?:sk-(?:proj-|ant-)?[\w-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{6,}\.[\w-]{8,})/gi;

/** Mask for display or context transfer. A template parameter should stay
 * editable in a library preview. A stored secret reference always stays opaque. */
export function maskDetectedSecrets(text: string, preview = false, onMask?: (match: string) => void) {
  let count = 0;
  const masked = preview ? '••••••' : '[REDACTED]';
  const mask = (match: string, replacement: string) => {
    if (match !== replacement) { count++; onMask?.(match); }
    return replacement;
  };
  const assignment = (all: string, prefix: string | undefined) => {
    if (!prefix) return all;
    const value = all.slice(prefix.length);
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    const body = quote ? value.slice(1, -1) : value;
    if (EXACT_REFERENCE.test(body) || /^(?:Bearer|Basic)$/i.test(body) || /^\[REDACTED\][)\]}]*$/.test(body)
      || (preview && /^\{\{[^{}]+\}\}$/.test(body))) return all;
    return mask(all, prefix + quote + masked + quote);
  };
  const result = text.replace(PEM, all => mask(all, preview ? masked : '[REDACTED_PRIVATE_KEY]'))
    .replace(URL_CREDENTIALS, (all, prefix) => mask(all, prefix + masked + '@'))
    .replace(AUTH, (all, prefix) => mask(all, prefix + masked))
    .replace(/(^[ \t]*(?:set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/gim, (all, prefix) => mask(all, prefix + masked))
    .replace(ASSIGNMENT, assignment)
    .replace(LABELLED, assignment)
    .replace(FLAG, assignment)
    .replace(TOKEN, all => mask(all, masked));
  return { text: result, count };
}

export function redactContextText(text: string): string {
  return maskDetectedSecrets(text).text;
}

function boundary(text: string, cut: number, direction: -1 | 1): number {
  if (cut <= 0 || cut >= text.length) return cut;
  if (/[\uDC00-\uDFFF]/.test(text[cut]) && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut += direction;
  const start = text.lastIndexOf('{{', cut - 1);
  if (start >= 0 && start < cut) {
    REFERENCE.lastIndex = start;
    const token = REFERENCE.exec(text);
    if (token?.index === start && REFERENCE.lastIndex > cut) return direction < 0 ? start : REFERENCE.lastIndex;
  }
  return cut;
}

export function safeTruncatePreservingSecrets(text: string, limit: number, suffix = '…'): string {
  const max = Math.max(0, Math.floor(limit));
  if (text.length <= max) return text;
  if (max <= suffix.length) return suffix.slice(0, boundary(suffix, max, -1));
  return text.slice(0, boundary(text, max - suffix.length, -1)).trimEnd() + suffix;
}

export function contextTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return '';
  return '…' + text.slice(boundary(text, text.length - limit + 1, 1)).trimStart();
}

/** Preserve the task at the start and the conclusion at the end. */
export function contextExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit < 40) return contextTail(text, limit);
  const first = Math.floor(limit * 0.42);
  return safeTruncatePreservingSecrets(text, first) + '\n' + contextTail(text, limit - first - 1);
}

/** Discard terminal protocol payloads (including clipboard, title and link
 * controls) before taking the tail. Never publish the contents of an
 * unterminated string escape or overwritten progress lines. */
export function terminalContextText(raw: string): string {
  return raw
    .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/^.*\r/gm, '');
}

export function terminalHandoffExcerpt(raw: string, maxChars = 3500): string {
  const plain = redactContextText(terminalContextText(raw));
  const lines = plain.split('\n').map(line => line.trimEnd()).filter(Boolean);
  return contextTail((lines.length > 60 ? '…\n' : '') + lines.slice(-60).join('\n'), maxChars);
}

const encoder = new TextEncoder();

/** Encode at most one output buffer. A prefix cutoff cannot split a code point
 * (encodeInto guarantees this), and both directions respect secret references. */
export function truncateUtf8Text(text: string, maxBytes: number, keepTail = false) {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (keepTail) {
    // A character takes at least one byte, so the suffix fits in this window.
    const window = text.slice(Math.max(0, text.length - limit));
    const bytes = encoder.encode(window);
    let start = Math.max(0, bytes.length - limit);
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    const suffix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(start));
    const cut = boundary(text, text.length - suffix.length, 1);
    const content = text.slice(cut);
    return { content, truncated: cut > 0, byteLength: encoder.encode(content).length };
  }
  const buffer = new Uint8Array(Math.min(text.length * 3, limit));
  const { read, written } = encoder.encodeInto(text, buffer);
  if (read === text.length) return { content: text, truncated: false, byteLength: written };
  const cut = boundary(text, read, -1);
  const content = text.slice(0, cut);
  return { content, truncated: true, byteLength: cut === read ? written : encoder.encode(content).length };
}
