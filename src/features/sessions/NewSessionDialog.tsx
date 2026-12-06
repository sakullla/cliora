import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open as openNativeDialog } from '@tauri-apps/plugin-dialog';
import { nativeAvailable } from '../../lib/native';
import { modAria, modLabel } from '../../lib/shortcut';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button } from '../../components/ui';
import type {
  AcpEndpointSummary,
  AcpProtocolPreference,
  AcpSystemPromptMode,
} from '../../types/acp';
import type { LaunchMode, WorktreeBase, WorktreeBasePreview } from '../../types/launch';
import { defaultAcpProtocol, type AcpCapability, type AdapterDescriptor } from '../../types/native';
import type { PromptContext } from '../../types/prompts';
import type { RemoteTarget } from '../../types/remote';
import type { McpDefinition } from '../../types/resources';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import {
  AcpAdvancedConfig,
  navigateRadioGroup,
  type AcpAdvancedTab,
  type QuickProjectDirectory,
} from './AcpAdvancedConfig';
import {
  summarizeLaunchOverview,
  type AcpAdvancedState,
  type AcpPresetStore,
  type AcpServerDraft,
  type LaunchSummaryBadge,
} from './acpPresetModel';
import styles from './NewSessionDialog.module.css';

/** Maximum number of one-click CLI capsules shown in the single-row quick bar. */
const DIALOG_QUICK_TOOLS = 4;

export type LaunchAcpState = {
  capability: AcpCapability | null;
  state: 'supported' | 'unverified' | 'unsupported';
  usable: boolean;
  reason: string;
};

export type NewSessionDialogProps = {
  open: boolean;
  active?: boolean;
  onClose: () => void;

  // Target & host context
  activeRemoteTarget: RemoteTarget | null;
  activeTargetId: string;

  // Launch lifecycle & errors
  launching: boolean;
  dialogError: string;
  onClearDialogError: () => void;
  onLaunch: (fallback?: 'terminal') => void;

  // Tool selection
  terminalTools: AdapterDescriptor[];
  cliSelectOptions: FilterSelectOption[];
  selectedToolId: string;
  selectedTool: AdapterDescriptor | null;
  onPickTool: (toolId: string) => void;

  // Workspace selection
  workspaceValue: string;
  workspaceSelectOptions: FilterSelectOption[];
  workspaceUnavailable: boolean;
  workspaceValueLabel: (value: string) => string;
  onChangeWorkspace: (value: string) => void;
  onUseHomeWorkspace: () => void;
  onPickWorkspaceFolder: () => void;
  goneRemovable: string[];
  pruningRemote: boolean;
  onPruneGoneRemote: (ids: string[]) => void;
  quickProjectDirectories?: QuickProjectDirectory[];

  // Initial prompt & library picker
  initialPrompt: string;
  onChangeInitialPrompt: (value: string) => void;
  promptContext: PromptContext | null;
  businessWorkspaces: BusinessWorkspace[];

  // Interaction, launch place & permission mode
  dialogInteraction: 'terminal' | 'acp';
  savedInteraction: 'terminal' | 'acp';
  onSelectInteraction: (interaction: 'terminal' | 'acp') => void;
  launchAcp: LaunchAcpState;
  dialogPlace: 'direct' | 'worktree';
  onChoosePlace: (place: 'direct' | 'worktree') => void;
  launchMode: LaunchMode;
  onChooseMode: (mode: LaunchMode) => void;
  dialogYolo: { available: boolean; reason: 'terminal' | 'acp' | null };
  resumeLatest: boolean;
  onChangeResumeLatest: (value: boolean) => void;

  // Worktree details
  prepareDirectory: string | null;
  dialogTaskLine: string;
  basePreview: WorktreeBasePreview | null;
  baseBusy: boolean;
  baseError: string;
  baseStale: boolean;
  baseChoice: WorktreeBase | null;
  baseRef: string;
  baseEditing: boolean;
  onChangeBaseRef: (value: string) => void;
  onEditBase: () => void;
  onApplyBaseRef: () => void;
  onCancelBaseEdit: () => void;
  onSelectBaseCandidate: (candidate: string) => void;
  onUpdateBase: () => void;
  onUseCachedBase: () => void;
  branchDraft: string;
  branchEditing: boolean;
  onChangeBranchDraft: (value: string) => void;
  onStartBranchEdit: () => void;
  onFinishBranchEdit: () => void;
  onCancelBranchEdit: () => void;
  onResetBranch: () => void;
  prepareCommand: string;
  prepareLoading: boolean;
  prepareError: string;
  onChangePrepareCommand: (directory: string, value: string) => void;

  // Advanced panel toggle & ACP options
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  acpProtocol: AcpProtocolPreference;
  onChangeAcpProtocol: (protocol: AcpProtocolPreference) => void;
  acpDirectories: string[];
  acpDirectoryDraft: string;
  onChangeAcpDirectoryDraft: (value: string) => void;
  onAddAcpDirectory: (directory: string) => void;
  onRemoveAcpDirectory: (directory: string) => void;
  onSetAcpDirectories?: (directories: string[]) => void;
  acpPrompt: string;
  onChangeAcpPrompt: (value: string) => void;
  acpPromptMode: AcpSystemPromptMode;
  onChangeAcpPromptMode: (mode: AcpSystemPromptMode) => void;
  acpServers: AcpServerDraft[];
  onAddAcpServer: (server?: AcpServerDraft) => void;
  onUpdateAcpServer: (index: number, patch: Partial<AcpServerDraft>) => void;
  onRemoveAcpServer: (index: number) => void;
  onSetAcpServers?: (servers: AcpServerDraft[]) => void;
  endpointRows: AcpEndpointSummary[];
  endpointId: string;
  onChangeEndpointId: (endpointId: string) => void;

  // Optional extension hooks
  onReplaceAcpState?: (state: AcpAdvancedState) => void;
  onPickAdditionalFolder?: () => Promise<string | null>;
  presetStore?: AcpPresetStore;
  loadMcpDefinitions?: () => Promise<McpDefinition[]>;
  initialAdvancedTab?: AcpAdvancedTab;
};

