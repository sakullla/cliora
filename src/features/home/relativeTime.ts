/** "10 minutes ago" for a millisecond timestamp, in whole minutes, hours or days; `narrow` is for a column of them. */
export function relativeTime(stamp: number, language: string, style: Intl.RelativeTimeFormatStyle = 'long'): string {
  const relative = new Intl.RelativeTimeFormat(language || 'zh-CN', { numeric: 'auto', style });
  const minutes = Math.round((stamp - Date.now()) / 60000);
  const abs = Math.abs(minutes);
  if (abs < 60) return relative.format(minutes, 'minute');
  if (abs < 1440) return relative.format(Math.round(minutes / 60), 'hour');
  return relative.format(Math.round(minutes / 1440), 'day');
}

/** `Project.lastOpened` in milliseconds. Seconds before 2001 are placeholders, not times. */
export function lastOpenedMs(seconds: number | null | undefined): number | null {
  return seconds && seconds >= 1_000_000_000 ? seconds * 1000 : null;
}
