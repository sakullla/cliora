import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { open as openNativeDialog } from '@tauri-apps/plugin-dialog';
import { native, nativeAvailable } from '../../lib/native';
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
  AcpFileList,
  AcpInitialSetting,
  AcpInitialSettingSelector,
  AcpProtocolPreference,
  AcpSystemPromptMode,
  AcpWorktreeChanges,
} from '../../types/acp';
import type { HistorySession } from '../../types/history';
import type { LaunchMode, WorktreeBase, WorktreeBasePreview } from '../../types/launch';
import { defaultAcpProtocol, type AcpCapability, type AdapterDescriptor } from '../../types/native';
import type { PromptContext, PromptSummary } from '../../types/prompts';
import type { RemoteTarget } from '../../types/remote';
import type { McpDefinition } from '../../types/resources';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import { CompareLauncherPanel } from './compare/CompareLauncherPanel';
import type { CompareCandidateSpec } from './compare/compareGroupModel';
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
  type AcpCatalogSelector,
  type AcpConfigCatalog,
} from './acp/acpConfigCatalog';
import { ensureAcpConfigCatalogBridge } from './acp/acpConfigCatalogBridge';
import {
  ACP_IMAGE_BYTES,
  ACP_IMAGE_LIMIT,
  ACP_IMAGE_TYPES,
  formatGitDiffContextContent,
  imageDataUrl,
  insertMention,
  mentionQuery,
  removeMentionToken,
  slashQuery,
  type ComposerAttachment,
} from './acp/composerModel';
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
  preferredTool?: string | null;
  toolName?: string;
  interaction?: 'acp' | 'terminal';
  unavailable?: boolean;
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
  inboxSlot?: ReactNode;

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
  draftOnly: boolean;
  choiceSaved: boolean;
  choiceUnavailable: boolean;
  onSaveChoice: (remember: boolean) => void;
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

  // Initial prompt, attachments & library picker
  initialPrompt: string;
  onChangeInitialPrompt: (value: string) => void;
  initialAttachments?: ComposerAttachment[];
  onChangeInitialAttachments?: (attachments: ComposerAttachment[]) => void;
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
  worktreeCopyFiles?: string[];
  onChangeWorktreeCopyFiles?: (directory: string, paths: string[]) => void;
  worktreeCopyFilesError?: string;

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
  /** Mode, model and thought level chosen before launch inside Advanced Settings. */
  acpInitialSettings?: AcpInitialSetting[];
  onSetAcpInitialSettings?: (settings: AcpInitialSetting[]) => void;

  // Optional extension hooks
  onReplaceAcpState?: (state: AcpAdvancedState) => void;
  onPickAdditionalFolder?: () => Promise<string | null>;
  presetStore?: AcpPresetStore;
  loadMcpDefinitions?: () => Promise<McpDefinition[]>;

  // Multi-Agent Parallel Worktree Compare mode (R13)
  compareMode?: boolean;
  onToggleCompareMode?: (enabled: boolean) => void;
  compareCandidates?: CompareCandidateSpec[];
  onChangeCompareCandidates?: (next: CompareCandidateSpec[]) => void;
  onLaunchCompare?: () => void;
  compareLaunching?: boolean;
};

