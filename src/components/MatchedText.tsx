import styles from './MatchedText.module.css';

export function searchWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Match words in any order, across the same labels that are safe to show on the row. */
export function matchesWords(words: readonly string[], ...fields: (string | null | undefined)[]) {
  if (!words.length) return true;
  const text = fields.join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

/** Slicing literal matches also works for long transcripts without allocating one flag per character.
 * Keep offsets in the original string when case folding expands a character such as İ. */
export function literalRuns(text: string, query: string) {
  const needle = query.toLowerCase();
  const lower = text.toLowerCase();
  if (!needle || !lower.includes(needle)) return [{ text, hit: false }];
  const runs: { text: string; hit: boolean }[] = [];
  let original = 0;
  let folded = 0;
  const offset = (at: number) => {
    if (text.length === lower.length) return at;
    while (folded < at && original < text.length) {
      const point = String.fromCodePoint(text.codePointAt(original)!);
      folded += point.toLowerCase().length;
      original += point.length;
    }
    return original;
  };
  let end = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
    const start = offset(at);
    if (end < start) runs.push({ text: text.slice(end, start), hit: false });
    end = offset(at + needle.length);
    if (start < end) runs.push({ text: text.slice(start, end), hit: true });
    // A single matching letter in a large pasted file should not create millions of DOM nodes.
    if (runs.length >= 2048) break;
  }
  if (end < text.length) runs.push({ text: text.slice(end), hit: false });
  return runs;
}

/** Splits a label into plain and matched runs so the reader sees why a row matched. */
export function highlightRuns(label: string, query: string, literal = false): { text: string; hit: boolean }[] {
  if (literal) return literalRuns(label, query.trim());
  const tokens = searchWords(query);
  if (!tokens.length) return [{ text: label, hit: false }];
  const lower = label.toLowerCase();
  const hits = new Array<boolean>(label.length).fill(false);
  // toLowerCase keeps length for the scripts used in labels; skip when casing would change length.
  if (lower.length === label.length) {
    for (const token of tokens) {
      let from = 0;
      while (from < lower.length) {
        const at = lower.indexOf(token, from);
        if (at < 0) break;
        hits.fill(true, at, at + token.length);
        from = at + token.length;
      }
    }
  }
  const runs: { text: string; hit: boolean }[] = [];
  for (let index = 0; index < label.length; index += 1) {
    const last = runs[runs.length - 1];
    if (last && last.hit === hits[index]) last.text += label[index];
    else runs.push({ text: label[index], hit: hits[index] });
  }
  return runs.length ? runs : [{ text: label, hit: false }];
}

export function MatchedText({ text, query, className, literal }: { text: string; query: string; className?: string; literal?: boolean }) {
  if (!query) return <>{text}</>;
  return <>{highlightRuns(text, query, literal).map((run, index) => run.hit ? <mark key={index} className={className ?? styles.hit}>{run.text}</mark> : run.text)}</>;
}
