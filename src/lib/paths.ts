/** Keep native paths canonical internally and show ordinary drive/UNC paths to people. */
export function displayPath(value: string): string {
  return value.startsWith('\\\\?\\UNC\\') ? `\\\\${value.slice(8)}` : value.startsWith('\\\\?\\') ? value.slice(4) : value;
}

/** Keep labels short without splitting a user-visible grapheme. */
export function compactText(value: string, limit: number): string {
  const text = value.trim();
  if (limit < 2) return text ? '…' : '';
  const Segmenter = (Intl as unknown as {
    Segmenter?: new (locales?: string | string[], options?: { granularity?: 'grapheme' }) => { segment(input: string): Iterable<{ segment: string }> };
  }).Segmenter;
  const units = Segmenter
    ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment)
    : Array.from(text);
  return units.length <= limit ? text : `${units.slice(0, limit - 1).join('')}…`;
}

export function shortPath(value: string): string {
  const normal = displayPath(value);
  if (/^https?:\/\//i.test(normal)) return new URL(normal).hostname;
  const parts = normal.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…${normal.includes('\\') ? '\\' : '/'}${parts.slice(-2).join(normal.includes('\\') ? '\\' : '/')}` : normal;
}

/**
 * Keep the name, plus just enough of the parent path to distinguish it. Directories
 * start with two segments, attachments and the recent session list with one.
 */
export function distinctPaths(paths: string[], minimum: 1 | 2 = 2): Map<string, string> {
  const items = [...new Set(paths)].map((path) => {
    const normal = displayPath(path);
    const sep = normal.includes('\\') ? '\\' : '/';
    return { path, normal, sep, parts: normal.split(/[\\/]/).filter(Boolean) };
  });
  // Count suffixes once. Comparing every pair of paths made a repository search
  // repeat the same work on every keystroke, even when all names were distinct.
  const tail = (parts: string[], count: number) => parts.slice(-count).join('/');
  const counts = new Map<string, number>();
  for (const { parts } of items) {
    for (let count = minimum; count <= parts.length; count++) {
      const key = tail(parts, count);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const labels = new Map<string, string>();
  for (const item of items) {
    if (/^https?:\/\//i.test(item.normal)) { labels.set(item.path, shortPath(item.path)); continue; }
    let count = Math.min(minimum, item.parts.length);
    while (count < item.parts.length && counts.get(tail(item.parts, count))! > 1) count += 1;
    const suffix = item.parts.slice(-count).join(item.sep);
    if (count >= item.parts.length) labels.set(item.path, item.normal);
    else labels.set(item.path, count === 1 ? suffix : `…${item.sep}${suffix}`);
  }
  return labels;
}
