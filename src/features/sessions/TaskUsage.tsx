import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import type { AcpCost } from '../../types/acp';
import { taskIdentity, type TaskEntry } from './taskCenterModel';
import styles from './TaskCenter.module.css';

function price(cost: AcpCost | null | undefined, locale: string) {
  if (!cost || !Number.isFinite(cost.amount) || !cost.currency) return '—';
  return cost.amount.toLocaleString(locale, { maximumSignificantDigits: 6 }) + ' ' + cost.currency;
}

type Attribution = { toolId: string; account?: string; duration?: number };

/** Mounted on demand. A CLI snapshot can mix contexts, turn counters and
 * cumulative totals. Display each once without combining incompatible units. */
export function TaskUsage({ entries }: { entries: TaskEntry[] }) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const zh = locale.startsWith('zh');
  const [records, setRecords] = useState(new Map<string, Attribution>());
  const [filter, setFilter] = useState('');
  const local = entries.some(entry => entry.hostId === 'local');
  useEffect(() => {
    if (!local || !nativeAvailable) return;
    let cancelled = false;
    void Promise.all([native.listWorkbenchRestoreSessions(), native.listAccounts().catch(() => [])])
      .then(([sessions, accounts]) => {
        if (cancelled) return;
        const next = new Map<string, Attribution>();
        for (const row of sessions ?? []) {
          const account = row.accountId && accounts?.find(item => item.id === row.accountId && item.toolId === row.toolId);
          const duration = row.stoppedAt != null && row.stoppedAt >= row.startedAt ? Math.round((row.stoppedAt - row.startedAt) / 1000) : undefined;
          next.set(row.id, { toolId: row.toolId, account: account ? account.label : undefined, duration });
        }
        setRecords(next);
      }).catch(() => { /* Only explicit account bindings are shown. */ });
    return () => { cancelled = true; };
  }, [local]);
  const rows = entries.map(entry => {
    const record = entry.hostId === 'local' ? records.get(entry.session.id) : undefined;
    const match = record?.toolId === entry.session.toolId ? record : undefined;
    const usage = entry.snapshot?.info?.usage;
    const models = usage?.meta?.modelUsage ?? [];
    return { entry, match, models, usage };
  }).filter(({ entry, match, models }) => [entry.title, entry.project, entry.tool, match?.account, ...models.map(model => model.model)]
    .some(text => text?.toLowerCase().includes(filter.trim().toLowerCase())));
  const count = (n?: number | null) => n != null && Number.isFinite(n) ? n.toLocaleString(locale) : '—';
  return <section className={styles.usage} data-task-usage="">
    <input type="search" className={styles.search} value={filter} onChange={e => setFilter(e.target.value)}
      aria-label={zh ? '筛选用量' : 'Filter usage'} placeholder={zh ? '搜索工具、账号、项目或模型' : 'Tool, account, project or model'} />
    <small>{zh ? '来自 CLI 最近一次报告。费用和模型明细分别展示，未报告的值以 — 表示。'
      : 'Latest CLI reports. Model breakdowns are separate from reported costs. A dash means unavailable.'}</small>
    {rows.map(({ entry, match, models, usage }) => <article key={taskIdentity(entry)}>
      <strong>{entry.title}</strong>
      <small>{[entry.host, entry.project, entry.tool, match?.account || (zh ? '账号未知' : 'Unknown account')].join(' · ')}</small>
      <div>
        <span>{zh ? '本轮输入 / 输出' : 'Turn in / out'}　{count(usage?.meta?.turnInputTokens)} / {count(usage?.meta?.turnOutputTokens)}</span>
        <span>{zh ? '费用' : 'Cost'}　{price(usage?.cost, locale)}</span>
        {match?.duration != null && <span>{zh ? '会话时长' : 'Session duration'}　{count(match.duration)} s</span>}
      </div>
      {models.map((model, index) => <small key={index}>{model.model} · {count(model.totalTokens)} tokens · {price(model.cost, locale)}</small>)}
    </article>)}
    {!rows.length && <p role="status">{zh ? '没有匹配的任务' : 'No matching tasks'}</p>}
  </section>;
}
