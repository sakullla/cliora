/**
 * On-demand syntax highlighting adapter for mobile code blocks, diff views, and the
 * read-only workspace source viewer. Reuses desktop `acpHighlight` + `@codemirror/*`
 * lazily and degrades large blocks/files to plain text to keep scrolling smooth.
 */

export type HighlightRun = { text: string; className: string };

export type DiffHighlightPiece = {
  text: string;
  className: string;
  changed: boolean;
};

/** Safe bounds beyond which highlighting degrades to plain text (R3). */
export const HIGHLIGHT_MAX_CHARS = 40_000;
export const HIGHLIGHT_MAX_LINES = 1_500;

const EXT_TO_LANGUAGE: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  rs: 'rust',
  py: 'python',
  pyi: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  toml: 'toml',
  yml: 'yaml',
  yaml: 'yaml',
  go: 'go',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  vue: 'html',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  java: 'java',
  cs: 'csharp',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  dart: 'dart',
  m: 'objectivec',
  mm: 'objectivec',
  php: 'php',
  phtml: 'php',
  swift: 'swift',
  rb: 'ruby',
  diff: 'diff',
  patch: 'diff',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  ini: 'ini',
  conf: 'ini',
  cfg: 'ini',
  properties: 'ini',
  ps1: 'powershell',
  psm1: 'powershell',
  lua: 'lua',
  cmake: 'cmake',
  proto: 'protobuf',
};

/** Infer a canonical highlighter language identifier from a relative or absolute file path. */
export function inferLanguageFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const normalized = filePath.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  const base = (normalized.split('/').pop() ?? '').toLowerCase();
  if (!base) return null;

  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base === 'containerfile') {
    return 'dockerfile';
  }
  if (base === 'cmakelists.txt') return 'cmake';
  if (base === 'makefile' || base === 'gnumakefile') return 'shell';
  if (base === 'cargo.lock') return 'toml';
  if (base === '.gitignore' || base === '.editorconfig' || base === '.npmrc' || base.startsWith('.env')) {
    return 'ini';
  }

  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_LANGUAGE[ext] ?? null;
}

/** Count logical lines in `code` without allocating an array. */
export function countLines(code: string): number {
  if (!code) return 0;
  let lines = 1;
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

/** Returns true when `code` exceeds safe character or line budgets and must stay plain text. */
export function shouldDegradeHighlight(code: string): boolean {
  if (!code) return true;
  if (code.length > HIGHLIGHT_MAX_CHARS) return true;
  return countLines(code) > HIGHLIGHT_MAX_LINES;
}

/** Split flat highlight runs (which may contain embedded newlines) into per-line run arrays. */
export function splitRunsIntoLines(runs: readonly HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    if (!run.text) continue;
    let start = 0;
    let nl = run.text.indexOf('\n');
    while (nl !== -1) {
      if (nl > start) {
        lines[lines.length - 1].push({
          text: run.text.slice(start, nl),
          className: run.className,
        });
      }
      lines.push([]);
      start = nl + 1;
      nl = run.text.indexOf('\n', start);
    }
    if (start < run.text.length) {
      lines[lines.length - 1].push({
        text: run.text.slice(start),
        className: run.className,
      });
    }
  }
  return lines;
}

/** Reconstruct plain text of a highlighted line to verify alignment with diff rows. */
export function runsText(runs: readonly HighlightRun[] | null | undefined): string {
  if (!runs || runs.length === 0) return '';
  let out = '';
  for (const run of runs) out += run.text;
  return out;
}

/**
 * Intersects word-level diff pieces (`row.pieces`) with per-line syntax highlight runs so
 * both word-level `<mark>` accents and `.tok-*` colors render together without offset drift.
 */
export function overlayDiffPieces(
  pieces: readonly { op: string; text: string }[],
  runs: readonly HighlightRun[] | null | undefined,
): DiffHighlightPiece[] {
  if (!runs || runs.length === 0) {
    return pieces.map((piece) => ({
      text: piece.text,
      className: '',
      changed: piece.op !== 'equal',
    }));
  }

  const out: DiffHighlightPiece[] = [];
  let pIdx = 0;
  let pOff = 0;
  let rIdx = 0;
  let rOff = 0;

  while (pIdx < pieces.length) {
    const piece = pieces[pIdx];
    const pRemain = piece.text.length - pOff;
    if (pRemain <= 0) {
      pIdx += 1;
      pOff = 0;
      continue;
    }

    if (rIdx >= runs.length) {
      out.push({
        text: piece.text.slice(pOff),
        className: '',
        changed: piece.op !== 'equal',
      });
      pIdx += 1;
      pOff = 0;
      continue;
    }

    const run = runs[rIdx];
    const rRemain = run.text.length - rOff;
    if (rRemain <= 0) {
      rIdx += 1;
      rOff = 0;
      continue;
    }

    const take = Math.min(pRemain, rRemain);
    const slice = piece.text.slice(pOff, pOff + take);
    const changed = piece.op !== 'equal';
    const last = out[out.length - 1];
    if (last && last.changed === changed && last.className === run.className) {
      last.text += slice;
    } else {
      out.push({ text: slice, className: run.className, changed });
    }

    pOff += take;
    rOff += take;
    if (pOff >= piece.text.length) {
      pIdx += 1;
      pOff = 0;
    }
    if (rOff >= run.text.length) {
      rIdx += 1;
      rOff = 0;
    }
  }

  return out;
}

type AcpHighlightModule = {
  highlight: (code: string, language: string | null) => Promise<HighlightRun[] | null>;
  highlightLanguage: (language: string | null) => string | null;
};

let loaderPromise: Promise<AcpHighlightModule> | null = null;

function loadAcpHighlight(): Promise<AcpHighlightModule> {
  if (!loaderPromise) {
    loaderPromise = import('../../../src/features/sessions/acp/acpHighlight.ts') as Promise<AcpHighlightModule>;
  }
  return loaderPromise;
}

/**
 * Asynchronously highlights `code` for `language` (alias or canonical name).
 * Returns `null` when language is unknown/empty, code exceeds safe bounds, or highlighting fails.
 */
export async function highlightCodeAsync(
  code: string,
  language: string | null | undefined,
): Promise<HighlightRun[] | null> {
  if (!code || !language || shouldDegradeHighlight(code)) return null;
  try {
    const mod = await loadAcpHighlight();
    if (!mod.highlightLanguage(language)) return null;
    return await mod.highlight(code, language);
  } catch {
    return null;
  }
}

/**
 * Asynchronously highlights `code` and splits runs into one array per line.
 * Returns `null` on unknown language, degraded size/line count, or parser failure.
 */
export async function highlightLinesAsync(
  code: string,
  language: string | null | undefined,
): Promise<HighlightRun[][] | null> {
  const runs = await highlightCodeAsync(code, language);
  if (!runs) return null;
  return splitRunsIntoLines(runs);
}
