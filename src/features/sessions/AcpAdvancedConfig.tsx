import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import { displayPath, shortPath } from '../../lib/paths';
import { formatFailure } from '../../lib/feedback';
import { navigateChoices } from '../../lib/choiceNavigation';
import { FilterSelect, type FilterSelectOption } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import type {
  AcpEndpointSummary,
  AcpMcpTransport,
  AcpProtocolPreference,
  AcpSystemPromptMode,
} from '../../types/acp';
import type { LaunchMode, WorktreeBase, WorktreeBasePreview } from '../../types/launch';
import type { AcpCapability } from '../../types/native';
import type { PromptContext } from '../../types/prompts';
import type { McpDefinition } from '../../types/resources';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import {
  defaultAdvancedState,
  localStorageAcpPresetStore,
  mcpDefinitionHasCredentials,
  mcpDefinitionToServerDraft,
  normalizeDirectoryKey,
  presetsStateEqual,
  presetToAdvancedState,
  stateToPresetDraft,
  validateServerDraft,
  type AcpAdvancedState,
  type AcpLaunchPreset,
  type AcpPresetStore,
  type AcpServerDraft,
} from './acpPresetModel';
import styles from './NewSessionDialog.module.css';

export type QuickProjectDirectory = {
  id: string;
  name: string;
  path: string;
  group?: string;
};

export type AcpAdvancedTab = 'launch' | 'workspace' | 'prompt' | 'mcp' | 'protocol';

export type AcpAdvancedLaunchAcp = {
  capability: AcpCapability | null;
  state: 'supported' | 'unverified' | 'unsupported';
  usable: boolean;
  reason: string;
};

export type AcpAdvancedConfigProps = {
  active?: boolean;
  isRemote: boolean;
  acpOptions: boolean;
  worktreeOptions: boolean;
  resumeOption: boolean;
  endpointOption: boolean;
  defaultProtocol: AcpProtocolPreference;

  // Launch tab state
  toolLabel: string;
  workspaceLabel: string;
  accessOption: boolean;
  dialogInteraction: 'terminal' | 'acp';
  savedInteraction: 'terminal' | 'acp';
  onSelectInteraction: (interaction: 'terminal' | 'acp') => void;
  launchAcp: AcpAdvancedLaunchAcp;
  dialogPlace: 'direct' | 'worktree';
  onChoosePlace: (place: 'direct' | 'worktree') => void;
  launchMode: LaunchMode;
  onChooseMode: (mode: LaunchMode) => void;
  dialogYolo: { available: boolean; reason: 'terminal' | 'acp' | null };

  // Worktree & resume state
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
  resumeLatest: boolean;
  onChangeResumeLatest: (value: boolean) => void;

  // ACP protocol, directories, prompt, MCP, endpoint state
  acpProtocol: AcpProtocolPreference;
  onChangeAcpProtocol: (protocol: AcpProtocolPreference) => void;
  acpDirectories: string[];
  acpDirectoryDraft: string;
  onChangeAcpDirectoryDraft: (value: string) => void;
  onAddAcpDirectory: (directory: string) => void;
  onRemoveAcpDirectory: (directory: string) => void;
  onSetAcpDirectories?: (directories: string[]) => void;
  onPickFolder?: () => Promise<string | null> | void;
  quickProjectDirectories?: QuickProjectDirectory[];
  acpPrompt: string;
  onChangeAcpPrompt: (value: string) => void;
  acpPromptMode: AcpSystemPromptMode;
  onChangeAcpPromptMode: (mode: AcpSystemPromptMode) => void;
  promptContext: PromptContext | null;
  promptSourceKey: string;
  businessWorkspaces: BusinessWorkspace[];
  acpServers: AcpServerDraft[];
  onAddAcpServer: (server?: AcpServerDraft) => void;
  onUpdateAcpServer: (index: number, patch: Partial<AcpServerDraft>) => void;
  onRemoveAcpServer: (index: number) => void;
  onSetAcpServers?: (servers: AcpServerDraft[]) => void;
  endpointRows: AcpEndpointSummary[];
  endpointId: string;
  onChangeEndpointId: (endpointId: string) => void;

  // Optional preset & MCP library adapters
  onReplaceAcpState?: (state: AcpAdvancedState) => void;
  presetStore?: AcpPresetStore;
  loadMcpDefinitions?: () => Promise<McpDefinition[]>;
  initialTab?: AcpAdvancedTab;
  requestedTab?: { tab: AcpAdvancedTab; seq: number } | null;
};

function folderBasename(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
}

/** WAI-ARIA radiogroup keyboard navigation supporting arrow keys, Home, and End. */
export function navigateRadioGroup(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)')];
  const current = choices.indexOf(event.target as HTMLButtonElement);
  if (current < 0 || !choices.length) return;
  event.preventDefault();
  const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? choices.length - 1
      : (current + (forward ? 1 : -1) + choices.length) % choices.length;
  choices[next].focus();
  choices[next].click();
}

const TRANSPORTS: readonly AcpMcpTransport[] = ['stdio', 'http', 'sse'];

