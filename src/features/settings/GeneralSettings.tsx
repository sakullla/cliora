import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Segmented, Switch, StatePanel } from '../../components/ui';
import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { Icon } from '../../components/Icon';
import type { IconName } from '../../components/Icon';
import { SearchField } from '../../components/SearchField';
import { ToolIcon } from '../../components/ToolIcon';
import { ToolIconActions } from './ToolIconSettings';
import { TraySettings } from './TerminalSettings';
import { navigateChoices } from '../../lib/choiceNavigation';
import { confirmAction } from '../../lib/confirm';
import { acp, native, nativeAvailable } from '../../lib/native';
import { INTERFACE_DENSITY_PREFERENCES, setInterfaceDensity, useInterfaceDensity } from '../../lib/interfaceDensity';
import { searchShortcutHint } from '../../lib/shortcut';
import { useToastContext } from '../../lib/toast';
import { setUpdateOffer, useUpdateOffer, type UpdateOffer } from '../../lib/appUpdate';
import brandIcon from '../../../src-tauri/icons/128x128@2x.png';
import { setLanguage, supportedLanguages, type AppLanguage } from '../../i18n';
import type { Theme } from '../../types/domain';
import type { AcpPermissionRule } from '../../types/acp';
import { ruleScopeText } from '../sessions/acp/AcpAutoApproval';
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences, type NotificationStatus } from '../../types/attention';
import { RemoteHosts } from './RemoteHosts';
import { AcpEndpoints } from './AcpEndpoints';
import { AcpCustomAgents } from './AcpCustomAgents';
import styles from './GeneralSettings.module.css';

type ToolItem = { id: string; name: string };

/** The write a row started, so its result can be read from the preferences handed back. */
type PendingSave =
  | { kind: 'theme'; value: Theme; target: string; text: string }
  | { kind: 'managed'; id: string; value: boolean; target: string; text: string };

const themeGlyphs: Record<Theme, IconName> = { system: 'monitor', light: 'sun', dark: 'moon' };
const themeOrder: Theme[] = ['system', 'light', 'dark'];

