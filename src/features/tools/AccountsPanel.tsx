import { useRemoteReads } from '../../lib/remoteReads';
import { useEffect, useRef, useState, useId, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import { uiAdapterFor } from '../../adapters';
import { confirmAction } from '../../lib/confirm';
import { EmptyState } from '../../components/EmptyState';
import { StatusBanner } from '../../components/StatusBanner';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { SearchField } from '../../components/SearchField';
import { searchShortcutHint } from '../../lib/shortcut';
import type { LoginReading } from './nativeLoginQuota';
import type { AccountCapability, AccountImpact, AccountImpactContextKind, AccountImpactScope, AuthAccount, NativeLogin } from '../../types/accounts';
import { RowMenu } from '../../components/RowMenu';
import { keepNativeLogins, readNativeLogins, withKnownQuota } from './nativeLogins';
import { useCliUpdate } from './cliUpdate';
import styles from './ManagementPanel.module.css';
import accountStyles from './AccountsPanel.module.css';
import i18n from '../../i18n';
import { statusTable, statusTone, type StatusState, type Tone } from '../../lib/statusTone';
import { Badge, Button, FilterChip } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { usageReset } from './usageDisplay';
import { QuotaBar } from './QuotaBar';

function NativeLoginSkeleton() {
  return <div className="skeleton-page" aria-busy="true">{[0, 1].map((index) => <div className={accountStyles.nativeSkeleton} key={index}><span className="skeleton-block" /><span className="skeleton-block" /><span className="skeleton-block" /></div>)}</div>;
}

function AccountListSkeleton() {
  return <div className={`${accountStyles.accountListLoading} skeleton-page`} aria-busy="true">{[0, 1].map((index) => <div className={accountStyles.accountSkeleton} key={index}><span className="skeleton-block" /><span className="skeleton-block" /><span className="skeleton-block" /></div>)}</div>;
}

/** Tone of an account or native login state; states outside the shared table read as neutral. */
function accountTone(state: string): Tone {
  return state in statusTable.account ? statusTone('account', state as StatusState<'account'>).tone : 'neutral';
}
export function accountStateLabel(state: string): string {
  return i18n.t(`tools.accounts.state.${state}`, { defaultValue: state });
}
/** Identity is optional only when the capability says so. A missing flag stays required. */
export function accountReadyForSelection(account: Pick<AuthAccount, 'state' | 'identity' | 'context' | 'pendingLogin'>, capability: AccountCapability | null | undefined) {
  const identityReady = !!account.identity || capability?.identityRequired === false;
  return account.state === 'signed_in' && identityReady && !!account.context && !account.pendingLogin;
}
function contextName(kind: AccountImpactContextKind): string {
  return i18n.t(`tools.accounts.context.${kind}`, { defaultValue: kind });
}
function scopeName(scope: AccountImpactScope): string {
  return scope.scope === 'global' ? i18n.t('tools.accounts.scopeGlobal') : scope.scope === 'project' ? scope.projectName ?? scope.projectPath ?? i18n.t('tools.accounts.scopeProject') : i18n.t('tools.accounts.scopeUnknown');
}
function impactSummary(impact: AccountImpact) {
  const none = i18n.t('tools.accounts.none');
  return i18n.t('tools.accounts.impactSummary', {
    profiles: impact.profiles.map(profile => profile.name).join('、') || none,
    scopes: impact.scopes.map(scope => i18n.t('tools.accounts.scopeEntry', { scope: scopeName(scope), state: scope.active ? i18n.t('tools.accounts.scopeActive') : i18n.t('tools.accounts.scopeHistory') })).join('、') || none,
    references: impact.usageReferences.map(query => query.label).join('、') || none,
  });
}
function errorText(value: unknown, fallback: string) {
  return value && typeof value === 'object' && 'message' in value ? String(value.message) : fallback;
}
export function useAccounts(tool: string, active = true, remoteTargetId: string | null = null) {
  const remoteReads = useRemoteReads(remoteTargetId, tool, active);
  const currentTool = useRef(tool); currentTool.current = tool;
  const mounted = useRef(false);
  const generation = useRef(0);
  const request = useRef(0);
  const [accounts, setAccounts] = useState<AuthAccount[]>([]);
  const [capability, setCapability] = useState<AccountCapability | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const pendingLoginRef = useRef(false);
  const lastDigest = useRef('');
  const idleTicks = useRef(0);
  const rescheduleRef = useRef<(() => void) | null>(null);
  const refresh = async (fromPoll = false) => {
    const scope = generation.current; const currentRequest = ++request.current;
    if (!fromPoll) idleTicks.current = 0;
    try {
      const [all, rawCaps] = remoteTargetId
        ? await remoteReads.native.getRemoteResourceStore(remoteTargetId, tool, 'accounts').then(value => {
          const store = value as { accounts?: AuthAccount[]; capability?: AccountCapability | null };
          return [store.accounts ?? [], store.capability ?? null] as const;
        })
        : await Promise.all([native.listAccounts(), native.accountCapabilities()]);
      const caps = Array.isArray(rawCaps) ? rawCaps : rawCaps ? [rawCaps] : [];
      if (mounted.current && generation.current === scope && request.current === currentRequest && currentTool.current === tool) {
        const matching = all.filter(account => account.toolId === tool);
        const anyPending = matching.some(account => Boolean(account.pendingLogin));
        const digest = JSON.stringify(matching);
        if (anyPending || digest !== lastDigest.current || !fromPoll) idleTicks.current = 0;
        else idleTicks.current += 1;
        lastDigest.current = digest;
        pendingLoginRef.current = anyPending;
        setAccounts(matching);
        setCapability(caps.find(cap => cap.toolId === tool) ?? null);
        setError('');
        if (!fromPoll) rescheduleRef.current?.();
        return matching;
      }
      return null;
    } catch (value) {
      if (mounted.current && generation.current === scope && request.current === currentRequest && currentTool.current === tool) setError(errorText(value, i18n.t('tools.accounts.readFailed')));
      throw value;
    }
  };
  useEffect(() => {
    mounted.current = true; const scope = ++generation.current;
    pendingLoginRef.current = false;
    lastDigest.current = '';
    idleTicks.current = 0;
    if (!nativeAvailable || !active) { setLoading(false); return () => { mounted.current = false; generation.current++; }; }
    setLoading(true); setAccounts([]); setCapability(null); setError('');
    const read = (fromPoll: boolean) => refresh(fromPoll).catch(() => {}).finally(() => { if (mounted.current && generation.current === scope) setLoading(false); });
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (disposed || document.visibilityState === 'hidden') return;
      // Fast polling during active login flows and right after mutations; unchanged idle views back off to 30s/60s.
      const localBackoff = [2_500, 2_500, 2_500, 10_000, 30_000];
      const delay = pendingLoginRef.current
        ? 2_500
        : remoteTargetId
          ? (idleTicks.current >= 2 ? 60_000 : 30_000)
          : localBackoff[Math.min(idleTicks.current, localBackoff.length - 1)];
      timer = setTimeout(() => { void poll(true); }, delay);
    };
    rescheduleRef.current = schedule;
    const poll = async (fromPoll: boolean) => {
      if (disposed || (fromPoll && document.visibilityState === 'hidden')) return;
      await read(fromPoll);
      schedule();
    };
    const wake = () => {
      if (disposed || document.visibilityState === 'hidden') return;
      idleTicks.current = 0;
      clearTimeout(timer);
      void poll(false);
    };
    void poll(false);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      disposed = true;
      mounted.current = false;
      rescheduleRef.current = null;
      generation.current++;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [tool, active, remoteTargetId]);
  return { accounts, capability, error, refresh, loading, remote: !!remoteTargetId, remoteTargetId };
}
type AccountNavigation = {
  onOpenProfile?: (profileId: string, target?: AccountImpactScope) => void;
  onOpenUsage?: (queryId: string) => void;
};
type AccountImpactController = {
  impact: AccountImpact | null;
  loading: boolean;
  busy: boolean;
  error: string;
  notice: string;
  refreshWithAccounts: () => Promise<void>;
  reapply: (scope: AccountImpactScope) => Promise<void>;
};
/** Reads the real references of one account while its management region is open. */
function useAccountImpact({ account, active, remote, refreshAccounts }: { account: AuthAccount; active: boolean; remote: boolean; refreshAccounts: () => Promise<AuthAccount[] | null> }): AccountImpactController {
  const { t } = useTranslation();
  const [impact, setImpact] = useState<AccountImpact | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const successfulReapply = useRef<{ accountId: string; contextId: string; notice: string } | null>(null);
  const request = useRef(0);
  const current = useRef(account); current.current = account;
  async function refresh() {
    const sequence = ++request.current; setLoading(true); setError('');
    try {
      if (remote) { setImpact(null); return; }
      const value = await native.accountImpact(account.id);
      if (sequence !== request.current || current.current.id !== account.id || current.current.version !== account.version) return;
      if (value.accountId !== account.id || value.toolId !== account.toolId || value.accountVersion !== account.version) throw new Error(t('tools.accounts.changedError'));
      setImpact(value);
    } catch (value) { if (sequence === request.current) setError(errorText(value, t('tools.accounts.impactFailed'))); }
    finally { if (sequence === request.current) setLoading(false); }
  }
  useEffect(() => {
    const success = successfulReapply.current;
    if (success && (success.accountId !== account.id || success.contextId !== account.context?.id || account.state !== 'signed_in')) successfulReapply.current = null;
    setImpact(null); setNotice(successfulReapply.current?.notice ?? ''); setBusy(false);
    if (active && nativeAvailable && !remote) void refresh();
    return () => { request.current++; };
  }, [active, account.id, account.version, refreshEpoch, remote]);
  async function refreshWithAccounts() {
    const sequence = request.current; setBusy(true); setError('');
    try {
      const updated = await refreshAccounts();
      if (request.current === sequence && updated?.some(item => item.id === account.id)) setRefreshEpoch(value => value + 1);
    } catch (value) { if (request.current === sequence) setError(errorText(value, t('tools.accounts.refreshFailed'))); }
    finally { if (request.current === sequence && current.current.id === account.id) setBusy(false); }
  }
  async function reapply(scope: AccountImpactScope) {
    const sequence = ++request.current; setBusy(true); setError(''); setNotice(''); successfulReapply.current = null;
    try {
      const fresh = await native.accountImpact(account.id);
      if (sequence !== request.current) return;
      const target = fresh.scopes.find(item => item.bindingId === scope.bindingId);
      if (fresh.accountVersion !== account.version || fresh.toolId !== account.toolId || !target?.active || !target.canReapply || !target.needsReapply || target.profileId !== scope.profileId || target.profileVersion !== scope.profileVersion || target.contextId !== scope.contextId || !target.reapplyRequest || JSON.stringify(target.reapplyRequest) !== JSON.stringify(scope.reapplyRequest)) throw new Error(t('tools.accounts.reapplyChanged'));
      await native.reapplyAccountProfile(scope.reapplyRequest!);
      if (sequence !== request.current) return;
      const successNotice = t('tools.accounts.reapplied', { profile: target.profileName ?? target.profileId, scope: scopeName(target) });
      successfulReapply.current = { accountId: account.id, contextId: scope.reapplyRequest!.expectedContextId, notice: successNotice }; setNotice(successNotice);
      // Shared apply checks the identity and can advance its version. Refresh the
      // parent first; the next render reads impacts against the accepted version.
      const updated = await refreshAccounts();
      if (request.current === sequence && updated?.some(item => item.id === account.id)) setRefreshEpoch(value => value + 1);
    } catch (value) { if (sequence === request.current) setError(errorText(value, t('tools.accounts.reapplyFailed'))); }
    finally { if (sequence === request.current && current.current.id === account.id) setBusy(false); }
  }
  return { impact, loading, busy, error, notice, refreshWithAccounts, reapply };
}
/** One continuous area: linked profiles, scopes, quota references and login contexts. */
function AccountImpactView({ account, controller, remote = false, onOpenProfile, onOpenUsage }: { account: AuthAccount; controller: AccountImpactController; remote?: boolean } & AccountNavigation) {
  const { t } = useTranslation();
  const { impact, loading, busy, error, notice, refreshWithAccounts, reapply } = controller;
  // Applying again runs this CLI, which an update is replacing.
  const update = useCliUpdate();
  const waits = !remote && update?.tool === account.toolId ? t('tools.accounts.updateBlocks', { headline: update.headline }) : '';
  const waitsId = useId();
  return <section className={accountStyles.impact} aria-label={t('tools.accounts.impactAria', { label: account.label })}>
    <div className={accountStyles.impactHeader}><strong>{t('tools.accounts.impactTitle')}</strong><Button variant="ghost" size="sm" disabled={loading || busy} onClick={() => void refreshWithAccounts()}>{t('tools.accounts.refreshImpact')}</Button></div>
    {remote && <p>{t('tools.accounts.remoteImpact')}</p>}
    {loading && !impact && !remote && <p role="status">{t('tools.accounts.loadingImpact')}</p>}{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{waits && impact?.scopes.some(scope => scope.needsReapply && scope.canReapply) && <p id={waitsId}>{waits}</p>}
    {impact && <><h4>{t('tools.accounts.profilesTitle')}</h4><ul>{impact.profiles.map(profile => <li key={profile.id}><div className={styles.actions}><span>{profile.name}</span>{onOpenProfile && <Button size="sm" disabled={busy} onClick={() => onOpenProfile(profile.id)}>{t('tools.accounts.editProfile')}</Button>}</div></li>)}</ul>{!impact.profiles.length && <p>{t('tools.accounts.noProfiles')}</p>}
      <h4>{t('tools.accounts.scopesTitle')}</h4><ul>{impact.scopes.map(scope => <li key={scope.bindingId}>
        <strong>{scope.profileName ?? t('tools.accounts.deletedProfile')} · {scopeName(scope)}</strong><p>{scope.active ? t('tools.accounts.scopeActive') : t('tools.accounts.scopeHistory')} · {contextName(scope.contextKind)}{scope.needsReapply ? t('tools.accounts.needsReapply') : ''}</p>
        {scope.reason && <p>{scope.reason}</p>}<div className={styles.actions}>{scope.active && scope.canReapply && scope.needsReapply && scope.reapplyRequest && <Button variant="primary" disabled={busy || loading || !!waits} title={waits || undefined} aria-describedby={waits ? waitsId : undefined} onClick={() => void reapply(scope)}>{t('tools.accounts.reapply')}</Button>}{scope.profileName && onOpenProfile && <Button size="sm" disabled={busy} onClick={() => onOpenProfile(scope.profileId, scope)}>{t('tools.accounts.openScope')}</Button>}</div>
      </li>)}</ul>{!impact.scopes.length && <p>{t('tools.accounts.noScopes')}</p>}
      <h4>{t('tools.accounts.usageTitle')}</h4><ul>{impact.usageReferences.map(query => <li key={query.id}><div className={styles.actions}><span>{query.label}{query.needsRebind ? t('tools.accounts.needsRebind') : ''}</span>{onOpenUsage && <Button size="sm" disabled={busy} onClick={() => onOpenUsage(query.id)}>{t('tools.accounts.openUsage')}</Button>}</div><p>{contextName(query.contextKind)} · {query.enabled ? t('tools.accounts.enabled') : t('tools.accounts.disabled')}</p></li>)}</ul>{!impact.usageReferences.length && <p>{t('tools.accounts.noUsage')}</p>}
      <h4>{t('tools.accounts.contextsTitle')}</h4>
      <p className={accountStyles.contextSummary}>{t('tools.accounts.contextSummary', { contexts: impact.contexts.map(context => contextName(context.kind)).join('、') || t('tools.accounts.noContexts') })}</p>
    </>}
  </section>;
}
type AccountRowActions = {
  run: (work: () => Promise<unknown>, notice: string) => Promise<void>;
  isCurrent: () => boolean;
  busy: boolean;
  capability: AccountCapability | null;
  method: 'browser' | 'device';
  remote: boolean;
  refreshAccounts: () => Promise<AuthAccount[] | null>;
};
/** One managed account: identity and state first, its current action next, management on demand. */
function AccountRow({ account, query, hidden, run, isCurrent, busy, capability, method, remote, refreshAccounts, onOpenProfile, onOpenUsage }: { account: AuthAccount; query: string; hidden: boolean } & AccountRowActions & AccountNavigation) {
  const { t } = useTranslation();
  const [managing, setManaging] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(account.label);
  const renameButton = useRef<HTMLButtonElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const wasRenaming = useRef(false);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const impact = useAccountImpact({ account, active: managing, remote, refreshAccounts });
  const pending = account.pendingLogin;
  useEffect(() => { setRenaming(false); setManaging(false); }, [account.id]);
  useEffect(() => {
    // Busy disables the pressed control, so focus comes back only once the run settles.
    if (busy || !restoreFocus.current) return;
    const target = restoreFocus.current; restoreFocus.current = null;
    if (target.isConnected) target.focus({ preventScroll: true });
  }, [busy]);
  useEffect(() => {
    if (renaming) { renameInput.current?.focus(); renameInput.current?.select(); }
    else if (wasRenaming.current) requestAnimationFrame(() => renameButton.current?.focus());
    wasRenaming.current = renaming;
  }, [renaming]);
  const identity = account.identity?.email ?? account.identity?.subject ?? null;
  const identityText = identity ?? t('tools.accounts.noIdentity');
  const plan = account.identity?.plan ? ` · ${account.identity.plan}` : '';
  const signIn = !remote && !!capability?.managedLogin && !!capability.methods.length;
  const managed = !remote && !!capability?.managedLogin;
  const canManage = managed || remote;
  const methods = capability?.methods ?? [];
  const loginMethod = methods.includes(method) ? method : methods[0];
  const manageId = `account-management-${account.id}`;
  const deleteHintId = `account-delete-hint-${account.id}`;
  const signInLabel = account.state === 'signed_in' ? t('tools.accounts.reauthenticate') : t('tools.accounts.login');
  const startLogin = () => void run(() => native.startAccountLogin(account.id, account.version, loginMethod!), account.state === 'signed_in' ? t('tools.accounts.reauthRequested') : t('tools.accounts.loginRequested'));
  const checkStatus = () => void run(() => native.checkAccount(account.id), t('tools.accounts.checkedNotice'));
  const startRename = () => { setRenameValue(account.label); setRenaming(true); };
  function guard(fresh: AccountImpact) {
    if (fresh.accountId !== account.id || fresh.toolId !== account.toolId) throw new Error(t('tools.accounts.changedError'));
    if (fresh.accountVersion !== account.version) { void refreshAccounts().catch(() => {}); throw new Error(t('tools.accounts.changedError')); }
    return fresh;
  }
  const identityLabel = <strong title={account.label}><MatchedText text={account.label} query={query} /></strong>;
  return <li hidden={hidden} data-account-id={account.id} data-account-state={account.state} onKeyDown={event => {
    if (event.defaultPrevented || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229 || renaming || !managing || busy) return;
    if (!(event.target instanceof HTMLElement) || !event.currentTarget.contains(event.target) || event.target.closest('input, textarea, select, [role="menu"], [aria-haspopup][aria-expanded="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
    setManaging(false);
    event.currentTarget.querySelector<HTMLButtonElement>('[data-account-name]')?.focus();
  }}>
    <div className={accountStyles.accountHead}>
      <div className={accountStyles.accountIdentity}>
        {canManage ? <button type="button" data-account-name="" title={t('tools.accounts.managementAria', { label: account.label })} aria-expanded={managing} aria-controls={manageId} onClick={() => setManaging(value => !value)}>
          {identityLabel}<Icon name={managing ? 'chevronDown' : 'chevronRight'} size={13} />
        </button> : identityLabel}
        <p title={`${identityText}${plan}`}><MatchedText text={`${identityText}${plan}`} query={query} /></p>
      </div>
      <div className={accountStyles.accountState}>
        {account.retiredContexts.length > 0 && canManage && !managing && <span className={accountStyles.retained} title={t('tools.accounts.viewRetired')}><Icon name="link" size={13} /><span className="sr-only">{t('tools.accounts.viewRetired')}</span></span>}
        <Badge tone={accountTone(account.state)} data-state={account.state}><MatchedText text={accountStateLabel(account.state)} query={query} /></Badge>
      </div>
      {/* Shown for the row under the pointer or the keyboard; the menu has the same. Signing in to an account that is signed out stays in view. */}
      <div className={accountStyles.rowActions}>
        {!pending && managed && <Button variant="ghost" size="sm" disabled={busy} onClick={checkStatus}>{t('tools.accounts.checkStatus')}</Button>}
        {!pending && managed && <Button ref={renameButton} variant="ghost" size="sm" disabled={busy} onClick={startRename}>{t('tools.accounts.rename')}</Button>}
        {canManage && <Button ref={manageButton} variant="ghost" size="sm" aria-expanded={managing} aria-controls={manageId} onClick={() => setManaging(value => !value)}>{t('tools.accounts.manageSummary')}</Button>}
        {!pending && signIn && <Button size="sm" variant={account.state === 'signed_in' ? 'ghost' : 'secondary'} data-needed={account.state !== 'signed_in' || undefined} disabled={busy} onClick={startLogin}>{signInLabel}</Button>}
      </div>
      {canManage && <RowMenu label={t('tools.workspace.rowMenu', { name: account.label })}>
        {!pending && signIn && <button role="menuitem" disabled={busy} onClick={startLogin}><Icon name="user" size={14} /><span>{signInLabel}</span></button>}
        {!pending && managed && <button role="menuitem" disabled={busy} onClick={checkStatus}><Icon name="refresh" size={14} /><span>{t('tools.accounts.checkStatus')}</span></button>}
        {!pending && managed && <button role="menuitem" disabled={busy} onClick={startRename}><Icon name="pencil" size={14} /><span>{t('tools.accounts.rename')}</span></button>}
        {account.retiredContexts.length > 0 && !managing && <button role="menuitem" onClick={() => setManaging(true)}><Icon name="link" size={14} /><span>{t('tools.accounts.viewRetired')}</span></button>}
        <button role="menuitem" onClick={() => setManaging(value => !value)}><Icon name="settings" size={14} /><span>{t('tools.accounts.manageSummary')}</span></button>
      </RowMenu>}
    </div>
    {canManage && renaming && <div className={accountStyles.renameForm}>
      <label>{t('tools.accounts.newName')}<input ref={renameInput} value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
        if (event.key === 'Enter' && !busy && renameValue.trim()) { event.preventDefault(); void run(async () => { await native.renameAccount(account.id, account.version, renameValue.trim()); if (isCurrent()) setRenaming(false); }, t('tools.accounts.renamed')); }
        else if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); setRenaming(false); }
      }} /></label>
      <Button size="sm" disabled={busy || !renameValue.trim()} onClick={() => void run(async () => { await native.renameAccount(account.id, account.version, renameValue.trim()); if (isCurrent()) setRenaming(false); }, t('tools.accounts.renamed'))}>{t('tools.accounts.saveName')}</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRenaming(false)}>{t('tools.accounts.cancelRename')}</Button>
    </div>}
    {pending && <div className={accountStyles.waiting} role="status">
      <span>{t('tools.accounts.pendingNote')}</span>
      {!remote && <div className={styles.actions}>
        <Button size="sm" disabled={busy} onClick={() => void run(() => native.cancelAccountLogin(account.id, pending.id), t('tools.accounts.cancelledNotice'))}>{t('tools.accounts.cancelLogin')}</Button>
        {pending.operation === 'login' && capability?.browserLink && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => native.openAccountLoginLink(account.id, pending.id), t('tools.accounts.browserRequested'))}>{t('tools.accounts.openAuthPage')}</Button>}
      </div>}
    </div>}
    {!managed && !remote && account.detail && <p className={accountStyles.readOnlyDetail}>{account.detail}</p>}
    {canManage && managing && <div className={accountStyles.management} id={manageId} role="region" aria-label={t('tools.accounts.managementAria', { label: account.label })}>
      {account.detail && <p>{account.detail}</p>}
      <AccountImpactView account={account} controller={impact} remote={remote} onOpenProfile={onOpenProfile} onOpenUsage={onOpenUsage} />
      {managed && <section className={accountStyles.danger} aria-label={t('tools.accounts.dangerTitle')}>
        <h4>{t('tools.accounts.dangerTitle')}</h4>
        <p>{t('tools.accounts.dangerNote')}</p>
        {impact.impact && <p>{t('tools.accounts.dangerImpact', { profiles: impact.impact.profiles.length, scopes: impact.impact.scopes.length, usage: impact.impact.usageReferences.length })}</p>}
        {impact.error && <p>{t('tools.accounts.dangerImpactFailed')}</p>}
        <div className={accountStyles.dangerActions}>
          <Button size="sm" disabled={busy || !!pending || account.state === 'signed_out'} onClick={event => { const opener = event.currentTarget; void run(async () => {
            const fresh = guard(await native.accountImpact(account.id));
            if (!isCurrent()) return false;
            if (!await confirmAction(t('tools.accounts.logoutConfirm', { label: account.label, impact: impactSummary(fresh) }), isCurrent, { title: t('tools.accounts.logout'), confirmLabel: t('tools.accounts.logout'), destructive: true })) { restoreFocus.current = opener; return false; }
            await native.logoutAccount(account.id, account.version);
            restoreFocus.current = manageButton.current;
          }, t('tools.accounts.logoutRequested')); }}>{t('tools.accounts.logout')}</Button>
          <Button variant="danger" size="sm" disabled={busy || !!pending} aria-describedby={pending ? deleteHintId : undefined} title={pending ? t('tools.accounts.deleteDisabledTitle') : t('tools.accounts.deleteTitle')} onClick={event => { const opener = event.currentTarget; void run(async () => {
            const fresh = guard(await native.accountImpact(account.id));
            if (!isCurrent()) return false;
            if (!await confirmAction(t('tools.accounts.deleteConfirm', { label: account.label, impact: impactSummary(fresh) }), isCurrent, { title: t('tools.accounts.deleteAction'), confirmLabel: t('tools.accounts.deleteAction'), destructive: true })) { restoreFocus.current = opener; return false; }
            await native.deleteAccount(account.id, account.version);
            if (isCurrent()) setRenaming(false);
          }, t('tools.accounts.deleted')); }}>{t('tools.accounts.deleteAction')}</Button>
        </div>
        {pending && <p id={deleteHintId} className={accountStyles.actionHint}>{t('tools.accounts.deleteDisabledHint')}</p>}
      </section>}
    </div>}
  </li>;
}
/** A native row has no mutation controls. Even linked logins keep their own identity and snapshot. */
function NativeRow({ login, accounts }: { login: NativeLogin; accounts: AuthAccount[] }) {
  const { t } = useTranslation();
  const signedIn = login.state === 'signed_in';
  const source = login.authKind === 'provider' ? t('tools.config.chainConnection') : login.authKind === 'oauth' ? 'OAuth' : 'API Key';
  const name = login.identity?.email ?? login.identity?.subject ?? login.provider;
  const account = accounts.find(entry => entry.id === login.managedAccountId);
  const note = login.managedAccountId ? t('tools.accounts.managed', { label: account?.label ?? t('tools.accounts.existingAccount') })
    : signedIn ? t('tools.accounts.unmanagedNote') : login.detail;
  const label = signedIn ? t(login.authKind === 'api_key' ? 'tools.accounts.badgeConfigured' : 'tools.accounts.badgeSignedIn')
    : login.state === 'signed_out' ? t('tools.accounts.badgeSignedOut') : accountStateLabel(login.state);
  return <div className={accountStyles.nativeRow} data-native-login={login.provider}>
    <div className={accountStyles.nativeIdentity}>
      <strong>{name}</strong>
      <span>{[login.identity && login.provider, source, login.identity?.plan].filter(Boolean).join(' · ')}
        {!login.identity && login.authKind === 'oauth' && signedIn && t('tools.accounts.identityMissing')}
      </span>
      {note && <p>{note}</p>}
    </div>
    <Badge tone={accountTone(login.state)} data-state={login.state}>{label}</Badge>
    {login.detail && login.detail !== note && <details><summary>{t('tools.accounts.detail')}</summary><p>{login.detail}</p></details>}
  </div>;
}

