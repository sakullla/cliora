/** Earliest plausible millisecond timestamp (2000-01-01T00:00:00Z). Smaller values are placeholders or seconds. */
export const MIN_VALID_TIMESTAMP_MS = 946_684_800_000;

/** Millisecond timestamps must be finite, positive, and no earlier than 2000-01-01T00:00:00Z. */
export function isValidTimestamp(stamp: number | null | undefined): stamp is number {
  return typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0 && stamp >= MIN_VALID_TIMESTAMP_MS;
}

/** "10 minutes ago" for a millisecond timestamp, in whole minutes, hours or days; `narrow` is for a column of them. */
export function relativeTime(stamp: number | null | undefined, language: string, style: Intl.RelativeTimeFormatStyle = 'long'): string {
  if (!isValidTimestamp(stamp)) return '';
  const relative = new Intl.RelativeTimeFormat(language || 'zh-CN', { numeric: 'auto', style });
  const minutes = Math.round((stamp - Date.now()) / 60000);
  const abs = Math.abs(minutes);
  if (abs < 60) return relative.format(minutes, 'minute');
  if (abs < 1440) return relative.format(Math.round(minutes / 60), 'hour');
  return relative.format(Math.round(minutes / 1440), 'day');
}

/** `Project.lastOpened` in milliseconds. Seconds before 2001 are placeholders, not times. */
export function lastOpenedMs(seconds: number | null | undefined): number | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 1_000_000_000 ? seconds * 1000 : null;
}
