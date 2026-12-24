import { StreamLanguage, type Language, type StreamParser } from '@codemirror/language';
import { classHighlighter, highlightCode } from '@lezer/highlight';

/**
 * Static highlighting for code blocks in agent replies. Loaded on demand: only a
 * reply that holds a fenced block with one of these languages pays for it. The
 * result is a list of text runs with lezer's stable `tok-*` classes, which the
 * conversation styles with terminal tokens; nothing is evaluated.
 */
type LanguageLoader = () => Promise<Language>;

function streamLoader(load: () => Promise<StreamParser<unknown>>): LanguageLoader {
  return () => load().then((parser) => StreamLanguage.define(parser));
}

function wordMap(list: string): Record<string, true> {
  const out: Record<string, true> = {};
  for (const word of list.split(' ')) {
    if (word) out[word] = true;
  }
  return out;
}

const PHP_KEYWORDS = wordMap(
  'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty '
  + 'enddeclare endfor endforeach endif endswitch endwhile enum eval exit extends final finally fn for foreach function '
  + 'global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print '
  + 'private protected public readonly require require_once return static switch throw trait try unset use var while xor yield',
);
const PHP_TYPES = wordMap('int float string bool array object iterable callable mixed void never self parent');
const PHP_ATOMS = wordMap('true false null TRUE FALSE NULL');

const loaders: Record<string, LanguageLoader> = {
  javascript: streamLoader(() => import('@codemirror/legacy-modes/mode/javascript').then((mode) => mode.javascript)),
  typescript: streamLoader(() => import('@codemirror/legacy-modes/mode/javascript').then((mode) => mode.typescript)),
  json: streamLoader(() => import('@codemirror/legacy-modes/mode/javascript').then((mode) => mode.json)),
  rust: streamLoader(() => import('@codemirror/legacy-modes/mode/rust').then((mode) => mode.rust)),
  python: streamLoader(() => import('@codemirror/legacy-modes/mode/python').then((mode) => mode.python)),
  shell: streamLoader(() => import('@codemirror/legacy-modes/mode/shell').then((mode) => mode.shell)),
  toml: streamLoader(() => import('@codemirror/legacy-modes/mode/toml').then((mode) => mode.toml)),
  yaml: streamLoader(() => import('@codemirror/legacy-modes/mode/yaml').then((mode) => mode.yaml)),
  go: streamLoader(() => import('@codemirror/legacy-modes/mode/go').then((mode) => mode.go)),
  css: streamLoader(() => import('@codemirror/legacy-modes/mode/css').then((mode) => mode.css)),
  html: streamLoader(() => import('@codemirror/legacy-modes/mode/xml').then((mode) => mode.html)),
  sql: streamLoader(() => import('@codemirror/legacy-modes/mode/sql').then((mode) => mode.standardSQL)),
  // Extended language suite (R7)
  c: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.c)),
  cpp: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.cpp)),
  java: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.java)),
  csharp: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.csharp)),
  kotlin: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.kotlin)),
  scala: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.scala)),
  dart: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.dart)),
  objectivec: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.objectiveC)),
  php: streamLoader(() => import('@codemirror/legacy-modes/mode/clike').then((mode) => mode.clike({
    name: 'php',
    keywords: PHP_KEYWORDS,
    types: PHP_TYPES,
    atoms: PHP_ATOMS,
    multiLineStrings: true,
  }))),
  swift: streamLoader(() => import('@codemirror/legacy-modes/mode/swift').then((mode) => mode.swift)),
  ruby: streamLoader(() => import('@codemirror/legacy-modes/mode/ruby').then((mode) => mode.ruby)),
  dockerfile: streamLoader(() => import('@codemirror/legacy-modes/mode/dockerfile').then((mode) => mode.dockerFile)),
  diff: streamLoader(() => import('@codemirror/legacy-modes/mode/diff').then((mode) => mode.diff)),
  markdown: () => import('@codemirror/lang-markdown').then((mode) => mode.markdownLanguage),
  ini: streamLoader(() => import('@codemirror/legacy-modes/mode/properties').then((mode) => mode.properties)),
  powershell: streamLoader(() => import('@codemirror/legacy-modes/mode/powershell').then((mode) => mode.powerShell)),
  lua: streamLoader(() => import('@codemirror/legacy-modes/mode/lua').then((mode) => mode.lua)),
  cmake: streamLoader(() => import('@codemirror/legacy-modes/mode/cmake').then((mode) => mode.cmake)),
  protobuf: streamLoader(() => import('@codemirror/legacy-modes/mode/protobuf').then((mode) => mode.protobuf)),
};

const aliases: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', javascript: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', typescript: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json',
  rs: 'rust', rust: 'rust',
  py: 'python', python: 'python', python3: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', shell: 'shell', console: 'shell', shellsession: 'shell',
  toml: 'toml',
  yml: 'yaml', yaml: 'yaml',
  go: 'go', golang: 'go',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html',
  sql: 'sql',
  c: 'c', h: 'c',
  cpp: 'cpp', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  java: 'java',
  cs: 'csharp', csharp: 'csharp', 'c#': 'csharp',
  kt: 'kotlin', kts: 'kotlin', kotlin: 'kotlin',
  scala: 'scala',
  dart: 'dart',
  objc: 'objectivec', objectivec: 'objectivec', 'objective-c': 'objectivec',
  swift: 'swift',
  rb: 'ruby', ruby: 'ruby',
  php: 'php', phtml: 'php',
  dockerfile: 'dockerfile', docker: 'dockerfile', containerfile: 'dockerfile',
  diff: 'diff', patch: 'diff',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  ini: 'ini', env: 'ini', dotenv: 'ini', properties: 'ini', conf: 'ini', cfg: 'ini', editorconfig: 'ini',
  ps1: 'powershell', pwsh: 'powershell', powershell: 'powershell',
  lua: 'lua',
  cmake: 'cmake',
  proto: 'protobuf', protobuf: 'protobuf',
};

/** Longer blocks stay plain: highlighting is a reading aid, not worth a stall. */
export const HIGHLIGHT_LIMIT = 40_000;

export type HighlightRun = { text: string; className: string };

/** The canonical language a fence names, or null when it stays plain text. */
export function highlightLanguage(language: string | null): string | null {
  if (!language) return null;
  return aliases[language.trim().toLowerCase()] ?? null;
}

const languages = new Map<string, Promise<Language>>();

function languageOf(name: string): Promise<Language> {
  let found = languages.get(name);
  if (!found) {
    found = loaders[name]();
    languages.set(name, found);
  }
  return found;
}

/** Highlighted runs for one block; null when the language is not one of the
 *  supported ones or the block is too long. */
export async function highlight(code: string, language: string | null): Promise<HighlightRun[] | null> {
  const name = highlightLanguage(language);
  if (!name || code.length > HIGHLIGHT_LIMIT) return null;
  const parser = (await languageOf(name)).parser;
  const tree = parser.parse(code);
  const runs: HighlightRun[] = [];
  highlightCode(code, tree, classHighlighter, (text, className) => {
    const last = runs[runs.length - 1];
    if (last && last.className === className) last.text += text;
    else runs.push({ text, className });
  }, () => {
    const last = runs[runs.length - 1];
    if (last && last.className === '') last.text += '\n';
    else runs.push({ text: '\n', className: '' });
  });
  return runs;
}
