import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { LaunchMode, WorktreeBasePreview } from '../../../types/launch';
import { launchYoloSupport, type AdapterDescriptor } from '../../../types/native';
import {
  COMPARE_MAX_CANDIDATES,
  COMPARE_MIN_CANDIDATES,
  evaluateCompareEligibility,
  validateCompareLaunch,
  type CompareCandidateSpec,
} from './compareGroupModel';
import styles from './Compare.module.css';

export type CompareLauncherPanelProps = {
  tools: AdapterDescriptor[];
  isRemote: boolean;
  isGitRepo: boolean;
  basePreview: WorktreeBasePreview | null;
  prompt: string;
  attachmentsBlocked: boolean;
  candidates: CompareCandidateSpec[];
  launching: boolean;
  onChangeCandidates: (next: CompareCandidateSpec[]) => void;
  onLaunchCompare: () => void;
};

const CANDIDATE_LETTERS = ['A', 'B', 'C', 'D'];

export function createDefaultCompareCandidates(tools: AdapterDescriptor[], preferredToolId?: string): CompareCandidateSpec[] {
  const usable = tools.length > 0 ? tools : [];
  if (!usable.length) return [];
  const first = usable.find((tool) => tool.id === preferredToolId) ?? usable[0];
  const second = usable.find((tool) => tool.id !== first.id) ?? first;
  return [first, second].map((tool, index) => ({
    id: `cand-${index + 1}`,
    toolId: tool.id,
    label: `${tool.name} #${CANDIDATE_LETTERS[index]}`,
    model: '',
    mode: 'normal',
    interaction: tool.acp?.state === 'supported' ? 'acp' : 'terminal',
  }));
}

/**
 * Multi-Agent Same-Prompt Parallel Worktree Compare configuration panel inside WorkbenchLauncher (R13).
 */
