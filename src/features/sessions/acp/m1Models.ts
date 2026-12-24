import type { HighlightRun } from './acpHighlight';

/** Parse an assistant reply into commit title (first non-empty line) + body. */
export function parseAgentCommitReply(reply: string): { title: string; body: string } | null {
  const cleaned = reply
    .replace(/^```[a-zA-Z0-9_-]*\s*\n?/gm, '')
    .replace(/\n?```$/gm, '')
    .trim();
  if (!cleaned) return null;
  const lines = cleaned.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstIdx < 0) return null;
  const title = lines[firstIdx].trim().replace(/^[-*#>\s]+/, '').trim();
  const body = lines.slice(firstIdx + 1).join('\n').trim();
  return title ? { title, body } : null;
}

/** Format a workspace file + 1-based line range reference for the ACP composer. */
export function formatLineReference(relativePath: string, startLine: number, endLine?: number | null): string {
  const cleanPath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const a = Math.max(1, Math.floor(startLine));
  const b = endLine != null ? Math.max(1, Math.floor(endLine)) : a;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return lo === hi ? `@${cleanPath}:L${lo}` : `@${cleanPath}:L${lo}-L${hi}`;
}

/** Split flat Lezer highlight runs containing newlines into one array of runs per source line. */
export function splitRunsByLine(runs: readonly HighlightRun[]): HighlightRun[][] {
  const lines: HighlightRun[][] = [[]];
  for (const run of runs) {
    if (!run.text.includes('\n')) {
      lines[lines.length - 1].push(run);
      continue;
    }
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].length > 0) {
        lines[lines.length - 1].push({ text: parts[i], className: run.className });
      }
      if (i < parts.length - 1) {
        lines.push([]);
      }
    }
  }
  return lines;
}

export type WorkbenchPaletteCategory = 'all' | 'sessions' | 'projects' | 'history' | 'actions';

export type WorkbenchPaletteScoreInput = {
  id: string;
  category: Exclude<WorkbenchPaletteCategory, 'all'>;
  label: string;
  subtitle?: string;
  keywords?: string;
  hostLabel?: string;
  badge?: string;
  priority?: number;
};

/**
 * Determines whether a keydown event should trigger the workbench command palette,
 * respecting modal dialog stacking and PTY terminal control-key boundaries.
 */
export function shouldOpenWorkbenchPalette(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat'>,
  options: { mac: boolean; terminalFocused: boolean; modalOpen: boolean },
): boolean {
  if (event.repeat || options.modalOpen || event.altKey) return false;
  const isK = event.key.toLowerCase() === 'k' || event.code === 'KeyK';
  if (!isK) return false;
  if (options.mac) {
    return event.metaKey && !event.ctrlKey && !event.shiftKey;
  }
  if (!event.ctrlKey || event.metaKey) return false;
  if (options.terminalFocused) {
    return event.shiftKey;
  }
  return !event.shiftKey;
}

function subsequenceScore(text: string, needle: string): number {
  if (!needle || needle.length > text.length) return 0;
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni];
    let found = -1;
    for (; ti < text.length; ti += 1) {
      if (text[ti] === ch) {
        found = ti;
        break;
      }
    }
    if (found < 0) return 0;
    const isBoundary = found === 0 || /[\s/_.:-]/.test(text[found - 1]);
    score += 2 + (isBoundary ? 4 : 0) + (streak > 0 ? 3 : 0);
    streak = found === ti ? streak + 1 : 0;
    ti = found + 1;
  }
  return score;
}

export function scoreWorkbenchPaletteItem(item: WorkbenchPaletteScoreInput, rawQuery: string): number {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return 1 + (item.priority ?? 0);

  const label = item.label.toLowerCase();
  const subtitle = (item.subtitle ?? '').toLowerCase();
  const host = (item.hostLabel ?? '').toLowerCase();
  const keywords = (item.keywords ?? '').toLowerCase();
  const badge = (item.badge ?? '').toLowerCase();
  const boost = item.priority ?? 0;

  if (label === needle) return 200 + boost;
  if (label.startsWith(needle)) return 160 + boost;
  if (label.includes(needle)) return 120 + boost;
  if (host.includes(needle) && needle.length >= 2) return 95 + boost;
  if (subtitle.includes(needle) || keywords.includes(needle) || badge.includes(needle)) return 85 + boost;

  const haystack = `${label} ${subtitle} ${host} ${keywords} ${badge}`;
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((tok) => haystack.includes(tok))) {
    const labelHits = tokens.filter((tok) => label.includes(tok)).length;
    return 75 + labelHits * 12 + boost;
  }

  const fuzzyLabel = subsequenceScore(label, needle);
  if (fuzzyLabel > 0) return 40 + fuzzyLabel + boost;

  const fuzzyAll = subsequenceScore(haystack, needle);
  if (fuzzyAll > 0) return 20 + Math.min(fuzzyAll, 30) + boost;

  return 0;
}

export function filterWorkbenchPaletteItems<T extends WorkbenchPaletteScoreInput>(
  items: readonly T[],
  query: string,
  category: WorkbenchPaletteCategory = 'all',
): T[] {
  const scoped = category === 'all' ? items : items.filter((item) => item.category === category);
  const needle = query.trim();
  if (!needle) {
    return [...scoped].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }
  return scoped
    .map((item, idx) => ({ item, idx, score: scoreWorkbenchPaletteItem(item, needle) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((entry) => entry.item);
}
