import { useEffect, useId, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { native, nativeAvailable } from '../../lib/native';
import type { Project } from '../../types/launch';
import type { AdapterDescriptor, ProfileChoice } from '../../types/native';
import type { UsageQuery } from '../../types/usage';
import { usageMetricLabel } from '../../adapters/providers';
import { useCliUpdate } from '../tools/cliUpdate';
import { QuotaNotice, type QuotaPlace } from '../tools/QuotaNotice';
import { quotaLeft, quotaState, quotaStateNote, quotaTightest, quotaTone, usageResetShort } from '../tools/usageDisplay';
import { useMinute, useQuotaPlace, useQuotaPreferences } from '../tools/useQuotaAlerts';
import { useQuotaFeed } from '../tools/useQuotaFeed';
import styles from './WorkbenchQuotaHint.module.css';

export type QuotaProfileSwitch = { toolId: string; toolName: string; profileId: string; profileName: string; projectPath: string | null };
export type QuotaFocusRequest = { queryId?: string | null; toolId?: string | null };

/**
 * The quota of the configuration in use, on one line under the session list. It opens to every limit
 * and to the other configurations of the CLI. It reads what is saved once and then follows events.
 */
export function WorkbenchQuotaHint({ activeToolId, project = null, remote = false, tools, active, onOpenPlace, onSwitchProfile }: {
  /** The CLI of the session on screen; without one, the first CLI that has a quota. */
  activeToolId?: string | null;
  /** The session's project on this computer: it can have a configuration of its own. */
  project?: Project | null;
  /** The session runs on another computer, so nothing read here is about it. */
  remote?: boolean;
  tools: AdapterDescriptor[];
  active: boolean;
  onOpenPlace?: (place: QuotaPlace, focus?: QuotaFocusRequest) => void;
  /** Applies through the same protected write as every other switch; true once the files are written. */
  onSwitchProfile?: (target: QuotaProfileSwitch) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { queries, cache } = useQuotaFeed(active);
  const { lowPct } = useQuotaPreferences();
  const now = useMinute(active);
  useQuotaPlace(active);
  const panelId = useId();
  const [profiles, setProfiles] = useState<ProfileChoice[]>([]);
  // The project list is read elsewhere; a switch made here shows at once.
  const [projectChoice, setProjectChoice] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const update = useCliUpdate();

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    let stop: (() => void) | undefined;
    const read = () => void native.listProfileChoices().then(rows => { if (live && Array.isArray(rows)) setProfiles(rows); }).catch(() => { /* Keep the last list. */ });
    read();
    window.addEventListener('cliora:profile-switched', read);
    void listen('cliora:bindings-changed', read).then(value => { if (live) stop = value; else value(); }).catch(() => {});
    return () => { live = false; stop?.(); window.removeEventListener('cliora:profile-switched', read); };
  }, [active]);

  const enabled = queries.filter(query => query.config.enabled);
  const profileOf = (tool: string) => {
    const own = project ? projectChoice[`${project.id}:${tool}`] ?? project.appliedProfiles?.[tool] ?? project.selectedProfiles?.[tool] : undefined;
    return { scoped: !!own, profile: profiles.find(item => item.toolId === tool && (own ? item.profileId === own : item.active)) ?? null };
  };
  const queriesOf = (tool: string): UsageQuery[] => {
    const { profile } = profileOf(tool);
    const linked = profile ? enabled.filter(query => query.config.identity?.profileId === profile.profileId) : [];
    return linked.length ? linked : enabled.filter(query => !query.config.identity?.profileId && query.config.program.kind === 'official' && query.config.program.tool === tool);
  };
  const toolId = activeToolId ?? tools.find(tool => queriesOf(tool.id).length)?.id ?? null;
  const tool = tools.find(item => item.id === toolId);
  const choices = profiles.filter(item => item.toolId === toolId);
  const current = toolId ? profileOf(toolId) : { scoped: false, profile: null };
  const shown = toolId ? queriesOf(toolId) : [];
  const toolName = tool?.name ?? toolId ?? '';

  const readings = shown.map(query => {
    const entry = cache.find(item => item.queryId === query.id && item.generation === query.generation);
    const metrics = entry?.success?.result.metrics ?? [];
    return { query, entry, metrics, state: quotaState(query, entry, now), tightest: quotaTightest(metrics, now, lowPct) };
  });
  // The one that ends the work first speaks for the configuration.
  const tightest = quotaTightest(readings.flatMap(item => item.tightest ?? []), now, lowPct);
  const lead = readings.find(item => item.tightest && item.tightest === tightest) ?? readings[0];
  const note = lead ? quotaStateNote(lead.state, lead.entry, now) : t('sessions.quotaNoQuery');
  const value = lead?.tightest ? quotaLeft(lead.tightest, now) : note;
  const name = current.profile?.profileName ?? (shown.length ? shown[0].config.label?.trim() || toolName : choices.length ? t('sessions.quotaNoConfig') : toolName);
  const troubled = !!lead && lead.state !== 'ok' && lead.state !== 'none' && lead.state !== 'reading' && lead.state !== 'unknown';
  const quotaTint = lead?.tightest ? quotaTone(lead.tightest, now, lowPct) : 'ok';
  const tone = !lead?.tightest && !troubled ? 'none' : quotaTint === 'ok' && troubled ? 'warning' : quotaTint;
  const summary = !!toolId && (shown.length > 0 || choices.length > 0);

  useEffect(() => { setOpen(false); }, [toolId, remote]);
  if (!active) return null;

  const blocked = update?.tool === toolId ? t('tools.workspace.updateBlocks', { headline: update.headline }) : '';
  async function choose(choice: ProfileChoice) {
    if (!onSwitchProfile || switching || blocked || choice.profileId === current.profile?.profileId) return;
    setSwitching(choice.profileId);
    try {
      const projectPath = current.scoped ? project?.path ?? null : null;
      const done = await onSwitchProfile({ toolId: choice.toolId, toolName, profileId: choice.profileId, profileName: choice.profileName, projectPath });
      if (done && projectPath && project) setProjectChoice(previous => ({ ...previous, [`${project.id}:${choice.toolId}`]: choice.profileId }));
    } finally { setSwitching(null); }
  }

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
        {readings.length ? readings.map(({ query, entry, metrics, state }) => <div key={query.id} className={styles.reading}>
          {metrics.map(metric => <div key={metric.id} className={styles.metric}>
            <span>{usageMetricLabel(query.config.program, metric)}</span>
            <strong data-tone={quotaTone(metric, now, lowPct)}>{quotaLeft(metric, now)}</strong>
            {usageResetShort(metric, now) && <small>{usageResetShort(metric, now)}</small>}
          </div>)}
          {state !== 'ok' && <p className={styles.note}>{quotaStateNote(state, entry, now)}</p>}
        </div>) : <p className={styles.note}>{t('sessions.quotaNoQuery')}</p>}
        {onOpenPlace && <Button size="sm" variant="ghost" className={styles.link} onClick={() => onOpenPlace('quota', { queryId: lead?.query.id, toolId })}>{t('sessions.quotaOpenAll')}</Button>}
        {onSwitchProfile && choices.length > 0 && (choices.length > 1 || !current.profile) && <>
          <strong className={styles.heading}>{t('sessions.quotaSwitchTitle', { tool: toolName })}</strong>
          <ul className={styles.choices}>{choices.map(choice => {
            const inUse = choice.profileId === current.profile?.profileId;
            return <li key={choice.profileId}><button type="button" aria-current={inUse || undefined} aria-label={inUse ? undefined : t('sessions.quotaSwitchTo', { name: choice.profileName })}
              title={blocked || choice.model || undefined} disabled={!inUse && (!!switching || !!blocked)} onClick={() => void choose(choice)}>
              <span>{choice.profileName}</span>
              {inUse ? <small>{t('sessions.quotaInUse')}</small> : switching === choice.profileId && <small role="status">{t('sessions.quotaSwitching')}</small>}
            </button></li>;
          })}</ul>
          <p className={styles.note}>{blocked || [current.scoped && project ? t('sessions.quotaSwitchProject', { project: project.name }) : '', t('sessions.quotaSwitchNote')].filter(Boolean).join(' ')}</p>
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
