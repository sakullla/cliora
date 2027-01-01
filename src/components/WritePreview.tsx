import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { maskedDifferences, maskPlainSecrets } from '../features/prompts/plainSecrets';
import { ConflictCompare } from './configuration/ConflictCompare';
import { StatusBanner } from './StatusBanner';
import styles from './WritePreview.module.css';

/**
 * What a confirmation is about to write: the whole text of a new file, or its differences from the file
 * that is there. Values that look like credentials are masked on screen; the written text is not changed.
 */
export function WritePreview({ title, current, next, changedAgain = false, note }: {
  title: string;
  /** The text at the destination, or null when the write creates it. */
  current: string | null;
  next: string;
  /** The destination changed after an earlier comparison was confirmed. */
  changedAgain?: boolean;
  /** Says what a write without a comparison does, when it does not simply create a file. */
  note?: string;
}) {
  const { t } = useTranslation();
  const shown = useMemo(() => ({ current: current === null ? null : maskPlainSecrets(current), next: maskPlainSecrets(next) }), [current, next]);
  const hidden = useMemo(() => current === null ? 0 : maskedDifferences(current, next), [current, next]);
  const sameOnScreen = hidden > 0 && shown.current?.text === shown.next.text;
  const masked = shown.next.count + (shown.current?.count ?? 0);
  return <div className={styles.preview} data-write-preview={current === null ? 'new' : 'replace'}>
    {changedAgain && <StatusBanner tone="warning">{t('common.flow.changedAgain')}</StatusBanner>}
    {masked > 0 && <p className={styles.note} role="status">{t('common.flow.masked', { count: masked })}</p>}
    {hidden > 0 && <StatusBanner tone="warning"><span data-write-hidden="">{t('common.flow.maskedChanged', { count: hidden })}</span></StatusBanner>}
    {shown.current !== null
      ? <ConflictCompare title={title} labels={sameOnScreen ? { current: t('common.conflict.current'), next: t('common.conflict.next'), same: t('common.flow.maskedSame') } : undefined} currentContent={shown.current.text} nextContent={shown.next.text} format="markdown" actions={false} onUseNext={() => undefined} onKeepCurrent={() => undefined} />
      : <figure className={styles.text}><figcaption><strong>{title}</strong> <span>{note ?? t('common.flow.newFile')}</span></figcaption><pre tabIndex={0}>{shown.next.text}</pre></figure>}
  </div>;
}
