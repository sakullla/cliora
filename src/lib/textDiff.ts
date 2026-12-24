/** Line and word diffs for the file comparison. Config files are usually almost
 *  the same, so the edit script stays short. */

export type DiffOp = 'equal' | 'delete' | 'insert';
export type DiffPiece = { op: DiffOp; text: string };
export type DiffLine = { op: DiffOp; text: string; pieces?: DiffPiece[] };
export type DiffRow =
  | { kind: 'skip'; count: number }
  | { kind: DiffOp; text: string; pieces?: DiffPiece[] };
export type NumberedDiffSkipRow = {
  kind: 'skip';
  count: number;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
};
export type NumberedDiffLineRow = {
  kind: DiffOp;
  text: string;
  pieces?: DiffPiece[];
  oldLine: number | null;
  newLine: number | null;
};
export type NumberedDiffRow = NumberedDiffSkipRow | NumberedDiffLineRow;
export type SplitDiffCell = {
  kind: DiffOp;
  text: string;
  pieces?: DiffPiece[];
  line: number | null;
  oldLine: number | null;
  newLine: number | null;
};
export type SplitDiffSkipRow<S extends NumberedDiffSkipRow = NumberedDiffSkipRow> = {
  kind: 'skip';
  skip: S;
  count: number;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
};
export type SplitDiffPairRow = {
  kind: 'pair';
  left: SplitDiffCell | null;
  right: SplitDiffCell | null;
};
export type SplitDiffRow<S extends NumberedDiffSkipRow = NumberedDiffSkipRow> =
  | SplitDiffSkipRow<S>
  | SplitDiffPairRow;
export type FieldChange = { path: string; kind: 'change' | 'add' | 'remove'; before?: string; after?: string };

const CONTEXT = 2;
const CHANGE_LIMIT = 8;

export function splitLines(text: string) {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function diffLineArrays(before: string[], after: string[]): DiffLine[] {
  return markEdits(myers(before, after));
}

export function diffLines(before: string, after: string): DiffLine[] {
  return diffLineArrays(splitLines(before), splitLines(after));
}

/**
 * Strips identical leading and trailing lines in O(N) so large-file edits
 * diff only the changed core (plus optional context lines) instead of
 * running Myers across thousands of untouched lines.
 */
export function trimCommonLines(
  before: readonly string[],
  after: readonly string[],
  context = 0,
): {
  leadingSkipped: number;
  trailingSkipped: number;
  beforeSlice: string[];
  afterSlice: string[];
  same: boolean;
} {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < before.length - prefix
    && suffix < after.length - prefix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (prefix === before.length && prefix === after.length) {
    return { leadingSkipped: before.length, trailingSkipped: 0, beforeSlice: [], afterSlice: [], same: true };
  }
  const lead = Math.max(0, prefix - context);
  const trail = Math.max(0, suffix - context);
  return {
    leadingSkipped: lead,
    trailingSkipped: trail,
    beforeSlice: before.slice(lead, before.length - trail),
    afterSlice: after.slice(lead, after.length - trail),
    same: false,
  };
}

export function compareText(before: string, after: string, format: string) {
  const shown = displayText(before, after, format);
  const lines = diffLines(shown.before, shown.after);
  const found = (format === 'json' || format === 'jsonc' ? jsonChanges(before, after) : null) ?? assignmentChanges(before, after);
  const removed = lines.filter(line => line.op === 'delete').length;
  const added = lines.filter(line => line.op === 'insert').length;
  return {
    rows: diffRows(lines),
    changes: found.slice(0, CHANGE_LIMIT),
    hidden: Math.max(0, found.length - CHANGE_LIMIT),
    removed,
    added,
    same: removed + added === 0,
    whitespaceOnly: removed + added > 0 && normalize(before) === normalize(after),
  };
}

function displayText(before: string, after: string, format: string) {
  if (format !== 'json' && format !== 'jsonc') return { before, after };
  try {
    const left = before.trim() ? `${JSON.stringify(JSON.parse(before), null, 2)}\n` : before;
    const right = after.trim() ? `${JSON.stringify(JSON.parse(after), null, 2)}\n` : after;
    return { before: left, after: right };
  } catch {
    return { before, after };
  }
}

function normalize(text: string) {
  return text.split('\n').map(line => line.trimEnd()).join('\n').trim();
}

export function diffRows(lines: DiffLine[], context = CONTEXT): DiffRow[] {
  if (!lines.length) return [];
  const changed = lines.flatMap((line, index) => line.op === 'equal' ? [] : [index]);
  if (!changed.length) return [];
  const ranges: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(lines.length, index + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  const rows: DiffRow[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) rows.push({ kind: 'skip', count: start - cursor });
    for (let index = start; index < end; index += 1) {
      const line = lines[index];
      rows.push({ kind: line.op, text: line.text, pieces: line.pieces });
    }
    cursor = end;
  }
  if (cursor < lines.length) rows.push({ kind: 'skip', count: lines.length - cursor });
  return rows;
}

function estimateMultisetCounts(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const remaining = new Map<string, number>();
  for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of after) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
      matched += 1;
    }
  }
  return {
    added: Math.max(0, after.length - matched),
    removed: Math.max(0, before.length - matched),
  };
}

