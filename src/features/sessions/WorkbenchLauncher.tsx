import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { open as openNativeDialog } from '@tauri-apps/plugin-dialog';
import { nativeAvailable } from '../../lib/native';
import { displayPath, shortPath } from '../../lib/paths';
import { modLabel } from '../../lib/shortcut';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { HostSwitcher } from '../../components/HostSwitcher';
import { Icon } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { Button, IconButton } from '../../components/ui';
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
} from './acpPresetModel';
import {
  acpConfigCatalogVersion,
  initialSettingsSummary,
  launchInitialSettings,
  readAcpConfigCatalog,
  subscribeAcpConfigCatalog,
  withInitialSetting,
  type AcpConfigCatalog,
} from './acp/acpConfigCatalog';
import styles from './WorkbenchLauncher.module.css';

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
  initialAdvancedTab?: AcpAdvancedTab;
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
    acpInitialSettings = EMPTY_SETTINGS,
    onSetAcpInitialSettings,
    onReplaceAcpState,
    onPickAdditionalFolder,
    presetStore,
    loadMcpDefinitions,
    initialAdvancedTab,
  } = props;

  const { t, i18n } = useTranslation();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [requestedTab, setRequestedTab] = useState<{ tab: AcpAdvancedTab; seq: number } | null>(null);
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

  useEffect(() => {
    if (!open) setRequestedTab(null);
  }, [open]);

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
    setRequestedTab((prev) => ({ tab: 'launch', seq: (prev?.seq ?? 0) + 1 }));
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
      t('sessions.advancedSectionLaunch'),
      acpOptions ? t('sessions.advancedSectionAcp') : null,
      worktreeOptions ? t('sessions.advancedSectionWorktree') : null,
      resumeOption ? t('sessions.advancedSectionResume') : null,
      endpointOption ? t('sessions.advancedSectionEndpoint') : null,
    ].filter((item): item is string => !!item),
    [acpOptions, worktreeOptions, resumeOption, endpointOption, t],
  );

  const showAdvancedDrawer = advancedOpen && advancedSections.length > 0;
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
      {/* Top minimal chrome bar: back-to-session + native drag region + captionSlotRef */}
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
          {remoteEnabled && onTargetChange && (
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

      <div className={styles.stageScroll}>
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
                <span className={styles.heroEyebrow}>
                  <Icon name="leaf" size={12} />
                  <span>{t('common.pages.sessions.title')}</span>
                </span>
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

              {/* Grouped direct option pills below the composer card */}
              <div className={styles.optionsRow}>
                <div className={styles.optionsGroup} data-options-group="runtime" aria-label={t('sessions.launcherGroupRuntime')}>
                  {/* Chat / Terminal segmented pill */}
                  {accessOption && (
                    <div
                      className={styles.segmented}
                      role="radiogroup"
                      aria-label={t('sessions.launchInteractionLabel')}
                      data-launcher-interaction=""
                      onKeyDown={navigateRadioGroup}
                    >
                      <button
                        type="button"
                        role="radio"
                        className={styles.segOption}
                        aria-checked={dialogInteraction === 'acp'}
                        tabIndex={dialogInteraction === 'acp' ? 0 : -1}
                        onClick={() => {
                          onSelectInteraction('acp');
                          onClearDialogError();
                        }}
                      >
                        <Icon name="chat" size={12} />
                        <span>{t('sessions.acpModeChat')}</span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        className={styles.segOption}
                        aria-checked={dialogInteraction === 'terminal'}
                        tabIndex={dialogInteraction === 'terminal' ? 0 : -1}
                        onClick={() => {
                          onSelectInteraction('terminal');
                          onClearDialogError();
                        }}
                      >
                        <Icon name="terminal" size={12} />
                        <span>{t('sessions.acpModeTerminal')}</span>
                      </button>
                    </div>
                  )}

                  {/* Normal / YOLO segmented pill (capability-gated) */}
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-label={t('sessions.launchModeLabel')}
                    data-launcher-mode=""
                    onKeyDown={navigateRadioGroup}
                  >
                    <button
                      type="button"
                      role="radio"
                      className={styles.segOption}
                      aria-checked={launchMode === 'normal'}
                      tabIndex={launchMode === 'normal' ? 0 : -1}
                      onClick={() => onChooseMode('normal')}
                    >
                      <span>{t('sessions.modeNormal')}</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      className={styles.segOption}
                      data-tone="warning"
                      aria-checked={launchMode === 'yolo'}
                      disabled={!dialogYolo.available}
                      title={yoloDisabledHint}
                      tabIndex={launchMode === 'yolo' ? 0 : -1}
                      onClick={() => onChooseMode('yolo')}
                    >
                      <span>{t('sessions.modeYolo')}</span>
                    </button>
                  </div>

                  {/* Current folder / Worktree segmented pill */}
                  {showPlace && (
                    <div
                      className={styles.segmented}
                      role="radiogroup"
                      aria-label={t('sessions.worktreePlace')}
                      data-launcher-place=""
                      onKeyDown={navigateRadioGroup}
                    >
                      <button
                        type="button"
                        role="radio"
                        className={styles.segOption}
                        aria-checked={dialogPlace === 'direct'}
                        tabIndex={dialogPlace === 'direct' ? 0 : -1}
                        onClick={() => onChoosePlace('direct')}
                      >
                        <Icon name="folder" size={12} />
                        <span>{t('sessions.launcherPlaceDirect')}</span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        className={styles.segOption}
                        aria-checked={dialogPlace === 'worktree'}
                        tabIndex={dialogPlace === 'worktree' ? 0 : -1}
                        onClick={() => onChoosePlace('worktree')}
                      >
                        <Icon name="gitWorktree" size={12} />
                        <span>{t('sessions.launcherPlaceWorktree')}</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Session tuning group: mode/model/thought pill + Advanced drawer trigger */}
                {(showSettingsEntry || advancedSections.length > 0) && (
                  <div className={styles.optionsGroup} data-options-group="tuning" aria-label={t('sessions.launcherGroupTuning')}>
                    {showSettingsEntry && settingsCatalog && onSetAcpInitialSettings && (
                      <LaunchSettingsEntry
                        catalog={settingsCatalog}
                        settings={acpInitialSettings}
                        onChange={onSetAcpInitialSettings}
                      />
                    )}
                    {advancedSections.length > 0 && (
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
                    )}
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

      {/* On-demand slide-over Advanced Config Drawer */}
      {showAdvancedDrawer && (
        <div
          className={styles.drawerBackdrop}
          data-workbench-popover="open"
          onClick={(event) => {
            if (event.target === event.currentTarget) onToggleAdvanced();
          }}
        >
          <aside
            className={styles.drawerPanel}
            role="dialog"
            aria-label={t('sessions.newSessionAdvanced')}
            data-launcher-advanced-drawer=""
          >
            <header className={styles.drawerHead}>
              <h3 className={styles.drawerTitle}>
                <Icon name="sliders" size={14} />
                <span>{t('sessions.newSessionAdvanced')}</span>
              </h3>
              <IconButton
                size="sm"
                aria-label={t('common.dialog.close')}
                title={t('common.dialog.closeEsc')}
                onClick={onToggleAdvanced}
                icon={<Icon name="close" size={14} />}
              />
            </header>
            <div className={styles.drawerBody}>
              <AcpAdvancedConfig
                active={active && open}
                isRemote={!!activeRemoteTarget}
                acpOptions={acpOptions}
                worktreeOptions={worktreeOptions}
                resumeOption={resumeOption}
                endpointOption={endpointOption}
                defaultProtocol={toolDefaultProtocol}
                toolLabel={toolLabel}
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
                promptSourceKey={`launcher:${workspaceValue}:${activeTargetId}`}
                businessWorkspaces={businessWorkspaces}
                acpServers={acpServers}
                onAddAcpServer={onAddAcpServer}
                onUpdateAcpServer={onUpdateAcpServer}
                onRemoveAcpServer={onRemoveAcpServer}
                onSetAcpServers={onSetAcpServers}
                endpointRows={endpointRows}
                endpointId={endpointId}
                onChangeEndpointId={onChangeEndpointId}
                acpInitialSettings={acpInitialSettings}
                onSetAcpInitialSettings={onSetAcpInitialSettings}
                onReplaceAcpState={onReplaceAcpState}
                presetStore={presetStore}
                loadMcpDefinitions={loadMcpDefinitions}
                initialTab={initialAdvancedTab}
                requestedTab={requestedTab}
              />
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

const EMPTY_SETTINGS: AcpInitialSetting[] = [];
const EMPTY_QUICK_PROJECTS: LauncherQuickProject[] = [];
const EMPTY_QUICK_SESSIONS: HistorySession[] = [];
const MIN_SETTINGS_SPACE_BELOW = 140;

const SELECTOR_LABEL: Record<AcpInitialSettingSelector, string> = {
  mode: 'sessions.acpModeLabel',
  model: 'sessions.acpModelLabel',
  thought_level: 'sessions.acpThoughtLabel',
};

/**
 * The launcher's compact "Default" entry (ADR-3): one pill that names the chosen values
 * (or "Default") and, only when opened, up to three selects for the selectors the tool's
 * catalog remembers. Leaving it closed keeps the launch exactly as before.
 */
function LaunchSettingsEntry({ catalog, settings, onChange }: {
  catalog: AcpConfigCatalog;
  settings: AcpInitialSetting[];
  onChange: (settings: AcpInitialSetting[]) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const summary = initialSettingsSummary(settings, catalog);
  const shown = launchInitialSettings(settings, catalog);
  const label = summary.length ? summary.join(' · ') : t('sessions.launcherSettingsDefault');

  useLayoutEffect(() => {
    if (!open) return;
    const scrollParent = triggerRef.current?.closest<HTMLElement>(`.${styles.stageScroll}`) ?? null;
    const optionsBar = triggerRef.current?.closest<HTMLElement>(`.${styles.optionsBar}`) ?? null;
    const positionPanel = () => {
      const panel = panelRef.current;
      const trigger = triggerRef.current;
      const root = rootRef.current;
      if (!panel || !trigger || !root) return;
      const pad = 12;
      const gap = 6;
      const tRect = trigger.getBoundingClientRect();
      const rRect = root.getBoundingClientRect();
      const cRect = scrollParent?.getBoundingClientRect();
      const minTop = Math.max(pad, (cRect?.top ?? 0) + pad);
      const maxBottom = Math.min(window.innerHeight - pad, (cRect?.bottom ?? window.innerHeight) - pad);
      const minLeft = Math.max(pad, (cRect?.left ?? 0) + pad);
      const maxRight = Math.min(window.innerWidth - pad, (cRect?.right ?? window.innerWidth) - pad);
      const spaceBelow = Math.max(0, maxBottom - tRect.bottom - gap);
      const spaceAbove = Math.max(0, tRect.top - minTop - gap);
      // Prefer opening downward so the composer textarea and submit button stay completely unobstructed.
      // Only flip above when space below is genuinely too small (< 140px).
      const above = spaceBelow < MIN_SETTINGS_SPACE_BELOW && spaceAbove > spaceBelow;
      const availableHeight = above ? spaceAbove : spaceBelow;
      // Switch to a compact two-column grid when vertical room is tight so all controls, hint, and reset remain unclipped.
      const compact = availableHeight < 290 && (maxRight - minLeft) >= 340;
      if (compact) panel.dataset.compact = 'true';
      else delete panel.dataset.compact;
      panel.style.maxHeight = `${Math.max(120, Math.floor(availableHeight))}px`;

      const panelWidth = panel.offsetWidth;
      let shiftX = 0;
      const naturalRight = rRect.left + panelWidth;
      if (naturalRight > maxRight) {
        shiftX = maxRight - naturalRight;
      }
      if (rRect.left + shiftX < minLeft) {
        shiftX = minLeft - rRect.left;
      }

      // If forced above on a very short viewport, horizontally dodge the primary submit button when room allows.
      if (above) {
        const launcher = trigger.closest('[data-workbench-launcher]');
        const submit = launcher?.querySelector<HTMLElement>('[data-launcher-submit]');
        if (submit) {
          const sRect = submit.getBoundingClientRect();
          const pLeft = rRect.left + shiftX;
          const pRight = pLeft + panelWidth;
          const overlapsSubmitX = pRight > sRect.left - 8 && pLeft < sRect.right + 8;
          if (overlapsSubmitX) {
            const leftCandidate = (sRect.left - 8 - panelWidth) - rRect.left;
            if (rRect.left + leftCandidate >= minLeft) {
              shiftX = leftCandidate;
            }
          }
        }
      }

      panel.dataset.placement = above ? 'above' : 'below';
      panel.style.setProperty('--panel-shift-x', `${Math.round(shiftX)}px`);
    };
    positionPanel();
    const raf = requestAnimationFrame(positionPanel);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(positionPanel) : null;
    if (observer) {
      if (panelRef.current) observer.observe(panelRef.current);
      if (triggerRef.current) observer.observe(triggerRef.current);
      if (optionsBar) observer.observe(optionsBar);
      if (scrollParent) observer.observe(scrollParent);
    }
    window.addEventListener('resize', positionPanel);
    scrollParent?.addEventListener('scroll', positionPanel, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', positionPanel);
      scrollParent?.removeEventListener('scroll', positionPanel);
    };
  }, [open, catalog, shown.length, label]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={styles.settingsEntry}
      data-launcher-settings=""
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open || event.nativeEvent.isComposing) return;
        // Esc closes this panel first; the launcher's own Escape handling sees defaultPrevented.
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.settingsTrigger}
        data-launcher-settings-trigger=""
        data-customized={summary.length > 0 ? '' : undefined}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={summary.length ? t('sessions.launcherSettingsSummary', { summary: label }) : `${t('sessions.launcherSettingsLabel')}: ${label}`}
        title={t('sessions.launcherSettingsLabel')}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="sparkle" size={12} />
        <span className={styles.settingsTriggerText}>{label}</span>
        <Icon name="chevronDown" size={11} />
      </button>
      {open && (
        <div ref={panelRef} id={panelId} className={styles.settingsPanel} role="group" aria-label={t('sessions.launcherSettingsLabel')} data-launcher-settings-panel="">
          {catalog.selectors.map((entry) => {
            const current = shown.find((item) => item.selector === entry.selector)?.value ?? '';
            const known = !current || entry.options.some((choice) => choice.value === current);
            return (
              <label key={entry.selector} className={styles.settingsField}>
                <span>{t(SELECTOR_LABEL[entry.selector])}</span>
                <select
                  data-launcher-setting={entry.selector}
                  value={current}
                  onChange={(event) => onChange(withInitialSetting(settings, entry.selector, event.target.value, entry.configId))}
                >
                  <option value="">{t('sessions.launcherSettingsDefault')}</option>
                  {!known && <option value={current}>{current}</option>}
                  {entry.options.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
                </select>
              </label>
            );
          })}
          <div className={styles.settingsFooter}>
            <p className={styles.settingsHint}>{t('sessions.launcherSettingsHint')}</p>
            {shown.length > 0 && (
              <button type="button" className={styles.settingsReset} onClick={() => onChange([])}>
                {t('sessions.launcherSettingsReset')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
