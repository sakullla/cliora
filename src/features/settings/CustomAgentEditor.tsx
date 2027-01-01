import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { acp } from '../../lib/native';
import { modLabel } from '../../lib/shortcut';
import { useImeGuard } from '../../lib/useImeGuard';
import type { AcpCustomAgent, AcpCustomAgentEnvVar } from '../../types/acp';
import { commandPreview, CustomAgentReview, type AgentReview } from './CustomAgentReview';
import { SettingsSubView } from './SettingsLayout';
import fields from './RemoteHosts.module.css';
import styles from './AcpCustomAgents.module.css';

type EnvRow = { id: number; key: string; value: string; ref: string | null; secure: boolean };

function initialDraft(agent: AcpCustomAgent | null) {
  return {
    name: agent?.name ?? '',
    command: agent?.command ?? '',
    args: agent?.args.join('\n') ?? '',
    cwd: agent?.cwd ?? '',
    probeCapabilities: agent?.probeCapabilities ?? true,
    enabled: agent?.enabled ?? false,
    sourceUrl: agent?.sourceUrl ?? '',
    packageSpec: agent?.packageSpec ?? '',
    version: agent?.version ?? '',
    description: agent?.description ?? '',
    env: (agent?.env ?? []).map((row, id): EnvRow => ({
      id, key: row.key, value: row.value ?? '', ref: row.credentialReference || null, secure: !!row.credentialReference,
    })),
  };
}

type Draft = ReturnType<typeof initialDraft>;

function validLine(value: string) {
  return !/[\u0000-\u001f\u007f-\u009f]/.test(value.trim());
}

function sameLaunch(a: Draft, b: Draft) {
  return a.command === b.command && a.args === b.args && a.cwd === b.cwd && a.packageSpec === b.packageSpec
    && a.sourceUrl === b.sourceUrl && a.version === b.version && JSON.stringify(a.env) === JSON.stringify(b.env);
}

