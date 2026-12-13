import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { open as openNativeDialog } from '@tauri-apps/plugin-dialog';
import { nativeAvailable } from '../../lib/native';
import { displayPath, shortPath } from '../../lib/paths';
import { modLabel } from '../../lib/shortcut';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { HostSwitcher } from '../../components/HostSwitcher';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton, Segmented } from '../../components/ui';
import { windowDragRegionProps, type WindowChrome } from '../../components/WindowControls';
import type {
  AcpEndpointSummary,
  AcpInitialSetting,
  AcpInitialSettingSelector,
  AcpProtocolPreference,
  AcpSystemPromptMode,
} from '../../types/acp';
import type { HistorySession } from '../../types/history';
import type { LaunchMode, WorktreeBase, WorktreeBasePreview } from '../../types/launch';
import { defaultAcpProtocol, type AcpCapability, type AdapterDescriptor } from '../../types/native';
import type { PromptContext } from '../../types/prompts';
import type { RemoteTarget } from '../../types/remote';
import type { McpDefinition } from '../../types/resources';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import {
  presetToAdvancedState,
  stateToPresetDraft,
  summarizeLaunchOverview,
  type AcpAdvancedState,
  type AcpPresetStore,
  type AcpServerDraft,
} from './acpPresetModel';
import {
  acpConfigCatalogVersion,
  launchInitialSettings,
  readAcpConfigCatalog,
  subscribeAcpConfigCatalog,
  withInitialSetting,
  type AcpConfigCatalog,
} from './acp/acpConfigCatalog';
import styles from './WorkbenchLauncher.module.css';

export type QuickProjectDirectory = {
  id: string;
  name: string;
  path: string;
  group?: string;
};

export type LaunchAcpState = {
  capability: AcpCapability | null;
  state: 'supported' | 'unverified' | 'unsupported';
  usable: boolean;
  reason: string;
};

export type LauncherQuickProject = {
  id: string;
  name: string;
  path: string;
  toolId?: string | null;
  isRemote?: boolean;
};

export type WorkbenchLauncherProps = {
  /** True while the launcher is visible on the main canvas (empty state or Alt+N). */
  open: boolean;
  active?: boolean;
  /** True when the user can return to an existing session via Back / Esc. */
  canClose: boolean;
  onClose: () => void;

  // Native window chrome support when the launcher occupies the top edge
  windowChrome?: WindowChrome | null;
  captionSlotRef?: (node: HTMLElement | null) => void;

  // Host switcher & empty no-tools guidance
  remoteEnabled?: boolean;
  /** The launcher repeats the host switcher only while the sidebar's own switcher is out of
   *  reach (narrow, folded or focus layout); a wide expanded sidebar keeps the only one. */
  showHostSwitcher?: boolean;
  remoteTargets?: RemoteTarget[];
  activeRemoteTarget: RemoteTarget | null;
  activeTargetId: string;
  onTargetChange?: (targetId: string) => void;
  onManageHosts?: () => void;
  onOpenHome?: () => void;
  onOpenRecords?: () => void;

  // Empty-state quick entries (recent projects & recent sessions)
  recentProjects?: LauncherQuickProject[];
  recentSessions?: HistorySession[];
  quickBusyId?: string | null;
  quickError?: string;
  onQuickErrorFallback?: () => void;
  onClearQuickError?: () => void;
  onQuickLaunchProject?: (project: LauncherQuickProject) => void;
  onQuickResumeSession?: (session: HistorySession) => void;

  // Launch lifecycle & errors
  launching: boolean;
  dialogError: string;
  onClearDialogError: () => void;
  onLaunch: (fallback?: 'terminal') => void;

  // Tool selection (single selector — no duplicated capsule bar)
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
  baseDefaultRef?: string | null;
  baseBusy: boolean;
  baseError: string;
  baseStale: boolean;
  baseChoice: WorktreeBase | null;
  baseRef: string;
  baseEditing: boolean;
  onChangeBaseRef: (value: string) => void;
  onEditBase: () => void;
  onApplyBaseRef: (explicitReference?: string) => void;
  onCancelBaseEdit: () => void;
  onSelectBaseCandidate: (candidate: string) => void;
  onUpdateBase: (explicitReference?: string) => void;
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

  // Advanced drawer toggle & ACP options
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
  /** Mode, model and thought level chosen before launch (ADR-3). The compact entry only
   *  appears once this tool has a remembered option catalog. */
  acpInitialSettings?: AcpInitialSetting[];
  onSetAcpInitialSettings?: (settings: AcpInitialSetting[]) => void;

  // Optional extension hooks
  onReplaceAcpState?: (state: AcpAdvancedState) => void;
  onPickAdditionalFolder?: () => Promise<string | null>;
  presetStore?: AcpPresetStore;
  loadMcpDefinitions?: () => Promise<McpDefinition[]>;
};

