import type { ReactNode } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { updatePreLaunchSetting } from '../../models/launcherModels';
import type { RemoteAcpConfigCatalogEntry, RemoteAcpInitialSetting, WorkbenchWorktree } from '../../types/companion';
import { ListRow, Page, PageHeader, Select, SwitchRow, type SelectOption } from '../ui';
import type { WorktreeBaseKind, WorktreeChoice, WorktreeState } from './useWorktree';
import styles from '../NewChatSheet.module.css';

type OptionsPageProps = {
  yolo: { on: boolean; allowed: boolean; supported: boolean; onChange: (next: boolean) => void };
  /** Left out when a saved session is continued: it keeps its place. */
  target: { value: string; options: SelectOption<string>[]; onChange: (id: string) => void } | null;
  worktree: { state: WorktreeState; existing: WorkbenchWorktree[] } | null;
  preset: { value: string; options: SelectOption<string>[]; onChange: (id: string) => void } | null;
  settings: {
    catalog: RemoteAcpConfigCatalogEntry;
    value: RemoteAcpInitialSetting[];
    onChange: (next: RemoteAcpInitialSetting[]) => void;
  } | null;
  resumeTitle: string | null;
  onOpenResume: () => void;
  onBack: () => void;
};

function Choice({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.choice}>
      <span className={styles.choiceLabel} aria-hidden="true">{label}</span>
      {children}
    </div>
  );
}

/** Everything a new session rarely needs. What is changed here is named on the page of the new session. */
export function OptionsPage({
  yolo, target, worktree, preset, settings, resumeTitle, onOpenResume, onBack,
}: OptionsPageProps) {
  const { t } = useMobileI18n();
  const wt = worktree?.state;
  const branch = wt ? wt.branch.trim() || wt.preview?.proposedBranch : null;
  return (
    <Page
      testId="new-chat-sheet"
      header={<PageHeader title={t('newChat.options')} onBack={onBack} backTestId="new-chat-back-btn" />}
    >
      <div data-testid="new-chat-advanced-panel"><div className={styles.optionList}>
        <SwitchRow
          title={t('launch.permYolo')}
          note={t(!yolo.supported ? 'launch.yoloUnsupportedTool' : yolo.allowed ? 'newChat.yoloNote' : 'launch.yoloLocked')}
          checked={yolo.on}
          disabled={!yolo.allowed || !yolo.supported}
          onChange={yolo.onChange}
          testId="new-chat-yolo"
        />

        {target && (
          <Choice label={t('newChat.remoteHost')}>
            <Select
              label={t('newChat.remoteHost')}
              value={target.value}
              options={target.options}
              onChange={target.onChange}
              testId="new-chat-target"
            />
          </Choice>
        )}

        {wt && worktree && (
          <>
            <Choice label={t('newChat.worktree')}>
              <Select<WorktreeChoice>
                label={t('newChat.worktree')}
                value={wt.choice}
                options={[
                  { value: 'current', label: t('newChat.worktreeCurrent') },
                  ...(worktree.existing.length
                    ? [{ value: 'existing' as const, label: t('launch.worktreeExisting') }]
                    : []),
                  { value: 'create', label: t('newChat.worktreeCreate'), note: t('newChat.worktreeCreateNote') },
                ]}
                onChange={(next) => {
                  if (next === 'existing' && !wt.existingPath) wt.setExistingPath(worktree.existing[0]?.path ?? '');
                  wt.setChoice(next);
                }}
                testId="new-chat-worktree"
              />
            </Choice>

            {wt.choice === 'existing' && (
              <Choice label={t('newChat.worktreeWhich')}>
                <Select
                  label={t('newChat.worktreeWhich')}
                  value={wt.existingPath}
                  options={worktree.existing.map((item) => ({
                    value: item.path,
                    label: item.branch || item.name || item.path,
                    note: item.path,
                  }))}
                  onChange={wt.setExistingPath}
                  testId="new-chat-worktree-path"
                />
              </Choice>
            )}

            {wt.choice === 'create' && (
              <div data-testid="new-chat-worktree-preview">
                <Choice label={t('launch.worktreeBaseLabel')}>
                  <Select<WorktreeBaseKind>
                    label={t('launch.worktreeBaseLabel')}
                    value={wt.baseKind}
                    options={[
                      { value: 'default', label: t('launch.worktreeBaseDefault') },
                      { value: 'head', label: t('launch.worktreeBaseHead') },
                      { value: 'reference', label: t('newChat.worktreeBaseOther') },
                    ]}
                    onChange={wt.setBaseKind}
                    testId="new-chat-worktree-base"
                  />
                </Choice>
                <div className={styles.fields}>
                  {wt.baseKind === 'reference' && (
                    <input
                      type="text"
                      className={styles.field}
                      value={wt.baseRef}
                      onChange={(e) => wt.setBaseRef(e.target.value)}
                      placeholder={t('launch.worktreeBaseCustomPlaceholder')}
                      aria-label={t('launch.worktreeBaseCustomPlaceholder')}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      data-testid="new-chat-worktree-ref-input"
                    />
                  )}
                  <input
                    type="text"
                    className={styles.field}
                    value={wt.branch}
                    onChange={(e) => wt.setBranch(e.target.value)}
                    placeholder={t('launch.worktreeBranchPlaceholder')}
                    aria-label={t('launch.worktreeBranchLabel')}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-testid="new-chat-worktree-branch-input"
                  />
                  <p className={wt.error?.final ? styles.problem : styles.note} role="status">
                    {wt.error?.text
                      ?? (wt.preview?.available
                        ? t(branch ? 'launch.worktreeBranchProposed' : 'launch.worktreePreviewResolved', {
                            branch,
                            ref: [wt.preview.reference || wt.preview.branch || 'HEAD', wt.preview.shortCommit]
                              .filter(Boolean).join(' · '),
                          })
                        : t('launch.worktreePreviewLoading'))}
                  </p>
                  {wt.error && !wt.error.final && (
                    <button
                      type="button"
                      className={styles.link}
                      onClick={wt.retry}
                      data-testid="new-chat-worktree-retry"
                    >
                      {t('common.retry')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {preset && (
          <Choice label={t('newChat.preset')}>
            <Select
              label={t('newChat.preset')}
              value={preset.value}
              options={preset.options}
              onChange={preset.onChange}
              testId="new-chat-preset"
            />
          </Choice>
        )}

        {settings?.catalog.selectors.map((item) => (
          <Choice key={item.selector} label={t(`launch.configSelector.${item.selector}`)}>
            <Select
              label={t(`launch.configSelector.${item.selector}`)}
              value={settings.value.find((s) => s.selector === item.selector)?.value ?? ''}
              options={[
                { value: '', label: t('launch.configDefault') },
                ...item.options.map((option) => ({ value: option.value, label: option.name })),
              ]}
              onChange={(next) =>
                settings.onChange(updatePreLaunchSetting(settings.value, item.selector, next, item.configId))}
              testId={`new-chat-config-${item.selector}`}
            />
          </Choice>
        ))}

        <ListRow
          title={t('newChat.resume')}
          note={resumeTitle ?? undefined}
          onClick={onOpenResume}
          testId="new-chat-resume-open"
        />
      </div></div>
    </Page>
  );
}