export function CustomAgentEditor({ agent, onCancel, onSaved }: {
  agent: AcpCustomAgent | null;
  onCancel: () => void;
  onSaved: (saved: AcpCustomAgent) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const ime = useImeGuard();
  const [initial] = useState(() => initialDraft(agent));
  const [draft, setDraft] = useState(initial);
  const nextId = useRef(initial.env.length);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false);
  const [showing, setShowing] = useState<number | null>(null);
  const [review, setReview] = useState<AgentReview | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const dirty = JSON.stringify(initial) !== JSON.stringify(draft);
  const args = agent && draft.args === initial.args ? agent.args : draft.args.split('\n').map(line => line.trim()).filter(Boolean);
  const cmd = commandPreview(draft.command.trim(), args);
  const issues = new Map<string, string>();
  const seen = new Set<string>();
  if (!draft.name.trim() || !validLine(draft.name)) issues.set('name', t('settings.acpCustomAgents.invalidName'));
  if (!draft.command.trim() || !validLine(draft.command) || /[;|&\x60$]/.test(draft.command)) {
    issues.set('command', t('settings.acpCustomAgents.invalidCommand'));
  }
  if (args.length > 64 || args.some(arg => arg.includes('\0') || [...arg].length > 2048)) issues.set('args', t('settings.acpCustomAgents.invalidArgs'));
  for (const key of ['cwd', 'sourceUrl', 'packageSpec', 'version', 'description'] as const) {
    if (!validLine(draft[key])) issues.set(key, t('settings.acpCustomAgents.invalidLine'));
  }
  for (const row of draft.env) {
    const key = row.key.trim();
    if (!/^[a-z_][a-z0-9_]{0,127}$/i.test(key)) issues.set('key' + row.id, t('settings.acpCustomAgents.invalidKey'));
    else if (seen.has(key)) issues.set('key' + row.id, t('settings.acpCustomAgents.duplicateKey'));
    if (row.secure && !row.ref && !row.value) issues.set('value' + row.id, t('settings.acpCustomAgents.needSecret'));
    seen.add(key);
  }

  useLayoutEffect(() => { form.current?.querySelector('input')?.focus({ preventScroll: true }); }, []);

  function patch(change: Partial<Draft>) {
    setDraft(current => ({ ...current, ...change }));
    setError('');
  }

  function updateRow(row: EnvRow, change: Partial<EnvRow>) {
    patch({ env: draft.env.map(item => item.id === row.id ? { ...item, ...change } : item) });
  }

  function focusField(key: string) {
    requestAnimationFrame(() => {
      const field = document.getElementById(id + '-' + key);
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: 'nearest' });
    });
  }

  function fieldProps(key: string) {
    return {
      id: id + '-' + key,
      'aria-invalid': tried && issues.has(key) ? true : undefined,
      'aria-describedby': tried && issues.has(key) ? id + '-issue-' + key : undefined,
    };
  }

  function issue(key: string) {
    return tried && issues.has(key) && <small className={styles.invalid} id={id + '-issue-' + key}>{issues.get(key)}</small>;
  }

  async function cancel() {
    if (pending.current || review) return;
    if (!dirty || await confirmAction(t('settings.acpCustomAgents.discardMessage'), () => !pending.current && !!form.current, {
      title: t('settings.acpCustomAgents.discardTitle'), confirmLabel: t('settings.acpCustomAgents.discard'), destructive: true,
    })) onCancel();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || review || ime.composingRef.current) return;
    setTried(true);
    setShowing(null);
    setError('');
    const invalid = issues.keys().next().value;
    if (invalid) {
      if (['sourceUrl', 'packageSpec', 'version', 'description'].includes(invalid)) setAdvanced(true);
      focusField(invalid);
      return;
    }
    // Values destined for the credential store must never enter the agent
    // document, the launch summary or the command review.
    const env: AcpCustomAgentEnvVar[] = draft.env.map(row => ({
      key: row.key.trim(), value: row.secure ? null : row.value, credentialReference: row.ref,
    }));
    const payload: AcpCustomAgent = {
      id: agent?.id ?? '', updatedAt: agent?.updatedAt ?? 0, name: draft.name.trim(), command: draft.command.trim(),
      args, cwd: draft.cwd.trim() || null, env, enabled: draft.enabled, probeCapabilities: draft.probeCapabilities,
      confirmed: !!agent?.confirmed && sameLaunch(draft, initial),
      sourceUrl: draft.sourceUrl.trim() || null, packageSpec: draft.packageSpec.trim() || null,
      version: draft.version.trim() || null, description: draft.description.trim() || null,
    };
    async function save(confirmed: boolean) {
      if (pending.current) return;
      pending.current = true;
      setBusy(true);
      try {
        const secrets = Object.fromEntries(draft.env.filter(row => row.secure && !row.ref).map(row => [row.key.trim(), row.value]));
        const saved = await acp.saveCustomAgent({ ...payload, confirmed }, secrets);
        onSaved(saved);
      } finally {
        pending.current = false;
        setBusy(false);
      }
    }
    if (payload.enabled && !payload.confirmed) {
      setReview({
        ...payload, action: 'enable', keys: env.map(row => row.key),
        previous: agent ? commandPreview(agent.command, agent.args) : undefined, onConfirm: () => save(true),
      });
    } else {
      try {
        await save(payload.confirmed);
      } catch (failure) {
        setError(formatFailure(failure, t('settings.acpCustomAgents.saveFailed'), t('settings.acpCustomAgents.retryHint')));
      }
    }
  }

  return <>
    <SettingsSubView title={t(agent ? 'settings.acpCustomAgents.edit' : 'settings.acpCustomAgents.add')}
      backDisabled={busy || !!review} hidden={!!review} onBack={() => void cancel()}>
      <form id={id} ref={form} data-agent-editor="" noValidate onSubmit={event => void submit(event)} autoComplete="off"
        onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.reset}
        onKeyDown={event => {
          if (ime.isImeEvent(event)) {
            event.stopPropagation();
            if (!event.nativeEvent.isComposing && (event.key === 'Enter' || event.key === 'Escape')) event.preventDefault();
          } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
        }}
      >
        <fieldset className={styles.form} disabled={busy}>
          <div className={styles.pair}>
            <label className={fields.field}>
              <span>{t('settings.acpCustomAgents.name')}</span>
              <input {...fieldProps('name')} required value={draft.name} maxLength={120} placeholder={t('settings.acpCustomAgents.namePlaceholder')} onChange={e => patch({ name: e.target.value })} />
              {issue('name')}
            </label>
            <label className={fields.field}>
              <span>{t('settings.acpCustomAgents.command')}</span>
              <input {...fieldProps('command')} required value={draft.command} maxLength={512} spellCheck={false} placeholder={t('settings.acpCustomAgents.commandPlaceholder')} onChange={e => patch({ command: e.target.value })} />
              {issue('command')}
            </label>
          </div>
          <div className={styles.pair}>
            <label className={fields.field}>
              <span>{t('settings.acpCustomAgents.args')}</span>
              <textarea {...fieldProps('args')} rows={3} value={draft.args} spellCheck={false} placeholder={t('settings.acpCustomAgents.argsPlaceholder')} onChange={e => patch({ args: e.target.value })} />
              {issue('args')}
            </label>
            <label className={fields.field}>
              <span>{t('settings.acpCustomAgents.cwd')}</span>
              <input {...fieldProps('cwd')} value={draft.cwd} maxLength={1024} spellCheck={false} placeholder={t('settings.acpCustomAgents.cwdPlaceholder')} onChange={e => patch({ cwd: e.target.value })} />
              {issue('cwd')}
              <small className={styles.confirmNote}>{t('settings.acpCustomAgents.hint')}</small>
            </label>
          </div>
          {draft.command.trim() && <code className={styles.preview} aria-label={t('settings.acpCustomAgents.confirmCommand')}><Icon name="terminal" size={15} /><span>{cmd}</span></code>}
          <div className={styles.checkboxGroup}>
            {(['enabled', 'probeCapabilities'] as const).map(key => <label key={key} className={styles.checkboxField} data-agent-checkbox={key}>
              <input type="checkbox" checked={draft[key]} onChange={e => patch({ [key]: e.target.checked })} />
              <span>{t(key === 'enabled' ? 'settings.acpCustomAgents.enableAfter' : 'settings.acpCustomAgents.probeCapabilities')}</span>
            </label>)}
          </div>
          <div className={styles.variables}>
            <div className={styles.line}>
              <strong>{t('settings.acpCustomAgents.envTitle')}</strong>
              <Button size="sm" id={id + '-add'} disabled={draft.env.length >= 64} icon={<Icon name="plus" size={14} />} onClick={() => {
                const key = nextId.current++;
                patch({ env: [...draft.env, { id: key, key: '', value: '', ref: null, secure: true }] });
                focusField('key' + key);
              }}>{t('settings.acpCustomAgents.envAdd')}</Button>
            </div>
            {!!draft.env.length && <p className={styles.confirmNote}>{t('settings.acpCustomAgents.envHint')}</p>}
            {draft.env.map((row, i) => {
              const revealed = showing === row.id;
              const reveal = t(revealed ? 'settings.acpCustomAgents.hideValue' : 'settings.acpCustomAgents.showValue');
              const next = draft.env[i + 1] ?? draft.env[i - 1];
              const name = row.key.trim() || String(i + 1);
              return <div key={row.id} className={styles.envRow} data-agent-env="">
                <div className={fields.field}>
                  <input {...fieldProps('key' + row.id)} aria-label={t('settings.acpCustomAgents.envKeyPlaceholder') + ' ' + (i + 1)}
                    value={row.key} maxLength={128} spellCheck={false} placeholder={t('settings.acpCustomAgents.envKeyPlaceholder')}
                    onChange={e => updateRow(row, { key: e.target.value })} />
                  {issue('key' + row.id)}
                </div>
                {row.ref ? <div className={styles.saved}>
                  <Icon name="lock" size={14} /><span>{t('settings.acpCustomAgents.envSecretBadge')}</span>
                  <Button size="sm" onClick={() => {
                    updateRow(row, { ref: null, value: '', secure: true });
                    focusField('value' + row.id);
                  }}>{t('settings.acpCustomAgents.replaceSecret')}</Button>
                </div> : <>
                  <div className={fields.field}>
                    <div className={styles.valueField}>
                      <input {...fieldProps('value' + row.id)} aria-label={t('settings.acpCustomAgents.envValuePlaceholder') + ' ' + name}
                        type={revealed ? 'text' : 'password'} autoComplete="new-password" value={row.value} spellCheck={false}
                        placeholder={t('settings.acpCustomAgents.envValuePlaceholder')}
                        onChange={e => updateRow(row, { value: e.target.value })} />
                      <IconButton size="sm" variant="ghost" aria-label={reveal} title={reveal} aria-pressed={revealed}
                        onClick={() => setShowing(revealed ? null : row.id)} icon={<Icon name={revealed ? 'eyeOff' : 'eye'} size={15} />} />
                    </div>
                    {issue('value' + row.id)}
                  </div>
                  <label className={styles.checkboxField} data-plain={!row.secure || undefined}>
                    <input type="checkbox" checked={row.secure} aria-label={t('settings.acpCustomAgents.envStoreSecret') + ' ' + name}
                      onChange={e => updateRow(row, { secure: e.target.checked })} />
                    {t(row.secure ? 'settings.acpCustomAgents.envStoreSecret' : 'settings.acpCustomAgents.plain')}
                  </label>
                </>}
                <IconButton aria-label={t('settings.acpCustomAgents.delete') + ' ' + name} title={t('settings.acpCustomAgents.delete')}
                  className={styles.remove} icon={<Icon name="trash" size={15} />} onClick={() => {
                    patch({ env: draft.env.filter(item => item.id !== row.id) });
                    focusField(next ? 'key' + next.id : 'add');
                  }} />
              </div>;
            })}
          </div>

          <details className={styles.disclosure} open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}>
            <summary><Icon name="chevronRight" size={15} />{t('settings.acpCustomAgents.more')}</summary>
            <div className={styles.pair}>
              {(['sourceUrl', 'packageSpec', 'version', 'description'] as const).map(key => <label className={fields.field} key={key}>
                <span>{t(key === 'description' ? 'settings.acpCustomAgents.descriptionField' : `settings.acpCustomAgents.${key}`)}</span>
                <input {...fieldProps(key)} value={draft[key]} maxLength={key === 'version' ? 128 : 1024} spellCheck={false} onChange={e => patch({ [key]: e.target.value })} />
                {issue(key)}
              </label>)}
            </div>
          </details>
        </fieldset>
        <div className={styles.stickyFooter}>
          {error ? <p role="alert" className={styles.failure}>{error}</p>
            : <span className={styles.confirmNote}>{t('common.document.saveHint', { mod: modLabel })}</span>}
          {!error && <span className="dialog-footer-gap" />}
          <Button disabled={busy} onClick={() => void cancel()}>{t('settings.acpCustomAgents.cancel')}</Button>
          <Button variant="primary" type="submit" loading={busy} disabled={!!review} data-dialog-save="">
            {t(draft.enabled && !(agent?.confirmed && sameLaunch(initial, draft)) ? 'settings.acpCustomAgents.review' : 'settings.acpCustomAgents.save')}
          </Button>
        </div>
      </form>
    </SettingsSubView>
    {review && <CustomAgentReview target={review} onClose={() => setReview(null)} />}
  </>;
}
