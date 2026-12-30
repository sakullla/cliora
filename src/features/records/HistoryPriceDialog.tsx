import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { toolOptions } from '../../components/ToolIcon';
import { Button } from '../../components/ui';
import { failureReason } from '../../lib/feedback';
import { native } from '../../lib/native';
import { saveShortcutHint } from '../../lib/shortcut';
import type { HistoryPrice, UsageReport } from '../../types/history';
import type { AdapterDescriptor } from '../../types/native';
import { exactMoney, formatMoney, formatTokens, knownTokens } from './usageFormat';
import styles from './HistoryPriceDialog.module.css';

const rates = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const validRate = (value: string) => value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1_000_000;
type Rate = typeof rates[number];
type Draft = Record<Rate | 'currency' | 'source', string>;
type Field = keyof Draft | 'tool' | 'model';
type Issue = { field?: Field; message: string };
export type PriceTarget = { toolId: string; model: string };

function valuesOf(price: HistoryPrice | undefined, currency: string): Draft {
  return price ? {
    currency: price.currency, source: price.source, input: String(price.inputPerMillion), output: String(price.outputPerMillion),
    cacheRead: String(price.cacheReadPerMillion), cacheWrite: String(price.cacheWritePerMillion),
  } : { currency, source: '', input: '', output: '', cacheRead: '', cacheWrite: '' };
}

