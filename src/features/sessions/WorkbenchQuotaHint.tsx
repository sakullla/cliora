import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import type { AdapterDescriptor, ProfileChoice } from '../../types/native';
import { usageMetricLabel } from '../../adapters/providers';
import { useCliUpdate } from '../tools/cliUpdate';
import { describeQuotaMatter, QuotaNotice, quotaPlaceOf, type QuotaPlace } from '../tools/QuotaNotice';
import { quotaLeft, quotaState, quotaStateNote, quotaTightest, quotaTone, usageResetShort } from '../tools/usageDisplay';
import { useMinute, useQuotaMatters, useQuotaPlace, useQuotaPreferences } from '../tools/useQuotaAlerts';
import { useQuotaFeed } from '../tools/useQuotaFeed';
import { profileQueries, type ProfileTarget } from './effectiveProfile';
import { useEffectiveProfile } from './useEffectiveProfile';
import styles from './WorkbenchQuotaHint.module.css';

export type QuotaProfileSwitch = { toolId: string; toolName: string; profileId: string; profileName: string; target: ProfileTarget };
export type QuotaFocusRequest = { queryId?: string | null; toolId?: string | null };
type OpenPlace = (place: QuotaPlace, focus?: QuotaFocusRequest) => void;

/** In the folded sidebar an alert is one icon with a count. It opens the view that explains the most urgent one. */
export function WorkbenchQuotaMark({ active, remote = false, onOpenPlace }: { active: boolean; remote?: boolean; onOpenPlace?: OpenPlace }) {
  const { t } = useTranslation();
  const { queries, cache } = useQuotaFeed(active);
  const matters = useQuotaMatters();
  const preferences = useQuotaPreferences();
  const now = useMinute(active && matters.length > 0);
  useQuotaPlace(active);
  const [first] = matters;
  if (!active || !first) return null;
  const { title, detail } = describeQuotaMatter(first, queries, cache, preferences, now);
  const place = quotaPlaceOf(first);
  const label = [
    t('sessions.quotaMark', { count: matters.length }),
    remote ? `${t('tools.quotaAlert.local')} · ${title}` : title,
    detail,
    t(place === 'usage' ? 'tools.quotaAlert.openUsage' : 'tools.quotaAlert.openQuota'),
  ].filter(Boolean);
  return <div className={styles.mark} role="status">
    <button type="button" data-quota-mark="" data-quota-alert={first.id} data-critical={first.critical || undefined} data-tip={label.join('\n')} aria-label={label.join(' · ')}
      onClick={() => onOpenPlace?.(place, { queryId: first.queryId, toolId: first.toolId })}>
      <Icon name="alert" size={18} />
      <span aria-hidden="true">{matters.length > 9 ? '9+' : matters.length}</span>
    </button>
  </div>;
}

/**
 * The quota of the configuration in use, on one line under the session list. It opens to every limit
 * and to the other configurations of the CLI. It reads what is saved once and then follows events.
 */
