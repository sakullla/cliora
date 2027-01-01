import { maskDetectedSecrets } from '../../../lib/contextText.ts';

/**
 * Secrets in what a waiting request says. Values read as fields and text that nobody could parse
 * use the same names, so a damaged input hides what the whole one hides.
 */
export const MASK = '[REDACTED]';

const REFERENCE = /^\{\{cliora-secret:[0-9a-f-]+\}\}$/i;
const SECRET_NAME = /authorization|api[\s_-]?key|access[\s_-]?key|(?:access|refresh|auth|id|session)[\s_-]?token|(?:^|[\s._-])token(?:[_-]?\d+)?$|[a-z]Token$|bearer|secret|passw(?:or)?d|passphrase|(?:^|[\s._-])pwd$|cookie|credential|private[\s_-]?key|密码|口令|密钥/i;
/** A list of variables is often written as `{ name, value }` or `{ key, value }`. */
const NAME_KEY = /^(?:name|key)$/i;
const VALUE_KEY = /^value$/i;
/** Names of options whose value says where a secret is, not what it is. */
const PLACE = /(?:file|path|stdin|name|env)$/i;

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name.replace(/\p{Cf}/gu, ''));
}

/** An option of a command whose next word is the secret itself. */
function isSecretOption(name: string): boolean {
  const option = name.replace(/\p{Cf}/gu, '');
  // `--no-password` only switches something off: what follows is the next argument, which must stay readable.
  return /^(?!--?no-)--?[\w-]+$/i.test(option) && !PLACE.test(option) && isSecretName(option);
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Replaces the values under a secret's name inside a parsed input. */
export function hideSecretValues(value: unknown, name = ''): { value: unknown; count: number } {
  let count = 0;
  function hide(entry: unknown, key: string): unknown {
    if (isSecretName(key) && entry != null && entry !== '' && typeof entry !== 'boolean'
      && !(typeof entry === 'string' && REFERENCE.test(entry.trim()))) {
      count += 1;
      return MASK;
    }
    // In a list of words the value stands behind its option.
    if (Array.isArray(entry)) return entry.map((item, index) => {
      const before: unknown = entry[index - 1];
      // Whatever its shape: a list or an object there holds the value as well.
      return hide(item, typeof before === 'string' && isSecretOption(before) ? before : '');
    });
    if (!isRecord(entry)) return entry;
    const pairs = Object.entries(entry);
    const named = pairs.find(([field, item]) => NAME_KEY.test(field) && typeof item === 'string' && isSecretName(item));
    return Object.fromEntries(pairs.map(([field, item]) => [field, hide(item, named && VALUE_KEY.test(field) ? String(named[1]) : field)]));
  }
  return { value: hide(value, name), count };
}

/** Stands after an escaped line break while the text is searched, so that the next word begins there. */
const BREAK = '\ue000';
const SPACE = /(?:\s|\\+[nrt]\ue000)*/y;
/** A colon, an equals sign, a comma between two quoted words, or the space after an option. */
const SEPARATOR = /[:：=,]|(?<=--[\w-]{1,100})[ \t]/g;
const VALUE_AFTER = /["'`]value\\*["'`]\s*:/i;
const NAMED_SECRET = /["'`](?:name|key)\\*["'`]\s*:\s*\\*["'`]([^"'`\\]+)/gi;

function skip(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from;
  return pattern.exec(text) ? pattern.lastIndex : from;
}

/** The place after the quote that closes the one at `quote`, or -1 when the text ends before. */
function closingQuote(text: string, quote: number, escapes: number): number {
  for (let at = text.indexOf(text[quote], quote + 1); at >= 0; at = text.indexOf(text[quote], at + 1)) {
    let run = 0;
    while (at - run - 1 > quote && text[at - run - 1] === '\\') run += 1;
    // Inside a string of a string every quote carries its own escapes.
    if (run < escapes || (run - escapes) % (2 * (escapes + 1)) === 0) return at + 1;
  }
  return -1;
}

/** The place after a list or an object, or the end of the text when it was cut inside. */
function closingBracket(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const char = text[at];
    if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') { depth -= 1; if (!depth) return at + 1; }
    else if (char === '"' || char === "'") {
      let escapes = 0;
      while (text[at - escapes - 1] === '\\') escapes += 1;
      const end = closingQuote(text, at, escapes);
      if (end < 0) return text.length;
      at = end - 1;
    }
  }
  return text.length;
}

