import { useGitConfirmation } from '../../../components/useGitConfirmation';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { writeClipboard } from '../../../lib/clipboard';
import { native, nativeAvailable } from '../../../lib/native';
import type {
  GitCommitDraft,
  GitCreatePrResult,
  GitDeliveryStatus,
  GitMergeMode,
  GitMergeWorktreeResult,
  GitPushResult,
} from '../../../types/gitDelivery';
import { parseAgentCommitReply } from './m1Models';
import { VerificationSummary } from '../VerificationSummary';
import type { AcpSessionSnapshot } from '../../../types/acp';
import styles from './AcpGitDeliveryPanel.module.css';

export { parseAgentCommitReply };

export type GitDeliverySection = 'commit' | 'merge' | 'pr';

export type AcpGitDeliveryPanelProps = {
  directory: string;
  verificationSnapshot?: AcpSessionSnapshot;
  onLocateCheck?: (itemId: string) => void;
  /** Optional layout variant: inline inside Inspector, drawer inside DiffDrawer, or dialog inside WorktreeCloseDialog. */
  variant?: 'inspector' | 'drawer' | 'dialog';
  /** Initial expanded section. */
  defaultSection?: GitDeliverySection;
  /** Optional nonce incremented when parent explicitly focuses a section (e.g. Compare adopt -> Merge). */
  sectionNonce?: number;
  /** When false (e.g., remote SSH or HTTP endpoint), explains read-only / unavailable boundary. */
  localSupported?: boolean;
  /** Optional hook to send a commit/PR refinement prompt to the active session Agent (zero API key). */
  onAskAgentPrompt?: (prompt: string) => void | Promise<void>;
  /** Optional latest assistant text from the active session so the user can 1-click apply Agent refinement back into the form. */
  latestAgentReply?: string | null;
  /** Called whenever a git write succeeds so parent views (Diff/Worktree status) can refresh. */
  onGitChanged?: () => void;
  /** Optional callback after a successful worktree merge to let the user clean up the worktree in 1 click. */
  onRequestCleanupWorktree?: () => void;
};

function unavailableText(reason: string | null | undefined, t: (k: string) => string): string {
  switch (reason) {
    case 'not_git_repo':
      return t('sessions.gitDeliveryNotGitRepo');
    case 'bare_repo':
      return t('sessions.gitDeliveryBareRepo');
    case 'git_missing':
      return t('sessions.gitDeliveryGitMissing');
    default:
      return t('sessions.gitDeliveryUnavailable');
  }
}