export function buildNumberedDiffRows(
  oldText: string | null,
  newText: string,
  options: { context?: number; lineLimit?: number } = {},
): {
  rows: NumberedDiffRow[];
  added: number;
  removed: number;
  tooLarge: boolean;
  beforeLines: string[];
  afterLines: string[];
} {
  const context = options.context ?? CONTEXT;
  const lineLimit = options.lineLimit ?? 4000;
  const after = splitLines(newText);
  if (oldText == null) {
    const rows: NumberedDiffRow[] = after.map((text, index) => ({
      kind: 'insert',
      text,
      oldLine: null,
      newLine: index + 1,
    }));
    return { rows, added: after.length, removed: 0, tooLarge: false, beforeLines: [], afterLines: after };
  }
  const before = splitLines(oldText);
  const trimmed = trimCommonLines(before, after, context);
  if (trimmed.same) {
    return { rows: [], added: 0, removed: 0, tooLarge: false, beforeLines: before, afterLines: after };
  }
  if (trimmed.beforeSlice.length + trimmed.afterSlice.length > lineLimit) {
    const stats = estimateMultisetCounts(trimmed.beforeSlice, trimmed.afterSlice);
    return { rows: [], added: stats.added, removed: stats.removed, tooLarge: true, beforeLines: before, afterLines: after };
  }
  const lines = diffLineArrays(trimmed.beforeSlice, trimmed.afterSlice);
  const rawRows = diffRows(lines, context);
  let oldNo = trimmed.leadingSkipped + 1;
  let newNo = trimmed.leadingSkipped + 1;
  const rows: NumberedDiffRow[] = [];
  const pushSkip = (count: number, oldStart: number, newStart: number) => {
    if (count <= 0) return;
    const oldEnd = oldStart + count - 1;
    const newEnd = newStart + count - 1;
    const previous = rows[rows.length - 1];
    if (previous?.kind === 'skip') {
      previous.count += count;
      previous.oldEnd = oldEnd;
      previous.newEnd = newEnd;
    } else {
      rows.push({ kind: 'skip', count, oldStart, oldEnd, newStart, newEnd });
    }
  };
  if (trimmed.leadingSkipped > 0) {
    pushSkip(trimmed.leadingSkipped, 1, 1);
  }
  for (const row of rawRows) {
    if (row.kind === 'skip') {
      const skipOldStart = oldNo;
      const skipNewStart = newNo;
      oldNo += row.count;
      newNo += row.count;
      pushSkip(row.count, skipOldStart, skipNewStart);
      continue;
    }
    if (row.kind === 'delete') {
      const current = oldNo;
      oldNo += 1;
      rows.push({ ...row, oldLine: current, newLine: null });
      continue;
    }
    if (row.kind === 'insert') {
      const current = newNo;
      newNo += 1;
      rows.push({ ...row, oldLine: null, newLine: current });
      continue;
    }
    const oldCurrent = oldNo;
    const newCurrent = newNo;
    oldNo += 1;
    newNo += 1;
    rows.push({ ...row, oldLine: oldCurrent, newLine: newCurrent });
  }
  if (trimmed.trailingSkipped > 0) {
    pushSkip(trimmed.trailingSkipped, oldNo, newNo);
  }
  return {
    rows,
    added: lines.filter((line) => line.op === 'insert').length,
    removed: lines.filter((line) => line.op === 'delete').length,
    tooLarge: false,
    beforeLines: before,
    afterLines: after,
  };
}

