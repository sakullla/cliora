import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../components/Icon';
import { BoundedCache } from '../../lib/boundedCache';
import { native, nativeAvailable } from '../../lib/native';
import type { NativeLoginSnapshot } from '../../types/accounts';
import type { Scope } from '../../types/native';
import { nativeLoginSnapshot } from './nativeLogins';
import styles from './ToolOverview.module.css';

type Counts = { mcp?: { total: number; on: number }; skills?: { total: number } };
/** What was counted last, so returning to the page shows it at once while it is counted again. */
const counted = new BoundedCache<string, Counts>(24, 300_000);
/** The configurations are read and drawn first. */
const START_AFTER = 250;

/** What the other tabs of this CLI hold, read with the same local commands those tabs use. A failed read says nothing here; its tab explains it.
 *  Who is signed in is only asked for on the accounts tab; here stands what it read last. */
function useOverview({ toolId, scope, projectPath, contextId, ready, mcp, skills }: { toolId: string; scope: Scope; projectPath: string; contextId: string | null; ready: boolean; mcp: boolean; skills: boolean }) {
  const key = JSON.stringify([toolId, scope, projectPath, contextId]);
  const [counts, setCounts] = useState<{ key: string; value: Counts }>(() => ({ key, value: counted.get(key) ?? {} }));
  const [logins, setLogins] = useState<NativeLoginSnapshot | null>(() => nativeLoginSnapshot(toolId));
  useEffect(() => {
    setCounts({ key, value: counted.get(key) ?? {} });
    setLogins(nativeLoginSnapshot(toolId));
    if (!ready || !nativeAvailable) return;
    let live = true;
    const store = (part: Counts) => {
      const value = { ...counted.get(key), ...part };
      counted.set(key, value);
      if (live) setCounts({ key, value });
    };
    const project = scope === 'project' ? projectPath || null : null;
    const timer = window.setTimeout(() => {
      if (mcp) void native.listNativeMcp({ toolId, scope, projectPath: project, contextId, enabled: true }).then(value => { const entries = value?.entries ?? []; store({ mcp: { total: entries.length, on: entries.filter(entry => entry.enabled).length } }); }).catch(() => {});
      if (skills) void native.scanNativeSkills(toolId, scope, project).then(value => store({ skills: { total: (value ?? []).length } })).catch(() => {});
    }, START_AFTER);
    return () => { live = false; window.clearTimeout(timer); };
  }, [key, ready, mcp, skills]);
  return { counts: counts.key === key ? counts.value : {}, logins: logins?.toolId === toolId ? logins : null };
}

function Cell({ icon, label, value, title, onClick, warmUp }: { icon: IconName; label: string; value: string; title?: string; onClick: () => void; warmUp?: () => void }) {
  return <button type="button" className={styles.cell} aria-label={label} title={title ?? value} onClick={onClick} onPointerEnter={warmUp} onFocus={warmUp}>
    <span className={styles.iconBox} aria-hidden="true"><Icon name={icon} size={16} /></span>
    <span className={styles.copy}><strong>{label}</strong>{value && <small>{value}</small>}</span>
    <span className={styles.chevron} aria-hidden="true"><Icon name="chevronRight" size={14} /></span>
  </button>;
}

/** Below the configurations: who is signed in, how many MCP servers and Skills there are, and the native file. Each opens its place. */
export function ToolOverview({ toolId, scope, projectPath, contextId, local, ready, supported, managedAccounts, file, onOpen, onOpenFile, onWarmFile }: {
  toolId: string; scope: Scope; projectPath: string; contextId: string | null; local: boolean; ready: boolean;
  supported: { accounts: boolean; mcp: boolean; skills: boolean };
  managedAccounts: Array<{ label: string; state: string }>;
  /** The native file in use, or null when there is none to edit. */
  file: { path: string } | null;
  onOpen: (view: 'accounts' | 'mcp' | 'skills') => void;
  onOpenFile: () => void;
  onWarmFile: () => void;
}) {
  const { t } = useTranslation();
  const { counts, logins } = useOverview({ toolId, scope, projectPath, contextId, ready: local && ready, mcp: supported.mcp, skills: supported.skills });
  const signedIn = logins?.logins.find(login => login.state === 'signed_in');
  const quota = logins?.nativeQuota?.map(item => `${item.label} ${t('tools.quota.percentLeft', { percent: Math.round(Math.min(1, Math.max(0, item.remaining)) * 100) })}`).join(' · ');
  const identity = signedIn?.identity?.email ?? signedIn?.identity?.subject ?? (signedIn ? signedIn.provider : '');
  const accountText = [identity, managedAccounts.length ? t('tools.overview.managedAccounts', { count: managedAccounts.length }) : ''].filter(Boolean).join(' · ') || t(logins ? 'tools.overview.noAccount' : 'tools.overview.seeAccounts');
  if (!supported.accounts && !supported.mcp && !supported.skills && !file) return null;
  return <div className={styles.overview} data-tools-overview role="group" aria-label={t('tools.overview.label')}>
    {supported.accounts && <Cell icon="user" label={t('tools.workspace.view.accounts')} value={quota || accountText} title={[accountText, quota].filter(Boolean).join('\n')} onClick={() => onOpen('accounts')} />}
    {supported.mcp && <Cell icon="connections" label={t('tools.workspace.view.mcp')} value={!counts.mcp ? '' : counts.mcp.total ? t('tools.overview.mcp', { count: counts.mcp.total, on: counts.mcp.on }) : t('tools.overview.none')} onClick={() => onOpen('mcp')} />}
    {supported.skills && <Cell icon="library" label={t('tools.workspace.view.skills')} value={!counts.skills ? '' : counts.skills.total ? t('tools.overview.skills', { count: counts.skills.total }) : t('tools.overview.none')} onClick={() => onOpen('skills')} />}
    {file && <section className={styles.native} data-kind="native" aria-label={t('tools.workspace.advanced')}><Cell icon="file" label={t('tools.workspace.currentFile')} value={file.path} title={`${t('tools.workspace.currentFileHint')}\n${file.path}`} onClick={onOpenFile} warmUp={onWarmFile} /></section>}
  </div>;
}
