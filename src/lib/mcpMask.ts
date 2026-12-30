/**
 * Hides credentials in the command, arguments and address of an MCP server where they are only read. The
 * result is for display: editing, copying, writing and searching use the stored text.
 *
 * Text is read once from left to right, and never more than READ_LIMIT characters of one piece, so a huge
 * argument costs no more than a long one. In doubt a value is hidden.
 *
 * Single letters such as `-k`, `-t` and `-p` are left alone: they mean a key for one program and a port, a
 * tag or a path for the next. `-u` and `-U` are read only for the `user:password` form.
 */
export const MASKED_VALUE = '••••••';

/** Longer pieces are shown by their beginning. */
const READ_LIMIT = 2048;
const LEAD = 160;

const SENSITIVE_WORD = /^(?:key|apikey|\w+key|token|\w+token|\w*secret|\w*password|\w*passwd|\w*pwd|passphrase|authorization|auth|credential|signature|sig|pat|bearer|cookie|jwt|sid|\w*sess(?:ion)?id)$/;
/** Short words that mean a credential only at the end of a name: `--db-pass`, not `--pass-through`. */
const SENSITIVE_LAST_WORD = /^(?:session|pass|pw|otp|pin)$/;
const PLAIN_KEY_WORD = /^(?:monkey|turkey|hotkey|keykey|donkey|whiskey|sortkey|primarykey|foreignkey|partitionkey|publickey)$/;
/** `sort-key`, `primary_key`: the key of a table, not of a door. */
const KEY_KIND = new Set(['sort', 'primary', 'foreign', 'partition', 'group', 'range', 'row', 'public']);
/** `max-tokens`, `output_tokens`: an amount of text. */
const TOKEN_AMOUNT = new Set(['max', 'min', 'num', 'n', 'total', 'input', 'output', 'prompt', 'completion', 'context', 'thinking', 'reasoning', 'cached', 'budget', 'limit']);
/** `token-limit`, `auth-mode`, `key-file`: something about the credential, not the credential. */
const ABOUT = new Set(['limit', 'limits', 'mode', 'file', 'path', 'type', 'count', 'budget', 'ttl', 'jar', 'url', 'uri', 'endpoint', 'stdin']);

function wordsOf(name: string): string[] {
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch { /* not encoded */ }
  return decoded.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** `keys`, `token2`, `tokens2` are named like `key` and `token`; `pass` is no plural. */
function singular(word: string): string {
  const plain = word.replace(/\d+$/, '');
  // `auth0` is a service.
  if (plain === 'auth' && plain !== word) return word;
  return plain.endsWith('s') && !plain.endsWith('ss') ? plain.slice(0, -1) : plain;
}
function sensitiveWord(words: string[], index: number): boolean {
  const word = singular(words[index]);
  if (SENSITIVE_LAST_WORD.test(word) && words.slice(index + 1).every((next) => /^\d+$/.test(next))) return true;
  if (word === 'session') return /^(?:id|key|token|cookie|secret)$/.test(words[index + 1] ?? '');
  return SENSITIVE_WORD.test(word);
}

/**
 * Whether a flag, an assignment or a parameter is named after a credential. Compared per word
 * (`--api-key`, `apiKey`, `X_API_KEY`), so `--keyboard` and `--max-tokens` are not.
 */
export function isSensitiveName(name: string): boolean {
  const words = wordsOf(name);
  if (words[0] === 'no' || words.length > 1 && ABOUT.has(words[words.length - 1])) return false;
  return words.some((word, index) => {
    const one = singular(word);
    if (one === 'key' && KEY_KIND.has(words[index - 1])) return false;
    if (word === 'tokens' && (TOKEN_AMOUNT.has(words[index - 1]) || words[index + 1] === 'per')) return false;
    return !PLAIN_KEY_WORD.test(one) && sensitiveWord(words, index);
  });
}

/** Same words the backend treats as sensitive when exporting. */
export function isSensitiveKey(key: string): boolean {
  const name = key.toLowerCase();
  return ['key', 'token', 'secret', 'authorization', 'password'].some((word) => name.includes(word));
}
/** `${VAR}` / `$VAR` references carry no secret themselves and stay readable. */
export function isValueReference(value: string): boolean {
  return /\$\{[^}]+\}|^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value.trim());
}
/** One-time codes of a sign-in. Only in an address: elsewhere `code` is an ordinary word. */
const isSensitiveParameter = (name: string) => /^(?:code|auth_code|device_code|user_code|code_verifier)$/i.test(name) || isSensitiveName(name);