export function NewSessionDialog(props: NewSessionDialogProps) {
  const {
    open,
    active = true,
    onClose,
    activeRemoteTarget,
    activeTargetId,
    launching,
    dialogError,
    onClearDialogError,
    onLaunch,
    terminalTools,
    cliSelectOptions,
    selectedToolId,
    selectedTool,
    onPickTool,
    workspaceValue,
    workspaceSelectOptions,
    workspaceUnavailable,
    workspaceValueLabel,
    onChangeWorkspace,
    onUseHomeWorkspace,
    onPickWorkspaceFolder,
    goneRemovable,
    pruningRemote,
    onPruneGoneRemote,
    quickProjectDirectories,
    initialPrompt,
    onChangeInitialPrompt,
    promptContext,
    businessWorkspaces,
    dialogInteraction,
    savedInteraction,
    onSelectInteraction,
    launchAcp,
    dialogPlace,
    onChoosePlace,
    launchMode,
    onChooseMode,
    dialogYolo,
    resumeLatest,
    onChangeResumeLatest,
    prepareDirectory,
    dialogTaskLine,
    basePreview,
    baseBusy,
    baseError,
    baseStale,
    baseChoice,
    baseRef,
    baseEditing,
    onChangeBaseRef,
    onEditBase,
    onApplyBaseRef,
    onCancelBaseEdit,
    onSelectBaseCandidate,
    onUpdateBase,
    onUseCachedBase,
    branchDraft,
    branchEditing,
    onChangeBranchDraft,
    onStartBranchEdit,
    onFinishBranchEdit,
    onCancelBranchEdit,
    onResetBranch,
    prepareCommand,
    prepareLoading,
    prepareError,
    onChangePrepareCommand,
    advancedOpen,
    onToggleAdvanced,
    acpProtocol,
    onChangeAcpProtocol,
    acpDirectories,
    acpDirectoryDraft,
    onChangeAcpDirectoryDraft,
    onAddAcpDirectory,
    onRemoveAcpDirectory,
    onSetAcpDirectories,
    acpPrompt,
    onChangeAcpPrompt,
    acpPromptMode,
    onChangeAcpPromptMode,
    acpServers,
    onAddAcpServer,
    onUpdateAcpServer,
    onRemoveAcpServer,
    onSetAcpServers,
    endpointRows,
    endpointId,
    onChangeEndpointId,
    onReplaceAcpState,
    onPickAdditionalFolder,
    presetStore,
    loadMcpDefinitions,
    initialAdvancedTab,
  } = props;

  const { t } = useTranslation();
  const [requestedTab, setRequestedTab] = useState<{ tab: AcpAdvancedTab; seq: number } | null>(null);

  useEffect(() => {
    if (!open) setRequestedTab(null);
  }, [open]);

  const openAdvancedLaunchTab = useCallback(() => {
    setRequestedTab((prev) => ({ tab: 'launch', seq: (prev?.seq ?? 0) + 1 }));
    if (!advancedOpen) onToggleAdvanced();
  }, [advancedOpen, onToggleAdvanced]);

  // Default Tauri folder picker for ACP additional directories on local host.
  const defaultPickAdditionalFolder = useCallback(async (): Promise<string | null> => {
    if (onPickAdditionalFolder) return onPickAdditionalFolder();
    if (!nativeAvailable || activeRemoteTarget) return null;
    const picked = await openNativeDialog({
      directory: true,
      multiple: false,
      title: t('sessions.acpBrowseFolder', '浏览本地文件夹'),
    });
    return typeof picked === 'string' && picked.trim() ? picked.trim() : null;
  }, [onPickAdditionalFolder, activeRemoteTarget, t]);

  const canBrowseAdditionalFolder = !activeRemoteTarget && (!!onPickAdditionalFolder || nativeAvailable);

  const conversation = !endpointId && dialogInteraction === 'acp';
  const showPlace = !endpointId && !activeRemoteTarget && !resumeLatest;
  const worktreeOptions = showPlace && dialogPlace === 'worktree' && !!prepareDirectory;
  const resumeOption = !endpointId && !!selectedTool?.resumeLatestAvailable && !activeRemoteTarget && dialogInteraction === 'terminal';
  const acpOptions = conversation && launchAcp.usable;
  const accessOption = !endpointId && (launchAcp.usable || dialogInteraction === 'acp');
  const endpointOption = endpointRows.length > 0 || !!endpointId;
  const acpUnavailable = !endpointId && dialogInteraction === 'acp' && !launchAcp.usable;
  const toolLabel = selectedTool?.name ?? '';
  const activeEndpoint = endpointId ? endpointRows.find((item) => item.id === endpointId) ?? null : null;
  const toolDefaultProtocol = defaultAcpProtocol(selectedTool);

  const quickTools = useMemo(() => {
    const base = terminalTools.slice(0, DIALOG_QUICK_TOOLS);
    if (!selectedToolId || base.some((item) => item.id === selectedToolId)) return base;
    const current = terminalTools.find((item) => item.id === selectedToolId);
    if (!current) return base;
    return [...base.slice(0, Math.max(0, DIALOG_QUICK_TOOLS - 1)), current];
  }, [terminalTools, selectedToolId]);

  const advancedSections = useMemo(
    () => [
      !endpointId ? t('sessions.advancedSectionLaunch') : null,
      acpOptions ? t('sessions.advancedSectionAcp') : null,
      worktreeOptions ? t('sessions.advancedSectionWorktree') : null,
      resumeOption ? t('sessions.advancedSectionResume') : null,
      endpointOption ? t('sessions.advancedSectionEndpoint') : null,
    ].filter((item): item is string => !!item),
    [endpointId, acpOptions, worktreeOptions, resumeOption, endpointOption, t],
  );

  const showAdvancedPane = advancedOpen && advancedSections.length > 0;
  const acpManualDependency = launchAcp.capability?.entry?.dependency && !launchAcp.capability.entry.dependency.installer
    ? launchAcp.capability.entry.dependency.name
    : null;

  const launchSummary = useMemo(
    () => summarizeLaunchOverview({
      endpointId,
      endpointName: activeEndpoint?.name,
      interaction: dialogInteraction,
      savedInteraction,
      acpUsable: launchAcp.usable,
      acpState: launchAcp.state,
      acpManualDependency,
      launchMode,
      isRemote: !!activeRemoteTarget,
      place: dialogPlace,
      resumeOption,
      resumeLatest,
      acpOptions,
      defaultProtocol: toolDefaultProtocol,
      protocol: acpProtocol,
      additionalDirectories: acpDirectories,
      systemPromptText: acpPrompt,
      mcpServers: acpServers,
      worktreeOptions,
      hasCustomWorktree: !!(branchDraft.trim() || baseChoice || prepareCommand.trim()),
    }),
    [
      endpointId,
      activeEndpoint?.name,
      dialogInteraction,
      savedInteraction,
      launchAcp.usable,
      launchAcp.state,
      acpManualDependency,
      launchMode,
      activeRemoteTarget,
      dialogPlace,
      resumeOption,
      resumeLatest,
      acpOptions,
      toolDefaultProtocol,
      acpProtocol,
      acpDirectories,
      acpPrompt,
      acpServers,
      worktreeOptions,
      branchDraft,
      baseChoice,
      prepareCommand,
    ],
  );

  const workspaceOptionsWithFallback = useMemo<FilterSelectOption[]>(() => {
    if (workspaceUnavailable && !workspaceSelectOptions.some((option) => option.value === workspaceValue)) {
      return [
        ...workspaceSelectOptions,
        {
          value: workspaceValue,
          label: workspaceValueLabel(workspaceValue),
          note: t('sessions.workspaceUnavailableFix'),
          disabled: true,
        },
      ];
    }
    return workspaceSelectOptions;
  }, [workspaceUnavailable, workspaceSelectOptions, workspaceValue, workspaceValueLabel, t]);

  function summaryBadgeText(badge: LaunchSummaryBadge): string {
    switch (badge.kind) {
      case 'endpoint':
        return badge.label || activeEndpoint?.name || t('sessions.advancedSectionEndpoint');
      case 'access_acp':
        return t('sessions.launchAccessAcp');
      case 'access_terminal':
        return t('sessions.launchAccessTerminal');
      case 'acp_unverified':
        return t('sessions.acpUnverifiedBadge');
      case 'acp_dependency':
        return badge.label ?? '';
      case 'mode_yolo':
        return t('sessions.modeYolo');
      case 'place_worktree':
        return t('sessions.advancedSectionWorktree');
      case 'resume':
        return t('sessions.advancedSectionResume');
      case 'protocol':
        return acpProtocol === 'auto'
          ? t('sessions.acpBadgeProtocolAuto', 'Auto v2')
          : t('sessions.acpProtocolV1');
      case 'dirs':
        return t('sessions.acpBadgeDirs', { count: badge.count ?? 0, defaultValue: `${badge.count ?? 0} 目录` });
      case 'prompt':
        return t('sessions.acpBadgePrompt', '系统提示');
      case 'mcp':
        return t('sessions.acpBadgeMcp', { count: badge.count ?? 0, defaultValue: `${badge.count ?? 0} MCP` });
    }
  }

  const worktreeMissingFolder = !endpointId && showPlace && dialogPlace === 'worktree' && !prepareDirectory;
  const worktreeBaseBlocked = worktreeOptions && ((!!basePreview && !basePreview.available) || !!baseError);
  const quickToolsHasSelected = quickTools.some((item) => item.id === selectedToolId);

  const canSubmit = !launching && (!!endpointId || (!!selectedToolId && !workspaceUnavailable && !acpUnavailable));

  if (!open) return null;

  return (
    <GuideDialog
      open={open}
      title={t('sessions.newSessionDialogTitle')}
      hint={t('sessions.newSessionDialogHint')}
      wide
      onClose={onClose}
    >
      {/* Mod+Enter starts the session from any field inside the dialog. */}
      <div
        className={styles.shell}
        data-expanded={showAdvancedPane ? '' : undefined}
        onKeyDown={(event) => {
          if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key !== 'Enter' || event.nativeEvent.isComposing || event.defaultPrevented) return;
          event.preventDefault();
          if (!event.repeat && canSubmit) onLaunch();
        }}
      >
        <div className={styles.columns}>
          {/* Left / Main Core Launch Column */}
          <div className={styles.mainColumn}>
            {dialogError && (
              <div className={styles.mainErrorSlot}>
                <div className={styles.errorBanner} role="alert">
                  <Icon name="alert" size={15} />
                  <div className={styles.errorBannerCopy}>
                    <p>{dialogError}</p>
                  </div>
                  {conversation && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={launching}
                      onClick={() => onLaunch('terminal')}
                      icon={<Icon name="terminal" size={13} />}
                    >
                      {t('sessions.acpFallbackTerminal')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            <div className={styles.mainPane}>
              {/* Active remote ACP endpoint banner replaces local tool + folder */}
            {endpointId && (
              <div className={styles.endpointBanner} role="status" data-endpoint-active="">
                <span className={styles.endpointGlyph} aria-hidden="true">
                  <Icon name="plug" size={16} />
                </span>
                <span className={styles.endpointCopy}>
                  <strong>{t('sessions.acpEndpointActive', { name: activeEndpoint?.name ?? endpointId })}</strong>
                  {activeEndpoint && (
                    <small>
                      {activeEndpoint.kind === 'websocket' ? t('sessions.acpTransportKind_websocket') : t('sessions.acpTransportKind_http')}
                      {' · '}
                      {activeEndpoint.host}
                    </small>
                  )}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onChangeEndpointId('');
                    onClearDialogError();
                  }}
                >
                  {t('sessions.acpEndpointBack')}
                </Button>
              </div>
            )}

            {/* Primary Pickers: CLI Tool + Workspace */}
            {!endpointId && (
              <div className={styles.primarySection}>
                <div className={styles.primaryPickers}>
                  <div className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>{t('sessions.pickToolLabel')}</span>
                    <FilterSelect
                      label={t('sessions.pickToolLabel')}
                      value={selectedToolId}
                      options={cliSelectOptions}
                      placeholder={t('home.launcher.pickTool')}
                      searchLabel={t('sessions.searchCliTool')}
                      onChange={onPickTool}
                    />
                  </div>

                  <div className={styles.fieldBlock}>
                    <span className={styles.fieldLabel}>{t('sessions.pickWorkspaceLabel')}</span>
                    <FilterSelect
                      label={t('sessions.pickWorkspaceLabel')}
                      value={workspaceValue}
                      options={workspaceOptionsWithFallback}
                      searchable
                      searchLabel={t('sessions.searchWorkspace')}
                      onPickFolder={onPickWorkspaceFolder}
                      pickFolderLabel={t('sessions.pickFolder')}
                      onChange={onChangeWorkspace}
                    />
                    {goneRemovable.length > 0 && activeRemoteTarget && (
                      <p className={styles.goneNotice} role="status" data-remote-gone="">
                        <Icon name="info" size={13} />
                        <span>{t('sessions.remoteGoneSummary', { count: goneRemovable.length, host: activeRemoteTarget.name })}</span>
                        <button
                          type="button"
                          className={styles.goneAction}
                          disabled={pruningRemote}
                          onClick={() => onPruneGoneRemote(goneRemovable)}
                        >
                          {pruningRemote ? t('sessions.remoteGonePruning') : t('sessions.remoteGonePrune')}
                        </button>
                      </p>
                    )}
                  </div>
                </div>

                {quickTools.length > 1 && (
                  <div className={styles.quickToolsRow}>
                    <span className={styles.quickToolsLabel} aria-hidden="true">{t('sessions.quickPickTools')}</span>
                    <div
                      className={styles.toolCapsules}
                      role="radiogroup"
                      aria-label={t('sessions.quickPickTools')}
                      onKeyDown={navigateRadioGroup}
                    >
                      {quickTools.map((tool, index) => {
                        const checked = selectedToolId === tool.id;
                        return (
                          <button
                            key={tool.id}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            tabIndex={checked || (!quickToolsHasSelected && index === 0) ? 0 : -1}
                            aria-label={tool.name}
                            title={tool.name}
                            className={styles.toolCapsule}
                            onClick={() => onPickTool(tool.id)}
                          >
                            <ToolIcon toolId={tool.id} size={14} />
                            <span className={styles.toolCapsuleName}>{tool.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Missing workspace recovery alert */}
            {!endpointId && workspaceUnavailable && (
              <div className={styles.workspaceMissing} role="alert" data-workspace-unavailable="">
                <Icon name="alert" size={14} />
                <span className={styles.workspaceMissingCopy}>
                  <strong>{t('sessions.workspaceUnavailable', { path: workspaceValueLabel(workspaceValue) })}</strong>
                  <small>{t('sessions.workspaceUnavailableFix')}</small>
                </span>
                <span className={styles.workspaceMissingActions}>
                  <Button size="sm" icon={<Icon name="home" size={13} />} onClick={onUseHomeWorkspace}>
                    {activeRemoteTarget
                      ? t('sessions.workspaceUseHostHome', { host: activeRemoteTarget.name })
                      : t('sessions.workspaceUseHome')}
                  </Button>
                  <Button size="sm" variant="ghost" icon={<Icon name="folder" size={13} />} onClick={onPickWorkspaceFolder}>
                    {t('sessions.pickFolder')}
                  </Button>
                </span>
              </div>
            )}

            {/* First Task / Initial Prompt Composer */}
            <div className={styles.fieldBlock} data-task-field="">
              <span className={styles.fieldLabel}>{t('sessions.initialPromptLabel')}</span>
              <div className={styles.taskComposer}>
                <textarea
                  rows={3}
                  autoFocus
                  className={styles.taskTextarea}
                  value={initialPrompt}
                  placeholder={t('sessions.newSessionTaskPlaceholder')}
                  aria-label={t('sessions.initialPromptLabel')}
                  onChange={(event) => onChangeInitialPrompt(event.target.value)}
                />
                <div className={styles.taskComposerFooter}>
                  <PromptPicker
                    active={active && open}
                    className={styles.taskPromptPicker}
                    labelClassName={styles.taskPromptLabel}
                    context={promptContext}
                    sourceKey={`new:${workspaceValue}:${activeTargetId}`}
                    workspaces={businessWorkspaces}
                    onPick={(prompt) => onChangeInitialPrompt(initialPrompt ? `${initialPrompt}\n${prompt.body}` : prompt.body)}
                  />
                </div>
              </div>
            </div>

            {/* Blocking ACP unavailable notice */}
            {conversation && !launchAcp.usable && (
              <div className={styles.acpAlert} role="alert" data-acp-launch="" data-acp-state={launchAcp.state}>
                <Icon name="alert" size={14} />
                <span className={styles.acpAlertCopy}>
                  <strong>{t('sessions.launchInteractionAcpUnavailable', { tool: toolLabel })}</strong>
                  <small data-acp-reason="">{launchAcp.reason || t('sessions.launchAcpUnavailable', { tool: toolLabel })}</small>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={launching}
                  onClick={() => onLaunch('terminal')}
                  icon={<Icon name="terminal" size={13} />}
                >
                  {t('sessions.launchInteractionAcpTerminal')}
                </Button>
              </div>
            )}

            {/* Blocking worktree missing-folder notice */}
            {worktreeMissingFolder && (
              <div className={styles.worktreeAlert} role="alert" data-worktree-alert="missing-folder">
                <Icon name="alert" size={14} />
                <span className={styles.worktreeAlertCopy}>
                  <strong>{t('sessions.worktreePlaceNew')}</strong>
                  <small>{t('sessions.worktreeNeedsFolder')}</small>
                </span>
                <span className={styles.worktreeAlertActions}>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Icon name="folder" size={13} />}
                    onClick={onPickWorkspaceFolder}
                  >
                    {t('sessions.pickFolder')}
                  </Button>
                  {!advancedOpen && (
                    <Button size="sm" variant="ghost" onClick={openAdvancedLaunchTab}>
                      {t('sessions.worktreeAlertOpenAdvanced')}
                    </Button>
                  )}
                </span>
              </div>
            )}

            {/* Blocking worktree base error / unavailable notice */}
            {worktreeBaseBlocked && (
              <div className={styles.worktreeAlert} role="alert" data-worktree-alert="base">
                <Icon name="alert" size={14} />
                <span className={styles.worktreeAlertCopy}>
                  <strong>{t('sessions.worktreeBaseFailed')}</strong>
                  {basePreview && !basePreview.available && (
                    <small>{basePreview.reason || t('sessions.worktreeBaseUnavailable')}</small>
                  )}
                  {baseError && <small>{baseError}</small>}
                </span>
                <span className={styles.worktreeAlertActions}>
                  {baseError && (
                    <Button size="sm" variant="secondary" disabled={baseBusy} onClick={onUpdateBase}>
                      {t('sessions.worktreeBaseRetry')}
                    </Button>
                  )}
                  {baseError && basePreview && (
                    <Button size="sm" variant="ghost" onClick={onUseCachedBase}>
                      {t('sessions.worktreeBaseUseCache')}
                    </Button>
                  )}
                  {!advancedOpen && (
                    <Button size="sm" variant="ghost" onClick={openAdvancedLaunchTab}>
                      {t('sessions.worktreeAlertOpenAdvanced')}
                    </Button>
                  )}
                </span>
              </div>
            )}

            {/* Compact single-row Advanced Settings trigger + effective summary badges */}
            {advancedSections.length > 0 && (
              <div className={styles.advancedBar}>
                <button
                  type="button"
                  className={styles.advancedToggle}
                  aria-expanded={advancedOpen}
                  aria-controls="new-session-advanced"
                  onClick={onToggleAdvanced}
                >
                  <Icon name="sliders" size={13} />
                  <span className={styles.advancedToggleLabel}>{t('sessions.newSessionAdvanced')}</span>
                  {!advancedOpen && launchSummary.badges.length > 0 ? (
                    <span className={styles.advancedBadges}>
                      {launchSummary.badges.slice(0, 4).map((badge, idx) => (
                        <span
                          key={`${badge.kind}-${idx}`}
                          className={styles.advancedSummaryPill}
                          data-advanced-summary-badge={badge.kind}
                          data-tone={badge.tone}
                        >
                          {summaryBadgeText(badge)}
                        </span>
                      ))}
                      {launchSummary.badges.length > 4 && (
                        <span className={styles.advancedSummaryPill} data-tone="neutral">
                          +{launchSummary.badges.length - 4}
                        </span>
                      )}
                    </span>
                  ) : (
                    <small className={styles.advancedSectionsHint}>{advancedSections.join(' · ')}</small>
                  )}
                  {launchSummary.activeCount > 0 && (
                    <span className={styles.advancedCountDot} aria-hidden="true">{launchSummary.activeCount}</span>
                  )}
                  <Icon name="chevronRight" size={12} className={styles.advancedChevron} />
                </button>
              </div>
            )}
            </div>
          </div>

          {/* Right / Expandable Column: Tabbed Launch, ACP & Worktree Advanced Workbench */}
          {showAdvancedPane && (
            <aside className={styles.advancedColumn} aria-label={t('sessions.newSessionAdvanced')}>
              <AcpAdvancedConfig
                active={active && open}
                isRemote={!!activeRemoteTarget}
                acpOptions={acpOptions}
                worktreeOptions={worktreeOptions}
                resumeOption={resumeOption}
                endpointOption={endpointOption}
                defaultProtocol={toolDefaultProtocol}
                toolLabel={toolLabel}
                workspaceLabel={workspaceValueLabel(workspaceValue)}
                accessOption={accessOption}
                dialogInteraction={dialogInteraction}
                savedInteraction={savedInteraction}
                onSelectInteraction={(interaction) => {
                  onSelectInteraction(interaction);
                  onClearDialogError();
                }}
                launchAcp={launchAcp}
                dialogPlace={dialogPlace}
                onChoosePlace={onChoosePlace}
                launchMode={launchMode}
                onChooseMode={onChooseMode}
                dialogYolo={dialogYolo}
                prepareDirectory={prepareDirectory}
                dialogTaskLine={dialogTaskLine}
                basePreview={basePreview}
                baseBusy={baseBusy}
                baseError={baseError}
                baseStale={baseStale}
                baseChoice={baseChoice}
                baseRef={baseRef}
                baseEditing={baseEditing}
                onChangeBaseRef={onChangeBaseRef}
                onEditBase={onEditBase}
                onApplyBaseRef={onApplyBaseRef}
                onCancelBaseEdit={onCancelBaseEdit}
                onSelectBaseCandidate={onSelectBaseCandidate}
                onUpdateBase={onUpdateBase}
                onUseCachedBase={onUseCachedBase}
                branchDraft={branchDraft}
                branchEditing={branchEditing}
                onChangeBranchDraft={onChangeBranchDraft}
                onStartBranchEdit={onStartBranchEdit}
                onFinishBranchEdit={onFinishBranchEdit}
                onCancelBranchEdit={onCancelBranchEdit}
                onResetBranch={onResetBranch}
                prepareCommand={prepareCommand}
                prepareLoading={prepareLoading}
                prepareError={prepareError}
                onChangePrepareCommand={onChangePrepareCommand}
                resumeLatest={resumeLatest}
                onChangeResumeLatest={onChangeResumeLatest}
                acpProtocol={acpProtocol}
                onChangeAcpProtocol={onChangeAcpProtocol}
                acpDirectories={acpDirectories}
                acpDirectoryDraft={acpDirectoryDraft}
                onChangeAcpDirectoryDraft={onChangeAcpDirectoryDraft}
                onAddAcpDirectory={onAddAcpDirectory}
                onRemoveAcpDirectory={onRemoveAcpDirectory}
                onSetAcpDirectories={onSetAcpDirectories}
                onPickFolder={canBrowseAdditionalFolder ? defaultPickAdditionalFolder : undefined}
                quickProjectDirectories={quickProjectDirectories}
                acpPrompt={acpPrompt}
                onChangeAcpPrompt={onChangeAcpPrompt}
                acpPromptMode={acpPromptMode}
                onChangeAcpPromptMode={onChangeAcpPromptMode}
                promptContext={promptContext}
                promptSourceKey={`${workspaceValue}:${activeTargetId}`}
                businessWorkspaces={businessWorkspaces}
                acpServers={acpServers}
                onAddAcpServer={onAddAcpServer}
                onUpdateAcpServer={onUpdateAcpServer}
                onRemoveAcpServer={onRemoveAcpServer}
                onSetAcpServers={onSetAcpServers}
                endpointRows={endpointRows}
                endpointId={endpointId}
                onChangeEndpointId={(nextId) => {
                  onChangeEndpointId(nextId);
                  onClearDialogError();
                }}
                onReplaceAcpState={onReplaceAcpState}
                presetStore={presetStore}
                loadMcpDefinitions={loadMcpDefinitions}
                initialTab={initialAdvancedTab}
                requestedTab={requestedTab}
              />
            </aside>
          )}
        </div>

        {/* Sticky Dialog Footer */}
        <footer className={styles.footer}>
          <span className={styles.footerMeta}>
            <Icon name="keyboard" size={12} />
            <span>{t('sessions.dialogShortcutHint', { mod: modLabel, defaultValue: `${modLabel}+Enter 快速启动` })}</span>
          </span>
          <div className={styles.footerActions}>
            <Button onClick={onClose}>{t('common.dialog.cancel')}</Button>
            <Button
              variant="primary"
              className={styles.primaryAction}
              data-dialog-save
              disabled={!canSubmit}
              title={
                endpointId
                  ? t('sessions.acpSourceEndpointStart')
                  : acpUnavailable
                    ? launchAcp.reason || t('sessions.launchAcpUnavailable', { tool: toolLabel })
                    : `${t('sessions.startInWorkbench')} (${modLabel}+Enter)`
              }
              aria-keyshortcuts={`${modAria}+Enter`}
              onClick={() => onLaunch()}
              icon={<Icon name="play" size={14} />}
            >
              {launching ? (
                t('sessions.startingSession')
              ) : (
                <>
                  {t(endpointId ? 'sessions.acpSourceEndpointStart' : 'sessions.startInWorkbench')}
                  <kbd className={styles.primaryKbd} aria-hidden="true">{modLabel}↵</kbd>
                </>
              )}
            </Button>
          </div>
        </footer>
      </div>
    </GuideDialog>
  );
}
