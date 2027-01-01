import type { AcpAccess, AcpAccessKind, AcpDiffChange, AcpEnvVariable, AcpPermissionOption, AcpToolContent, AcpToolKind, AcpToolLocation } from '../../types/acp';
import { buildNumberedDiffRows } from '../../lib/textDiff.ts';
import { commandTitleWithoutVerb } from './acp/acpView.ts';
import { hideSecrets, hideSecretValues, isSecretName, MASK } from './acp/requestSecrets.ts';

/**
 * What a waiting request says, as the agent sent it. It identifies the request and is never
 * shown: `requestPreview` makes the readable form, which takes no part in the identity.
 */
export type RequestSource = {
  kind: 'permission' | 'question' | 'elicitation' | 'access';
  title: string;
  description?: string | null;
  subject?: string | null;
  toolKind?: AcpToolKind;
  locations?: AcpToolLocation[];
  rawInput?: string | null;
  content?: AcpToolContent[];
  options?: AcpPermissionOption[];
  access?: { kind: AcpAccessKind; path: string; detail: string | null; userPath: string | null; environment?: AcpEnvVariable[] };
};

export type PreviewRole = 'title' | 'command' | 'args' | 'file' | 'target' | 'cwd' | 'env' | 'elevated' | 'url' | 'reason'
  | 'question' | 'options' | 'tool' | 'change' | 'content' | 'image' | 'audio' | 'terminal' | 'session' | 'input' | 'other';

export type PreviewField = {
  role: PreviewRole;
  /** The agent's own name of a parameter whose role does not say it. */
  key?: string;
  text: string;
  change?: AcpDiffChange;
  access?: AcpAccessKind;
};

export type RequestPreview = {
  /** Always on screen; a long one is clipped with the count of what is left out. */
  main: PreviewField[];
  /** Named on screen, with the values one click away. */
  more: PreviewField[];
  /** Parameters nobody could read as fields, as written apart from secrets. */
  raw: string | null;
  /** The host, or the agent, sent only a part. */
  incomplete: boolean;
  /** How many values were hidden because they look like secrets. */
  masked: number;
  /** Some characters are invisible or change the reading direction; they are spelled out. */
  marked: boolean;
};

/**
 * Where the host cuts what a request shows without marking it. A text or list that long may go on.
 * `tests/native/request-preview.test.mjs` compares these with the Rust sources. The host marks the
 * other cuts itself: `rawInput` ends with `…`, a text and a diff are sent with `truncated`.
 */
export const HOST_LIMITS = {
  title: 1_000, subject: 500, description: 200_000, path: 4_096, accessDetail: 2_000,
  elicitationMessage: 4_000, mimeType: 100, contentId: 200, toolEntries: 64, accessVariables: 64,
} as const;

/** The host counts characters, not UTF-16 units. */
const reaches = (text: string | null | undefined, limit: number) => !!text && text.length >= limit && Array.from(text).length >= limit;

/** The host may have cut the command of an access or what it adds to the environment, and does not say so. */
export const accessCut = ({ detail, environment = [] }: Pick<AcpAccess, 'detail' | 'environment'>) => environment.length >= HOST_LIMITS.accessVariables
  || [detail, ...environment.flatMap((entry) => [entry.name, entry.value])].some((text) => reaches(text, HOST_LIMITS.accessDetail));

function reachesLimit(source: RequestSource): boolean {
  const { title, subject, description, path, elicitationMessage, mimeType, contentId, toolEntries } = HOST_LIMITS;
  // The paths of an access arrive whole, and its title is such a path.
  if (source.kind === 'access') return !!source.access && accessCut(source.access);
  if (source.kind === 'elicitation') return reaches(source.title, elicitationMessage);
  const { locations = [], content = [] } = source;
  return reaches(source.title, title) || reaches(source.subject, subject) || reaches(source.description, description)
    || locations.length >= toolEntries || content.length >= toolEntries
    || locations.some((entry) => reaches(entry.path, path))
    || content.some((entry) => entry.type === 'diff' ? reaches(entry.path, path) || reaches(entry.oldPath, path)
      : entry.type === 'terminal' ? reaches(entry.terminalId, contentId)
        : entry.type === 'session' ? reaches(entry.sessionId, contentId)
          : entry.type !== 'text' && reaches(entry.mimeType, mimeType));
}