const REFERENCE = /\$\{\{[^{}]*\}\}|\$\{(?:(?:env|input|config|command|secrets?):[^{}]+|[\w.]+(?::?\?[^{}]*)?)\}|\{\{cliora-secret:[^{}]+\}\}|%[A-Za-z_]\w*%/g;
/** Only references: nothing in the value is the credential itself. `Bearer ${TOKEN}` stays readable. */
function onlyReferences(value: string): boolean {
  const rest = value.trim().replace(/^["']|["']$/g, '').replace(/^(?:bearer|basic|digest|token)\s+/i, '');
  return !!rest && (!rest.replace(REFERENCE, '').trim() || /^\$[A-Za-z_]\w*$/.test(rest));
}
/** The value of something sensitive. */
function hidden(value: string): string {
  if (value.length > READ_LIMIT) return MASKED_VALUE;
  if (!value.trim() || onlyReferences(value)) return value;
  // `${TOKEN:-default}`: the name stays, the default is a value like any other.
  const fallback = /^\$\{(\w+)(:?[-=+])[\s\S]*\}$/.exec(value.trim());
  return fallback ? `\${${fallback[1]}${fallback[2]}${MASKED_VALUE}}` : MASKED_VALUE;
}
/**
 * An environment value or a header that is hidden until it is asked for. Showing one takes a click, so
 * none of the exceptions for arguments apply: every name that holds a sensitive word anywhere counts.
 */
export function isSecretEntry(key: string, value: string): boolean {
  if (!value) return false;
  const words = wordsOf(key);
  return (isSensitiveKey(key) || words.some((_, index) => sensitiveWord(words, index))) && (!isValueReference(value) || hidden(value) !== value);
}

/** Well-known shapes that need no name beside them. */
const TOKEN_SHAPES = 'sk-(?!learn\\b|image\\b)[\\w-]{8,}|pk-lf-[\\w-]{8,}|(?:sk|pk|rk)_(?:live|test)_\\w{8,}|whsec_\\w{8,}|gh[pousr]_\\w{8,}|github_pat_\\w{8,}|glpat-[\\w-]{8,}|xox[a-z]-[\\w-]{8,}|xapp-[\\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|AIza[\\w-]{20,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{16,}|gsk_\\w{16,}|ya29\\.[\\w.-]{8,}|eyJ[\\w-]{8,}\\.[\\w-]{8,}(?:\\.[\\w-]*)?';
const TOKEN = new RegExp(TOKEN_SHAPES, 'y');
const TOKEN_IN_ADDRESS = new RegExp(`(?<=[/=:])(?:${TOKEN_SHAPES})`, 'g');

const URL_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/iy;
const NAME = /-{0,2}[A-Za-z][\w.-]*/y;
const SEPARATOR = /(?:\\*["'])?\s*[=:]\s*|(?:\\*["'])?\s+/y;
const QUOTE = /\\*["']/y;
const SCHEME = /(?:bearer|basic|digest|token)\s+/iy;
const BARE = /(?:\$\{[^{}]*\}|\{\{[^{}]*\}\}|[^\s"',;&}\\])+/y;
const HEADER = /^(?:proxy-)?authorization$|^(?:set-)?cookie$/i;
const HEADER_VALUE = /[^"'\r\n\\]+/y;
const FALLBACK = /\$\{(\w+)(:?[-=+])/y;
/** Defaults that tell nothing: a number, a switch, a path, another variable. */
const PLAIN_FALLBACK = /^(?:\d{1,5}|true|false|[~.]?\/[^:@=\s]*|\$\{?\w+\}?|)$/i;
/** `user:password@host` without a scheme. */
const USER_AT_HOST = /([^\s"'<>@:/=,;|&()]+):(?![\\/])[^\s"'<>]*@([^\s"'<>@]*)/y;
/** `npm:package@1.2.3`, `image:tag@sha256:…` look the same and hold no password. */
const PACKAGE_PREFIX = /^(?:npm|jsr|pypi|file|workspace|github|gitlab|docker|mailto)$/i;
const VERSION = /^(?:[~^]?v?\d+(?:\.\d+){0,2}(?:[-+].*)?|latest|next|beta|alpha|canary|sha\d+:.*)$/i;
/** `localhost:3000/@scope`, `8080:80@tcp`, `watch:dev@app`: an address, ports and a script. Anything less certain is hidden. */
const NO_LOGIN = /^(?:(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}\/.*|\d{1,5}:\d{1,5}@(?:tcp|udp|sctp)|(?:watch|serve|start|lint|bundle|compile):(?:dev|prod|development|production|all|test|types)@.*)$/i;
const USER_FLAG = /^(?:-u|-U|--user|--proxy-user)$/;
const ONE_LETTER_FLAG = /^-[A-Za-z]$/;

/** After `basic` or a sentence that ends in `token:` these are the next words of the command, not a credential. */
const PLAIN_NEXT = /^(?:run|serve|start|stdio|exec|is|are|and|or|to|in|for|the)$/;

function match(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}
function userAtHost(text: string, at: number): RegExpExecArray | null {
  if (text.lastIndexOf('@') <= at) return null;
  const found = match(USER_AT_HOST, text, at);
  return found && !PACKAGE_PREFIX.test(found[1]) && !VERSION.test(found[2]) && !NO_LOGIN.test(found[0]) ? found : null;
}
/** `user:password` after `-u`. A bare name and the numeric `uid:gid` of a container stay. */
function hiddenPassword(value: string): string {
  const pair = /^(\s*["']?[^:\s]+):(?![\\/])([\s\S]+)$/.exec(value);
  if (!pair || /^\s*["']?\d{1,5}:\d{1,5}["']?\s*$/.test(value) || onlyReferences(pair[2])) return value;
  return `${pair[1]}:${MASKED_VALUE}`;
}

/** A value that starts at `at`: how it is shown, what it says and where it ends. */
function valueAt(text: string, at: number, header: boolean): { shown: string; raw: string; end: number } | null {
  const quote = match(QUOTE, text, at)?.[0];
  if (quote) {
    const from = at + quote.length;
    // The same quote, escaped just as often, ends it.
    let close = text.indexOf(quote, from);
    while (close > 0 && text[close - 1] === '\\') close = text.indexOf(quote, close + 1);
    const raw = text.slice(from, close < 0 ? undefined : close);
    return { shown: `${quote}${hidden(raw)}${quote}`, raw, end: close < 0 ? text.length : close + quote.length };
  }
  const scheme = header ? '' : match(SCHEME, text, at)?.[0] ?? '';
  const raw = match(header ? HEADER_VALUE : BARE, text, at + scheme.length)?.[0];
  return raw ? { shown: hidden(scheme + raw), raw, end: at + scheme.length + raw.length } : null;
}

/** Where the `}` of the `${` before `from` is, or the end of the text. */
function closing(text: string, from: number): number {
  let depth = 1;
  for (let at = from; at < text.length; at++) {
    if (text[at] === '{') depth++;
    else if (text[at] === '}' && --depth === 0) return at;
  }
  return text.length;
}

/** `nested`: this text was already unpacked from a parameter, and nothing in it is unpacked again. */
function scan(text: string, nested = false): string {
  let output = '';
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === '$') {
      const fallback = match(FALLBACK, text, at);
      if (fallback) {
        const from = at + fallback[0].length;
        const end = closing(text, from);
        const plain = !isSensitiveName(fallback[1]) && PLAIN_FALLBACK.test(text.slice(from, end));
        output += plain ? text.slice(at, end + 1) : `${fallback[0]}${MASKED_VALUE}}`;
        at = end + 1;
        continue;
      }
    }
    if ((at === 0 || /[\s"'=,;|&()]/.test(text[at - 1])) && !match(URL_TEXT, text, at)) {
      const user = userAtHost(text, at);
      if (user) { output += `${hidden(user[0].slice(0, user[0].lastIndexOf('@')))}@${user[2]}`; at += user[0].length; continue; }
    }
    if (!/[A-Za-z-]/.test(char)) { output += char; at++; continue; }
    const url = match(URL_TEXT, text, at);
    if (url) { output += address(url[0], nested); at += url[0].length; continue; }
    const token = match(TOKEN, text, at);
    if (token) { output += MASKED_VALUE; at += token[0].length; continue; }
    const name = match(NAME, text, at)?.[0];
    if (!name) { output += char; at++; continue; }
    output += name;
    at += name.length;
    // `-uuser:password`
    if (/^-[uU]\w/.test(name) && text[at] === ':') {
      const password = match(BARE, text, at + 1)?.[0];
      if (password && !password.startsWith('/')) { output += `:${hidden(password)}`; at += 1 + password.length; }
      continue;
    }
    const separator = match(SEPARATOR, text, at)?.[0];
    if (!separator) continue;
    const from = at + separator.length;
    const assigned = /[=:]/.test(separator);
    if (USER_FLAG.test(name)) {
      const value = valueAt(text, from, false);
      if (value && hiddenPassword(value.raw) !== value.raw) { output += separator + text.slice(from, value.end).replace(value.raw, () => hiddenPassword(value.raw)); at = value.end; }
      continue;
    }
    if (!assigned && /^(?:bearer|basic)$/i.test(name)) {
      const value = match(BARE, text, from)?.[0];
      if (value) { output += separator + hidden(value); at = from + value.length; }
      continue;
    }
    if (!isSensitiveName(name) || !assigned && !name.startsWith('-') || match(URL_TEXT, text, from)) continue;
    let value = valueAt(text, from, assigned && separator.includes(':') && HEADER.test(name));
    if (!value || !assigned && ONE_LETTER_FLAG.test(value.raw)) continue;
    output += separator + value.shown;
    at = value.end;
    // `--token --api-key value`: what was hidden may itself be a flag that a value follows.
    while (!assigned && value && value.raw.startsWith('-') && isSensitiveName(value.raw)) {
      const space = match(SEPARATOR, text, at)?.[0];
      value = space ? valueAt(text, at + space.length, false) : null;
      if (value) { output += space + value.shown; at = value.end; }
    }
  }
  return output;
}

/** User information, the values of sensitive parameters and tokens in the path are hidden. */
function address(url: string, nested: boolean): string {
  return url
    .replace(/^(\s*[a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i, (_, scheme: string, user: string) => `${scheme}${hidden(user)}@`)
    .replace(/([?&#;])([^=&#;?]+)=([^&#;]*)/g, (whole, mark: string, name: string, value: string) => {
      if (isSensitiveParameter(name)) return `${mark}${name}=${hidden(value)}`;
      // An address passed along as a parameter may carry its own credentials.
      let inner = value;
      try { inner = decodeURIComponent(value); } catch { /* not encoded */ }
      if (inner === value || !/[=:@]/.test(inner)) return whole;
      return nested || scan(inner, true) !== inner ? `${mark}${name}=${MASKED_VALUE}` : whole;
    })
    .replace(TOKEN_IN_ADDRESS, MASKED_VALUE);
}

/** One argument. When it is wholly `name=value` or `Header: value`, the value may hold spaces and quotes. */
function argument(arg: string): string {
  const pair = /(-{0,2}[A-Za-z][\w.-]*)(?:\s*=\s*|\s*:\s*(?!\/\/|\\))/y;
  let at = 0;
  for (let found = match(pair, arg, 0); found && !userAtHost(arg, at) && !/^-[uU]\w[^=]*:/.test(found[0]); found = match(pair, arg, at)) {
    at += found[0].length;
    const rest = arg.slice(at);
    if (USER_FLAG.test(found[1])) return arg.slice(0, at) + (hiddenPassword(rest) === rest ? scan(rest) : hiddenPassword(rest));
    if (isSensitiveName(found[1])) return arg.slice(0, at) + hidden(rest);
  }
  return arg.slice(0, at) + scan(arg.slice(at));
}

/** Reads the beginning of a long piece and says that there is more, without showing any of it. */
function bounded(text: string, read: (text: string) => string): string {
  if (text.length <= READ_LIMIT) return read(text);
  const start = read(text.slice(0, READ_LIMIT));
  let lead = start.slice(0, LEAD);
  if (start.length > LEAD) {
    // Not in the middle of a word: it could be the beginning of what is to be hidden.
    const end = Math.max(...[' ', '\n', '\t', '"', "'", ',', '&'].map((mark) => lead.lastIndexOf(mark)));
    // Without such a mark only the name is shown: `--data=`, `https:`.
    lead = end > 0 ? lead.slice(0, end + 1) : /^-{0,2}[A-Za-z][\w.-]{0,24}[:=]/.exec(lead)?.[0] ?? '';
    // A line of a key or of encoded data is long and has no spaces.
    const run = lead.search(/[\w+/=-]{25,}/);
    if (run >= 0) lead = lead.slice(0, run);
  }
  return lead.endsWith(MASKED_VALUE) ? lead : lead + MASKED_VALUE;
}

export const maskMcpUrl = (url: string) => bounded(url, (text) => address(text, false));
/** The command field may hold a whole command line. */
export const maskMcpCommand = (command: string) => bounded(command, (text) => scan(text));
/** Arguments for reading, one for one: `--key=value`, `--key value`, assignments, headers and addresses. */
export function maskMcpArgs(args: string[]): string[] {
  // `named`: the argument before says that a credential follows. `cookie`: and it may go on after a `;`.
  let named = false;
  // Named only by a scheme or by the last word of a sentence, not by a flag or a header of its own.
  let loosely = false;
  let cookie = false;
  return args.map((arg, index) => {
    const text = arg.length <= READ_LIMIT ? arg.trim() : '';
    const before = args[index - 1]?.trim() ?? '';
    const secret = named && !ONE_LETTER_FLAG.test(text) && !(loosely && PLAIN_NEXT.test(text));
    const flag = /^--?[A-Za-z][\w.-]*$/.test(text) && isSensitiveName(text);
    // `Authorization:` with its value in the next argument, alone or after `--header=`.
    const header = /(?:^|[\s"'=])([A-Za-z][\w.-]*)\s*:$/.exec(text)?.[1];
    const headerNamed = !!header && isSensitiveName(header);
    // `Bearer` between the name and the value.
    const scheme = !/^--?[A-Za-z]/.test(before) && /^["']?(?:bearer|basic)$/i.test(text) || secret && /^["']?(?:bearer|basic|digest|token)$/i.test(text)
      || /(?:^|[\s"'=])(?:proxy-)?authorization:\s*(?:bearer|basic|digest|token)$/i.test(text);
    cookie = !!header && /^(?:set-)?cookie$/i.test(header) || cookie && secret || /(?:^|[\s"'=])(?:set-)?cookie:.*;$/i.test(text);
    named = flag || headerNamed || scheme || cookie && (headerNamed || text.endsWith(';'));
    loosely = !flag && (scheme || !!header && /\s[A-Za-z][\w.-]*\s*:$/.test(text));
    // Nothing tells a value that starts with `--` from the next flag, so it is hidden.
    if (secret) return hidden(arg);
    if (before.length <= READ_LIMIT && USER_FLAG.test(before) && hiddenPassword(arg) !== arg) return hiddenPassword(arg);
    return bounded(arg, argument);
  });
}

/**
 * Native and proposed entries can have different adapter-specific shapes. Build
 * a read-only copy for comparison, leaving the draft and host tokens untouched.
 */
export function mcpComparisonText(value: unknown): string {
  function display(item: unknown, key: string, depth: number): unknown {
    if (item == null || typeof item === 'boolean') return item;
    if (depth > 48) return MASKED_VALUE;
    if (typeof item === 'string') {
      if (isSecretEntry(key, item)) return MASKED_VALUE;
      return /^(?:url|uri|endpoint)$/i.test(key) ? maskMcpUrl(item) : maskMcpCommand(item);
    }
    if (isSensitiveName(key)) return MASKED_VALUE;
    if (Array.isArray(item)) {
      if (item.every(value => typeof value === 'string')) return maskMcpArgs(item);
      return item.map(value => display(value, '', depth + 1));
    }
    if (typeof item !== 'object') return item;
    const record = item as Record<string, unknown>;
    const field = typeof record.key === 'string' ? record.key : record.name;
    return Object.fromEntries(Object.entries(record).map(([name, value]) => [
      name, display(value, name === 'value' && typeof field === 'string' ? field : name, depth + 1),
    ]));
  }
  return JSON.stringify(display(value, '', 0), null, 2) ?? 'null';
}