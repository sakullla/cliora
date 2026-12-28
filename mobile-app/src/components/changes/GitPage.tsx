import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import type { CapabilitySet } from '../../models/companionModels';
import { BottomSheet } from '../BottomSheet';
import { IconCheck } from '../Icons';
import { Button, ListGroup, ListRow, MoreMenu, Page, PageHeader, Select, SwitchRow, type MenuAction } from '../ui';
import { commitFiles, nextGitStep, safeExternalUrl, splitPath, type CommitFile, type GitStep } from './changesModel';
import { Notice, State, useFileNote } from './parts';
import { canReadAgain, useReasonText } from './text';
import type { GitDelivery, GitForm } from './useGitDelivery';
import styles from './Changes.module.css';

const MERGE_MODES = ['merge', 'squash', 'rebase'] as const;

/**
 * One step at a time: commit, then push, then create a pull request. The other steps are in the menu. A device
 * that may not write sees the state and one explanation, no form.
 */
export function GitPage({ git, caps, embedded, headerActions, onBack }: {
  git: GitDelivery; caps: CapabilitySet; embedded: boolean; headerActions: ReactNode; onBack: () => void;
}) {
  const { t } = useMobileI18n();
  const reasonText = useReasonText();
  const [chosen, setChosen] = useState<GitStep | null>(null);
  const [history, setHistory] = useState(false);
  const { status, error, busy, form, prResult } = git;

  const suggested = status?.available ? nextGitStep(status, Boolean(prResult)) : null;
  const step = git.canWrite ? chosen ?? suggested : null;
  // Another step than the suggested one is a level of its own, for the header and for the back of the system.
  const inside = chosen !== null && chosen !== suggested && git.canWrite;
  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW + 1, inside, () => {
    setChosen(null);
    return true;
  }, { swipeBack: !embedded, id: 'changes-git-step' });
  // The answer appears above whatever step comes next, which may be scrolled down.
  const prNotice = useRef<HTMLDivElement>(null);
  useEffect(() => { if (prResult) prNotice.current?.scrollIntoView({ block: 'nearest' }); }, [prResult]);
  const files = status?.available ? commitFiles(status) : [];
  const names: Record<GitStep, string> = {
    commit: t('changes.gitCommitBtn'),
    push: t('changes.gitPushBtn'),
    pr: t('changes.gitCreatePr'),
    merge: t('changes.gitMergeWorktree'),
  };

  const others: GitStep[] = !git.canWrite || !status ? [] : (['commit', 'push', 'pr', 'merge'] as const)
    .filter((item) => item !== step && (item !== 'merge' || status.isLinkedWorktree));
  const openFiles = files.some((file) => !file.staged);
  const stagedFiles = files.some((file) => file.staged || file.partial);
  const indexActions: MenuAction[] = git.canWrite && !busy ? [
    ...(openFiles ? [{ id: 'stage-all', label: t('changes.gitStageAll'), onSelect: () => void git.stage(null, false) }] : []),
    ...(stagedFiles ? [{ id: 'unstage-all', label: t('changes.gitUnstageAll'), onSelect: () => void git.stage(null, true) }] : []),
  ] : [];

  const run = async (item: GitStep) => {
    const action = { commit: git.commit, push: git.push, pr: git.createPr, merge: () => git.merge(false) }[item];
    // The state after the step decides what comes next. A merge stays open for its result.
    if (await action() && item !== 'merge') setChosen(null);
  };
  const ready = !busy && (step === 'commit' ? Boolean(form.commitTitle.trim()) && files.length > 0 && (form.commitAll || files.some((file) => file.staged || file.partial))
    : step === 'pr' ? Boolean(form.prTitle.trim())
      : true);
  const locked = caps.isReadOnly ? t('git.readonlyNotice')
    : !caps.isConnected ? t('changes.offline')
      : !caps.canGitWrite ? t('changes.gitHighRiskLocked') : null;
  const branch = status?.detachedHead ? t('git.detached') : status?.branch || status?.headOid?.slice(0, 7) || 'HEAD';

  const renderStep = () => {
    if (!status) return null;
    if (step === 'commit') return <CommitForm git={git} files={files} />;
    if (step === 'push') {
      return (
        <>
          <ListGroup title={status.ahead > 0 ? t('git.toPush', { count: status.ahead }) : t('git.toPushBranch')}>
            {status.recentCommits.slice(0, status.ahead).map((commit) => (
              <ListRow key={commit.oid} title={commit.subject} note={`${commit.shortOid} · ${commit.relativeTime}`} />
            ))}
          </ListGroup>
          <ListGroup>
            <SwitchRow
              title={t('changes.gitSetUpstream')}
              checked={form.setUpstream}
              onChange={(setUpstream) => git.edit({ setUpstream })}
              testId="changes-git-push-upstream"
            />
          </ListGroup>
        </>
      );
    }
    if (step === 'pr') {
      return (
        <>
          <div className={styles.form}>
            <Field git={git} name="prTitle" label={t('changes.gitPrTitle')} testId="changes-git-pr-title" />
            <Field git={git} name="prBody" label={t('changes.gitPrBody')} testId="changes-git-pr-body" lines={4} />
            <Field git={git} name="prBase" label={t('changes.gitTargetBranch')} testId="changes-git-pr-base" visibleLabel />
          </div>
          <ListGroup>
            <SwitchRow title={t('changes.gitPrDraft')} checked={form.prDraft} onChange={(prDraft) => git.edit({ prDraft })} testId="changes-git-pr-draft" />
          </ListGroup>
        </>
      );
    }
    if (step === 'merge') return <MergeForm git={git} />;
    if (!git.canWrite) {
      return files.length > 0 && (
        <ListGroup title={t('git.changedFiles')}>
          {files.map((file) => <FileRow key={file.path} file={file} />)}
        </ListGroup>
      );
    }
    return !prResult && <State title={t('git.nothingToDo')} testId="changes-git-done" />;
  };

  const prHref = safeExternalUrl(prResult?.prUrl ?? prResult?.fallbackWebUrl);

  return (
    <Page
      testId="changes-git-view"
      header={(
        <PageHeader
          title={chosen && step ? names[step] : 'Git'}
          onBack={() => (inside ? setChosen(null) : onBack())}
          backTestId="changes-git-back-btn"
          actions={(<>
            {headerActions}
            <MoreMenu
              testId="changes-git-more"
              groups={[
                { actions: others.map((item) => ({ id: item, label: names[item], disabled: busy, onSelect: () => setChosen(item) })) },
                { actions: indexActions },
                {
                  actions: [
                    ...(status?.recentCommits.length ? [{ id: 'history', label: t('git.recentCommits'), onSelect: () => setHistory(true) }] : []),
                    { id: 'refresh', label: t('common.refresh'), disabled: busy, onSelect: () => void git.load() },
                  ],
                },
              ]}
            />
          </>)}
        />
      )}
      footer={step && (
        <Button variant="primary" block disabled={!ready} onClick={() => void run(step)} data-testid={`changes-git-${step}-btn`}>
          {busy ? t('changes.working') : names[step]}
        </Button>
      )}
    >
      {error && (
        <Notice
          tone="danger"
          action={status && <Button disabled={busy} onClick={() => void git.load()}>{t('common.refresh')}</Button>}
          testId="changes-git-error"
        >
          {error}
        </Notice>
      )}
      {!status ? (
        error ? <State title={t('git.loadFailed')} action={<Button onClick={() => void git.load()}>{t('common.retry')}</Button>} />
          : <State title={t('common.loading')} />
      ) : !status.available ? (
        <State
          title={reasonText(status.reason, 'directory')}
          action={canReadAgain(status.reason) && <Button disabled={git.loading} onClick={() => void git.load()}>{t('common.retry')}</Button>}
          testId="changes-git-unavailable"
        />
      ) : (
        <div className={styles.git}>
          <div className={styles.branch}>
            <p className={styles.path} data-testid="changes-git-branch">{branch}</p>
            {(status.ahead > 0 || status.behind > 0) && (
              <p className={styles.muted}>{t('git.aheadBehind', { ahead: status.ahead, behind: status.behind })}</p>
            )}
          </div>
          {locked && <Notice testId="changes-git-permission-banner">{locked}</Notice>}
          {!locked && status.inProgressOp && <Notice tone="warning">{t('git.inProgressWarning', { op: status.inProgressOp })}</Notice>}
          {status.conflictedFiles.length > 0 && (
            <Notice tone="warning" testId="changes-git-conflicts">{t('git.conflictedFiles', { count: status.conflictedFiles.length })}</Notice>
          )}
          {prResult && (
            <div ref={prNotice}>
              <Notice
                tone={prResult.created ? 'plain' : 'warning'}
                testId="changes-git-pr-result"
                action={prHref && (
                  <a className={styles.link} href={prHref} target="_blank" rel="noopener noreferrer" data-testid="changes-git-pr-link">
                    {prResult.created ? t('changes.gitPrOpenLink') : t('changes.gitPrContinue')}
                  </a>
                )}
              >
                {prResult.created ? t('changes.gitPrCreated', { branch: prResult.branch })
                  : prHref ? t('changes.gitPrInBrowser') : t('changes.gitPrOnDesktop')}
              </Notice>
            </div>
          )}
          {renderStep()}
        </div>
      )}
      <BottomSheet open={history} onClose={() => setHistory(false)} title={t('git.recentCommits')} testId="changes-git-history">
        <ListGroup>
          {status?.recentCommits.map((commit) => (
            <ListRow key={commit.oid} title={commit.subject} note={`${commit.shortOid} · ${commit.relativeTime}`} />
          ))}
        </ListGroup>
      </BottomSheet>
    </Page>
  );
}

