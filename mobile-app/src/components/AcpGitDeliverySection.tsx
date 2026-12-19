import { useGitConfirmation } from '@cliora/components/useGitConfirmation';
import { useCallback, useEffect, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import type { CapabilitySet } from '../models/companionModels';
import type {
  GitDeliveryStatus,
  GitMergeMode,
  GitMergeWorktreeResult,
} from '../types/companion';
import { copyTextToClipboard } from './clipboard';
import { IconBranch, IconChevronDown, IconChevronRight, IconLock, IconRefresh } from './Icons';

type AcpGitDeliverySectionProps = {
  sessionId: string;
  capabilities: CapabilitySet;
  refreshToken: number;
  onRefreshParent: () => void;
  onSendAgentPrompt?: (text: string) => Promise<boolean>;
  onToast: (message: string) => void;
};

export function AcpGitDeliverySection({
  sessionId,
  capabilities,
  refreshToken,
  onRefreshParent,
  onSendAgentPrompt,
  onToast,
}: AcpGitDeliverySectionProps) {
  const { t, locale } = useMobileI18n();
  const [status, setStatus] = useState<GitDeliveryStatus | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionsExpanded, setActionsExpanded] = useState(false);
  const [commitsExpanded, setCommitsExpanded] = useState(false);

  // Commit form
  const [commitTitle, setCommitTitle] = useState('');
  const [commitBody, setCommitBody] = useState('');
  const [commitStageAll, setCommitStageAll] = useState(false);

  // Push form
  const [pushSetUpstream, setPushSetUpstream] = useState(true);

  // Worktree merge form
  const [mergeMode, setMergeMode] = useState<GitMergeMode>('merge');
  const [mergeTarget, setMergeTarget] = useState('');
  const [conflictResult, setConflictResult] = useState<GitMergeWorktreeResult | null>(null);

  // PR form
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);

  const review = useGitConfirmation(sessionId, status, capabilities.canGitWrite && !busy && !loading,
    locale === 'zh', () => remoteRpc.gitDeliveryStatus(sessionId), setError);
  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await remoteRpc.gitDeliveryStatus(sessionId);
      setUnsupported(false);
      setStatus(res);
      if (res.defaultBaseBranch && !mergeTarget) {
        setMergeTarget(res.defaultBaseBranch);
      }
    } catch (err) {
      if (isUnsupportedHostMethodError(err)) {
        setUnsupported(true);
        setStatus(null);
      } else {
        setError(normalizeCommandError(err).message);
      }
    } finally {
      setLoading(false);
    }
  }, [sessionId, mergeTarget]);

  useEffect(() => {
    void loadStatus();
  }, [sessionId, refreshToken]);

  if (unsupported || (loading && !status)) {
    return null;
  }
  if (!status || !status.available) {
    return null;
  }

  const writeUnlocked = capabilities.canGitWrite && !status.inProgressOp;
  const stagedCount = status.stagedFiles.length;
  const unstagedCount = status.unstagedFiles.length;
  const untrackedCount = status.untrackedFiles.length;
  const hasAnyChanges = stagedCount + unstagedCount + untrackedCount > 0;

  const handleStage = async (paths: string[] | null, unstage: boolean) => {
    if (!writeUnlocked || busy) return;
    setBusy(unstage ? 'unstage' : 'stage');
    setError(null);
    try {
      const next = await remoteRpc.gitStage(sessionId, {
        paths, unstage, expectedRevision: paths || unstage ? undefined : status.worktreeRevision,
      });
      setStatus(next);
      onRefreshParent();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(null);
    }
  };

  const handleCommit = async () => {
    if (!writeUnlocked || busy || !commitTitle.trim()) return;
    setBusy('commit');
    setError(null);
    try {
      const res = await remoteRpc.gitCommit(sessionId, {
        title: commitTitle.trim(),
        body: commitBody.trim() || null,
        stageAll: commitStageAll,
        expectedRevision: commitStageAll ? status.worktreeRevision : status.indexRevision,
      });
      setStatus(res.status);
      setCommitTitle('');
      setCommitBody('');
      onToast(t('git.commitSuccess', { oid: res.shortOid, title: res.title }));
      onRefreshParent();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(null);
    }
  };

  const handlePush = async () => {
    if (!writeUnlocked || busy) return;
    setBusy('push');
    setError(null);
    try {
      const res = await remoteRpc.gitPush(sessionId, {
        remote: status.remoteName ?? null,
        setUpstream: !status.upstream && pushSetUpstream,
      });
      setStatus(res.status);
      onToast(t('git.pushSuccess', { branch: res.branch, remote: res.remote }));
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(null);
    }
  };

  const handleMergeWorktree = async (keepConflicts: boolean) => {
    if (!writeUnlocked || busy) return;
    setBusy(keepConflicts ? 'merge_keep' : 'merge');
    setError(null);
    try {
      const res = await remoteRpc.gitMergeWorktree(sessionId, {
        mode: mergeMode,
        targetBranch: mergeTarget.trim() || status.defaultBaseBranch || null,
        keepConflicts,
      });
      setStatus(res.status);
      if (res.outcome === 'conflictAborted') {
        setConflictResult(res);
      } else if (res.outcome === 'conflictKept') {
        setConflictResult(null);
        if (res.agentHandoffPrompt && onSendAgentPrompt) {
          await onSendAgentPrompt(res.agentHandoffPrompt);
        }
        onToast(t('git.conflictHandedOff'));
      } else {
        setConflictResult(null);
        onToast(t('git.mergeSuccess', { message: res.message }));
        onRefreshParent();
      }
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(null);
    }
  };

  const handleCreatePr = async () => {
    if (!writeUnlocked || busy || !prTitle.trim()) return;
    setBusy('pr');
    setError(null);
    try {
      const res = await remoteRpc.gitCreatePr(sessionId, {
        title: prTitle.trim(),
        body: prBody.trim() || null,
        baseBranch: status.defaultBaseBranch ?? null,
        draft: prDraft,
      });
      const url = res.prUrl || res.fallbackWebUrl || '';
      if (res.created && url) {
        onToast(t('git.prCreated', { url }));
        setPrTitle('');
        setPrBody('');
      } else if (res.fallbackWebUrl) {
        await copyTextToClipboard(res.fallbackWebUrl);
        onToast(t('common.copied'));
      }
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card git-delivery-card" data-testid="git-delivery-section">
      {review.prompt}
      <div className="git-delivery-card__head">
        <div className="git-delivery-card__branch">
          <IconBranch size={14} />
          <span className="git-delivery-card__title" data-testid="git-branch-name">
            {status.detachedHead ? t('git.detached') : status.branch || t('git.branch')}
          </span>
          {(status.ahead > 0 || status.behind > 0) && (
            <span className="pill pill--neutral" data-testid="git-ahead-behind">
              ↑{status.ahead} ↓{status.behind}
            </span>
          )}
        </div>
        <div className="git-delivery-card__head-actions">
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            disabled={loading || busy !== null}
            onClick={() => void loadStatus()}
            aria-label={t('common.refresh')}
            data-testid="git-status-refresh-btn"
          >
            <IconRefresh size={12} />
          </button>
          {!capabilities.isReadOnly && (
            <button
              type="button"
              className="btn btn--xs btn--secondary"
              onClick={() => setActionsExpanded((prev) => !prev)}
              aria-expanded={actionsExpanded}
              data-testid="git-actions-toggle-btn"
            >
              {!capabilities.canGitWrite && <IconLock size={11} />}
              <span>{t('git.title')}</span>
              {actionsExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            </button>
          )}
        </div>
      </div>

      {/* Status summary pills */}
      <div className="git-delivery-card__pills" data-testid="git-status-pills">
        <span className={`pill ${stagedCount > 0 ? 'pill--ok' : 'pill--neutral'}`}>
          {t('git.stagedCount', { count: stagedCount })}
        </span>
        <span className={`pill ${unstagedCount > 0 ? 'pill--warning' : 'pill--neutral'}`}>
          {t('git.unstagedCount', { count: unstagedCount })}
        </span>
        {untrackedCount > 0 && (
          <span className="pill pill--neutral">
            {t('git.untrackedCount', { count: untrackedCount })}
          </span>
        )}
        {status.upstream && <span className="meta-text mono-wrap">{status.upstream}</span>}
      </div>

      {status.inProgressOp && (
        <div className="notice-box notice-box--warning" data-testid="git-in-progress-warning">
          {t('git.inProgressWarning', { op: status.inProgressOp })}
        </div>
      )}

      {capabilities.isReadOnly && (
        <div className="meta-text" data-testid="git-readonly-notice">
          {t('git.readonlyNotice')}
        </div>
      )}

      {error && (
        <div className="notice-box notice-box--danger" role="alert" data-testid="git-error">
          {error}
        </div>
      )}

      {/* Recent commits collapsible */}
      {status.recentCommits.length > 0 && (
        <div className="git-recent">
          <button
            type="button"
            className="git-recent__toggle"
            onClick={() => setCommitsExpanded((prev) => !prev)}
            aria-expanded={commitsExpanded}
            data-testid="git-recent-commits-toggle"
          >
            <span>{t('git.recentCommits', { count: status.recentCommits.length })}</span>
            <span>{commitsExpanded ? '▾' : '▸'}</span>
          </button>
          {commitsExpanded && (
            <div className="git-recent__list" data-testid="git-recent-commits-list">
              {status.recentCommits.slice(0, 5).map((commit) => (
                <div key={commit.oid} className="git-recent__row">
                  <span className="mono-wrap git-recent__oid">{commit.shortOid}</span>
                  <span className="git-recent__subject">{commit.subject}</span>
                  <span className="meta-text">{commit.relativeTime}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Controlled Git Write Actions (R2: locked until HighRiskPersistent enabled on desktop) */}
      {!capabilities.isReadOnly && actionsExpanded && (
        <div className="git-actions-drawer" data-testid="git-actions-drawer">
          {!capabilities.canGitWrite && (
            <div
              className="notice-box notice-box--warning git-locked-banner"
              data-testid="git-high-risk-locked-notice"
            >
              <IconLock size={13} />
              <span>{t('git.highRiskLocked')}</span>
            </div>
          )}

          {/* Stage / Unstage Controls */}
          {hasAnyChanges && (
            <div className="git-action-block">
              <div className="action-row">
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  disabled={!writeUnlocked || busy !== null || unstagedCount + untrackedCount === 0}
                  onClick={() => review.request('stage', '', () => handleStage(null, false), true)}
                  data-testid="git-stage-all-btn"
                >
                  {!capabilities.canGitWrite && <IconLock size={11} />}
                  <span>{t('git.stageAll')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  disabled={!writeUnlocked || busy !== null || stagedCount === 0}
                  onClick={() => void handleStage(null, true)}
                  data-testid="git-unstage-all-btn"
                >
                  {!capabilities.canGitWrite && <IconLock size={11} />}
                  <span>{t('git.unstageAll')}</span>
                </button>
              </div>

              <div className="git-file-stage-list">
                {status.stagedFiles.map((file) => (
                  <div key={`staged:${file.path}`} className="git-file-stage-row">
                    <span className="pill pill--ok">{file.code || 'S'}</span>
                    <span className="mono-wrap git-file-stage-row__path">{file.path}</span>
                    <button
                      type="button"
                      className="btn btn--xs btn--ghost"
                      disabled={!writeUnlocked || busy !== null}
                      onClick={() => void handleStage([file.path], true)}
                      data-testid={`git-unstage-file-${file.path}`}
                    >
                      {t('git.unstageBtn')}
                    </button>
                  </div>
                ))}
                {[...status.unstagedFiles, ...status.untrackedFiles].map((file) => (
                  <div key={`unstaged:${file.path}`} className="git-file-stage-row">
                    <span className="pill pill--warning">{file.code || 'M'}</span>
                    <span className="mono-wrap git-file-stage-row__path">{file.path}</span>
                    <button
                      type="button"
                      className="btn btn--xs btn--secondary"
                      disabled={!writeUnlocked || busy !== null}
                      onClick={() => void handleStage([file.path], false)}
                      data-testid={`git-stage-file-${file.path}`}
                    >
                      {t('git.stageBtn')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Commit Form */}
          <div className="git-action-block">
            <div className="card__label">{t('git.commitSection')}</div>
            <input
              type="text"
              className="field__input"
              value={commitTitle}
              disabled={!writeUnlocked || busy !== null}
              onChange={(e) => setCommitTitle(e.target.value)}
              placeholder={t('git.commitTitlePlaceholder')}
              data-testid="git-commit-title-input"
            />
            <textarea
              className="field__textarea"
              rows={2}
              value={commitBody}
              disabled={!writeUnlocked || busy !== null}
              onChange={(e) => setCommitBody(e.target.value)}
              placeholder={t('git.commitBodyPlaceholder')}
              data-testid="git-commit-body-input"
            />
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={commitStageAll}
                disabled={!writeUnlocked || busy !== null}
                onChange={(e) => setCommitStageAll(e.target.checked)}
                data-testid="git-commit-stage-all"
              />
              <span>{t('git.commitStageAll')}</span>
            </label>
            <div className="action-row">
              <button
                type="button"
                className="btn btn--xs btn--primary"
                disabled={
                  !writeUnlocked ||
                  busy !== null ||
                  !commitTitle.trim() ||
                  (stagedCount === 0 && !commitStageAll)
                }
                onClick={() => review.request('commit', commitTitle, handleCommit, commitStageAll)}
                data-testid="git-commit-submit-btn"
              >
                {!capabilities.canGitWrite && <IconLock size={11} />}
                <span>{t('git.commitBtn')}</span>
              </button>

              {status.remoteName && (
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  disabled={!writeUnlocked || busy !== null}
                  onClick={() => review.request('push', (status.remoteName ?? '') + ' · ↑' + status.ahead, handlePush)}
                  data-testid="git-push-btn"
                >
                  {!capabilities.canGitWrite && <IconLock size={11} />}
                  <span>{t('git.pushBtn')}</span>
                </button>
              )}
            </div>
            {status.remoteName && !status.upstream && (
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={pushSetUpstream}
                  disabled={!writeUnlocked || busy !== null}
                  onChange={(e) => setPushSetUpstream(e.target.checked)}
                />
                <span>{t('git.pushSetUpstream')}</span>
              </label>
            )}
          </div>

          {/* Worktree Merge Section */}
          {status.isLinkedWorktree && (
            <div className="git-action-block" data-testid="git-worktree-merge-block">
              <div className="card__label">{t('git.mergeSection')}</div>
              <div className="segmented segmented--compact">
                {(['merge', 'squash', 'rebase'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`segmented__btn ${mergeMode === mode ? 'is-active' : ''}`}
                    disabled={!writeUnlocked || busy !== null}
                    onClick={() => setMergeMode(mode)}
                    data-testid={`git-merge-mode-${mode}`}
                  >
                    {t(`git.mergeMode.${mode}`)}
                  </button>
                ))}
              </div>
              <input
                type="text"
                className="field__input"
                value={mergeTarget}
                disabled={!writeUnlocked || busy !== null}
                onChange={(e) => setMergeTarget(e.target.value)}
                placeholder={t('git.mergeTargetPlaceholder', {
                  branch: status.defaultBaseBranch || 'main',
                })}
                data-testid="git-merge-target-input"
              />
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                disabled={!writeUnlocked || busy !== null}
                onClick={() => review.request('merge', mergeMode + ' → ' + mergeTarget, () => handleMergeWorktree(false))}
                data-testid="git-merge-submit-btn"
              >
                {!capabilities.canGitWrite && <IconLock size={11} />}
                <span>{t('git.mergeBtn')}</span>
              </button>

              {conflictResult && conflictResult.conflictedFiles.length > 0 && (
                <div
                  className="notice-box notice-box--warning"
                  data-testid="git-merge-conflict-box"
                >
                  <div>{t('git.conflictAborted')}</div>
                  <ul className="git-conflict-list">
                    {conflictResult.conflictedFiles.map((f) => (
                      <li key={f} className="mono-wrap">
                        {f}
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="btn btn--xs btn--primary"
                    disabled={!writeUnlocked || busy !== null}
                    onClick={() => review.request('conflicts', mergeMode + ' → ' + mergeTarget, () => handleMergeWorktree(true))}
                    data-testid="git-keep-conflicts-btn"
                  >
                    {t('git.keepConflictsHandoff')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Create PR Section */}
          {(status.prCli || status.webPrUrl) && (
            <div className="git-action-block" data-testid="git-pr-block">
              <div className="card__label">{t('git.prSection')}</div>
              {status.prCli ? (
                <>
                  <input
                    type="text"
                    className="field__input"
                    value={prTitle}
                    disabled={!writeUnlocked || busy !== null}
                    onChange={(e) => setPrTitle(e.target.value)}
                    placeholder={t('git.prTitlePlaceholder')}
                    data-testid="git-pr-title-input"
                  />
                  <textarea
                    className="field__textarea"
                    rows={2}
                    value={prBody}
                    disabled={!writeUnlocked || busy !== null}
                    onChange={(e) => setPrBody(e.target.value)}
                    placeholder={t('git.prBodyPlaceholder')}
                    data-testid="git-pr-body-input"
                  />
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={prDraft}
                      disabled={!writeUnlocked || busy !== null}
                      onChange={(e) => setPrDraft(e.target.checked)}
                    />
                    <span>{t('git.prDraft')}</span>
                  </label>
                  <button
                    type="button"
                    className="btn btn--xs btn--primary"
                    disabled={!writeUnlocked || busy !== null || !prTitle.trim()}
                    onClick={() => review.request('pr', prTitle + ' → ' + (status.defaultBaseBranch ?? ''), handleCreatePr)}
                    data-testid="git-pr-create-btn"
                  >
                    {!capabilities.canGitWrite && <IconLock size={11} />}
                    <span>
                      {t('git.prCreateBtn')} ({status.prCli})
                    </span>
                  </button>
                </>
              ) : status.webPrUrl ? (
                <div className="action-row">
                  <a
                    className="btn btn--xs btn--secondary"
                    href={status.webPrUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="git-pr-fallback-link"
                  >
                    {t('git.prFallbackOpen')}
                  </a>
                  <button
                    type="button"
                    className="btn btn--xs btn--ghost"
                    onClick={async () => {
                      await copyTextToClipboard(status.webPrUrl!);
                      onToast(t('common.copied'));
                    }}
                  >
                    {t('git.prFallbackCopy')}
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