function formatMb(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

const ReleaseNotes = lazy(() => import('../records/MessageMarkdown'));

type UpdateStage = 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'installed' | 'failed';

function UpdateSettings({ busy }: { busy: boolean }) {
  const { t } = useTranslation();
  const shared = useUpdateOffer();
  const [version, setVersion] = useState('');
  const [stage, setStage] = useState<UpdateStage>(shared ? 'available' : 'idle');
  const [offer, setOffer] = useState<(UpdateOffer & { update: Update | null }) | null>(shared ? { ...shared, update: null } : null);
  const [progress, setProgress] = useState<{ downloaded: number; total: number | null }>({ downloaded: 0, total: null });
  const [failure, setFailure] = useState('');
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const installing = useRef(false);

  useEffect(() => { void getVersion().then((value) => setVersion(typeof value === 'string' ? value : ''), () => setVersion('')); }, []);
  useEffect(() => {
    if (!shared) return;
    setOffer((current) => current?.update ? current : { ...shared, update: null });
    setStage((current) => current === 'idle' || current === 'latest' || current === 'failed' ? 'available' : current);
  }, [shared]);

  async function handleCheck() {
    if (installing.current) return;
    setFailure('');
    setStage('checking');
    try {
      const update = await check();
      setCheckedAt(new Date());
      if (update) {
        setOffer({ version: update.version, notes: update.body ?? null, update });
        setUpdateOffer({ version: update.version, notes: update.body ?? null });
        setStage('available');
      } else {
        setOffer(null);
        setUpdateOffer(null);
        setStage('latest');
      }
    } catch (error) {
      setFailure(error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error));
      setStage('failed');
    }
  }

  async function handleInstall() {
    if (installing.current) return;
    installing.current = true;
    setFailure('');
    try {
      let update = offer?.update ?? null;
      if (!update) {
        setStage('checking');
        update = await check();
        if (!update) {
          setOffer(null);
          setUpdateOffer(null);
          setStage('latest');
          return;
        }
        setOffer({ version: update.version, notes: update.body ?? null, update });
      }
      setProgress({ downloaded: 0, total: null });
      setStage('downloading');
      await update.download((event) => {
        if (event.event === 'Started') {
          setProgress({ downloaded: 0, total: event.data.contentLength ?? null });
        } else if (event.event === 'Progress') {
          setProgress((current) => ({ ...current, downloaded: current.downloaded + event.data.chunkLength }));
        }
      });
      await native.checkpointWorkbenchSessions();
      await update.install();
      setStage('installed');
      try {
        await relaunch();
      } catch { /* Keep "installed" notice if automatic relaunch fails. */ }
    } catch (error) {
      setFailure(error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error));
      setStage('failed');
    } finally {
      installing.current = false;
    }
  }

  const percent = progress.total ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100)) : null;
  const tone = stage === 'available' || stage === 'downloading' ? 'new' : stage === 'failed' ? 'error' : stage === 'latest' || stage === 'installed' ? 'ok' : undefined;
  const statusText = stage === 'checking' ? t('settings.update.checking')
    : stage === 'latest' ? t('settings.update.latest')
    : stage === 'available' && offer ? t('settings.update.available', { version: offer.version })
    : stage === 'downloading' ? t('settings.update.downloading')
    : stage === 'installed' ? t('settings.update.installed')
    : stage === 'failed' ? `${t('settings.update.failed')}${failure}`
    : t('settings.update.description');

  return <section className="settings-group" id="app-update">
    <div className={styles.update} data-tone={tone}>
      <span className={styles.updateMark}>
        <img src={brandIcon} alt="" />
        {tone && <span className={styles.updateBadge} aria-hidden="true"><Icon name={tone === 'new' ? 'download' : tone === 'error' ? 'alert' : 'check'} size={11} strokeWidth={2.8} /></span>}
      </span>
      <span className={styles.updateText}>
        <h2>
          {t('settings.update.title')}
          {version && <Badge className={styles.updateVersion} title={t('settings.update.current')}>{t('settings.update.currentShort', { version })}</Badge>}
        </h2>
        <small role={stage === 'failed' ? 'alert' : 'status'} className={stage === 'failed' ? styles.updateError : undefined}>{statusText}</small>
        {checkedAt && stage === 'latest' && <small className={styles.updateMeta}>{t('settings.update.checkedAt', { time: checkedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}</small>}
      </span>
      <span className={styles.updateActions}>
        {stage === 'available' && offer
          ? <Button variant="primary" disabled={busy} icon={<Icon name="download" size={14} />} onClick={handleInstall}>{t('settings.update.install')}</Button>
          : stage === 'checking'
            ? <Button loading>{t('settings.update.checking')}</Button>
            : <Button disabled={busy || stage === 'downloading' || stage === 'installed'} icon={<Icon name="refresh" size={14} />} onClick={handleCheck}>{t('settings.update.check')}</Button>}
      </span>
    </div>
    {stage === 'downloading' && <div className={styles.updateProgressRow}>
      <div className={styles.updateProgress} role="progressbar" aria-label={t('settings.update.downloading')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}><div className={percent === null ? styles.indeterminate : ''} style={percent === null ? undefined : { width: `${percent}%` }} /></div>
      <small>{progress.total ? t('settings.update.progress', { downloaded: formatMb(progress.downloaded), total: formatMb(progress.total) }) : t('settings.update.progressUnknown', { downloaded: formatMb(progress.downloaded) })}{percent !== null && <strong>{percent}%</strong>}</small>
    </div>}
    {(stage === 'available' || stage === 'downloading') && offer && <div className={styles.releaseNotes}>
      <div className={styles.releaseNotesHead}><Icon name="sparkle" size={14} /><strong>{t('settings.update.notesTitle', { version: offer.version })}</strong></div>
      {offer.notes?.trim()
        ? <div className={styles.releaseNotesBody}><Suspense fallback={<p>{offer.notes}</p>}><ReleaseNotes text={offer.notes} /></Suspense></div>
        : <p className={styles.releaseNotesEmpty}>{t('settings.update.confirmHint')}</p>}
      {offer.notes?.trim() && <p className={styles.releaseNotesEmpty}>{t('settings.update.confirmHint')}</p>}
    </div>}
  </section>;
}

function ThemeChoice({ value, disabled, onChange }: { value: Theme; disabled: boolean; onChange: (theme: Theme) => void }) {
  const { t } = useTranslation();
  return <div role="radiogroup" aria-label={t('settings.theme.label')} className={styles.themeGrid} onKeyDown={navigateChoices}>
    {themeOrder.map((id) => {
      const checked = value === id;
      const label = t(`settings.theme.${id}`);
      return <button
        key={id}
        type="button"
        role="radio"
        aria-checked={checked}
        aria-label={label}
        tabIndex={checked ? 0 : -1}
        disabled={disabled}
        className={styles.themeCard}
        data-theme-mode={id}
        onClick={() => { if (id !== value) onChange(id); }}
      >
        <span className={styles.themePreview} data-preview={id} aria-hidden="true">
          <span className={styles.previewRail}><i /><i /><i /></span>
          <span className={styles.previewMain}><b /><s /><s /></span>
        </span>
        <span className={styles.themeMeta}>
          <span className={styles.themeLabelRow}>
            <Icon name={themeGlyphs[id]} size={15} />
            <strong>{label}</strong>
            {checked && <span className={styles.themeCheck} aria-hidden="true"><Icon name="check" size={11} strokeWidth={2.8} /></span>}
          </span>
          <small>{t(`settings.theme.${id}Hint`)}</small>
        </span>
      </button>;
    })}
  </div>;
}

/** Applies at once and saves itself, like the language; no native preference is involved. */
function DensityRow() {
  const { t } = useTranslation();
  const { preference, density } = useInterfaceDensity();
  return <div className="setting-row" id="settings-density">
    <span>
      <strong>{t('settings.density.label')}</strong>
      <small>{t('settings.density.hint')}{preference === 'auto' && <> {t('settings.density.autoNow', { density: t(`settings.density.${density}`) })}</>}</small>
    </span>
    <Segmented
      label={t('settings.density.label')}
      value={preference}
      onChange={setInterfaceDensity}
      options={INTERFACE_DENSITY_PREFERENCES.map((id) => ({ value: id, label: t(`settings.density.${id}`) }))}
    />
  </div>;
}

function LanguageChoice({ value, disabled }: { value: AppLanguage; disabled: boolean }) {
  const { t } = useTranslation();
  return <Segmented
    label={t('settings.language.label')}
    value={value}
    onChange={(language) => { if (language !== value) setLanguage(language); }}
    options={supportedLanguages.map((id) => ({ value: id, disabled, label: t(`common.language.${id}`) }))}
  />;
}

export function RemoteSshSettings({ enabled, busy, onChange, showHosts = true, showToggle = true, onOpenHosts }: { enabled: boolean; busy: boolean; onChange: (enabled: boolean) => void; showHosts?: boolean; showToggle?: boolean; onOpenHosts?: () => void }) {
  const { t } = useTranslation();
  if (showHosts && !showToggle) return enabled ? <RemoteHosts /> : null;
  const toggle = <section className="settings-group" id={showHosts ? 'settings-remote' : 'remote-ssh-settings'}>
    <div className="setting-intro"><h2>{t('settings.remoteSsh.title')}</h2><p>{t('settings.remoteSsh.description')}</p></div>
    {showToggle && <div className="setting-row">
      <span><strong>{t('settings.remoteSsh.enable')}</strong><small>{t('settings.remoteSsh.enableHint')}</small></span>
      <Switch aria-label={t('settings.remoteSsh.enable')} checked={enabled} disabled={busy} onChange={onChange} />
    </div>}
    {enabled && !showHosts && <div className="setting-row"><span><strong>{t('settings.remoteSsh.manageHosts')}</strong><small>{t('settings.remoteSsh.manageHostsHint')}</small></span><Button icon={<Icon name="server" size={14} />} onClick={onOpenHosts}>{t('settings.remoteSsh.openHosts')}</Button></div>}
  </section>;
  // Endpoints are their own transport, not an SSH host: the section stays
  // available whether or not remote SSH is enabled.
  return showHosts ? <div className={styles.stack}>{toggle}{enabled && <RemoteHosts />}<AcpEndpoints /></div> : toggle;
}

const HOUR_MINUTE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Notification policy, permission state and the global jump shortcut. The
 * desktop notification plugin reports whether the OS accepted notifications;
 * the badge line states what this platform can draw instead of implying a
 * number everywhere.
 */
function NotificationSettings({ value, disabled, onChange }: {
  value: NotificationPreferences;
  disabled: boolean;
  onChange: (next: NotificationPreferences) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<NotificationStatus | null>(null);
  const [dndStart, setDndStart] = useState(value.dndStart);
  const [dndEnd, setDndEnd] = useState(value.dndEnd);
  const [shortcut, setShortcut] = useState(value.shortcut);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDndStart(value.dndStart);
    setDndEnd(value.dndEnd);
    setShortcut(value.shortcut);
  }, [value.dndStart, value.dndEnd, value.shortcut]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  useEffect(() => {
    if (!nativeAvailable) return;
    let live = true;
    void native.notificationStatus().then((next) => { if (live) setStatus(next); }).catch(() => {});
    return () => { live = false; };
  }, []);

  async function save(next: NotificationPreferences) {
    setError('');
    setSavedNotice('');
    setSaving(true);
    try {
      await onChange(next);
      if (nativeAvailable) setStatus(await native.notificationStatus());
      setSavedNotice(t('settings.notifications.saved'));
    } catch {
      setError(t('settings.notifications.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function applyTimes() {
    if (!HOUR_MINUTE.test(dndStart) || !HOUR_MINUTE.test(dndEnd)) {
      setError(t('settings.notifications.dndInvalid'));
      return;
    }
    void save({ ...value, dndStart, dndEnd });
  }

  function applyShortcut() {
    if (!shortcut.trim()) {
      setError(t('settings.notifications.shortcutEmpty'));
      return;
    }
    void save({ ...value, shortcut });
  }

  const busy = disabled || saving;
  const permission = status?.permission ?? 'unknown';
  const badge = status?.badge ?? 'menu';
  const permissionText = permission === 'granted'
    ? t('settings.notifications.permissionGranted')
    : permission === 'denied'
      ? t('settings.notifications.permissionDenied')
      : t('settings.notifications.permissionUnknown');
  const badgeText = badge === 'number'
    ? t('settings.notifications.badgeNumber')
    : badge === 'dot'
      ? t('settings.notifications.badgeDot')
      : t('settings.notifications.badgeMenu');

  return <section className="settings-group" id="settings-notifications">
    <div className="setting-intro">
      <h2>{t('settings.notifications.title')}</h2>
      <p>{t('settings.notifications.description')}</p>
      {savedNotice && <span className="setting-saved" role="status"><Icon name="check" size={13} />{savedNotice}</span>}
      {error && <p className={styles.iconAlert} role="alert"><Icon name="alert" size={14} /><span>{error}</span></p>}
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.enabled')}</strong><small>{t('settings.notifications.enabledHint')}</small></span>
      <Switch aria-label={t('settings.notifications.enabled')} checked={value.enabled} disabled={busy} onChange={(checked) => void save({ ...value, enabled: checked })} />
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.needsYou')}</strong><small>{t('settings.notifications.needsYouHint')}</small></span>
      <Switch aria-label={t('settings.notifications.needsYou')} checked={value.needsYou} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, needsYou: checked })} />
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.failure')}</strong><small>{t('settings.notifications.failureHint')}</small></span>
      <Switch aria-label={t('settings.notifications.failure')} checked={value.failure} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, failure: checked })} />
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.completed')}</strong><small>{t('settings.notifications.completedHint')}</small></span>
      <Switch aria-label={t('settings.notifications.completed')} checked={value.completed} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, completed: checked })} />
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.sound')}</strong><small>{t('settings.notifications.soundHint')}</small></span>
      <Switch aria-label={t('settings.notifications.sound')} checked={value.sound} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, sound: checked })} />
    </div>
    <div className="setting-row">
      <span><strong>{t('settings.notifications.dnd')}</strong><small>{t('settings.notifications.dndHint')}</small></span>
      <Switch aria-label={t('settings.notifications.dnd')} checked={value.dndEnabled} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, dndEnabled: checked })} />
    </div>
    {value.dndEnabled && value.enabled && <div className={`setting-row ${styles.notifyTimes}`}>
      <span><strong>{t('settings.notifications.dndWindow')}</strong><small>{t('settings.notifications.dndWindowHint')}</small></span>
      <span className={styles.notifyTimeFields}>
        <input type="time" aria-label={t('settings.notifications.dndStart')} value={dndStart} disabled={busy} onChange={(event) => setDndStart(event.target.value)} onBlur={applyTimes} />
        <span aria-hidden="true">–</span>
        <input type="time" aria-label={t('settings.notifications.dndEnd')} value={dndEnd} disabled={busy} onChange={(event) => setDndEnd(event.target.value)} onBlur={applyTimes} />
      </span>
    </div>}
    <div className="setting-row">
      <span><strong>{t('settings.notifications.shortcut')}</strong><small>{t('settings.notifications.shortcutHint')}</small></span>
      <Switch aria-label={t('settings.notifications.shortcutEnabled')} checked={value.shortcutEnabled} disabled={busy || !value.enabled} onChange={(checked) => void save({ ...value, shortcutEnabled: checked })} />
    </div>
    {value.shortcutEnabled && value.enabled && <div className={`setting-row ${styles.notifyShortcut}`}>
      <span><strong>{t('settings.notifications.shortcutValue')}</strong><small>{status?.shortcutError ?? t('settings.notifications.shortcutOk')}</small></span>
      <input
        type="text"
        aria-label={t('settings.notifications.shortcutValue')}
        value={shortcut}
        disabled={busy}
        spellCheck={false}
        onChange={(event) => setShortcut(event.target.value)}
        onBlur={applyShortcut}
        onKeyDown={(event) => { if (event.key === 'Enter') applyShortcut(); }}
      />
    </div>}
    <div className={styles.notifyStatus} role="status">
      <span>{t('settings.notifications.statusPermission', { state: permissionText })}</span>
      <span>{t('settings.notifications.statusBadge', { state: badgeText })}</span>
      <span>{status?.shortcutRegistered ? t('settings.notifications.shortcutRegistered') : t('settings.notifications.shortcutNotRegistered')}</span>
      {status && !status.trayAvailable && <span>{t('settings.notifications.trayUnavailable')}</span>}
      {status?.lastError && <span className={styles.notifyFailure}>{t('settings.notifications.lastError', { message: status.lastError })}</span>}
      {permission === 'denied' && <Button size="sm" disabled={busy} onClick={() => void native.requestNotificationPermission().then(() => native.notificationStatus()).then(setStatus).catch(() => setError(t('settings.notifications.requestFailed')))}>{t('settings.notifications.requestPermission')}</Button>}
    </div>
  </section>;
}

