import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { hostAddress as address } from '../../lib/hostList';
import { native, nativeAvailable } from '../../lib/native';
import type { RemoteTarget } from '../../types/remote';
import { RemoteAgentRecovery } from '../remote/RemoteAgentRecovery';
import { ConnectionDialog, type ConnectionBusy } from './ConnectionDialog';
import type { HostTest as TestState } from './RemoteHostList';
import type { PasswordStatus } from './RemoteHosts';
import styles from './RemoteHosts.module.css';

type AuthMethod = RemoteTarget['authMethod'];
type Draft = {
  host: string; port: string; user: string; name: string; authMethod: AuthMethod; password: string;
  identityFile: string; sshConfig: string; defaultPath: string; enabled: boolean;
};

function draftFrom(target: RemoteTarget | null): Draft {
  return {
    name: target?.name === target?.host ? '' : target?.name ?? '', host: target?.host ?? '', port: String(target?.port ?? 22),
    user: target?.user ?? 'root', authMethod: target?.authMethod ?? 'password', password: '',
    identityFile: target?.identityFile ?? '', sshConfig: target?.sshConfig ?? '', defaultPath: target?.defaultPath ?? '',
    enabled: target?.enabled ?? true,
  };
}

/** Only split an address, never accept shell switches or a password in the user field. */
function splitAddress(raw: string): Partial<Draft> | null {
  const match = /^(?:ssh:\/\/)?(?:([^@:\s/\\]+)@)?(\[[0-9a-f:.]+\]|[^@:\s/\\?#]+)(?::(\d{1,5}))?$/i.exec(raw.trim());
  if (!match || (!match[1] && !match[3] && match[2] === raw.trim())) return null;
  return { host: match[2].replace(/^\[|\]$/g, ''), ...(match[1] && { user: match[1] }), ...(match[3] && { port: match[3] }) };
}

function badText(value: string, maxBytes: number) {
  return /[\u0000-\u001f\u007f-\u009f]/.test(value) || new TextEncoder().encode(value).length > maxBytes;
}

export function RemoteHostEditor({ target, passwordSaved, onCancel, onSaved, onRetry }: {
  target: RemoteTarget | null;
  passwordSaved: PasswordStatus | undefined;
  onCancel: (refresh: boolean) => void;
  onSaved: (target: RemoteTarget, passwordSaved: boolean) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const [initial] = useState(() => draftFrom(target));
  const [draft, setDraft] = useState(initial);
  const [showPassword, setShowPassword] = useState(false);
  const [moreOpen, setMoreOpen] = useState(Boolean(initial.defaultPath || initial.name || initial.sshConfig || !initial.enabled));
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState<ConnectionBusy>('');
  const [result, setResult] = useState<TestState | null>(null);
  const [saveId] = useState(() => target?.id || crypto.randomUUID());
  const hostRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const revision = useRef(0);
  const testRequest = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const failedSave = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    hostRef.current?.focus({ preventScroll: true });
    return () => { alive.current = false; testRequest.current?.abort(); };
  }, []);
  function cancelTest() {
    testRequest.current?.abort();
    testRequest.current = null;
    setBusy('');
    setResult(null);
  }

  const host = draft.host.trim();
  const port = Number(draft.port);
  const user = draft.user.trim();
  const usingPassword = draft.authMethod === 'password';
  const readingPassword = passwordSaved === undefined;
  const readFailed = passwordSaved === 'failed';
  const dirty = (Object.keys(initial) as (keyof Draft)[]).some(key => draft[key] !== initial[key]);
  const errors = {
    host: !host || /[\s/\\@]/.test(host) || badText(host, 253) || /^(?!.*:.*:).*:/.test(host) ? t('settings.remoteSsh.hostRequired') : '',
    port: !/^\d+$/.test(draft.port) || !Number.isInteger(port) || port < 1 || port > 65535 ? t('settings.remoteSsh.invalidPort') : '',
    user: !user || /[\s/\\@]/.test(user) || badText(user, 64) ? t('settings.remoteSsh.userRequired') : '',
    password: usingPassword && !draft.password && passwordSaved !== true
      ? t(readingPassword ? 'settings.remoteSsh.reading' : readFailed ? 'settings.remoteSsh.readFailed' : 'settings.remoteSsh.passwordRequired')
      : usingPassword && new TextEncoder().encode(draft.password).length > 1024 ? t('settings.remoteSsh.passwordLong') : '',
    identityFile: !usingPassword && badText(draft.identityFile.trim(), 4096) ? t('settings.remoteSsh.pathInvalid') : '',
    name: badText(draft.name.trim() || host, 120) ? t('settings.remoteSsh.nameInvalid') : '',
    defaultPath: badText(draft.defaultPath.trim(), 4096) ? t('settings.remoteSsh.pathInvalid') : '',
    sshConfig: badText(draft.sshConfig.trim(), 4096) ? t('settings.remoteSsh.pathInvalid') : '',
  };
  const preview = !errors.host && !errors.user && !errors.port ? address({ user, host, port }) : '';
  const reuse = !!target && usingPassword && passwordSaved === true && !draft.password
    && (preview !== address(target) || draft.sshConfig.trim() !== initial.sshConfig);
  const removesPassword = initial.authMethod === 'password' && !!target && !usingPassword && passwordSaved !== false;

  function set(patch: Partial<Draft>) {
    if (saving.current) return;
    revision.current++;
    if (testRequest.current) cancelTest();
    if (patch.authMethod) setShowPassword(false);
    setDraft(old => ({ ...old, ...patch }));
    setResult(null);
  }

  function valid() {
    setSubmitted(true);
    const invalid = (Object.keys(errors) as (keyof typeof errors)[]).find(key => !!errors[key]);
    if (!invalid) return true;
    if (['name', 'defaultPath', 'sshConfig'].includes(invalid)) setMoreOpen(true);
    requestAnimationFrame(() => {
      const field = document.getElementById(formId + '-' + invalid);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
    });
    return false;
  }

  function toTarget(): RemoteTarget {
    return {
      id: target?.id ?? '', name: draft.name.trim() || host, host, port, user, authMethod: draft.authMethod,
      identityFile: usingPassword ? null : draft.identityFile.trim() || null, sshConfig: draft.sshConfig.trim() || null,
      defaultPath: draft.defaultPath.trim() || null, enabled: draft.enabled, createdAt: 0, updatedAt: 0,
    };
  }

  async function review(action: 'save' | 'test') {
    const previous = revision.current;
    const current = () => alive.current && revision.current === previous;
    if (reuse && target) {
      return confirmAction(t('settings.remoteSsh.reuseMessage', { old: address(target), next: preview }), current, {
        title: t('settings.remoteSsh.reuseTitle'), confirmLabel: t(action === 'save' ? 'settings.remoteSsh.save' : 'settings.remoteSsh.test'),
      });
    }
    if (removesPassword && action === 'save') {
      return confirmAction(t('settings.remoteSsh.removeMessage'), current, {
        title: t('settings.remoteSsh.removeTitle'), confirmLabel: t('settings.remoteSsh.switchKey'), destructive: true,
      });
    }
    return true;
  }

  async function save() {
    if (busy || saving.current || !valid() || !await review('save') || !alive.current || saving.current) return;
    saving.current = true;
    setBusy('save');
    setShowPassword(false);
    setResult(null);
    try {
      const password = usingPassword ? draft.password : '';
      // A credential write can fail after the target record succeeded. Retry
      // with the same identity, even when creating a host.
      const saved = await native.saveRemoteTarget({ ...toTarget(), id: saveId }, password || null);
      if (alive.current) onSaved(saved, !!password);
    } catch (error) {
      failedSave.current = true;
      if (alive.current) setResult({ state: 'failed', detail: formatFailure(error, t('settings.remoteSsh.saveFailed'), t('settings.remoteSsh.retryHint')) });
    } finally {
      saving.current = false;
      if (alive.current) setBusy('');
    }
  }

  async function test() {
    if (busy || !valid() || !await review('test') || !alive.current || testRequest.current || saving.current) return;
    const controller = new AbortController();
    const testedRevision = revision.current;
    testRequest.current = controller;
    const current = () => alive.current && !controller.signal.aborted && testRequest.current === controller && revision.current === testedRevision;
    setBusy('test');
    setShowPassword(false);
    setResult({ state: 'running' });
    try {
      const probe = await native.testRemoteTarget(toTarget(), usingPassword ? draft.password || null : null, { signal: controller.signal });
      if (!current()) return;
      const rttPart = typeof probe.rttMs === 'number' ? t('settings.sshImport.rttMs', { ms: probe.rttMs }) : '';
      const okDetail = [rttPart, probe.system?.trim() || t('settings.remoteSsh.ready')].filter(Boolean).join(' · ');
      setResult(probe.reachable
        ? { state: 'ok', detail: okDetail, rttMs: probe.rttMs ?? null }
        : { state: 'failed', stage: probe.stage || null, detail: probe.detail?.trim() || t('settings.remoteSsh.testFailed') });
    } catch (error) {
      if (current()) setResult({ state: 'failed', detail: formatFailure(error, t('settings.remoteSsh.testFailed'), t('settings.remoteSsh.retryHint')), error });
    } finally {
      if (current()) { testRequest.current = null; setBusy(''); }
    }
  }

  async function pickFile(field: 'identityFile' | 'sshConfig') {
    const previous = revision.current;
    try {
      const value = await open({ directory: false, multiple: false,
        title: t(field === 'identityFile' ? 'settings.remoteSsh.pickIdentityFile' : 'settings.remoteSsh.config') });
      if (typeof value === 'string' && alive.current && previous === revision.current) set({ [field]: value });
    } catch {
      if (alive.current) setResult({ state: 'failed', detail: t('settings.remoteSsh.pickFailed') });
    }
  }

  function field(key: keyof typeof errors) {
    const invalid = submitted && !!errors[key];
    return {
      id: formId + '-' + key,
      value: draft[key],
      autoComplete: 'off',
      spellCheck: false,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? formId + '-error-' + key : undefined,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => set({ [key]: event.target.value }),
    };
  }

  function error(key: keyof typeof errors) {
    return submitted && errors[key] ? <small id={formId + '-error-' + key} className={styles.fieldError}>{errors[key]}</small> : null;
  }

  function fileField(key: 'identityFile' | 'sshConfig') {
    return <div className={styles.field} data-span="secret">
      <label htmlFor={formId + '-' + key}>{t(key === 'identityFile' ? 'settings.remoteSsh.keyFile' : 'settings.remoteSsh.config')}</label>
      <span className={styles.filePick}>
        <input {...field(key)} placeholder={t(key === 'identityFile' ? 'settings.remoteSsh.keyFilePlaceholder' : 'settings.remoteSsh.configPlaceholder')} />
        {nativeAvailable && <Button variant="ghost" size="sm" onClick={() => void pickFile(key)}>{t('settings.remoteSsh.browse')}</Button>}
      </span>
      {error(key)}
    </div>;
  }

  const outcome = result?.state === 'failed' && extractRemoteAgentFailure(result.error)
    ? <RemoteAgentRecovery compact error={result.error} onRetry={() => void test()} />
    : result && <p className={styles.result} data-tone={result.state} role="status">
      {result.state === 'running' ? <span className="spinner" aria-hidden="true" /> : <Icon name={result.state === 'ok' ? 'check' : 'alert'} size={14} />}
      {result.state === 'running' ? t('settings.remoteSsh.testing') : result.state === 'ok'
        ? t('settings.remoteSsh.testOk') + ' · ' + result.detail : result.detail}
    </p>;

  return <ConnectionDialog title={t(target ? 'settings.remoteSsh.editHost' : 'settings.remoteSsh.newHost')}
    busy={busy} dirty={dirty} result={outcome} onSave={() => void save()} onTest={() => void test()}
    onCancelTest={cancelTest} onCancel={() => onCancel(failedSave.current)}>
    <div className={styles.grid}>
      <label className={styles.field} data-span="host">
        <span>{t('settings.remoteSsh.address')}</span>
        <input {...field('host')} ref={hostRef} placeholder={t('settings.remoteSsh.pasteAddress')}
          onPaste={event => {
            const input = event.currentTarget;
            if (input.value && (input.selectionStart !== 0 || input.selectionEnd !== input.value.length)) return;
            const parts = splitAddress(event.clipboardData.getData('text'));
            if (parts) { event.preventDefault(); set(parts); }
          }} />
        {error('host')}
      </label>
      <label className={styles.field} data-span="port">
        <span>{t('settings.remoteSsh.port')}</span>
        <input {...field('port')} inputMode="numeric" />
        {error('port')}
      </label>
      <label className={styles.field} data-span="user">
        <span>{t('settings.remoteSsh.user')}</span>
        <input {...field('user')} />
        {error('user')}
      </label>
      <div className={styles.field} data-span="auth">
        <span>{t('settings.remoteSsh.authMethod')}</span>
        <Segmented fullWidth label={t('settings.remoteSsh.authMethod')} value={draft.authMethod} onChange={method => set({ authMethod: method })}
          options={(['password', 'key'] as AuthMethod[]).map(method => ({
            value: method, icon: <Icon name={method === 'password' ? 'lock' : 'shield'} size={14} />,
            label: t(method === 'password' ? 'settings.remoteSsh.authPassword' : 'settings.remoteSsh.authKey'),
          }))} />
      </div>
      {usingPassword ? <div className={styles.field} data-span="secret">
        <label htmlFor={formId + '-password'}>{t('settings.remoteSsh.password')}</label>
        <span className={styles.inputGroup}>
          <input {...field('password')} type={showPassword ? 'text' : 'password'} autoComplete="new-password"
            placeholder={t(readingPassword ? 'settings.remoteSsh.reading' : passwordSaved === true ? 'settings.remoteSsh.passwordSaved' : 'settings.remoteSsh.passwordPlaceholder')} />
          <IconButton size="sm" className={styles.inline} aria-label={t(showPassword ? 'settings.remoteSsh.hidePassword' : 'settings.remoteSsh.showPassword')}
            icon={<Icon name={showPassword ? 'eyeOff' : 'eye'} size={15} />} onClick={() => setShowPassword(value => !value)} />
        </span>
        {readFailed && !draft.password
          ? <span id={formId + '-error-password'} className={styles.retry} role="alert">{t('settings.remoteSsh.readFailed')}
            <Button size="sm" onClick={onRetry}>{t('settings.remoteSsh.retry')}</Button>
          </span>
          : error('password') ?? <small className={styles.hint}><Icon name="lock" size={12} />{t('settings.remoteSsh.passwordNote')}</small>}
      </div> : fileField('identityFile')}
    </div>
    {preview && <div className={styles.preview}>
      <Icon name="terminal" size={15} /><span>{t('settings.remoteSsh.connectAs')}</span><code>{preview}</code>
    </div>}
    {(reuse || removesPassword) && <p className={styles.warning} role="status">
      <Icon name="alert" size={14} />{t(reuse ? 'settings.remoteSsh.reuseHint' : 'settings.remoteSsh.removeMessage')}
    </p>}
    <div className={styles.more}>
      <Button variant="ghost" size="sm" className={styles.moreToggle} aria-expanded={moreOpen}
        icon={<Icon name="chevronRight" size={13} />} onClick={() => setMoreOpen(value => !value)}>{t('settings.remoteSsh.advanced')}</Button>
      {moreOpen && <div className={styles.grid}>
        <label className={styles.field} data-span="half">
          <span>{t('settings.remoteSsh.name')}</span>
          <input {...field('name')} placeholder={host || t('settings.remoteSsh.namePlaceholder')} />
          {error('name')}
        </label>
        <label className={styles.field} data-span="half">
          <span>{t('settings.remoteSsh.path')}</span>
          <input {...field('defaultPath')} placeholder={t('settings.remoteSsh.pathPlaceholder')} />
          {error('defaultPath')}
        </label>
        {fileField('sshConfig')}
        {target && <label className={styles.enabled}>
          <input type="checkbox" checked={draft.enabled} onChange={event => set({ enabled: event.target.checked })} />
          {t('settings.remoteSsh.active')}
        </label>}
      </div>}
    </div>
  </ConnectionDialog>;
}