const norm = (key: string) => key.replace(/[\s_-]/g, '').toLowerCase();
const COMMAND = new Set(['command', 'cmd', 'script', 'commandline', 'shellcommand', 'commands']);
const ARGS = new Set(['args', 'argv']);
const FILE = new Set(['filepath', 'path', 'targetfile', 'filename', 'file', 'absolutepath', 'notebookpath', 'paths', 'files']);
const CWD = new Set(['cwd', 'workdir', 'workingdir', 'workingdirectory', 'currentdirectory']);
const ENV = new Set(['env', 'environment', 'envvars', 'environmentvariables']);
const URLS = new Set(['url', 'uri', 'urls']);
const REASON = new Set(['description', 'reason', 'justification', 'explanation']);
const ENVELOPE = new Set(['arguments', 'input', 'params', 'parameters', 'toolinput']);
/** Parameters that widen what a call may do. The words are generic; no tool is named. */
const ELEVATED = /sandbox|escalat|elevat|privileg|sudo|admin|permission|danger|bypass|unsafe|insecure|force|runas|network|approv|trust|noverify|yolo|^(?:user|root|shell|stdin|host)$/;
/** Parameters that hold a call back: here `false` or nothing is what widens it. */
const PROTECTIVE = /verif|validat|check|readonly|confirm|safe|secure|restrict|protect|dryrun|isolat|guard|strict|^ask/;
const BODY = /^(?:(?:old|new)(?:string|text|str)|content|filetext|text|patch|diff|edits|code|sql|query|prompt|body|message)$/;
/** An unnamed short value is shown beside the others, up to this many. */
const SHORT_FIELDS = 4;
const SHORT_VALUE = 80;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const empty = (value: unknown) => value == null || value === '' || value === false;
const guards = (key: string) => ELEVATED.test(norm(key)) || PROTECTIVE.test(norm(key));
/** Whether such a parameter, a directory or an environment stands anywhere inside a value. */
function holdsGuard(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsGuard);
  return isRecord(value) && Object.entries(value).some(([key, entry]) =>
    guards(key) || CWD.has(norm(key)) || ENV.has(norm(key)) || holdsGuard(entry));
}
/** An empty value by its own name, so that it cannot be taken for an ordinary one. */
const literal = (value: unknown) => value === '' ? '""' : String(value);

/**
 * Text that cannot pass for something else: controls, invisible characters and direction marks
 * are spelled out. A line break stays one in a block and is a visible mark in a single line.
 */
export function plainText(text: string, line = false): string {
  // The joiner inside an emoji is the one invisible character that stays.
  const marked = text.replace(/\r\n/g, '\n')
    .replace(/((?<=[\p{Extended_Pictographic}\ufe0f])\u200d(?=\p{Extended_Pictographic}))|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u115f\u1160\u3164\uffa0]|\p{Cf}|(?![ \u3000])\p{Zs}/gu,
      (char, joiner?: string) => joiner ?? `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`);
  return line ? marked.replace(/\n/g, '↵').replace(/\t/g, ' ') : marked;
}

/** The start and the end of a long text, with the number of characters between them. */
export function clipText(text: string): { head: string; hidden: number; tail: string } {
  const lines = text.split('\n');
  if (text.length <= 360 && lines.length <= 6) return { head: text, hidden: 0, tail: '' };
  let head = lines.slice(0, 4).join('\n').slice(0, 240);
  let tail = lines[lines.length - 1].slice(-80);
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1);
  if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1);
  const hidden = text.length - head.length - tail.length;
  return hidden > 0 ? { head, hidden, tail } : { head: text, hidden: 0, tail: '' };
}

/** A command prefix or a change of spacing inside quotes may mean a different action. */
export function repeatsTitle(title: string, value: string): boolean {
  return value === title || value === commandTitleWithoutVerb(title);
}

