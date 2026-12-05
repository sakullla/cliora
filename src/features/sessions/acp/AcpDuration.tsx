import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { rememberStep } from './acpStepMemory';
import styles from './acp.module.css';

const listeners = new Set<() => void>();
let interval: number | undefined;

/** Only mounted, running indicators subscribe. A tick repaints the label alone. */
export function useAcpSecond(enabled: boolean) {
  const [, setNow] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const tick = () => setNow(Date.now());
    listeners.add(tick);
    interval ??= window.setInterval(() => {
      for (const notify of listeners) notify();
    }, 1000);
    return () => {
      listeners.delete(tick);
      if (!listeners.size) {
        window.clearInterval(interval);
        interval = undefined;
      }
    };
  }, [enabled]);
}

function stepTime(seconds: number, running: boolean): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (running) return `${hours}h ${remMinutes}m ${rest}s`;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export const AcpDuration = memo(function AcpDuration({ sessionId, id, running, kind }: {
  sessionId: string;
  id: string;
  running: boolean;
  kind: 'process' | 'step' | 'card';
}) {
  const { t } = useTranslation();
  useAcpSecond(running);
  const took = rememberStep(`${sessionId}:${id}`, running ? 'in_progress' : 'completed', Date.now());
  if (took == null || (kind !== 'step' && took < 1000)) return null;
  const seconds = Math.max(0, Math.round(took / 1000));
  const time = stepTime(seconds, running);
  if (kind === 'process') return <>{' · '}<span className={styles.processDuration} data-acp-process-time="">{time}</span></>;
  if (kind === 'card') return <span className={styles.stepTime} data-acp-step-time="">{time}</span>;
  return <span className={styles.stepTime} data-acp-took={seconds} title={t('sessions.acpStepTook', { time })}>{time}</span>;
});