export function expandNumberedSkipRow(
  row: NumberedDiffSkipRow,
  beforeLines: readonly string[],
  options: { expanded: number; position: 'leading' | 'middle' | 'trailing' },
): NumberedDiffRow[] {
  const expanded = Math.max(0, Math.min(row.count, Math.floor(options.expanded)));
  if (expanded === 0) return [row];
  const makeEqual = (offset: number, count: number): NumberedDiffLineRow[] => {
    const out: NumberedDiffLineRow[] = [];
    for (let i = 0; i < count; i += 1) {
      const oldLine = row.oldStart + offset + i;
      const newLine = row.newStart + offset + i;
      out.push({
        kind: 'equal',
        text: beforeLines[oldLine - 1] ?? '',
        oldLine,
        newLine,
      });
    }
    return out;
  };
  if (expanded >= row.count) {
    return makeEqual(0, row.count);
  }
  const remaining = row.count - expanded;
  if (options.position === 'leading') {
    return [
      {
        kind: 'skip',
        count: remaining,
        oldStart: row.oldStart,
        oldEnd: row.oldStart + remaining - 1,
        newStart: row.newStart,
        newEnd: row.newStart + remaining - 1,
      },
      ...makeEqual(remaining, expanded),
    ];
  }
  if (options.position === 'trailing') {
    return [
      ...makeEqual(0, expanded),
      {
        kind: 'skip',
        count: remaining,
        oldStart: row.oldStart + expanded,
        oldEnd: row.oldEnd,
        newStart: row.newStart + expanded,
        newEnd: row.newEnd,
      },
    ];
  }
  const topCount = Math.ceil(expanded / 2);
  const bottomCount = expanded - topCount;
  const out: NumberedDiffRow[] = [
    ...makeEqual(0, topCount),
    {
      kind: 'skip',
      count: remaining,
      oldStart: row.oldStart + topCount,
      oldEnd: row.oldEnd - bottomCount,
      newStart: row.newStart + topCount,
      newEnd: row.newEnd - bottomCount,
    },
  ];
  if (bottomCount > 0) {
    out.push(...makeEqual(row.count - bottomCount, bottomCount));
  }
  return out;
}

/**
 * Converts unified numbered diff rows into side-by-side (Split) paired rows (R3).
 * - `skip` rows span full width and preserve their original skip metadata.
 * - `equal` rows align identically on both sides with oldLine/newLine preserved.
 * - Contiguous runs of `delete` and `insert` rows (whether grouped `delete* insert*`
 *   or interleaved by word-diff pairing) are paired by index into left/right cells,
 *   filling missing slots on either side with `null` while keeping word `pieces` intact.
 */