type TextField = { [K in keyof GitForm]: GitForm[K] extends string ? (string extends GitForm[K] ? K : never) : never }[keyof GitForm];

function Field({ git, name, label, testId, lines, visibleLabel }: {
  git: GitDelivery; name: TextField; label: string; testId: string; lines?: number;
  /** For a field that comes filled in, where a placeholder would never show. */
  visibleLabel?: boolean;
}) {
  const props = {
    className: styles.field,
    value: git.form[name],
    'aria-label': label,
    placeholder: label,
    onChange: (event: { target: { value: string } }) => git.edit({ [name]: event.target.value }),
    'data-testid': testId,
  };
  const input = lines ? <textarea {...props} rows={lines} /> : <input {...props} type="text" autoComplete="off" />;
  return visibleLabel ? <label className={styles.labelled}><span className={styles.muted}>{label}</span>{input}</label> : input;
}

function FileRow({ file, onToggle, checked, testId }: {
  file: CommitFile; onToggle?: () => void; checked?: boolean; testId?: string;
}) {
  const { t } = useMobileI18n();
  const fileNote = useFileNote();
  const note = fileNote(file.path, file.code, file.partial && checked === false ? [t('git.partlySelected')] : []);
  const text = (
    <span className={styles.fileText}>
      <span className={styles.fileName}>{splitPath(file.path).name}</span>
      {note && <span className={styles.fileNote}>{note}</span>}
    </span>
  );
  if (checked === undefined) return <div className={styles.fileRow}>{text}</div>;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={file.partial && !checked ? 'mixed' : checked}
      className={styles.fileRow}
      disabled={!onToggle}
      onClick={onToggle}
      data-testid={testId}
    >
      <span className={styles.checkbox} aria-hidden="true">{checked && <IconCheck size={16} />}</span>
      {text}
    </button>
  );
}

