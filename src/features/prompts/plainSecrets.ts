import { maskDetectedSecrets } from '../../lib/contextText.ts';

/** Preview only. Keep template parameters and stored secret references intact. */
export function maskPlainSecrets(text: string): { text: string; count: number } {
  return maskDetectedSecrets(text, true);
}

/**
 * How many masked values of two texts differ. The masked texts cannot show such a difference, so a
 * comparison has to say it. Only the number leaves this function, never a value.
 */
export function maskedDifferences(current: string, next: string): number {
  const read = (text: string) => { const values: string[] = []; const { text: shown } = maskDetectedSecrets(text, true, value => values.push(value)); return { shown, values }; };
  const [before, after] = [read(current), read(next)];
  if (before.shown === after.shown && before.values.length === after.values.length) {
    const changed = after.values.filter((value, index) => value !== before.values[index]).length;
    return changed || (current === next ? 0 : 1);
  }
  const left = new Map<string, number>();
  for (const value of before.values) left.set(value, (left.get(value) ?? 0) + 1);
  let added = 0;
  for (const value of after.values) { const count = left.get(value) ?? 0; if (count) left.set(value, count - 1); else added++; }
  return Math.max(added, [...left.values()].reduce((sum, count) => sum + count, 0));
}
