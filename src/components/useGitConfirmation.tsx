import { useEffect, useId, useRef, useState } from 'react';
import { containDialogScroll } from '../lib/dialogScroll';
import type { GitDeliveryStatus } from '../types/gitDelivery';
import styles from './RunningSend.module.css';

type Operation = 'commit' | 'push' | 'merge' | 'pr' | 'conflicts' | 'stage';
type Pending = { operation: Operation; detail: string; all: boolean; run: () => Promise<void>; scope: string };

function revision(status: GitDeliveryStatus | null) {
  if (!status) return '';
  const { available, repoRoot, headOid, branch, upstream, remoteName, remoteUrl, ahead, behind,
    inProgressOp, conflictedFiles, stagedFiles, unstagedFiles, untrackedFiles } = status;
  return JSON.stringify([available, status.indexRevision, status.worktreeRevision, repoRoot, headOid, branch, upstream, remoteName, remoteUrl,
    ahead, behind, inProgressOp, conflictedFiles, stagedFiles, unstagedFiles, untrackedFiles]);
}

export function useGitConfirmation(target: string, status: GitDeliveryStatus | null, writable: boolean,
  zh: boolean, refresh: () => Promise<GitDeliveryStatus>, stale: (message: string) => void) {
  const [pending, setPending] = useState<Pending>();
  const [checking, setChecking] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const scope = JSON.stringify([target, writable, revision(status)]);
  const current = useRef('');
  const checkingRef = useRef(false);
  current.current = scope;
  useEffect(() => {
    current.current = scope;
    setPending(undefined);
    return () => { current.current = ''; };
  }, [scope]);
  useEffect(() => {
    const element = dialog.current;
    if (!pending || !element) return undefined;
    if (!element.open) element.showModal();
    return containDialogScroll(element);
  }, [pending]);

  const labels = zh
    ? { commit: '提交更改', push: '推送到远端', merge: '合并工作树', pr: '创建拉取请求', conflicts: '保留冲突并交给助手', stage: '暂存全部改动' }
    : { commit: 'Commit changes', push: 'Push to remote', merge: 'Merge worktree', pr: 'Create pull request', conflicts: 'Keep conflicts and hand off', stage: 'Stage all changes' };
  function hasConflicts(operation: Operation, snapshot: GitDeliveryStatus | null) {
    if ((operation !== 'stage' && operation !== 'commit') || !snapshot?.conflictedFiles.length) return false;
    stale(zh ? '请先处理冲突文件，再暂存全部改动或提交。'
      : 'Resolve conflicting files before staging all changes or committing.');
    return true;
  }
  const request = (operation: Operation, detail: string, run: () => Promise<void>, all = false) => {
    if (hasConflicts(operation, status)) return;
    if (status?.available && writable && !checkingRef.current) setPending({ operation, detail, all, run, scope });
  };
  function close() {
    dialog.current?.close();
    setPending(undefined);
  }
  async function approve(action: Pending) {
    if (checkingRef.current || current.current !== action.scope) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const latest = await refresh();
      if (current.current !== action.scope) return;
      close();
      if (hasConflicts(action.operation, latest)) return;
      if (!latest.available || latest.inProgressOp || revision(latest) !== revision(status)) {
        stale(zh ? '分支或文件状态已变化，请刷新后重新确认。' : 'Branch or file state changed. Refresh and review again.');
        return;
      }
      if ((action.all && !latest.worktreeRevision) || (action.operation === 'commit' && !latest.indexRevision)) {
        stale(zh ? '无法核对内容，请更新桌面端或逐个暂存文件后再提交。'
          : 'Cannot verify file contents. Update the desktop host or stage individual files before committing.');
        return;
      }
      await action.run();
    } catch {
      if (current.current === action.scope) {
        close();
        stale(zh ? '无法核对工作树状态，请刷新后重试。' : 'Unable to verify the worktree. Refresh and retry.');
      }
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }
  const files = !status ? [] : pending?.all ? [...status.stagedFiles, ...status.unstagedFiles, ...status.untrackedFiles]
    : pending?.operation === 'commit' ? status.stagedFiles : [];
  const prompt = pending && status && pending.scope === scope && <dialog ref={dialog} className={styles.dialog}
    data-git-confirm={pending.operation} aria-labelledby={title}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!checking) close(); }}>
    <strong id={title}>{labels[pending.operation]}</strong>
    <p>{status.repoRoot ?? target}<br />{status.branch ?? 'HEAD'} · {status.headOid?.slice(0, 9)}<br />{pending.detail}</p>
    {pending.all && <p>{zh ? '包含工作树中的所有改动，请核对无关文件。' : 'Includes all changes in this worktree. Check for unrelated files.'}</p>}
    {!!files.length && <ul>{[...new Set(files.map(file => file.path))].map(path => <li key={path}>{path}</li>)}</ul>}
    <div>
      <button type="button" disabled={checking} autoFocus onClick={close}>{zh ? '取消' : 'Cancel'}</button>
      <button type="button" disabled={checking} data-confirm="" onClick={() => void approve(pending)}>
        {checking ? (zh ? '正在核对' : 'Checking') : (zh ? '确认' : 'Confirm')}
      </button>
    </div>
  </dialog>;
  return { prompt, request };
}
