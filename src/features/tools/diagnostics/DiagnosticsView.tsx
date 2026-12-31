import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { StatusBanner } from '../../../components/StatusBanner';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, StatePanel } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import { errorMessage } from '../../../lib/feedback';
import { native } from '../../../lib/native';
import { displayPath } from '../../../lib/paths';
import { focusPageHeading } from '../../../lib/uiNavigation';
import type { AdapterDescriptor } from '../../../types/native';
import type { WorkspaceOpenIntent } from '../ToolWorkspace';
import { FINDING_CATEGORIES, findings, type Finding, type FindingAction } from './doctorModel';
import { busy as isBusy, createDoctorRun, stageOf, unchecked } from './doctorRun';
import { LocalRecovery } from './LocalRecovery';
import { ToolFacts } from './ToolFacts';
import styles from './Diagnostics.module.css';

/**
 * The diagnostics of all enabled CLIs, a view of its own in place of the tools page. It checks one CLI
 * after the other, only reads, and ends with the view: leaving it starts no further check.
 */
export function DiagnosticsView({ tools, firstToolId, projectPath, remoteTargetId, hostName, onBack, onOpenTool, onManageTools }: {
  tools: AdapterDescriptor[];
  /** The CLI it was opened from is checked first. */
  firstToolId?: string | null;
  /** Set when it was opened for one project; otherwise the global configuration is checked. */
  projectPath?: string | null;
  remoteTargetId: string;
  hostName: string;
  onBack: () => void;
  onOpenTool: (toolId: string, intent: WorkspaceOpenIntent) => void;
  onManageTools: () => void;
}) {
  const { t } = useTranslation();
  const remote = remoteTargetId !== 'local';
  const path = remote ? null : projectPath || null;
  const [run] = useState(() => createDoctorRun(toolId => native.runDoctor(toolId, projectPathRef.current)));
  const projectPathRef = useRef(path); projectPathRef.current = path;
  const state = useSyncExternalStore(run.subscribe, run.state);
  const queue = useMemo(() => [...tools].sort((a, b) => Number(b.id === firstToolId) - Number(a.id === firstToolId)).map(({ id, name }) => ({ id, name })), [tools, firstToolId]);
  const queueKey = JSON.stringify(queue);
  const [recovering, setRecovering] = useState(false);
  const recoveryOpener = useRef<HTMLElement | null>(null);
  const [okOpen, setOkOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const [linkError, setLinkError] = useState('');
  const copyTimer = useRef(0);
  useEffect(() => {
    focusPageHeading();
    return () => window.clearTimeout(copyTimer.current);
  }, []);
  useEffect(() => {
    if (remote) return;
    run.start(queue);
    return run.dispose;
  }, [run, remote, queueKey, path]);
  // A restore changed files: every CLI is read again as soon as the list is back in view.
  useEffect(() => {
    if (state.expired && !recovering && !remote) run.start(queue);
  }, [state.expired, recovering]);

  const list = useMemo(() => findings(state.checked.values(), (toolId, place) => {
    const tool = tools.find(item => item.id === toolId);
    if (!tool) return false;
    return place === 'accounts' ? tool.management?.accounts ?? true : place === 'mcp' ? tool.management?.mcp ?? true : true;
  }, state.sharedSince), [state.checked, state.sharedSince, tools]);
  const groups = { fix: list.filter(item => item.group === 'fix'), review: list.filter(item => item.group === 'review'), ok: list.filter(item => item.group === 'ok') };
  const running = isBusy(state);
  const left = running ? [] : unchecked(state);
  const failed = state.tools.filter(tool => state.failures.has(tool.id));
  const toolName = (id: string | null) => tools.find(tool => tool.id === id)?.name ?? '';
  const scope = path ? { scope: 'project' as const, projectPath: path } : { scope: 'global' as const };

  function wording(item: Finding, part: 'title' | 'impact') {
    const values = { tool: item.toolName || toolName(item.toolId), name: item.text.name };
    if (item.text.known) return t(`tools.doctor.items.${item.text.known}.${part}`, values);
    const category = (FINDING_CATEGORIES as readonly string[]).includes(item.category) ? item.category : 'other';
    const subject = [values.tool, t(`tools.doctor.categories.${category}`)].filter(Boolean).join(' · ');
    return t(`tools.doctor.unknown.${item.group}.${part}`, { subject });
  }
  function act(action: FindingAction, key: string) {
    const toolId = action.toolId ?? '';
    switch (action.kind) {
      case 'install': onOpenTool(toolId, { resource: 'config', openInstall: true, ...scope }); break;
      case 'config': onOpenTool(toolId, { resource: 'config', ...scope }); break;
      case 'accounts': onOpenTool(toolId, { resource: 'accounts', ...scope }); break;
      case 'mcp': onOpenTool(toolId, { resource: 'mcp', ...scope }); break;
      case 'recovery':
        recoveryOpener.current = document.activeElement as HTMLElement | null;
        setRecovering(true);
        requestAnimationFrame(focusPageHeading);
        break;
      case 'copy':
        void writeClipboard(action.command!).then(ok => {
          if (!ok) return;
          window.clearTimeout(copyTimer.current);
          setCopied(key);
          copyTimer.current = window.setTimeout(() => setCopied(''), 1600);
        });
        break;
      case 'link':
        setLinkError('');
        void native.openExternalUrl(action.url!).catch(reason => setLinkError(errorMessage(reason, t('common.externalLink.openFailed'))));
        break;
    }
  }
  function back() {
    if (!recovering) { onBack(); return; }
    setRecovering(false);
    // What was pressed is gone when its problem is solved.
    requestAnimationFrame(() => { if (recoveryOpener.current?.isConnected) recoveryOpener.current.focus(); else focusPageHeading(); });
  }

  const button = (action: FindingAction, item: Finding, main: boolean) => {
    const key = `${item.key}:${action.kind}:${action.toolId}:${action.command ?? action.url ?? ''}`;
    const done = copied === key;
    return <Button key={key} size="sm" variant={main ? 'secondary' : 'ghost'} title={action.command ?? action.url}
      icon={action.kind === 'copy' ? <Icon name={done ? 'check' : 'copy'} size={13} /> : action.kind === 'link' ? <Icon name="arrowUpRight" size={13} /> : undefined}
      data-fix={action.kind} onClick={() => act(action, key)}>{done ? t('tools.doctor.copiedCommand') : action.product ? t('tools.doctor.website', { name: action.product }) : t(`tools.doctor.actions.${action.kind}`)}</Button>;
  };
  const original = (item: Finding) => item.messages.some(message => message.title || message.detail) && <details className={styles.original}>
    <summary>{t('tools.doctor.original')}</summary>
    {item.messages.map((message, index) => <p key={index}>{[message.title, message.detail].filter(Boolean).join('\n')}</p>)}
  </details>;
  const problem = (item: Finding) => <li key={item.key} className={styles.finding} data-finding={item.key} data-severity={item.severity}>
    <Icon name={item.severity === 'error' ? 'alert' : 'info'} size={16} />
    <div className={styles.copy}>
      <strong>{wording(item, 'title')}</strong>
      <p>{wording(item, 'impact')}</p>
      {(!item.primary || item.primary.product) && <p>{item.text.known ? t(`tools.doctor.items.${item.text.known}.manual`, { defaultValue: t('tools.doctor.noFix') }) : t('tools.doctor.noFix')}</p>}
      {original(item)}
    </div>
    {item.primary && <div className={styles.actions}>{button(item.primary, item, true)}{item.others.map(action => button(action, item, false))}</div>}
  </li>;
  const group = (id: 'fix' | 'review') => groups[id].length > 0 && <section aria-labelledby={`doctor-${id}`} data-doctor-group={id}>
    <h2 id={`doctor-${id}`}>{t(`tools.doctor.group.${id}`)}<small>{groups[id].length}</small></h2>
    <ul>{groups[id].map(problem)}</ul>
  </section>;
  const clean = state.phase === 'done' && !failed.length && !groups.fix.length && !groups.review.length;

  return <section className={styles.view} aria-label={t('tools.doctor.title')} data-diagnostics="">
    <header className={styles.head}>
      <Button size="sm" variant="ghost" icon={<Icon name="arrowLeft" size={14} />} data-diagnostics-back="" onClick={back}>{t(recovering ? 'tools.doctor.recovery.back' : 'tools.doctor.back')}</Button>
      <h1 tabIndex={-1}>{t(recovering ? 'tools.doctor.recovery.title' : 'tools.doctor.title')}</h1>
      {!remote && !recovering && <span className={styles.headAction}>{running
        ? <Button size="sm" icon={<Icon name="square" size={13} />} disabled={state.phase === 'stopping'} onClick={run.stop}>{t(state.phase === 'stopping' ? 'tools.doctor.stopping' : 'tools.doctor.stop')}</Button>
        : <Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => run.start(queue)}>{t('tools.doctor.runAgain')}</Button>}</span>}
    </header>
    {recovering ? <LocalRecovery run={run} /> : <>
      {remote ? <StatePanel state="offline" title={t('tools.doctor.remoteTitle')} detail={t('tools.doctor.remoteDetail', { host: hostName })} />
        : <>
          <p className={styles.note}>{tools.length ? t('tools.doctor.scope', { count: tools.length }) : t('tools.doctor.scopeComputer')}{path && ` ${t('tools.doctor.scopeProject', { path: displayPath(path) })}`}</p>
          <div className={styles.progress} role="status" data-doctor-progress={state.phase}>
            {running && <>
              <span>{state.current?.id ? t('tools.doctor.progress', { position: state.position, total: state.tools.length, name: state.current.name }) : t('tools.doctor.progressComputer')}{state.phase === 'stopping' && ` · ${t('tools.doctor.stoppingNote')}`}</span>
              <span className={styles.bar} aria-hidden="true"><span style={{ width: `${(state.position - 1) / Math.max(1, state.tools.length) * 100}%` }} /></span>
            </>}
            {clean && <span className={styles.clean}><Icon name="check" size={15} />{t('tools.doctor.clean')}</span>}
          </div>
          {!tools.length && <StatePanel state="empty" layout="inline" icon="plug" title={t('tools.doctor.noTools')} detail={t('tools.doctor.noToolsDetail')} action={<Button size="sm" variant="primary" onClick={onManageTools}>{t('tools.doctor.enableTools')}</Button>} />}
          {left.length > 0 && <div data-doctor-unchecked=""><StatusBanner tone="warning" action={<Button size="sm" onClick={run.resume}>{t('tools.doctor.resume')}</Button>}>{t('tools.doctor.stopped', { names: left.map(tool => tool.name).join(t('tools.doctor.listSeparator')) })}</StatusBanner></div>}
          {linkError && <StatusBanner tone="error" onDismiss={() => setLinkError('')}>{linkError}</StatusBanner>}
          {failed.length > 0 && <section aria-labelledby="doctor-failed" data-doctor-group="failed">
            <h2 id="doctor-failed">{t('tools.doctor.group.failed')}<small>{failed.length}</small></h2>
            <ul>{failed.map(tool => <li key={tool.id} className={styles.finding} data-severity="error" data-doctor-failed={tool.id}>
              <Icon name="alert" size={16} />
              <div className={styles.copy}><strong>{t('tools.doctor.failedTool', { name: tool.name || t('tools.doctor.thisComputer') })}</strong><p>{errorMessage(state.failures.get(tool.id))}</p></div>
              <div className={styles.actions}><Button size="sm" disabled={running} onClick={() => run.retry(tool.id)}>{t('tools.doctor.retry')}</Button></div>
            </li>)}</ul>
          </section>}
          {group('fix')}
          {group('review')}
          {groups.ok.length > 0 && <section data-doctor-group="ok">
            <button type="button" className={styles.fold} aria-expanded={okOpen} aria-controls="doctor-ok" onClick={() => setOkOpen(!okOpen)}>
              <Icon name={okOpen ? 'chevronDown' : 'chevronRight'} size={14} /><Icon name="check" size={15} /><span>{t('tools.doctor.okCount', { count: groups.ok.length })}</span>
            </button>
            {okOpen && <ul id="doctor-ok">{groups.ok.map(item => <li key={item.key} className={styles.finding} data-finding={item.key} data-severity="ok"><Icon name="check" size={14} /><div className={styles.copy}><span>{wording(item, 'title')}</span>{original(item)}</div></li>)}</ul>}
          </section>}
        </>}
      {tools.length > 0 && <section aria-labelledby="doctor-tools">
        <h2 id="doctor-tools">{t('tools.doctor.toolFacts')}</h2>
        <ul>{queue.map(({ id }) => <ToolRow key={id} tool={tools.find(item => item.id === id)!}>{tool => <ToolFacts tool={tool} remoteTargetId={remote ? remoteTargetId : null} projectPath={path}
          stage={stageOf(state, id)} checked={state.checked.get(id) ?? null}
          onOpenConfig={() => onOpenTool(id, { resource: 'config', ...(remote ? {} : scope) })}
          onOpenAccounts={(tool.management?.accounts ?? true) ? () => onOpenTool(id, { resource: 'accounts', ...(remote ? {} : scope) }) : undefined}
          onOpenInstall={() => onOpenTool(id, { resource: 'config', openInstall: true, ...(remote ? {} : scope) })} />}</ToolRow>)}</ul>
      </section>}
    </>}
  </section>;
}

function ToolRow({ tool, children }: { tool: AdapterDescriptor; children: (tool: AdapterDescriptor) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <li>
    <button type="button" className={styles.fold} aria-expanded={open} data-facts-toggle={tool.id} onClick={() => setOpen(!open)}><Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} /><ToolIcon toolId={tool.id} size={18} /><span>{tool.name}</span></button>
    {open && children(tool)}
  </li>;
}