/** One group of rules: a project (or folder) and an agent. */
type RuleGroup = { key: string; project: string; tool: string; rules: AcpPermissionRule[] };

/** Rules grouped by project, then agent, in a stable order. */
export function groupPermissionRules(
  rules: readonly AcpPermissionRule[],
  projectName: (key: string) => string,
  toolName: (id: string) => string,
): RuleGroup[] {
  const groups = new Map<string, RuleGroup>();
  for (const rule of rules) {
    const key = `${rule.projectKey}\u0000${rule.toolId}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, project: projectName(rule.projectKey), tool: toolName(rule.toolId), rules: [] };
      groups.set(key, group);
    }
    group.rules.push(rule);
  }
  return [...groups.values()].sort((a, b) => a.project.localeCompare(b.project) || a.tool.localeCompare(b.tool));
}

/**
 * The "always allow" rules saved from approval cards (ADR-9), listed by project and
 * agent with a delete each. Read when the Advanced section opens, so a closed section
 * costs nothing; a deleted rule stops matching at once (the host reads the table on
 * every request).
 */
function PermissionRules({ open, tools }: { open: boolean; tools: readonly ToolItem[] }) {
  const { t } = useTranslation();
  const [rules, setRules] = useState<AcpPermissionRule[] | null>(null);
  const [projects, setProjects] = useState<Record<string, string>>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [deleting, setDeleting] = useState('');
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [deletedNotice, setDeletedNotice] = useState('');
  const [reload, setReload] = useState(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!deletedNotice) return;
    const timer = window.setTimeout(() => setDeletedNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [deletedNotice]);

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    setLoadFailed(false);
    void acp.permissionRules()
      .then((items) => { if (live) setRules(Array.isArray(items) ? items : []); })
      .catch(() => { if (live) setLoadFailed(true); });
    void native.listProjects()
      .then((items) => { if (live) setProjects(Object.fromEntries((Array.isArray(items) ? items : []).map((item) => [item.id, item.name]))); })
      .catch(() => {});
    return () => { live = false; };
  }, [open, reload]);

  async function remove(rule: AcpPermissionRule, scope: string) {
    const accepted = await confirmAction(
      t('settings.advanced.ruleDeleteConfirm', { scope }),
      () => mounted.current,
      {
        title: t('settings.advanced.ruleDeleteTitle'),
        confirmLabel: t('settings.advanced.ruleDelete'),
        destructive: true,
      },
    );
    if (!accepted) return;
    setDeleting(rule.id);
    setDeleteFailed(false);
    setDeletedNotice('');
    try {
      await acp.deletePermissionRule(rule.id);
      setRules((current) => (current ?? []).filter((item) => item.id !== rule.id));
      setDeletedNotice(t('settings.advanced.ruleDeleted'));
    } catch {
      setDeleteFailed(true);
    } finally {
      setDeleting('');
    }
  }

  const groups = groupPermissionRules(
    rules ?? [],
    (key) => projects[key] ?? t('settings.advanced.ruleProjectDirectory', { path: key }),
    (id) => tools.find((tool) => tool.id === id)?.name ?? id,
  );
  return <div className={`setting-row ${styles.rules}`} data-permission-rules="">
    <span><strong>{t('settings.advanced.rulesTitle')}</strong><small>{t('settings.advanced.rulesHint')}</small></span>
    <div className={styles.rulesBody}>
      {loadFailed && <StatePanel layout="inline" state="error" title={t('settings.advanced.rulesLoadFailed')} action={<Button size="sm" onClick={() => setReload((value) => value + 1)}>{t('settings.advanced.rulesRetry')}</Button>} />}
      {deleteFailed && <p className={styles.iconAlert} role="alert"><Icon name="alert" size={14} /><span>{t('settings.advanced.ruleDeleteFailed')}</span></p>}
      {deletedNotice && <span className="setting-saved" role="status"><Icon name="check" size={13} />{deletedNotice}</span>}
      {rules && !rules.length && !loadFailed && <p className={styles.rulesEmpty} data-permission-rules-empty="">{t('settings.advanced.rulesEmpty')}</p>}
      {groups.map((group) => <section key={group.key} className={styles.rulesGroup} data-permission-rule-group="" aria-label={`${group.project} · ${group.tool}`}>
        <p className={styles.rulesGroupHead}><span title={group.project}>{group.project}</span><span aria-hidden="true">·</span><span>{group.tool}</span></p>
        <ul className={styles.rulesList}>
          {group.rules.map((rule) => {
            const scope = ruleScopeText(t, { toolKind: rule.toolKind, commandPrefix: rule.commandPrefix ?? undefined, label: rule.label });
            return <li key={rule.id} className={styles.rulesItem} data-permission-rule={rule.id}>
              <Icon name="shield" size={13} />
              <span className={styles.rulesScope} title={scope}>{scope}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('settings.advanced.ruleDeleteLabel', { scope })}
                disabled={!!deleting}
                onClick={() => void remove(rule, scope)}
              >{t('settings.advanced.ruleDelete')}</Button>
            </li>;
          })}
        </ul>
      </section>)}
    </div>
  </div>;
}

/**
 * Settings → General → Advanced (ADR-8): collapsed until opened, or until the
 * settings search points at it. Reads and writes its preference itself, like
 * the tray row; only this section shows the value. It also lists the "always
 * allow" rules (ADR-9), read only once the section is open.
 */
export function AdvancedSettings({ tools = [] }: { tools?: readonly ToolItem[] }) {
  const { t } = useTranslation();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const [keepAwake, setKeepAwake] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  useEffect(() => {
    let live = true;
    void native.getBootstrap()
      .then((bootstrap) => { if (live) setKeepAwake(bootstrap.preferences.keep_awake_while_generating ?? true); })
      .catch(() => { if (live) { setKeepAwake(true); setError(t('settings.advanced.loadFailed')); } });
    return () => { live = false; };
  }, [t]);

  // The settings search scrolls to the section and marks it; open it so the
  // setting it found is visible.
  useEffect(() => {
    const details = detailsRef.current;
    if (!details || typeof MutationObserver === 'undefined') return;
    const openWhenTargeted = () => { if (details.getAttribute('data-flash-anchor') === 'true') details.open = true; };
    openWhenTargeted();
    const observer = new MutationObserver(openWhenTargeted);
    observer.observe(details, { attributes: true, attributeFilter: ['data-flash-anchor'] });
    return () => observer.disconnect();
  }, []);

  async function saveKeepAwake(next: boolean) {
    setError('');
    setSavedNotice('');
    setSaving(true);
    try {
      const result = await native.setPowerSettings(next);
      setKeepAwake(result.preferences.keep_awake_while_generating ?? next);
      setSavedNotice(t('settings.advanced.saved'));
    } catch {
      setError(t('settings.advanced.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return <details ref={detailsRef} className={`settings-group ${styles.advanced}`} id="settings-advanced" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className={`setting-intro ${styles.advancedSummary}`}>
      <span>
        <h2>{t('settings.advanced.title')}</h2>
        <p>{t('settings.advanced.description')}</p>
        {savedNotice && <span className="setting-saved" role="status"><Icon name="check" size={13} />{savedNotice}</span>}
      </span>
      <Icon name="chevronDown" size={16} className={styles.advancedChevron} />
    </summary>
    {error && <p className={styles.iconAlert} role="alert"><Icon name="alert" size={14} /><span>{error}</span></p>}
    <div className="setting-row">
      <span><strong>{t('settings.advanced.keepAwake')}</strong><small>{t('settings.advanced.keepAwakeHint')}</small></span>
      <Switch
        aria-label={t('settings.advanced.keepAwake')}
        checked={keepAwake ?? true}
        disabled={keepAwake === null || saving}
        onChange={(checked) => void saveKeepAwake(checked)}
      />
    </div>
    <PermissionRules open={open} tools={tools} />
  </details>;
}

/** Settings → General (appearance, updates, tray, help) or Settings → CLI tools, by `pane`. */
export function GeneralSettings({ pane, tools, managed, preservedUnknown, icons, busy, theme, externalToolQuery, onThemeChange, onManagedChange, onIconChange, onIconError, onOpenShortcutHelp, onReopenOnboarding, notifications, onNotificationsChange }: {
  pane: 'general' | 'tools';
  tools: ToolItem[];
  managed: string[];
  preservedUnknown: { id: string; profileCount: number }[];
  icons: Record<string, string>;
  busy: boolean;
  theme: Theme;
  externalToolQuery?: { query: string; token: number } | null;
  onThemeChange: (theme: Theme) => void;
  onManagedChange: (id: string, checked: boolean) => void;
  onIconChange: (toolId: string, dataUrl: string | null) => Promise<void>;
  onIconError: (message: string) => void;
  onOpenShortcutHelp: () => void;
  onReopenOnboarding: () => void;
  notifications?: NotificationPreferences;
  onNotificationsChange?: (next: NotificationPreferences) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const toasts = useToastContext();
  const language: AppLanguage = i18n.language === 'en' ? 'en' : 'zh';
  const catalogKey = tools.map((item) => item.id).join('\0');
  const managedKey = managed.join('\0');
  const [toolQuery, setToolQuery] = useState('');
  const [iconFailure, setIconFailure] = useState('');

  useEffect(() => {
    if (!externalToolQuery) return;
    setToolQuery(externalToolQuery.query);
  }, [externalToolQuery]);

  const toolNeedle = toolQuery.trim().toLowerCase();
  const managedShown = toolNeedle
    ? tools.filter((item) => `${item.name} ${item.id}`.toLowerCase().includes(toolNeedle))
    : tools;

  async function handleIconChange(toolId: string, dataUrl: string | null) {
    setIconFailure('');
    try {
      await onIconChange(toolId, dataUrl);
      toasts?.showNotice(dataUrl ? t('settings.icons.updated') : t('settings.icons.restored'));
    } catch { /* Page error banner presents native rejection detail. */ }
  }

  function handleIconValidationError(message: string) {
    setIconFailure(message);
    onIconError(message);
  }

  const pendingSave = useRef<PendingSave | null>(null);
  const [saved, setSaved] = useState<{ target: string; text: string } | null>(null);
  useEffect(() => {
    const waiting = pendingSave.current;
    if (!waiting) return;
    const landed = waiting.kind === 'theme' ? theme === waiting.value : managed.includes(waiting.id) === waiting.value;
    if (landed) {
      pendingSave.current = null;
      setSaved({ target: waiting.target, text: waiting.text });
    } else if (!busy) {
      pendingSave.current = null;
    }
  }, [theme, catalogKey, managedKey, busy]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), 4000);
    return () => window.clearTimeout(timer);
  }, [saved]);

  function chooseTheme(next: Theme) {
    if (next === theme) return;
    if (!nativeAvailable) { setSaved(null); onThemeChange(next); return; }
    pendingSave.current = { kind: 'theme', value: next, target: 'settings-interface', text: t('settings.saved.theme') };
    setSaved(null);
    onThemeChange(next);
  }

  function chooseManaged(id: string, checked: boolean) {
    const item = tools.find((candidate) => candidate.id === id);
    pendingSave.current = { kind: 'managed', id, value: checked, target: `managed:${id}`, text: t('settings.saved.managed', { name: item?.name ?? id }) };
    setSaved(null);
    onManagedChange(id, checked);
  }

  const ack = (target: string) => saved?.target === target
    ? <span className="setting-saved" role="status"><Icon name="check" size={13} />{saved.text}</span>
    : null;

  if (pane === 'tools') return <div className={styles.stack}>
    <section className="settings-group" id="settings-managed">
      {/* Only this row sticks; it stays opaque until it has left with its group (see syncStickyGroupHeaders). */}
      <div className="setting-intro managed-head" data-solid-sticky="">
        <h2>
          {t('settings.managed.title')}
          {tools.length > 0 && <Badge className="heading-count">{t('settings.managed.enabledCount', { enabled: tools.filter((item) => managed.includes(item.id)).length, total: tools.length })}</Badge>}
        </h2>
        {tools.length > 0 && <div className="managed-search">
          <SearchField
            size="sm"
            type="search"
            pageSearch
            title={searchShortcutHint()}
            label={t('settings.managed.searchLabel')}
            placeholder={t('settings.managed.searchPlaceholder')}
            value={toolQuery}
            onChange={setToolQuery}
          />
        </div>}
      </div>
      <p className="managed-description">{t('settings.managed.description')} {t('settings.icons.description')}</p>
      {iconFailure && <p className={styles.iconAlert} role="alert"><Icon name="alert" size={14} /><span>{iconFailure}</span></p>}
      {managedShown.length > 0 ? <ul className="managed-tool-list" aria-label={t('settings.managed.title')}>
        {managedShown.map((item) => {
          const enabled = managed.includes(item.id);
          const hasCustomIcon = Boolean(icons[item.id]);
          return <li key={item.id} className="managed-tool-row" data-enabled={enabled || undefined}>
            <span className="managed-tool-main">
              <ToolIcon toolId={item.id} size={28} />
              <span className="managed-tool-copy">
                <strong title={item.name}>{item.name}</strong>
                {hasCustomIcon && <Badge tone="accent">{t('settings.icons.customBadge')}</Badge>}
                {ack(`managed:${item.id}`)}
              </span>
            </span>
            <ToolIconActions
              toolId={item.id}
              toolName={item.name}
              hasCustomIcon={hasCustomIcon}
              disabled={!nativeAvailable || busy}
              onChange={handleIconChange}
              onError={handleIconValidationError}
            />
            <Switch
              aria-label={item.name}
              checked={enabled}
              disabled={!nativeAvailable || busy}
              onChange={(checked) => chooseManaged(item.id, checked)}
            />
          </li>;
        })}
      </ul> : !!toolNeedle && <div className="managed-empty">
        <StatePanel layout="inline" state="no-results" title={t('settings.managed.noMatch', { query: toolQuery.trim() })} action={<Button size="sm" variant="ghost" onClick={() => setToolQuery('')}>{t('common.search.clear')}</Button>} />
      </div>}
      {preservedUnknown.map((item) => <div className="setting-row" key={item.id}>
        <span><strong>{item.id}</strong><small>{t('settings.managed.preservedUnknown', { count: item.profileCount })}</small></span>
      </div>)}
    </section>
    {nativeAvailable && <AcpCustomAgents />}
  </div>;

  return <div className={styles.stack}>
    <section className="settings-group" id="settings-interface">
      <div className="setting-intro">
        <h2>{t('settings.interface.title')}</h2>
        <p>{t('settings.interface.description')}</p>
        {ack('settings-interface')}
      </div>
      <div className="setting-row-block">
        <div className={styles.themeHead}>
          <strong>{t('settings.theme.label')}</strong>
          <small>{t('settings.theme.hint')}</small>
        </div>
        <ThemeChoice value={theme} disabled={busy} onChange={chooseTheme} />
      </div>
      <DensityRow />
      <div className="setting-row">
        <span><strong>{t('settings.language.label')}</strong><small>{t('settings.language.hint')}</small></span>
        <LanguageChoice value={language} disabled={busy} />
      </div>
    </section>
    {nativeAvailable && <UpdateSettings busy={busy} />}
    {nativeAvailable && <TraySettings />}
    {nativeAvailable && <NotificationSettings value={notifications ?? DEFAULT_NOTIFICATION_PREFERENCES} disabled={busy} onChange={onNotificationsChange ?? (async () => {})} />}
    <section className="settings-group" id="settings-other">
      <div className="setting-intro"><h2>{t('settings.sections.other')}</h2></div>
      <div className="setting-row">
        <span className={styles.helperCopy}>
          <span className={styles.helperGlyph} aria-hidden="true"><Icon name="command" size={16} /></span>
          <span><strong>{t('settings.shortcuts.label')}</strong><small>{t('settings.shortcuts.hint')}</small></span>
        </span>
        <Button aria-label={t('settings.shortcuts.label')} onClick={onOpenShortcutHelp}>{t('settings.shortcuts.action')}</Button>
      </div>
      <div className="setting-row">
        <span className={styles.helperCopy}>
          <span className={styles.helperGlyph} aria-hidden="true"><Icon name="sparkle" size={16} /></span>
          <span><strong>{t('settings.onboarding.label')}</strong><small>{t('settings.onboarding.hint')}</small></span>
        </span>
        <Button onClick={onReopenOnboarding}>{t('settings.onboarding.action')}</Button>
      </div>
    </section>
    {nativeAvailable && <AdvancedSettings tools={tools} />}
  </div>;
}