export const AcpGitDeliveryPanel = memo(function AcpGitDeliveryPanel({
  directory,
  verificationSnapshot,
  onLocateCheck,
  variant = 'inspector',
  defaultSection = 'commit',
  sectionNonce = 0,
  localSupported = true,
  onAskAgentPrompt,
  latestAgentReply = null,
  onGitChanged,
  onRequestCleanupWorktree,
}: AcpGitDeliveryPanelProps) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<GitDeliveryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [section, setSection] = useState<GitDeliverySection>(defaultSection);

  useEffect(() => {
    if (sectionNonce > 0) {
      setSection(defaultSection);
    }
  }, [sectionNonce, defaultSection]);

  // Commit form state
  const [commitTitle, setCommitTitle] = useState('');
  const [commitBody, setCommitBody] = useState('');
  const [stageAllOnCommit, setStageAllOnCommit] = useState(false);
  const [lastDraft, setLastDraft] = useState<GitCommitDraft | null>(null);
  const [agentRefining, setAgentRefining] = useState(false);
  const replySnapshotRef = useRef<string | null>(null);

  // Merge / Rebase state
  const [mergeMode, setMergeMode] = useState<GitMergeMode>('merge');
  const [targetBranch, setTargetBranch] = useState('');
  const [squashMessage, setSquashMessage] = useState('');
  const [mergeResult, setMergeResult] = useState<GitMergeWorktreeResult | null>(null);

  // Push & PR state
  const [pushResult, setPushResult] = useState<GitPushResult | null>(null);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBase, setPrBase] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [prResult, setPrResult] = useState<GitCreatePrResult | null>(null);

  const review = useGitConfirmation(directory, status, localSupported && !busyAction && !loading,
    i18n.language.startsWith('zh'), () => native.gitDeliveryStatus(directory), setError);
  const loadStatus = useCallback(async () => {
    if (!localSupported || !nativeAvailable || !directory) return;
    setLoading(true);
    setError(null);
    try {
      const next = await native.gitDeliveryStatus(directory);
      setStatus(next);
      if (next.defaultBaseBranch) {
        setTargetBranch((prev) => prev || next.defaultBaseBranch || '');
        setPrBase((prev) => prev || next.defaultBaseBranch || '');
      }
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setLoading(false);
    }
  }, [directory, localSupported]);

  const loadCommitDraft = useCallback(async (forceOverwrite = false) => {
    if (!localSupported || !nativeAvailable || !directory) return;
    try {
      const draft = await native.gitDeliveryDraftCommit(directory);
      setLastDraft(draft);
      setCommitTitle((prev) => (forceOverwrite || !prev.trim() ? draft.title : prev));
      setCommitBody((prev) => (forceOverwrite || !prev.trim() ? draft.body : prev));
      setPrTitle((prev) => (prev.trim() ? prev : draft.title));
      setPrBody((prev) => (prev.trim() ? prev : draft.body));
    } catch {
      // Draft prefill is best-effort when working tree is empty or unavailable.
    }
  }, [directory, localSupported]);

  useEffect(() => {
    setStatus(null);
    setMergeResult(null);
    setPushResult(null);
    setPrResult(null);
    setError(null);
    setNotice(null);
    void loadStatus();
  }, [directory, loadStatus]);

  useEffect(() => {
    if (!status?.available) return;
    const totalPending = status.stagedFiles.length + status.unstagedFiles.length + status.untrackedFiles.length;
    if (section === 'commit' && totalPending > 0 && !commitTitle.trim()) {
      void loadCommitDraft(false);
    }
    if (section === 'pr' && !prTitle.trim() && status.recentCommits.length > 0) {
      setPrTitle(status.recentCommits[0].subject);
    }
  }, [status, section, commitTitle, prTitle, loadCommitDraft]);

  const newAgentReplyReady = useMemo(() => {
    if (!agentRefining || !latestAgentReply) return false;
    return latestAgentReply !== replySnapshotRef.current;
  }, [agentRefining, latestAgentReply]);

  const handleStage = useCallback(async (paths: string[] | null) => {
    setBusyAction('stage');
    setError(null);
    setNotice(null);
    try {
      const updated = await native.gitDeliveryStage(directory, paths, paths ? undefined : status?.worktreeRevision);
      setStatus(updated);
      onGitChanged?.();
      void loadCommitDraft(false);
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, onGitChanged, loadCommitDraft, status?.worktreeRevision]);

  const handleUnstage = useCallback(async (paths: string[] | null) => {
    setBusyAction('unstage');
    setError(null);
    setNotice(null);
    try {
      const updated = await native.gitDeliveryUnstage(directory, paths);
      setStatus(updated);
      onGitChanged?.();
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, onGitChanged]);

  const handleAskAgentRefine = useCallback(async () => {
    if (!onAskAgentPrompt) return;
    setError(null);
    let draft = lastDraft;
    if (!draft) {
      try {
        draft = await native.gitDeliveryDraftCommit(directory);
        setLastDraft(draft);
      } catch (err) {
        setError(String((err as { message?: string })?.message ?? err ?? ''));
        return;
      }
    }
    replySnapshotRef.current = latestAgentReply ?? null;
    setAgentRefining(true);
    await onAskAgentPrompt(draft.promptForAgent);
    setNotice(t('sessions.gitDeliveryAgentRefineSent'));
  }, [onAskAgentPrompt, lastDraft, directory, latestAgentReply, t]);

  const handleApplyAgentReply = useCallback(() => {
    if (!latestAgentReply) return;
    const parsed = parseAgentCommitReply(latestAgentReply);
    if (!parsed) return;
    setCommitTitle(parsed.title);
    setCommitBody(parsed.body);
    setAgentRefining(false);
    setNotice(t('sessions.gitDeliveryAgentRefineApplied'));
  }, [latestAgentReply, t]);

  const handleCommit = useCallback(async () => {
    if (!commitTitle.trim()) {
      setError(t('sessions.gitDeliveryCommitTitleRequired'));
      return;
    }
    setBusyAction('commit');
    setError(null);
    setNotice(null);
    try {
      const result = await native.gitDeliveryCommit(directory, {
        title: commitTitle.trim(),
        body: commitBody.trim() || null,
        stageAll: stageAllOnCommit,
        expectedRevision: stageAllOnCommit ? status?.worktreeRevision : status?.indexRevision,
      });
      setStatus(result.status);
      setCommitTitle('');
      setCommitBody('');
      setLastDraft(null);
      setAgentRefining(false);
      setNotice(t('sessions.gitDeliveryCommitSuccess', { oid: result.shortOid }));
      onGitChanged?.();
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, commitTitle, commitBody, stageAllOnCommit, onGitChanged, t, status?.worktreeRevision, status?.indexRevision]);

  const handleMergeWorktree = useCallback(async (keepConflicts: boolean) => {
    setBusyAction(keepConflicts ? 'keep-conflicts' : 'merge');
    setError(null);
    setNotice(null);
    try {
      const result = await native.gitDeliveryMergeWorktree(directory, {
        mode: mergeMode,
        targetBranch: targetBranch.trim() || null,
        keepConflicts,
        squashMessage: mergeMode === 'squash' ? (squashMessage.trim() || null) : null,
      });
      setMergeResult(result);
      setStatus(result.status);
      onGitChanged?.();
      if (result.outcome === 'conflictKept' && result.agentHandoffPrompt && onAskAgentPrompt) {
        await onAskAgentPrompt(result.agentHandoffPrompt);
        setNotice(t('sessions.gitDeliveryConflictHandedToAgent'));
      } else if (result.outcome === 'merged' || result.outcome === 'rebased') {
        setNotice(result.message);
      }
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, mergeMode, targetBranch, squashMessage, onGitChanged, onAskAgentPrompt, t]);

  const handlePush = useCallback(async () => {
    setBusyAction('push');
    setError(null);
    setNotice(null);
    try {
      const result = await native.gitDeliveryPush(directory, {
        remote: status?.remoteName ?? null,
        setUpstream: !status?.upstream,
      });
      setPushResult(result);
      setStatus(result.status);
      setNotice(t('sessions.gitDeliveryPushSuccess', { remote: result.remote, branch: result.branch }));
      onGitChanged?.();
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, status?.remoteName, status?.upstream, onGitChanged, t]);

  const handleCreatePr = useCallback(async () => {
    const title = prTitle.trim() || status?.recentCommits[0]?.subject || '';
    if (!title) {
      setError(t('sessions.gitDeliveryPrTitleRequired'));
      return;
    }
    setBusyAction('pr');
    setError(null);
    setNotice(null);
    try {
      const result = await native.gitDeliveryCreatePr(directory, {
        title,
        body: prBody.trim() || null,
        baseBranch: prBase.trim() || null,
        draft: prDraft,
      });
      setPrResult(result);
      setNotice(result.message);
    } catch (err) {
      setError(String((err as { message?: string })?.message ?? err ?? ''));
    } finally {
      setBusyAction(null);
    }
  }, [directory, prTitle, prBody, prBase, prDraft, status?.recentCommits, t]);

  const openWebUrl = useCallback((url: string) => {
    if (nativeAvailable) {
      void native.openExternalUrl(url).catch(() => {
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, []);

  if (!localSupported) {
    return (
      <section className={styles.panel} data-variant={variant} data-git-delivery-panel="" data-unavailable="remote">
        <p className={styles.emptyNote}>{t('sessions.gitDeliveryRemoteUnsupported')}</p>
      </section>
    );
  }

  if (loading && !status) {
    return (
      <section className={styles.panel} data-variant={variant} data-git-delivery-panel="" data-loading="true">
        <p className={styles.emptyNote}>{t('sessions.gitDeliveryLoading')}</p>
      </section>
    );
  }

  if (status && !status.available) {
    return (
      <section className={styles.panel} data-variant={variant} data-git-delivery-panel="" data-unavailable={status.reason ?? 'unknown'}>
        <p className={styles.emptyNote}>{unavailableText(status.reason, t)}</p>
      </section>
    );
  }

  const stagedCount = status?.stagedFiles.length ?? 0;
  const unstagedCount = (status?.unstagedFiles.length ?? 0) + (status?.untrackedFiles.length ?? 0);
  const canCommit = stagedCount > 0 || (stageAllOnCommit && unstagedCount > 0);
  const webPrUrl = prResult?.prUrl || prResult?.fallbackWebUrl || pushResult?.webPrUrl || status?.webPrUrl || null;

  return (
    <section className={styles.panel} data-variant={variant} data-git-delivery-panel="">
      {review.prompt}
      <VerificationSummary snapshot={verificationSnapshot} onLocate={onLocateCheck} />
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.branchChip} data-git-delivery-branch="">
            <Icon name={status?.isLinkedWorktree ? 'gitWorktree' : 'branch'} size={12} />
            <span className={styles.branchName}>
              {status?.detachedHead ? 'HEAD (detached)' : (status?.branch || '—')}
            </span>
          </span>
          {status && (status.ahead > 0 || status.behind > 0) && (
            <span
              className={styles.statBadge}
              data-tone={status.behind > 0 ? 'warn' : 'accent'}
              data-git-delivery-ab=""
            >
              ↑{status.ahead} ↓{status.behind}
            </span>
          )}
          {status?.inProgressOp && (
            <span className={styles.statBadge} data-tone="warn" data-git-delivery-op={status.inProgressOp}>
              {status.inProgressOp}
            </span>
          )}
          {status?.isLinkedWorktree && (
            <span className={styles.statBadge}>{t('sessions.gitDeliveryWorktreeTag')}</span>
          )}
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.iconBtn}
            data-git-delivery-refresh=""
            disabled={loading || Boolean(busyAction)}
            aria-label={t('sessions.gitDeliveryRefresh')}
            title={t('sessions.gitDeliveryRefresh')}
            onClick={() => { void loadStatus(); }}
          >
            <Icon name="refresh" size={12} />
          </button>
        </div>
      </div>

      <div className={styles.sectionTabs} role="tablist" aria-label={t('sessions.gitDeliveryTitle')}>
        <button
          type="button"
          role="tab"
          className={styles.tabBtn}
          data-git-delivery-tab="commit"
          data-active={section === 'commit'}
          aria-selected={section === 'commit'}
          onClick={() => setSection('commit')}
        >
          <span>{t('sessions.gitDeliveryTabCommit')}</span>
          {(stagedCount + unstagedCount) > 0 && <span>({stagedCount}/{stagedCount + unstagedCount})</span>}
        </button>
        <button
          type="button"
          role="tab"
          className={styles.tabBtn}
          data-git-delivery-tab="merge"
          data-active={section === 'merge'}
          aria-selected={section === 'merge'}
          onClick={() => setSection('merge')}
        >
          <span>{t('sessions.gitDeliveryTabMerge')}</span>
        </button>
        <button
          type="button"
          role="tab"
          className={styles.tabBtn}
          data-git-delivery-tab="pr"
          data-active={section === 'pr'}
          aria-selected={section === 'pr'}
          onClick={() => setSection('pr')}
        >
          <span>{t('sessions.gitDeliveryTabPushPr')}</span>
        </button>
      </div>

      {error && (
        <div className={styles.alert} data-tone="danger" role="alert" data-git-delivery-error="">
          <Icon name="alert" size={13} />
          <div className={styles.alertBody}>{error}</div>
        </div>
      )}

      {notice && (
        <div className={styles.alert} data-tone="success" role="status" data-git-delivery-notice="">
          <Icon name="check" size={13} />
          <div className={styles.alertBody}>{notice}</div>
        </div>
      )}

      {section === 'commit' && status && (
        <>
          {status.stagedFiles.length > 0 && (
            <div className={styles.group} data-git-delivery-staged="">
              <div className={styles.groupHeader}>
                <span>{t('sessions.gitDeliveryStaged', { count: status.stagedFiles.length })}</span>
                <button
                  type="button"
                  className={styles.miniBtn}
                  data-git-unstage-all=""
                  disabled={Boolean(busyAction)}
                  onClick={() => { void handleUnstage(null); }}
                >
                  {t('sessions.gitDeliveryUnstageAll')}
                </button>
              </div>
              <div className={styles.fileList}>
                {status.stagedFiles.map((file) => (
                  <div key={`staged:${file.path}`} className={styles.fileRow} data-git-staged-file={file.path}>
                    <span className={styles.filePath} title={file.path}>
                      <span className={styles.statusCode}>{file.code}</span>
                      <span>{file.path}</span>
                    </span>
                    <button
                      type="button"
                      className={styles.miniBtn}
                      data-git-unstage-file={file.path}
                      disabled={Boolean(busyAction)}
                      onClick={() => { void handleUnstage([file.path]); }}
                    >
                      −
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {unstagedCount > 0 && (
            <div className={styles.group} data-git-delivery-unstaged="">
              <div className={styles.groupHeader}>
                <span>{t('sessions.gitDeliveryUnstaged', { count: unstagedCount })}</span>
                <button
                  type="button"
                  className={styles.miniBtn}
                  data-git-stage-all=""
                  disabled={Boolean(busyAction)}
                  onClick={() => { review.request('stage', '', () => handleStage(null), true); }}
                >
                  {t('sessions.gitDeliveryStageAll')}
                </button>
              </div>
              <div className={styles.fileList}>
                {[...status.unstagedFiles, ...status.untrackedFiles].map((file) => (
                  <div key={`unstaged:${file.path}`} className={styles.fileRow} data-git-unstaged-file={file.path}>
                    <span className={styles.filePath} title={file.path}>
                      <span className={styles.statusCode}>{file.code}</span>
                      <span>{file.path}</span>
                    </span>
                    <button
                      type="button"
                      className={styles.miniBtn}
                      data-git-stage-file={file.path}
                      disabled={Boolean(busyAction)}
                      onClick={() => { void handleStage([file.path]); }}
                    >
                      +
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(stagedCount > 0 || unstagedCount > 0) ? (
            <div className={styles.form} data-git-commit-form="">
              <input
                type="text"
                className={styles.input}
                data-git-commit-title=""
                value={commitTitle}
                placeholder={t('sessions.gitDeliveryCommitTitlePlaceholder')}
                aria-label={t('sessions.gitDeliveryCommitTitlePlaceholder')}
                onChange={(e) => setCommitTitle(e.target.value)}
              />
              <textarea
                className={styles.textarea}
                data-git-commit-body=""
                value={commitBody}
                placeholder={t('sessions.gitDeliveryCommitBodyPlaceholder')}
                aria-label={t('sessions.gitDeliveryCommitBodyPlaceholder')}
                onChange={(e) => setCommitBody(e.target.value)}
              />
              <div className={styles.row}>
                <button
                  type="button"
                  className={styles.btn}
                  data-git-prefill-draft=""
                  disabled={Boolean(busyAction)}
                  onClick={() => { void loadCommitDraft(true); }}
                >
                  <Icon name="refresh" size={11} />
                  <span>{t('sessions.gitDeliveryPrefillDraft')}</span>
                </button>
                {onAskAgentPrompt && (
                  <button
                    type="button"
                    className={styles.btn}
                    data-git-agent-refine=""
                    disabled={Boolean(busyAction)}
                    onClick={() => { void handleAskAgentRefine(); }}
                  >
                    <Icon name="sparkle" size={11} />
                    <span>{t('sessions.gitDeliveryAgentRefine')}</span>
                  </button>
                )}
                {newAgentReplyReady && (
                  <button
                    type="button"
                    className={styles.btn}
                    data-variant="primary"
                    data-git-apply-agent-reply=""
                    onClick={handleApplyAgentReply}
                  >
                    <Icon name="check" size={11} />
                    <span>{t('sessions.gitDeliveryApplyAgentReply')}</span>
                  </button>
                )}
              </div>
              <div className={styles.row}>
                {unstagedCount > 0 && (
                  <label className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      data-git-stage-all-toggle=""
                      checked={stageAllOnCommit}
                      onChange={(e) => setStageAllOnCommit(e.target.checked)}
                    />
                    <span>{t('sessions.gitDeliveryStageAllOnCommit')}</span>
                  </label>
                )}
                <button
                  type="button"
                  className={styles.btn}
                  data-variant="primary"
                  data-git-commit-submit=""
                  disabled={Boolean(busyAction) || !canCommit || !commitTitle.trim()}
                  onClick={() => { review.request('commit', commitTitle, handleCommit, stageAllOnCommit); }}
                >
                  <Icon name="check" size={11} />
                  <span>{busyAction === 'commit' ? t('sessions.gitDeliveryCommitting') : t('sessions.gitDeliveryCommitAction')}</span>
                </button>
              </div>
            </div>
          ) : (
            <p className={styles.emptyNote}>{t('sessions.gitDeliveryWorkingTreeClean')}</p>
          )}

          {status.recentCommits.length > 0 && (
            <div className={styles.group}>
              <div className={styles.groupHeader}>
                <span>{t('sessions.gitDeliveryRecentCommits')}</span>
              </div>
              <ul className={styles.commitList}>
                {status.recentCommits.slice(0, 3).map((item) => (
                  <li key={item.oid} className={styles.commitRow}>
                    <span className={styles.commitOid}>{item.shortOid}</span>
                    <span className={styles.commitSubject} title={item.subject}>{item.subject}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {section === 'merge' && status && (
        <div className={styles.form} data-git-merge-form="">
          <div className={styles.row}>
            <select
              className={styles.select}
              data-git-merge-mode=""
              aria-label={t('sessions.gitDeliveryMergeMode')}
              value={mergeMode}
              onChange={(e) => setMergeMode(e.target.value as GitMergeMode)}
            >
              <option value="merge">{t('sessions.gitDeliveryModeMerge')}</option>
              <option value="squash">{t('sessions.gitDeliveryModeSquash')}</option>
              <option value="rebase">{t('sessions.gitDeliveryModeRebase')}</option>
            </select>
            <input
              type="text"
              className={styles.input}
              data-git-merge-target=""
              value={targetBranch}
              placeholder={t('sessions.gitDeliveryTargetBranchPlaceholder')}
              aria-label={t('sessions.gitDeliveryTargetBranchPlaceholder')}
              onChange={(e) => setTargetBranch(e.target.value)}
            />
          </div>
          {mergeMode === 'squash' && (
            <input
              type="text"
              className={styles.input}
              data-git-squash-message=""
              value={squashMessage}
              placeholder={t('sessions.gitDeliverySquashMessagePlaceholder')}
              aria-label={t('sessions.gitDeliverySquashMessagePlaceholder')}
              onChange={(e) => setSquashMessage(e.target.value)}
            />
          )}
          <div className={styles.row}>
            <button
              type="button"
              className={styles.btn}
              data-variant="primary"
              data-git-merge-run=""
              disabled={Boolean(busyAction) || status.detachedHead || !targetBranch.trim()}
              onClick={() => { review.request('merge', mergeMode + ' → ' + targetBranch, () => handleMergeWorktree(false)); }}
            >
              <Icon name="gitCompare" size={11} />
              <span>
                {busyAction === 'merge'
                  ? t('sessions.gitDeliveryMerging')
                  : mergeMode === 'rebase'
                    ? t('sessions.gitDeliveryRebaseAction')
                    : t('sessions.gitDeliveryMergeAction')}
              </span>
            </button>
            {mergeResult && (mergeResult.outcome === 'merged' || mergeResult.outcome === 'rebased') && onRequestCleanupWorktree && status.isLinkedWorktree && (
              <button
                type="button"
                className={styles.btn}
                data-git-post-merge-cleanup=""
                onClick={onRequestCleanupWorktree}
              >
                <Icon name="trash" size={11} />
                <span>{t('sessions.gitDeliveryCleanupAfterMerge')}</span>
              </button>
            )}
          </div>

          {mergeResult?.outcome === 'conflictAborted' && (
            <div className={styles.alert} data-tone="warning" role="alert" data-git-conflict-aborted="">
              <Icon name="alert" size={13} />
              <div className={styles.alertBody}>
                <strong>{t('sessions.gitDeliveryConflictAbortedTitle')}</strong>
                <span>{mergeResult.message}</span>
                {mergeResult.conflictedFiles.length > 0 && (
                  <ul className={styles.conflictList} data-git-conflict-files="">
                    {mergeResult.conflictedFiles.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                )}
                <div className={styles.row}>
                  <button
                    type="button"
                    className={styles.btn}
                    data-variant="danger"
                    data-git-keep-conflicts-handoff=""
                    disabled={Boolean(busyAction)}
                    onClick={() => { review.request('conflicts', mergeMode + ' → ' + targetBranch, () => handleMergeWorktree(true)); }}
                  >
                    <Icon name="sparkle" size={11} />
                    <span>{t('sessions.gitDeliveryKeepConflictsHandoff')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {mergeResult?.outcome === 'conflictKept' && (
            <div className={styles.alert} data-tone="warning" role="status" data-git-conflict-kept="">
              <Icon name="alert" size={13} />
              <div className={styles.alertBody}>
                <strong>{t('sessions.gitDeliveryConflictKeptTitle')}</strong>
                <span>{mergeResult.message}</span>
              </div>
            </div>
          )}
        </div>
      )}

      {section === 'pr' && status && (
        <div className={styles.form} data-git-pr-form="">
          <div className={styles.row}>
            <button
              type="button"
              className={styles.btn}
              data-variant="primary"
              data-git-push-run=""
              disabled={Boolean(busyAction) || status.detachedHead || !!status.inProgressOp || !status.remoteName || status.behind > 0}
              title={status.behind > 0 ? t('sessions.gitDeliveryPushBehindBlocked') : undefined}
              onClick={() => { review.request('push', (status.remoteName ?? '') + ' · ↑' + status.ahead, handlePush); }}
            >
              <Icon name="upload" size={11} />
              <span>
                {busyAction === 'push'
                  ? t('sessions.gitDeliveryPushing')
                  : t('sessions.gitDeliveryPushAction', { remote: status.remoteName || 'origin' })}
              </span>
            </button>
            {status.branch && (
              <button
                type="button"
                className={styles.btn}
                data-git-copy-branch=""
                onClick={() => {
                  void writeClipboard(status.branch!).then((ok) => {
                    if (ok) setNotice(t('sessions.gitDeliveryBranchCopied'));
                  });
                }}
              >
                <Icon name="copy" size={11} />
                <span>{t('sessions.gitDeliveryCopyBranch')}</span>
              </button>
            )}
          </div>
          {!status.remoteName && (
            <p className={styles.emptyNote}>{t('sessions.gitDeliveryNoRemote')}</p>
          )}
          {status.behind > 0 && (
            <p className={styles.emptyNote}>{t('sessions.gitDeliveryPushBehindBlocked')}</p>
          )}

          <input
            type="text"
            className={styles.input}
            data-git-pr-title=""
            value={prTitle}
            placeholder={t('sessions.gitDeliveryPrTitlePlaceholder')}
            aria-label={t('sessions.gitDeliveryPrTitlePlaceholder')}
            onChange={(e) => setPrTitle(e.target.value)}
          />
          <textarea
            className={styles.textarea}
            data-git-pr-body=""
            value={prBody}
            placeholder={t('sessions.gitDeliveryPrBodyPlaceholder')}
            aria-label={t('sessions.gitDeliveryPrBodyPlaceholder')}
            onChange={(e) => setPrBody(e.target.value)}
          />
          <div className={styles.row}>
            <input
              type="text"
              className={styles.input}
              style={{ flex: '1 1 110px' }}
              data-git-pr-base=""
              value={prBase}
              placeholder={t('sessions.gitDeliveryPrBasePlaceholder')}
              aria-label={t('sessions.gitDeliveryPrBasePlaceholder')}
              onChange={(e) => setPrBase(e.target.value)}
            />
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={prDraft}
                onChange={(e) => setPrDraft(e.target.checked)}
              />
              <span>Draft</span>
            </label>
          </div>
          <div className={styles.row}>
            {status.prCli ? (
              <button
                type="button"
                className={styles.btn}
                data-variant="primary"
                data-git-create-pr-cli=""
                disabled={Boolean(busyAction) || status.detachedHead || !prTitle.trim()}
                onClick={() => { review.request('pr', prTitle + ' → ' + prBase, handleCreatePr); }}
              >
                <Icon name="arrowUpRight" size={11} />
                <span>
                  {busyAction === 'pr'
                    ? t('sessions.gitDeliveryCreatingPr')
                    : t('sessions.gitDeliveryCreatePrViaCli', { cli: status.prCli })}
                </span>
              </button>
            ) : (
              webPrUrl ? (
                <button
                  type="button"
                  className={styles.btn}
                  data-variant="primary"
                  data-git-open-web-pr=""
                  onClick={() => openWebUrl(webPrUrl)}
                >
                  <Icon name="arrowUpRight" size={11} />
                  <span>{t('sessions.gitDeliveryOpenWebPr')}</span>
                </button>
              ) : (
                <p className={styles.emptyNote}>{t('sessions.gitDeliveryNoPrCliOrUrl')}</p>
              )
            )}
            {webPrUrl && (
              <button
                type="button"
                className={styles.btn}
                data-git-copy-pr-url=""
                onClick={() => {
                  void writeClipboard(webPrUrl).then((ok) => {
                    if (ok) setNotice(t('sessions.gitDeliveryPrUrlCopied'));
                  });
                }}
              >
                <Icon name="link" size={11} />
                <span>{t('sessions.gitDeliveryCopyPrUrl')}</span>
              </button>
            )}
          </div>
          {prResult?.prUrl && (
            <a
              href={prResult.prUrl}
              className={styles.linkOut}
              data-git-pr-url=""
              onClick={(e) => {
                e.preventDefault();
                openWebUrl(prResult.prUrl!);
              }}
            >
              {prResult.prUrl}
            </a>
          )}
        </div>
      )}
    </section>
  );
});