export function WorkbenchLauncher(props: WorkbenchLauncherProps) {
  const {
    open,
    active = true,
    canClose,
    onClose,
    windowChrome = null,
    captionSlotRef,
    remoteEnabled = false,
    showHostSwitcher = true,
    remoteTargets = [],
    activeRemoteTarget,
    activeTargetId,
    onTargetChange,
    onManageHosts,
    onOpenHome,
    onOpenRecords,
    recentProjects = EMPTY_QUICK_PROJECTS,
    recentSessions = EMPTY_QUICK_SESSIONS,
    quickBusyId = null,
    quickError = '',
    onQuickErrorFallback,
    onClearQuickError,
    onQuickLaunchProject,
    onQuickResumeSession,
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
    baseDefaultRef = null,
    baseBusy,
    baseError,
    baseStale,
    baseChoice,
    baseRef,
    onChangeBaseRef,
    onApplyBaseRef,
    onSelectBaseCandidate,
    onUpdateBase,
    onUseCachedBase,
    branchDraft,
    onChangeBranchDraft,
    onResetBranch,
    prepareCommand,
    prepareError,
    onChangePrepareCommand,
    advancedOpen,
    onToggleAdvanced,
    acpProtocol,
    acpDirectories,
    acpDirectoryDraft,
    onChangeAcpDirectoryDraft,
    onAddAcpDirectory,
    onRemoveAcpDirectory,
    acpPrompt,
    onChangeAcpPrompt,
    acpPromptMode,
    onChangeAcpPromptMode,
    acpServers,
    endpointRows,
    endpointId,
    onChangeEndpointId,
    acpInitialSettings = EMPTY_SETTINGS,
    onSetAcpInitialSettings,
    onReplaceAcpState,
    onPickAdditionalFolder,
    presetStore,
  } = props;

  const { t, i18n } = useTranslation();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const toolNameById = useMemo(
    () => new Map(terminalTools.map((item) => [item.id, item.name])),
    [terminalTools],
  );
  const formatRelativeTime = useCallback((stamp: number | null) => {
    if (!stamp) return null;
    const relative = new Intl.RelativeTimeFormat(i18n.language || 'zh-CN', { numeric: 'auto' });
    const minutes = Math.round((stamp - Date.now()) / 60000);
    const abs = Math.abs(minutes);
    if (abs < 1) return t('home.recent.justNow');
    if (abs < 60) return relative.format(minutes, 'minute');
    if (abs < 1440) return relative.format(Math.round(minutes / 60), 'hour');
    return relative.format(Math.round(minutes / 1440), 'day');
  }, [i18n.language, t]);

  // Focus the composer textarea when opening the launcher so the user can start typing immediately.
  useEffect(() => {
    if (!open || !active || terminalTools.length === 0) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector('dialog[open]')) return;
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, active, terminalTools.length]);

  const openAdvancedLaunchTab = useCallback(() => {
    if (!advancedOpen) onToggleAdvanced();
  }, [advancedOpen, onToggleAdvanced]);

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
  const isChatSubmit = Boolean(endpointId) || conversation;
  const showPlace = !endpointId && !activeRemoteTarget && !resumeLatest;
  const worktreeOptions = showPlace && dialogPlace === 'worktree' && !!prepareDirectory;
  const resumeOption = !endpointId && !!selectedTool?.resumeLatestAvailable && !activeRemoteTarget && dialogInteraction === 'terminal';
  const acpOptions = Boolean(endpointId) || (conversation && launchAcp.usable);
  const accessOption = !endpointId && (launchAcp.usable || dialogInteraction === 'acp');
  const endpointOption = endpointRows.length > 0 || !!endpointId;
  const acpUnavailable = !endpointId && dialogInteraction === 'acp' && !launchAcp.usable;
  const toolLabel = selectedTool?.name ?? '';
  const activeEndpoint = endpointId ? endpointRows.find((item) => item.id === endpointId) ?? null : null;
  const toolDefaultProtocol = defaultAcpProtocol(selectedTool);
  // The tool's remembered selectors decide whether the "Default" entry exists at all:
  // without a catalog the launcher looks and behaves exactly as before.
  const catalogVersion = useSyncExternalStore(subscribeAcpConfigCatalog, acpConfigCatalogVersion, acpConfigCatalogVersion);
  const settingsCatalog = useMemo(
    () => (open && selectedToolId ? readAcpConfigCatalog(selectedToolId, acpProtocol) : null),
    // catalogVersion re-reads after a session records a new catalog in this window.
    [open, selectedToolId, acpProtocol, catalogVersion],
  );
  const showSettingsEntry = conversation && launchAcp.usable && !!settingsCatalog && !!onSetAcpInitialSettings;

  const advancedSections = useMemo(
    () => [
      endpointOption ? t('sessions.advancedSectionEndpoint') : null,
      showSettingsEntry ? t('sessions.launcherSettingsLabel') : null,
      acpOptions ? t('sessions.advancedSectionAcp') : null,
      (worktreeOptions && Boolean(prepareDirectory)) ? t('sessions.advancedSectionWorktree') : null,
      resumeOption ? t('sessions.advancedSectionResume') : null,
    ].filter((item): item is string => !!item),
    [endpointOption, showSettingsEntry, acpOptions, worktreeOptions, prepareDirectory, resumeOption, t],
  );

  const showAdvancedDrawer = advancedOpen && advancedSections.length > 0;
  // The dialog is named after what it holds: only worktree fields means worktree settings.
  const advancedWorktreeOnly = worktreeOptions && !!prepareDirectory
    && !endpointOption && !showSettingsEntry && !acpOptions && !resumeOption;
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

  const worktreeMissingFolder = !endpointId && showPlace && dialogPlace === 'worktree' && !prepareDirectory;
  const worktreeBaseBlocked = worktreeOptions && ((!!basePreview && !basePreview.available) || !!baseError);
  const canSubmit = !launching && (!!endpointId || (!!selectedToolId && !workspaceUnavailable && !acpUnavailable));

  // Escape closes the advanced drawer first, then returns to the active session when possible.
  // Respects defaultPrevented / inner confirmations (which handle Escape in capture phase).
  useEffect(() => {
    if (!open || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('dialog[open]')) return;
      if (showAdvancedDrawer) {
        event.preventDefault();
        onToggleAdvanced();
        return;
      }
      if (canClose) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, active, showAdvancedDrawer, canClose, onToggleAdvanced, onClose]);

  if (!open) return null;

  const yoloDisabledHint = dialogYolo.available
    ? t('sessions.modeYoloDesc')
    : t(dialogYolo.reason === 'acp' ? 'sessions.launchYoloUnavailableAcp' : 'sessions.launchYoloUnavailableTerminal', { tool: toolLabel });

  return (
    <div
      className={styles.launcher}
      data-workbench-launcher=""
      onKeyDown={(event) => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key !== 'Enter' || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        if (!event.repeat && canSubmit) onLaunch();
      }}
    >
      {/* Chrome band over the stage: back-to-session at the top-left, native drag region, host chip and captionSlotRef. */}
      <header
        className={styles.chromeBar}
        data-window-titlebar={windowChrome ?? undefined}
        {...windowDragRegionProps(windowChrome)}
      >
        <div className={styles.chromeLead}>
          {canClose && (
            <button
              type="button"
              className={styles.backBtn}
              data-launcher-back=""
              onClick={onClose}
            >
              <Icon name="arrowLeft" size={14} />
              <span>{t('sessions.launcherBackToSession')}</span>
              <kbd aria-hidden="true">Esc</kbd>
            </button>
          )}
        </div>
        <div className={styles.chromeTail}>
          {remoteEnabled && showHostSwitcher && onTargetChange && (
            <HostSwitcher
              variant="chip"
              targets={remoteTargets}
              value={activeTargetId}
              onChange={onTargetChange}
              onManage={onManageHosts}
            />
          )}
        </div>
        {captionSlotRef && <span ref={captionSlotRef} className={styles.captionSlot} data-chrome={windowChrome ?? undefined} />}
      </header>

      <div className={styles.stageScroll} data-launcher-scroll="">
        <div className={styles.stageInner}>
          {terminalTools.length === 0 ? (
            <div className={styles.noToolsCard}>
              <span className={styles.noToolsGlyph} aria-hidden="true">
                <Icon name="terminal" size={20} />
              </span>
              <h2>{t('sessions.launcherNoToolsTitle')}</h2>
              <p>{t('sessions.emptyDetail')}</p>
              {onOpenHome && (
                <Button variant="primary" onClick={onOpenHome}>
                  <span>{t('sessions.openHome')}</span>
                  <Icon name="arrowRight" size={14} />
                </Button>
              )}
            </div>
          ) : (
            <>
              <header className={styles.hero}>
                <h2>{t('sessions.launcherTitle')}</h2>
                <p>{t('sessions.launcherSubtitle')}</p>
              </header>

              {/* In-place launch error banner preserving prompt draft */}
              {dialogError && (
                <div className={styles.alertBanner} role="alert" data-launcher-error="">
                  <Icon name="alert" size={15} />
                  <div className={styles.alertCopy}>
                    <p>{dialogError}</p>
                  </div>
                  {conversation && (
                    <div className={styles.alertActions}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={launching}
                        onClick={() => onLaunch('terminal')}
                        icon={<Icon name="terminal" size={13} />}
                      >
                        {t('sessions.acpFallbackTerminal')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Active remote ACP endpoint banner replaces local workspace + tool pickers */}
              {endpointId && (
                <div className={styles.endpointBanner} role="status" data-endpoint-active="">
                  <span className={styles.endpointGlyph} aria-hidden="true">
                    <Icon name="plug" size={15} />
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

              {/* Single compact picker row: Workspace/Project + CLI Tool */}
              {!endpointId && (
                <div className={styles.pickerRow}>
                  <div className={styles.pickerField}>
                    <span className={styles.pickerLabel}>{t('sessions.pickWorkspaceLabel')}</span>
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

                  <div className={styles.pickerField}>
                    <span className={styles.pickerLabel}>{t('sessions.pickToolLabel')}</span>
                    <FilterSelect
                      label={t('sessions.pickToolLabel')}
                      value={selectedToolId}
                      options={cliSelectOptions}
                      placeholder={t('home.launcher.pickTool')}
                      searchLabel={t('sessions.searchCliTool')}
                      onChange={onPickTool}
                    />
                  </div>
                </div>
              )}

              {/* Missing workspace recovery alert */}
              {!endpointId && workspaceUnavailable && (
                <div className={styles.alertBanner} data-tone="warning" role="alert" data-workspace-unavailable="">
                  <Icon name="alert" size={14} />
                  <span className={styles.alertCopy}>
                    <strong>{t('sessions.workspaceUnavailable', { path: workspaceValueLabel(workspaceValue) })}</strong>
                    <small>{t('sessions.workspaceUnavailableFix')}</small>
                  </span>
                  <span className={styles.alertActions}>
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

              {/* Modern floating composer card */}
              <div className={styles.composerCard} data-task-field="">
                <textarea
                  ref={textareaRef}
                  rows={3}
                  className={styles.composerTextarea}
                  data-launcher-input=""
                  value={initialPrompt}
                  placeholder={t('sessions.launcherPromptPlaceholder')}
                  aria-label={t('sessions.initialPromptLabel')}
                  onChange={(event) => onChangeInitialPrompt(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
                    if (isChatSubmit && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
                      event.preventDefault();
                      if (!event.repeat && canSubmit) onLaunch();
                    }
                  }}
                />
                <div className={styles.composerFoot}>
                  <div className={styles.composerFootLead}>
                    <PromptPicker
                      active={active && open}
                      className={styles.promptPicker}
                      labelClassName={styles.promptPickerLabel}
                      context={promptContext}
                      sourceKey={`launcher:${workspaceValue}:${activeTargetId}`}
                      workspaces={businessWorkspaces}
                      onPick={(prompt) => onChangeInitialPrompt(initialPrompt ? `${initialPrompt}\n${prompt.body}` : prompt.body)}
                    />
                  </div>
                  <div className={styles.composerFootTail}>
                    {!isChatSubmit && (
                      <span className={styles.composerHint} aria-hidden="true">
                        {t('sessions.launcherModEnterHint', { shortcut: modLabel })}
                      </span>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      className={styles.submitBtn}
                      data-launcher-submit=""
                      disabled={!canSubmit}
                      onClick={() => onLaunch()}
                      icon={<Icon name={isChatSubmit ? 'arrowUp' : 'play'} size={13} />}
                    >
                      {launching
                        ? t('sessions.loading')
                        : isChatSubmit
                          ? t('sessions.launcherSend')
                          : t('sessions.launcherStartTerminal')}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Blocking ACP unavailable notice */}
              {conversation && !launchAcp.usable && (
                <div className={styles.alertBanner} data-tone="warning" role="alert" data-acp-launch="" data-acp-state={launchAcp.state}>
                  <Icon name="alert" size={14} />
                  <span className={styles.alertCopy}>
                    <strong>{t('sessions.launchInteractionAcpUnavailable', { tool: toolLabel })}</strong>
                    <small data-acp-reason="">{launchAcp.reason || t('sessions.launchAcpUnavailable', { tool: toolLabel })}</small>
                  </span>
                  <span className={styles.alertActions}>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={launching}
                      onClick={() => onLaunch('terminal')}
                      icon={<Icon name="terminal" size={13} />}
                    >
                      {t('sessions.launchInteractionAcpTerminal')}
                    </Button>
                  </span>
                </div>
              )}

              {/* Blocking worktree missing-folder notice */}
              {worktreeMissingFolder && (
                <div className={styles.alertBanner} data-tone="warning" role="alert" data-worktree-alert="missing-folder">
                  <Icon name="alert" size={14} />
                  <span className={styles.alertCopy}>
                    <strong>{t('sessions.worktreePlaceNew')}</strong>
                    <small>{t('sessions.worktreeNeedsFolder')}</small>
                  </span>
                  <span className={styles.alertActions}>
                    <Button size="sm" variant="secondary" icon={<Icon name="folder" size={13} />} onClick={onPickWorkspaceFolder}>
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
                <div className={styles.alertBanner} data-tone="warning" role="alert" data-worktree-alert="base">
                  <Icon name="alert" size={14} />
                  <span className={styles.alertCopy}>
                    <strong>{t('sessions.worktreeBaseFailed')}</strong>
                    {basePreview && !basePreview.available && (
                      <small>{basePreview.reason || t('sessions.worktreeBaseUnavailable')}</small>
                    )}
                    {baseError && <small>{baseError}</small>}
                  </span>
                  <span className={styles.alertActions}>
                    {baseError && (
                      <Button size="sm" variant="secondary" disabled={baseBusy} onClick={() => onUpdateBase()}>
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

              {/* Grouped direct option pills below the composer card */}
              <div className={styles.optionsRow}>
                <div className={styles.optionsGroup} data-options-group="runtime" aria-label={t('sessions.launcherGroupRuntime')}>
                  {/* Chat / Terminal segmented control */}
                  {accessOption && (
                    <span data-launcher-interaction="">
                      <Segmented<'acp' | 'terminal'>
                        size="sm"
                        label={t('sessions.launchInteractionLabel')}
                        value={dialogInteraction}
                        options={[
                          { value: 'acp', label: t('sessions.acpModeChat'), icon: <Icon name="chat" size={12} /> },
                          { value: 'terminal', label: t('sessions.acpModeTerminal'), icon: <Icon name="terminal" size={12} /> },
                        ]}
                        onChange={(next) => {
                          onSelectInteraction(next);
                          onClearDialogError();
                        }}
                      />
                    </span>
                  )}

                  {/* Normal / YOLO segmented control (capability-gated) */}
                  <Segmented<LaunchMode>
                    size="sm"
                    label={t('sessions.launchModeLabel')}
                    value={launchMode}
                    options={[
                      { value: 'normal', label: t('sessions.modeNormal') },
                      { value: 'yolo', label: t('sessions.modeYolo'), disabled: !dialogYolo.available, title: yoloDisabledHint },
                    ]}
                    onChange={onChooseMode}
                  />

                  {/* Current folder / Worktree segmented control */}
                  {showPlace && (
                    <Segmented<'direct' | 'worktree'>
                      size="sm"
                      label={t('sessions.worktreePlace')}
                      value={dialogPlace}
                      options={[
                        { value: 'direct', label: t('sessions.launcherPlaceDirect'), icon: <Icon name="folder" size={12} /> },
                        { value: 'worktree', label: t('sessions.launcherPlaceWorktree'), icon: <Icon name="gitWorktree" size={12} /> },
                      ]}
                      onChange={onChoosePlace}
                    />
                  )}
                </div>

                {/* Lightweight Advanced options modal trigger */}
                {advancedSections.length > 0 && (
                  <div className={styles.optionsGroup} data-options-group="tuning" aria-label={t('sessions.launcherGroupTuning')}>
                    <button
                      type="button"
                      className={styles.advancedTrigger}
                      data-launcher-advanced=""
                      aria-expanded={advancedOpen}
                      aria-controls="new-session-advanced"
                      onClick={onToggleAdvanced}
                    >
                      <Icon name="sliders" size={13} />
                      <span>{t('sessions.launcherAdvancedDrawer')}</span>
                      {launchSummary.activeCount > 0 && (
                        <span className={styles.advancedDot} data-advanced-count={launchSummary.activeCount}>
                          {launchSummary.activeCount}
                        </span>
                      )}
                    </button>
                  </div>
                )}
              </div>

              {/* Empty-state quick access to recent projects & recent sessions */}
              {!canClose && nativeAvailable && !endpointId && (recentProjects.length > 0 || recentSessions.length > 0 || !!quickError) && (
                <div className={styles.quickArea} data-launcher-quick-entry="">
                  {quickError && (
                    <div className={styles.alertBanner} role="alert" data-launcher-quick-error="">
                      <Icon name="alert" size={15} />
                      <div className={styles.alertCopy}>
                        <p>{quickError}</p>
                      </div>
                      <div className={styles.alertActions}>
                        {onQuickErrorFallback && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={launching || !!quickBusyId}
                            onClick={onQuickErrorFallback}
                            icon={<Icon name="terminal" size={13} />}
                          >
                            {t('sessions.acpFallbackTerminal')}
                          </Button>
                        )}
                        {onClearQuickError && (
                          <IconButton
                            size="sm"
                            aria-label={t('common.dismissError')}
                            onClick={onClearQuickError}
                            icon={<Icon name="close" size={13} />}
                          />
                        )}
                      </div>
                    </div>
                  )}
                  {recentProjects.length > 0 && (
                    <section className={styles.quickSection} aria-label={t('sessions.launcherQuickProjects')}>
                      <div className={styles.quickHead}>
                        <span className={styles.quickTitle}>
                          <Icon name="folder" size={12} />
                          <span>{t('sessions.launcherQuickProjects')}</span>
                        </span>
                        {onOpenHome && (
                          <button type="button" className={styles.quickLink} data-launcher-all-projects="" onClick={onOpenHome}>
                            <span>{t('sessions.launcherAllProjects')}</span>
                            <Icon name="arrowRight" size={11} />
                          </button>
                        )}
                      </div>
                      <div className={styles.quickList}>
                        {recentProjects.map((project) => {
                          const busyItem = quickBusyId === `project:${project.id}`;
                          return (
                            <button
                              key={`${project.isRemote ? 'remote:' : 'local:'}${project.id}`}
                              type="button"
                              className={styles.quickRow}
                              data-launcher-quick-project={project.id}
                              disabled={launching || (!!quickBusyId && !busyItem)}
                              aria-label={t('sessions.launcherQuickProjectAria', { name: project.name })}
                              title={`${project.name}\n${displayPath(project.path)}`}
                              onClick={() => onQuickLaunchProject?.(project)}
                            >
                              <span className={styles.quickIcon} aria-hidden="true">
                                {project.toolId ? <ToolIcon toolId={project.toolId} size={16} /> : <Icon name={project.isRemote ? 'globe' : 'folder'} size={14} />}
                              </span>
                              <span className={styles.quickCopy}>
                                <strong>{project.name}</strong>
                                <small>{shortPath(displayPath(project.path))}</small>
                              </span>
                              <span className={styles.quickAction} aria-hidden="true">
                                <span>{busyItem ? t('sessions.loading') : t('sessions.launcherQuickLaunch')}</span>
                                <Icon name="arrowRight" size={12} />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {recentSessions.length > 0 && (
                    <section className={styles.quickSection} aria-label={t('sessions.launcherQuickSessions')}>
                      <div className={styles.quickHead}>
                        <span className={styles.quickTitle}>
                          <Icon name="records" size={12} />
                          <span>{t('sessions.launcherQuickSessions')}</span>
                        </span>
                        {onOpenRecords && (
                          <button type="button" className={styles.quickLink} data-launcher-all-records="" onClick={onOpenRecords}>
                            <span>{t('sessions.launcherAllRecords')}</span>
                            <Icon name="arrowRight" size={11} />
                          </button>
                        )}
                      </div>
                      <div className={styles.quickList}>
                        {recentSessions.map((session) => {
                          const title = session.title.trim() || t('sessions.launcherQuickUntitled');
                          const time = formatRelativeTime(session.updatedAt);
                          const toolLabelText = toolNameById.get(session.toolId) ?? session.toolId;
                          const busyItem = quickBusyId === `session:${session.id}`;
                          return (
                            <button
                              key={session.id}
                              type="button"
                              className={styles.quickRow}
                              data-launcher-quick-session={session.id}
                              disabled={launching || (!!quickBusyId && !busyItem)}
                              aria-label={t('sessions.launcherQuickSessionAria', { title })}
                              title={[title, toolLabelText, session.cwd ? displayPath(session.cwd) : ''].filter(Boolean).join('\n')}
                              onClick={() => onQuickResumeSession?.(session)}
                            >
                              <span className={styles.quickIcon} aria-hidden="true">
                                <ToolIcon toolId={session.toolId} size={16} />
                              </span>
                              <span className={styles.quickCopy}>
                                <strong>{title}</strong>
                                <small>
                                  {[toolLabelText, time, session.cwd ? shortPath(displayPath(session.cwd)) : ''].filter(Boolean).join(' · ')}
                                </small>
                              </span>
                              <span className={styles.quickAction} aria-hidden="true">
                                <span>{busyItem ? t('sessions.loading') : t('sessions.launcherQuickResume')}</span>
                                <Icon name="play" size={11} />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}

              {!remoteEnabled && (
                <footer className={styles.footRow}>
                  <span className={styles.localBadge}>
                    <Icon name="lock" size={12} />
                    <span>{t('sessions.localSessions')}</span>
                  </span>
                </footer>
              )}
            </>
          )}
        </div>
      </div>

      {/* Lightweight single-panel Advanced Options dialog */}
      <GuideDialog
        open={showAdvancedDrawer}
        title={advancedWorktreeOnly ? t('sessions.newSessionAdvancedWorktree') : t('sessions.newSessionAdvanced')}
        onClose={onToggleAdvanced}
      >
        <LauncherAdvancedModal
          acpOptions={acpOptions}
          worktreeOptions={worktreeOptions}
          resumeOption={resumeOption}
          endpointOption={endpointOption}
          endpointRows={endpointRows}
          endpointId={endpointId}
          onChangeEndpointId={onChangeEndpointId}
          settingsCatalog={showSettingsEntry ? settingsCatalog : null}
          acpInitialSettings={acpInitialSettings}
          onSetAcpInitialSettings={onSetAcpInitialSettings}
          acpDirectories={acpDirectories}
          acpDirectoryDraft={acpDirectoryDraft}
          onChangeAcpDirectoryDraft={onChangeAcpDirectoryDraft}
          onAddAcpDirectory={onAddAcpDirectory}
          onRemoveAcpDirectory={onRemoveAcpDirectory}
          onPickFolder={canBrowseAdditionalFolder ? defaultPickAdditionalFolder : undefined}
          acpPrompt={acpPrompt}
          onChangeAcpPrompt={onChangeAcpPrompt}
          acpPromptMode={acpPromptMode}
          onChangeAcpPromptMode={onChangeAcpPromptMode}
          resumeLatest={resumeLatest}
          onChangeResumeLatest={onChangeResumeLatest}
          prepareDirectory={prepareDirectory}
          dialogTaskLine={dialogTaskLine}
          basePreview={basePreview}
          baseDefaultRef={baseDefaultRef}
          baseBusy={baseBusy}
          baseError={baseError}
          baseStale={baseStale}
          baseChoice={baseChoice}
          baseRef={baseRef}
          onChangeBaseRef={onChangeBaseRef}
          onApplyBaseRef={onApplyBaseRef}
          onSelectBaseCandidate={onSelectBaseCandidate}
          onUpdateBase={onUpdateBase}
          onUseCachedBase={onUseCachedBase}
          branchDraft={branchDraft}
          onChangeBranchDraft={onChangeBranchDraft}
          onResetBranch={onResetBranch}
          prepareCommand={prepareCommand}
          prepareError={prepareError}
          onChangePrepareCommand={onChangePrepareCommand}
          acpProtocol={acpProtocol}
          acpServers={acpServers}
          onReplaceAcpState={onReplaceAcpState}
          presetStore={presetStore}
          onClose={onToggleAdvanced}
        />
      </GuideDialog>
    </div>
  );
}

const EMPTY_SETTINGS: AcpInitialSetting[] = [];
const EMPTY_QUICK_PROJECTS: LauncherQuickProject[] = [];
const EMPTY_QUICK_SESSIONS: HistorySession[] = [];

const SELECTOR_LABEL: Record<AcpInitialSettingSelector, string> = {
  mode: 'sessions.acpModeLabel',
  model: 'sessions.acpModelLabel',
  thought_level: 'sessions.acpThoughtLabel',
};

function LauncherAdvancedModal({
  acpOptions,
  worktreeOptions,
  resumeOption,
  endpointOption,
  endpointRows,
  endpointId,
  onChangeEndpointId,
  settingsCatalog,
  acpInitialSettings,
  onSetAcpInitialSettings,
  acpDirectories,
  acpDirectoryDraft,
  onChangeAcpDirectoryDraft,
  onAddAcpDirectory,
  onRemoveAcpDirectory,
  onPickFolder,
  acpPrompt,
  onChangeAcpPrompt,
  acpPromptMode,
  onChangeAcpPromptMode,
  resumeLatest,
  onChangeResumeLatest,
  prepareDirectory,
  dialogTaskLine,
  basePreview,
  baseDefaultRef,
  baseBusy,
  baseError,
  baseStale,
  baseChoice,
  baseRef,
  onChangeBaseRef,
  onApplyBaseRef,
  onSelectBaseCandidate,
  onUpdateBase,
  onUseCachedBase,
  branchDraft,
  onChangeBranchDraft,
  onResetBranch,
  prepareCommand,
  prepareError,
  onChangePrepareCommand,
  acpProtocol,
  acpServers,
  onReplaceAcpState,
  presetStore,
  onClose,
}: {
  acpOptions: boolean;
  worktreeOptions: boolean;
  resumeOption: boolean;
  endpointOption: boolean;
  endpointRows: AcpEndpointSummary[];
  endpointId: string;
  onChangeEndpointId: (endpointId: string) => void;
  settingsCatalog: AcpConfigCatalog | null;
  acpInitialSettings: AcpInitialSetting[];
  onSetAcpInitialSettings?: (settings: AcpInitialSetting[]) => void;
  acpDirectories: string[];
  acpDirectoryDraft: string;
  onChangeAcpDirectoryDraft: (value: string) => void;
  onAddAcpDirectory: (directory: string) => void;
  onRemoveAcpDirectory: (directory: string) => void;
  onPickFolder?: () => Promise<string | null>;
  acpPrompt: string;
  onChangeAcpPrompt: (value: string) => void;
  acpPromptMode: AcpSystemPromptMode;
  onChangeAcpPromptMode: (mode: AcpSystemPromptMode) => void;
  resumeLatest: boolean;
  onChangeResumeLatest: (value: boolean) => void;
  prepareDirectory: string | null;
  dialogTaskLine: string;
  basePreview: WorktreeBasePreview | null;
  baseDefaultRef: string | null;
  baseBusy: boolean;
  baseError: string;
  baseStale: boolean;
  baseChoice: WorktreeBase | null;
  baseRef: string;
  onChangeBaseRef: (value: string) => void;
  onApplyBaseRef: (explicitReference?: string) => void;
  onSelectBaseCandidate: (candidate: string) => void;
  onUpdateBase: (explicitReference?: string) => void;
  onUseCachedBase: () => void;
  branchDraft: string;
  onChangeBranchDraft: (value: string) => void;
  onResetBranch: () => void;
  prepareCommand: string;
  prepareError: string;
  onChangePrepareCommand: (directory: string, value: string) => void;
  acpProtocol: AcpProtocolPreference;
  acpServers: AcpServerDraft[];
  onReplaceAcpState?: (state: AcpAdvancedState) => void;
  presetStore?: AcpPresetStore;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const baseInputId = useId();
  const baseListId = useId();
  const branchInputId = useId();
  const [presets, setPresets] = useState<Awaited<ReturnType<AcpPresetStore['loadPresets']>>>([]);
  const [presetName, setPresetName] = useState('');
  const [presetBusy, setPresetBusy] = useState(false);
  const [presetError, setPresetError] = useState('');

  const [baseEditingLocal, setBaseEditingLocal] = useState(false);
  const [baseFilterDirty, setBaseFilterDirty] = useState(false);
  const [baseMenuOpen, setBaseMenuOpen] = useState(false);
  const [baseMenuActive, setBaseMenuActive] = useState(0);
  const [baseMenuNavigated, setBaseMenuNavigated] = useState(false);
  const [baseMenuBox, setBaseMenuBox] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const [basePortalTarget, setBasePortalTarget] = useState<HTMLElement>(document.body);
  const baseComboRef = useRef<HTMLDivElement>(null);
  const baseInputRef = useRef<HTMLInputElement>(null);
  const baseMenuRef = useRef<HTMLDivElement>(null);

  const [branchFocused, setBranchFocused] = useState(false);
  const [branchLocal, setBranchLocal] = useState('');

  const effectiveDefaultRef = baseDefaultRef ?? (basePreview?.kind === 'default' && basePreview.available ? basePreview.reference : null);
  const committedBase = baseChoice?.kind === 'reference'
    ? baseChoice.reference
    : (basePreview?.available && basePreview.reference ? basePreview.reference : '');
  const displayedBase = baseEditingLocal ? baseRef : committedBase;

  const baseCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const push = (value: string | null | undefined) => {
      const trimmed = value?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      list.push(trimmed);
    };
    if (effectiveDefaultRef) push(effectiveDefaultRef);
    if (basePreview?.available) push(basePreview.reference);
    for (const candidate of basePreview?.candidates ?? []) push(candidate);
    return list;
  }, [basePreview, effectiveDefaultRef]);

  const baseNeedle = baseFilterDirty ? baseRef.trim().toLowerCase() : '';
  const visibleBaseCandidates = useMemo(() => {
    if (!baseNeedle) return baseCandidates;
    return baseCandidates.filter((candidate) => candidate.toLowerCase().includes(baseNeedle));
  }, [baseCandidates, baseNeedle]);

  useLayoutEffect(() => {
    setBasePortalTarget(baseComboRef.current?.closest('dialog') ?? document.body);
  }, [worktreeOptions, prepareDirectory]);

  useLayoutEffect(() => {
    if (!baseMenuOpen || !baseComboRef.current) return;
    const place = () => {
      const rect = baseComboRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(Math.max(rect.width, 220), window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upward = below < 180 && above > below;
      const next = {
        left,
        width,
        maxHeight: Math.max(120, Math.min(240, upward ? above : below)),
        top: upward ? undefined : rect.bottom + 4,
        bottom: upward ? window.innerHeight - rect.top + 4 : undefined,
      };
      setBaseMenuBox((cur) => cur && cur.left === next.left && cur.width === next.width && cur.maxHeight === next.maxHeight && cur.top === next.top && cur.bottom === next.bottom ? cur : next);
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [baseMenuOpen]);

  useEffect(() => {
    if (!baseMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (baseComboRef.current?.contains(target) || baseMenuRef.current?.contains(target)) return;
      setBaseMenuOpen(false);
      setBaseFilterDirty(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [baseMenuOpen]);

  useEffect(() => {
    if (!baseMenuOpen) return;
    const currentIndex = visibleBaseCandidates.findIndex((item) => item === committedBase);
    setBaseMenuActive(currentIndex >= 0 ? currentIndex : 0);
    setBaseMenuNavigated(false);
  }, [baseMenuOpen, baseNeedle, visibleBaseCandidates.length]);

  const proposedBranch = basePreview?.proposedBranch ?? '';
  const branchExplicit = !!branchDraft.trim();
  const committedBranch = branchDraft.trim() || proposedBranch;
  const displayedBranch = branchFocused ? branchLocal : committedBranch;

  useEffect(() => {
    if (!presetStore || !acpOptions) return undefined;
    let cancelled = false;
    void presetStore.loadPresets().then((rows) => {
      if (!cancelled) setPresets(rows);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [presetStore, acpOptions]);

  const shownInitial = settingsCatalog ? launchInitialSettings(acpInitialSettings, settingsCatalog) : [];

  return (
    <div className={styles.advancedModal} data-launcher-advanced-drawer="">
      {endpointOption && (
        <section className={styles.advancedSection}>
          <label className={styles.advancedField}>
            <span className={styles.advancedLabel}>{t('sessions.advancedSectionEndpoint')}</span>
            <select
              data-launcher-endpoint=""
              value={endpointId}
              onChange={(event) => onChangeEndpointId(event.target.value)}
            >
              <option value="">{t('sessions.acpEndpointBack')}</option>
              {endpointRows.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}{ep.url ? ` (${ep.url})` : ''}
                </option>
              ))}
            </select>
          </label>
        </section>
      )}

      {settingsCatalog && onSetAcpInitialSettings && (
        <section className={styles.advancedSection}>
          <div className={styles.advancedSectionHead}>
            <span className={styles.advancedLabel}>{t('sessions.launcherSettingsLabel')}</span>
            {shownInitial.length > 0 && (
              <button type="button" className={styles.settingsReset} onClick={() => onSetAcpInitialSettings([])}>
                {t('sessions.launcherSettingsReset')}
              </button>
            )}
          </div>
          <div className={styles.advancedGrid}>
            {settingsCatalog.selectors.map((entry) => {
              const current = shownInitial.find((item) => item.selector === entry.selector)?.value ?? '';
              const known = !current || entry.options.some((choice) => choice.value === current);
              return (
                <label key={entry.selector} className={styles.advancedField}>
                  <span className={styles.advancedSubLabel}>{t(SELECTOR_LABEL[entry.selector])}</span>
                  <select
                    data-launcher-setting={entry.selector}
                    value={current}
                    onChange={(event) => onSetAcpInitialSettings(withInitialSetting(acpInitialSettings, entry.selector, event.target.value, entry.configId))}
                  >
                    <option value="">{t('sessions.launcherSettingsDefault')}</option>
                    {!known && <option value={current}>{current}</option>}
                    {entry.options.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
                  </select>
                </label>
              );
            })}
          </div>
        </section>
      )}

      {acpOptions && (
        <section className={styles.advancedSection}>
          <span className={styles.advancedLabel}>{t('sessions.acpAdditionalDirs')}</span>
          <div className={styles.advancedRow}>
            <input
              type="text"
              value={acpDirectoryDraft}
              placeholder={t('sessions.acpAdditionalDirPlaceholder')}
              onChange={(event) => onChangeAcpDirectoryDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && acpDirectoryDraft.trim()) {
                  event.preventDefault();
                  onAddAcpDirectory(acpDirectoryDraft.trim());
                }
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={!acpDirectoryDraft.trim()}
              onClick={() => onAddAcpDirectory(acpDirectoryDraft.trim())}
            >
              {t('sessions.acpAdditionalDirAdd')}
            </Button>
            {onPickFolder && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  void onPickFolder().then((picked) => {
                    if (picked) onAddAcpDirectory(picked);
                  });
                }}
              >
                <Icon name="folder" size={12} />
              </Button>
            )}
          </div>
          {acpDirectories.length > 0 && (
            <ul className={styles.advancedChipList}>
              {acpDirectories.map((dir) => (
                <li key={dir} className={styles.advancedChip}>
                  <span title={dir}>{shortPath(displayPath(dir))}</span>
                  <button type="button" aria-label={t('common.dialog.close')} onClick={() => onRemoveAcpDirectory(dir)}>
                    <Icon name="close" size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {acpOptions && (
        <section className={styles.advancedSection}>
          <div className={styles.advancedSectionHead}>
            <span className={styles.advancedLabel}>{t('sessions.acpSystemPrompt')}</span>
            <Segmented<AcpSystemPromptMode>
              size="sm"
              label={t('sessions.acpSystemPromptMode')}
              value={acpPromptMode}
              options={[
                { value: 'append', label: t('sessions.acpSystemPromptAppend') },
                { value: 'override', label: t('sessions.acpSystemPromptOverride') },
              ]}
              onChange={onChangeAcpPromptMode}
            />
          </div>
          <textarea
            className={styles.advancedTextarea}
            rows={3}
            value={acpPrompt}
            placeholder={t('sessions.acpSystemPromptPlaceholder')}
            onChange={(event) => onChangeAcpPrompt(event.target.value)}
          />
        </section>
      )}

      {worktreeOptions && prepareDirectory && (
        <section className={styles.advancedSection}>
          <span className={styles.advancedLabel}>{t('sessions.advancedSectionWorktree')}</span>
          <div className={styles.advancedGrid}>
            <div className={styles.advancedField}>
              <label htmlFor={baseInputId} className={styles.advancedSubLabel}>{t('sessions.worktreeBase')}</label>
              <div className={styles.advancedRow}>
                <div ref={baseComboRef} className={styles.baseCombo}>
                  <input
                    ref={baseInputRef}
                    id={baseInputId}
                    type="text"
                    value={displayedBase}
                    placeholder={basePreview?.reference ?? (baseBusy ? t('sessions.worktreeBaseLoading') : t('sessions.worktreeRefPlaceholder'))}
                    spellCheck={false}
                    autoComplete="off"
                    aria-autocomplete="list"
                    aria-controls={baseMenuOpen ? baseListId : undefined}
                    onFocus={() => {
                      if (!baseEditingLocal) onChangeBaseRef(committedBase);
                      setBaseEditingLocal(true);
                      setBaseFilterDirty(false);
                    }}
                    onClick={() => {
                      if (baseCandidates.length > 0 && !baseMenuOpen) {
                        setBaseFilterDirty(false);
                        setBaseMenuOpen(true);
                      }
                    }}
                    onChange={(event) => {
                      onChangeBaseRef(event.target.value);
                      setBaseEditingLocal(true);
                      setBaseFilterDirty(true);
                      if (baseCandidates.length > 0) setBaseMenuOpen(true);
                    }}
                    onBlur={(event) => {
                      const nextTarget = event.relatedTarget as Node | null;
                      if (nextTarget && (baseComboRef.current?.contains(nextTarget) || baseMenuRef.current?.contains(nextTarget))) return;
                      setBaseMenuOpen(false);
                      setBaseEditingLocal(false);
                      setBaseFilterDirty(false);
                      onApplyBaseRef(event.currentTarget.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowDown') {
                        if (baseCandidates.length > 0) {
                          event.preventDefault();
                          if (!baseMenuOpen) {
                            setBaseFilterDirty(false);
                            setBaseMenuOpen(true);
                          } else if (visibleBaseCandidates.length > 0) {
                            setBaseMenuNavigated(true);
                            setBaseMenuActive((idx) => Math.min(idx + 1, visibleBaseCandidates.length - 1));
                          }
                        }
                        return;
                      }
                      if (event.key === 'ArrowUp' && baseMenuOpen && visibleBaseCandidates.length > 0) {
                        event.preventDefault();
                        setBaseMenuNavigated(true);
                        setBaseMenuActive((idx) => Math.max(idx - 1, 0));
                        return;
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        if (baseMenuOpen && visibleBaseCandidates.length > 0 && (baseMenuNavigated || (baseFilterDirty && visibleBaseCandidates.length === 1))) {
                          const picked = visibleBaseCandidates[Math.min(baseMenuActive, visibleBaseCandidates.length - 1)];
                          if (picked) {
                            setBaseMenuOpen(false);
                            setBaseEditingLocal(false);
                            setBaseFilterDirty(false);
                            onSelectBaseCandidate(picked);
                            return;
                          }
                        }
                        setBaseMenuOpen(false);
                        setBaseEditingLocal(false);
                        setBaseFilterDirty(false);
                        onApplyBaseRef(event.currentTarget.value);
                        return;
                      }
                      if (event.key === 'Escape' && baseMenuOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        setBaseMenuOpen(false);
                        setBaseFilterDirty(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={styles.baseComboToggle}
                    data-launcher-base-dropdown=""
                    data-open={baseMenuOpen || undefined}
                    aria-label={t('sessions.worktreeBaseCandidates')}
                    aria-haspopup="listbox"
                    aria-expanded={baseMenuOpen}
                    aria-controls={baseMenuOpen ? baseListId : undefined}
                    disabled={baseCandidates.length === 0}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      if (baseMenuOpen) {
                        setBaseMenuOpen(false);
                        setBaseFilterDirty(false);
                      } else {
                        if (!baseEditingLocal) onChangeBaseRef(committedBase);
                        setBaseEditingLocal(true);
                        setBaseFilterDirty(false);
                        setBaseMenuOpen(true);
                        baseInputRef.current?.focus();
                      }
                    }}
                  >
                    <Icon name="chevronDown" size={13} />
                  </button>
                  {baseMenuOpen && baseMenuBox && createPortal(
                    <div
                      ref={baseMenuRef}
                      id={baseListId}
                      role="listbox"
                      aria-label={t('sessions.worktreeBaseCandidates')}
                      className={styles.baseComboPanel}
                      data-launcher-base-menu=""
                      style={{
                        top: baseMenuBox.top,
                        bottom: baseMenuBox.bottom,
                        left: baseMenuBox.left,
                        width: baseMenuBox.width,
                        maxHeight: baseMenuBox.maxHeight,
                      }}
                    >
                      {visibleBaseCandidates.length > 0 ? visibleBaseCandidates.map((candidate, index) => {
                        const selected = candidate === committedBase;
                        const isDefault = !!effectiveDefaultRef && candidate === effectiveDefaultRef;
                        return (
                          <button
                            key={candidate}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={styles.baseComboOption}
                            data-active={index === baseMenuActive || undefined}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseMove={() => { if (baseMenuActive !== index) setBaseMenuActive(index); }}
                            onClick={() => {
                              setBaseMenuOpen(false);
                              setBaseEditingLocal(false);
                              setBaseFilterDirty(false);
                              onSelectBaseCandidate(candidate);
                            }}
                          >
                            <span className={styles.baseComboOptionName}>{candidate}</span>
                            <span className={styles.baseComboOptionMarks}>
                              {isDefault && <em className={styles.baseComboDefault}>{t('sessions.launcherSettingsDefault')}</em>}
                              {selected && <Icon name="check" size={13} />}
                            </span>
                          </button>
                        );
                      }) : (
                        <p className={styles.baseComboEmpty}>{t('common.filterSelect.empty')}</p>
                      )}
                    </div>,
                    basePortalTarget,
                  )}
                </div>
                <IconButton
                  variant="secondary"
                  className={styles.advancedRowButton}
                  data-launcher-base-refresh=""
                  aria-label={t('sessions.worktreeBaseRefresh')}
                  title={t('sessions.worktreeBaseRefresh')}
                  disabled={baseBusy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setBaseMenuOpen(false);
                    setBaseEditingLocal(false);
                    setBaseFilterDirty(false);
                    onUpdateBase(displayedBase);
                  }}
                  icon={<Icon name="refresh" size={13} className={baseBusy ? styles.spinning : undefined} />}
                />
              </div>
              {baseError ? (
                <div className={styles.advancedErrorBlock} role="alert" data-launcher-base-error="">
                  <div className={styles.advancedErrorLine}>
                    <Icon name="alert" size={12} />
                    <span>{baseError}</span>
                  </div>
                  <div className={styles.advancedErrorActions}>
                    <button
                      type="button"
                      className={styles.advancedInlineAction}
                      disabled={baseBusy}
                      onClick={() => onUpdateBase(displayedBase)}
                    >
                      {t('sessions.worktreeBaseRetry')}
                    </button>
                    {basePreview?.available && (
                      <button
                        type="button"
                        className={styles.advancedInlineAction}
                        onClick={onUseCachedBase}
                      >
                        {t('sessions.worktreeBaseUseCache')}
                      </button>
                    )}
                  </div>
                </div>
              ) : basePreview && !basePreview.available ? (
                <div className={styles.advancedErrorBlock} role="alert" data-launcher-base-error="">
                  <div className={styles.advancedErrorLine}>
                    <Icon name="alert" size={12} />
                    <span>{basePreview.reason || t('sessions.worktreeBaseUnavailable')}</span>
                  </div>
                </div>
              ) : (
                <div className={styles.advancedMeta} data-launcher-base-meta="">
                  {baseBusy ? (
                    <span>{t(basePreview ? 'sessions.worktreeBaseUpdating' : 'sessions.worktreeBaseLoading')}</span>
                  ) : basePreview?.available ? (
                    <>
                      {basePreview.shortCommit && (
                        <code className={styles.advancedMetaOid} title={basePreview.commit ?? undefined}>
                          {t('sessions.worktreeBaseOid', { short: basePreview.shortCommit })}
                        </code>
                      )}
                      {baseStale && <span>{t('sessions.worktreeBaseStale')}</span>}
                      {!baseStale && basePreview.degraded && <span>{basePreview.degraded}</span>}
                      {!baseStale && !basePreview.degraded && !baseChoice && basePreview.kind === 'default' && basePreview.configuredDefault && (
                        <span>{t('sessions.worktreeBaseConfigured')}</span>
                      )}
                    </>
                  ) : null}
                </div>
              )}
            </div>
            <div className={styles.advancedField}>
              <label htmlFor={branchInputId} className={styles.advancedSubLabel}>{t('sessions.worktreeBranch')}</label>
              <input
                id={branchInputId}
                type="text"
                value={displayedBranch}
                placeholder={proposedBranch || t('sessions.worktreeBranchPlaceholder')}
                spellCheck={false}
                autoComplete="off"
                onFocus={() => {
                  setBranchLocal(committedBranch);
                  setBranchFocused(true);
                }}
                onChange={(event) => {
                  const next = event.target.value;
                  setBranchLocal(next);
                  const trimmed = next.trim();
                  onChangeBranchDraft(!trimmed || trimmed === proposedBranch ? '' : next);
                }}
                onBlur={(event) => {
                  setBranchFocused(false);
                  const trimmed = event.currentTarget.value.trim();
                  onChangeBranchDraft(!trimmed || trimmed === proposedBranch ? '' : trimmed);
                }}
              />
              <div className={styles.advancedMeta} data-launcher-branch-meta="">
                <span>
                  {branchExplicit
                    ? t('sessions.worktreeBranchSourceExplicit')
                    : proposedBranch
                      ? t(dialogTaskLine ? 'sessions.worktreeBranchSourceTask' : 'sessions.worktreeBranchSourceRepo')
                      : baseBusy
                        ? t('sessions.worktreeBaseLoading')
                        : t('sessions.worktreeBranchUnknown')}
                </span>
                {branchExplicit && (
                  <button
                    type="button"
                    className={styles.advancedInlineAction}
                    data-launcher-branch-reset=""
                    onClick={() => {
                      setBranchFocused(false);
                      setBranchLocal('');
                      onResetBranch();
                    }}
                  >
                    {t('sessions.worktreeBranchReset')}
                  </button>
                )}
              </div>
            </div>
          </div>
          <label className={styles.advancedField}>
            <span className={styles.advancedSubLabel}>{t('sessions.worktreePrepare')}</span>
            <input
              type="text"
              value={prepareCommand}
              placeholder={t('sessions.worktreePreparePlaceholder')}
              onChange={(event) => onChangePrepareCommand(prepareDirectory, event.target.value)}
            />
            {prepareError && <small className={styles.advancedError}>{prepareError}</small>}
          </label>
        </section>
      )}

      {resumeOption && (
        <section className={styles.advancedSection}>
          <label className={styles.advancedToggleRow}>
            <span>{t('sessions.resumeLatest')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={resumeLatest}
              onChange={(event) => onChangeResumeLatest(event.target.checked)}
            />
          </label>
        </section>
      )}

      {acpOptions && presetStore && onReplaceAcpState && (
        <section className={styles.advancedSection}>
          <span className={styles.advancedLabel}>{t('sessions.acpPresetLabel')}</span>
          {presets.length > 0 && (
            <div className={styles.advancedPresetList}>
              {presets.map((preset) => (
                <div key={preset.id} className={styles.advancedPresetItem}>
                  <button
                    type="button"
                    className={styles.advancedPresetApply}
                    onClick={() => {
                      onReplaceAcpState(presetToAdvancedState(preset));
                    }}
                  >
                    {preset.name}
                  </button>
                  <button
                    type="button"
                    className={styles.advancedPresetDelete}
                    aria-label={t('sessions.acpPresetDelete')}
                    disabled={presetBusy}
                    onClick={() => {
                      setPresetError('');
                      setPresetBusy(true);
                      void presetStore.deletePreset(preset.id).then(() => {
                        setPresets((cur) => cur.filter((p) => p.id !== preset.id));
                      }).catch((err) => {
                        const detail = String((err as { message?: string })?.message ?? err ?? '').trim();
                        setPresetError(detail ? `${t('sessions.acpPresetDeleteFailed')}: ${detail}` : t('sessions.acpPresetDeleteFailed'));
                      }).finally(() => setPresetBusy(false));
                    }}
                  >
                    <Icon name="trash" size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className={styles.advancedRow}>
            <input
              type="text"
              value={presetName}
              placeholder={t('sessions.acpPresetNamePlaceholder')}
              onChange={(event) => {
                setPresetName(event.target.value);
                if (presetError) setPresetError('');
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={!presetName.trim() || presetBusy}
              onClick={() => {
                setPresetError('');
                setPresetBusy(true);
                void presetStore.savePreset(stateToPresetDraft({
                  protocol: acpProtocol,
                  additionalDirectories: acpDirectories,
                  systemPromptText: acpPrompt,
                  systemPromptMode: acpPromptMode,
                  mcpServers: acpServers,
                  endpointId,
                  initialSettings: acpInitialSettings,
                }, presetName.trim())).then((saved) => {
                  setPresets((cur) => [...cur.filter((p) => p.id !== saved.id), saved]);
                  setPresetName('');
                }).catch((err) => {
                  const detail = String((err as { message?: string })?.message ?? err ?? '').trim();
                  setPresetError(detail ? `${t('sessions.acpPresetSaveFailed')}: ${detail}` : t('sessions.acpPresetSaveFailed'));
                }).finally(() => setPresetBusy(false));
              }}
            >
              {t('sessions.acpPresetSaveConfirm')}
            </Button>
          </div>
          {presetError && <p className={styles.advancedError} role="alert">{presetError}</p>}
        </section>
      )}

      {/* These settings apply as they change, so the footer only dismisses (no confirm/cancel). */}
      <div className={styles.advancedFoot}>
        <Button size="sm" variant="secondary" data-launcher-advanced-done="" onClick={onClose}>
          {t('sessions.advancedDone')}
        </Button>
      </div>
    </div>
  );
}