/** The agent's input as fields a person can read: a JSON object becomes one row per key,
 *  a string value keeps its own line breaks (a SQL query, a shell command), and an MCP
 *  call's `{ server, tool, arguments }` envelope shows only its arguments, since the step
 *  line already names the server and the tool. Anything else stays as written. */
export function rawInputFields(text: string): Array<{ key: string; value: string }> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  let body = parsed;
  if (isRecord(body) && isRecord(body.arguments) && ('tool' in body || 'server' in body)) body = body.arguments;
  if (!isRecord(body)) return null;
  const entries = Object.entries(body);
  if (!entries.length || entries.length > 24) return null;
  return entries.map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value) }));
}

function countKeys(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((sum, entry) => sum + countKeys(entry), 0);
  if (!isRecord(value)) return 0;
  return Object.values(value).reduce<number>((sum, entry) => sum + 1 + countKeys(entry), 0);
}

/** A key written twice reads differently in different parsers, so such an input is not trusted. */
function repeatsKey(raw: string, parsed: unknown): boolean {
  const keys = raw.match(/"(?:[^"\\]|\\.)*"(?:\s*:)?/g)?.filter((token) => token.endsWith(':')).length ?? 0;
  return keys !== countKeys(parsed);
}

type Input = { record: Json } | { text: string } | { broken: string; cut: boolean } | null;