export function AccountsPanel({ toolId, state, onOpenProfile, onOpenUsage }: { toolId: string; state: ReturnType<typeof useAccounts> } & AccountNavigation) {
  const { t, i18n } = useTranslation();
  const metadata = uiAdapterFor(toolId).accounts;
  const currentTool = useRef(toolId); currentTool.current = toolId;
  const live = useRef(true); useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const [label, setLabel] = useState(metadata?.defaultLabel ?? t('tools.accounts.newAccount'));
  const [method, setMethod] = useState<'browser' | 'device'>('browser');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const accountList = useRef<HTMLUListElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [needsAction, setNeedsAction] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [nativeLogins, setNativeLogins] = useState<LoginReading | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [nativeError, setNativeError] = useState('');
  const [quotaError, setQuotaError] = useState('');
  const discoverySequence = useRef(0);
  const remote = state.remote;
  const remoteReads = useRemoteReads(state.remoteTargetId, toolId);
  async function discover(includeQuota = false) {
    // Keep previous quota readings visible while refreshing to avoid flicker.
    const sequence = ++discoverySequence.current;
    setNativeLoading(true);
    setQuotaLoading(includeQuota);
    if (includeQuota) setQuotaError('');
    else setNativeError('');
    try {
      const value = state.remoteTargetId
        ? await remoteReads.native.discoverRemoteNativeLogins(state.remoteTargetId, toolId, { fresh: true })
        : includeQuota ? await native.discoverNativeLogins(toolId, true) : await readNativeLogins(toolId);
      if (!state.remoteTargetId && includeQuota) keepNativeLogins(value, true);
      if (live.current && discoverySequence.current === sequence) {
        setQuotaError('');
        setNativeError('');
        setNativeLogins(previous => includeQuota ? value : withKnownQuota(value, previous));
      }
    }
    catch (value) {
      if (live.current && discoverySequence.current === sequence) {
        if (includeQuota) setQuotaError(errorText(value, t('tools.accounts.quotaFailed')));
        else setNativeError(errorText(value, t('tools.accounts.nativeReadFailed')));
      }
    }
    finally {
      if (live.current && discoverySequence.current === sequence) {
        setNativeLoading(false);
        setQuotaLoading(false);
      }
    }
  }
  useEffect(() => {
    setNativeLogins(null); setNativeError(''); setQuotaError(''); setMessage(''); setError(''); setCreating(false); setLabel(metadata?.defaultLabel ?? t('tools.accounts.newAccount')); setMethod('browser');
    if (nativeAvailable && remoteReads.active) void discover();
    return () => { discoverySequence.current++; };
  }, [toolId, remoteReads.identity, remoteReads.active]);
  const isCurrent = () => live.current && currentTool.current === toolId;
  async function run(work: () => Promise<unknown>, notice: string, afterRefresh?: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const outcome = await work();
      if (outcome === false || !isCurrent()) return;
      await state.refresh();
      if (afterRefresh && isCurrent()) await afterRefresh();
      if (isCurrent()) setMessage(notice);
    } catch (value) {
      if (isCurrent()) setError(errorText(value, t('tools.accounts.actionFailed')));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  const canAdd = !remote && !!state.capability?.managedLogin;
  const methods = state.capability?.methods ?? [];
  const currentMethod = methods.includes(method) ? method : methods[0];
  const canStart = !busy && nativeAvailable && canAdd && !!label.trim() && !!currentMethod;
  const clearFilters = () => { setQuery(''); setNeedsAction(false); };
  function closeAdd() {
    setCreating(false);
    requestAnimationFrame(() => { if (isCurrent()) addButton.current?.focus({ preventScroll: true }); });
  }
  function startAdd() {
    setCreating(true);
    setError(''); setMessage('');
  }
  useEffect(() => {
    if (!creating) return;
    nameInput.current?.focus();
    nameInput.current?.select();
    nameInput.current?.closest('[data-account-form]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [creating]);

  async function createAndLogin() {
    if (!canStart) return;
    await run(async () => {
      const account = await native.createAccount(toolId, label.trim());
      if (!isCurrent()) return false;
      // Once creation succeeds, a failed terminal launch must not invite a duplicate creation.
      clearFilters();
      closeAdd();
      setLabel(metadata?.defaultLabel ?? t('tools.accounts.newAccount'));
      try {
        await native.startAccountLogin(account.id, account.version, currentMethod);
      } catch (failure) {
        if (!isCurrent()) return false;
        await state.refresh().catch(() => {});
        if (isCurrent()) setError(t('tools.accounts.loginStartFailed', { name: account.label, detail: errorText(failure, t('tools.accounts.actionFailed')) }));
        return false;
      }
    }, t('tools.accounts.loginRequested'));
  }
  const words = searchWords(query);
  const filtering = !!words.length || needsAction;
  const showSearch = filtering || !!query || state.accounts.length >= 6;
  const attention = (account: AuthAccount) => !!account.pendingLogin || account.state !== 'signed_in' || !!account.retiredContexts.length;
  const show = (account: AuthAccount) => (!needsAction || attention(account)) && matchesWords(words, account.label,
    account.identity?.email ?? account.identity?.subject ?? t('tools.accounts.noIdentity'), account.identity?.plan, accountStateLabel(account.state));
  const matching = state.accounts.filter(show);
  const visible = new Set(matching.map(account => account.id));
  function onSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || !['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const names = accountList.current?.querySelectorAll<HTMLButtonElement>('li:not([hidden]) [data-account-name]');
    if (!names?.length) return;
    event.preventDefault();
    const target = names[event.key === 'ArrowUp' ? names.length - 1 : 0];
    target.focus();
    if (event.key === 'Enter' && target.getAttribute('aria-expanded') !== 'true') target.click();
  }
  function onListKey(event: KeyboardEvent<HTMLUListElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (!target.hasAttribute('data-account-name')) return;
    const all = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('li:not([hidden]) [data-account-name]'));
    const index = all.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    const next = (event.key === 'Escape' || (event.key === 'ArrowUp' && index === 0)) ? searchInput.current
      : event.key === 'Home' ? all[0] : event.key === 'End' ? all.at(-1)
        : event.key === 'ArrowUp' ? all[index - 1] : event.key === 'ArrowDown' ? all[index + 1] : null;
    if (!next) return;
    event.preventDefault();
    next.focus();
  }
  const unmanagedNativeLogin = !remote && state.capability?.importNative
    ? nativeLogins?.logins.find(login => login.state === 'signed_in' && !login.managedAccountId) ?? null
    : null;
  const bothEmpty = !!nativeLogins && !nativeLogins.logins.length && !state.loading && !state.accounts.length && !nativeError && !state.error;
  const suggestedAdoptLabel = unmanagedNativeLogin?.identity?.email ?? unmanagedNativeLogin?.identity?.subject ?? metadata?.defaultLabel ?? t('tools.accounts.newAccount');
  return <section className={styles.panel} aria-label={t('tools.accounts.label')}>
    <div className={`${styles.header} ${accountStyles.panelHead}`}>
      <div><h2>{t('tools.accounts.title')}</h2><p>{metadata?.description ?? t('tools.accounts.defaultDescription')}</p></div>
      {canAdd && (!bothEmpty || creating) && <Button ref={addButton} size="sm" variant={creating ? 'secondary' : 'primary'} icon={creating ? undefined : <Icon name="plus" size={14} />} aria-expanded={creating} disabled={busy} onClick={creating ? closeAdd : startAdd}>{creating ? t('tools.accounts.collapseAdd') : t('tools.accounts.add')}</Button>}
    </div>
    <div className={styles.body}>
    {!nativeAvailable && <p role="alert">{t('tools.accounts.nativeOnly')}</p>}
    {creating && canAdd && <div data-account-form="" className={`${styles.create} ${accountStyles.addForm}`} onKeyDown={event => {
      if (event.defaultPrevented || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229 || busy || event.target instanceof HTMLSelectElement) return;
      event.preventDefault(); event.stopPropagation();
      closeAdd();
    }}>
      <label>{t('tools.accounts.accountName')}
        <input ref={nameInput} value={label} disabled={busy} onChange={event => setLabel(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
          event.preventDefault(); event.stopPropagation();
          void createAndLogin();
        }} placeholder={t('tools.accounts.namePlaceholder')} />
      </label>
      <label>{t('tools.accounts.loginMethod')}
        <select value={currentMethod ?? ''} disabled={busy || methods.length < 2} onChange={event => setMethod(event.target.value as 'browser' | 'device')}>
          {methods.map(value => <option key={value} value={value}>{metadata?.methods?.[value] ?? (value === 'device' ? t('tools.accounts.methodDevice') : t('tools.accounts.methodBrowser'))}</option>)}
        </select>
      </label>
      {metadata?.managedDescription && <p>{metadata.managedDescription}</p>}
      <div className={accountStyles.formActions}>
        {unmanagedNativeLogin && <Button disabled={busy || !nativeAvailable || !label.trim() || nativeLoading || !!nativeError} onClick={() => void run(async () => {
          await native.adoptNativeAccount(toolId, label.trim());
          if (isCurrent()) { clearFilters(); closeAdd(); }
        }, t('tools.accounts.adopted'), () => discover())}>{t('tools.accounts.adopt')}</Button>}
        <Button variant="primary" disabled={!canStart} onClick={() => void createAndLogin()}>{t('tools.accounts.addAndLogin')}</Button>
      </div>
    </div>}
    {error && <StatusBanner tone="error" onDismiss={() => setError('')}>{error}</StatusBanner>}
    {message && <StatusBanner tone="success" onDismiss={() => setMessage('')}>{message}</StatusBanner>}
    {state.error && state.error !== error && <StatusBanner tone="error" action={<Button size="sm" loading={retrying} disabled={retrying || state.loading} onClick={() => {
      setRetrying(true);
      void state.refresh().catch(() => {}).finally(() => { if (isCurrent()) setRetrying(false); });
    }}>{t('tools.workspace.contextRetry')}</Button>}>{state.error}</StatusBanner>}
    {bothEmpty && !creating ? (
      <EmptyState
        icon="monitor"
        title={t('tools.accounts.emptyAllTitle')}
        detail={t(canAdd ? 'tools.accounts.emptyAllDetail' : 'tools.accounts.emptyReadOnlyDetail')}
        action={<div className={styles.actions}>
          {canAdd && <Button ref={addButton} variant="primary" icon={<Icon name="plus" size={14} />} onClick={startAdd}>{t('tools.accounts.add')}</Button>}
          <Button variant={canAdd ? 'secondary' : 'primary'} loading={nativeLoading} disabled={!remoteReads.active || nativeLoading || !nativeAvailable} onClick={() => void discover()}>{t('tools.accounts.rediscover')}</Button>
        </div>}
      />
    ) : (
      <section className={accountStyles.nativeLogin} aria-label={t('tools.accounts.nativeTitle')}>
        <div className={`${styles.header} ${accountStyles.nativeHead}`}>
          <div><h3>{t('tools.accounts.nativeTitle')} <span className={accountStyles.readOnlyTag}><Icon name="lock" size={12} />{t('tools.accounts.nativeReadOnly')}</span></h3>{!remote && <p>{metadata?.nativeDescription ?? t('tools.accounts.nativeDefaultDescription')}</p>}</div>
          <div className={styles.actions}>
            <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} disabled={!remoteReads.active || nativeLoading || !nativeAvailable} onClick={() => void discover()}>{nativeLoading && !quotaLoading ? t('tools.accounts.nativeChecking') : t('tools.accounts.nativeCheck')}</Button>
          </div>
        </div>
        {nativeError && <StatusBanner tone="error">{nativeError}</StatusBanner>}
        {nativeLogins && !nativeLogins.logins.length && !nativeError && <p>{t('tools.accounts.nativeEmpty')}</p>}
        {nativeLogins?.logins.map((login, index) => <NativeRow key={`${login.provider}:${login.authKind}:${index}`} login={login} accounts={state.accounts} />)}
        {nativeLoading && !nativeLogins && <div className={accountStyles.nativeLoading} role="status" aria-label={t('tools.accounts.nativeLoading')}><NativeLoginSkeleton /></div>}
        {!remote && nativeLogins?.toolId === toolId && nativeLogins.nativeQuotaAvailable
          && nativeLogins.logins.some(login => login.state === 'signed_in') && (
          <section className={accountStyles.quota} data-refreshing={quotaLoading || undefined} aria-busy={quotaLoading}>
            <div className={styles.header}>
              <h4>{t('tools.accounts.nativeQuotaTitle')}</h4>
              <Button size="sm" variant="ghost" disabled={!remoteReads.active || nativeLoading} onClick={() => void discover(true)}>
                {quotaLoading ? t('tools.accounts.checkingQuota') : t('tools.accounts.checkQuota')}
              </Button>
            </div>
            {quotaError && <StatusBanner tone="error">{quotaError}</StatusBanner>}
            {!!nativeLogins.nativeQuota?.length && <div className={accountStyles.quotaList}>
              {nativeLogins.nativeQuota.map(({ label: metricLabel, remaining, resetAt }, index) => {
                // QuotaBar accepts usage and draws the share still available.
                const pct = Number((Math.min(1, Math.max(0, remaining)) * 100).toFixed(1));
                const used = Number((100 - pct).toFixed(1));
                const reset = resetAt != null ? usageReset({ window: { durationSeconds: null, resetsAt: new Date(resetAt).toISOString(), recovery: 'fixed' } }, Date.now()) : '';
                return (
                  <div className={accountStyles.quotaItem} key={index}>
                    <QuotaBar
                      label={metricLabel}
                      percent={used}
                      left={t('tools.quota.percentLeft', { percent: pct })}
                      used={t('tools.quota.percentUsed', { percent: used })}
                      level={pct <= 0 ? 'spent' : pct <= 10 ? 'near' : 'normal'}
                      ariaLabel={t('tools.quota.percentAria', { label: metricLabel })}
                    />
                    {reset && <small className={accountStyles.quotaReset} title={t('tools.accounts.quotaResets', { time: new Date(resetAt!).toLocaleString(i18n.language) })}>{reset}</small>}
                  </div>
                );
              })}
            </div>}
            {!!nativeLogins.nativeQuota?.length && <small className={accountStyles.quotaChecked}>{t('tools.accounts.quotaCheckedAt', { time: new Date((nativeLogins.quotaCheckedAt ?? nativeLogins.checkedAt) * 1000).toLocaleString(i18n.language) })}</small>}
          </section>
        )}
        {unmanagedNativeLogin && !creating && <div className={accountStyles.adoptStrip}>
          <span>{t('tools.accounts.adoptQuickHint')}</span>
          <Button size="sm" variant="secondary" disabled={busy || !nativeAvailable || nativeLoading || !!nativeError} onClick={() => void run(async () => {
            await native.adoptNativeAccount(toolId, suggestedAdoptLabel);
            if (isCurrent()) clearFilters();
          }, t('tools.accounts.adopted'), () => discover())}>{t('tools.accounts.adoptQuick')}</Button>
        </div>}
      </section>
    )}
    {!bothEmpty && <>
      <div className={accountStyles.managedHead}>
        <div className={styles.sectionTitle}>
          <h3>{t('tools.accounts.managedTitle')}</h3>
          <span aria-live="polite" aria-atomic="true">{filtering ? t('tools.accounts.filteredCount', { shown: matching.length, total: state.accounts.length }) : t('tools.accounts.count', { count: state.accounts.length })}</span>
          {remote && <span className={accountStyles.readOnlyTag}>{t('tools.accounts.remoteReadOnly')}</span>}
        </div>
        {showSearch && <div className={accountStyles.filters}>
          <SearchField inputRef={searchInput} type="search" pageSearch size="sm" title={searchShortcutHint()} label={t('tools.accounts.search')} placeholder={t('tools.accounts.searchPlaceholder')} value={query} onChange={setQuery} onKeyDown={onSearchKey} />
          <FilterChip active={needsAction} count={state.accounts.filter(attention).length} onClick={() => setNeedsAction(value => !value)}>{t('tools.accounts.attention')}</FilterChip>
        </div>}
      </div>
      {state.capability && !state.capability.managedLogin && state.capability.reason && <p className={styles.readonlyNote}>{state.capability.reason}</p>}
      {state.loading ? <AccountListSkeleton /> : !state.error && !state.accounts.length && !creating && <p className={styles.empty}>{t(canAdd ? 'tools.accounts.emptyManaged' : 'tools.accounts.emptyReadonly')}</p>}
      {filtering && !matching.length && !state.loading && <div className={accountStyles.noResult}>
        <p>{t('tools.accounts.noResults')}</p>
        <Button size="sm" onClick={() => { clearFilters(); searchInput.current?.focus(); }}>{t('tools.plugins.clearFilter')}</Button>
      </div>}
      <ul ref={accountList} className={`${styles.list} ${accountStyles.accounts}`} onKeyDown={onListKey}>
        {state.accounts.map(account => <AccountRow key={account.id} account={account} hidden={!visible.has(account.id)} query={query} run={run} isCurrent={isCurrent} busy={busy} capability={state.capability} method={method} remote={remote} refreshAccounts={state.refresh} onOpenProfile={onOpenProfile} onOpenUsage={onOpenUsage} />)}
      </ul>
    </>}
    {state.capability?.reason && (state.capability.managedLogin || bothEmpty) && <details className={styles.compatibility}><summary>{t('tools.accounts.compatibility')}</summary><p>{state.capability.reason}</p></details>}
    </div>
  </section>;
}
