import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayPath } from '@cliora/lib/paths';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  buildRemoteHostLookup,
  extractDirectoryBasename,
  formatCompactCount,
  formatCompactPath,
  formatCompactTokens,
  formatRemoteHostChipLabel,
  formatShortSessionId,
  formatToolDisplayName,
  normalizeHistoryRole,
  resolveSessionRemoteHost,
  validateImageAttachment,
  type CapabilitySet,
} from '../models/companionModels';
import {
  buildBasicCompatLaunchRequest,
  buildNewSessionRequest,
  buildResumeSessionRequest,
  computeParentDirectory,
  evaluateLaunchReadiness,
  extractTargetProjects,
  extractWorkspaceRepos,
  filterResumeHistory,
  findToolConfigCatalog,
  hasExtendedLaunchFields,
  isRemoteHistorySession,
  loadLauncherMru,
  mergeAcpConfigCatalogs,
  mergeHistorySessions,
  normalizeCatalogAdapters,
  resolveInitialLauncherContext,
  resolvePreferredToolForProject,
  resolveRemoteTargetIdForHistory,
  saveLauncherMru,
  stripWindowsVerbatimPrefix,
  supportsResumeFollowUpPrompt,
  updatePreLaunchSetting,
  type LauncherLocationKind,
  type NormalizedCatalogAdapter,
  type NormalizedWorkspaceRepo,
} from '../models/launcherModels';
import type {
  AcpInitialSettingSelector,
  AcpProtocolPreference,
  ConnectionState,
  DirectoryListingPayload,
  HistoryDetail,
  HistorySession,
  LaunchCatalogPayload,
  LaunchResult,
  RemoteAcpAttachment,
  RemoteAcpConfigCatalogEntry,
  RemoteAcpInitialSetting,
  RemoteLaunchInteraction,
  RemoteLaunchMode,
  RemoteLaunchRequest,
  RemoteSessionIndexEntry,
  RemoteWorktreeBase,
  WorkbenchWorktree,
  WorktreeBasePreview,
} from '../types/companion';
import {
  IconAlertTriangle,
  IconBookOpen,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconDesktop,
  IconHardDrive,
  IconImage,
  IconLayers,
  IconLock,
  IconMessage,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSparkles,
  IconTerminal,
  IconX,
} from './Icons';
import { MobileSheet } from './MobileSheet';
import { PromptPickerSheet } from './PromptPickerSheet';

type DraftLaunchImage = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

type ActivePicker =
  | null
  | { kind: 'host' }
  | { kind: 'location' }
  | { kind: 'tool' }
  | { kind: 'worktree' }
  | { kind: 'preset' }
  | { kind: 'config'; selector: AcpInitialSettingSelector };

export type SessionLauncherProps = {
  variant: 'canvas' | 'sheet';
  hostId: string | null;
  hostName: string | null;
  capabilities: CapabilitySet;
  connectionState: ConnectionState;
  connectionReason?: string | null;
  catalog: LaunchCatalogPayload | null;
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<LaunchCatalogPayload | null>;
  observedConfigCatalog: RemoteAcpConfigCatalogEntry[];
  recentHistory: HistorySession[];
  unattachedRemoteSessions: RemoteSessionIndexEntry[];
  attachingId: string | null;
  initialMode?: 'new' | 'resume';
  initialResumeSession?: HistorySession | null;
  canReturnToSession?: boolean;
  onBackToSession?: () => void;
  onClose?: () => void;
  onOpenQuickSwitcher?: () => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onLaunched: (result: LaunchResult, interaction: RemoteLaunchInteraction) => void;
};

function isImeComposing(event: KeyboardEvent | React.KeyboardEvent, composing = false): boolean {
  if (composing) return true;
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return Boolean(native.isComposing || (native as { keyCode?: number }).keyCode === 229);
}

function worktreeBaseKey(base: RemoteWorktreeBase): string {
  if (base.kind === 'default') return 'default';
  if (base.kind === 'head') return 'head';
  return `ref:${base.reference}`;
}

