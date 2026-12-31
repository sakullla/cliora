import { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect, type FilterSelectOption } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { GitRefSelect, type GitRefOption } from '../GitRefSelect';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton, Segmented } from '../../../components/ui';
import {
  acpConfigCatalogVersion,
  readAcpConfigCatalogs,
  subscribeAcpConfigCatalog,
  type AcpCatalogChoice,
} from '../acp/acpConfigCatalog';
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
  /** Existing launcher CLI options (with ToolIcon & metadata) reused directly in FilterSelect. */
  toolOptions?: FilterSelectOption[];
  isRemote: boolean;
  isGitRepo: boolean;
  basePreview: WorktreeBasePreview | null;
  /** The same base refs the inline card and the advanced dialog list. */
  baseOptions?: GitRefOption[];
  selectedBase?: string;
  baseBusy?: boolean;
  onSelectBase?: (reference: string) => void;
  onRefreshBase?: () => void;
  prompt: string;
  attachmentCount?: number;
  attachmentsBusy?: boolean;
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
 * Reuses Cliora's FilterSelect (with ToolIcon and search) and Segmented controls instead of native selects.
 */
export function CompareLauncherPanel({
  tools,
  toolOptions,
  isRemote,
  isGitRepo,
  basePreview,
  baseOptions = [],
  selectedBase = '',
  baseBusy = false,
  onSelectBase,
  onRefreshBase,
  prompt,
  attachmentCount = 0,
  attachmentsBusy = false,
  candidates,
  launching,
  onChangeCandidates,
  onLaunchCompare,
}: CompareLauncherPanelProps) {
  const { t } = useTranslation();
  const catalogVersion = useSyncExternalStore(
    subscribeAcpConfigCatalog,
    acpConfigCatalogVersion,
    acpConfigCatalogVersion,
  );
  const modelOptionsByTool = useMemo(() => {
    void catalogVersion;
    const catalogs = readAcpConfigCatalogs();
    const byTool = new Map<string, AcpCatalogChoice[]>();
    // Prefer auto protocol entries first, then v1, deduplicating by model value.
    const sorted = [...catalogs].sort((a, b) => (a.protocol === b.protocol ? b.updatedAt - a.updatedAt : a.protocol === 'auto' ? -1 : 1));
    for (const entry of sorted) {
      const modelSelector = entry.selectors.find((sel) => sel.selector === 'model');
      if (!modelSelector || !modelSelector.options.length) continue;
      let list = byTool.get(entry.toolId);
      if (!list) {
        list = [];
        byTool.set(entry.toolId, list);
      }
      for (const choice of modelSelector.options) {
        if (!list.some((item) => item.value === choice.value)) {
          list.push(choice);
        }
      }
    }
    return byTool;
  }, [catalogVersion]);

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

  const resolvedToolOptions = useMemo<FilterSelectOption[]>(() => {
    const allowedIds = new Set(tools.map((tool) => tool.id));
    if (toolOptions && toolOptions.length > 0) {
      const matched = toolOptions.filter((opt) => !opt.group && allowedIds.has(opt.value));
      if (matched.length === tools.length) return matched;
    }
    return tools.map((tool) => ({
      value: tool.id,
      label: tool.name,
      icon: <ToolIcon toolId={tool.id} size={15} />,
    }));
  }, [tools, toolOptions]);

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

  const canLaunch = eligibility.allowed && validation.valid && !launching && !attachmentsBusy;
  const activeBaseRef = selectedBase || basePreview?.reference || '';

  return (
    <section className={styles.panel} aria-label={t('sessions.compareModeTitle')} data-compare-launcher="">
      <div className={styles.panelHead}>
        <div className={styles.panelHeading}>
          <div className={styles.panelTitle}>
            <Icon name="migration" size={14} />
            <span>{t('sessions.compareModeTitle')}</span>
            <span className={styles.countPill}>{candidates.length}/{COMPARE_MAX_CANDIDATES}</span>
          </div>
          <p className={styles.panelSubtitle}>{t('sessions.compareModeDesc')}</p>
        </div>

        {basePreview?.available && activeBaseRef && (
          <div className={styles.baseControl}>
            {onSelectBase && baseOptions.length > 0 ? (
              <>
                <span className={styles.baseLabel}>{t('sessions.compareBaseLabel')}</span>
                <GitRefSelect
                  kind="base"
                  compact
                  creatable
                  className={styles.baseSelect}
                  label={t('sessions.compareBaseLabel')}
                  value={activeBaseRef}
                  options={baseOptions}
                  disabled={launching || baseBusy}
                  triggerData={{ 'data-compare-base-ref': '' }}
                  onChange={(nextRef) => {
                    if (nextRef) onSelectBase(nextRef);
                  }}
                />
                {onRefreshBase && (
                  <IconButton
                    size="sm"
                    variant="ghost"
                    disabled={baseBusy || launching}
                    aria-label={t('sessions.worktreeBaseRefresh')}
                    title={t('sessions.worktreeBaseRefresh')}
                    icon={<Icon name="refresh" size={12} />}
                    onClick={onRefreshBase}
                  />
                )}
              </>
            ) : (
              <span className={styles.baseChip} data-compare-base-ref="">
                <Icon name="branch" size={11} />
                <span>{t('sessions.compareBaseRef', { ref: activeBaseRef })}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {attachmentCount > 0 && (
        <div className={styles.disabledBanner} role="status" data-compare-attachments-note="">
          <Icon name="info" size={14} />
          <span>{t('sessions.compareAttachmentsNote', { count: attachmentCount })}</span>
        </div>
      )}

      {!eligibility.allowed && (
        <div className={styles.disabledBanner} role="status" data-compare-disabled-reason={eligibility.reason}>
          <Icon name="alert" size={14} />
          <span>{disabledReason}</span>
        </div>
      )}

      <div className={styles.candidateList} data-compare-candidates="">
        {candidates.map((candidate, index) => {
          const tool = tools.find((item) => item.id === candidate.toolId) ?? null;
          const acpSupported = tool?.acp?.state === 'supported';
          const yoloSupport = launchYoloSupport(tool, candidate.interaction);
          const letter = CANDIDATE_LETTERS[index] ?? String(index + 1);

          return (
            <div
              key={candidate.id}
              className={styles.candidateRow}
              data-compare-candidate-row={index}
              data-lane={index}
            >
              <div className={styles.candidatePrimary}>
                <span className={styles.candidateBadge} data-lane={index}>{letter}</span>

                <div className={styles.candidateToolWrap}>
                  <FilterSelect
                    className={styles.toolSelect}
                    label={t('sessions.compareCandidateTool', { index: index + 1 })}
                    value={candidate.toolId}
                    options={resolvedToolOptions}
                    placeholder={t('home.launcher.pickTool')}
                    searchLabel={t('sessions.searchCliTool')}
                    triggerDetail={false}
                    disabled={!eligibility.allowed || launching}
                    triggerData={{ 'data-compare-candidate-tool': String(index) }}
                    onChange={(toolId) => {
                      const nextTool = tools.find((item) => item.id === toolId) ?? null;
                      const nextInteraction = nextTool?.acp?.state === 'supported' ? 'acp' : 'terminal';
                      const nextYolo = launchYoloSupport(nextTool, nextInteraction).available;
                      updateCandidate(index, {
                        toolId,
                        model: '',
                        mode: nextYolo ? candidate.mode : 'normal',
                        label: `${nextTool?.name ?? toolId} #${letter}`,
                        interaction: nextInteraction,
                      });
                    }}
                  />
                </div>

                <div className={styles.candidateControls}>
                  {acpSupported ? (
                    <Segmented<'acp' | 'terminal'>
                      size="sm"
                      label={t('sessions.compareCandidateInteraction', { index: index + 1 })}
                      value={candidate.interaction}
                      options={[
                        { value: 'acp', label: t('sessions.acpModeChat'), icon: <Icon name="chat" size={11} />, disabled: !eligibility.allowed || launching },
                        { value: 'terminal', label: t('sessions.acpModeTerminal'), icon: <Icon name="terminal" size={11} />, disabled: !eligibility.allowed || launching },
                      ]}
                      onChange={(nextInteraction) => {
                        const nextYolo = launchYoloSupport(tool, nextInteraction).available;
                        updateCandidate(index, {
                          interaction: nextInteraction,
                          model: nextInteraction === 'acp' ? candidate.model : '',
                          mode: nextYolo ? candidate.mode : 'normal',
                        });
                      }}
                    />
                  ) : (
                    <span className={styles.interactionChip} title={t('sessions.acpModeTerminal')}>
                      <Icon name="terminal" size={11} />
                      <span>{t('sessions.acpModeTerminal')}</span>
                    </span>
                  )}

                  <span data-compare-candidate-mode={index}>
                    <Segmented<LaunchMode>
                      size="sm"
                      label={t('sessions.compareCandidateMode', { index: index + 1 })}
                      value={candidate.mode}
                      options={[
                        { value: 'normal', label: t('sessions.modeNormal'), disabled: !eligibility.allowed || launching },
                        {
                          value: 'yolo',
                          label: t('sessions.modeYolo'),
                          disabled: !eligibility.allowed || launching || !yoloSupport.available,
                          title: yoloSupport.available ? t('sessions.modeYoloDesc') : (yoloSupport.reason || undefined),
                        },
                      ]}
                      onChange={(mode) => updateCandidate(index, { mode })}
                    />
                  </span>

                  <IconButton
                    size="sm"
                    variant="ghost"
                    className={styles.removeBtn}
                    data-compare-remove-candidate={index}
                    aria-label={t('sessions.compareRemoveCandidate')}
                    disabled={candidates.length <= COMPARE_MIN_CANDIDATES || launching}
                    icon={<Icon name="close" size={12} />}
                    onClick={() => removeCandidate(index)}
                  />
                </div>
              </div>

              {attachmentCount > 0 && candidate.interaction === 'terminal' && (
                <p className={styles.panelSubtitle} data-compare-candidate-attachment-skip={index}>
                  {t('sessions.compareCandidateAttachmentSkip')}
                </p>
              )}

              {candidate.interaction === 'acp' && (() => {
                const observedModels = modelOptionsByTool.get(candidate.toolId) ?? [];
                const modelOptions: FilterSelectOption[] = [
                  { value: '', label: t('sessions.compareModelDefault') },
                  ...observedModels.map((choice) => ({
                    value: choice.value,
                    label: choice.name,
                    detail: choice.name !== choice.value ? choice.value : undefined,
                    keywords: choice.value,
                  })),
                ];
                return (
                  <div className={styles.candidateModelRow}>
                    <span className={styles.modelPrefix}>
                      <Icon name="sliders" size={11} />
                      <span>{t('sessions.compareModelLabel')}</span>
                    </span>
                    <div className={styles.modelSelectWrap}>
                      <FilterSelect
                        className={styles.modelSelect}
                        label={t('sessions.compareCandidateModel', { index: index + 1 })}
                        value={candidate.model ?? ''}
                        options={modelOptions}
                        placeholder={t('sessions.compareModelPlaceholder')}
                        searchLabel={t('sessions.compareModelSearch')}
                        searchPlaceholder={t('sessions.compareModelSearchPlaceholder')}
                        creatable
                        createLabel={(val) => t('sessions.compareModelUseCustom', { model: val })}
                        triggerDetail={false}
                        disabled={!eligibility.allowed || launching}
                        triggerData={{ 'data-compare-candidate-model': String(index) }}
                        onChange={(nextModel) => updateCandidate(index, { model: nextModel })}
                      />
                    </div>
                  </div>
                );
              })()}
            </div>
          );
        })}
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

        <Button
          variant="primary"
          size="sm"
          className={styles.launchBtn}
          data-compare-launch-submit=""
          disabled={!canLaunch}
          title={!eligibility.allowed ? disabledReason : !validation.valid ? t('sessions.compareNeedPrompt') : t('sessions.compareLaunchHint')}
          icon={<Icon name="play" size={12} />}
          onClick={onLaunchCompare}
        >
          {launching ? t('sessions.compareLaunching') : t('sessions.compareLaunchAction', { count: candidates.length })}
        </Button>
      </div>
    </section>
  );
}