function readInput(raw: string | null | undefined, depth = 0): Input {
  const text = raw?.trim();
  if (!text) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    const cut = text.endsWith('…');
    return cut || /^[[{"]/.test(text) ? { broken: text, cut } : { text };
  }
  if (typeof parsed === 'string') return depth || !/^\s*[[{]/.test(parsed) ? { text: parsed } : readInput(parsed, 1);
  if (!isRecord(parsed)) return parsed == null ? null : { broken: text, cut: false };
  if (repeatsKey(text, parsed)) return { broken: text, cut: false };
  return Object.keys(parsed).length ? { record: parsed } : null;
}

function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/** Nested values as indented lines. A line break inside one is escaped, so it cannot pose as a line. */
function readable(value: unknown, indent = ''): string {
  if (typeof value === 'string') return indent && /[\r\n]/.test(value) ? JSON.stringify(value) : value;
  if (Array.isArray(value)) {
    return value.map((entry) => `${indent}- ${isRecord(entry) || Array.isArray(entry)
      ? readable(entry, indent + '  ').trimStart() : readable(entry, indent + '  ')}`).join('\n') || '[]';
  }
  if (!isRecord(value)) return String(value);
  return Object.entries(value).map(([key, entry]) => `${indent}${plainText(key, true)}: ${isRecord(entry) || Array.isArray(entry)
    ? '\n' + readable(entry, indent + '  ') : readable(entry, indent + '  ')}`).join('\n') || '{}';
}

/** The readable form of a request. Nothing is left out without saying so. */
export function requestPreview(source: RequestSource): RequestPreview {
  const main: PreviewField[] = [];
  const more: PreviewField[] = [];
  let masked = 0;
  let marked = false;
  let incomplete = reachesLimit(source);
  let raw: string | null = null;

  /** Hides values under a secret's name, before they are joined into text. */
  function hide(value: unknown, key = ''): unknown {
    const hidden = hideSecretValues(value, key);
    masked += hidden.count;
    return hidden.value;
  }
  function clean(text: string, line = false, damaged = false): string {
    const safe = hideSecrets(text, damaged);
    masked += safe.count;
    const shown = plainText(safe.text, line);
    if (shown.includes('⟨U+')) marked = true;
    return shown;
  }
  function add(list: PreviewField[], role: PreviewRole, text: string, extra: Partial<PreviewField> = {}) {
    if (!text.trim()) return;
    list.push({ role, ...extra, text: clean(text), ...(extra.key ? { key: clean(extra.key, true) } : {}) });
  }

  /** A list knows where a value begins, also one that starts with a dash. Joined into text nobody can tell. */
  const commandLine = (words: string[]) => (hide(words) as string[]).map((word) => word === MASK ? word : shellWord(word)).join(' ');

  const input = readInput(source.rawInput);
  const contents = source.content ?? [];
  const diffs = contents.filter((entry): entry is Extract<AcpToolContent, { type: 'diff' }> => entry.type === 'diff');
  const commands: string[] = [];
  const paths = new Set<string>();
  const shortFields: PreviewField[] = [];

  function readRecord(record: Json, depth = 0) {
    for (const [key, value] of Object.entries(record)) {
      const name = norm(key);
      if (ENVELOPE.has(name) && isRecord(value) && depth < 2) { readRecord(value, depth + 1); continue; }
      const secret = isSecretName(key);
      const words = Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value as string[] : null;
      // A command in a form of its own is shown as it is, and never folded away behind the title.
      const action = COMMAND.has(name) ? 'command' : ARGS.has(name) ? 'args' : null;
      if (!secret && action && !empty(value) && typeof value !== 'string' && !words) {
        add(main, action, readable(hide(value, key)));
        continue;
      }
      // Shown whatever the value is: `sandbox: false` widens a call as much as `sudo: true`.
      if (guards(key) || holdsGuard(value)) {
        add(main, 'elevated', empty(value) ? literal(value) : readable(hide(value, key)), { key });
        continue;
      }
      if (empty(value)) {
        const role = CWD.has(name) ? 'cwd' : ENV.has(name) ? 'env' : null;
        if (role) add(main, role, literal(value));
        else add(more, 'other', literal(value), { key });
        continue;
      }
      if (!secret && COMMAND.has(name) && (typeof value === 'string' || words)) {
        commands.push(typeof value === 'string' ? value : words!.map(shellWord).join(' '));
        add(main, 'command', typeof value === 'string' ? value : commandLine(words!));
        continue;
      }
      if (!secret && ARGS.has(name) && (typeof value === 'string' || words)) {
        add(main, 'args', typeof value === 'string' ? value : commandLine(words!));
        continue;
      }
      if (!secret && FILE.has(name) && (typeof value === 'string' || words)) {
        for (const path of words ?? [value as string]) {
          paths.add(path);
          add(main, 'file', path);
        }
        continue;
      }
      if (!secret && FILE.has(name) && typeof value === 'object') {
        add(main, 'file', readable(hide(value, key)));
        continue;
      }
      if (ENV.has(name) && isRecord(value)) {
        const lines = Object.entries(hide(value) as Json).map(([variable, entry]) =>
          `${plainText(variable, true)}=${typeof entry === 'string' && !/[\r\n]/.test(entry) ? entry : JSON.stringify(entry)}`);
        add(main, 'env', lines.join('\n'));
        continue;
      }
      const text = readable(hide(value, key));
      if (CWD.has(name)) add(main, 'cwd', text);
      else if (ENV.has(name)) add(main, 'env', text);
      else if (URLS.has(name)) add(main, 'url', text);
      else if (REASON.has(name)) add(main, 'reason', text);
      else if (name === 'server' || name === 'tool' || name === 'toolname') add(main, 'tool', text, { key });
      else if (BODY.test(name)) add(diffs.length ? more : main, 'other', text, { key });
      else if (shortFields.length < SHORT_FIELDS && text.length <= SHORT_VALUE && !text.includes('\n')) add(shortFields, 'other', text, { key });
      else add(more, 'other', text, { key });
    }
  }

  if (source.kind === 'access' && source.access) {
    const { kind, path, detail, userPath, environment } = source.access;
    if (kind === 'execute') {
      if (detail) add(main, 'command', detail);
      add(main, 'cwd', path);
      if (environment?.length) {
        const shown = hide(environment) as AcpEnvVariable[];
        add(main, 'env', shown.map(({ name, value }) => `${plainText(name, true)}=${/[\r\n]/.test(value) ? JSON.stringify(value) : value}`).join('\n'));
      }
    } else {
      add(main, 'file', path, { access: kind });
      if (detail) add(main, 'reason', detail);
    }
    if (userPath && userPath !== path) add(main, 'target', userPath);
  } else if (source.kind === 'question' || source.kind === 'elicitation') {
    const asked = input && 'record' in input && Array.isArray(input.record.questions)
      ? input.record.questions.flatMap((entry) => typeof entry === 'string' ? [entry]
        : isRecord(entry) && typeof entry.question === 'string' ? [entry.question] : [])
      : input && 'record' in input && typeof input.record.question === 'string' ? [input.record.question] : [];
    const texts = [source.title, source.subject, source.description, ...asked].map((text) => text?.trim()).filter((text): text is string => !!text);
    for (const text of new Set(texts)) add(main, 'question', text);
    // An input without a question in it may still be what the user is asked about.
    if (!asked.length && input) {
      if ('record' in input) readRecord(input.record);
      else if ('text' in input) { if (!texts.includes(input.text)) add(main, 'question', input.text); }
      else raw = input.broken;
    }
    if (source.options?.length) add(main, 'options', source.options.map((option) => plainText(option.name, true)).join('\n'));
  } else {
    if (input && 'record' in input) readRecord(input.record);
    else if (input && 'text' in input) {
      if (source.toolKind === 'execute') commands.push(input.text);
      add(main, source.toolKind === 'execute' ? 'command' : 'input', input.text);
    } else if (input) raw = input.broken;

    for (const extra of [source.subject, source.description]) {
      if (extra?.trim() && !commands.includes(extra) && !main.some((field) => field.text === extra)) add(main, 'reason', extra);
    }
    for (const diff of diffs) {
      const rows = diff.isBinary ? null : buildNumberedDiffRows(diff.oldText, diff.newText, { context: 0, lineLimit: 800 });
      const lines = rows?.rows.flatMap((row) => row.kind === 'insert' ? [`+ ${row.text}`] : row.kind === 'delete' ? [`− ${row.text}`] : []) ?? [];
      paths.add(diff.path);
      if (diff.truncated || diff.partial || rows?.tooLarge) incomplete = true;
      add(main, 'change', [
        diff.oldPath && diff.oldPath !== diff.path ? `${diff.oldPath} → ${diff.path}` : diff.path,
        ...(rows ? [`+${rows.added} −${rows.removed}`] : []), ...lines,
      ].join('\n'), { change: diff.change });
    }
    for (const entry of contents) {
      if (entry.type === 'diff') continue;
      if (entry.type !== 'text') {
        // Only named here; the session shows it.
        add(main, entry.type, (entry.type === 'terminal' ? entry.terminalId : entry.type === 'session' ? entry.sessionId : entry.mimeType) || '—');
        continue;
      }
      if (entry.truncated) incomplete = true;
      if (!commands.includes(entry.text.trim())) add(main, 'content', entry.text);
    }
    for (const location of source.locations ?? []) {
      if (paths.has(location.path)) continue;
      paths.add(location.path);
      add(main, 'target', location.line == null ? location.path : `${location.path}:${location.line}`);
    }
    const title = source.title.trim();
    if (title && !commands.some((command) => repeatsTitle(title, command.trim()))) {
      // Without parameters the title is all there is to say what would run.
      const only = source.toolKind === 'execute' && !input;
      const list: PreviewField[] = [];
      add(list, only ? 'command' : 'title', title);
      main.unshift(...list);
    }
  }
  main.push(...shortFields);

  if (raw !== null) {
    if (raw.endsWith('…')) incomplete = true;
    raw = clean(raw, false, true);
  }
  const order: PreviewRole[] = ['title', 'command', 'args', 'elevated', 'cwd', 'env'];
  const rank = (field: PreviewField) => { const at = order.indexOf(field.role); return at < 0 ? order.length : at; };
  main.sort((a, b) => rank(a) - rank(b));
  return { main, more, raw, incomplete, masked, marked };
}

/** The environment of a command that waits for approval, one variable per line, without what looks like a secret. */
export function accessEnvironment(environment: AcpEnvVariable[] | undefined): { text: string; masked: number } | null {
  if (!environment?.length) return null;
  const { main, masked } = requestPreview({ kind: 'access', title: '', access: { kind: 'execute', path: '', detail: null, userPath: null, environment } });
  return { text: main.find((field) => field.role === 'env')?.text ?? '', masked };
}
