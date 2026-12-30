/** Text as a quotation of the draft. The indentation of every line stays, blank lines around the text go. */
export function quoteText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd().split('\n');
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`;
}

/**
 * Rows in which text is selected stay as they are shown, so that the selection is not lost: they keep their content,
 * and one that is gone meanwhile (a reply that became a step) keeps its place until the selection ends.
 */
export function holdRows<T>(shown: readonly T[], next: readonly T[], keys: readonly string[], keyOf: (row: T) => string): T[] {
  const held = new Map(shown.filter((row) => keys.includes(keyOf(row))).map((row) => [keyOf(row), row]));
  const rows = next.map((row) => {
    const key = keyOf(row);
    const kept = held.get(key);
    held.delete(key);
    return kept ?? row;
  });
  for (const row of held.values()) {
    let at = 0;
    for (let i = shown.indexOf(row) - 1; i >= 0; i -= 1) {
      const before = rows.findIndex((item) => keyOf(item) === keyOf(shown[i]));
      if (before >= 0) {
        at = before + 1;
        break;
      }
    }
    rows.splice(at, 0, row);
  }
  return rows;
}