export function WorkbenchQuotaHint({ activeToolId, directory = null, remote = false, tools, active, onOpenPlace, onOpenTool, onSwitchProfile }: {
  /** The CLI of the session on screen; without one, the first CLI that has a quota. */
  activeToolId?: string | null;
  /** The folder the session runs in, which decides its configuration. Null without a session, empty when it is not known. */
  directory?: string | null;
  /** The session runs on another computer, so nothing read here is about it. */
  remote?: boolean;
  tools: AdapterDescriptor[];
  active: boolean;
  onOpenPlace?: OpenPlace;
  onOpenTool?: (toolId: string, resource?: 'config') => void;
  /** Applies through the same protected write as every other switch; true once the files are written. */
  onSwitchProfile?: (target: QuotaProfileSwitch) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { queries, cache } = useQuotaFeed(active);
  const { lowPct } = useQuotaPreferences();
  const now = useMinute(active);
  useQuotaPlace(active);
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const update = useCliUpdate();

  const enabled = queries.filter(query => query.config.enabled);
  const { toolId, choices: profiles, current, settled } = useEffectiveProfile({
    active, local: !remote, activeToolId: activeToolId ?? null, directory: remote ? null : directory,
    fallbackTool: rows => tools.find(({ id }) => enabled.some(({ config }) => config.identity?.profileId
      ? rows.some(row => row.toolId === id && row.active && row.profileId === config.identity.profileId)
      : config.program.kind === 'official' && config.program.tool === id))?.id ?? null,
  });
  const tool = tools.find(item => item.id === toolId);
  const choices = profiles.filter(item => item.toolId === toolId);
  const known = current?.state === 'known' ? current : null;
  const profile = known ? choices.find(item => item.profileId === known.profileId) ?? null : null;
  const shown = known && toolId ? profileQueries(known, toolId, enabled) : [];
  const toolName = tool?.name ?? toolId ?? '';

  const readings = shown.map(query => {
    const entry = cache.find(item => item.queryId === query.id && item.generation === query.generation);
    const metrics = entry?.success?.result.metrics ?? [];
    return { query, entry, metrics, state: quotaState(query, entry, now), tightest: quotaTightest(metrics, now, lowPct) };
  });
  // The one that ends the work first speaks for the configuration.
  const tightest = quotaTightest(readings.flatMap(item => item.tightest ?? []), now, lowPct);
  const lead = readings.find(item => item.tightest && item.tightest === tightest) ?? readings[0];
  const note = lead ? quotaStateNote(lead.state, lead.entry, now) : known ? t('sessions.quotaNoQuery') : '';
  const value = lead?.tightest ? quotaLeft(lead.tightest, now) : note;
  const queryName = (query: typeof shown[number]) => query.config.label?.trim() || query.config.site || toolName;
  const name = !current ? t('sessions.quotaChecking')
    : !known ? t('sessions.quotaUnknown')
      : profile?.profileName ?? (known.profileId ? t('sessions.quotaNoConfig') : lead ? queryName(lead.query) : choices.length ? t('sessions.quotaNoApplied') : toolName);
  const troubled = !!lead && lead.state !== 'ok' && lead.state !== 'none' && lead.state !== 'reading' && lead.state !== 'unknown';
  const quotaTint = lead?.tightest ? quotaTone(lead.tightest, now, lowPct) : 'ok';
  const tone = !lead?.tightest && !troubled ? 'none' : quotaTint === 'ok' && troubled ? 'warning' : quotaTint;
  const summary = !!toolId && (shown.length > 0 || choices.length > 0 || !!known?.profileId
    || current?.state === 'unknown' && enabled.some(({ config }) => config.program.kind === 'official' && config.program.tool === toolId));

  useEffect(() => { setOpen(false); }, [toolId, remote]);
  if (!active) return null;

  const blocked = update?.tool === toolId ? t('tools.workspace.updateBlocks', { headline: update.headline }) : '';
  const pending = known?.pending && choices.some(item => item.profileId === known.pending?.profileId) ? known.pending : null;
  const place = (target: ProfileTarget) => target.scope === 'global' ? '' : known?.project?.name ?? target.path;
  async function choose(choice: ProfileChoice) {
    if (!onSwitchProfile || !known || switching || blocked || choice.profileId === known.profileId) return;
    setSwitching(choice.profileId);
    try {
      const target = pending?.profileId === choice.profileId ? pending.target : known.target;
      if (await onSwitchProfile({ toolId: choice.toolId, toolName, profileId: choice.profileId, profileName: choice.profileName, target })) await settled();
    } finally { setSwitching(null); }
  }
  /** Which files a switch changes, said before it is made. */
  const scopeNote = !known ? '' : known.target.scope === 'global' ? t(directory === null ? 'sessions.quotaSwitchGlobal' : 'sessions.quotaSwitchInherited')
    : known.project ? t('sessions.quotaSwitchProject', { project: known.project.name }) : t('sessions.quotaSwitchFolder', { path: known.target.path });

  return <div className={styles.hint} data-workbench-quota-hint="" onKeyDown={event => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    event.currentTarget.querySelector<HTMLElement>('[data-quota-summary-line]')?.focus();
  }}>
    <QuotaNotice queries={queries} cache={cache} local={remote} onOpen={onOpenPlace && ((place, matter) => onOpenPlace(place, matter ? { queryId: matter.queryId, toolId: matter.toolId } : undefined))} />
    {remote ? (enabled.length > 0 || choices.length > 0) && <p className={styles.note}>{t('sessions.quotaRemote')}</p> : summary && <>
      {open && <div id={panelId} className={styles.panel} role="group" aria-label={t('sessions.quotaCurrent', { tool: toolName })}>
        <strong className={styles.heading}>{t('sessions.quotaCurrent', { tool: toolName })}</strong>
        {!current ? <p className={styles.note} role="status">{t('sessions.quotaChecking')}</p> : !known ? <>
          <p className={styles.note}>{t(current.state === 'unknown' && current.reason === 'directory' ? 'sessions.quotaUnknownDirectory' : 'sessions.quotaUnknownGlobal')}</p>
          {onOpenTool && <Button size="sm" variant="ghost" className={styles.link} onClick={() => onOpenTool(toolId!, 'config')}>{t('sessions.quotaOpenTool')}</Button>}
        </> : readings.length ? readings.map(({ query, entry, metrics, state }) => <div key={query.id} className={styles.reading}>
          {(readings.length > 1 || !known.profileId) && <span className={styles.note}>{queryName(query)}</span>}
          {metrics.map(metric => <div key={metric.id} className={styles.metric}>
            <span>{usageMetricLabel(query.config.program, metric)}</span>
            <strong data-tone={quotaTone(metric, now, lowPct)}>{quotaLeft(metric, now)}</strong>
            {usageResetShort(metric, now) && <small>{usageResetShort(metric, now)}</small>}
          </div>)}
          {state !== 'ok' && <p className={styles.note}>{quotaStateNote(state, entry, now)}</p>}
        </div>) : <p className={styles.note}>{t('sessions.quotaNoQuery')}</p>}
        {known?.outdated && <p className={styles.note}>{t('sessions.quotaOutdated')}</p>}
        {known && onOpenPlace && <Button size="sm" variant="ghost" className={styles.link} onClick={() => onOpenPlace('quota', { queryId: lead?.query.id, toolId })}>{t('sessions.quotaOpenAll')}</Button>}
        {known && onSwitchProfile && choices.length > 0 && (choices.length > 1 || !profile) && <>
          <strong className={styles.heading}>{t('sessions.quotaSwitchTitle', { tool: toolName })}</strong>
          <p className={styles.note} data-quota-switch-scope={known.target.scope}>{scopeNote}</p>
          {pending && <p className={styles.note}>{t('sessions.quotaPendingNote', { name: choices.find(item => item.profileId === pending.profileId)!.profileName, project: place(pending.target) })}</p>}
          <ul className={styles.choices}>{choices.map(choice => {
            const inUse = choice.profileId === known.profileId;
            const waits = pending?.profileId === choice.profileId;
            return <li key={choice.profileId}><button type="button" aria-current={inUse || undefined} aria-label={inUse ? undefined : waits ? t('sessions.quotaApplyTo', { name: choice.profileName, project: place(pending!.target) }) : t('sessions.quotaSwitchTo', { name: choice.profileName })}
              title={blocked || choice.model || undefined} disabled={!inUse && (!!switching || !!blocked)} onClick={() => void choose(choice)}>
              <span>{choice.profileName}</span>
              {inUse ? <small>{t('sessions.quotaInUse')}</small> : switching === choice.profileId ? <small role="status">{t('sessions.quotaSwitching')}</small> : waits && <small>{t('sessions.quotaPending')}</small>}
            </button></li>;
          })}</ul>
          <p className={styles.note}>{blocked || t('sessions.quotaSwitchNote')}</p>
        </>}
      </div>}
      <button type="button" className={styles.summary} data-quota-summary-line="" data-tone={tone} aria-expanded={open} aria-controls={open ? panelId : undefined}
        title={[toolName, name, lead?.tightest ? value : '', note, t('sessions.quotaExpand')].filter(Boolean).join('\n')} onClick={() => setOpen(item => !item)}>
        <span className={styles.dot} data-tone={tone} aria-hidden="true" />
        <span className={styles.name}>{name}</span>
        <span className={styles.value}>{value}</span>
        <Icon name={open ? 'chevronDown' : 'chevronUp'} size={12} />
        {lead?.tightest && lead.state !== 'ok' && <small className={styles.stateNote}>{note}</small>}
      </button>
    </>}
  </div>;
}