export function WorkbenchLauncher(props: WorkbenchLauncherProps) {
  const {
    open,
    active = true,
    canClose,
    onClose,
    windowChrome = null,
    captionSlotRef,
    inboxSlot,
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
    draftOnly,
    choiceSaved,
    choiceUnavailable,
    onSaveChoice,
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
    initialAttachments = EMPTY_ATTACHMENTS,
    onChangeInitialAttachments,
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
    compareMode = false,
    onToggleCompareMode,
    compareCandidates = [],
    onChangeCompareCandidates,
    onLaunchCompare,
    compareLaunching = false,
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
    worktreeCopyFiles = EMPTY_COPY_FILES,
    onChangeWorktreeCopyFiles,
    worktreeCopyFilesError = '',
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
  const pendingCaretRef = useRef<{ value: string; pos: number } | null>(null);
  const [caretTick, setCaretTick] = useState(0);
  const scheduleCaret = useCallback((value: string, pos: number) => {
    pendingCaretRef.current = { value, pos };
    setCaretTick((tick) => tick + 1);
  }, []);
  const attachmentSeqRef = useRef(0);
  const [caret, setCaret] = useState(0);
  const [attachError, setAttachError] = useState('');
  const [dropHover, setDropHover] = useState(false);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<AcpFileList | null>(null);
  const [mentionFilesLoading, setMentionFilesLoading] = useState(false);
  const [mentionGit, setMentionGit] = useState<AcpWorktreeChanges | null>(null);
  const [mentionPrompts, setMentionPrompts] = useState<PromptSummary[]>([]);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [inlineCopyOpen, setInlineCopyOpen] = useState(false);
  const [inlinePrepareOpen, setInlinePrepareOpen] = useState(false);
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
  const comparing = compareMode && !endpointId && !draftOnly;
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
  // The tool's remembered selectors decide whether the Advanced Settings modal offers
  // session options at all; the main launcher canvas stays minimal with no inline strip.
  const catalogVersion = useSyncExternalStore(subscribeAcpConfigCatalog, acpConfigCatalogVersion, acpConfigCatalogVersion);
  useEffect(() => {
    if (open && nativeAvailable) void ensureAcpConfigCatalogBridge();
  }, [open]);
  const settingsCatalog = useMemo(
    () => (open && selectedToolId ? readAcpConfigCatalog(selectedToolId, acpProtocol) : null),
    // catalogVersion re-reads after a session records a new catalog in this window.
    [open, selectedToolId, acpProtocol, catalogVersion],
  );
  const showSettingsEntry = conversation && launchAcp.usable && !!settingsCatalog && !!onSetAcpInitialSettings;
  const shownInitialSettings = useMemo(
    () => (showSettingsEntry && settingsCatalog ? launchInitialSettings(acpInitialSettings, settingsCatalog) : EMPTY_SETTINGS),
    [showSettingsEntry, settingsCatalog, acpInitialSettings],
  );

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
      initialSettings: shownInitialSettings,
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
      shownInitialSettings,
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
  const hasPayloadAttachments = initialAttachments.some((item) => item.type === 'image' || item.type === 'file');
  const terminalAttachmentsBlocked = !comparing && !isChatSubmit && hasPayloadAttachments;
  const canSubmit = !comparing && !launching && !compareLaunching && !terminalAttachmentsBlocked && (!!endpointId || (!!selectedToolId && !workspaceUnavailable && !acpUnavailable));

  const localWorkspaceDir = !endpointId && !activeRemoteTarget ? prepareDirectory : null;
  const activeMention = useMemo(() => {
    const found = mentionQuery(initialPrompt, caret);
    if (!found || mentionDismissedAt === found.start) return null;
    return found;
  }, [initialPrompt, caret, mentionDismissedAt]);
  const activeSlash = useMemo(() => {
    if (slashDismissed) return null;
    return slashQuery(initialPrompt, caret);
  }, [initialPrompt, caret, slashDismissed]);

  const slashStarters = useMemo(() => {
    if (activeSlash === null) return [];
    const starters = [
      { id: 'plan', name: 'plan', description: t('sessions.launcherSlashPlan') },
      { id: 'review', name: 'review', description: t('sessions.launcherSlashReview') },
      { id: 'fix', name: 'fix', description: t('sessions.launcherSlashFix') },
      { id: 'test', name: 'test', description: t('sessions.launcherSlashTest') },
    ];
    const needle = activeSlash.toLowerCase();
    return needle
      ? starters.filter((item) => item.name.includes(needle) || item.description.toLowerCase().includes(needle))
      : starters;
  }, [activeSlash, t]);

  // Fetch local workspace files & Git changes for `@` mentions when open and typing `@`.
  useEffect(() => {
    if (!open || !activeMention || !nativeAvailable || !localWorkspaceDir) {
      setMentionFiles(null);
      setMentionFilesLoading(false);
      return;
    }
    let alive = true;
    setMentionFilesLoading(true);
    const timer = window.setTimeout(() => {
      void native.workspaceListFiles(localWorkspaceDir, activeMention.query, 20)
        .then((res) => { if (alive) setMentionFiles(res); })
        .catch(() => { if (alive) setMentionFiles(null); })
        .finally(() => { if (alive) setMentionFilesLoading(false); });
    }, 90);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [open, activeMention?.query, localWorkspaceDir]);

  useEffect(() => {
    if (!open || !activeMention || !nativeAvailable || !localWorkspaceDir) {
      if (!open || !localWorkspaceDir) setMentionGit(null);
      return;
    }
    let alive = true;
    void native.workspaceGitChanges(localWorkspaceDir)
      .then((res) => { if (alive) setMentionGit(res); })
      .catch(() => { if (alive) setMentionGit(null); });
    return () => { alive = false; };
  }, [open, Boolean(activeMention), localWorkspaceDir]);

  useEffect(() => {
    if (!open || !activeMention || !nativeAvailable || !promptContext) {
      setMentionPrompts([]);
      return;
    }
    let alive = true;
    void native.queryPrompts(promptContext, { search: activeMention.query, limit: 5, offset: 0 })
      .then((page) => { if (alive && Array.isArray(page?.items)) setMentionPrompts(page.items); })
      .catch(() => { if (alive) setMentionPrompts([]); });
    return () => { alive = false; };
  }, [open, activeMention?.query, promptContext]);

  type LauncherMentionEntry =
    | { kind: 'git'; key: string; label: string; detail: string }
    | { kind: 'file'; key: string; path: string }
    | { kind: 'prompt'; key: string; prompt: PromptSummary };

  const mentionEntries = useMemo<LauncherMentionEntry[]>(() => {
    if (!activeMention) return [];
    const items: LauncherMentionEntry[] = [];
    const needle = activeMention.query.toLowerCase();
    if (localWorkspaceDir && (!needle || 'git'.includes(needle) || 'diff'.includes(needle) || 'changes'.includes(needle) || '变更'.includes(needle))) {
      const count = mentionGit?.available ? mentionGit.files.length : 0;
      items.push({
        kind: 'git',
        key: 'ctx:git',
        label: t('sessions.launcherMentionGitCurrent'),
        detail: count > 0
          ? t('sessions.launcherMentionGitCount', { count })
          : t('sessions.launcherMentionGitEmpty'),
      });
    }
    for (const filePath of mentionFiles?.files ?? []) {
      items.push({ kind: 'file', key: `file:${filePath}`, path: filePath });
    }
    for (const prompt of mentionPrompts) {
      items.push({ kind: 'prompt', key: `prompt:${prompt.id}`, prompt });
    }
    return items;
  }, [activeMention, localWorkspaceDir, mentionGit, mentionFiles, mentionPrompts, t]);

  useEffect(() => {
    setMentionActiveIdx(0);
  }, [activeMention?.start, activeMention?.query]);

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [activeSlash]);

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    const el = textareaRef.current;
    if (!el || el.value !== pending.value) return;
    pendingCaretRef.current = null;
    el.focus();
    el.setSelectionRange(pending.pos, pending.pos);
  }, [initialPrompt, caretTick]);

  const applyMentionEntry = useCallback((entry: LauncherMentionEntry) => {
    if (!activeMention) return;
    if (entry.kind === 'file') {
      const next = insertMention(initialPrompt, activeMention.start, caret, entry.path);
      onChangeInitialPrompt(next.text);
      setCaret(next.caret);
      setMentionDismissedAt(null);
      scheduleCaret(next.text, next.caret);
      return;
    }
    if (entry.kind === 'git') {
      const stripped = removeMentionToken(initialPrompt, activeMention.start, caret);
      onChangeInitialPrompt(stripped.text);
      setCaret(stripped.caret);
      setMentionDismissedAt(null);
      if (onChangeInitialAttachments && mentionGit?.available && mentionGit.files.length > 0) {
        const formatted = formatGitDiffContextContent({
          branch: mentionGit.branch,
          files: mentionGit.files,
        });
        const id = `launcher-ctx-${++attachmentSeqRef.current}`;
        const nextChip: ComposerAttachment = {
          id,
          type: 'context',
          kind: 'git_diff',
          name: 'git-diff',
          label: mentionGit.branch ? `git:${mentionGit.branch} (${mentionGit.files.length})` : `git (${mentionGit.files.length})`,
          content: formatted.content,
          truncated: formatted.truncated,
        };
        onChangeInitialAttachments([
          ...initialAttachments.filter((item) => !(item.type === 'context' && item.kind === 'git_diff')),
          nextChip,
        ]);
      }
      scheduleCaret(stripped.text, stripped.caret);
      return;
    }
    if (entry.kind === 'prompt') {
      const stripped = removeMentionToken(initialPrompt, activeMention.start, caret);
      setMentionDismissedAt(null);
      const applyBody = (body: string) => {
        const inserted = stripped.text ? `${stripped.text}\n${body}` : body;
        onChangeInitialPrompt(inserted);
        setCaret(inserted.length);
        scheduleCaret(inserted, inserted.length);
      };
      if (promptContext && nativeAvailable) {
        void native.getPrompt(promptContext, entry.prompt.id)
          .then((doc) => applyBody(doc?.body || entry.prompt.preview || entry.prompt.title))
          .catch(() => applyBody(entry.prompt.preview || entry.prompt.title));
      } else {
        applyBody(entry.prompt.preview || entry.prompt.title);
      }
    }
  }, [activeMention, initialPrompt, caret, onChangeInitialPrompt, onChangeInitialAttachments, initialAttachments, mentionGit, promptContext, scheduleCaret]);

  const applySlashStarter = useCallback((starter: { name: string; description: string }) => {
    const nextText = `/${starter.name} ${starter.description}`;
    onChangeInitialPrompt(nextText);
    setCaret(nextText.length);
    setSlashDismissed(true);
    scheduleCaret(nextText, nextText.length);
  }, [onChangeInitialPrompt, scheduleCaret]);

  const addBrowserFiles = useCallback(async (files: FileList | File[]) => {
    if (!onChangeInitialAttachments) return;
    setAttachError('');
    const list = Array.from(files);
    if (!list.length) return;
    const next = [...initialAttachments];
    let imageCount = next.filter((item) => item.type === 'image').length;
    for (const file of list) {
      if (file.type.startsWith('image/')) {
        if (!ACP_IMAGE_TYPES.includes(file.type)) {
          setAttachError(t('sessions.launcherAttachmentsUnsupportedType', { name: file.name }));
          continue;
        }
        if (file.size > ACP_IMAGE_BYTES) {
          setAttachError(t('sessions.launcherAttachmentsTooLarge', { name: file.name }));
          continue;
        }
        if (imageCount >= ACP_IMAGE_LIMIT) {
          setAttachError(t('sessions.launcherAttachmentsUnsupportedCount', { limit: ACP_IMAGE_LIMIT }));
          break;
        }
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const result = typeof reader.result === 'string' ? reader.result : '';
            const comma = result.indexOf(',');
            resolve(comma >= 0 ? result.slice(comma + 1) : '');
          };
          reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
          reader.readAsDataURL(file);
        }).catch(() => '');
        if (!dataBase64) continue;
        imageCount += 1;
        next.push({
          id: `launcher-img-${++attachmentSeqRef.current}`,
          type: 'image',
          name: file.name || `image-${imageCount}.png`,
          mimeType: file.type,
          dataBase64,
          size: file.size,
          index: imageCount,
          dataUrl: `data:${file.type};base64,${dataBase64}`,
        });
      } else {
        const filePath = (file as File & { path?: string }).path || file.name;
        if (!filePath) continue;
        next.push({
          id: `launcher-file-${++attachmentSeqRef.current}`,
          type: 'file',
          name: file.name || filePath,
          path: filePath,
        });
      }
    }
    onChangeInitialAttachments(next);
  }, [initialAttachments, onChangeInitialAttachments, t]);

  const [copyFilesDraft, setCopyFilesDraft] = useState(() => worktreeCopyFiles.join('\n'));
  const prevCopyFilesDirRef = useRef<string | null>(prepareDirectory);
  useEffect(() => {
    const extJoined = worktreeCopyFiles.join('\n');
    const dirChanged = prevCopyFilesDirRef.current !== prepareDirectory;
    prevCopyFilesDirRef.current = prepareDirectory;
    setCopyFilesDraft((currentDraft) => {
      if (dirChanged) return extJoined;
      const currentNormalized = currentDraft.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
      return currentNormalized === extJoined ? currentDraft : extJoined;
    });
  }, [prepareDirectory, worktreeCopyFiles]);

  const handleCopyFilesDraftChange = useCallback((raw: string) => {
    setCopyFilesDraft(raw);
    if (prepareDirectory && onChangeWorktreeCopyFiles) {
      const parsed = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      onChangeWorktreeCopyFiles(prepareDirectory, parsed);
    }
  }, [prepareDirectory, onChangeWorktreeCopyFiles]);

  const handleCopyFilesDraftBlur = useCallback(() => {
    setCopyFilesDraft((raw) => raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n'));
  }, []);

  const handleComposerPaste = useCallback((event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.files;
    if (!items || items.length === 0) return;
    event.preventDefault();
    void addBrowserFiles(items);
  }, [addBrowserFiles]);

  const handleComposerDrop = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropHover(false);
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      void addBrowserFiles(files);
    }
  }, [addBrowserFiles]);

  const removeAttachment = useCallback((id: string) => {
    if (!onChangeInitialAttachments) return;
    setAttachError('');
    onChangeInitialAttachments(initialAttachments.filter((item) => item.id !== id));
  }, [initialAttachments, onChangeInitialAttachments]);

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
          {inboxSlot}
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
                <span className={styles.heroMark}><Icon name="sparkle" size={23} /></span>
                <div>
                  <h2>{t('sessions.launcherTitle')}</h2>
                  <p>{draftOnly ? t('sessions.launchDraftOnly') : t('sessions.launcherSubtitle')}</p>
                </div>
              </header>

              {!draftOnly && !endpointId && (
                <div className={styles.modeRow}>
                  {/* Chat / Terminal segmented control */}
                  {accessOption && !comparing && (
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

                  {/* Multi-Agent Same-Prompt Parallel Worktree Compare toggle (R13) */}
                  {onToggleCompareMode && (
                    <button
                      type="button"
                      className={styles.advancedTrigger}
                      data-launcher-compare-toggle=""
                      disabled={compareLaunching || launching}
                      aria-pressed={compareMode}
                      data-active={compareMode ? 'true' : undefined}
                      onClick={() => onToggleCompareMode(!compareMode)}
                    >
                      <Icon name="migration" size={13} />
                      <span>{t('sessions.compareToggleLabel')}</span>
                    </button>
                  )}
                </div>
              )}

              {/* In-place launch error banner preserving prompt draft */}
              {dialogError && (
                <div className={styles.alertBanner} role="alert" data-launcher-error="">
                  <Icon name="alert" size={15} />
                  <div className={styles.alertCopy}>
                    <p>{dialogError}</p>
                  </div>
                  {conversation && !draftOnly && !comparing && (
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

                  {!comparing && <div className={styles.pickerField}>
                    <span className={styles.pickerLabel}>{t('sessions.pickToolLabel')}</span>
                    <FilterSelect
                      label={t('sessions.pickToolLabel')}
                      value={selectedToolId}
                      options={cliSelectOptions}
                      placeholder={t('home.launcher.pickTool')}
                      searchLabel={t('sessions.searchCliTool')}
                      onChange={onPickTool}
                    />
                  </div>}
                </div>
              )}

              {!endpointId && !comparing && choiceUnavailable && (
                <p className={styles.alertBanner} role="alert" data-choice-unavailable="">{t('sessions.launchUnavailable')}</p>
              )}
              {!endpointId && !comparing && workspaceValue !== '__home' && !workspaceUnavailable && (
                <div className={styles.projectChoice}>
                  <span title={prepareDirectory ?? workspaceValueLabel(workspaceValue)}>
                    {activeRemoteTarget?.name ?? t('sessions.acpTransportTarget_local')} · {prepareDirectory ?? workspaceValueLabel(workspaceValue)}
                  </span>
                  <button type="button" className={styles.advancedTrigger} data-project-choice=""
                    aria-pressed={choiceSaved} disabled={launching || (!choiceSaved && (!selectedToolId || acpUnavailable))}
                    onClick={() => onSaveChoice(!choiceSaved)}>
                    <Icon name={choiceSaved ? 'check' : 'pin'} size={13} />
                    {choiceSaved ? t('sessions.launchForget') : t('sessions.launchRemember')}
                  </button>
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
              <div
                className={styles.composerCard}
                data-task-field=""
                data-drop-hover={dropHover || undefined}
                onDragOver={(event) => {
                  if (event.dataTransfer?.types.includes('Files')) {
                    event.preventDefault();
                    setDropHover(true);
                  }
                }}
                onDragLeave={() => setDropHover(false)}
                onDrop={handleComposerDrop}
              >
                <textarea
                  ref={textareaRef}
                  rows={3}
                  className={styles.composerTextarea}
                  data-launcher-input=""
                  value={initialPrompt}
                  placeholder={t('sessions.launcherPromptPlaceholder')}
                  aria-label={t('sessions.initialPromptLabel')}
                  onChange={(event) => {
                    pendingCaretRef.current = null;
                    onChangeInitialPrompt(event.target.value);
                    setCaret(event.target.selectionStart ?? event.target.value.length);
                    setSlashDismissed(false);
                    setMentionDismissedAt(null);
                  }}
                  onClick={(event) => setCaret(event.currentTarget.selectionStart ?? initialPrompt.length)}
                  onKeyUp={(event) => setCaret(event.currentTarget.selectionStart ?? initialPrompt.length)}
                  onPaste={handleComposerPaste}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
                    if (activeMention && mentionEntries.length > 0) {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setMentionActiveIdx((idx) => (idx + 1) % mentionEntries.length);
                        return;
                      }
                      if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setMentionActiveIdx((idx) => (idx - 1 + mentionEntries.length) % mentionEntries.length);
                        return;
                      }
                      if (event.key === 'Enter' || event.key === 'Tab') {
                        event.preventDefault();
                        const chosen = mentionEntries[Math.min(mentionActiveIdx, mentionEntries.length - 1)];
                        if (chosen) applyMentionEntry(chosen);
                        return;
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setMentionDismissedAt(activeMention.start);
                        return;
                      }
                    }
                    if (activeSlash !== null && slashStarters.length > 0) {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setSlashActiveIdx((idx) => (idx + 1) % slashStarters.length);
                        return;
                      }
                      if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setSlashActiveIdx((idx) => (idx - 1 + slashStarters.length) % slashStarters.length);
                        return;
                      }
                      if (event.key === 'Tab') {
                        event.preventDefault();
                        const chosen = slashStarters[Math.min(slashActiveIdx, slashStarters.length - 1)];
                        if (chosen) applySlashStarter(chosen);
                        return;
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setSlashDismissed(true);
                        return;
                      }
                    }
                    if (!comparing && isChatSubmit && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
                      event.preventDefault();
                      if (!event.repeat && canSubmit) onLaunch();
                    }
                  }}
                />
                {activeMention && (mentionEntries.length > 0 || mentionFilesLoading) && (
                  <div className={styles.mentionPopover} role="listbox" data-launcher-mention-menu="">
                    {mentionFilesLoading && mentionEntries.length === 0 ? (
                      <p className={styles.mentionHint}>{t('sessions.launcherMentionFilesLoading')}</p>
                    ) : (
                      mentionEntries.map((entry, idx) => (
                        <button
                          key={entry.key}
                          type="button"
                          role="option"
                          aria-selected={idx === mentionActiveIdx}
                          className={styles.mentionItem}
                          data-active={idx === mentionActiveIdx || undefined}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseMove={() => setMentionActiveIdx(idx)}
                          onClick={() => applyMentionEntry(entry)}
                        >
                          <Icon name={entry.kind === 'git' ? 'gitCompare' : entry.kind === 'prompt' ? 'library' : 'file'} size={13} />
                          <span className={styles.mentionMain}>
                            {entry.kind === 'git' ? entry.label : entry.kind === 'prompt' ? entry.prompt.title : entry.path}
                          </span>
                          {entry.kind === 'git' && <small className={styles.mentionSub}>{entry.detail}</small>}
                          {entry.kind === 'prompt' && <small className={styles.mentionSub}>{t('sessions.launcherMentionPrompts')}</small>}
                        </button>
                      ))
                    )}
                  </div>
                )}
                {!activeMention && activeSlash !== null && slashStarters.length > 0 && (
                  <div className={styles.mentionPopover} role="listbox" data-launcher-slash-menu="">
                    <span className={styles.mentionHead}>{t('sessions.launcherSlashHintTitle')}</span>
                    {slashStarters.map((starter, idx) => (
                      <button
                        key={starter.id}
                        type="button"
                        role="option"
                        aria-selected={idx === slashActiveIdx}
                        className={styles.mentionItem}
                        data-active={idx === slashActiveIdx || undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => setSlashActiveIdx(idx)}
                        onClick={() => applySlashStarter(starter)}
                      >
                        <Icon name="command" size={12} />
                        <strong className={styles.mentionSlash}>/{starter.name}</strong>
                        <small className={styles.mentionSub}>{starter.description}</small>
                      </button>
                    ))}
                  </div>
                )}
                {initialAttachments.length > 0 && (
                  <ul className={styles.attachTray} data-launcher-attachments="">
                    {initialAttachments.map((item) => (
                      <li key={item.id} className={styles.attachChip} data-attach-type={item.type}>
                        {item.type === 'image' ? (
                          <img className={styles.attachThumb} src={imageDataUrl(item)} alt={item.name} />
                        ) : (
                          <Icon name={item.type === 'context' ? 'gitCompare' : 'file'} size={12} />
                        )}
                        <span className={styles.attachName} title={item.type === 'file' ? item.path : item.name}>
                          {item.type === 'context' ? item.label : item.name}
                        </span>
                        <button
                          type="button"
                          className={styles.attachRemove}
                          aria-label={t('sessions.launcherAttachRemove', { name: item.name })}
                          onClick={() => removeAttachment(item.id)}
                        >
                          <Icon name="close" size={11} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {attachError && <p className={styles.attachError} role="alert">{attachError}</p>}
                <input
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    if (event.target.files?.length) void addBrowserFiles(event.target.files);
                    event.target.value = '';
                  }}
                />
                {!initialPrompt && !initialAttachments.length && !draftOnly && (
                  <div className={styles.starters} role="group" aria-label={t('sessions.launchStarters')}>
                    {([
                      ['Review', 'search', t('sessions.launcherSlashReview')],
                      ['Fix', 'alert', t('sessions.launcherSlashFix')],
                      ['Test', 'check', t('sessions.launcherSlashTest')],
                      ['Refactor', 'branch', t('sessions.launchStarterRefactorPrompt')],
                    ] as const).map(([key, icon, text]) => (
                      <button type="button" key={key} data-launch-starter={key} title={text} disabled={launching}
                        onClick={() => {
                          onChangeInitialPrompt(text);
                          setCaret(text.length);
                          scheduleCaret(text, text.length);
                        }}>
                        <Icon name={icon} size={13} />
                        {t(`sessions.launchStarter${key}`)}
                      </button>
                    ))}
                  </div>
                )}
                <div className={styles.composerFoot} data-launcher-composer-foot="">
                  <div className={styles.composerFootLead} data-launcher-composer-lead="">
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
                  {!comparing && <div className={styles.composerFootTail} data-launcher-composer-tail="">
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
                        : draftOnly ? t('sessions.launchDraftAction')
                        : isChatSubmit
                          ? t('sessions.launcherSend')
                          : t('sessions.launcherStartTerminal')}
                    </Button>
                  </div>}
                </div>
              </div>

              {/* Explicit guard: never silently drop attachments in terminal mode (R1) */}
              {terminalAttachmentsBlocked && (
                <div className={styles.alertBanner} data-tone="warning" role="alert" data-launcher-attachments-blocked="">
                  <Icon name="alert" size={14} />
                  <span className={styles.alertCopy}>
                    <small>{t('sessions.launcherAttachmentsTerminalBlocked')}</small>
                  </span>
                  <span className={styles.alertActions}>
                    {launchAcp.usable && (
                      <Button size="sm" variant="secondary" onClick={() => onSelectInteraction('acp')}>
                        {t('sessions.acpModeChat')}
                      </Button>
                    )}
                    {onChangeInitialAttachments && (
                      <Button size="sm" variant="ghost" onClick={() => onChangeInitialAttachments(initialAttachments.filter((item) => item.type === 'context'))}>
                        {t('sessions.clearFilter')}
                      </Button>
                    )}
                  </span>
                </div>
              )}

              {/* Blocking ACP unavailable notice */}
              {!comparing && conversation && !launchAcp.usable && (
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
                      disabled={launching || draftOnly}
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
              {!comparing && <div className={styles.optionsRow}>
                <div className={styles.optionsGroup} data-options-group="runtime" aria-label={t('sessions.launcherGroupRuntime')}>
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
              </div>}

              {/* Multi-Agent Same-Prompt Parallel Worktree Compare configuration (R13) */}
              {comparing && onChangeCompareCandidates && onLaunchCompare && (
                <CompareLauncherPanel
                  tools={terminalTools}
                  isRemote={activeTargetId !== 'local'}
                  isGitRepo={Boolean(prepareDirectory && basePreview?.available)}
                  basePreview={basePreview}
                  prompt={initialPrompt}
                  candidates={compareCandidates}
                  attachmentsBlocked={initialAttachments.length > 0}
                  launching={compareLaunching || launching}
                  onChangeCandidates={onChangeCompareCandidates}
                  onLaunchCompare={onLaunchCompare}
                />
              )}

              {/* Inline Worktree controls (Base, Branch, Prepare summary & Copy files) on main canvas (R1) */}
              {worktreeOptions && prepareDirectory && (
                <div className={styles.inlineWorktreeCard} data-launcher-inline-worktree="">
                  <div className={styles.inlineWorktreeGrid}>
                    <label className={styles.inlineField}>
                      <span>{t('sessions.launcherInlineBase')}</span>
                      <div className={styles.inlineBaseWrap}>
                        <select
                          data-launcher-inline-base=""
                          aria-label={t('sessions.launcherInlineBase')}
                          value={baseChoice?.kind === 'reference' ? baseChoice.reference : (basePreview?.reference ?? '')}
                          onChange={(event) => {
                            if (event.target.value) onSelectBaseCandidate(event.target.value);
                          }}
                        >
                          {(() => {
                            const list = [
                              baseDefaultRef,
                              basePreview?.reference,
                              baseChoice?.kind === 'reference' ? baseChoice.reference : null,
                              ...(basePreview?.candidates ?? []),
                            ].filter((value, index, arr): value is string => !!value && arr.indexOf(value) === index);
                            return list.length > 0
                              ? list.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)
                              : <option value="">{baseBusy ? t('sessions.worktreeBaseLoading') : t('sessions.launcherSettingsDefault')}</option>;
                          })()}
                        </select>
                        <IconButton
                          size="sm"
                          variant="ghost"
                          disabled={baseBusy}
                          aria-label={t('sessions.worktreeBaseRefresh')}
                          title={t('sessions.worktreeBaseRefresh')}
                          icon={<Icon name="refresh" size={12} className={baseBusy ? styles.spinning : undefined} />}
                          onClick={() => onUpdateBase()}
                        />
                      </div>
                    </label>
                    <label className={styles.inlineField}>
                      <span>{t('sessions.launcherInlineBranch')}</span>
                      <input
                        type="text"
                        data-launcher-inline-branch=""
                        aria-label={t('sessions.launcherInlineBranch')}
                        value={branchDraft}
                        placeholder={basePreview?.proposedBranch || t('sessions.worktreeBranchPlaceholder')}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(event) => onChangeBranchDraft(event.target.value)}
                      />
                    </label>
                  </div>
                  <div className={styles.inlineWorktreeFoot}>
                    <button
                      type="button"
                      className={styles.inlineMetaBtn}
                      data-launcher-inline-prepare-toggle=""
                      aria-expanded={inlinePrepareOpen}
                      onClick={() => setInlinePrepareOpen((v) => !v)}
                    >
                      <Icon name="terminal" size={12} />
                      <span>{t('sessions.launcherInlinePrepare')}: <code>{prepareCommand.trim() || t('sessions.launcherInlinePrepareUnset')}</code></span>
                    </button>
                    {onChangeWorktreeCopyFiles && (
                      <button
                        type="button"
                        className={styles.inlineMetaBtn}
                        data-launcher-inline-copy-toggle=""
                        aria-expanded={inlineCopyOpen}
                        onClick={() => setInlineCopyOpen((v) => !v)}
                      >
                        <Icon name="copy" size={12} />
                        <span>
                          {worktreeCopyFiles.length > 0
                            ? t('sessions.launcherInlineCopyFilesCount', { count: worktreeCopyFiles.length })
                            : t('sessions.launcherInlineCopyFilesEdit')}
                        </span>
                      </button>
                    )}
                  </div>
                  {inlinePrepareOpen && (
                    <div className={styles.inlineExpandField}>
                      <input
                        type="text"
                        data-launcher-inline-prepare-input=""
                        value={prepareCommand}
                        placeholder={t('sessions.worktreePreparePlaceholder')}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(event) => onChangePrepareCommand(prepareDirectory, event.target.value)}
                      />
                      {prepareError && <small className={styles.advancedError}>{prepareError}</small>}
                    </div>
                  )}
                  {inlineCopyOpen && onChangeWorktreeCopyFiles && (
                    <div className={styles.inlineExpandField}>
                      <textarea
                        rows={2}
                        data-launcher-inline-copy-input=""
                        aria-label={t('sessions.launcherInlineCopyFiles')}
                        value={copyFilesDraft}
                        placeholder={t('sessions.launcherInlineCopyFilesPlaceholder')}
                        spellCheck={false}
                        onChange={(event) => handleCopyFilesDraftChange(event.target.value)}
                        onBlur={handleCopyFilesDraftBlur}
                      />
                      <small className={styles.inlineCopyHint}>{t('sessions.launcherInlineCopyFilesHint')}</small>
                      {worktreeCopyFilesError && <small className={styles.advancedError}>{worktreeCopyFilesError}</small>}
                    </div>
                  )}
                </div>
              )}

              {/* Empty-state quick access to recent projects & recent sessions */}
              {!canClose && !comparing && !draftOnly && nativeAvailable && !endpointId && (recentProjects.length > 0 || recentSessions.length > 0 || !!quickError) && (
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
                          const target = [project.toolName, t(project.interaction === 'acp' ? 'sessions.acpModeChat' : 'sessions.acpModeTerminal')].filter(Boolean).join(' · ');
                          return (
                            <button
                              key={`${project.isRemote ? 'remote:' : 'local:'}${project.id}`}
                              type="button"
                              className={styles.quickRow}
                              data-launcher-quick-project={project.id}
                              disabled={launching || (!!quickBusyId && !busyItem)}
                              aria-label={t('sessions.launcherQuickProjectAria', { name: project.name })}
                              title={`${project.name}\n${displayPath(project.path)}\n${target}`}
                              onClick={() => onQuickLaunchProject?.(project)}
                            >
                              <span className={styles.quickIcon} aria-hidden="true">
                                {project.toolId ? <ToolIcon toolId={project.toolId} size={16} /> : <Icon name={project.isRemote ? 'globe' : 'folder'} size={14} />}
                              </span>
                              <span className={styles.quickCopy}>
                                <strong>{project.name}</strong>
                                <small>{target} · {shortPath(displayPath(project.path))}</small>
                              </span>
                              <span className={styles.quickAction} aria-hidden="true">
                                <span>{busyItem ? t('sessions.loading') : project.unavailable ? t('sessions.pickToolLabel') : t('sessions.launcherQuickLaunch')}</span>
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
          worktreeCopyFiles={worktreeCopyFiles}
          onChangeWorktreeCopyFiles={onChangeWorktreeCopyFiles}
          worktreeCopyFilesError={worktreeCopyFilesError}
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
const EMPTY_ATTACHMENTS: ComposerAttachment[] = [];
const EMPTY_COPY_FILES: string[] = [];

const SELECTOR_LABEL: Record<AcpInitialSettingSelector, string> = {
  mode: 'sessions.acpModeLabel',
  model: 'sessions.acpModelLabel',
  thought_level: 'sessions.acpThoughtLabel',
};

function buildSettingSelectOptions(
  entry: AcpCatalogSelector,
  current: string,
  defaultLabel: string,
): FilterSelectOption[] {
  const options: FilterSelectOption[] = [
    { value: '', label: defaultLabel },
  ];
  if (current && !entry.options.some((choice) => choice.value === current)) {
    options.push({ value: current, label: current });
  }
  for (const choice of entry.options) {
    options.push({
      value: choice.value,
      label: choice.name,
      keywords: choice.value !== choice.name ? choice.value : undefined,
    });
  }
  return options;
}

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
  worktreeCopyFiles = EMPTY_COPY_FILES,
  onChangeWorktreeCopyFiles,
  worktreeCopyFilesError = '',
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
  worktreeCopyFiles?: string[];
  onChangeWorktreeCopyFiles?: (directory: string, paths: string[]) => void;
  worktreeCopyFilesError?: string;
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

  const [copyFilesDraft, setCopyFilesDraft] = useState(() => worktreeCopyFiles.join('\n'));
  const prevCopyFilesDirRef = useRef<string | null>(prepareDirectory);
  useEffect(() => {
    const extJoined = worktreeCopyFiles.join('\n');
    const dirChanged = prevCopyFilesDirRef.current !== prepareDirectory;
    prevCopyFilesDirRef.current = prepareDirectory;
    setCopyFilesDraft((currentDraft) => {
      if (dirChanged) return extJoined;
      const currentNormalized = currentDraft.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
      return currentNormalized === extJoined ? currentDraft : extJoined;
    });
  }, [prepareDirectory, worktreeCopyFiles]);

  const handleCopyFilesDraftChange = useCallback((raw: string) => {
    setCopyFilesDraft(raw);
    if (prepareDirectory && onChangeWorktreeCopyFiles) {
      const parsed = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      onChangeWorktreeCopyFiles(prepareDirectory, parsed);
    }
  }, [prepareDirectory, onChangeWorktreeCopyFiles]);

  const handleCopyFilesDraftBlur = useCallback(() => {
    setCopyFilesDraft((raw) => raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n'));
  }, []);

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

  const shownInitial = settingsCatalog ? launchInitialSettings(acpInitialSettings, settingsCatalog) : EMPTY_SETTINGS;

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
        <section className={styles.advancedSection} data-launcher-advanced-settings="">
          <div className={styles.advancedSectionHead}>
            <span className={styles.advancedLabel}>{t('sessions.launcherSettingsLabel')}</span>
            {shownInitial.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                data-launcher-settings-reset=""
                onClick={() => onSetAcpInitialSettings([])}
              >
                {t('sessions.launcherSettingsReset')}
              </Button>
            )}
          </div>
          <div className={styles.advancedGrid}>
            {settingsCatalog.selectors.map((entry) => {
              const current = shownInitial.find((item) => item.selector === entry.selector)?.value ?? '';
              const selectorLabel = t(SELECTOR_LABEL[entry.selector]);
              const options = buildSettingSelectOptions(entry, current, t('sessions.launcherSettingsDefault'));
              return (
                <div key={entry.selector} className={styles.advancedField}>
                  <span className={styles.advancedSubLabel}>{selectorLabel}</span>
                  <FilterSelect
                    label={selectorLabel}
                    value={current}
                    options={options}
                    variant="setting"
                    highlighted={Boolean(current)}
                    triggerDetail={false}
                    triggerData={{ 'data-launcher-setting': entry.selector }}
                    onChange={(nextValue) => onSetAcpInitialSettings(withInitialSetting(acpInitialSettings, entry.selector, nextValue, entry.configId))}
                  />
                </div>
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
          {onChangeWorktreeCopyFiles && (
            <label className={styles.advancedField}>
              <span className={styles.advancedSubLabel}>{t('sessions.launcherInlineCopyFiles')}</span>
              <textarea
                className={styles.advancedTextarea}
                data-launcher-copy-files=""
                rows={2}
                value={copyFilesDraft}
                placeholder={t('sessions.launcherInlineCopyFilesPlaceholder')}
                spellCheck={false}
                onChange={(event) => handleCopyFilesDraftChange(event.target.value)}
                onBlur={handleCopyFilesDraftBlur}
              />
              <small className={styles.inlineCopyHint}>{t('sessions.launcherInlineCopyFilesHint')}</small>
              {worktreeCopyFilesError && <small className={styles.advancedError}>{worktreeCopyFilesError}</small>}
            </label>
          )}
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