export function AcpAdvancedConfig(props: AcpAdvancedConfigProps) {
  const {
    active = true,
    isRemote,
    acpOptions,
    worktreeOptions,
    resumeOption,
    endpointOption,
    defaultProtocol,
    toolLabel,
    workspaceLabel,
    accessOption,
    dialogInteraction,
    savedInteraction,
    onSelectInteraction,
    launchAcp,
    dialogPlace,
    onChoosePlace,
    launchMode,
    onChooseMode,
    dialogYolo,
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
    resumeLatest,
    onChangeResumeLatest,
    acpProtocol,
    onChangeAcpProtocol,
    acpDirectories,
    acpDirectoryDraft,
    onChangeAcpDirectoryDraft,
    onAddAcpDirectory,
    onRemoveAcpDirectory,
    onSetAcpDirectories,
    onPickFolder,
    quickProjectDirectories = [],
    acpPrompt,
    onChangeAcpPrompt,
    acpPromptMode,
    onChangeAcpPromptMode,
    promptContext,
    promptSourceKey,
    businessWorkspaces,
    acpServers,
    onAddAcpServer,
    onUpdateAcpServer,
    onRemoveAcpServer,
    onSetAcpServers,
    endpointRows,
    endpointId,
    onChangeEndpointId,
    onReplaceAcpState,
    presetStore = localStorageAcpPresetStore,
    loadMcpDefinitions,
    initialTab,
    requestedTab,
  } = props;

  const { t } = useTranslation();

  // Compute visible tabs intelligently based on active launch capabilities.
  const availableTabs = useMemo<AcpAdvancedTab[]>(() => {
    const tabs: AcpAdvancedTab[] = [];
    if (!endpointId) tabs.push('launch');
    if (acpOptions) tabs.push('workspace');
    if (acpOptions) tabs.push('prompt');
    if (acpOptions) tabs.push('mcp');
    if (acpOptions || endpointOption) tabs.push('protocol');
    return tabs;
  }, [endpointId, acpOptions, endpointOption]);

  const [tab, setTab] = useState<AcpAdvancedTab>(() =>
    initialTab && availableTabs.includes(initialTab) ? initialTab : (availableTabs[0] ?? 'launch'),
  );

  useEffect(() => {
    if (!availableTabs.includes(tab) && availableTabs.length > 0) {
      setTab(availableTabs[0]);
    }
  }, [availableTabs, tab]);

  const lastRequestedSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (!requestedTab) {
      lastRequestedSeqRef.current = null;
      return;
    }
    if (requestedTab.seq === lastRequestedSeqRef.current) return;
    if (availableTabs.includes(requestedTab.tab)) {
      lastRequestedSeqRef.current = requestedTab.seq;
      setTab(requestedTab.tab);
    }
  }, [requestedTab, availableTabs]);

  // Preset bar state
  const showPresetBar = acpOptions || endpointOption;
  const [presets, setPresets] = useState<AcpLaunchPreset[]>([]);
  const [presetsLoaded, setPresetsLoaded] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [savingPresetMode, setSavingPresetMode] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState('');
  const [presetBusy, setPresetBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [presetFeedback, setPresetFeedback] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const presetNameInputRef = useRef<HTMLInputElement>(null);
  const presetDeleteTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setConfirmDeleteId(null);
      requestAnimationFrame(() => presetDeleteTriggerRef.current?.focus());
    };
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [confirmDeleteId]);

  useEffect(() => {
    if (!showPresetBar) return;
    let alive = true;
    void presetStore.loadPresets().then((rows) => {
      if (!alive) return;
      setPresets(Array.isArray(rows) ? rows : []);
      setPresetsLoaded(true);
    }).catch(() => {
      if (!alive) return;
      setPresets([]);
      setPresetsLoaded(true);
    });
    return () => { alive = false; };
  }, [showPresetBar, presetStore]);

  useEffect(() => {
    if (savingPresetMode) {
      requestAnimationFrame(() => presetNameInputRef.current?.focus());
    }
  }, [savingPresetMode]);

  const currentAdvancedState = useMemo<AcpAdvancedState>(() => ({
    protocol: acpProtocol,
    additionalDirectories: acpDirectories,
    systemPromptText: acpPrompt,
    systemPromptMode: acpPromptMode,
    mcpServers: acpServers,
    endpointId,
  }), [acpProtocol, acpDirectories, acpPrompt, acpPromptMode, acpServers, endpointId]);

  const selectedPreset = useMemo(
    () => presets.find((item) => item.id === selectedPresetId) ?? null,
    [presets, selectedPresetId],
  );
  const presetDirty = !!selectedPreset && !presetsStateEqual(currentAdvancedState, selectedPreset);
  const isAtDefault = useMemo(() => {
    const clean = defaultAdvancedState(defaultProtocol);
    return (
      currentAdvancedState.protocol === clean.protocol
      && currentAdvancedState.additionalDirectories.length === 0
      && !currentAdvancedState.systemPromptText.trim()
      && currentAdvancedState.systemPromptMode === 'append'
      && currentAdvancedState.mcpServers.length === 0
      && !currentAdvancedState.endpointId
    );
  }, [currentAdvancedState, defaultProtocol]);

  function applyState(next: AcpAdvancedState) {
    if (onReplaceAcpState) {
      onReplaceAcpState(next);
      return;
    }
    onChangeAcpProtocol(next.protocol);
    if (onSetAcpDirectories) {
      onSetAcpDirectories(next.additionalDirectories);
    } else {
      for (const existing of acpDirectories) onRemoveAcpDirectory(existing);
      for (const dir of next.additionalDirectories) onAddAcpDirectory(dir);
    }
    onChangeAcpPrompt(next.systemPromptText);
    onChangeAcpPromptMode(next.systemPromptMode);
    if (onSetAcpServers) {
      onSetAcpServers(next.mcpServers);
    } else {
      for (let i = acpServers.length - 1; i >= 0; i -= 1) onRemoveAcpServer(i);
      for (const server of next.mcpServers) onAddAcpServer(server);
    }
    // Only apply endpoint if endpoints are available or clearing it
    if (!next.endpointId || endpointRows.some((row) => row.id === next.endpointId)) {
      onChangeEndpointId(next.endpointId);
    }
  }

  function handleSelectPreset(id: string) {
    setConfirmDeleteId(null);
    setSavingPresetMode(false);
    setPresetFeedback(null);
    setSelectedPresetId(id);
    if (!id) return;
    const found = presets.find((item) => item.id === id);
    if (!found) return;
    applyState(presetToAdvancedState(found));
    setPresetFeedback({
      tone: 'info',
      text: t('sessions.acpPresetApplied', { name: found.name, defaultValue: `已应用预设「${found.name}」` }),
    });
  }

  async function handleSaveNewPreset() {
    const name = presetNameDraft.trim();
    if (!name || presetBusy) return;
    setPresetBusy(true);
    setPresetFeedback(null);
    try {
      const draft = stateToPresetDraft(currentAdvancedState, name);
      const saved = await presetStore.savePreset(draft);
      setPresets((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      setSelectedPresetId(saved.id);
      setSavingPresetMode(false);
      setPresetNameDraft('');
      setPresetFeedback({
        tone: 'info',
        text: t('sessions.acpPresetSaved', { name: saved.name, defaultValue: `已保存预设「${saved.name}」` }),
      });
    } catch (error) {
      setPresetFeedback({
        tone: 'error',
        text: formatFailure(error, t('sessions.acpPresetSaveFailed', '保存预设失败'), t('sessions.failureHint')),
      });
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleUpdatePreset() {
    if (!selectedPreset || presetBusy) return;
    setPresetBusy(true);
    setPresetFeedback(null);
    try {
      const draft = stateToPresetDraft(currentAdvancedState, selectedPreset.name, selectedPreset.id);
      const saved = await presetStore.savePreset(draft);
      setPresets((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      setPresetFeedback({
        tone: 'info',
        text: t('sessions.acpPresetUpdated', { name: saved.name, defaultValue: `已更新预设「${saved.name}」` }),
      });
    } catch (error) {
      setPresetFeedback({
        tone: 'error',
        text: formatFailure(error, t('sessions.acpPresetSaveFailed', '保存预设失败'), t('sessions.failureHint')),
      });
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleDeletePreset(preset: AcpLaunchPreset) {
    if (confirmDeleteId !== preset.id) {
      setConfirmDeleteId(preset.id);
      return;
    }
    if (presetBusy) return;
    setPresetBusy(true);
    setPresetFeedback(null);
    try {
      await presetStore.deletePreset(preset.id);
      setPresets((current) => current.filter((item) => item.id !== preset.id));
      setSelectedPresetId('');
      setConfirmDeleteId(null);
      setPresetFeedback({
        tone: 'info',
        text: t('sessions.acpPresetDeleted', { name: preset.name, defaultValue: `已删除预设「${preset.name}」` }),
      });
    } catch (error) {
      setPresetFeedback({
        tone: 'error',
        text: formatFailure(error, t('sessions.acpPresetDeleteFailed', '删除预设失败'), t('sessions.failureHint')),
      });
    } finally {
      setPresetBusy(false);
    }
  }

  function handleResetDefaults() {
    setConfirmDeleteId(null);
    setSavingPresetMode(false);
    setSelectedPresetId('');
    applyState(defaultAdvancedState(defaultProtocol));
    setPresetFeedback({
      tone: 'info',
      text: t('sessions.acpPresetResetDone', '已重置为默认配置'),
    });
  }

  // Folder picker handler
  const [pickingFolder, setPickingFolder] = useState(false);
  const [folderPickError, setFolderPickError] = useState('');

  async function handleBrowseFolder() {
    if (!onPickFolder || pickingFolder) return;
    setPickingFolder(true);
    setFolderPickError('');
    try {
      const picked = await onPickFolder();
      if (typeof picked === 'string' && picked.trim()) {
        onAddAcpDirectory(picked.trim());
      }
    } catch (error) {
      setFolderPickError(formatFailure(error, t('sessions.pickFolderFailed'), t('sessions.pickFolderNext')));
    } finally {
      setPickingFolder(false);
    }
  }

  // Quick-pick from existing projects (excluding already added paths)
  const quickProjectOptions = useMemo<FilterSelectOption[]>(() => {
    const addedKeys = new Set(acpDirectories.map(normalizeDirectoryKey));
    const seen = new Set<string>();
    const options: FilterSelectOption[] = [];
    for (const item of quickProjectDirectories) {
      const trimmed = item.path.trim();
      if (!trimmed) continue;
      const key = normalizeDirectoryKey(trimmed);
      if (addedKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      options.push({
        value: trimmed,
        label: item.name,
        detail: shortPath(displayPath(trimmed)),
        note: item.group,
        icon: <Icon name="folder" size={14} />,
      });
    }
    return options;
  }, [quickProjectDirectories, acpDirectories]);

  // MCP Library definitions lazy loader
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryItems, setLibraryItems] = useState<McpDefinition[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  const [libraryError, setLibraryError] = useState('');
  const [librarySearch, setLibrarySearch] = useState('');

  const fetchLibrary = async () => {
    setLibraryLoading(true);
    setLibraryError('');
    try {
      const loader = loadMcpDefinitions ?? (() => (nativeAvailable ? native.listMcpDefinitions() : Promise.resolve([])));
      const rows = await loader();
      const filtered = (Array.isArray(rows) ? rows : [])
        .filter((item) => item.inLibrary !== false)
        .sort((a, b) => a.name.localeCompare(b.name));
      setLibraryItems(filtered);
      setLibraryLoaded(true);
    } catch (error) {
      setLibraryError(formatFailure(error, t('sessions.acpMcpLibraryLoadFailed', '未能读取 MCP 资料库'), t('sessions.failureHint')));
    } finally {
      setLibraryLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'mcp' && acpOptions && !libraryLoaded && !libraryLoading) {
      void fetchLibrary();
    }
  }, [tab, acpOptions, libraryLoaded]);

  const filteredLibraryItems = useMemo(() => {
    const needle = librarySearch.trim().toLowerCase();
    if (!needle) return libraryItems;
    return libraryItems.filter((item) =>
      `${item.name} ${item.transport} ${item.command} ${item.url}`.toLowerCase().includes(needle),
    );
  }, [libraryItems, librarySearch]);

  const activeServerNames = useMemo(
    () => new Set(acpServers.map((item) => item.name.trim().toLowerCase()).filter(Boolean)),
    [acpServers],
  );

  function toggleLibraryMcp(item: McpDefinition) {
    const key = item.name.trim().toLowerCase();
    const existingIndex = acpServers.findIndex((server) => server.name.trim().toLowerCase() === key);
    if (existingIndex >= 0) {
      onRemoveAcpServer(existingIndex);
      return;
    }
    onAddAcpServer(mcpDefinitionToServerDraft(item));
  }

  function duplicateServer(index: number) {
    const source = acpServers[index];
    if (!source) return;
    const baseName = source.name.trim() || 'mcp';
    let copyName = `${baseName}-copy`;
    let suffix = 2;
    while (acpServers.some((item) => item.name.trim().toLowerCase() === copyName.toLowerCase())) {
      copyName = `${baseName}-copy-${suffix}`;
      suffix += 1;
    }
    onAddAcpServer({ ...source, name: copyName });
  }

  const activeEndpoint = endpointId ? endpointRows.find((item) => item.id === endpointId) ?? null : null;
  const conversation = !endpointId && dialogInteraction === 'acp';

  // Tab badge counts
  const launchTabActive = !endpointId && (
    launchMode === 'yolo'
    || (!isRemote && !resumeLatest && dialogPlace === 'worktree')
    || (resumeOption && resumeLatest)
    || (accessOption && dialogInteraction !== savedInteraction)
  );
  const workspaceTabCount = acpOptions ? acpDirectories.length : 0;
  const promptTabActive = acpOptions && !!acpPrompt.trim();
  const mcpTabCount = acpOptions ? acpServers.filter((item) => item.name.trim()).length : 0;
  const protocolTabActive = !!endpointId || (acpOptions && acpProtocol !== defaultProtocol);

  function tabLabel(kind: AcpAdvancedTab): string {
    switch (kind) {
      case 'launch':
        return t('sessions.acpTabLaunch', '启动');
      case 'workspace':
        return t('sessions.acpTabDirectories', '附加目录');
      case 'prompt':
        return t('sessions.acpTabSystemPrompt', '系统提示');
      case 'mcp':
        return t('sessions.acpTabMcp', 'MCP 服务');
      case 'protocol':
        if (acpOptions && endpointOption) return t('sessions.acpTabProtocolEndpoint', '协议与端点');
        if (endpointOption && !acpOptions) return t('sessions.advancedSectionEndpoint');
        return t('sessions.acpProtocolLabel');
    }
  }

  function tabIcon(kind: AcpAdvancedTab) {
    switch (kind) {
      case 'launch':
        return 'sliders';
      case 'workspace':
        return 'folder';
      case 'prompt':
        return 'quote';
      case 'mcp':
        return 'plug';
      case 'protocol':
        return 'server';
    }
  }

  return (
    <div id="new-session-advanced" className={styles.advancedWorkbench} data-acp-session-options={acpOptions ? '' : undefined}>
      {/* Reusable ACP Launch Presets Bar */}
      {showPresetBar && (
        <div className={styles.presetBar} data-acp-preset-bar="">
          <div className={styles.presetBarMain}>
            <span className={styles.presetLabel}>
              <Icon name="sparkle" size={13} />
              <span>{t('sessions.acpPresetLabel', '启动预设')}</span>
            </span>
            <div className={styles.presetSelectWrap}>
              <select
                className={styles.presetSelect}
                aria-label={t('sessions.acpPresetSelect', '选择 ACP 启动预设')}
                value={selectedPresetId}
                disabled={presetBusy || !presetsLoaded}
                onChange={(event) => handleSelectPreset(event.target.value)}
              >
                <option value="">
                  {presets.length > 0
                    ? t('sessions.acpPresetNone', '自定义配置（未选预设）')
                    : t('sessions.acpPresetEmptyOption', '暂无已保存预设')}
                </option>
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
              {presetDirty && (
                <span className={styles.presetDirtyDot} title={t('sessions.acpPresetModified', '当前配置已修改')} />
              )}
            </div>
            <div className={styles.presetActions}>
              {selectedPreset && presetDirty && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={presetBusy}
                  onClick={() => void handleUpdatePreset()}
                >
                  {t('sessions.acpPresetUpdate', '更新预设')}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={presetBusy}
                icon={<Icon name="plus" size={12} />}
                onClick={() => {
                  setConfirmDeleteId(null);
                  setPresetFeedback(null);
                  setSavingPresetMode((value) => !value);
                  if (!savingPresetMode && selectedPreset) {
                    setPresetNameDraft(`${selectedPreset.name} 副本`);
                  } else if (!savingPresetMode) {
                    setPresetNameDraft('');
                  }
                }}
              >
                {t('sessions.acpPresetSaveAs', '存为预设')}
              </Button>
              {selectedPreset && (
                confirmDeleteId === selectedPreset.id ? (
                  <span className={styles.presetDeleteConfirm} data-preset-delete-confirm="">
                    <Button
                      size="sm"
                      variant="danger"
                      autoFocus
                      disabled={presetBusy}
                      onClick={() => void handleDeletePreset(selectedPreset)}
                    >
                      {t('sessions.acpPresetConfirmDelete', '确认删除')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={presetBusy}
                      onClick={() => {
                        setConfirmDeleteId(null);
                        requestAnimationFrame(() => presetDeleteTriggerRef.current?.focus());
                      }}
                    >
                      {t('common.dialog.cancel')}
                    </Button>
                  </span>
                ) : (
                  <IconButton
                    ref={presetDeleteTriggerRef}
                    size="sm"
                    disabled={presetBusy}
                    icon={<Icon name="trash" size={13} />}
                    aria-label={t('sessions.acpPresetDelete', '删除预设')}
                    title={t('sessions.acpPresetDelete', '删除预设')}
                    onClick={() => void handleDeletePreset(selectedPreset)}
                  />
                )
              )}
              <IconButton
                size="sm"
                disabled={presetBusy || isAtDefault}
                icon={<Icon name="refresh" size={13} />}
                aria-label={t('sessions.acpPresetReset', '重置默认')}
                title={t('sessions.acpPresetReset', '重置默认')}
                onClick={handleResetDefaults}
              />
            </div>
          </div>

          {savingPresetMode && (
            <div className={styles.presetSaveRow}>
              <input
                ref={presetNameInputRef}
                className={styles.presetNameInput}
                value={presetNameDraft}
                placeholder={t('sessions.acpPresetNamePlaceholder', '输入预设名称，例如：代码审查 + 文档 MCP')}
                aria-label={t('sessions.acpPresetNameLabel', '预设名称')}
                maxLength={64}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setPresetNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSaveNewPreset();
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setSavingPresetMode(false);
                  }
                }}
              />
              <Button
                size="sm"
                variant="primary"
                disabled={presetBusy || !presetNameDraft.trim()}
                onClick={() => void handleSaveNewPreset()}
              >
                {t('sessions.acpPresetSaveConfirm', '保存')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={presetBusy}
                onClick={() => setSavingPresetMode(false)}
              >
                {t('common.dialog.cancel')}
              </Button>
            </div>
          )}

          {presetFeedback && (
            <p className={styles.presetFeedback} data-tone={presetFeedback.tone} role="status">
              <Icon name={presetFeedback.tone === 'error' ? 'alert' : 'check'} size={12} />
              <span>{presetFeedback.text}</span>
            </p>
          )}
        </div>
      )}

      {/* Workbench Tab Strip */}
      {availableTabs.length > 1 && (
        <div
          className={styles.advTabs}
          role="tablist"
          aria-label={t('sessions.newSessionAdvanced')}
          onKeyDown={navigateChoices}
        >
          {availableTabs.map((kind) => {
            const selected = tab === kind;
            const count = kind === 'workspace' ? workspaceTabCount : kind === 'mcp' ? mcpTabCount : 0;
            const hasDot = (kind === 'launch' && launchTabActive)
              || (kind === 'prompt' && promptTabActive)
              || (kind === 'protocol' && protocolTabActive);
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                id={`adv-tab-${kind}`}
                aria-selected={selected}
                aria-controls={`adv-panel-${kind}`}
                tabIndex={selected ? 0 : -1}
                data-adv-tab={kind}
                className={styles.advTab}
                onClick={() => setTab(kind)}
              >
                <Icon name={tabIcon(kind)} size={13} />
                <span>{tabLabel(kind)}</span>
                {count > 0 && <span className={styles.advTabCount}>{count}</span>}
                {hasDot && <span className={styles.advTabDot} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}

      {/* Scrollable Tab Body */}
      <div className={styles.advBody}>
        {/* TAB 0: Launch (Access / Permission Mode / Place & Worktree / Resume Latest) */}
        {tab === 'launch' && !endpointId && (
          <div
            id="adv-panel-launch"
            role="tabpanel"
            aria-labelledby={availableTabs.length > 1 ? 'adv-tab-launch' : undefined}
            className={styles.advPane}
          >
            <section className={styles.advCard} aria-label={t('sessions.acpTabLaunch', '启动')}>
              <header className={styles.advCardHead}>
                <div className={styles.advCardTitleGroup}>
                  <h3 className={styles.advCardTitle}>{t('sessions.acpTabLaunch', '启动')}</h3>
                  <p className={styles.advCardDesc}>{t('sessions.launchSettingsCardDesc')}</p>
                </div>
              </header>

              <div className={styles.launchControlsStack}>
                {accessOption && (() => {
                  const acpDisabled = !launchAcp.usable;
                  const terminalTabIndex = dialogInteraction === 'terminal' || acpDisabled ? 0 : -1;
                  const acpTabIndex = dialogInteraction === 'acp' && !acpDisabled ? 0 : -1;
                  return (
                    <div className={styles.launchField} data-launch-access="">
                      <div className={styles.launchFieldRow}>
                        <span className={styles.controlLabel} aria-hidden="true">{t('sessions.launchAccessLabel')}</span>
                        <div
                          className={styles.segmentControl}
                          role="radiogroup"
                          aria-label={t('sessions.launchAccessLabel')}
                          onKeyDown={navigateRadioGroup}
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={dialogInteraction === 'terminal'}
                            tabIndex={terminalTabIndex}
                            data-launch-access-option="terminal"
                            className={styles.segmentOption}
                            title={t('sessions.launchAccessTerminalHint', { tool: toolLabel })}
                            onClick={() => onSelectInteraction('terminal')}
                          >
                            <Icon name="terminal" size={13} />
                            <span>{t('sessions.launchAccessTerminal')}</span>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={dialogInteraction === 'acp'}
                            tabIndex={acpTabIndex}
                            data-launch-access-option="acp"
                            className={styles.segmentOption}
                            disabled={acpDisabled}
                            title={launchAcp.usable ? t('sessions.launchAccessAcpHint', { tool: toolLabel }) : launchAcp.reason || t('sessions.launchAcpUnavailable', { tool: toolLabel })}
                            onClick={() => onSelectInteraction('acp')}
                          >
                            <Icon name="chat" size={13} />
                            <span>{t('sessions.launchAccessAcp')}</span>
                          </button>
                        </div>
                      </div>
                      <p className={styles.controlHint} data-launch-access-hint="">
                        {t(dialogInteraction === 'acp' ? 'sessions.launchAccessAcpHint' : 'sessions.launchAccessTerminalHint', { tool: toolLabel })}
                        {' '}
                        {dialogInteraction === savedInteraction ? t('sessions.launchAccessDefault') : t('sessions.launchAccessOnce')}
                      </p>

                      {conversation && launchAcp.usable && (
                        <div
                          className={styles.launchStatusBox}
                          role="status"
                          data-acp-launch=""
                          data-acp-state={launchAcp.state}
                        >
                          <div className={styles.launchStatusHead}>
                            <Icon name="command" size={13} />
                            <strong>{t('sessions.launchInteractionAcp', { tool: toolLabel })}</strong>
                            {launchAcp.state === 'unverified' && (
                              <span className={styles.launchStatusBadge} data-tone="warning">
                                {t('sessions.acpUnverifiedBadge')}
                              </span>
                            )}
                          </div>
                          <p className={styles.launchStatusText} data-acp-reason="">
                            {t('sessions.launchInteractionAcpPlace', { place: workspaceLabel })}
                          </p>
                          {launchAcp.state === 'unverified' && (
                            <p className={styles.launchStatusNote} data-acp-unverified="">
                              <Icon name="info" size={12} />
                              <span>{t('sessions.launchInteractionAcpUnverified')}</span>
                            </p>
                          )}
                          {launchAcp.capability?.entry?.dependency && !launchAcp.capability.entry.dependency.installer && (
                            <p className={styles.launchStatusNote} data-tone="warning" data-acp-dependency="">
                              <Icon name="alert" size={12} />
                              <span>
                                {t('sessions.launchInteractionAcpDependency', {
                                  name: launchAcp.capability.entry.dependency.name,
                                  hint: launchAcp.capability.entry.dependency.installHint,
                                })}
                              </span>
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {(() => {
                  const unavailable = dialogYolo.reason === 'acp' ? t('sessions.yoloUnsupportedAcp') : t('sessions.yoloUnsupported');
                  const yoloDescription = !dialogYolo.available ? unavailable : conversation ? t('sessions.modeYoloAcpDesc') : t('sessions.modeYoloDesc');
                  const activeModeHint = !dialogYolo.available
                    ? unavailable
                    : launchMode === 'yolo'
                      ? yoloDescription
                      : t('sessions.modeNormalDesc');
                  const normalTabIndex = launchMode === 'normal' || !dialogYolo.available ? 0 : -1;
                  const yoloTabIndex = launchMode === 'yolo' && dialogYolo.available ? 0 : -1;
                  return (
                    <div className={styles.launchField}>
                      <div className={styles.launchFieldRow}>
                        <span className={styles.controlLabel} aria-hidden="true">{t('sessions.launchModeLabel')}</span>
                        <div
                          className={styles.segmentControl}
                          role="radiogroup"
                          aria-label={t('sessions.launchModeLabel')}
                          onKeyDown={navigateRadioGroup}
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={launchMode === 'normal'}
                            tabIndex={normalTabIndex}
                            data-mode="normal"
                            className={styles.segmentOption}
                            title={t('sessions.modeNormalDesc')}
                            onClick={() => onChooseMode('normal')}
                          >
                            <Icon name="shield" size={13} />
                            <span>{t('sessions.modeNormal')}</span>
                            <span className="sr-only">{t('sessions.modeNormalDesc')}</span>
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={launchMode === 'yolo'}
                            tabIndex={yoloTabIndex}
                            disabled={!dialogYolo.available}
                            title={yoloDescription}
                            data-mode="yolo"
                            data-yolo-route={conversation ? 'acp' : 'terminal'}
                            className={styles.segmentOption}
                            onClick={() => onChooseMode('yolo')}
                          >
                            <Icon name="sparkle" size={13} />
                            <span>{t('sessions.modeYolo')}</span>
                            <span className="sr-only">{yoloDescription}</span>
                          </button>
                        </div>
                      </div>
                      <p className={styles.controlHint}>{activeModeHint}</p>
                    </div>
                  );
                })()}

                {!isRemote && (
                  <div className={styles.launchField} data-place-field="">
                    <div className={styles.launchFieldRow}>
                      <span className={styles.controlLabel} aria-hidden="true">{t('sessions.worktreePlace')}</span>
                      <div
                        className={styles.segmentControl}
                        role="radiogroup"
                        aria-label={t('sessions.worktreePlace')}
                        onKeyDown={navigateRadioGroup}
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={dialogPlace === 'direct'}
                          tabIndex={dialogPlace === 'direct' ? 0 : -1}
                          disabled={resumeLatest}
                          className={styles.segmentOption}
                          title={t('sessions.worktreePlaceDirectDesc')}
                          onClick={() => onChoosePlace('direct')}
                        >
                          <Icon name="folder" size={13} />
                          <span>{t('sessions.worktreePlaceDirect')}</span>
                          <span className="sr-only">{t('sessions.worktreePlaceDirectDesc')}</span>
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={dialogPlace === 'worktree'}
                          tabIndex={dialogPlace === 'worktree' ? 0 : -1}
                          disabled={resumeLatest}
                          className={styles.segmentOption}
                          title={t('sessions.worktreePlaceNewDesc')}
                          onClick={() => onChoosePlace('worktree')}
                        >
                          <Icon name="gitWorktree" size={13} />
                          <span>{t('sessions.worktreePlaceNew')}</span>
                          <span className="sr-only">{t('sessions.worktreePlaceNewDesc')}</span>
                        </button>
                      </div>
                    </div>
                    {resumeLatest ? (
                      <p className={styles.controlHint} data-place-disabled-reason="">
                        {t('sessions.worktreeDisabledByResume')}
                      </p>
                    ) : dialogPlace === 'worktree' && !prepareDirectory ? (
                      <p className={styles.infoNote} role="status">
                        <Icon name="info" size={14} />
                        <span>{t('sessions.worktreeNeedsFolder')}</span>
                      </p>
                    ) : (
                      <p className={styles.controlHint}>
                        {dialogPlace === 'worktree' ? t('sessions.worktreePlaceNewDesc') : t('sessions.worktreePlaceDirectDesc')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </section>

            {worktreeOptions && prepareDirectory && (() => {
              const baseLoading = baseBusy && !basePreview;
              const branchExplicit = !!branchDraft.trim();
              const branchShown = branchDraft.trim() || basePreview?.proposedBranch || t('sessions.worktreeBranchUnknown');
              return (
                <section className={styles.advCard} aria-label={t('sessions.advancedSectionWorktree')}>
                  <header className={styles.advCardHead}>
                    <div className={styles.advCardTitleGroup}>
                      <h3 className={styles.advCardTitle}>{t('sessions.advancedSectionWorktree')}</h3>
                      <p className={styles.advCardDesc}>{t('sessions.worktreePlaceNewDesc')}</p>
                    </div>
                  </header>

                  <div className={styles.worktreeGrid} data-busy={baseBusy || undefined}>
                    {/* Base ref */}
                    <div className={styles.worktreeRow}>
                      <span className={styles.worktreeLabel}>{t('sessions.worktreeBase')}</span>
                      {baseEditing ? (
                        <span className={styles.worktreeEdit}>
                          <input
                            autoFocus
                            className={styles.textInput}
                            value={baseRef}
                            placeholder={t('sessions.worktreeRefPlaceholder')}
                            aria-label={t('sessions.worktreeRef')}
                            spellCheck={false}
                            autoComplete="off"
                            onChange={(event) => onChangeBaseRef(event.target.value)}
                            onBlur={onApplyBaseRef}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') { event.preventDefault(); onApplyBaseRef(); }
                              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancelBaseEdit(); }
                            }}
                          />
                        </span>
                      ) : (
                        <span className={styles.worktreeValue}>
                          <code
                            className={styles.monoCode}
                            data-loading={baseLoading ? '' : undefined}
                            title={basePreview?.reference ?? undefined}
                          >
                            {baseLoading ? t('sessions.worktreeBaseLoading') : basePreview?.available ? basePreview.reference ?? '' : '—'}
                          </code>
                          {basePreview?.available && basePreview.shortCommit && (
                            <code className={styles.monoOid} title={basePreview.commit ?? undefined}>
                              {t('sessions.worktreeBaseOid', { short: basePreview.shortCommit })}
                            </code>
                          )}
                        </span>
                      )}
                      {!baseEditing && (
                        <span className={styles.worktreeAside}>
                          {basePreview?.available && basePreview.remote && (
                            <IconButton
                              size="sm"
                              disabled={baseBusy}
                              icon={<Icon name="refresh" size={13} className={baseBusy ? styles.spinning : undefined} />}
                              aria-label={baseBusy ? t('sessions.worktreeBaseUpdating') : t('sessions.worktreeBaseUpdate')}
                              title={t('sessions.worktreeBaseUpdateHint')}
                              onClick={onUpdateBase}
                            />
                          )}
                          <IconButton
                            size="sm"
                            icon={<Icon name="pencil" size={13} />}
                            aria-label={t('sessions.worktreeBaseEdit')}
                            title={t('sessions.worktreeBaseEdit')}
                            onClick={onEditBase}
                          />
                        </span>
                      )}
                    </div>

                    {basePreview && !basePreview.available && (
                      <p className={styles.inlineAlert} role="alert">
                        <Icon name="alert" size={13} />
                        <span>{basePreview.reason || t('sessions.worktreeBaseUnavailable')}</span>
                      </p>
                    )}
                    {basePreview?.degraded && <p className={styles.fieldHint}>{basePreview.degraded}</p>}
                    {!baseChoice && basePreview?.available && basePreview.kind === 'default' && basePreview.configuredDefault && (
                      <p className={styles.fieldHint}>{t('sessions.worktreeBaseConfigured')}</p>
                    )}
                    {baseStale && <p className={styles.fieldHint} role="status">{t('sessions.worktreeBaseStale')}</p>}
                    {baseError && (
                      <div className={styles.inlineAlertRow} role="alert">
                        <span>{baseError}</span>
                        <span className={styles.inlineAlertActions}>
                          <Button size="sm" disabled={baseBusy} onClick={onUpdateBase}>{t('sessions.worktreeBaseRetry')}</Button>
                          {basePreview && (
                            <Button size="sm" variant="ghost" onClick={onUseCachedBase}>{t('sessions.worktreeBaseUseCache')}</Button>
                          )}
                        </span>
                      </div>
                    )}
                    {!!basePreview?.candidates.length && (
                      <div className={styles.candidateChips} role="group" aria-label={t('sessions.worktreeBaseCandidates')}>
                        {basePreview.candidates.map((candidate) => (
                          <button
                            key={candidate}
                            type="button"
                            className={styles.candidateChip}
                            aria-pressed={baseChoice?.kind === 'reference' && baseChoice.reference === candidate}
                            onClick={() => onSelectBaseCandidate(candidate)}
                          >
                            {candidate}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Branch */}
                    <div className={styles.worktreeRow}>
                      <span className={styles.worktreeLabel}>{t('sessions.worktreeBranchLabel')}</span>
                      {branchEditing ? (
                        <span className={styles.worktreeEdit}>
                          <input
                            autoFocus
                            className={styles.textInput}
                            value={branchDraft}
                            placeholder={basePreview?.proposedBranch || t('sessions.worktreeBranchPlaceholder')}
                            aria-label={t('sessions.worktreeBranch')}
                            spellCheck={false}
                            autoComplete="off"
                            onChange={(event) => onChangeBranchDraft(event.target.value)}
                            onBlur={onFinishBranchEdit}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') { event.preventDefault(); onFinishBranchEdit(); }
                              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancelBranchEdit(); }
                            }}
                          />
                        </span>
                      ) : (
                        <span className={styles.worktreeValue}>
                          <code
                            className={styles.monoCode}
                            data-source={branchExplicit ? 'explicit' : 'proposed'}
                            title={branchExplicit ? t('sessions.worktreeBranchExplicitHint') : t('sessions.worktreeBranchProposedHint')}
                          >
                            {branchShown}
                          </code>
                          <small className={styles.sourceTag}>
                            {branchExplicit
                              ? t('sessions.worktreeBranchSourceExplicit')
                              : dialogTaskLine
                                ? t('sessions.worktreeBranchSourceTask')
                                : t('sessions.worktreeBranchSourceRepo')}
                          </small>
                        </span>
                      )}
                      {!branchEditing && (
                        <span className={styles.worktreeAside}>
                          {branchExplicit && (
                            <IconButton
                              size="sm"
                              icon={<Icon name="refresh" size={13} />}
                              aria-label={t('sessions.worktreeBranchReset')}
                              title={t('sessions.worktreeBranchReset')}
                              onClick={onResetBranch}
                            />
                          )}
                          <IconButton
                            size="sm"
                            icon={<Icon name="pencil" size={13} />}
                            aria-label={t('sessions.worktreeBranchEdit')}
                            title={t('sessions.worktreeBranchEdit')}
                            onClick={onStartBranchEdit}
                          />
                        </span>
                      )}
                    </div>

                    {/* Setup command */}
                    <div className={styles.worktreeRow}>
                      <label className={styles.worktreeLabel} htmlFor="worktree-setup-command">
                        {t('sessions.worktreeStepPrepare')}
                      </label>
                      <span className={styles.worktreeEdit}>
                        <div className={styles.commandInputWrap}>
                          <span className={styles.commandPromptGlyph} aria-hidden="true">$</span>
                          <input
                            id="worktree-setup-command"
                            className={styles.commandInput}
                            value={prepareCommand}
                            placeholder={prepareLoading ? t('sessions.worktreePrepareLoading') : t('sessions.worktreePreparePlaceholder')}
                            aria-label={t('sessions.worktreePrepare')}
                            title={t('sessions.worktreePrepareHint')}
                            spellCheck={false}
                            autoComplete="off"
                            disabled={prepareLoading}
                            onChange={(event) => onChangePrepareCommand(prepareDirectory, event.target.value)}
                          />
                        </div>
                      </span>
                    </div>
                    {prepareError && <p className={styles.inlineAlert} role="alert">{prepareError}</p>}
                  </div>
                </section>
              );
            })()}

            {resumeOption && (
              <section className={styles.advCard} aria-label={t('sessions.advancedSectionResume')}>
                <label className={styles.resumeToggleRow}>
                  <input
                    type="checkbox"
                    checked={resumeLatest}
                    onChange={(event) => onChangeResumeLatest(event.target.checked)}
                  />
                  <span className={styles.resumeToggleCopy}>
                    <strong>{t('sessions.resumeLatest')}</strong>
                    <small>{t('sessions.resumeLatestHint', '跳过新建，直接恢复当前目录最近一次终端会话上下文。')}</small>
                  </span>
                </label>
              </section>
            )}
          </div>
        )}

        {/* TAB 1: Additional Directories */}
        {tab === 'workspace' && acpOptions && (
          <div
            id="adv-panel-workspace"
            role="tabpanel"
            aria-labelledby={availableTabs.length > 1 ? 'adv-tab-workspace' : undefined}
            className={styles.advPane}
          >
            <section className={styles.advCard} aria-label={t('sessions.acpAdditionalDirs')}>
                <header className={styles.advCardHead}>
                  <div className={styles.advCardTitleGroup}>
                    <h3 className={styles.advCardTitle}>{t('sessions.acpAdditionalDirs')}</h3>
                    <p className={styles.advCardDesc}>
                      {t('sessions.acpAdditionalDirsDesc', '授权本次对话额外读写其他目录，例如共享文档库或关联仓库。')}
                    </p>
                  </div>
                  {acpDirectories.length > 0 && (
                    <span className={styles.advCountPill}>{acpDirectories.length}</span>
                  )}
                </header>

                <div className={styles.dirInputRow}>
                  <input
                    id="acp-additional-directory"
                    className={styles.textInput}
                    value={acpDirectoryDraft}
                    placeholder={t('sessions.acpAdditionalDirPlaceholder')}
                    aria-label={t('sessions.acpAdditionalDirs')}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => onChangeAcpDirectoryDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                      event.preventDefault();
                      onAddAcpDirectory(acpDirectoryDraft);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!acpDirectoryDraft.trim()}
                    onClick={() => onAddAcpDirectory(acpDirectoryDraft)}
                  >
                    {t('sessions.acpAdditionalDirAdd')}
                  </Button>
                </div>

                {(!isRemote && (onPickFolder || quickProjectOptions.length > 0)) && (
                  <div className={styles.dirQuickActions}>
                    {onPickFolder && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pickingFolder}
                        icon={<Icon name="folder" size={13} />}
                        onClick={() => void handleBrowseFolder()}
                      >
                        {t('sessions.acpBrowseFolder', '浏览本地文件夹')}
                      </Button>
                    )}
                    {quickProjectOptions.length > 0 && (
                      <FilterSelect
                        className={styles.dirProjectSelect}
                        label={t('sessions.acpQuickPickProject', '从已有项目快选')}
                        placeholder={t('sessions.acpQuickPickProject', '从已有项目快选…')}
                        value=""
                        options={quickProjectOptions}
                        searchable
                        triggerDetail={false}
                        onChange={(picked) => {
                          if (picked) onAddAcpDirectory(picked);
                        }}
                      />
                    )}
                  </div>
                )}

                {folderPickError && (
                  <p className={styles.inlineAlert} role="alert">
                    <Icon name="alert" size={13} />
                    <span>{folderPickError}</span>
                  </p>
                )}

                {acpDirectories.length > 0 ? (
                  <ul className={styles.dirList} aria-label={t('sessions.acpAdditionalDirs')}>
                    {acpDirectories.map((directory) => {
                      const shown = displayPath(directory);
                      return (
                        <li key={directory} className={styles.dirItem}>
                          <span className={styles.dirGlyph} aria-hidden="true">
                            <Icon name="folder" size={14} />
                          </span>
                          <span className={styles.dirCopy}>
                            <strong>{folderBasename(shown)}</strong>
                            <small title={shown}>{shortPath(shown)}</small>
                          </span>
                          <IconButton
                            size="sm"
                            icon={<Icon name="close" size={12} />}
                            aria-label={t('sessions.acpRemoveEntry', { name: directory })}
                            title={t('sessions.acpRemoveEntry', { name: directory })}
                            onClick={() => onRemoveAcpDirectory(directory)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className={styles.emptyNote}>
                    {t('sessions.acpAdditionalDirsEmpty', '尚未添加附加目录，默认仅访问主工作区。')}
                  </p>
                )}
              </section>
          </div>
        )}

        {/* TAB 2: System Prompt */}
        {tab === 'prompt' && acpOptions && (
          <div
            id="adv-panel-prompt"
            role="tabpanel"
            aria-labelledby={availableTabs.length > 1 ? 'adv-tab-prompt' : undefined}
            className={styles.advPane}
          >
            <section className={styles.advCard} aria-label={t('sessions.acpSystemPrompt')}>
              <header className={styles.advCardHead}>
                <div className={styles.advCardTitleGroup}>
                  <h3 className={styles.advCardTitle}>{t('sessions.acpSystemPrompt')}</h3>
                  <p className={styles.advCardDesc}>{t('sessions.acpSystemPromptHint')}</p>
                </div>
              </header>

              {/* Segmented append/override switch */}
              <div className={styles.promptModeBar}>
                <span className={styles.promptModeLabel}>{t('sessions.acpSystemPromptMode')}</span>
                <div
                  className={styles.segmentControl}
                  role="radiogroup"
                  aria-label={t('sessions.acpSystemPromptMode')}
                  data-acp-prompt-mode={acpPromptMode}
                  onKeyDown={navigateRadioGroup}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={acpPromptMode === 'append'}
                    tabIndex={acpPromptMode === 'append' ? 0 : -1}
                    data-acp-prompt-mode-option="append"
                    className={styles.segmentOption}
                    onClick={() => onChangeAcpPromptMode('append')}
                  >
                    <span>{t('sessions.acpSystemPromptAppend')}</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={acpPromptMode === 'override'}
                    tabIndex={acpPromptMode === 'override' ? 0 : -1}
                    data-acp-prompt-mode-option="override"
                    className={styles.segmentOption}
                    onClick={() => onChangeAcpPromptMode('override')}
                  >
                    <span>{t('sessions.acpSystemPromptOverride')}</span>
                  </button>
                </div>
              </div>

              <div className={styles.promptEditorShell}>
                <div className={styles.promptEditorToolbar}>
                  <span className={styles.promptCharCount}>
                    {t('sessions.acpPromptCharCount', {
                      count: acpPrompt.length,
                      defaultValue: `${acpPrompt.length} 字符`,
                    })}
                  </span>
                  <div className={styles.promptEditorTools}>
                    <PromptPicker
                      compact
                      active={active}
                      context={promptContext}
                      sourceKey={`sys:${promptSourceKey}`}
                      workspaces={businessWorkspaces}
                      triggerClassName={styles.promptPickerBtn}
                      triggerLabel={t('sessions.acpInsertPromptTemplate', '插入提示词模板')}
                      triggerTitle={t('sessions.acpInsertPromptTemplateHint', '从栖点资料库选择并插入到系统提示')}
                      onPick={(doc) => onChangeAcpPrompt(acpPrompt ? `${acpPrompt}\n\n${doc.body}` : doc.body)}
                    />
                    {acpPrompt && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onChangeAcpPrompt('')}
                      >
                        {t('sessions.acpClearPrompt', '清空')}
                      </Button>
                    )}
                  </div>
                </div>
                <textarea
                  id="acp-system-prompt"
                  rows={7}
                  className={styles.promptTextarea}
                  value={acpPrompt}
                  placeholder={t('sessions.acpSystemPromptPlaceholder')}
                  aria-label={t('sessions.acpSystemPrompt')}
                  onChange={(event) => onChangeAcpPrompt(event.target.value)}
                />
              </div>
            </section>
          </div>
        )}

        {/* TAB 3: MCP Servers */}
        {tab === 'mcp' && acpOptions && (
          <div
            id="adv-panel-mcp"
            role="tabpanel"
            aria-labelledby={availableTabs.length > 1 ? 'adv-tab-mcp' : undefined}
            className={styles.advPane}
          >
            {/* Security Boundary Notice */}
            <div className={styles.securityCallout} data-acp-mcp-credentials="" role="note">
              <Icon name="shield" size={14} />
              <span>{t('sessions.acpMcpCredentialsHint')}</span>
            </div>

            {/* Managed MCP Library Quick Import */}
            <section className={styles.advCard} aria-label={t('sessions.acpMcpLibraryTitle', '从 MCP 资料库引入')}>
              <div className={styles.libraryHeader}>
                <button
                  type="button"
                  className={styles.libraryToggle}
                  aria-expanded={libraryOpen}
                  onClick={() => setLibraryOpen((value) => !value)}
                >
                  <Icon name="library" size={14} />
                  <span className={styles.libraryToggleTitle}>
                    {t('sessions.acpMcpLibraryTitle', '从 MCP 资料库一键引入')}
                  </span>
                  {libraryLoaded && (
                    <span className={styles.advCountPill}>{libraryItems.length}</span>
                  )}
                  <Icon name="chevronDown" size={13} className={styles.libraryChevron} />
                </button>
              </div>

              {libraryOpen && (
                <div className={styles.libraryBody}>
                  {libraryItems.length > 4 && (
                    <div className={styles.librarySearchWrap}>
                      <Icon name="search" size={13} />
                      <input
                        className={styles.librarySearchInput}
                        value={librarySearch}
                        placeholder={t('sessions.acpMcpLibrarySearch', '搜索已托管的 MCP 服务器…')}
                        aria-label={t('sessions.acpMcpLibrarySearch', '搜索已托管的 MCP 服务器')}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(event) => setLibrarySearch(event.target.value)}
                      />
                    </div>
                  )}

                  {libraryLoading ? (
                    <p className={styles.emptyNote} role="status">{t('sessions.acpMcpLibraryLoading', '正在读取 MCP 资料库…')}</p>
                  ) : libraryError ? (
                    <div className={styles.inlineAlertRow} role="alert">
                      <span>{libraryError}</span>
                      <Button size="sm" variant="ghost" onClick={() => void fetchLibrary()}>
                        {t('sessions.worktreeBaseRetry')}
                      </Button>
                    </div>
                  ) : filteredLibraryItems.length === 0 ? (
                    <p className={styles.emptyNote}>
                      {libraryItems.length === 0
                        ? t('sessions.acpMcpLibraryEmpty', '资料库暂无可引入的托管 MCP 服务。')
                        : t('sessions.acpMcpLibraryNoMatch', '未找到匹配的 MCP 服务。')}
                    </p>
                  ) : (
                    <ul className={styles.libraryList}>
                      {filteredLibraryItems.map((item) => {
                        const added = activeServerNames.has(item.name.trim().toLowerCase());
                        const hasSecrets = mcpDefinitionHasCredentials(item);
                        const detail = item.transport === 'stdio'
                          ? [item.command, ...(item.args ?? [])].filter(Boolean).join(' ')
                          : item.url;
                        return (
                          <li key={item.id} className={styles.libraryItem} data-added={added || undefined}>
                            <div className={styles.libraryItemCopy}>
                              <div className={styles.libraryItemTop}>
                                <strong>{item.name}</strong>
                                <span className={styles.transportBadge}>{item.transport}</span>
                                {hasSecrets && (
                                  <span
                                    className={styles.secretBoundaryBadge}
                                    title={t('sessions.acpMcpLibrarySecretOmittedHint', '出于安全边界，环境变量与请求头不会自动带入会话配置。')}
                                  >
                                    <Icon name="lock" size={10} />
                                    <span>{t('sessions.acpMcpLibrarySecretOmitted', '不含凭据')}</span>
                                  </span>
                                )}
                              </div>
                              {detail && <code className={styles.libraryItemDetail} title={detail}>{detail}</code>}
                            </div>
                            <Button
                              size="sm"
                              variant={added ? 'secondary' : 'ghost'}
                              icon={<Icon name={added ? 'check' : 'plus'} size={12} />}
                              onClick={() => toggleLibraryMcp(item)}
                            >
                              {added ? t('sessions.acpMcpAdded', '已加入') : t('sessions.acpMcpAddFromLibrary', '加入')}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </section>

            {/* Card-based MCP Server Editor */}
            <section className={styles.advCard} aria-label={t('sessions.acpMcpServers')}>
              <header className={styles.advCardHead}>
                <div className={styles.advCardTitleGroup}>
                  <h3 className={styles.advCardTitle}>
                    {t('sessions.acpMcpServers')}
                    {acpServers.length > 0 && <span className={styles.advCountPill}>{acpServers.length}</span>}
                  </h3>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Icon name="plus" size={12} />}
                  onClick={() => onAddAcpServer({ name: '', transport: 'stdio', command: '', args: '', url: '' })}
                >
                  {t('sessions.acpMcpAdd')}
                </Button>
              </header>

              {acpServers.length === 0 ? (
                <div className={styles.mcpEmptyCard}>
                  <Icon name="plug" size={18} />
                  <p>{t('sessions.acpMcpEmptyHint', '暂无附加 MCP 服务。可从上方资料库一键引入，或手动添加自定义服务。')}</p>
                </div>
              ) : (
                <div className={styles.mcpCardList}>
                  {acpServers.map((server, index) => {
                    const issues = validateServerDraft(server, acpProtocol);
                    const hasError = issues.some((issue) => issue.severity === 'error');
                    return (
                      <article
                        key={index}
                        className={styles.mcpCard}
                        data-acp-server={index}
                        data-invalid={hasError || undefined}
                      >
                        <div className={styles.mcpCardTop}>
                          <input
                            className={styles.mcpNameInput}
                            aria-label={t('sessions.acpMcpName')}
                            value={server.name}
                            placeholder={t('sessions.acpMcpName')}
                            spellCheck={false}
                            autoComplete="off"
                            onChange={(event) => onUpdateAcpServer(index, { name: event.target.value })}
                          />
                          <div
                            className={styles.mcpTransportSwitch}
                            role="radiogroup"
                            aria-label={t('sessions.acpMcpTransport')}
                            onKeyDown={navigateRadioGroup}
                          >
                            {TRANSPORTS.map((transport) => (
                              <button
                                key={transport}
                                type="button"
                                role="radio"
                                aria-checked={server.transport === transport}
                                tabIndex={server.transport === transport ? 0 : -1}
                                className={styles.mcpTransportOption}
                                onClick={() => onUpdateAcpServer(index, { transport })}
                              >
                                {transport === 'stdio'
                                  ? t('sessions.acpMcpStdio')
                                  : transport === 'http'
                                    ? t('sessions.acpMcpHttp')
                                    : t('sessions.acpMcpSse')}
                              </button>
                            ))}
                          </div>
                          <div className={styles.mcpCardActions}>
                            <IconButton
                              size="sm"
                              icon={<Icon name="copy" size={12} />}
                              aria-label={t('sessions.acpMcpDuplicate', '复制服务')}
                              title={t('sessions.acpMcpDuplicate', '复制服务')}
                              onClick={() => duplicateServer(index)}
                            />
                            <IconButton
                              size="sm"
                              icon={<Icon name="trash" size={12} />}
                              aria-label={t('sessions.acpRemoveEntry', { name: server.name || t('sessions.acpMcpServers') })}
                              title={t('sessions.acpRemoveEntry', { name: server.name || t('sessions.acpMcpServers') })}
                              onClick={() => onRemoveAcpServer(index)}
                            />
                          </div>
                        </div>

                        {server.transport === 'stdio' ? (
                          <div className={styles.mcpFieldsGrid}>
                            <input
                              className={styles.textInput}
                              aria-label={t('sessions.acpMcpCommand')}
                              value={server.command}
                              placeholder={t('sessions.acpMcpCommand')}
                              spellCheck={false}
                              autoComplete="off"
                              onChange={(event) => onUpdateAcpServer(index, { command: event.target.value })}
                            />
                            <input
                              className={styles.textInput}
                              aria-label={t('sessions.acpMcpArgs')}
                              value={server.args}
                              placeholder={t('sessions.acpMcpArgs')}
                              spellCheck={false}
                              autoComplete="off"
                              onChange={(event) => onUpdateAcpServer(index, { args: event.target.value })}
                            />
                          </div>
                        ) : (
                          <div className={styles.mcpUrlWrap}>
                            <input
                              className={styles.textInput}
                              aria-label={t('sessions.acpMcpUrl')}
                              value={server.url}
                              placeholder={t('sessions.acpMcpUrl')}
                              spellCheck={false}
                              autoComplete="off"
                              onChange={(event) => onUpdateAcpServer(index, { url: event.target.value })}
                            />
                          </div>
                        )}

                        {server.transport === 'sse' && (
                          <p className={styles.mcpWarningNote}>{t('sessions.acpMcpSseHint')}</p>
                        )}

                        {issues.filter((issue) => issue.code !== 'sse_in_v2').length > 0 && (
                          <div className={styles.mcpValidationList} role="status">
                            {issues
                              .filter((issue) => issue.code !== 'sse_in_v2')
                              .map((issue) => (
                                <span key={issue.code} className={styles.mcpValidationItem}>
                                  <Icon name="alert" size={11} />
                                  <span>
                                    {issue.code === 'name_missing'
                                      ? t('sessions.acpMcpValidateName', '请填写服务名称（留空的服务启动时会被忽略）')
                                      : issue.code === 'command_missing'
                                        ? t('sessions.acpMcpValidateCommand', 'stdio 传输需要指定可执行程序')
                                        : issue.code === 'url_missing'
                                          ? t('sessions.acpMcpValidateUrl', '请填写服务端点 URL')
                                          : t('sessions.acpMcpValidateUrlFormat', 'URL 需以 http:// 或 https:// 开头')}
                                  </span>
                                </span>
                              ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 4: Protocol & Endpoint */}
        {tab === 'protocol' && (acpOptions || endpointOption) && (
          <div
            id="adv-panel-protocol"
            role="tabpanel"
            aria-labelledby={availableTabs.length > 1 ? 'adv-tab-protocol' : undefined}
            className={styles.advPane}
          >
            {acpOptions && (
              <section className={styles.advCard} aria-label={t('sessions.acpProtocolLabel')}>
                <header className={styles.advCardHead}>
                  <div className={styles.advCardTitleGroup}>
                    <h3 className={styles.advCardTitle}>{t('sessions.acpProtocolLabel')}</h3>
                  </div>
                </header>

                <div
                  className={styles.choiceCardGrid}
                  role="radiogroup"
                  aria-label={t('sessions.acpProtocolLabel')}
                  onKeyDown={navigateRadioGroup}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={acpProtocol === 'v1'}
                    tabIndex={acpProtocol === 'v1' ? 0 : -1}
                    data-acp-protocol="v1"
                    className={styles.choiceCard}
                    onClick={() => onChangeAcpProtocol('v1')}
                  >
                    <span className={styles.choiceCardTop}>
                      <strong>{t('sessions.acpProtocolV1')}</strong>
                      <span className={styles.choiceBadge}>{t('sessions.acpProtocolStableBadge', '稳定')}</span>
                    </span>
                    <small>{t('sessions.acpProtocolV1Hint')}</small>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={acpProtocol === 'auto'}
                    tabIndex={acpProtocol === 'auto' ? 0 : -1}
                    data-acp-protocol="auto"
                    className={styles.choiceCard}
                    onClick={() => onChangeAcpProtocol('auto')}
                  >
                    <span className={styles.choiceCardTop}>
                      <strong>{t('sessions.acpProtocolAuto')}</strong>
                      <span className={styles.choiceBadge} data-tone="accent">Preview</span>
                    </span>
                    <small>{t('sessions.acpProtocolAutoHint')}</small>
                  </button>
                </div>

                <p className={styles.fieldHint} data-acp-protocol-hint="">
                  {acpProtocol === 'auto' ? t('sessions.acpProtocolAutoHint') : t('sessions.acpProtocolV1Hint')}
                </p>
              </section>
            )}

            {endpointOption && (
              <section className={styles.advCard} data-endpoint-source="" aria-label={t('sessions.advancedSectionEndpoint')}>
                <header className={styles.advCardHead}>
                  <div className={styles.advCardTitleGroup}>
                    <h3 className={styles.advCardTitle}>{t('sessions.acpSourceLabel')}</h3>
                    <p className={styles.advCardDesc}>{t('sessions.acpSourceHint')}</p>
                  </div>
                </header>

                <div
                  className={styles.endpointCardList}
                  role="radiogroup"
                  aria-label={t('sessions.acpSourceLabel')}
                  onKeyDown={navigateRadioGroup}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!endpointId}
                    tabIndex={!endpointId || !activeEndpoint ? 0 : -1}
                    data-endpoint-option="local"
                    className={styles.endpointCard}
                    onClick={() => onChangeEndpointId('')}
                  >
                    <span className={styles.endpointCardIcon} aria-hidden="true">
                      <Icon name="terminal" size={15} />
                    </span>
                    <span className={styles.endpointCardBody}>
                      <strong>{t('sessions.acpSourceLocal')}</strong>
                      <small>{t('sessions.acpSourceLocalDesc', '使用左侧所选 CLI 工具与工作目录启动。')}</small>
                    </span>
                    <span className={styles.endpointCardCheck} aria-hidden="true">
                      {!endpointId && <Icon name="check" size={14} />}
                    </span>
                  </button>

                  {endpointRows.map((endpoint) => {
                    const selected = endpointId === endpoint.id;
                    return (
                      <button
                        key={endpoint.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        data-endpoint-option={endpoint.id}
                        className={styles.endpointCard}
                        onClick={() => onChangeEndpointId(endpoint.id)}
                      >
                        <span className={styles.endpointCardIcon} aria-hidden="true">
                          <Icon name="plug" size={15} />
                        </span>
                        <span className={styles.endpointCardBody}>
                          <span className={styles.endpointCardHead}>
                            <strong>{endpoint.name}</strong>
                            <span className={styles.transportBadge}>
                              {endpoint.kind === 'websocket' ? 'WS' : 'HTTP'}
                            </span>
                            <span
                              className={styles.securityBadge}
                              data-secure={endpoint.secure ? 'true' : 'false'}
                            >
                              <Icon name={endpoint.secure ? 'lock' : 'shield'} size={10} />
                              <span>
                                {t(endpoint.secure ? 'settings.acpEndpoints.secure' : 'settings.acpEndpoints.loopbackOnly')}
                              </span>
                            </span>
                            {endpoint.auth === 'bearer' && (
                              <span className={styles.authBadge}>Bearer</span>
                            )}
                          </span>
                          <code className={styles.endpointHost}>{endpoint.host}</code>
                        </span>
                        <span className={styles.endpointCardCheck} aria-hidden="true">
                          {selected && <Icon name="check" size={14} />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <p className={styles.fieldHint} data-endpoint-source-hint="">
                  {activeEndpoint
                    ? `${activeEndpoint.kind === 'websocket' ? t('sessions.acpTransportKind_websocket') : t('sessions.acpTransportKind_http')} · ${activeEndpoint.host} · ${t(activeEndpoint.secure ? 'settings.acpEndpoints.secure' : 'settings.acpEndpoints.loopbackOnly')}`
                    : endpointId
                      ? t('sessions.acpEndpointLaunchFailed')
                      : t('sessions.acpSourceHint')}
                </p>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