export function buildSplitDiffRows<S extends NumberedDiffSkipRow = NumberedDiffSkipRow>(
  rows: readonly (S | NumberedDiffLineRow)[],
): SplitDiffRow<S>[] {
  const out: SplitDiffRow<S>[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index];
    if (row.kind === 'skip') {
      out.push({
        kind: 'skip',
        skip: row,
        count: row.count,
        oldStart: row.oldStart,
        oldEnd: row.oldEnd,
        newStart: row.newStart,
        newEnd: row.newEnd,
      });
      index += 1;
      continue;
    }

    if (row.kind === 'equal') {
      out.push({
        kind: 'pair',
        left: {
          kind: 'equal',
          text: row.text,
          pieces: row.pieces,
          line: row.oldLine,
          oldLine: row.oldLine,
          newLine: row.newLine,
        },
        right: {
          kind: 'equal',
          text: row.text,
          pieces: row.pieces,
          line: row.newLine,
          oldLine: row.oldLine,
          newLine: row.newLine,
        },
      });
      index += 1;
      continue;
    }

    const deletes: NumberedDiffLineRow[] = [];
    const inserts: NumberedDiffLineRow[] = [];
    while (index < rows.length) {
      const current = rows[index];
      if (current.kind === 'delete') {
        deletes.push(current);
        index += 1;
      } else if (current.kind === 'insert') {
        inserts.push(current);
        index += 1;
      } else {
        break;
      }
    }

    const count = Math.max(deletes.length, inserts.length);
    for (let pair = 0; pair < count; pair += 1) {
      const del = deletes[pair];
      const ins = inserts[pair];
      out.push({
        kind: 'pair',
        left: del
          ? {
              kind: 'delete',
              text: del.text,
              pieces: del.pieces,
              line: del.oldLine,
              oldLine: del.oldLine,
              newLine: null,
            }
          : null,
        right: ins
          ? {
              kind: 'insert',
              text: ins.text,
              pieces: ins.pieces,
              line: ins.newLine,
              oldLine: null,
              newLine: ins.newLine,
            }
          : null,
      });
    }
  }

  return out;
}

function normalizePatchPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return normalized || 'file';
}

function formatPatchRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}

export function formatUnifiedPatch(
  path: string,
  oldText: string | null,
  newText: string,
  options: { context?: number; oldPath?: string | null } = {},
): string {
  const context = Math.max(0, options.context ?? 3);
  const toPath = normalizePatchPath(path);
  const after = splitLines(newText);

  if (oldText == null) {
    const header = [`--- /dev/null`, `+++ b/${toPath}`];
    if (!after.length) return `${header.join('\n')}\n`;
    return [
      ...header,
      `@@ -0,0 +${formatPatchRange(1, after.length)} @@`,
      ...after.map((line) => `+${line}`),
    ].join('\n') + '\n';
  }

  const fromPath = normalizePatchPath(options.oldPath ?? path);
  const before = splitLines(oldText);
  const trimmed = trimCommonLines(before, after, context);
  if (trimmed.same) return '';

  const header = [`--- a/${fromPath}`, `+++ b/${toPath}`];
  if (trimmed.beforeSlice.length + trimmed.afterSlice.length > 8000) {
    const oldStart = trimmed.beforeSlice.length ? trimmed.leadingSkipped + 1 : trimmed.leadingSkipped;
    const newStart = trimmed.afterSlice.length ? trimmed.leadingSkipped + 1 : trimmed.leadingSkipped;
    return [
      ...header,
      `@@ -${formatPatchRange(oldStart, trimmed.beforeSlice.length)} +${formatPatchRange(newStart, trimmed.afterSlice.length)} @@`,
      ...trimmed.beforeSlice.map((line) => `-${line}`),
      ...trimmed.afterSlice.map((line) => `+${line}`),
    ].join('\n') + '\n';
  }

  const script = diffLineArrays(trimmed.beforeSlice, trimmed.afterSlice);
  const changed: number[] = [];
  for (let i = 0; i < script.length; i += 1) {
    if (script[i].op !== 'equal') changed.push(i);
  }
  if (!changed.length) return '';

  const annotated: Array<{ op: DiffOp; text: string; oldLine: number; newLine: number }> = [];
  let oldCursor = trimmed.leadingSkipped;
  let newCursor = trimmed.leadingSkipped;
  for (const line of script) {
    if (line.op === 'equal') {
      oldCursor += 1;
      newCursor += 1;
      annotated.push({ op: line.op, text: line.text, oldLine: oldCursor, newLine: newCursor });
    } else if (line.op === 'delete') {
      oldCursor += 1;
      annotated.push({ op: line.op, text: line.text, oldLine: oldCursor, newLine: newCursor });
    } else {
      newCursor += 1;
      annotated.push({ op: line.op, text: line.text, oldLine: oldCursor, newLine: newCursor });
    }
  }

  const ranges: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(annotated.length, index + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }

  const out: string[] = [...header];
  for (const [start, end] of ranges) {
    let oldCount = 0;
    let newCount = 0;
    let firstOld = -1;
    let firstNew = -1;
    const body: string[] = [];
    for (let i = start; i < end; i += 1) {
      const entry = annotated[i];
      if (entry.op === 'equal') {
        if (firstOld < 0) firstOld = entry.oldLine;
        if (firstNew < 0) firstNew = entry.newLine;
        oldCount += 1;
        newCount += 1;
        body.push(` ${entry.text}`);
      } else if (entry.op === 'delete') {
        if (firstOld < 0) firstOld = entry.oldLine;
        oldCount += 1;
        body.push(`-${entry.text}`);
      } else {
        if (firstNew < 0) firstNew = entry.newLine;
        newCount += 1;
        body.push(`+${entry.text}`);
      }
    }
    const prevOld = start > 0 ? annotated[start - 1].oldLine : trimmed.leadingSkipped;
    const prevNew = start > 0 ? annotated[start - 1].newLine : trimmed.leadingSkipped;
    const oldStart = oldCount > 0 ? firstOld : prevOld;
    const newStart = newCount > 0 ? firstNew : prevNew;
    out.push(`@@ -${formatPatchRange(oldStart, oldCount)} +${formatPatchRange(newStart, newCount)} @@`);
    out.push(...body);
  }
  return `${out.join('\n')}\n`;
}