export function HistoryPriceDialog({ initial, tools, prices, report, onSaved, onClose }: {
  initial: PriceTarget; tools: AdapterDescriptor[]; prices: HistoryPrice[]; report: UsageReport | null;
  onSaved: (price: HistoryPrice) => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  const [toolId, setToolId] = useState(initial.toolId || (tools.length === 1 ? tools[0].id : ''));
  const [model, setModel] = useState(initial.model);
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const [issue, setIssue] = useState<Issue | null>(null);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const modelListId = useId();
  const errorId = useId();
  const name = model.trim();
  const key = JSON.stringify([toolId, name]);
  const target = !!toolId && !!name;
  const saved = prices.find(item => item.toolId === toolId && item.model === name);
  // A change of tool or model must never silently reuse another price. Drafts last only
  // until this sheet closes. The selected pair alone is written when Save is pressed.
  const draft = drafts.get(key) ?? valuesOf(saved, report?.currency ?? 'USD');
  const suggested = report?.byModel.filter(row => row.toolId === toolId && row.model) ?? [];
  const models = new Set([
    ...suggested.map(row => row.model!),
    ...prices.filter(item => item.toolId === toolId).map(item => item.model),
    ...(report?.models ?? []),
  ]);
  const needsPrice = report?.byModel.filter(row => row.toolId && row.model && !row.priced && knownTokens(row.totals)
    && (!toolId || row.toolId === toolId) && tools.some(tool => tool.id === row.toolId)) ?? [];
  const currency = draft.currency.trim().toUpperCase();
  const validCurrency = /^[A-Z]{3}$/.test(currency);
  const totals = suggested.find(row => row.model === name)?.totals;
  const estimate = totals && !totals.unknownTokenRecords && totals.nativeCostUsd == null && totals.total > 0
    && validCurrency && rates.every(rate => validRate(draft[rate]))
    ? rates.reduce((sum, rate) => sum + Number(draft[rate]) * totals[rate], 0) / 1_000_000 : null;

  function edit(field: keyof Draft, value: string) {
    setIssue(null);
    setDrafts(previous => new Map(previous).set(key, { ...draft, [field]: value }));
  }
  function invalid(field: Field, message: string) {
    setIssue({ field, message });
    const control = root.current?.querySelector<HTMLElement>(`[data-price-field="${field}"] :is(input, button)`);
    control?.focus();
    control?.scrollIntoView({ block: 'nearest' });
  }
  function feedback(field: Field) {
    return issue?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
  }
  async function save() {
    if (pending.current) return;
    if (!toolId || !name) return invalid(toolId ? 'model' : 'tool', t('records.usage.pricePickFirst'));
    // The native store limits UTF-8 bytes, including for a manually entered model or source.
    const encoder = new TextEncoder();
    if (encoder.encode(name).length > 200) return invalid('model', t('records.usage.priceModelLong'));
    if (!validCurrency) return invalid('currency', t('records.usage.priceCurrencyInvalid'));
    for (const rate of rates) {
      if (!validRate(draft[rate])) return invalid(rate, t(draft[rate] ? 'records.usage.priceInvalid' : 'records.usage.priceFillAll'));
    }
    const source = draft.source.trim() || t('records.usage.sourceManual');
    if (encoder.encode(source).length > 500) return invalid('source', t('records.usage.priceSourceLong'));
    pending.current = true;
    setSaving(true);
    setIssue(null);
    try {
      const price = await native.saveHistoryPrice({
        toolId, model: name, currency, source, updatedAt: 0,
        inputPerMillion: Number(draft.input), outputPerMillion: Number(draft.output),
        cacheReadPerMillion: Number(draft.cacheRead), cacheWritePerMillion: Number(draft.cacheWrite),
      });
      onSaved(price);
    } catch (error) {
      setIssue({ message: failureReason(error, t('records.usage.priceSaveFailed')) });
      setSaving(false);
      pending.current = false;
    }
  }

  return <GuideDialog open title={t('records.usage.priceSettings')} hint={t('records.usage.priceHint')}
    closeDisabled={saving} onClose={onClose} footer={<>
      {issue && <p id={errorId} className={styles.error} role="alert">{issue.message}</p>}
      <Button disabled={saving} onClick={onClose}>{t('common.dialog.cancel')}</Button>
      <Button variant="primary" data-dialog-save loading={saving} disabled={saving}
        title={saveShortcutHint()} onClick={() => void save()}>{t('records.usage.savePrice')}</Button>
    </>}>
    <div ref={root} className={styles.form}>
      <div className={styles.identity}>
        <label data-price-field="tool">{t('records.usage.priceTool')}
          <FilterSelect label={t('records.usage.priceToolFilter')} value={toolId} disabled={saving}
            options={[{ value: '', label: t('home.launcher.pickTool') }, ...toolOptions(tools)]}
            searchLabel={t('home.launcher.searchTool')} onChange={next => { setIssue(null); setToolId(next); }} />
        </label>
        <label data-price-field="model">{t('records.usage.priceModel')}
          <input aria-label={t('records.usage.priceModelAria')} list={modelListId} value={model} disabled={saving}
            autoComplete="off" placeholder={t('records.usage.modelHint')} {...feedback('model')}
            onChange={event => { setIssue(null); setModel(event.target.value); }} />
          <datalist id={modelListId}>{[...models].map(value => <option key={value} value={value} />)}</datalist>
        </label>
      </div>
      {!target && needsPrice.length > 0 && <div className={styles.suggestions}>
        <span>{t('records.usage.unpricedHere')}</span>
        {needsPrice.slice(0, 4).map(row => <Button key={row.key} variant="ghost" size="sm" title={row.model!}
          onClick={() => { setToolId(row.toolId!); setModel(row.model!); setIssue(null); }}>
          <span>{tools.find(tool => tool.id === row.toolId)?.name} · {row.model}</span>
        </Button>)}
      </div>}
      {target && <div className={styles.context} role="status">
        <Icon name={saved ? 'check' : 'info'} size={14} />
        <span>{t(saved ? 'records.usage.editSaved' : 'records.usage.newPrice')}</span>
        {drafts.has(key) && <Button variant="ghost" size="sm" onClick={() => {
          setDrafts(previous => { const next = new Map(previous); next.delete(key); return next; });
          setIssue(null);
        }} disabled={saving}>{t(saved ? 'records.usage.resetSaved' : 'records.usage.clearDraft')}</Button>}
      </div>}
      <div className={styles.rates}>
        {rates.map(rate => <label key={rate} data-price-field={rate}>{t(`records.usage.${rate}`)}
          <input aria-label={t(`records.usage.${rate}Aria`)} type="number" min="0" max="1000000" step="any" inputMode="decimal" disabled={saving || !target}
            value={draft[rate]} onChange={event => edit(rate, event.target.value)} {...feedback(rate)} />
        </label>)}
      </div>
      <div className={styles.currency}>
        <label data-price-field="currency">{t('records.usage.currency')}
          <input aria-label={t('records.usage.currencyAria')} disabled={saving || !target} value={draft.currency} {...feedback('currency')}
            onChange={event => edit('currency', event.target.value.toUpperCase())} />
        </label>
        <label data-price-field="source">{t('records.usage.source')}
          <input aria-label={t('records.usage.sourceAria')} disabled={saving || !target} value={draft.source}
            placeholder={t('records.usage.sourcePlaceholder')} onChange={event => edit('source', event.target.value)} {...feedback('source')} />
        </label>
      </div>
      {estimate !== null && totals && <div className={styles.preview} data-price-preview="" role="status">
        <span>{t('records.usage.pricePreview', { tokens: formatTokens(totals.total) })}</span>
        <strong title={exactMoney(estimate, currency)}>{formatMoney(estimate, currency)}</strong>
      </div>}
    </div>
  </GuideDialog>;
}
