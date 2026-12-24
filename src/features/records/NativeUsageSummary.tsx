import { useTranslation } from 'react-i18next';
import type { UsageTotals } from '../../types/history';
import { Icon } from '../../components/Icon';
import { formatNativeValue, nativeUnitLabel } from './usageFormat';
import styles from './NativeUsageSummary.module.css';

/** Registry-independent native units; no token conversion or balance inference. One quiet line,
 *  with the per-unit values, billing flags and original values behind a disclosure. */
export function NativeUsageSummary({ totals }: { totals: UsageTotals }) {
  const { t } = useTranslation();
  const units = totals.nativeUsage ?? [];
  const unknown = totals.unknownTokenRecords ?? 0;
  const cost = totals.nativeCostUsd;
  const costText = cost != null ? t('records.native.costUsd', { value: formatNativeValue(cost) }) : '';
  const costNote = cost != null && <p className={styles.note} title={costText}>{costText}</p>;
  if (!units.length && !unknown) return costNote || null;
  const lead = unknown ? t('records.native.unknownTokens', { count: unknown }) : t('records.native.extra');
  if (!units.length) return <>{costNote}<p className={styles.note}><Icon name="info" size={14} /><span title={lead}>{lead}</span></p></>;
  return <>{costNote}<section className={styles.note} aria-label={t('records.native.title')}>
    <details>
      <summary><Icon name="info" size={14} /><span title={lead}>{lead}</span><small>{t('records.native.more', { count: units.length })}</small></summary>
      <ul>{units.map((usage) => {
        const unitLabel = nativeUnitLabel(usage.unit);
        const billingDetail = `${t(`records.native.${usage.billable === true ? 'billable' : usage.billable === false ? 'unbilled' : 'unknownBilling'}`)} · ${t('records.native.original', { value: usage.originalValue === null ? t('records.native.unknown') : formatNativeValue(usage.originalValue) })}${usage.unknownOriginalRecords > 0 ? ` · ${t('records.native.unknownOriginal', { count: usage.unknownOriginalRecords })}` : ''}`;
        return <li key={`${usage.unit}:${usage.billable}`}>
          <b>{formatNativeValue(usage.value)}</b>{' '}<span title={unitLabel}>{unitLabel}</span>
          <small title={billingDetail}>{billingDetail}</small>
        </li>;
      })}</ul>
      <p>{t('records.native.hint')}</p>
    </details>
  </section></>;
}
