import { useEffect, useState } from 'react';
import { MatchedText, matchesWords, searchWords } from '@cliora/components/MatchedText';
import { useMobileI18n } from '../i18n/mobileI18n';
import type { HostProfileSummary } from '../types/companion';
import { SearchField } from './ui';
import styles from './HostSwitcherSheet.module.css';

/** A paired computer may have the same name as another. The fingerprint belongs to its public identity. */
export function useHostFilter(hosts: HostProfileSummary[], open = true) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState('');
  useEffect(() => { if (!open) setQuery(''); }, [open]);
  const words = searchWords(query);
  const counts = new Map<string, number>();
  for (const host of hosts) {
    const name = host.hostName.trim().toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const rows = hosts.filter(host => matchesWords(words, host.hostName, host.hostFingerprint));
  const identity = (host: HostProfileSummary, note: string) => {
    const duplicate = (counts.get(host.hostName.trim().toLowerCase()) ?? 0) > 1;
    const fingerprint = duplicate || !matchesWords(words, host.hostName) ? host.hostFingerprint : '';
    const label = [note, fingerprint].filter(Boolean).join(' · ');
    return {
      title: <MatchedText text={host.hostName} query={query} />,
      wrapTitle: Boolean(duplicate || words.length),
      note: label ? <MatchedText text={label} query={query} /> : undefined,
      wrapNote: Boolean(fingerprint),
    };
  };
  const search = (hosts.length >= 7 || counts.size < hosts.length || Boolean(query)) && (
    <div className={styles.filter}>
      <SearchField label={t('hosts.filter')} value={query} onChange={setQuery} testId="host-filter" />
      {!rows.length && <p role="status">{t('hosts.noMatch')}</p>}
    </div>
  );
  return { rows, identity, search };
}
