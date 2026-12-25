import { useRemoteReads } from '../../lib/remoteReads';
import { useEffect, useRef, useState, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import { uiAdapterFor } from '../../adapters';
import { confirmAction } from '../../lib/confirm';
import { EmptyState } from '../../components/EmptyState';
import type { AccountCapability, AccountImpact, AccountImpactContextKind, AccountImpactScope, AuthAccount, NativeLoginSnapshot } from '../../types/accounts';
import { RowMenu } from '../../components/RowMenu';
import { keepNativeLogins, readNativeLogins } from './nativeLogins';
import { useCliUpdate } from './cliUpdate';
import styles from './ManagementPanel.module.css';
import accountStyles from './AccountsPanel.module.css';
import i18n from '../../i18n';
import { statusTable, statusTone, type StatusState, type Tone } from '../../lib/statusTone';
import { Badge, Button } from '../../components/ui';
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
function AccountRow({ account, run, isCurrent, busy, capability, method, remote, refreshAccounts, onOpenProfile, onOpenUsage }: { account: AuthAccount } & AccountRowActions & AccountNavigation) {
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
  const readOnlyCapability = !!capability && !capability.managedLogin;
  const managed = !remote && !readOnlyCapability;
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
  return <li data-account-id={account.id} data-account-state={account.state}>
    <div className={accountStyles.accountHead}>
      <div className={accountStyles.accountIdentity}>
        <strong title={account.label}>{account.label}</strong>
        <p title={`${identityText}${plan}`}>{identityText}{plan}</p>
      </div>
      <div className={accountStyles.accountState}>
        {remote && <span className={accountStyles.readOnlyTag}>{t('tools.accounts.remoteReadOnly')}</span>}
        <Badge tone={accountTone(account.state)} dot={account.state === 'signed_in'} data-state={account.state}>{accountStateLabel(account.state)}</Badge>
      </div>
      {/* Shown for the row under the pointer or the keyboard; the menu has the same. Signing in to an account that is signed out stays in view. */}
      <div className={accountStyles.rowActions}>
        {!pending && managed && <Button variant="ghost" size="sm" disabled={busy} onClick={checkStatus}>{t('tools.accounts.checkStatus')}</Button>}
        {!pending && managed && <Button ref={renameButton} variant="ghost" size="sm" disabled={busy} onClick={startRename}>{t('tools.accounts.rename')}</Button>}
        {account.retiredContexts.length > 0 && canManage && !managing && <Button variant="ghost" size="sm" onClick={() => setManaging(true)}>{t('tools.accounts.viewRetired')}</Button>}
        {canManage && <Button ref={manageButton} variant="ghost" size="sm" aria-expanded={managing} aria-controls={manageId} onClick={() => setManaging(value => !value)}>{t('tools.accounts.manageSummary')}</Button>}
        {!pending && signIn && <Button size="sm" variant={account.state === 'signed_in' ? 'ghost' : 'secondary'} data-needed={account.state !== 'signed_in' || undefined} disabled={busy} onClick={startLogin}>{signInLabel}</Button>}
      </div>
      {canManage && <RowMenu label={t('tools.workspace.rowMenu', { name: account.label })}>
        {!pending && signIn && <button role="menuitem" disabled={busy} onClick={startLogin}><Icon name="user" size={14} /><span>{signInLabel}</span></button>}
        {!pending && managed && <button role="menuitem" disabled={busy} onClick={checkStatus}><Icon name="refresh" size={14} /><span>{t('tools.accounts.checkStatus')}</span></button>}
        {!pending && managed && <button role="menuitem" disabled={busy} onClick={startRename}><Icon name="pencil" size={14} /><span>{t('tools.accounts.rename')}</span></button>}
        <button role="menuitem" onClick={() => setManaging(value => !value)}><Icon name="settings" size={14} /><span>{t('tools.accounts.manageSummary')}</span></button>
      </RowMenu>}
    </div>
    {canManage && renaming && <div className={accountStyles.renameForm}>
      <label>{t('tools.accounts.newName')}<input ref={renameInput} value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing && !busy && renameValue.trim()) { event.preventDefault(); void run(async () => { await native.renameAccount(account.id, account.version, renameValue.trim()); if (isCurrent()) setRenaming(false); }, t('tools.accounts.renamed')); }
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
    {!managed && !remote && readOnlyCapability && account.detail && <p className={accountStyles.readOnlyDetail}>{account.detail}</p>}
    {canManage && managing && <div className={accountStyles.management} id={manageId} role="region" aria-label={t('tools.accounts.managementAria', { label: account.label })}>
      {account.detail && <p>{account.detail}</p>}
      <AccountImpactView account={account} controller={impact} remote={remote} onOpenProfile={onOpenProfile} onOpenUsage={onOpenUsage} />
      <section className={accountStyles.danger} aria-label={t('tools.accounts.dangerTitle')}>
        <h4>{t('tools.accounts.dangerTitle')}</h4>
        <p>{t('tools.accounts.dangerNote')}</p>
        {impact.impact && <p>{t('tools.accounts.dangerImpact', { profiles: impact.impact.profiles.length, scopes: impact.impact.scopes.length, usage: impact.impact.usageReferences.length })}</p>}
        {impact.error && <p>{t('tools.accounts.dangerImpactFailed')}</p>}
        {managed && <div className={accountStyles.dangerActions}>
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
        </div>}
        {pending && <p id={deleteHintId} className={accountStyles.actionHint}>{t('tools.accounts.deleteDisabledHint')}</p>}
      </section>
    </div>}
  </li>;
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
  const [nativeLogins, setNativeLogins] = useState<NativeLoginSnapshot | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [nativeError, setNativeError] = useState('');
  const discoverySequence = useRef(0);
  const remote = state.remote;
  const remoteReads = useRemoteReads(state.remoteTargetId, toolId);
  async function discover(includeQuota = false) {
    // Keep previous quota readings visible while refreshing to avoid flicker.
    const sequence = ++discoverySequence.current;
    setNativeLoading(true);
    if (includeQuota) setQuotaLoading(true);
    setNativeError('');
    try {
      const value = state.remoteTargetId
        ? await remoteReads.native.discoverRemoteNativeLogins(state.remoteTargetId, toolId, { fresh: true })
        : includeQuota ? await native.discoverNativeLogins(toolId, true) : await readNativeLogins(toolId);
      if (!state.remoteTargetId && includeQuota) keepNativeLogins(value, true);
      if (live.current && discoverySequence.current === sequence) {
        setNativeLogins(previous => (!includeQuota && previous?.toolId === value.toolId && previous.nativeQuota && !value.nativeQuota
          ? { ...value, nativeQuota: previous.nativeQuota }
          : value));
      }
    }
    catch (value) { if (live.current && discoverySequence.current === sequence) setNativeError(errorText(value, t('tools.accounts.nativeReadFailed'))); }
    finally {
      if (live.current && discoverySequence.current === sequence) {
        setNativeLoading(false);
        setQuotaLoading(false);
      }
    }
  }
  useEffect(() => {
    setNativeLogins(null); setNativeError(''); setMessage(''); setError(''); setCreating(false); setLabel(metadata?.defaultLabel ?? t('tools.accounts.newAccount')); setMethod('browser');
    if (nativeAvailable && remoteReads.active) void discover();
    return () => { discoverySequence.current++; };
  }, [toolId, remoteReads.identity, remoteReads.active]);
  const isCurrent = () => live.current && currentTool.current === toolId;
  async function run(work: () => Promise<unknown>, notice: string, afterRefresh?: () => Promise<unknown>) { setBusy(true); setError(''); setMessage(''); try { const outcome = await work(); if (outcome === false || !isCurrent()) return; await state.refresh(); if (afterRefresh && isCurrent()) await afterRefresh(); if (isCurrent()) setMessage(notice); } catch (value) { if (!isCurrent()) return; setError(errorText(value, t('tools.accounts.actionFailed'))); } finally { if (isCurrent()) setBusy(false); } }
  const unmanagedNativeLogin = !remote && state.capability?.importNative
    ? nativeLogins?.logins.find(login => login.state === 'signed_in' && !login.managedAccountId) ?? null
    : null;
  const bothEmpty = !!nativeLogins && !nativeLogins.logins.length && !state.loading && !state.accounts.length && !nativeError;
  const suggestedAdoptLabel = unmanagedNativeLogin?.identity?.email ?? unmanagedNativeLogin?.identity?.subject ?? metadata?.defaultLabel ?? t('tools.accounts.newAccount');
  return <section className={styles.panel} aria-label={t('tools.accounts.label')}>
    <div className={`${styles.header} ${accountStyles.panelHead}`}><div><h2>{t('tools.accounts.title')}</h2><p>{metadata?.description ?? t('tools.accounts.defaultDescription')}</p></div>{state.capability?.managedLogin && !remote && <Button size="sm" variant={creating ? 'secondary' : 'primary'} icon={creating ? undefined : <Icon name="plus" size={14} />} aria-expanded={creating} onClick={() => setCreating(value => !value)}>{creating ? t('tools.accounts.collapseAdd') : t('tools.accounts.add')}</Button>}</div>
    <div className={styles.body}>
    {!nativeAvailable && <p role="alert">{t('tools.accounts.nativeOnly')}</p>}
    {nativeError && <p role="alert">{nativeError}</p>}
    {bothEmpty && !creating ? (
      <EmptyState
        icon="monitor"
        title={t('tools.accounts.emptyAllTitle')}
        detail={t('tools.accounts.emptyAllDetail')}
        action={<div className={styles.actions}>
          {state.capability?.managedLogin && !remote && <Button icon={<Icon name="plus" size={14} />} onClick={() => setCreating(true)}>{t('tools.accounts.add')}</Button>}
          <Button variant={state.capability?.managedLogin && !remote ? 'secondary' : 'primary'} loading={nativeLoading} disabled={!remoteReads.active || nativeLoading || !nativeAvailable} onClick={() => void discover()}>{t('tools.accounts.rediscover')}</Button>
        </div>}
      />
    ) : (
      <section className={accountStyles.nativeLogin} aria-label={t('tools.accounts.nativeTitle')}><div className={styles.header}><div><h3>{t('tools.accounts.nativeTitle')}</h3>{!remote && <p>{metadata?.nativeDescription ?? t('tools.accounts.nativeDefaultDescription')}</p>}</div><div className={styles.actions}><span className={accountStyles.readOnlyTag}>{t('tools.accounts.nativeReadOnly')}</span><Button variant="ghost" size="sm" disabled={!remoteReads.active || nativeLoading || !nativeAvailable} onClick={() => void discover()}>{nativeLoading ? t('tools.accounts.nativeChecking') : t('tools.accounts.nativeCheck')}</Button></div></div>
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
            {nativeLogins.nativeQuota && <div className={accountStyles.quotaList}>
              {nativeLogins.nativeQuota.map(({ label: metricLabel, remaining, resetAt }, index) => {
                // Said and drawn as on the configurations: what is left, what is used, a bar of the used share.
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
            {nativeLogins.nativeQuota && <small className={accountStyles.quotaChecked}>{t('tools.accounts.quotaCheckedAt', { time: new Date(nativeLogins.checkedAt * 1000).toLocaleString(i18n.language) })}</small>}
          </section>
        )}
        {nativeLogins && !nativeLogins.logins.length && <p>{t('tools.accounts.nativeEmpty')}</p>}
        {nativeLogins?.logins.map((login, index) => <div className={accountStyles.nativeRow} data-native-login={login.provider} key={`${login.provider}:${login.authKind}:${login.identity?.subject ?? login.identity?.email ?? ''}:${index}`}><div className={accountStyles.nativeIdentity}><strong>{login.identity?.email ?? login.identity?.subject ?? login.provider}</strong><span>{login.identity ? `${login.provider} · ` : ''}{login.authKind === 'provider' ? t('tools.config.chainConnection') : login.authKind === 'oauth' ? 'OAuth' : 'API Key'}{login.identity?.plan && ` · ${login.identity.plan}`}{!login.identity && login.authKind === 'oauth' && login.state === 'signed_in' ? t('tools.accounts.identityMissing') : ''}</span><p>{login.managedAccountId ? t('tools.accounts.managed', { label: state.accounts.find(account => account.id === login.managedAccountId)?.label ?? t('tools.accounts.existingAccount') }) : login.state === 'signed_in' ? t('tools.accounts.unmanagedNote') : login.detail}</p></div><Badge tone={accountTone(login.state)} dot={login.state === 'signed_in'} data-state={login.state}>{login.state === 'signed_in' ? login.authKind === 'api_key' ? t('tools.accounts.badgeConfigured') : t('tools.accounts.badgeSignedIn') : login.state === 'signed_out' ? t('tools.accounts.badgeSignedOut') : accountStateLabel(login.state)}</Badge>{login.state !== 'signed_out' && <details><summary>{t('tools.accounts.detail')}</summary><p>{login.detail}</p></details>}</div>)}
        {unmanagedNativeLogin && !creating && <div className={accountStyles.adoptStrip}>
          <span>{t('tools.accounts.adoptQuickHint')}</span>
          <Button size="sm" variant="secondary" disabled={busy || !nativeAvailable} onClick={() => void run(() => native.adoptNativeAccount(toolId, suggestedAdoptLabel), t('tools.accounts.adopted'), () => discover())}>{t('tools.accounts.adoptQuick')}</Button>
        </div>}
      </section>
    )}
    {creating && <div className={`${styles.create} ${accountStyles.addForm}`}><label>{t('tools.accounts.accountName')}<input value={label} onChange={event => setLabel(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !busy && nativeAvailable && label.trim() && state.capability?.managedLogin && state.capability.methods.length) { event.preventDefault(); void run(async () => { const account = await native.createAccount(toolId, label.trim()); if (!isCurrent()) return; await native.startAccountLogin(account.id, account.version, state.capability!.methods.includes(method) ? method : state.capability!.methods[0]); }, t('tools.accounts.loginRequested')); } }} placeholder={t('tools.accounts.namePlaceholder')} /></label>
      <label>{t('tools.accounts.loginMethod')}<select value={state.capability?.methods.includes(method) ? method : state.capability?.methods[0] ?? ''} onChange={event => setMethod(event.target.value as 'browser' | 'device')}>{state.capability?.methods.map(value => <option key={value} value={value}>{metadata?.methods?.[value] ?? (value === 'device' ? t('tools.accounts.methodDevice') : t('tools.accounts.methodBrowser'))}</option>)}</select></label>
      <p>{metadata?.managedDescription}</p>
      <Button variant="primary" disabled={busy || !nativeAvailable || !label.trim() || !state.capability?.managedLogin || !state.capability.methods.length} onClick={() => void run(async () => { const account = await native.createAccount(toolId, label.trim()); if (!isCurrent()) return; await native.startAccountLogin(account.id, account.version, state.capability!.methods.includes(method) ? method : state.capability!.methods[0]); }, t('tools.accounts.loginRequested'))}>{t('tools.accounts.addAndLogin')}</Button>
      {state.capability?.importNative && <Button disabled={busy || !nativeAvailable || !label.trim()} onClick={() => void run(() => native.adoptNativeAccount(toolId, label), t('tools.accounts.adopted'), () => discover())}>{t('tools.accounts.adopt')}</Button>}
    </div>}
    {(error || state.error) && <p role="alert">{error || state.error}</p>}{message && <p role="status">{message}</p>}
    {(!bothEmpty || creating) && <>
      <div className={styles.sectionTitle}><h3>{t('tools.accounts.managedTitle')}</h3><span>{t('tools.accounts.count', { count: state.accounts.length })}</span>{remote && <span className={accountStyles.readOnlyTag}>{t('tools.accounts.remoteReadOnly')}</span>}</div>
      {state.capability && !state.capability.managedLogin && state.capability.reason && <p className={styles.readonlyNote}>{state.capability.reason}</p>}
      {state.loading ? <AccountListSkeleton /> : state.accounts.length === 0 && <p className={styles.empty}>{state.capability?.managedLogin ? t('tools.accounts.emptyManaged') : t('tools.accounts.emptyReadonly')}</p>}
      <ul className={styles.list}>{state.accounts.map(account => <AccountRow key={account.id} account={account} run={run} isCurrent={isCurrent} busy={busy} capability={state.capability} method={method} remote={remote} refreshAccounts={state.refresh} onOpenProfile={onOpenProfile} onOpenUsage={onOpenUsage} />)}</ul>
    </>}
    {state.capability && <details className={styles.compatibility}><summary>{t('tools.accounts.compatibility')}</summary><p>{state.capability.reason}</p></details>}
    </div>
  </section>;
}