function myers(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return b.map(text => ({ op: 'insert', text }));
  if (!m) return a.map(text => ({ op: 'delete', text }));
  const max = n + m;
  const v = new Map<number, number>([[1, 0]]);
  const trace: Array<Map<number, number>> = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0));
      let x = down ? v.get(k + 1) ?? 0 : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v.set(k, x);
      if (x >= n && y >= m) return backtrack(trace, a, b, d);
    }
  }
  return a.map((text): DiffLine => ({ op: 'delete', text })).concat(b.map((text): DiffLine => ({ op: 'insert', text })));
}

function backtrack(trace: Array<Map<number, number>>, a: string[], b: string[], d: number): DiffLine[] {
  let x = a.length;
  let y = b.length;
  const result: DiffLine[] = [];
  for (let depth = d; depth >= 0; depth -= 1) {
    const v = trace[depth];
    const k = x - y;
    const down = k === -depth || (k !== depth && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0));
    const previous = down ? k + 1 : k - 1;
    const previousX = v.get(previous) ?? 0;
    const previousY = previousX - previous;
    while (x > previousX && y > previousY) {
      x -= 1;
      y -= 1;
      result.push({ op: 'equal', text: a[x] });
    }
    if (depth === 0) break;
    if (down) {
      y -= 1;
      result.push({ op: 'insert', text: b[y] });
    } else {
      x -= 1;
      result.push({ op: 'delete', text: a[x] });
    }
  }
  return result.reverse();
}

function markEdits(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let index = 0;
  while (index < lines.length) {
    if (lines[index].op !== 'delete') { out.push(lines[index]); index += 1; continue; }
    let endDelete = index;
    while (endDelete < lines.length && lines[endDelete].op === 'delete') endDelete += 1;
    let endInsert = endDelete;
    while (endInsert < lines.length && lines[endInsert].op === 'insert') endInsert += 1;
    const removed = lines.slice(index, endDelete);
    const added = lines.slice(endDelete, endInsert);
    const pairs = Math.min(removed.length, added.length);
    for (let pair = 0; pair < pairs; pair += 1) {
      const left = wordPieces(removed[pair].text, added[pair].text);
      if (left) {
        out.push({ op: 'delete', text: removed[pair].text, pieces: left.before });
        out.push({ op: 'insert', text: added[pair].text, pieces: left.after });
      } else {
        out.push(removed[pair], added[pair]);
      }
    }
    for (let extra = pairs; extra < removed.length; extra += 1) out.push(removed[extra]);
    for (let extra = pairs; extra < added.length; extra += 1) out.push(added[extra]);
    index = endInsert;
  }
  return out;
}

