import { versionInRange } from '../../types/launch';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { native, nativeAvailable } from '../../lib/native';
import type { AdapterDescriptor, RegisteredToolWorkspace } from '../../types/native';
import styles from './ToolHealth.module.css';

type Props = {
  tool: AdapterDescriptor;
  workspace: RegisteredToolWorkspace;
  remote: boolean;
  source: string;
  loading: boolean;
  retry: () => void;
  openConfig: () => void;
  openAccounts?: () => void;
};

export function ToolHealth({ tool, workspace, remote, source, loading, retry, openConfig, openAccounts }: Props) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [loginBusy, setLoginBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { probe } = workspace;
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  const missing = !selected || selected.status !== 'available';
  const issues = (probe.dependencies ?? []).filter(item => item.status !== 'found');
  const changed = workspace.appliedFileState === 'changed';
  const title = zh ? '工具诊断' : 'Tool diagnostics';
  const acp = tool.acp;
  const version = selected?.version;
  const inRange = (range?: [string, string]) => !missing && versionInRange(version, range?.[0], range?.[1]);
  const canChooseModel = !missing && tool.launchForm !== 'desktop' && tool.projectModelOverride
    && versionInRange(version, tool.projectModelOverrideSince, tool.projectModelOverrideBefore);
  const canChooseAgent = tool.agentLaunchAvailable && inRange(tool.agentLaunchRange);
  const acpIssue = missing ? (zh ? '未找到安装' : 'Missing installation')
    : !inRange(acp?.entry?.versionRange) ? (acp?.entry?.versionRangeReason || (zh ? '当前版本不可用' : 'Incompatible version'))
    : null;
  const localHistory = ['available', 'supported'].includes(tool.history?.state);
  const history = !remote && localHistory;
  const resources = tool.management;
  const capabilities = resources && !remote ? [
    resources.mcp && 'MCP', resources.skills && 'Skills', resources.agents && 'Agents',
    resources.plugins && (zh ? '插件' : 'Plugins'), resources.memory && (zh ? '记忆' : 'Memory'),
    (resources.rules?.project || resources.rules?.global) && (zh ? '规则' : 'Rules'),
    canChooseModel && (zh ? '项目模型' : 'Project model'),
    canChooseAgent && (zh ? '启动时选择 Agent' : 'Agent selection'),
  ].filter(Boolean) : [];
  const auth = !remote && tool.login;
  const needsAttention = missing || changed || !!issues.length || !!workspace.nativeContextError || !!workspace.recoveryNeeded?.length;

  async function login() {
    if (!auth || missing || loginBusy) return;
    setLoginBusy(true);
    setNotice('');
    try {
      await native.launchCliLogin(tool.id);
      setNotice(zh ? '已请求打开登录终端，完成后请重新检测登录状态。' : 'Login terminal requested. Check the account again after signing in.');
    } catch (error) {
      setNotice((error as { message?: string })?.message || (zh ? '无法启动登录，请检查安装。' : 'Unable to start login. Check the installation.'));
    } finally { setLoginBusy(false); }
  }

  function go(action: () => void) {
    dialog.current?.close();
    action();
  }
  return <>
    <button className={styles.trigger} type="button" aria-label={title} title={title} aria-haspopup="dialog"
      data-tool-diagnostics="" data-issue={needsAttention || undefined} onClick={() => dialog.current?.showModal()}>
      <Icon name={needsAttention ? 'alert' : 'info'} size={15} />
    </button>
    <dialog ref={dialog} className={styles.panel} aria-labelledby={heading} onKeyDown={event => event.stopPropagation()}>
      <header>
        <div><small>{remote ? 'SSH' : zh ? '本机' : 'Local'} · {tool.name}</small><h3 id={heading}>{title}</h3></div>
        <button type="button" aria-label={zh ? '关闭' : 'Close'} onClick={() => dialog.current?.close()}><Icon name="close" size={15} /></button>
      </header>
      <section data-status={missing ? 'warning' : 'ok'}>
        <h4>{missing ? (zh ? '未找到可用安装' : 'No usable installation') : selected?.version || (zh ? '版本未知' : 'Version unknown')}</h4>
        <code>{probe.selectedPath || (zh ? '展开安装区，安装或选择可执行文件' : 'Open installation settings to install or choose a binary.')}</code>
        {selected?.detail && <p>{selected.detail}</p>}
        {issues.map(item => <p key={item.name}>{item.name} · {item.detail || item.status}</p>)}
        {missing && <button type="button" onClick={() => {
          dialog.current?.close();
          const install = dialog.current?.closest('[data-tools-chrome-head]')?.querySelector('details');
          if (install) { install.open = true; install.querySelector('summary')?.focus(); }
        }}>{zh ? '查看安装选项' : 'Installation options'}</button>}
      </section>
      <section>
        <h4>{zh ? '配置来源' : 'Configuration source'}</h4>
        <p>{source}</p>
        {changed && <p role="alert">{zh ? '原生文件已变化，请先核对差异。' : 'Native files changed. Compare before overwriting.'}</p>}
        {workspace.nativeContextError && <p role="alert">{workspace.nativeContextError}</p>}
        {!!workspace.recoveryNeeded?.length && <p role="alert">{zh ? '存在待恢复的写入' : 'A write needs recovery'}</p>}
        {(probe.nativeFiles ?? []).filter(file => !file.sensitive).map(file =>
          <code key={file.role + file.path}>{file.role} · {file.path}</code>)}
        <div><button onClick={() => go(openConfig)}>{zh ? '核对配置' : 'Review configuration'}</button>
          {openAccounts && <button onClick={() => go(openAccounts)}>{zh ? '检查账号' : 'Accounts'}</button>}
          {auth && <button type="button" disabled={loginBusy || missing || !nativeAvailable} onClick={() => void login()}>
            {zh ? '打开登录终端' : 'Open login terminal'}</button>}
        </div>
        {auth && <p>{auth.hint}</p>}
        {notice && <p role="status">{notice}</p>}
      </section>
      <section>
        <h4>{zh ? '对话与历史' : 'Chat and history'}</h4>
        <p>ACP · {remote ? (zh ? '需在目标主机核验' : 'Verify on the target host') : acpIssue || (acp?.state === 'supported'
          ? (zh ? '已验证对话' : 'Chat verified') : acp?.state === 'unverified'
            ? (acp.evidence === 'handshake' ? (zh ? '已握手，完整对话待验证' : 'Handshake only') : (zh ? '待验证' : 'Unverified'))
            : (zh ? '未提供' : 'Unavailable'))}</p>
        {capabilities.length > 0 && <p>{zh ? '管理能力' : 'Management'} · {capabilities.join(' / ')}</p>}
        {!remote && tool.resume?.state && <p>{zh ? '会话恢复' : 'Session resume'} · {tool.resume.state === 'available'
          ? (zh ? '可用' : 'Available') : tool.resume.reason || (zh ? '未提供' : 'Unavailable')}</p>}
        {!remote && acp?.reason && <p>{zh ? '适配记录' : 'Adapter evidence'} · {acp.reason}</p>}
        {acp?.entry?.dependency && <p>{acp.entry.dependency.name} · {acp.entry.dependency.installHint}</p>}
        <p>{zh ? '原生历史' : 'Native history'} · {history ? (zh ? '可在记录页检索' : 'Search in Records') :
          remote ? (zh ? '在记录页按主机检查可用索引' : 'Check the host index in Records') : tool.history?.reason || (zh ? '未提供' : 'Unavailable')}</p>
      </section>
      <footer><button disabled={loading} type="button" onClick={retry}><Icon name="refresh" size={14} />
        {loading ? (zh ? '正在检测' : 'Checking') : (zh ? '重新检测' : 'Check again')}</button></footer>
    </dialog>
  </>;
}