export function CompareLauncherPanel({
  tools,
  isRemote,
  isGitRepo,
  basePreview,
  prompt,
  attachmentsBlocked,
  candidates,
  launching,
  onChangeCandidates,
  onLaunchCompare,
}: CompareLauncherPanelProps) {
  const { t } = useTranslation();

  const eligibility = useMemo(
    () => evaluateCompareEligibility({
      isRemote,
      isGitRepo,
      baseAvailable: Boolean(basePreview?.available),
      availableToolCount: tools.length,
    }),
    [isRemote, isGitRepo, basePreview?.available, tools.length],
  );

  const validation = useMemo(
    () => validateCompareLaunch(prompt, candidates),
    [prompt, candidates],
  );

  const disabledReason = !eligibility.allowed
    ? eligibility.reason === 'remote_target'
      ? t('sessions.compareReasonRemote')
      : eligibility.reason === 'not_git_repo'
        ? t('sessions.compareReasonNotGit')
        : eligibility.reason === 'base_unavailable'
          ? t('sessions.compareReasonNoBase')
          : t('sessions.compareReasonNoTools')
    : '';

  function updateCandidate(index: number, patch: Partial<CompareCandidateSpec>) {
    const next = candidates.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    onChangeCandidates(next);
  }

  function addCandidate() {
    if (candidates.length >= COMPARE_MAX_CANDIDATES || !tools.length) return;
    const usedTools = new Set(candidates.map((item) => item.toolId));
    const nextTool = tools.find((tool) => !usedTools.has(tool.id)) ?? tools[0];
    const index = candidates.length;
    onChangeCandidates([
      ...candidates,
      {
        id: `cand-${Date.now().toString(36)}-${index + 1}`,
        toolId: nextTool.id,
        label: `${nextTool.name} #${CANDIDATE_LETTERS[index] ?? index + 1}`,
        model: '',
        mode: 'normal',
        interaction: nextTool.acp?.state === 'supported' ? 'acp' : 'terminal',
      },
    ]);
  }

  function removeCandidate(index: number) {
    if (candidates.length <= COMPARE_MIN_CANDIDATES) return;
    onChangeCandidates(candidates.filter((_, idx) => idx !== index));
  }

  const canLaunch = eligibility.allowed && validation.valid && !launching && !attachmentsBlocked;

  return (
    <section className={styles.panel} aria-label={t('sessions.compareModeTitle')} data-compare-launcher="">
      <div className={styles.panelHead}>
        <div>
          <div className={styles.panelTitle}>
            <Icon name="migration" size={14} />
            <span>{t('sessions.compareModeTitle')}</span>
          </div>
          <div className={styles.panelSubtitle}>{t('sessions.compareModeDesc')}</div>
        </div>
        {basePreview?.available && basePreview.reference && (
          <span className={styles.baseChip} data-compare-base-ref="">
            <Icon name="branch" size={11} />
            <span>{t('sessions.compareBaseRef', { ref: basePreview.reference })}</span>
          </span>
        )}
      </div>

      {attachmentsBlocked && (
        <div className={styles.disabledBanner} role="alert">
          <Icon name="alert" size={14} />
          <span>{t('sessions.compareAttachmentsBlocked')}</span>
        </div>
      )}

      {!eligibility.allowed && (
        <div className={styles.disabledBanner} role="status" data-compare-disabled-reason={eligibility.reason}>
          <Icon name="alert" size={14} />
          <span>{disabledReason}</span>
        </div>
      )}

      <div className={styles.candidateList} data-compare-candidates="">
        {candidates.map((candidate, index) => (
          <div key={candidate.id} className={styles.candidateRow} data-compare-candidate-row={index}>
            <span className={styles.candidateBadge}>{CANDIDATE_LETTERS[index] ?? index + 1}</span>
            <select
              className={styles.selectInput}
              aria-label={t('sessions.compareCandidateTool', { index: index + 1 })}
              data-compare-candidate-tool={index}
              disabled={!eligibility.allowed || launching}
              value={candidate.toolId}
              onChange={(event) => {
                const toolId = event.target.value;
                const tool = tools.find((item) => item.id === toolId);
                updateCandidate(index, {
                  toolId,
                  model: '',
                  mode: 'normal',
                  label: `${tool?.name ?? toolId} #${CANDIDATE_LETTERS[index] ?? index + 1}`,
                  interaction: tool?.acp?.state === 'supported' ? 'acp' : 'terminal',
                });
              }}
            >
              {tools.map((tool) => (
                <option key={tool.id} value={tool.id}>{tool.name}</option>
              ))}
            </select>
            <input
              type="text"
              className={styles.textInput}
              aria-label={t('sessions.compareCandidateModel', { index: index + 1 })}
              data-compare-candidate-model={index}
              disabled={!eligibility.allowed || launching || candidate.interaction !== 'acp'}
              placeholder={candidate.interaction === 'acp' ? t('sessions.compareModelPlaceholder') : t('sessions.acpModeTerminal')}
              value={candidate.model ?? ''}
              onChange={(event) => updateCandidate(index, { model: event.target.value })}
            />
            <select
              className={styles.selectInput}
              aria-label={t('sessions.compareCandidateMode', { index: index + 1 })}
              data-compare-candidate-mode={index}
              disabled={!eligibility.allowed || launching}
              value={candidate.mode}
              onChange={(event) => updateCandidate(index, { mode: event.target.value as LaunchMode })}
            >
              <option value="normal">{t('sessions.modeNormal')}</option>
              <option value="yolo" disabled={!launchYoloSupport(tools.find(tool => tool.id === candidate.toolId) ?? null, candidate.interaction).available}>
                {t('sessions.modeYolo')}
              </option>
            </select>
            <button
              type="button"
              className={styles.removeBtn}
              data-compare-remove-candidate={index}
              aria-label={t('sessions.compareRemoveCandidate')}
              disabled={candidates.length <= COMPARE_MIN_CANDIDATES || launching}
              onClick={() => removeCandidate(index)}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
      </div>

      <div className={styles.panelFooter}>
        <button
          type="button"
          className={styles.addBtn}
          data-compare-add-candidate=""
          disabled={!eligibility.allowed || candidates.length >= COMPARE_MAX_CANDIDATES || launching}
          onClick={addCandidate}
        >
          <Icon name="plus" size={12} />
          <span>{t('sessions.compareAddCandidate', { current: candidates.length, max: COMPARE_MAX_CANDIDATES })}</span>
        </button>

        <button
          type="button"
          className={styles.launchBtn}
          data-compare-launch-submit=""
          disabled={!canLaunch}
          title={!eligibility.allowed ? disabledReason : !validation.valid ? t('sessions.compareNeedPrompt') : t('sessions.compareLaunchHint')}
          onClick={onLaunchCompare}
        >
          <Icon name="play" size={12} />
          <span>{launching ? t('sessions.compareLaunching') : t('sessions.compareLaunchAction', { count: candidates.length })}</span>
        </button>
      </div>
    </section>
  );
}
