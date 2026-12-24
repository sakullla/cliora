import { memo, useEffect, useState } from 'react';
import { formatRemainingCountdown } from '../models/companionModels';

function formatElapsedDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/**
 * Leaf component that owns its own 1s timer so elapsed durations never trigger parent
 * timeline, session-view, or workbench re-renders.
 */
export const LiveDuration = memo(function LiveDuration({
  startedAtMs,
  active = true,
  minShowMs = 0,
  prefix = '',
  className,
}: {
  startedAtMs: number;
  active?: boolean;
  minShowMs?: number;
  prefix?: string;
  className?: string;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return undefined;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active, startedAtMs]);

  const elapsed = Math.max(0, nowMs - startedAtMs);
  if (elapsed < minShowMs) return null;
  return <span className={className}>{prefix}{formatElapsedDuration(elapsed)}</span>;
});

/**
 * Isolated 1s countdown leaf for desktop-only Prompt Secret expiration badges.
 */
export const SecretExpiryCountdown = memo(function SecretExpiryCountdown({
  expiresAt,
  formatLabel,
  className = 'meta-text',
}: {
  expiresAt: number;
  formatLabel: (remaining: string) => string;
  className?: string;
}) {
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    setNowSecs(Math.floor(Date.now() / 1000));
    const id = window.setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  const remaining = formatRemainingCountdown(expiresAt, nowSecs);
  if (!remaining) return null;
  return <span className={className}>{formatLabel(remaining)}</span>;
});