function wordPieces(before: string, after: string): { before: DiffPiece[]; after: DiffPiece[] } | null {
  const left = tokens(before);
  const right = tokens(after);
  const script = myers(left, right);
  const equal = script.filter(piece => piece.op === 'equal').reduce((sum, piece) => sum + piece.text.length, 0);
  const longest = Math.max(before.length, after.length, 1);
  if (equal / longest < 0.34 && assignment(before)?.key !== assignment(after)?.key) return null;
  return {
    before: script.filter(piece => piece.op !== 'insert'),
    after: script.filter(piece => piece.op !== 'delete'),
  };
}

function tokens(text: string) {
  return text.match(/\s+|"[^"]*"|'[^']*'|[^\s"']+/g) ?? [text];
}

function assignment(line: string) {
  const match = line.match(/^\s*(?:([\w.-]+)|"((?:\\.|[^"])*)")\s*[:=]\s*(.*)$/);
  if (!match) return null;
  return { key: match[1] || match[2], value: match[3].replace(/,\s*$/, '').trim() };
}

function assignmentChanges(before: string, after: string): FieldChange[] {
  const left = fieldsOf(before);
  const right = fieldsOf(after);
  const used = new Set<number>();
  const changes: FieldChange[] = [];
  for (const item of left) {
    const match = right.findIndex((other, index) => !used.has(index) && other.section === item.section && other.key === item.key);
    if (match < 0) changes.push({ path: qualify(item.section, item.key), kind: 'remove', before: clip(item.value) });
    else {
      used.add(match);
      if (item.value !== right[match].value) changes.push({ path: qualify(item.section, item.key), kind: 'change', before: clip(item.value), after: clip(right[match].value) });
    }
  }
  right.forEach((item, index) => {
    if (!used.has(index)) changes.push({ path: qualify(item.section, item.key), kind: 'add', after: clip(item.value) });
  });
  return changes;
}

function fieldsOf(text: string) {
  let section = '';
  const items: Array<{ section: string; key: string; value: string }> = [];
  for (const line of splitLines(text)) {
    const table = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (table) { section = table[1].trim(); continue; }
    const field = assignment(line);
    if (field) items.push({ section, key: field.key, value: field.value });
  }
  return items;
}

function qualify(section: string, key: string) {
  return section ? `${section}.${key}` : key;
}

function jsonChanges(before: string, after: string): FieldChange[] | null {
  const leftText = before.trim();
  const rightText = after.trim();
  if (!leftText && !rightText) return [];
  if ((leftText && !leftText.startsWith('{') && !leftText.startsWith('[')) || (rightText && !rightText.startsWith('{') && !rightText.startsWith('['))) return null;
  try {
    const left = leftText ? JSON.parse(leftText) as unknown : undefined;
    const right = rightText ? JSON.parse(rightText) as unknown : undefined;
    const changes: FieldChange[] = [];
    walk(left, right, '', changes);
    return changes;
  } catch {
    return null;
  }
}

function walk(before: unknown, after: unknown, path: string, out: FieldChange[]) {
  if (same(before, after)) return;
  if (isRecord(before) && isRecord(after)) {
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
      const next = path ? `${path}.${key}` : key;
      if (!Object.prototype.hasOwnProperty.call(before, key)) out.push({ path: next, kind: 'add', after: preview(after[key]) });
      else if (!Object.prototype.hasOwnProperty.call(after, key)) out.push({ path: next, kind: 'remove', before: preview(before[key]) });
      else walk(before[key], after[key], next, out);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const count = Math.max(before.length, after.length);
    for (let index = 0; index < count; index += 1) {
      const next = `${path}[${index}]`;
      if (index >= before.length) out.push({ path: next, kind: 'add', after: preview(after[index]) });
      else if (index >= after.length) out.push({ path: next, kind: 'remove', before: preview(before[index]) });
      else walk(before[index], after[index], next, out);
    }
    return;
  }
  out.push({ path, kind: 'change', before: preview(before), after: preview(after) });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function same(before: unknown, after: unknown) {
  return Object.is(before, after) || JSON.stringify(before) === JSON.stringify(after);
}

function preview(value: unknown) {
  if (typeof value === 'string') return clip(JSON.stringify(value));
  if (value == null) return String(value);
  return clip(JSON.stringify(value));
}

function clip(text: string) {
  return text.length > 96 ? `${text.slice(0, 93)}…` : text;
}