function hideNamedValues(text: string, damaged: boolean): { text: string; count: number } {
  const listed = VALUE_AFTER.test(text) && [...text.matchAll(NAMED_SECRET)].some((match) => isSecretName(match[1]));
  let out = '';
  let done = 0;
  let count = 0;
  SEPARATOR.lastIndex = 0;
  for (let match = SEPARATOR.exec(text); match; match = SEPARATOR.exec(text)) {
    const separator = match[0];
    let end = match.index;
    while (end > done && /\s/.test(text[end - 1])) end -= 1;
    const quote = /["'`]/.test(text[end - 1] ?? '') ? text[end - 1] : '';
    let name: string;
    if (quote) {
      let close = end - 1;
      while (close > 0 && text[close - 1] === '\\') close -= 1;
      name = close > 0 ? text.slice(text.lastIndexOf(quote, close - 1) + 1, close) : '';
    } else {
      name = /[\p{L}\p{N}\p{Cf}_.$-]+$/u.exec(text.slice(Math.max(done, end - 200), end))?.[0] ?? '';
      const before = text[end - name.length - 1];
      // `/run/secret:/data` is a path, `{{cliora-secret:…}}` a reference.
      if (separator === ':' && (before === '/' || (before === '{' && /^cliora-secret$/i.test(name)))) continue;
    }
    const option = separator === ',' || separator === ' ' || separator === '\t';
    if (option && !(isSecretOption(name) && (separator !== ',' || quote))) continue;
    // A stray quote or escape inside a name must not hide what the name is.
    const around = damaged && separator === ':' ? /[^,{[:=\r\n]*$/.exec(text.slice(Math.max(done, end - 200), end))![0].replace(/[\s"'`\\]+$/, '') : '';
    if (!isSecretName(name) && !isSecretName(around) && !(listed && quote && VALUE_KEY.test(name))) continue;

    let start = skip(/[:=>]*/y, text, match.index + 1);
    start = quote || option ? skip(SPACE, text, start) : skip(/[ \t]*/y, text, start);
    if (start >= text.length) break;
    const escapes = skip(/\\*/y, text, start) - start;
    const opening = text[start + escapes];
    let stop: number;
    let shown = MASK;
    if (opening && /["'`]/.test(opening)) {
      const close = closingQuote(text, start + escapes, escapes);
      const inner = text.slice(start + escapes + 1, close < 0 ? text.length : close - 1 - escapes);
      stop = close < 0 ? text.length : close;
      const tail = close < 0 ? '' : text.slice(close - 1 - escapes, close);
      shown = text.slice(start, start + escapes + 1) + MASK + tail;
      const whole = !quote || separator === ',' || /^(?:\s|\\+[nrt]\ue000)*(?:[,}\]]|…?$)/.test(text.slice(stop, stop + 200));
      if (!whole) {
        // What follows is no JSON, so nobody can say where this value ends.
        stop = text.length;
        shown = text.slice(start, start + escapes + 1) + MASK;
      } else if (!inner || inner === MASK || REFERENCE.test(inner.trim())) continue;
      if (!quote) stop = skip(/[^\s;&|"'`<>\\)}\],]*/y, text, stop);
    } else if (separator === ',' && !/[[{\d]/.test(opening)) continue;
    else if ((quote || (damaged && separator !== '=')) && (opening === '[' || opening === '{') && !text.startsWith(MASK, start) && !text.startsWith('{{', start)) {
      stop = closingBracket(text, start);
      if (!/^(?:\s|\\+[nrt]\ue000)*(?:[,}\]]|…?$)/.test(text.slice(stop, stop + 200))) stop = text.length;
    } else {
      if (option && /[-<>|&;]/.test(opening)) continue;
      const header = /authorization|cookie/i.test(name) && separator !== '=';
      stop = quote ? skip(/[^,}\]\r\n]*/y, text, start)
        : header ? skip(/[^\r\n"'`\ue000]*/y, text, start)
          : damaged && separator !== '=' && !option ? skip(/[^,}\]\r\n"'`]*/y, text, start)
            : separator === '=' || option ? skip(/(?:\\ |[^\s;&|"'`<>])*/y, text, start)
              : skip(/[^\s,;&"'`]*/y, text, start);
      if (/["'`]/.test(text[stop] ?? '')) while (stop > start && text[stop - 1] === '\\') stop -= 1;
      const bare = text.slice(start, stop).trim();
      if (!bare || bare.startsWith(MASK) || REFERENCE.test(bare) || /^(?:true|false|null)$/.test(bare)) continue;
    }
    out += text.slice(done, start) + shown;
    done = stop;
    count += 1;
    SEPARATOR.lastIndex = stop;
  }
  return { text: out + text.slice(done), count };
}

/**
 * A text without the values that look like secrets. `damaged` is an input that could not be read:
 * there a value ends only where that is certain, and the rest is hidden otherwise.
 */
export function hideSecrets(text: string, damaged = false): { text: string; count: number } {
  const ready = damaged
    ? text.replace(/\\u00([2-7][0-9a-f])/gi, (all, code: string) => {
      const char = String.fromCharCode(parseInt(code, 16));
      return /[\w-]/.test(char) ? char : all;
    }).replace(/\\[nrt]/g, (all) => all + BREAK)
    : text;
  const named = hideNamedValues(ready, damaged);
  const rest = maskDetectedSecrets(named.text);
  return { text: damaged ? rest.text.replace(/(\\[nrt])\ue000/g, '$1') : rest.text, count: named.count + rest.count };
}