export function SessionLauncher({
  variant,
  hostId,
  hostName,
  capabilities,
  connectionState,
  connectionReason,
  catalog: externalCatalog,
  catalogLoading = false,
  onRefreshCatalog,
  observedConfigCatalog,
  recentHistory,
  unattachedRemoteSessions,
  attachingId,
  initialMode = 'new',
  initialResumeSession = null,
  canReturnToSession = false,
  onBackToSession,
  onClose,
  onOpenQuickSwitcher,
  onAttachRemote,
  onLaunched,
}: SessionLauncherProps) {
  const { t, formatTimestamp } = useMobileI18n();

  const [localCatalog, setLocalCatalog] = useState<LaunchCatalogPayload | null>(externalCatalog);
  const [fetchingCatalog, setFetchingCatalog] = useState(false);
  const effectiveCatalog = externalCatalog ?? localCatalog;

  // Primary launcher mode
  const [launchMode, setLaunchMode] = useState<'new' | 'resume'>(() =>
    initialResumeSession ? 'resume' : initialMode,
  );

  // New-session context & prompt state (preserved across offline/readonly/errors!)
  const [targetId, setTargetId] = useState<string>('local');
  const [locationKind, setLocationKind] = useState<LauncherLocationKind>('project');
  const [projectId, setProjectId] = useState<string>('');
  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [repositoryId, setRepositoryId] = useState<string>('');
  const [customDirectory, setCustomDirectory] = useState<string>('');
  const [customDirIsGitRepo, setCustomDirIsGitRepo] = useState<boolean>(false);

  const [toolId, setToolId] = useState<string>('');
  const [interaction, setInteraction] = useState<RemoteLaunchInteraction>('acp');
  const [presetId, setPresetId] = useState<string>('');
  const [permMode, setPermMode] = useState<RemoteLaunchMode>('normal');
  const [acpInitialSettings, setAcpInitialSettings] = useState<RemoteAcpInitialSetting[]>([]);

  // Git worktree selection
  const [worktreeChoice, setWorktreeChoice] = useState<'current' | 'existing' | 'create'>('current');
  const [existingWorktreePath, setExistingWorktreePath] = useState<string>('');
  const [worktreeBase, setWorktreeBase] = useState<RemoteWorktreeBase>({ kind: 'default' });
  const [worktreeCustomRef, setWorktreeCustomRef] = useState<string>('');
  const [worktreeBranch, setWorktreeBranch] = useState<string>('');
  const [worktreePreview, setWorktreePreview] = useState<WorktreeBasePreview | null>(null);
  const [worktreePreviewLoading, setWorktreePreviewLoading] = useState(false);
  const [worktreePreviewError, setWorktreePreviewError] = useState<string | null>(null);
  const [worktreeUnsupportedHost, setWorktreeUnsupportedHost] = useState(false);

  // Composer prompt & attachments
  const [initialPrompt, setInitialPrompt] = useState('');
  const [draftImages, setDraftImages] = useState<DraftLaunchImage[]>([]);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [promptPickerOpen, setPromptPickerOpen] = useState(false);

  // Sub-picker sheets & search
  const [activePicker, setActivePicker] = useState<ActivePicker>(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const [locationTab, setLocationTab] = useState<'projects' | 'workspaces' | 'custom'>('projects');

  // Custom directory browser state
  const [dirInput, setDirInput] = useState('');
  const [dirListing, setDirListing] = useState<DirectoryListingPayload | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [dirUnsupportedHost, setDirUnsupportedHost] = useState(false);

  // Unified resume state
  const [resumeQuery, setResumeQuery] = useState('');
  const [resumeToolFilter, setResumeToolFilter] = useState('all');
  const [knownHistoryTools, setKnownHistoryTools] = useState<string[]>([]);
  const [remoteHistoryItems, setRemoteHistoryItems] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedResume, setSelectedResume] = useState<HistorySession | null>(initialResumeSession);
  const [resumeInteraction, setResumeInteraction] = useState<RemoteLaunchInteraction>('acp');
  const [resumePresetId, setResumePresetId] = useState<string>('');
  const [resumePermMode, setResumePermMode] = useState<RemoteLaunchMode>('normal');
  const [resumeFollowUp, setResumeFollowUp] = useState('');
  const [historyDetail, setHistoryDetail] = useState<HistoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Submission & error state
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [compatFallbackReq, setCompatFallbackReq] = useState<RemoteLaunchRequest | null>(null);

  const initializedHostRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const dirRequestSeqRef = useRef(0);
  const dirAutoBrowseKeyRef = useRef<string | null>(null);

  // Keep local catalog mirror synced with parent catalog
  useEffect(() => {
    if (externalCatalog) {
      setLocalCatalog(externalCatalog);
    }
  }, [externalCatalog]);

  // Proactively fetch launch catalog when missing and connected
  useEffect(() => {
    if (effectiveCatalog || !capabilities.isConnected) return;
    let cancelled = false;
    setFetchingCatalog(true);
    const fetcher = onRefreshCatalog ? onRefreshCatalog() : remoteRpc.launchCatalog();
    fetcher
      .then((data) => {
        if (!cancelled && data) setLocalCatalog(data);
      })
      .catch((err) => {
        if (!cancelled) setSubmitError(normalizeCommandError(err).message);
      })
      .finally(() => {
        if (!cancelled) setFetchingCatalog(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveCatalog, capabilities.isConnected, onRefreshCatalog]);

  // Initialize context once per host when catalog becomes available (MRU-backed)
  useEffect(() => {
    if (!effectiveCatalog) return;
    const hostKey = hostId || 'default';
    if (initializedHostRef.current === hostKey) return;
    initializedHostRef.current = hostKey;

    const mru = loadLauncherMru(hostId);
    const resolved = resolveInitialLauncherContext(effectiveCatalog, mru);
    setTargetId(resolved.targetId);
    setLocationKind(resolved.locationKind);
    setProjectId(resolved.projectId);
    setWorkspaceId(resolved.workspaceId);
    setRepositoryId(resolved.repositoryId);
    setCustomDirectory(resolved.customDirectory);
    setToolId(resolved.toolId);
    setInteraction(resolved.interaction);
    setPresetId(resolved.presetId);
    setWorktreeChoice('current');
    setExistingWorktreePath('');
    setWorktreeBranch('');
    setWorktreeBase({ kind: 'default' });
    setAcpInitialSettings([]);
  }, [effectiveCatalog, hostId]);

  const effectiveCatalogRef = useRef(effectiveCatalog);
  effectiveCatalogRef.current = effectiveCatalog;

  // Sync deep-linked resume target (e.g. OverviewView -> History Detail -> Resume Session)
  useEffect(() => {
    if (initialResumeSession) {
      const targetAdapter = normalizeCatalogAdapters(effectiveCatalogRef.current?.adapters).find(
        (a) => a.id === initialResumeSession.toolId,
      );
      setLaunchMode('resume');
      setSelectedResume(initialResumeSession);
      setResumeInteraction(targetAdapter?.acpSupported === false ? 'terminal' : 'acp');
      setSubmitError(null);
      setCompatFallbackReq(null);
    } else if (initialMode === 'resume') {
      setLaunchMode('resume');
    } else if (initialMode === 'new') {
      setLaunchMode('new');
    }
  }, [initialResumeSession, initialMode]);

  // Canvas Escape shortcut to return to active session when no sub-sheet or detail modal is open
  useEffect(() => {
    if (variant !== 'canvas' || !canReturnToSession || !onBackToSession) return;
    if (activePicker !== null || promptPickerOpen || historyDetail !== null || detailLoading) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event, composingRef.current)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onBackToSession();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [variant, canReturnToSession, onBackToSession, activePicker, promptPickerOpen, historyDetail, detailLoading]);

  // Proactively fetch history list in Resume view or Web Canvas mode (R7)
  useEffect(() => {
    if (!capabilities.isConnected) return;
    const shouldFetch = launchMode === 'resume' || variant === 'canvas';
    if (!shouldFetch) return;

    let cancelled = false;
    const delayMs = resumeQuery.trim() ? 180 : 0;
    const timer = window.setTimeout(() => {
      setHistoryLoading(true);
      remoteRpc
        .overviewHistoryList({
          query: resumeQuery.trim() || null,
          toolId: resumeToolFilter === 'all' ? null : resumeToolFilter,
          limit: 40,
          offset: 0,
        })
        .then((res) => {
          if (!cancelled) {
            setRemoteHistoryItems(res.items ?? []);
          }
        })
        .catch(() => {
          // Keep cached / previously fetched items gracefully
        })
        .finally(() => {
          if (!cancelled) setHistoryLoading(false);
        });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [capabilities.isConnected, launchMode, variant, resumeQuery, resumeToolFilter]);

  // Normalized catalog collections
  const adapters = useMemo(
    () => normalizeCatalogAdapters(effectiveCatalog?.adapters),
    [effectiveCatalog?.adapters],
  );
  const selectedAdapter = useMemo<NormalizedCatalogAdapter | null>(
    () => adapters.find((a) => a.id === toolId) ?? null,
    [adapters, toolId],
  );
  const remoteTargets = useMemo(
    () => (effectiveCatalog?.remote_targets ?? []).filter((rt) => rt.enabled !== false),
    [effectiveCatalog?.remote_targets],
  );
  const targetProjects = useMemo(
    () => extractTargetProjects(effectiveCatalog, targetId),
    [effectiveCatalog, targetId],
  );
  const targetWorkspaceRepos = useMemo(
    () => extractWorkspaceRepos(effectiveCatalog?.workspaces, targetId),
    [effectiveCatalog?.workspaces, targetId],
  );
  const selectedProject = useMemo(
    () => (locationKind === 'project' ? targetProjects.find((p) => p.id === projectId) ?? null : null),
    [locationKind, targetProjects, projectId],
  );
  const selectedWorkspaceRepo = useMemo<NormalizedWorkspaceRepo | null>(
    () =>
      locationKind === 'workspace'
        ? targetWorkspaceRepos.find(
            (r) => r.workspaceId === workspaceId && r.repositoryId === repositoryId,
          ) ?? null
        : null,
    [locationKind, targetWorkspaceRepos, workspaceId, repositoryId],
  );

  // Resolved directory & Git worktree eligibility
  const resolvedDirectory = useMemo(() => {
    const raw =
      locationKind === 'project'
        ? selectedProject?.path?.trim() || ''
        : locationKind === 'workspace'
          ? selectedWorkspaceRepo?.directory?.trim() || ''
          : customDirectory.trim();
    return raw ? displayPath(stripWindowsVerbatimPrefix(raw)) : '';
  }, [locationKind, selectedProject, selectedWorkspaceRepo, customDirectory]);

  const availableWorktrees = useMemo<WorkbenchWorktree[]>(() => {
    if (targetId !== 'local') return [];
    if (locationKind === 'project') return selectedProject?.worktrees ?? [];
    if (locationKind === 'workspace') return selectedWorkspaceRepo?.worktrees ?? [];
    return [];
  }, [targetId, locationKind, selectedProject, selectedWorkspaceRepo]);

  const isGitRepo = useMemo(() => {
    if (targetId !== 'local') return false;
    if (locationKind === 'project') {
      return Boolean(
        selectedProject &&
          !selectedProject.worktreeError &&
          Array.isArray(selectedProject.worktrees) &&
          selectedProject.worktrees.length > 0,
      );
    }
    if (locationKind === 'workspace') {
      return Boolean(selectedWorkspaceRepo && selectedWorkspaceRepo.worktrees.length > 0);
    }
    return customDirIsGitRepo;
  }, [targetId, locationKind, selectedProject, selectedWorkspaceRepo, customDirIsGitRepo]);

  const hasLocation = Boolean(
    resolvedDirectory ||
      (locationKind === 'project' && selectedProject) ||
      (locationKind === 'workspace' && selectedWorkspaceRepo),
  );

  // Merged ACP Config Catalog (desktop SQLite + live mobile-observed) (R6)
  const mergedConfigCatalog = useMemo(
    () => mergeAcpConfigCatalogs(effectiveCatalog?.acp_config_catalog, observedConfigCatalog),
    [effectiveCatalog?.acp_config_catalog, observedConfigCatalog],
  );

  const selectedPreset = useMemo(
    () => (effectiveCatalog?.presets ?? []).find((p) => p.id === presetId) ?? null,
    [effectiveCatalog?.presets, presetId],
  );
  const activeProtocol: AcpProtocolPreference =
    selectedPreset?.protocol === 'auto' ? 'auto' : 'v1';

  const toolConfigCatalog = useMemo(
    () => findToolConfigCatalog(mergedConfigCatalog, toolId, activeProtocol),
    [mergedConfigCatalog, toolId, activeProtocol],
  );

  // Clear incompatible worktree choice when switching to non-git or remote target
  useEffect(() => {
    if (!isGitRepo && worktreeChoice !== 'current') {
      setWorktreeChoice('current');
      setExistingWorktreePath('');
    }
  }, [isGitRepo, worktreeChoice]);

  // Fetch worktree base preview when worktree picker is open in 'create' mode
  const fetchWorktreePreview = useCallback(
    async (baseToPreview: RemoteWorktreeBase) => {
      if (!resolvedDirectory || !capabilities.isConnected || targetId !== 'local') return;
      setWorktreePreviewLoading(true);
      setWorktreePreviewError(null);
      setWorktreeUnsupportedHost(false);
      try {
        const preview = await remoteRpc.worktreeBasePreview({
          directory: resolvedDirectory,
          base: baseToPreview,
          taskText: initialPrompt.trim() || null,
        });
        setWorktreePreview(preview);
      } catch (err) {
        if (isUnsupportedHostMethodError(err)) {
          setWorktreeUnsupportedHost(true);
        } else {
          setWorktreePreviewError(normalizeCommandError(err).message);
        }
      } finally {
        setWorktreePreviewLoading(false);
      }
    },
    [resolvedDirectory, capabilities.isConnected, targetId, initialPrompt],
  );

  useEffect(() => {
    if (activePicker?.kind === 'worktree' && worktreeChoice === 'create') {
      void fetchWorktreePreview(worktreeBase);
    }
  }, [activePicker, worktreeChoice, worktreeBase, fetchWorktreePreview]);

  // Custom directory browser loader
  const browseDirectory = useCallback(
    async (pathToLoad: string | null) => {
      if (!capabilities.isConnected) {
        setDirError(t('launch.customDirOffline'));
        return;
      }
      const reqSeq = ++dirRequestSeqRef.current;
      setDirLoading(true);
      setDirError(null);
      setDirUnsupportedHost(false);
      try {
        const listing = await remoteRpc.listDirectories({
          targetId: targetId === 'local' ? null : targetId,
          path: pathToLoad && pathToLoad.trim() ? stripWindowsVerbatimPrefix(pathToLoad.trim()) : null,
        });
        if (dirRequestSeqRef.current !== reqSeq) return;
        const cleanParent = displayPath(stripWindowsVerbatimPrefix(listing.parent));
        const cleanItems = (listing.items ?? []).map((item) =>
          displayPath(stripWindowsVerbatimPrefix(item)),
        );
        const cleanDrives = (listing.drives ?? []).map((d) =>
          displayPath(stripWindowsVerbatimPrefix(d)),
        );
        setDirListing({
          ...listing,
          parent: cleanParent,
          items: cleanItems,
          drives: cleanDrives.length > 0 ? cleanDrives : undefined,
        });
        setDirInput(cleanParent);
      } catch (err) {
        if (dirRequestSeqRef.current !== reqSeq) return;
        if (isUnsupportedHostMethodError(err)) {
          setDirUnsupportedHost(true);
          setDirError(null);
        } else {
          setDirError(normalizeCommandError(err).message);
        }
      } finally {
        if (dirRequestSeqRef.current === reqSeq) {
          setDirLoading(false);
        }
      }
    },
    [capabilities.isConnected, targetId, t],
  );

  // Reset directory listing when host changes
  useEffect(() => {
    dirRequestSeqRef.current += 1;
    dirAutoBrowseKeyRef.current = null;
    setDirListing(null);
    setDirInput('');
    setDirError(null);
    setDirUnsupportedHost(false);
    setDirLoading(false);
  }, [targetId]);

  // Auto-browse home / default directory at most once per picker/tab entry + host target
  useEffect(() => {
    if (activePicker?.kind !== 'location' || locationTab !== 'custom') {
      dirAutoBrowseKeyRef.current = null;
      return;
    }
    const autoKey = `${hostId ?? 'default'}:${targetId}`;
    if (dirAutoBrowseKeyRef.current === autoKey) return;
    if (dirListing || dirLoading || dirUnsupportedHost || dirError) return;
    const rawStartPath =
      customDirectory.trim() ||
      (targetId === 'local' ? effectiveCatalog?.home_directory ?? null : null);
    const startPath = rawStartPath ? displayPath(stripWindowsVerbatimPrefix(rawStartPath)) : null;
    if (startPath) {
      setDirInput((prev) => (prev.trim() ? prev : startPath));
    }
    if (capabilities.isConnected) {
      dirAutoBrowseKeyRef.current = autoKey;
      void browseDirectory(startPath);
    }
  }, [
    activePicker,
    locationTab,
    dirListing,
    dirLoading,
    dirUnsupportedHost,
    dirError,
    hostId,
    targetId,
    customDirectory,
    effectiveCatalog?.home_directory,
    capabilities.isConnected,
    browseDirectory,
  ]);

  // Remote host lookup for rich history & unattached SSH labels
  const remoteHostLookup = useMemo(
    () =>
      buildRemoteHostLookup({
        remoteTargets: effectiveCatalog?.remote_targets,
        remoteProjects: effectiveCatalog?.projects,
        unattachedRemoteSessions,
      }),
    [effectiveCatalog, unattachedRemoteSessions],
  );

  // Unified history list (proactive remote fetch + overview cache + pinned deep-link)
  const mergedHistory = useMemo(
    () => mergeHistorySessions(remoteHistoryItems, recentHistory, selectedResume),
    [remoteHistoryItems, recentHistory, selectedResume],
  );

  // Reset accumulated history tool chips when active desktop host changes
  useEffect(() => {
    setKnownHistoryTools([]);
  }, [hostId]);

  useEffect(() => {
    const discovered = mergedHistory
      .map((item) => item.toolId?.trim())
      .filter((id): id is string => Boolean(id));
    if (discovered.length === 0) return;
    setKnownHistoryTools((prev) => {
      const existing = new Set(prev);
      let changed = false;
      const next = [...prev];
      for (const tool of discovered) {
        if (!existing.has(tool)) {
          existing.add(tool);
          next.push(tool);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [mergedHistory]);

  const historyToolOptions = useMemo(() => {
    const tools = new Set<string>(knownHistoryTools);
    for (const item of mergedHistory) {
      if (item.toolId?.trim()) tools.add(item.toolId.trim());
    }
    if (resumeToolFilter !== 'all') {
      tools.add(resumeToolFilter);
    }
    return ['all', ...Array.from(tools)];
  }, [knownHistoryTools, mergedHistory, resumeToolFilter]);

  const filteredHistory = useMemo(
    () => filterResumeHistory(mergedHistory, resumeQuery, resumeToolFilter),
    [mergedHistory, resumeQuery, resumeToolFilter],
  );

  // Launch readiness evaluation
  const selectedResumeIsRemote = useMemo(
    () => isRemoteHistorySession(selectedResume),
    [selectedResume],
  );

  const selectedResumeAdapter = useMemo(
    () => (selectedResume ? adapters.find((a) => a.id === selectedResume.toolId) ?? null : null),
    [selectedResume, adapters],
  );

  const readiness = useMemo(
    () =>
      evaluateLaunchReadiness({
        mode: launchMode,
        capabilities,
        targetId,
        interaction: launchMode === 'new' ? interaction : resumeInteraction,
        permMode: launchMode === 'new' ? permMode : resumePermMode,
        adapter: launchMode === 'new' ? selectedAdapter : selectedResumeAdapter,
        toolId: launchMode === 'new' ? toolId : selectedResume?.toolId ?? '',
        hasLocation,
        attachmentCount: draftImages.length,
        worktreeChoice,
        isGitRepo,
        resumeSession: selectedResume,
        resumeIsRemote: selectedResumeIsRemote,
        resumeFollowUpPrompt: resumeFollowUp,
      }),
    [
      launchMode,
      capabilities,
      targetId,
      interaction,
      resumeInteraction,
      permMode,
      resumePermMode,
      selectedAdapter,
      selectedResumeAdapter,
      toolId,
      selectedResume,
      hasLocation,
      draftImages.length,
      worktreeChoice,
      isGitRepo,
      selectedResumeIsRemote,
      resumeFollowUp,
    ],
  );

  // Helpers to select host / location / tool cleanly
  const handleSelectHostTarget = (nextTargetId: string) => {
    if (nextTargetId === targetId) {
      setActivePicker(null);
      return;
    }
    setTargetId(nextTargetId);
    setWorktreeChoice('current');
    setExistingWorktreePath('');
    setCustomDirIsGitRepo(false);
    const nextProjects = extractTargetProjects(effectiveCatalog, nextTargetId);
    const nextWorkspaces = extractWorkspaceRepos(effectiveCatalog?.workspaces, nextTargetId);
    if (nextProjects.length > 0) {
      setLocationKind('project');
      setProjectId(nextProjects[0].id);
      setWorkspaceId('');
      setRepositoryId('');
      setCustomDirectory('');
      const pref = resolvePreferredToolForProject(
        nextProjects[0],
        adapters,
        toolId,
        nextTargetId,
      );
      if (pref && pref !== toolId) {
        setToolId(pref);
        setAcpInitialSettings([]);
      }
    } else if (nextWorkspaces.length > 0) {
      setLocationKind('workspace');
      setWorkspaceId(nextWorkspaces[0].workspaceId);
      setRepositoryId(nextWorkspaces[0].repositoryId);
      setProjectId('');
      setCustomDirectory('');
    } else {
      setLocationKind('custom');
      setProjectId('');
      setWorkspaceId('');
      setRepositoryId('');
      setCustomDirectory(
        nextTargetId === 'local' && effectiveCatalog?.home_directory
          ? displayPath(stripWindowsVerbatimPrefix(effectiveCatalog.home_directory))
          : '',
      );
    }
    setActivePicker(null);
  };

  const handleSelectProject = (project: (typeof targetProjects)[number]) => {
    setLocationKind('project');
    setProjectId(project.id);
    setWorkspaceId('');
    setRepositoryId('');
    setCustomDirectory('');
    setCustomDirIsGitRepo(false);
    setWorktreeChoice('current');
    setExistingWorktreePath('');
    const pref = resolvePreferredToolForProject(project, adapters, toolId, targetId);
    if (pref && pref !== toolId) {
      setToolId(pref);
      setAcpInitialSettings([]);
    }
    setActivePicker(null);
  };

  const handleSelectWorkspaceRepo = (repo: NormalizedWorkspaceRepo) => {
    setLocationKind('workspace');
    setWorkspaceId(repo.workspaceId);
    setRepositoryId(repo.repositoryId);
    setProjectId('');
    setCustomDirectory('');
    setCustomDirIsGitRepo(false);
    setWorktreeChoice('current');
    setExistingWorktreePath('');
    setActivePicker(null);
  };

  const handleSelectCustomDirectory = (dirPath: string, isGit: boolean) => {
    const clean = displayPath(stripWindowsVerbatimPrefix(dirPath));
    if (!clean) return;
    setLocationKind('custom');
    setCustomDirectory(clean);
    setCustomDirIsGitRepo(isGit);
    setProjectId('');
    setWorkspaceId('');
    setRepositoryId('');
    setWorktreeChoice('current');
    setExistingWorktreePath('');
    setActivePicker(null);
  };

  const handleSelectTool = (nextToolId: string) => {
    if (nextToolId !== toolId) {
      setToolId(nextToolId);
      setAcpInitialSettings([]);
    }
    setActivePicker(null);
  };

  // Image attachment ingestion (file picker + clipboard paste)
  const ingestImageFiles = useCallback(
    (files: File[]) => {
      if (!files.length) return;
      setComposerError(null);
      let currentCount = draftImages.length;
      for (const file of files) {
        const check = validateImageAttachment(
          { mimeType: file.type, size: file.size },
          currentCount,
          null,
        );
        if (!check.ok) {
          setComposerError(t(`acp.attachError.${check.code}`));
          return;
        }
        currentCount += 1;
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          const base64 = result.includes(',') ? result.split(',')[1] : result;
          if (!base64) return;
          setDraftImages((prev) => [
            ...prev,
            {
              id: `launch-img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: file.name || 'image.png',
              mimeType: file.type || 'image/png',
              dataBase64: base64,
              size: file.size,
            },
          ]);
        };
        reader.readAsDataURL(file);
      }
    },
    [draftImages.length, t],
  );

  const handlePhotoInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    ingestImageFiles(files);
  };

  const handlePromptPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      event.preventDefault();
      ingestImageFiles(imageFiles);
    }
  };

  // Read-only Prompt Library insertion (R5, R9)
  const handleInsertPrompt = useCallback((body: string) => {
    const trimmed = body.trim();
    if (!trimmed) return;
    setInitialPrompt((prev) => {
      if (!prev.trim()) return trimmed;
      const el = promptTextareaRef.current;
      if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const before = prev.slice(0, start);
        const after = prev.slice(end);
        const sepBefore = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
        const sepAfter = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
        return `${before}${sepBefore}${trimmed}${sepAfter}${after}`;
      }
      return `${prev.trimEnd()}\n\n${trimmed}`;
    });
    window.requestAnimationFrame(() => {
      promptTextareaRef.current?.focus();
    });
  }, []);

  // History detail reader modal (R7)
  const handleOpenHistoryDetail = async (session: HistorySession) => {
    if (!capabilities.isConnected) {
      setSubmitError(t('conn.host_offline.title'));
      return;
    }
    setDetailLoading(true);
    setSubmitError(null);
    try {
      const detail = await remoteRpc.overviewHistoryDetail(session.id, null);
      setHistoryDetail(detail);
    } catch (err) {
      setSubmitError(normalizeCommandError(err).message);
    } finally {
      setDetailLoading(false);
    }
  };

  // Execute launch or resume RPC
  const executeLaunchRequest = async (
    request: RemoteLaunchRequest,
    usedInteraction: RemoteLaunchInteraction,
    isNewSession: boolean,
  ) => {
    setSubmitting(true);
    setSubmitError(null);
    setCompatFallbackReq(null);
    setStatusMessage(t('launch.starting'));
    try {
      const result = await remoteRpc.launchSession(request);
      if (isNewSession) {
        saveLauncherMru(hostId, {
          targetId,
          locationKind,
          projectId: locationKind === 'project' ? projectId || null : null,
          workspaceId: locationKind === 'workspace' ? workspaceId || null : null,
          repositoryId: locationKind === 'workspace' ? repositoryId || null : null,
          directory: resolvedDirectory || null,
          toolId: request.tool_id,
          interaction: usedInteraction,
          presetId: usedInteraction === 'acp' ? presetId || null : null,
          updatedAt: Date.now(),
        });
        setInitialPrompt('');
        setDraftImages([]);
      } else {
        setResumeFollowUp('');
      }
      setStatusMessage(null);
      onLaunched(result, usedInteraction);
    } catch (err) {
      const norm = normalizeCommandError(err);
      setStatusMessage(null);
      if (isUnsupportedHostMethodError(err) && hasExtendedLaunchFields(request)) {
        setCompatFallbackReq(request);
        setSubmitError(t('launch.olderHostCompatHint'));
      } else {
        setSubmitError(t('launch.failed', { error: norm.message }));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async () => {
    if (submitting || !readiness.canSubmit) return;

    if (launchMode === 'new') {
      const attachments: RemoteAcpAttachment[] = draftImages.map((img) => ({
        type: 'image',
        mime_type: img.mimeType,
        data_base64: img.dataBase64,
      }));
      const request = buildNewSessionRequest({
        toolId,
        interaction,
        targetId,
        locationKind,
        projectId: projectId || null,
        workspaceId: workspaceId || null,
        repositoryId: repositoryId || null,
        directory: resolvedDirectory || null,
        worktreeChoice,
        existingWorktreePath: existingWorktreePath || null,
        worktreeBase,
        worktreeBranch,
        presetId: presetId || null,
        permMode,
        initialPrompt,
        attachments,
        acpInitialSettings,
        catalogEntry: toolConfigCatalog,
      });
      await executeLaunchRequest(request, interaction, true);
    } else if (selectedResume) {
      const request = buildResumeSessionRequest({
        session: selectedResume,
        interaction: resumeInteraction,
        presetId: resumePresetId || null,
        permMode: resumePermMode,
        followUpPrompt: resumeFollowUp,
        catalog: effectiveCatalog,
      });
      await executeLaunchRequest(request, resumeInteraction, false);
    }
  };

  const resolveDefaultResumeInteraction = useCallback(
    (session: HistorySession): RemoteLaunchInteraction => {
      const adapter = adapters.find((a) => a.id === session.toolId) ?? null;
      return adapter?.acpSupported === false ? 'terminal' : 'acp';
    },
    [adapters],
  );

  const handleSelectResumeCard = useCallback(
    (session: HistorySession, switchToResumeMode: boolean) => {
      setSelectedResume(session);
      setResumeInteraction(resolveDefaultResumeInteraction(session));
      setSubmitError(null);
      setCompatFallbackReq(null);
      if (switchToResumeMode) {
        setLaunchMode('resume');
      }
    },
    [resolveDefaultResumeInteraction],
  );

  const handleQuickResumeCard = async (session: HistorySession) => {
    if (submitting || !capabilities.canLaunchNormal || !session.nativeId) return;
    const nextInteraction = resolveDefaultResumeInteraction(session);
    const request = buildResumeSessionRequest({
      session,
      interaction: nextInteraction,
      presetId: null,
      permMode: 'normal',
      followUpPrompt: '',
      catalog: effectiveCatalog,
    });
    await executeLaunchRequest(request, nextInteraction, false);
  };

  // Display labels for context chips
  const hostChipLabel = useMemo(() => {
    if (targetId === 'local') return t('common.local');
    const found = remoteTargets.find((rt) => rt.id === targetId);
    return found ? `SSH · ${found.name}` : formatRemoteHostChipLabel(null, targetId);
  }, [targetId, remoteTargets, t]);

  const locationChipLabel = useMemo(() => {
    if (locationKind === 'project' && selectedProject) {
      return selectedProject.name;
    }
    if (locationKind === 'workspace' && selectedWorkspaceRepo) {
      return `${selectedWorkspaceRepo.workspaceName} / ${selectedWorkspaceRepo.repositoryName}`;
    }
    if (locationKind === 'custom' && customDirectory.trim()) {
      return extractDirectoryBasename(customDirectory, customDirectory);
    }
    return t('launch.locationPickPlaceholder');
  }, [locationKind, selectedProject, selectedWorkspaceRepo, customDirectory, t]);

  const toolChipLabel = useMemo(() => {
    if (!toolId) return t('launch.toolLabel');
    return selectedAdapter?.name || formatToolDisplayName(toolId, effectiveCatalog?.adapters) || toolId;
  }, [toolId, selectedAdapter, effectiveCatalog?.adapters, t]);

  const worktreeChipLabel = useMemo(() => {
    if (worktreeChoice === 'create') {
      return worktreeBranch.trim()
        ? `${t('launch.worktreeCreateShort')} · ${worktreeBranch.trim()}`
        : t('launch.worktreeCreate');
    }
    if (worktreeChoice === 'existing' && existingWorktreePath) {
      const found = availableWorktrees.find((wt) => wt.path === existingWorktreePath);
      return found?.branch || found?.name || extractDirectoryBasename(existingWorktreePath, existingWorktreePath);
    }
    return t('launch.worktreeCurrent');
  }, [worktreeChoice, worktreeBranch, existingWorktreePath, availableWorktrees, t]);

  const isRevoked = Boolean(connectionReason && connectionReason.toLowerCase().includes('revoked'));
  const showReadonlyOrOfflineBanner = !capabilities.canControl;
  const elevatedSubSheets = variant === 'sheet';

  // Filter helpers inside pickers
  const normalizedQuery = pickerQuery.trim().toLowerCase();
  const filteredProjects = useMemo(() => {
    if (!normalizedQuery) return targetProjects;
    return targetProjects.filter((p) =>
      `${p.name} ${p.path ?? ''} ${p.id}`.toLowerCase().includes(normalizedQuery),
    );
  }, [targetProjects, normalizedQuery]);

  const filteredWorkspaceRepos = useMemo(() => {
    if (!normalizedQuery) return targetWorkspaceRepos;
    return targetWorkspaceRepos.filter((r) =>
      `${r.workspaceName} ${r.repositoryName} ${r.directory}`.toLowerCase().includes(normalizedQuery),
    );
  }, [targetWorkspaceRepos, normalizedQuery]);

  const filteredAdapters = useMemo(() => {
    if (!normalizedQuery) return adapters;
    return adapters.filter((a) =>
      `${a.name} ${a.id}`.toLowerCase().includes(normalizedQuery),
    );
  }, [adapters, normalizedQuery]);

  const filteredPresets = useMemo(() => {
    const list = effectiveCatalog?.presets ?? [];
    if (!normalizedQuery) return list;
    return list.filter((p) => p.name.toLowerCase().includes(normalizedQuery));
  }, [effectiveCatalog?.presets, normalizedQuery]);

  const openPicker = (picker: ActivePicker) => {
    setPickerQuery('');
    if (picker?.kind === 'location') {
      setLocationTab(
        locationKind === 'workspace'
          ? 'workspaces'
          : locationKind === 'custom'
            ? 'custom'
            : 'projects',
      );
    }
    setActivePicker(picker);
  };

  // Render pre-flight guards for New Session
  const renderGuards = () => {
    const newBlockers = readiness.blockers.filter(
      (b) => b.code !== 'readonly' && b.code !== 'offline' && b.code !== 'resume_target_missing',
    );
    if (newBlockers.length === 0) return null;

    return (
      <div className="launcher-guards" data-testid="launcher-guards">
        {newBlockers.map((blocker) => {
          if (blocker.code === 'pty_attachments_unsupported') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--warning launcher-guard-box"
                data-testid="launcher-pty-attachments-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconAlertTriangle size={14} />
                  <span>{t('launch.guard.ptyAttachments', { count: draftImages.length })}</span>
                </div>
                <div className="launcher-guard-box__actions">
                  {selectedAdapter?.acpSupported !== false && (
                    <button
                      type="button"
                      className="btn btn--xs btn--primary"
                      onClick={() => setInteraction('acp')}
                      data-testid="launcher-guard-switch-acp"
                    >
                      {t('launch.guard.switchToAcp')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    onClick={() => setDraftImages([])}
                    data-testid="launcher-guard-clear-images"
                  >
                    {t('launch.guard.clearImages')}
                  </button>
                </div>
              </div>
            );
          }

          if (blocker.code === 'acp_unsupported' || blocker.code === 'remote_acp_refused') {
            const detailSuffix = blocker.detail ? `：${blocker.detail}` : '';
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--warning launcher-guard-box"
                data-testid="launcher-acp-unsupported-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconAlertTriangle size={14} />
                  <span>
                    {blocker.code === 'remote_acp_refused'
                      ? t('launch.guard.remoteAcpRefused', { reason: detailSuffix })
                      : t('launch.guard.acpUnsupported', { reason: detailSuffix })}
                  </span>
                </div>
                {blocker.action === 'switch_to_pty' && (
                  <div className="launcher-guard-box__actions">
                    <button
                      type="button"
                      className="btn btn--xs btn--primary"
                      onClick={() => setInteraction('terminal')}
                      data-testid="launcher-guard-switch-pty"
                    >
                      {t('launch.guard.switchToPty')}
                    </button>
                  </div>
                )}
              </div>
            );
          }

          if (blocker.code === 'tool_not_installed') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--danger launcher-guard-box"
                data-testid="launcher-not-installed-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconAlertTriangle size={14} />
                  <span>{t('launch.guard.toolNotInstalled')}</span>
                </div>
              </div>
            );
          }

          if (blocker.code === 'tool_launch_unsupported') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--danger launcher-guard-box"
                data-testid="launcher-launch-unsupported-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconAlertTriangle size={14} />
                  <span>
                    {t('launch.guard.toolLaunchUnsupported', {
                      reason: blocker.detail || t('launch.toolLaunchUnsupported'),
                    })}
                  </span>
                </div>
              </div>
            );
          }

          if (blocker.code === 'yolo_locked' || blocker.code === 'yolo_unsupported') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--warning launcher-guard-box"
                data-testid="launcher-yolo-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconLock size={14} />
                  <span>
                    {blocker.code === 'yolo_locked'
                      ? t('launch.yoloLocked')
                      : t('launch.yoloUnsupportedTool')}
                  </span>
                </div>
                <div className="launcher-guard-box__actions">
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    onClick={() =>
                      launchMode === 'new' ? setPermMode('normal') : setResumePermMode('normal')
                    }
                  >
                    {t('launch.guard.switchToNormal')}
                  </button>
                </div>
              </div>
            );
          }

          if (blocker.code === 'remote_pty_followup_unsupported') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--warning launcher-guard-box"
                data-testid="launcher-remote-pty-followup-guard"
              >
                <div className="launcher-guard-box__text">
                  <IconAlertTriangle size={14} />
                  <span>{t('launch.guard.remotePtyFollowUp')}</span>
                </div>
                <div className="launcher-guard-box__actions">
                  {selectedResumeAdapter?.acpSupported !== false && (
                    <button
                      type="button"
                      className="btn btn--xs btn--primary"
                      onClick={() => setResumeInteraction('acp')}
                      data-testid="launcher-guard-resume-switch-acp"
                    >
                      {t('launch.guard.switchToAcp')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    onClick={() => setResumeFollowUp('')}
                    data-testid="launcher-guard-clear-followup"
                  >
                    {t('launch.guard.clearFollowUp')}
                  </button>
                </div>
              </div>
            );
          }

          if (blocker.code === 'location_missing') {
            return (
              <div
                key={blocker.code}
                className="notice-box notice-box--info launcher-guard-box"
                data-testid="launcher-location-missing-guard"
              >
                <span>{t('launch.guard.locationMissing')}</span>
              </div>
            );
          }

          if (blocker.code === 'worktree_create_remote_unsupported') {
            return (
              <div key={blocker.code} className="notice-box notice-box--warning launcher-guard-box">
                <span>{t('launch.guard.worktreeRemote')}</span>
              </div>
            );
          }

          if (blocker.code === 'worktree_create_non_git') {
            return (
              <div key={blocker.code} className="notice-box notice-box--warning launcher-guard-box">
                <span>{t('launch.guard.worktreeNonGit')}</span>
              </div>
            );
          }

          if (blocker.code === 'resume_native_id_missing') {
            return (
              <div key={blocker.code} className="notice-box notice-box--warning launcher-guard-box">
                <span>{t('launch.resumeNoNativeId')}</span>
              </div>
            );
          }

          return null;
        })}
      </div>
    );
  };

  // Render Unattached SSH Remote Sessions cards (shared by Resume View and Web Canvas footer)
  const renderUnattachedSshSection = (compact: boolean) => {
    if (unattachedRemoteSessions.length === 0) return null;
    return (
      <section
        className={`launcher-section ${compact ? 'launcher-section--compact' : ''}`}
        data-testid="launcher-unattached-ssh-section"
      >
        <div className="launcher-section__head">
          <h3 className="launcher-section__title">
            {t('launch.resumeUnattachedTitle')}
            <span className="section__count">{unattachedRemoteSessions.length}</span>
          </h3>
        </div>
        <div className="launcher-card-grid">
          {unattachedRemoteSessions.map((entry) => {
            const resolvedHost = resolveSessionRemoteHost(
              { projectId: entry.projectId, targetId: entry.targetId },
              remoteHostLookup,
            );
            const hostLabel = formatRemoteHostChipLabel(
              resolvedHost.hostLabel,
              resolvedHost.targetId,
            );
            const toolLabel =
              formatToolDisplayName(entry.toolId, effectiveCatalog?.adapters) || entry.toolId;
            const shortId = formatShortSessionId(entry.remoteSessionId);
            const title = extractDirectoryBasename(
              entry.directory,
              toolLabel || shortId || entry.remoteSessionId,
            );
            const compactDir = formatCompactPath(entry.directory);
            return (
              <div
                key={entry.remoteSessionId}
                className="launcher-history-card"
                data-testid={`launcher-unattached-ssh-${entry.remoteSessionId}`}
              >
                <div className="launcher-history-card__top">
                  <span
                    className={`kind-tag ${
                      entry.interaction === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                    }`}
                  >
                    {entry.interaction === 'acp' ? t('wb.kind.acp') : t('wb.kind.pty')}
                  </span>
                  <span className="pill pill--neutral">{hostLabel}</span>
                  <span className="meta-text">{toolLabel}</span>
                </div>
                <div className="launcher-history-card__title">{title}</div>
                {compactDir && (
                  <div
                    className="meta-text mono-wrap"
                    title={displayPath(stripWindowsVerbatimPrefix(entry.directory))}
                  >
                    {compactDir}
                  </div>
                )}
                <div className="launcher-history-card__foot">
                  <span className="meta-text">{shortId}</span>
                  <button
                    type="button"
                    className="btn btn--xs btn--primary"
                    disabled={
                      !capabilities.canAttachRemoteSession ||
                      attachingId === entry.remoteSessionId
                    }
                    onClick={() => onAttachRemote(entry)}
                    data-testid={`launcher-attach-ssh-${entry.remoteSessionId}`}
                  >
                    {attachingId === entry.remoteSessionId
                      ? t('wb.attaching')
                      : t('wb.attachBtn')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  // Render a rich History Card (used in Resume View & Canvas footer)
  const renderHistoryCard = (item: HistorySession, isFooterQuick = false) => {
    const isRemote = isRemoteHistorySession(item);
    const remoteTargetId = isRemote ? resolveRemoteTargetIdForHistory(item, effectiveCatalog) : null;
    const remoteTargetName = remoteTargetId
      ? remoteTargets.find((rt) => rt.id === remoteTargetId)?.name ?? null
      : null;
    const hostBadge = isRemote
      ? formatRemoteHostChipLabel(remoteTargetName, remoteTargetId)
      : t('common.local');
    const toolLabel =
      formatToolDisplayName(item.toolId, effectiveCatalog?.adapters) || item.toolId;
    const canResumeItem = Boolean(item.nativeId);
    const isSelected = !isFooterQuick && selectedResume?.id === item.id;
    const compactDir = formatCompactPath(item.cwd);

    return (
      <div
        key={item.id}
        className={`launcher-history-card ${isSelected ? 'is-selected' : ''} ${
          !canResumeItem ? 'is-unresumable' : ''
        }`}
        data-selected={isSelected ? 'true' : 'false'}
        data-testid={
          isFooterQuick ? `launcher-canvas-history-${item.id}` : `launcher-history-card-${item.id}`
        }
        onClick={() => handleSelectResumeCard(item, isFooterQuick)}
      >
        <div className="launcher-history-card__top">
          <span className="kind-tag kind-tag--acp">{toolLabel}</span>
          <span className="pill pill--neutral">{hostBadge}</span>
          <span className="meta-text">
            {t('overview.historyMessages', { count: formatCompactCount(item.messageCount) })}
          </span>
          <span className="meta-text launcher-history-card__time">
            {formatTimestamp(item.updatedAt)}
          </span>
        </div>
        <div className="launcher-history-card__title">{item.title || item.id}</div>
        {compactDir && (
          <div
            className="meta-text mono-wrap"
            title={item.cwd ? displayPath(stripWindowsVerbatimPrefix(item.cwd)) : undefined}
          >
            {compactDir}
          </div>
        )}
        <div className="launcher-history-card__foot">
          {!canResumeItem ? (
            <span
              className="pill pill--warning"
              data-testid={`launcher-history-unresumable-${item.id}`}
            >
              {t('launch.resumeNoNativeId')}
            </span>
          ) : (
            <span className="meta-text">{item.model || ''}</span>
          )}
          <div
            className="launcher-history-card__actions"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              disabled={!capabilities.isConnected}
              onClick={() => void handleOpenHistoryDetail(item)}
              data-testid={`launcher-history-preview-${item.id}`}
            >
              {t('launch.resumePreviewBtn')}
            </button>
            {canResumeItem && (
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                disabled={submitting || !capabilities.canLaunchNormal}
                onClick={() => void handleQuickResumeCard(item)}
                data-testid={`launcher-history-quick-resume-${item.id}`}
              >
                {t('launch.resumeQuickBtn')}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  // Render New Session body
  const renderNewSessionBody = () => {
    const canYoloCurrentTool =
      capabilities.canLaunchYolo && (selectedAdapter?.yoloSupported ?? true);

    return (
      <div className="launcher-new-stack" data-testid="launcher-new-panel">
        {/* Interactive Context Chips (zero native <select>!) */}
        <div className="launcher-chip-bar" data-testid="launcher-context-chips">
          <button
            type="button"
            className={`launcher-ctx-chip ${targetId !== 'local' ? 'is-accent' : ''}`}
            onClick={() => openPicker({ kind: 'host' })}
            data-testid="launcher-chip-host"
          >
            <IconDesktop size={13} />
            <span className="launcher-ctx-chip__text">{hostChipLabel}</span>
            <IconChevronDown size={12} />
          </button>

          <button
            type="button"
            className={`launcher-ctx-chip launcher-ctx-chip--location ${
              !hasLocation ? 'is-warn' : ''
            }`}
            onClick={() => openPicker({ kind: 'location' })}
            title={resolvedDirectory || undefined}
            data-testid="launcher-chip-location"
          >
            <IconLayers size={13} />
            <span className="launcher-ctx-chip__text">{locationChipLabel}</span>
            <IconChevronDown size={12} />
          </button>

          <button
            type="button"
            className={`launcher-ctx-chip ${
              selectedAdapter &&
              ((targetId === 'local' && !selectedAdapter.installed) ||
                !selectedAdapter.launchSupported ||
                (interaction === 'acp' && !selectedAdapter.acpSupported))
                ? 'is-warn'
                : ''
            }`}
            onClick={() => openPicker({ kind: 'tool' })}
            data-testid="launcher-chip-tool"
          >
            <IconSparkles size={13} />
            <span className="launcher-ctx-chip__text">{toolChipLabel}</span>
            <IconChevronDown size={12} />
          </button>

          {targetId === 'local' && isGitRepo && (
            <button
              type="button"
              className={`launcher-ctx-chip ${worktreeChoice !== 'current' ? 'is-accent' : ''}`}
              onClick={() => openPicker({ kind: 'worktree' })}
              data-testid="launcher-chip-worktree"
            >
              <IconBranch size={13} />
              <span className="launcher-ctx-chip__text">{worktreeChipLabel}</span>
              <IconChevronDown size={12} />
            </button>
          )}
        </div>

        {/* Compact resolved path subtitle */}
        {resolvedDirectory && (
          <div className="launcher-path-line" title={resolvedDirectory} data-testid="launcher-resolved-path">
            <span className="mono-wrap">{formatCompactPath(resolvedDirectory)}</span>
            {worktreeChoice === 'existing' && existingWorktreePath && (
              <span className="pill pill--accent">
                Worktree: {extractDirectoryBasename(existingWorktreePath, existingWorktreePath)}
              </span>
            )}
            {worktreeChoice === 'create' && (
              <span className="pill pill--accent">{t('launch.worktreeCreate')}</span>
            )}
          </div>
        )}

        {/* Prompt-First Composer Card */}
        <div className="launcher-composer" data-testid="launcher-composer-card">
          {draftImages.length > 0 && (
            <div className="launcher-attachments" data-testid="launcher-draft-attachments">
              {draftImages.map((img) => (
                <div key={img.id} className="launcher-attach-chip">
                  <img
                    className="launcher-attach-chip__thumb"
                    src={`data:${img.mimeType};base64,${img.dataBase64}`}
                    alt={img.name}
                  />
                  <span className="launcher-attach-chip__name">{img.name}</span>
                  <button
                    type="button"
                    className="launcher-attach-chip__remove"
                    aria-label={t('launch.removeImage')}
                    onClick={() =>
                      setDraftImages((prev) => prev.filter((item) => item.id !== img.id))
                    }
                    data-testid={`launcher-remove-img-${img.name}`}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={promptTextareaRef}
            className="launcher-composer__input"
            rows={variant === 'canvas' ? 4 : 3}
            value={initialPrompt}
            onChange={(e) => setInitialPrompt(e.target.value)}
            onPaste={handlePromptPaste}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.defaultPrevented || isImeComposing(e, composingRef.current)) return;
              if (
                variant === 'canvas' &&
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.altKey
              ) {
                if (readiness.canSubmit && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }
            }}
            placeholder={
              interaction === 'acp'
                ? t('launch.promptPlaceholder')
                : t('launch.promptPlaceholderPty')
            }
            data-testid="launch-prompt-input"
          />

          <div className="launcher-composer__toolbar">
            <div className="launcher-composer__tools">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                className="sr-only"
                onChange={handlePhotoInputChange}
                data-testid="launcher-photo-input"
              />
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={() => fileInputRef.current?.click()}
                aria-label={t('launch.attachImage')}
                title={t('launch.attachImage')}
                data-testid="launcher-photo-btn"
              >
                <IconImage size={15} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={() => setPromptPickerOpen(true)}
                aria-label={t('prompt.pickerTitle')}
                title={t('prompt.pickerTitle')}
                data-testid="launcher-prompt-picker-btn"
              >
                <IconBookOpen size={15} />
              </button>

              <div className="launcher-interaction-pill" role="group" aria-label="Interaction mode">
                <button
                  type="button"
                  className={`launcher-interaction-pill__btn ${
                    interaction === 'acp' ? 'is-active' : ''
                  }`}
                  onClick={() => setInteraction('acp')}
                  data-testid="launch-interaction-acp"
                >
                  <IconMessage size={12} />
                  <span>{t('launch.interactionAcp')}</span>
                </button>
                <button
                  type="button"
                  className={`launcher-interaction-pill__btn ${
                    interaction === 'terminal' ? 'is-active' : ''
                  }`}
                  onClick={() => setInteraction('terminal')}
                  data-testid="launch-interaction-pty"
                >
                  <IconTerminal size={12} />
                  <span>{t('launch.interactionPty')}</span>
                </button>
              </div>
            </div>

            {variant === 'canvas' && (
              <div className="launcher-composer__submit-wrap">
                <span className="meta-text launcher-composer__kbd-hint">
                  {t('launch.promptHintWide')}
                </span>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => void handleSubmit()}
                  disabled={submitting || !readiness.canSubmit}
                  data-testid="launch-submit-btn"
                >
                  {submitting ? t('launch.starting') : t('launch.submit')}
                </button>
              </div>
            )}
          </div>
        </div>

        {composerError && (
          <div className="notice-box notice-box--danger" role="alert" data-testid="launcher-composer-error">
            {composerError}
          </div>
        )}

        {/* Lightweight Options Strip: Pre-launch Mode/Model/Thought, ACP Preset, Normal/YOLO */}
        <details className="launcher-advanced" data-testid="launcher-advanced">
          <summary>
            <IconSliders size={15} />
            <span>{t('launch.advanced')}</span>
            <strong>{permMode === 'yolo' ? t('launch.permYolo') : t('launch.permNormal')}</strong>
            <IconChevronDown size={15} />
          </summary>
        <div className="launcher-options-bar" data-testid="launcher-options-bar">
          {interaction === 'acp' && toolConfigCatalog && toolConfigCatalog.selectors.length > 0 && (
            <div className="launcher-config-chips" data-testid="launcher-config-chips">
              {toolConfigCatalog.selectors.map((sel) => {
                const chosen = acpInitialSettings.find((s) => s.selector === sel.selector);
                const chosenOption = chosen
                  ? sel.options.find((o) => o.value === chosen.value)
                  : null;
                const selectorLabel = t(
                  `launch.configSelector.${sel.selector}` as Parameters<typeof t>[0],
                );
                const displayVal = chosenOption?.name ?? chosen?.value ?? t('launch.configDefault');
                return (
                  <button
                    key={sel.selector}
                    type="button"
                    className={`config-pill ${chosen ? 'is-active' : ''}`}
                    onClick={() => openPicker({ kind: 'config', selector: sel.selector })}
                    data-testid={`launcher-config-${sel.selector}`}
                  >
                    <span className="config-pill__label">
                      {selectorLabel}: {displayVal}
                    </span>
                    <IconChevronDown size={11} />
                  </button>
                );
              })}
            </div>
          )}

          <div className="launcher-options-bar__row">
            {interaction === 'acp' && (
              <button
                type="button"
                className={`config-pill ${presetId ? 'is-active' : ''}`}
                onClick={() => openPicker({ kind: 'preset' })}
                data-testid="launcher-chip-preset"
              >
                <IconSliders size={11} />
                <span className="config-pill__label">
                  {selectedPreset ? selectedPreset.name : t('launch.presetNone')}
                </span>
                <IconChevronDown size={11} />
              </button>
            )}

            <div className="launcher-perm-toggle" role="group" aria-label={t('launch.permLabel')}>
              <button
                type="button"
                className={`launcher-perm-toggle__btn ${permMode === 'normal' ? 'is-active' : ''}`}
                onClick={() => setPermMode('normal')}
                data-testid="launch-perm-normal"
              >
                {t('launch.permNormal')}
              </button>
              <button
                type="button"
                className={`launcher-perm-toggle__btn ${permMode === 'yolo' ? 'is-active' : ''}`}
                onClick={() => setPermMode('yolo')}
                disabled={!canYoloCurrentTool}
                title={!capabilities.canLaunchYolo ? t('launch.yoloLocked') : undefined}
                data-testid="launch-perm-yolo"
              >
                {!canYoloCurrentTool && <IconLock size={11} />}
                <span>{t('launch.permYolo')}</span>
              </button>
            </div>
          </div>

          {!capabilities.canLaunchYolo && (
            <div className="field__hint" data-testid="launch-yolo-locked-hint">
              {t('launch.yoloLocked')}
            </div>
          )}
        </div>

        </details>

        {/* Inline Pre-Flight Guards */}
        {renderGuards()}

        {/* Web Wide Canvas Footer: Unattached SSH + Recent Resumable History */}
        {variant === 'canvas' && (
          <div className="launcher-canvas-footer" data-testid="launcher-canvas-footer">
            {renderUnattachedSshSection(true)}

            <section className="launcher-section launcher-section--compact" data-testid="launcher-canvas-recent-history">
              <div className="launcher-section__head">
                <h3 className="launcher-section__title">
                  {t('launch.resumeQuickFooterTitle')}
                  <span className="section__count">{filteredHistory.length}</span>
                </h3>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={() => setLaunchMode('resume')}
                  data-testid="launcher-canvas-view-all-history"
                >
                  {t('launch.resumeViewAll')} →
                </button>
              </div>
              {historyLoading && filteredHistory.length === 0 ? (
                <div className="muted-center">{t('common.loading')}</div>
              ) : filteredHistory.length === 0 ? (
                <div className="card card--muted">{t('launch.resumeEmpty')}</div>
              ) : (
                <div className="launcher-card-grid">
                  {filteredHistory.slice(0, 4).map((item) => renderHistoryCard(item, true))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    );
  };

  // Render Unified Resume & Attach View (R7)
  const renderResumeView = () => {
    const canFollowUp = selectedResume
      ? supportsResumeFollowUpPrompt(resumeInteraction, selectedResumeIsRemote)
      : true;

    return (
      <div className="launcher-resume-stack" data-testid="launcher-resume-panel">
        {!capabilities.isConnected && (
          <div className="notice-box notice-box--warning" data-testid="launcher-resume-offline-hint">
            {t('launch.resumeOfflineHint')}
          </div>
        )}

        {/* Unattached SSH Remote Sessions */}
        {renderUnattachedSshSection(false)}

        {/* Searchable History List */}
        <section className="launcher-section" data-testid="launcher-resume-history-section">
          <div className="launcher-section__head">
            <h3 className="launcher-section__title">
              {t('launch.resumeRecentTitle')}
              <span className="section__count">{filteredHistory.length}</span>
            </h3>
            {historyLoading && (
              <span className="meta-text">{t('common.loading')}</span>
            )}
          </div>

          <div className="launcher-search-row">
            <div className="session-search-bar__input-wrap">
              <IconSearch size={14} className="session-search-bar__icon" />
              <input
                type="search"
                className="session-search-bar__input"
                value={resumeQuery}
                onChange={(e) => setResumeQuery(e.target.value)}
                placeholder={t('launch.resumeSearchPlaceholder')}
                data-testid="launcher-resume-search"
              />
              {resumeQuery && (
                <button
                  type="button"
                  className="composer-menu__close"
                  onClick={() => setResumeQuery('')}
                  aria-label={t('launch.resumeClearFilters')}
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
          </div>

          {historyToolOptions.length > 1 && (
            <div className="chip-scroll" data-testid="launcher-resume-tool-chips">
              {historyToolOptions.map((tool) => (
                <button
                  key={tool}
                  type="button"
                  className={`chip ${resumeToolFilter === tool ? 'is-active' : ''}`}
                  onClick={() => setResumeToolFilter(tool)}
                  data-testid={`launcher-resume-tool-${tool}`}
                >
                  {tool === 'all'
                    ? t('common.all')
                    : formatToolDisplayName(tool, effectiveCatalog?.adapters) || tool}
                </button>
              ))}
            </div>
          )}

          {filteredHistory.length === 0 ? (
            <div className="card card--muted launcher-empty-filter" data-testid="launcher-resume-empty">
              <div>{t('launch.resumeEmpty')}</div>
              {(resumeQuery.trim() || resumeToolFilter !== 'all') && (
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={() => {
                    setResumeQuery('');
                    setResumeToolFilter('all');
                  }}
                  data-testid="launcher-resume-clear-filters"
                >
                  {t('launch.resumeClearFilters')}
                </button>
              )}
            </div>
          ) : (
            <div className="launcher-card-grid">
              {filteredHistory.map((item) => renderHistoryCard(item, false))}
            </div>
          )}
        </section>

        {/* Selected History Resume Dock */}
        {selectedResume && (
          <div className="launcher-resume-dock" data-testid="launcher-resume-dock">
            <div className="launcher-resume-dock__head">
              <div className="launcher-resume-dock__info">
                <div className="launcher-resume-dock__title">
                  {selectedResume.title || selectedResume.id}
                </div>
                <div className="meta-text mono-wrap">
                  {formatToolDisplayName(selectedResume.toolId, effectiveCatalog?.adapters) ||
                    selectedResume.toolId}
                  {selectedResume.cwd ? ` · ${formatCompactPath(selectedResume.cwd)}` : ''}
                </div>
              </div>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => setSelectedResume(null)}
                aria-label={t('common.close')}
              >
                <IconX size={13} />
              </button>
            </div>

            <div className="launcher-resume-dock__controls">
              <div className="launcher-interaction-pill">
                <button
                  type="button"
                  className={`launcher-interaction-pill__btn ${
                    resumeInteraction === 'acp' ? 'is-active' : ''
                  }`}
                  onClick={() => setResumeInteraction('acp')}
                  data-testid="launcher-resume-interaction-acp"
                >
                  <IconMessage size={12} />
                  <span>{t('launch.interactionAcp')}</span>
                </button>
                <button
                  type="button"
                  className={`launcher-interaction-pill__btn ${
                    resumeInteraction === 'terminal' ? 'is-active' : ''
                  }`}
                  onClick={() => setResumeInteraction('terminal')}
                  data-testid="launcher-resume-interaction-pty"
                >
                  <IconTerminal size={12} />
                  <span>{t('launch.interactionPty')}</span>
                </button>
              </div>

              {resumeInteraction === 'acp' && (
                <button
                  type="button"
                  className={`config-pill ${resumePresetId ? 'is-active' : ''}`}
                  onClick={() => openPicker({ kind: 'preset' })}
                  data-testid="launcher-resume-chip-preset"
                >
                  <IconSliders size={11} />
                  <span className="config-pill__label">
                    {(effectiveCatalog?.presets ?? []).find((p) => p.id === resumePresetId)?.name ??
                      t('launch.presetNone')}
                  </span>
                  <IconChevronDown size={11} />
                </button>
              )}

              <div className="launcher-perm-toggle">
                <button
                  type="button"
                  className={`launcher-perm-toggle__btn ${
                    resumePermMode === 'normal' ? 'is-active' : ''
                  }`}
                  onClick={() => setResumePermMode('normal')}
                >
                  {t('launch.permNormal')}
                </button>
                <button
                  type="button"
                  className={`launcher-perm-toggle__btn ${
                    resumePermMode === 'yolo' ? 'is-active' : ''
                  }`}
                  disabled={!capabilities.canLaunchYolo}
                  onClick={() => setResumePermMode('yolo')}
                  data-testid="launcher-resume-perm-yolo"
                >
                  {!capabilities.canLaunchYolo && <IconLock size={11} />}
                  <span>{t('launch.permYolo')}</span>
                </button>
              </div>
            </div>

            <div className="field">
              <span className="field__label">{t('launch.resumeFollowUpLabel')}</span>
              <textarea
                className="field__textarea"
                rows={2}
                value={resumeFollowUp}
                disabled={!canFollowUp}
                onChange={(e) => setResumeFollowUp(e.target.value)}
                placeholder={
                  canFollowUp
                    ? t('launch.resumeFollowUpPlaceholder')
                    : t('launch.resumeFollowUpDisabledRemotePty')
                }
                data-testid="launcher-resume-prompt"
              />
              {!canFollowUp && (
                <div
                  className="field__hint"
                  data-testid="launcher-resume-prompt-disabled-hint"
                >
                  {t('launch.resumeFollowUpDisabledRemotePty')}
                </div>
              )}
            </div>

            {renderGuards()}

            {variant === 'canvas' && (
              <div className="launcher-resume-dock__actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={submitting || !readiness.canSubmit}
                  onClick={() => void handleSubmit()}
                  data-testid="launch-submit-btn"
                >
                  {submitting ? t('launch.starting') : t('launch.resumeSubmit')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  // Render all searchable sub-picker MobileSheets (zero native <select>!)
  const renderPickerSheets = () => {
    const activeConfigSelectorMeta =
      activePicker?.kind === 'config'
        ? toolConfigCatalog?.selectors.find((s) => s.selector === activePicker.selector) ?? null
        : null;
    const activeConfigCurrentValue =
      activePicker?.kind === 'config'
        ? acpInitialSettings.find((s) => s.selector === activePicker.selector)?.value ?? ''
        : '';

    const parentDir = dirListing ? computeParentDirectory(dirListing.parent) : null;
    const isPresetForResume = launchMode === 'resume';
    const currentPresetId = isPresetForResume ? resumePresetId : presetId;

    return (
      <>
        {/* 1. Host Picker */}
        <MobileSheet
          open={activePicker?.kind === 'host'}
          onClose={() => setActivePicker(null)}
          elevated={elevatedSubSheets}
          testId="launcher-host-picker"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">{t('launch.hostLabel')}</h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setActivePicker(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            <div className="switcher-list">
              <button
                type="button"
                className={`switcher-item ${targetId === 'local' ? 'is-current' : ''}`}
                onClick={() => handleSelectHostTarget('local')}
                data-testid="launcher-host-opt-local"
              >
                <div className="switcher-item__main">
                  <span className="switcher-item__title">{t('common.local')}</span>
                  <span className="meta-text">{hostName || t('common.local')}</span>
                </div>
                {targetId === 'local' && <IconCheck size={16} />}
              </button>
              {remoteTargets.map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  className={`switcher-item ${targetId === rt.id ? 'is-current' : ''}`}
                  onClick={() => handleSelectHostTarget(rt.id)}
                  data-testid={`launcher-host-opt-${rt.id}`}
                >
                  <div className="switcher-item__main">
                    <span className="switcher-item__title">SSH · {rt.name}</span>
                    <span className="meta-text mono-wrap">
                      {rt.user ? `${rt.user}@` : ''}
                      {rt.host}
                      {rt.port && rt.port !== 22 ? `:${rt.port}` : ''}
                    </span>
                  </div>
                  {targetId === rt.id && <IconCheck size={16} />}
                </button>
              ))}
            </div>
          </div>
        </MobileSheet>

        {/* 2. Location Picker: Projects / Business Workspaces / Custom Directory */}
        <MobileSheet
          open={activePicker?.kind === 'location'}
          onClose={() => setActivePicker(null)}
          tall
          elevated={elevatedSubSheets}
          testId="launcher-location-picker"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">
              {t('launch.locationLabel')} · {hostChipLabel}
            </h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setActivePicker(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            <div className="segmented segmented--compact">
              <button
                type="button"
                className={`segmented__btn ${locationTab === 'projects' ? 'is-active' : ''}`}
                onClick={() => setLocationTab('projects')}
                data-testid="launcher-loc-tab-projects"
              >
                {t('launch.locationTab.projects')} ({targetProjects.length})
              </button>
              <button
                type="button"
                className={`segmented__btn ${locationTab === 'workspaces' ? 'is-active' : ''}`}
                onClick={() => setLocationTab('workspaces')}
                data-testid="launcher-loc-tab-workspaces"
              >
                {t('launch.locationTab.workspaces')} ({targetWorkspaceRepos.length})
              </button>
              <button
                type="button"
                className={`segmented__btn ${locationTab === 'custom' ? 'is-active' : ''}`}
                onClick={() => setLocationTab('custom')}
                data-testid="launcher-loc-tab-custom"
              >
                {t('launch.locationTab.custom')}
              </button>
            </div>

            {locationTab !== 'custom' && (
              <div className="launcher-search-row">
                <div className="session-search-bar__input-wrap">
                  <IconSearch size={14} className="session-search-bar__icon" />
                  <input
                    type="search"
                    className="session-search-bar__input"
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    placeholder={t('launch.locationSearchPlaceholder')}
                    data-testid="launcher-location-search"
                  />
                  {pickerQuery && (
                    <button
                      type="button"
                      className="composer-menu__close"
                      onClick={() => setPickerQuery('')}
                      aria-label={t('common.close')}
                    >
                      <IconX size={13} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {locationTab === 'projects' && (
              <div className="switcher-list">
                {filteredProjects.length === 0 ? (
                  <div className="card card--muted">{t('launch.locationEmptyProjects')}</div>
                ) : (
                  filteredProjects.map((project) => {
                    const isSelected = locationKind === 'project' && projectId === project.id;
                    const cleanPath = project.path
                      ? displayPath(stripWindowsVerbatimPrefix(project.path))
                      : '';
                    return (
                      <button
                        key={project.id}
                        type="button"
                        className={`switcher-item ${isSelected ? 'is-current' : ''}`}
                        onClick={() => handleSelectProject(project)}
                        data-testid={`launcher-project-opt-${project.id}`}
                      >
                        <div className="switcher-item__main">
                          <div className="switcher-item__top">
                            <span className="switcher-item__title">{project.name}</span>
                            {project.preferredTool && (
                              <span className="pill pill--neutral">
                                {formatToolDisplayName(
                                  project.preferredTool,
                                  effectiveCatalog?.adapters,
                                )}
                              </span>
                            )}
                          </div>
                          {cleanPath && (
                            <span className="meta-text mono-wrap">{cleanPath}</span>
                          )}
                        </div>
                        {isSelected && <IconCheck size={16} />}
                      </button>
                    );
                  })
                )}
              </div>
            )}

            {locationTab === 'workspaces' && (
              <div className="switcher-list">
                {filteredWorkspaceRepos.length === 0 ? (
                  <div className="card card--muted">{t('launch.locationEmptyWorkspaces')}</div>
                ) : (
                  filteredWorkspaceRepos.map((repo) => {
                    const isSelected =
                      locationKind === 'workspace' &&
                      workspaceId === repo.workspaceId &&
                      repositoryId === repo.repositoryId;
                    const cleanRepoDir = displayPath(stripWindowsVerbatimPrefix(repo.directory));
                    return (
                      <button
                        key={repo.key}
                        type="button"
                        className={`switcher-item ${isSelected ? 'is-current' : ''}`}
                        onClick={() => handleSelectWorkspaceRepo(repo)}
                        data-testid={`launcher-ws-repo-${repo.workspaceId}-${repo.repositoryId}`}
                      >
                        <div className="switcher-item__main">
                          <div className="switcher-item__top">
                            <span className="pill pill--accent">{repo.workspaceName}</span>
                            <span className="switcher-item__title">{repo.repositoryName}</span>
                          </div>
                          <span className="meta-text mono-wrap">{cleanRepoDir}</span>
                        </div>
                        {isSelected && <IconCheck size={16} />}
                      </button>
                    );
                  })
                )}
              </div>
            )}

            {locationTab === 'custom' && (
              <div className="launcher-dir-browser" data-testid="launcher-custom-dir-browser">
                <div className="launcher-dir-input-row">
                  <input
                    type="text"
                    className="field__input"
                    value={dirInput}
                    onChange={(e) => setDirInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        e.preventDefault();
                        if (dirUnsupportedHost) {
                          handleSelectCustomDirectory(dirInput, false);
                        } else {
                          void browseDirectory(dirInput);
                        }
                      }
                    }}
                    placeholder={t('launch.customDirPlaceholder')}
                    data-testid="launcher-custom-dir-input"
                  />
                  {!dirUnsupportedHost && (
                    <button
                      type="button"
                      className="btn btn--sm btn--secondary"
                      disabled={dirLoading}
                      onClick={() => void browseDirectory(dirInput)}
                      data-testid="launcher-custom-dir-go"
                    >
                      {t('launch.customDirGo')}
                    </button>
                  )}
                </div>

                {dirUnsupportedHost && (
                  <div
                    className="launcher-dir-degraded"
                    data-testid="launcher-custom-dir-unsupported"
                  >
                    <div className="launcher-dir-degraded__head">
                      <IconAlertTriangle size={14} className="launcher-dir-degraded__icon" />
                      <span className="launcher-dir-degraded__title">
                        {t('launch.customDirUnsupportedTitle')}
                      </span>
                    </div>
                    <p className="launcher-dir-degraded__body">
                      {t('launch.customDirUnsupportedHost')}
                    </p>
                    <div className="launcher-dir-degraded__actions">
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={!dirInput.trim()}
                        onClick={() => handleSelectCustomDirectory(dirInput, false)}
                        data-testid="launcher-custom-dir-use-typed"
                      >
                        {t('launch.customDirUseTyped')}
                      </button>
                    </div>
                  </div>
                )}

                {dirError && (
                  <div
                    className="notice-box notice-box--danger"
                    role="alert"
                    data-testid="launcher-custom-dir-error"
                  >
                    {dirError}
                  </div>
                )}

                {dirLoading && <div className="muted-center">{t('common.loading')}</div>}

                {dirListing && !dirLoading && (() => {
                  const normalizedParent = displayPath(dirListing.parent);
                  const drives = dirListing.drives ?? [];
                  const activeDrivePrefix = normalizedParent.slice(0, 3).toUpperCase();
                  return (
                    <>
                      {drives.length > 1 && (
                        <div
                          className="launcher-drives-bar"
                          data-testid="launcher-custom-dir-drives"
                        >
                          <span className="launcher-drives-bar__label">
                            <IconHardDrive size={12} />
                            <span>{t('launch.customDirDrives')}</span>
                          </span>
                          <div className="launcher-drives-bar__chips">
                            {drives.map((drive) => {
                              const cleanDrive = displayPath(drive);
                              const isCurrentDrive =
                                cleanDrive.toUpperCase() === activeDrivePrefix ||
                                normalizedParent.toUpperCase().startsWith(cleanDrive.toUpperCase());
                              return (
                                <button
                                  key={cleanDrive}
                                  type="button"
                                  className={`launcher-drive-btn ${isCurrentDrive ? 'is-active' : ''}`}
                                  onClick={() => void browseDirectory(cleanDrive)}
                                  aria-label={t('launch.customDirSwitchDrive', { drive: cleanDrive })}
                                  data-testid={`launcher-drive-btn-${cleanDrive}`}
                                >
                                  {cleanDrive}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div className="launcher-dir-current">
                        <div className="launcher-dir-current__meta">
                          <span className="mono-wrap launcher-dir-current__path">
                            {normalizedParent}
                          </span>
                          {dirListing.is_git_repo && (
                            <span
                              className="pill pill--ok"
                              data-testid="launcher-custom-dir-git-badge"
                            >
                              {t('launch.customDirGitBadge')}
                            </span>
                          )}
                        </div>
                        <div className="launcher-dir-current__actions">
                          {parentDir && (
                            <button
                              type="button"
                              className="btn btn--xs btn--ghost"
                              onClick={() => void browseDirectory(parentDir)}
                              data-testid="launcher-custom-dir-up"
                            >
                              ↑ {t('launch.customDirUp')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn--xs btn--primary"
                            onClick={() =>
                              handleSelectCustomDirectory(normalizedParent, dirListing.is_git_repo)
                            }
                            data-testid="launcher-custom-dir-select"
                          >
                            {t('launch.customDirUseCurrent')}
                          </button>
                        </div>
                      </div>

                      {dirListing.truncated && (
                        <div className="field__hint">{t('launch.customDirTruncated')}</div>
                      )}

                      <div className="switcher-list">
                        {dirListing.items.length === 0 ? (
                          <div className="card card--muted">{t('launch.customDirEmpty')}</div>
                        ) : (
                          dirListing.items.map((rawSubdir) => {
                            const subdir = displayPath(rawSubdir);
                            const name = extractDirectoryBasename(subdir, subdir);
                            return (
                              <button
                                key={subdir}
                                type="button"
                                className="switcher-item"
                                onClick={() => void browseDirectory(subdir)}
                                data-testid={`launcher-custom-dir-item-${name}`}
                              >
                                <div className="switcher-item__main">
                                  <span className="switcher-item__title">{name}</span>
                                  <span className="meta-text mono-wrap">{subdir}</span>
                                </div>
                                <IconChevronRight size={14} />
                              </button>
                            );
                          })
                        )}
                      </div>
                    </>
                  );
                })()}

                {!dirListing && !dirLoading && !dirUnsupportedHost && dirInput.trim() && (
                  <div className="launcher-dir-degraded__actions">
                    <button
                      type="button"
                      className="btn btn--sm btn--secondary"
                      onClick={() => handleSelectCustomDirectory(dirInput, false)}
                      data-testid="launcher-custom-dir-use-typed"
                    >
                      {t('launch.customDirUseTyped')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </MobileSheet>

        {/* 3. Tool Picker (capability-aware) */}
        <MobileSheet
          open={activePicker?.kind === 'tool'}
          onClose={() => setActivePicker(null)}
          tall
          elevated={elevatedSubSheets}
          testId="launcher-tool-picker"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">{t('launch.toolLabel')}</h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setActivePicker(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            <div className="launcher-search-row">
              <div className="session-search-bar__input-wrap">
                <IconSearch size={14} className="session-search-bar__icon" />
                <input
                  type="search"
                  className="session-search-bar__input"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder={t('launch.toolSearchPlaceholder')}
                  data-testid="launcher-tool-search"
                />
                {pickerQuery && (
                  <button
                    type="button"
                    className="composer-menu__close"
                    onClick={() => setPickerQuery('')}
                    aria-label={t('common.close')}
                  >
                    <IconX size={13} />
                  </button>
                )}
              </div>
            </div>

            <div className="switcher-list">
              {filteredAdapters.map((adapter) => {
                const isSelected = adapter.id === toolId;
                const isPreferred = selectedProject?.preferredTool === adapter.id;
                const localMissing = targetId === 'local' && !adapter.installed;
                return (
                  <button
                    key={adapter.id}
                    type="button"
                    className={`switcher-item ${isSelected ? 'is-current' : ''} ${
                      localMissing || !adapter.launchSupported ? 'is-dimmed' : ''
                    }`}
                    onClick={() => handleSelectTool(adapter.id)}
                    data-testid={`launcher-tool-opt-${adapter.id}`}
                  >
                    <div className="switcher-item__main">
                      <div className="switcher-item__top">
                        <span className="switcher-item__title">{adapter.name}</span>
                        <span className="meta-text">{adapter.id}</span>
                        {adapter.custom && (
                          <span
                            className="pill pill--neutral"
                            data-testid={`launcher-custom-badge-${adapter.id}`}
                          >
                            {t('launcher.customAgentBadge')}
                          </span>
                        )}
                        {isPreferred && (
                          <span className="pill pill--accent">{t('launch.toolPreferred')}</span>
                        )}
                      </div>
                      <div className="launcher-tool-badges">
                        {targetId === 'local' && (
                          <span className={`pill ${adapter.installed ? 'pill--ok' : 'pill--danger'}`}>
                            {adapter.installed
                              ? t('launch.toolInstalled')
                              : t('launch.toolNotInstalled')}
                          </span>
                        )}
                        <span className={`pill ${adapter.acpSupported ? 'pill--info' : 'pill--neutral'}`}>
                          {adapter.acpSupported ? t('launch.toolAcpOk') : t('launch.toolAcpNo')}
                        </span>
                        {adapter.yoloSupported && (
                          <span className="pill pill--neutral">{t('launch.toolYoloOk')}</span>
                        )}
                        {!adapter.launchSupported && (
                          <span className="pill pill--danger">
                            {t('launch.toolLaunchUnsupported')}
                          </span>
                        )}
                      </div>
                      {!adapter.acpSupported && adapter.acpReason && (
                        <span className="meta-text">{adapter.acpReason}</span>
                      )}
                    </div>
                    {isSelected && <IconCheck size={16} />}
                  </button>
                );
              })}
            </div>
          </div>
        </MobileSheet>

        {/* 4. Git Worktree Picker (Current / Existing / New Isolated Worktree) */}
        <MobileSheet
          open={activePicker?.kind === 'worktree'}
          onClose={() => setActivePicker(null)}
          tall
          elevated={elevatedSubSheets}
          testId="launcher-worktree-picker"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">{t('launch.worktreeLabel')}</h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setActivePicker(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            <div className="switcher-list">
              <button
                type="button"
                className={`switcher-item ${worktreeChoice === 'current' ? 'is-current' : ''}`}
                onClick={() => {
                  setWorktreeChoice('current');
                  setExistingWorktreePath('');
                  setActivePicker(null);
                }}
                data-testid="launcher-wt-opt-current"
              >
                <div className="switcher-item__main">
                  <span className="switcher-item__title">{t('launch.worktreeCurrent')}</span>
                  <span className="meta-text mono-wrap">{resolvedDirectory}</span>
                </div>
                {worktreeChoice === 'current' && <IconCheck size={16} />}
              </button>

              {availableWorktrees.map((wt, idx) => {
                const isSelected =
                  worktreeChoice === 'existing' && existingWorktreePath === wt.path;
                return (
                  <button
                    key={wt.path}
                    type="button"
                    className={`switcher-item ${isSelected ? 'is-current' : ''}`}
                    onClick={() => {
                      setWorktreeChoice('existing');
                      setExistingWorktreePath(wt.path);
                      setActivePicker(null);
                    }}
                    data-wt-path={wt.path}
                    data-testid={`launcher-wt-opt-existing-${idx}`}
                  >
                    <div className="switcher-item__main">
                      <div className="switcher-item__top">
                        <span className="switcher-item__title">
                          {wt.branch ? `${wt.branch} · ` : ''}
                          {wt.name}
                        </span>
                        <span className="pill pill--neutral">{t('launch.worktreeExisting')}</span>
                      </div>
                      <span className="meta-text mono-wrap">
                        {displayPath(stripWindowsVerbatimPrefix(wt.path))}
                      </span>
                    </div>
                    {isSelected && <IconCheck size={16} />}
                  </button>
                );
              })}

              <button
                type="button"
                className={`switcher-item ${worktreeChoice === 'create' ? 'is-current' : ''}`}
                onClick={() => {
                  setWorktreeChoice('create');
                  setExistingWorktreePath('');
                }}
                data-testid="launcher-wt-opt-create"
              >
                <div className="switcher-item__main">
                  <div className="switcher-item__top">
                    <span className="switcher-item__title">{t('launch.worktreeCreate')}</span>
                    <span className="pill pill--accent">Git</span>
                  </div>
                  <span className="meta-text">{t('launch.worktreeCreateDesc')}</span>
                </div>
                {worktreeChoice === 'create' && <IconCheck size={16} />}
              </button>
            </div>

            {worktreeChoice === 'create' && (
              <div className="launcher-wt-create-panel" data-testid="launcher-wt-create-panel">
                {worktreeUnsupportedHost && (
                  <div
                    className="notice-box notice-box--warning"
                    data-testid="launcher-wt-unsupported-host"
                  >
                    {t('launch.worktreeUnsupportedHost')}
                  </div>
                )}

                {worktreePreviewLoading && (
                  <div className="meta-text">{t('launch.worktreePreviewLoading')}</div>
                )}

                {worktreePreviewError && (
                  <div className="notice-box notice-box--danger">{worktreePreviewError}</div>
                )}

                {worktreePreview && !worktreePreviewLoading && (
                  <div className="launcher-wt-preview" data-testid="launcher-wt-preview">
                    {worktreePreview.available ? (
                      <>
                        <div className="meta-text">
                          {t('launch.worktreePreviewResolved', {
                            ref:
                              worktreePreview.reference ||
                              worktreePreview.branch ||
                              worktreePreview.kind,
                            commit: worktreePreview.shortCommit || 'HEAD',
                          })}
                        </div>
                        {worktreePreview.proposedBranch && !worktreeBranch.trim() && (
                          <div className="meta-text mono-wrap">
                            {t('launch.worktreeBranchProposed', {
                              branch: worktreePreview.proposedBranch,
                            })}
                          </div>
                        )}
                        {worktreePreview.degraded && (
                          <div className="field__hint">{worktreePreview.degraded}</div>
                        )}
                      </>
                    ) : (
                      <div className="notice-box notice-box--warning">
                        {worktreePreview.reason || t('launch.guard.worktreeNonGit')}
                      </div>
                    )}
                  </div>
                )}

                <div className="field">
                  <span className="field__label">{t('launch.worktreeBaseLabel')}</span>
                  <div className="chip-scroll">
                    <button
                      type="button"
                      className={`chip ${worktreeBaseKey(worktreeBase) === 'default' ? 'is-active' : ''}`}
                      onClick={() => {
                        setWorktreeBase({ kind: 'default' });
                        setWorktreeCustomRef('');
                      }}
                      data-testid="launcher-wt-base-default"
                    >
                      {t('launch.worktreeBaseDefault')}
                    </button>
                    <button
                      type="button"
                      className={`chip ${worktreeBaseKey(worktreeBase) === 'head' ? 'is-active' : ''}`}
                      onClick={() => {
                        setWorktreeBase({ kind: 'head' });
                        setWorktreeCustomRef('');
                      }}
                      data-testid="launcher-wt-base-head"
                    >
                      {t('launch.worktreeBaseHead')}
                    </button>
                    {(worktreePreview?.candidates ?? []).slice(0, 8).map((refName) => (
                      <button
                        key={refName}
                        type="button"
                        className={`chip ${
                          worktreeBaseKey(worktreeBase) === `ref:${refName}` ? 'is-active' : ''
                        }`}
                        onClick={() => {
                          setWorktreeBase({ kind: 'reference', reference: refName });
                          setWorktreeCustomRef(refName);
                        }}
                        data-testid={`launcher-wt-base-ref-${refName}`}
                      >
                        {refName}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="field__input"
                    value={worktreeCustomRef}
                    onChange={(e) => {
                      const val = e.target.value;
                      setWorktreeCustomRef(val);
                      if (val.trim()) {
                        setWorktreeBase({ kind: 'reference', reference: val.trim() });
                      } else {
                        setWorktreeBase({ kind: 'default' });
                      }
                    }}
                    placeholder={t('launch.worktreeBaseCustomPlaceholder')}
                    data-testid="launcher-wt-base-input"
                  />
                </div>

                <label className="field">
                  <span className="field__label">{t('launch.worktreeBranchLabel')}</span>
                  <input
                    type="text"
                    className="field__input"
                    value={worktreeBranch}
                    onChange={(e) => setWorktreeBranch(e.target.value)}
                    placeholder={
                      worktreePreview?.proposedBranch || t('launch.worktreeBranchPlaceholder')
                    }
                    data-testid="launcher-wt-branch-input"
                  />
                </label>

                <button
                  type="button"
                  className="btn btn--primary btn--block"
                  onClick={() => setActivePicker(null)}
                  data-testid="launcher-wt-apply-btn"
                >
                  {t('launch.worktreeApply')}
                </button>
              </div>
            )}
          </div>
        </MobileSheet>

        {/* 5. ACP Preset Picker */}
        <MobileSheet
          open={activePicker?.kind === 'preset'}
          onClose={() => setActivePicker(null)}
          elevated={elevatedSubSheets}
          testId="launcher-preset-picker"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">{t('launch.presetLabel')}</h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setActivePicker(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            {(effectiveCatalog?.presets?.length ?? 0) > 5 && (
              <div className="launcher-search-row">
                <div className="session-search-bar__input-wrap">
                  <IconSearch size={14} className="session-search-bar__icon" />
                  <input
                    type="search"
                    className="session-search-bar__input"
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    placeholder={t('launch.presetSearchPlaceholder')}
                    data-testid="launcher-preset-search"
                  />
                  {pickerQuery && (
                    <button
                      type="button"
                      className="composer-menu__close"
                      onClick={() => setPickerQuery('')}
                      aria-label={t('common.close')}
                    >
                      <IconX size={13} />
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="switcher-list">
              <button
                type="button"
                className={`switcher-item ${!currentPresetId ? 'is-current' : ''}`}
                onClick={() => {
                  if (isPresetForResume) setResumePresetId('');
                  else setPresetId('');
                  setActivePicker(null);
                }}
                data-testid="launcher-preset-opt-none"
              >
                <div className="switcher-item__main">
                  <span className="switcher-item__title">{t('launch.presetNone')}</span>
                </div>
                {!currentPresetId && <IconCheck size={16} />}
              </button>
              {filteredPresets.map((preset) => {
                const isSelected = currentPresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`switcher-item ${isSelected ? 'is-current' : ''}`}
                    onClick={() => {
                      if (isPresetForResume) setResumePresetId(preset.id);
                      else setPresetId(preset.id);
                      setActivePicker(null);
                    }}
                    data-testid={`launcher-preset-opt-${preset.id}`}
                  >
                    <div className="switcher-item__main">
                      <span className="switcher-item__title">{preset.name}</span>
                      <span className="meta-text">
                        {preset.protocol === 'auto' ? 'ACP Auto' : 'ACP v1'}
                      </span>
                    </div>
                    {isSelected && <IconCheck size={16} />}
                  </button>
                );
              })}
            </div>
          </div>
        </MobileSheet>

        {/* 6. Pre-Launch ACP Config Selector Picker (Mode / Model / Thought Level) */}
        <MobileSheet
          open={activePicker?.kind === 'config' && Boolean(activeConfigSelectorMeta)}
          onClose={() => setActivePicker(null)}
          elevated={elevatedSubSheets}
          testId="launcher-config-picker"
        >
          {activeConfigSelectorMeta && (
            <>
              <div className="sheet__header">
                <h3 className="sheet__title">
                  {t(
                    `launch.configSelector.${activeConfigSelectorMeta.selector}` as Parameters<
                      typeof t
                    >[0],
                  )}
                </h3>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={() => setActivePicker(null)}
                >
                  {t('common.close')}
                </button>
              </div>
              <div className="sheet__body">
                {activeConfigSelectorMeta.options.length > 6 && (
                  <div className="launcher-search-row">
                    <div className="session-search-bar__input-wrap">
                      <IconSearch size={14} className="session-search-bar__icon" />
                      <input
                        type="search"
                        className="session-search-bar__input"
                        value={pickerQuery}
                        onChange={(e) => setPickerQuery(e.target.value)}
                        placeholder={t('launch.configSearchPlaceholder')}
                        data-testid="launcher-config-search"
                      />
                      {pickerQuery && (
                        <button
                          type="button"
                          className="composer-menu__close"
                          onClick={() => setPickerQuery('')}
                          aria-label={t('common.close')}
                        >
                          <IconX size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="switcher-list">
                  <button
                    type="button"
                    className={`switcher-item ${!activeConfigCurrentValue ? 'is-current' : ''}`}
                    onClick={() => {
                      setAcpInitialSettings((prev) =>
                        updatePreLaunchSetting(
                          prev,
                          activeConfigSelectorMeta.selector,
                          '',
                          activeConfigSelectorMeta.configId,
                        ),
                      );
                      setActivePicker(null);
                    }}
                    data-testid="launcher-config-opt-__default__"
                  >
                    <div className="switcher-item__main">
                      <span className="switcher-item__title">{t('launch.configDefault')}</span>
                      <span className="meta-text">{t('launch.configDefaultDesc')}</span>
                    </div>
                    {!activeConfigCurrentValue && <IconCheck size={16} />}
                  </button>
                  {activeConfigSelectorMeta.options
                    .filter(
                      (opt) =>
                        !normalizedQuery ||
                        `${opt.name} ${opt.value}`.toLowerCase().includes(normalizedQuery),
                    )
                    .map((opt) => {
                      const isSelected = activeConfigCurrentValue === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          className={`switcher-item ${isSelected ? 'is-current' : ''}`}
                          onClick={() => {
                            setAcpInitialSettings((prev) =>
                              updatePreLaunchSetting(
                                prev,
                                activeConfigSelectorMeta.selector,
                                opt.value,
                                activeConfigSelectorMeta.configId,
                              ),
                            );
                            setActivePicker(null);
                          }}
                          data-testid={`launcher-config-opt-${opt.value}`}
                        >
                          <div className="switcher-item__main">
                            <span className="switcher-item__title">{opt.name}</span>
                            {opt.name !== opt.value && (
                              <span className="meta-text mono-wrap">{opt.value}</span>
                            )}
                          </div>
                          {isSelected && <IconCheck size={16} />}
                        </button>
                      );
                    })}
                </div>
              </div>
            </>
          )}
        </MobileSheet>

        {/* 7. Read-Only History Detail Preview Modal (R7) */}
        <MobileSheet
          open={Boolean(historyDetail || detailLoading)}
          onClose={() => setHistoryDetail(null)}
          tall
          elevated={elevatedSubSheets}
          testId="launcher-history-detail-modal"
        >
          <div className="sheet__header">
            <h3 className="sheet__title">
              {historyDetail?.session.title || t('overview.historyDetailTitle')}
            </h3>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => setHistoryDetail(null)}
            >
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            {detailLoading ? (
              <div className="muted-center">{t('common.loading')}</div>
            ) : historyDetail ? (
              <div className="timeline-stack">
                <div className="meta-text mono-wrap">
                  {formatToolDisplayName(
                    historyDetail.session.toolId,
                    effectiveCatalog?.adapters,
                  )}{' '}
                  ·{' '}
                  {historyDetail.session.cwd
                    ? displayPath(stripWindowsVerbatimPrefix(historyDetail.session.cwd))
                    : '—'}{' '}
                  ·{' '}
                  {formatCompactTokens(historyDetail.totals?.total)} tokens
                </div>
                {historyDetail.messages.map((msg) => {
                  const roleKey = normalizeHistoryRole(msg.role);
                  return (
                    <div
                      key={msg.id}
                      className={`msg-bubble msg-bubble--${roleKey === 'user' ? 'user' : 'agent'}`}
                    >
                      <div className="msg-bubble__meta">
                        <span>{t(`overview.role.${roleKey}`)}</span>
                        <span>{formatTimestamp(msg.timestamp)}</span>
                      </div>
                      <div className="msg-bubble__text">{msg.text}</div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
          {historyDetail?.session.nativeId && (
            <div className="sheet__footer">
              <button
                type="button"
                className="btn btn--primary btn--block"
                onClick={() => {
                  const sess = historyDetail.session;
                  setHistoryDetail(null);
                  handleSelectResumeCard(sess, true);
                }}
                data-testid="launcher-history-detail-select-btn"
              >
                {t('launch.resumeSelectAndRestore')}
              </button>
            </div>
          )}
        </MobileSheet>
        {/* 8. Shared Read-Only Prompt Library Picker (R5, R9) */}
        <PromptPickerSheet
          open={promptPickerOpen}
          hostId={hostId}
          isConnected={capabilities.isConnected}
          elevated={elevatedSubSheets}
          onClose={() => setPromptPickerOpen(false)}
          onInsert={handleInsertPrompt}
        />
      </>
    );
  };

  // Render Status / Error / Older-host Compat banners
  const renderFeedbackBanners = () => (
    <>
      {showReadonlyOrOfflineBanner && (
        <div
          className={`notice-box ${
            capabilities.isReadOnly ? 'notice-box--warning' : 'notice-box--danger'
          }`}
          data-testid="launcher-access-banner"
        >
          {capabilities.isReadOnly
            ? t('launch.guard.readonly')
            : isRevoked
              ? t('launch.guard.revoked')
              : connectionState === 'reconnecting' || connectionState === 'host_offline'
                ? t('launch.guard.offline')
                : t('launch.guard.offline')}
        </div>
      )}

      {statusMessage && (
        <div className="notice-box notice-box--info" data-testid="launch-status">
          {statusMessage}
        </div>
      )}

      {submitError && (
        <div className="notice-box notice-box--danger launcher-error-box" role="alert" data-testid="launch-error">
          <div>{submitError}</div>
          <div className="launcher-guard-box__actions">
            {compatFallbackReq && (
              <button
                type="button"
                className="btn btn--xs btn--primary"
                disabled={submitting}
                onClick={() => {
                  const basic = buildBasicCompatLaunchRequest(compatFallbackReq);
                  void executeLaunchRequest(basic, basic.interaction, !basic.resume_native_id);
                }}
                data-testid="launcher-compat-fallback-btn"
              >
                {t('launch.olderHostCompatAction')}
              </button>
            )}
            {launchMode === 'resume' && (
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                onClick={() => {
                  setSubmitError(null);
                  setLaunchMode('new');
                }}
                data-testid="launcher-resume-fallback-new-btn"
              >
                {t('launch.resumeFallbackToNew')}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );

  // Canvas Mode (Web Wide >= 960px)
  if (variant === 'canvas') {
    return (
      <div
        className="launcher-canvas"
        data-testid="session-launcher-canvas"
        data-launcher-variant="canvas"
      >
        <div className="launcher-canvas__inner">
          <div className="launcher-canvas__header">
            <div className="launcher-canvas__title-row">
              {canReturnToSession && onBackToSession && (
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={onBackToSession}
                  data-testid="launcher-back-to-session-btn"
                >
                  <IconChevronLeft size={14} />
                  <span>{t('launch.backToSession')}</span>
                  <kbd className="kbd-hint">Esc</kbd>
                </button>
              )}
              <div className="launcher-canvas__heading">
                <h2 className="launcher-canvas__title">{t('launch.canvasTitle')}</h2>
                <p className="launcher-canvas__subtitle">{t('launch.canvasSubtitle')}</p>
              </div>
            </div>

            <div className="launcher-canvas__header-right">
              <div className="segmented segmented--compact launcher-mode-tabs">
                <button
                  type="button"
                  className={`segmented__btn ${launchMode === 'new' ? 'is-active' : ''}`}
                  onClick={() => setLaunchMode('new')}
                  data-testid="launch-mode-new"
                >
                  {t('launch.modeNew')}
                </button>
                <button
                  type="button"
                  className={`segmented__btn ${launchMode === 'resume' ? 'is-active' : ''}`}
                  onClick={() => setLaunchMode('resume')}
                  data-testid="launch-mode-resume"
                >
                  {t('launch.modeResume')}
                </button>
              </div>

              {onOpenQuickSwitcher && (
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={onOpenQuickSwitcher}
                  data-testid="launcher-canvas-switch-btn"
                >
                  <IconSearch size={13} />
                  <span>{t('session.switchTitle')}</span>
                </button>
              )}
            </div>
          </div>

          {renderFeedbackBanners()}

          {catalogLoading || fetchingCatalog ? (
            <div className="muted-center">{t('common.loading')}</div>
          ) : launchMode === 'new' ? (
            renderNewSessionBody()
          ) : (
            renderResumeView()
          )}
        </div>

        {renderPickerSheets()}
      </div>
    );
  }

  // Sheet Mode (Mobile Narrow < 960px)
  return (
    <>
      <div className="sheet__header launcher-sheet__header">
        <div className="launcher-sheet__title-wrap">
          <h2 className="sheet__title">{t('launch.title')}</h2>
          {onRefreshCatalog && capabilities.isConnected && (
            <button
              type="button"
              className={`icon-btn icon-btn--xs ${fetchingCatalog ? 'is-spinning' : ''}`}
              onClick={() => {
                setFetchingCatalog(true);
                void onRefreshCatalog().finally(() => setFetchingCatalog(false));
              }}
              aria-label={t('common.refresh')}
            >
              <IconRefresh size={13} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onClose}
          disabled={submitting}
          data-testid="launcher-sheet-close-btn"
        >
          {t('common.close')}
        </button>
      </div>

      <div className="launcher-sheet__tabs">
        <div className="segmented">
          <button
            type="button"
            className={`segmented__btn ${launchMode === 'new' ? 'is-active' : ''}`}
            onClick={() => setLaunchMode('new')}
            data-testid="launch-mode-new"
          >
            {t('launch.modeNew')}
          </button>
          <button
            type="button"
            className={`segmented__btn ${launchMode === 'resume' ? 'is-active' : ''}`}
            onClick={() => setLaunchMode('resume')}
            data-testid="launch-mode-resume"
          >
            {t('launch.modeResume')}
          </button>
        </div>
      </div>

      <div className="sheet__body launcher-sheet__body" data-launcher-variant="sheet">
        {renderFeedbackBanners()}

        {catalogLoading || fetchingCatalog ? (
          <div className="muted-center">{t('common.loading')}</div>
        ) : launchMode === 'new' ? (
          renderNewSessionBody()
        ) : (
          renderResumeView()
        )}
      </div>

      <div className="sheet__footer launcher-sheet__footer">
        <button
          type="button"
          className="btn btn--ghost"
          onClick={onClose}
          disabled={submitting}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void handleSubmit()}
          disabled={submitting || !readiness.canSubmit}
          data-testid="launch-submit-btn"
        >
          {submitting
            ? t('launch.starting')
            : launchMode === 'resume'
              ? t('launch.resumeSubmit')
              : t('launch.submit')}
        </button>
      </div>

      {renderPickerSheets()}
    </>
  );
}
