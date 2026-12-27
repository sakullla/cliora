import type { ReactNode } from 'react';
import styles from './SessionSide.module.css';

export type SessionFact = { key: string; label: string; value: ReactNode; wide?: boolean; tone?: 'warning' };

/** What is known about one record: identity, place and time. */
export function SessionFacts({ facts }: { facts: ReadonlyArray<SessionFact | null | undefined | false> }) {
  return (
    <dl className={styles.facts}>
      {facts.map((fact) => fact ? (
        <div key={fact.key} data-wide={fact.wide || undefined} data-tone={fact.tone || undefined}>
          <dt>{fact.label}</dt>
          <dd>{fact.value}</dd>
        </div>
      ) : null)}
    </dl>
  );
}