function CommitForm({ git, files }: { git: GitDelivery; files: CommitFile[] }) {
  const { t } = useMobileI18n();
  const { form, busy } = git;
  if (!files.length) return <State title={t('git.nothingToCommit')} />;
  return (
    <>
      <div className={styles.form}>
        <Field git={git} name="commitTitle" label={t('changes.gitCommitTitle')} testId="changes-git-commit-title" />
        <Field git={git} name="commitBody" label={t('changes.gitCommitBody')} testId="changes-git-commit-body" lines={2} />
      </div>
      <ListGroup testId="changes-git-stage-section">
        <SwitchRow
          title={t('git.commitStageAll')}
          checked={form.commitAll}
          disabled={busy}
          onChange={(commitAll) => git.edit({ commitAll })}
          testId="changes-git-commit-stage-all"
        />
        {files.map((file) => {
          const checked = form.commitAll || file.staged;
          return (
            <FileRow
              key={file.path}
              file={file}
              checked={checked}
              onToggle={form.commitAll || busy ? undefined : () => void git.stage([file.path], file.staged)}
              testId={`changes-git-file-${file.path}`}
            />
          );
        })}
      </ListGroup>
    </>
  );
}

function MergeForm({ git }: { git: GitDelivery }) {
  const { t } = useMobileI18n();
  const { form, mergeResult, busy } = git;
  return (
    <div className={styles.form} data-testid="changes-git-merge-section">
      <Field git={git} name="mergeTarget" label={t('git.mergeTarget')} testId="changes-git-merge-target" visibleLabel />
      <div className={styles.scopeRow}>
        <span className={styles.muted}>{t('changes.gitMergeMode')}</span>
        <Select
          label={t('changes.gitMergeMode')}
          value={form.mergeMode}
          options={MERGE_MODES.map((mode) => ({ value: mode, label: t(`git.mergeMode.${mode}`), note: t(`git.mergeNote.${mode}`) }))}
          onChange={(mergeMode) => git.edit({ mergeMode })}
          testId="changes-git-merge-mode"
        />
      </div>
      {mergeResult?.outcome === 'conflictAborted' && (
        <Notice
          tone="warning"
          testId="changes-git-merge-conflict"
          action={(
            <Button disabled={busy} onClick={() => void git.merge(true)} data-testid="changes-git-keep-conflicts">
              {t('git.keepConflictsHandoff')}
            </Button>
          )}
        >
          {t('git.conflictAborted')}
          <span className={styles.path}>{mergeResult.conflictedFiles.join('\n')}</span>
        </Notice>
      )}
      {mergeResult && mergeResult.outcome !== 'conflictAborted' && <Notice>{mergeResult.message}</Notice>}
    </div>
  );
}
