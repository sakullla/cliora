import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { attachmentErrorCode, isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { mobileSessionStore } from '../lib/mobileSessionStore';
import { extractDirectoryBasename, type CapabilitySet } from '../models/companionModels';
import {
  buildBasicCompatLaunchRequest,
  buildNewSessionRequest,
  buildResumeSessionRequest,
  evaluateLaunchReadiness,
  findToolConfigCatalog,
  hasExtendedLaunchFields,
  isRemoteHistorySession,
  launchOutcomeUnknown,
  launchPlaces,
  loadLaunchDraft,
  loadLauncherMru,
  loadObservedAcpConfigCatalog,
  mergeAcpConfigCatalogs,
  normalizeCatalogAdapters,
  resolveInitialLauncherContext,
  saveLaunchDraft,
  saveLauncherMru,
  supportsLaunchYolo,
  usableLaunchTools,
  type LaunchBlocker,
  type LaunchPlace,
  type LauncherMruRecord,
} from '../models/launcherModels';
import type {
  HistorySession,
  LaunchCatalogPayload,
  LaunchResult,
  RemoteAcpInitialSetting,
  RemoteLaunchInteraction,
} from '../types/companion';
import { ToolPicker } from './newchat/ToolPicker';
import { DirectoryPicker } from './DirectoryPicker';
import { IconBookOpen, IconChevronDown, IconComputer, IconFolder, IconImage, IconMaximize, IconMic, IconMicOff, IconPlus, IconSliders, IconX } from './Icons';
import { OptionsPage } from './newchat/OptionsPage';
import { PlacesPage } from './newchat/PlacesPage';
import { PromptSheet } from './chat/PromptSheet';
import { ResumePage } from './newchat/ResumePage';
import { launchState } from './newchat/launchState';
import { useDictation } from './newchat/useDictation';
import { refusedFiles } from '../models/draftFiles';
import { clipboardPictures } from '../models/draftPictures';
import { DraftPictures } from './DraftPictures';
import { useDraftAttachments } from './newchat/useDraftAttachments';
import { useAttachmentText } from './chat/useAttachmentText';
import { cameraAvailable } from './chat/camera';
import { BottomSheet } from './BottomSheet';
import { useWorktree } from './newchat/useWorktree';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, Page, PageHeader, Select, type SelectOption } from './ui';
import styles from './NewChatSheet.module.css';

export type InitialResumeTarget = {
  toolId: string;
  nativeSessionId: string;
  directory?: string | null;
  title?: string | null;
  projectId?: string | null;
};

type NewChatSheetProps = {
  open: boolean;
  hostId: string | null;
  computerName?: string;
  /** Set while home lists all computers: where else the session can start. */
  computers?: {
    options: SelectOption<string>[];
    onPick: (hostId: string) => void;
    takesFiles: (hostId: string) => boolean | undefined;
  } | null;
  /** Whether this computer takes files. Undefined until it answered. */
  fileUpload?: boolean;
  catalog: LaunchCatalogPayload | null;
  capabilities: CapabilitySet;
  initialResume?: InitialResumeTarget | null;
  onRefreshCatalog: () => Promise<LaunchCatalogPayload | null>;
  onLaunched: (result: LaunchResult) => void;
  /** Goes to the list of sessions, wherever this page was opened from. */
  onLookForSession: () => void;
  onClose: () => void;
};

/** `browse` lies above `places` and `resume` above `options`: Back goes one level up. */
type View = 'compose' | 'places' | 'browse' | 'options' | 'resume' | 'history';
const PARENT: Record<View, View> = {
  compose: 'compose', places: 'compose', options: 'compose', browse: 'places', resume: 'options', history: 'compose',
};

function resumeTarget(target: InitialResumeTarget): HistorySession {
  return {
    id: `resume:${target.nativeSessionId}`,
    toolId: target.toolId,
    nativeId: target.nativeSessionId,
    title: target.title || target.nativeSessionId,
    cwd: target.directory ?? null,
    model: null,
    projectId: target.projectId ?? null,
    startedAt: null,
    updatedAt: null,
    favorite: false,
    partial: false,
    stale: false,
    messageCount: 0,
    usageCount: 0,
  };
}

function recentSessions(hostId: string | null) {
  return [
    ...mobileSessionStore.getAcpSessionList(hostId).map((session) => ({
      projectId: session.projectId,
      directory: session.directory,
      toolId: session.toolId,
      updatedAt: Date.parse(session.info?.updatedAt ?? '') / 1000 || 0,
    })),
    ...mobileSessionStore.getPtySessionList(hostId).map((session) => ({
      projectId: session.projectId,
      directory: session.directory,
      toolId: session.toolId,
      updatedAt: session.startedAt ?? 0,
    })),
  ];
}

/**
 * The page of a new session: where it runs, with which tool, and the first message. Everything else is
 * behind the options button and is named here once it differs from the default.
 */
export function NewChatSheet({
  open,
  hostId,
  computerName,
  computers = null,
  fileUpload,
  catalog,
  capabilities,
  initialResume = null,
  onRefreshCatalog,
  onLaunched,
  onLookForSession,
  onClose,
}: NewChatSheetProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [catalogState, setCatalogState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<View>('compose');

  // The draft. `choice` is null until something is picked: then the last launch of this host decides.
  const [text, setText] = useState(() => loadLaunchDraft(hostId).text);
  const [choice, setChoice] = useState<LauncherMruRecord | null>(() => loadLaunchDraft(hostId).choice);
  const attachments = useDraftAttachments(hostId);
  const attachmentText = useAttachmentText();

  const [resume, setResume] = useState<HistorySession | null>(null);
  const [resumeMode, setResumeMode] = useState<RemoteLaunchInteraction | null>(null);
  const [settings, setSettings] = useState<RemoteAcpInitialSetting[]>([]);
  const [yoloFor, setYoloFor] = useState<string | null>(null);

  const [expanded, setExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const host = hostId ?? '';
  const { starting: submitting, problem, finished } = launchState.use(host);
  /** Changing something settles a failure. That a session may be running stays until the person has looked. */
  const clearFailure = useCallback(() => {
    const current = launchState.get(host).problem;
    if (current && current.kind !== 'unknown') launchState.set(host, { problem: null });
  }, [host]);
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const cameraRef = useRef<HTMLInputElement | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const insertion = useRef<{ draft: string; start: number; end: number } | null>(null);
  const insertPrompt = (body: string) => {
    const selection = insertion.current;
    const field = textRef.current;
    if (!field || launchState.get(host).starting) return;
    const old = field.value;
    const span = selection?.draft === old ? selection : { start: old.length, end: old.length };
    const before = old.slice(0, span.start);
    const after = old.slice(span.end);
    const lead = before && !/\s$/.test(before) ? '\n\n' : '';
    const trail = after && !/^\s/.test(after) ? '\n\n' : '';
    const inserted = before + lead + body;
    const next = inserted + trail + after;
    setText(next);
    requestAnimationFrame(() => {
      if (textRef.current !== field || field.value !== next) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(inserted.length, inserted.length);
    });
  };

  const dictation = useDictation((spoken) =>
    setText((prev) => (!prev || /\s$/.test(prev) || /^\s/.test(spoken) ? prev + spoken : `${prev} ${spoken}`)));
  const { stop: stopDictation, clearNotice } = dictation;

  useEffect(() => {
    saveLaunchDraft(hostId, { text, choice });
  }, [hostId, text, choice]);

  const ready = catalogState === 'ready';
  const recent = useMemo(() => (open && ready ? recentSessions(hostId) : []), [open, ready, hostId]);
  // Checked against the catalog every time, so a project or tool that is gone is never offered.
  const picked = useMemo(
    () => resolveInitialLauncherContext(catalog, choice ?? loadLauncherMru(hostId), recent),
    // A finished launch changes the stored record and closes the page.
    [catalog, choice, hostId, recent, open],
  );
  const { targetId } = picked;
  const adapters = useMemo(() => normalizeCatalogAdapters(catalog?.adapters), [catalog]);
  const places = useMemo(() => launchPlaces(catalog, targetId, recent), [catalog, targetId, recent]);
  const place = places.find((item) =>
    picked.locationKind === 'project'
      ? item.kind === 'project' && item.projectId === picked.projectId
      : picked.locationKind === 'workspace'
        && item.workspaceId === picked.workspaceId && item.repositoryId === picked.repositoryId) ?? null;
  const directory = picked.locationKind === 'custom' ? picked.customDirectory : place?.path ?? '';

  const resumeTool = resume ? adapters.find((tool) => tool.id === resume.toolId) : undefined;
  const interaction: RemoteLaunchInteraction = resume
    ? resumeMode ?? (resumeTool && !resumeTool.acpSupported ? 'terminal' : 'acp')
    : picked.interaction;
  const tools = usableLaunchTools(adapters, targetId, interaction);
  const tool = resume ? resumeTool : tools.find((item) => item.id === picked.toolId);

  // YOLO holds for exactly this tool, kind of session and place of execution. Any change clears it.
  const yoloSupported = supportsLaunchYolo(tool, interaction);
  const yoloAllowed = capabilities.canLaunchYolo && yoloSupported;
  const yoloKey = tool ? JSON.stringify([tool.id, interaction, targetId, resume?.id ?? directory]) : null;
  const yolo = yoloAllowed && yoloFor !== null && yoloFor === yoloKey;
  useEffect(() => {
    if (yoloFor !== null && !yolo) setYoloFor(null);
  }, [yoloFor, yolo]);

  const toolConfig = useMemo(
    () => findToolConfigCatalog(
      mergeAcpConfigCatalogs(catalog?.acp_config_catalog, loadObservedAcpConfigCatalog(hostId)),
      tool?.id,
    ),
    [catalog?.acp_config_catalog, hostId, tool?.id],
  );
  useEffect(() => setSettings([]), [tool?.id]);

  const worktree = useWorktree({
    hostId,
    connected: capabilities.isConnected,
    enabled: open && ready && targetId === 'local' && !resume,
    directory,
    taskText: text,
    visible: view === 'options',
  });
  const { reset: resetWorktree } = worktree;

  const refresh = useRef(onRefreshCatalog);
  refresh.current = onRefreshCatalog;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setCatalogState('loading');
    void refresh.current().then((data) => {
      if (alive) setCatalogState(data ? 'ready' : 'failed');
    });
    return () => {
      alive = false;
    };
  }, [open, retry]);

  // The connection is back: read what could not be read without it. A page that has its data stays as it is.
  const failed = useRef(false);
  failed.current = catalogState === 'failed';
  useEffect(() => {
    if (capabilities.isConnected && failed.current) setRetry((n) => n + 1);
  }, [capabilities.isConnected]);

  useEffect(() => {
    setView('compose');
    setExpanded(false);
    setResume(open && initialResume ? resumeTarget(initialResume) : null);
    setResumeMode(null);
    setYoloFor(null);
    if (open) return;
    stopDictation();
    clearNotice();
    setToolsOpen(false);
    setPromptsOpen(false);
    setAttachOpen(false);
    setSettings([]);
    resetWorktree();
  }, [open, initialResume, stopDictation, clearNotice, resetWorktree]);

  // Files wait until the computer is there and has said that it takes them, also those that came from another one.
  const { files, startWaiting } = attachments;
  useEffect(() => {
    if (fileUpload && capabilities.isConnected && files.some((file) => file.state === 'waiting')) startWaiting();
  }, [fileUpload, capabilities.isConnected, files, startWaiting]);

  // What was picked belongs to what was typed: an empty page starts from the last launch again.
  const hasDraft = Boolean(text.trim()) || attachments.count > 0 || attachments.processing;
  useEffect(() => {
    if (!open && !hasDraft) setChoice(null);
  }, [open, hasDraft]);

  // In the same task as the tap that opened the page, otherwise iOS does not show the keyboard.
  useLayoutEffect(() => {
    if (open) textRef.current?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    const field = textRef.current;
    if (field && field.selectionStart === field.value.length) field.scrollTop = field.scrollHeight;
  }, [expanded, view]);

  // The draft was used up, perhaps by a start from before this page was left and opened again.
  const seenFinished = useRef(finished);
  useEffect(() => {
    if (seenFinished.current === finished) return;
    seenFinished.current = finished;
    setText('');
    setChoice(null);
    setResume(null);
    setYoloFor(null);
  }, [finished]);

  // An offer to start without some options is about what was sent. Leaving the page is not a change.
  const draftKey = JSON.stringify([
    choice, resume?.id, interaction, settings, yoloFor, text, attachments.images.map((item) => item.id),
    worktree.choice, worktree.existingPath, worktree.base, worktree.branch,
  ]);
  const seenDraft = useRef<string | null>(null);
  useEffect(() => {
    const changed = seenDraft.current !== null && seenDraft.current !== draftKey;
    seenDraft.current = open ? draftKey : null;
    if (open && changed && launchState.get(host).problem?.kind === 'compat') launchState.set(host, { problem: null });
  }, [open, draftKey, host]);

  const change = useCallback((patch: Partial<LauncherMruRecord>) => {
    clearFailure();
    setChoice({
      targetId: picked.targetId,
      locationKind: picked.locationKind,
      projectId: picked.projectId || null,
      workspaceId: picked.workspaceId || null,
      repositoryId: picked.repositoryId || null,
      directory: directory || null,
      toolId: picked.toolId,
      interaction: picked.interaction,
      presetId: picked.presetId || null,
      updatedAt: Date.now(),
      ...patch,
    });
  }, [picked, directory, clearFailure]);

  const leaveWorktree = () => {
    // Existing worktrees are those of the repository that was left.
    if (worktree.choice === 'existing') resetWorktree();
  };
  const pickPlace = (next: LaunchPlace) => {
    leaveWorktree();
    change({
      locationKind: next.kind,
      projectId: next.projectId,
      workspaceId: next.workspaceId,
      repositoryId: next.repositoryId,
      directory: next.path,
    });
    setView('compose');
  };
  const pickFolder = (path: string) => {
    leaveWorktree();
    change({ locationKind: 'custom', projectId: null, workspaceId: null, repositoryId: null, directory: path });
    setView('compose');
  };
  const pickTarget = (id: string) => {
    resetWorktree();
    change({
      targetId: id, locationKind: 'project', projectId: null, workspaceId: null, repositoryId: null, directory: null,
    });
  };
  /** What was written goes along. Project and tool belong to the computer that is left. */
  const pickComputer = (next: string) => {
    stopDictation();
    if (text.trim()) {
      const draft = loadLaunchDraft(next);
      saveLaunchDraft(next, { ...draft, text: draft.text.trim() ? `${draft.text.trimEnd()}\n\n${text}` : text });
      saveLaunchDraft(hostId, { text: '', choice: null });
    }
    attachments.moveTo(next, computerName || t('common.local'), computers?.takesFiles(next));
    computers?.onPick(next);
  };
  const switchInteraction = (mode: RemoteLaunchInteraction) => {
    setYoloFor(null);
    clearFailure();
    if (resume) setResumeMode(mode);
    else change({ interaction: mode });
  };
  const pickResume = (session: HistorySession | null) => {
    setResume(session);
    setResumeMode(null);
    setYoloFor(null);
    clearFailure();
    setView('compose');
  };

  const { blockers, canSubmit } = evaluateLaunchReadiness({
    mode: resume ? 'resume' : 'new',
    capabilities,
    targetId,
    interaction,
    permMode: yolo ? 'yolo' : 'normal',
    adapter: tool ?? null,
    toolId: tool?.id ?? '',
    hasLocation: Boolean(directory),
    attachmentCount: attachments.count,
    worktreeChoice: worktree.choice,
    isGitRepo: !worktree.error?.final,
    resumeSession: resume,
    resumeIsRemote: isRemoteHistorySession(resume),
    resumeFollowUpPrompt: text,
  });
  const imagesRefused = Boolean(resume) && attachments.count > 0;
  const sendsFiles = files.length > 0 && !resume && interaction === 'acp';
  const filesRefused = sendsFiles && (targetId !== 'local' || fileUpload === false);
  const canStart =
    capabilities.canLaunchNormal && ready && Boolean(hostId) && !submitting && canSubmit && !imagesRefused
    && !attachments.processing && !filesRefused && attachments.filesReady && problem?.kind !== 'unknown';

  /** `basic` leaves out what an older desktop does not know. */
  const start = async (basic = false) => {
    if (!hostId || !canStart || launchState.get(host).starting) return;
    stopDictation();
    launchState.set(host, { starting: true, problem: null });
    const permMode = yolo ? 'yolo' : 'normal';
    const local = targetId === 'local';
    const full = resume
      ? buildResumeSessionRequest({
          session: resume, interaction, presetId: picked.presetId || null, permMode, followUpPrompt: text, catalog,
        })
      : buildNewSessionRequest({
          toolId: tool!.id,
          interaction,
          targetId,
          locationKind: picked.locationKind,
          projectId: picked.projectId || null,
          workspaceId: picked.workspaceId || null,
          repositoryId: picked.repositoryId || null,
          directory,
          worktreeChoice: local ? worktree.choice : 'current',
          existingWorktreePath: worktree.existingPath || null,
          worktreeBase: worktree.base,
          worktreeBranch: worktree.branch,
          presetId: picked.presetId || null,
          permMode,
          initialPrompt: text,
          attachments: attachments.forRequest(),
          acpInitialSettings: settings,
          catalogEntry: toolConfig,
        });
    const request = basic ? buildBasicCompatLaunchRequest(full) : full;
    try {
      const result = await remoteRpc.launchSession(request, hostId);
      if (!resume) {
        // The permission mode is left out on purpose: YOLO is a decision for one session.
        saveLauncherMru(hostId, {
          targetId,
          locationKind: picked.locationKind,
          projectId: picked.projectId || null,
          workspaceId: picked.workspaceId || null,
          repositoryId: picked.repositoryId || null,
          directory,
          toolId: request.tool_id,
          interaction,
          presetId: picked.presetId || null,
          updatedAt: Date.now(),
        });
      }
      // Written here as well: after a host switch this page is gone and its effects do not run.
      saveLaunchDraft(hostId, { text: '', choice: null });
      attachments.sent();
      launchState.set(host, { starting: false, problem: null, finished: launchState.get(host).finished + 1 });
      onLaunched(result);
    } catch (err) {
      const failure = normalizeCommandError(err);
      const fileCode = attachmentErrorCode(err);
      const again = refusedFiles(err);
      if (again) await attachments.markRefused(again);
      else if (launchOutcomeUnknown(failure)) attachments.markOffered();
      // An earlier start whose answer was lost has used them: there may be a session already.
      if (fileCode === 'attachment_already_sent') {
        launchState.set(host, { starting: false, problem: { kind: 'unknown' } });
        return;
      }
      launchState.set(host, {
        starting: false,
        problem: !basic && isUnsupportedHostMethodError(err) && hasExtendedLaunchFields(request)
          ? { kind: 'compat' }
          : launchOutcomeUnknown(failure) ? { kind: 'unknown' } : {
            kind: 'failed', text: fileCode ? t(`chat.file.problem.${fileCode}`) : errorText(err),
          },
      });
    }
  };

  const back = useCallback(() => setView((current) => PARENT[current]), []);
  useBackHandler(BACK_PRIORITY.SESSION, open, onClose, { swipeBack: true, id: 'new-chat-screen' });
  // One layer per level, so that quick Backs leave the page and not the app.
  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, open && view !== 'compose', back, {
    swipeBack: true, id: 'new-chat-level-1',
  });
  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW + 1, open && (view === 'browse' || view === 'resume'), back, {
    swipeBack: true, id: 'new-chat-level-2',
  });

  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, open && view === 'compose' && expanded, () => setExpanded(false), {
    swipeBack: true, id: 'new-chat-editor',
  });

  if (!open) return null;

  const presets = interaction === 'acp' ? catalog?.presets ?? [] : [];
  const hosts = (catalog?.remote_targets ?? []).filter((item) => item.enabled !== false);

  if (view === 'places' && ready) {
    return (
      <PlacesPage
        key={targetId}
        places={places}
        currentKey={place?.key ?? null}
        path={directory}
        onPick={pickPlace}
        onPath={pickFolder}
        onBrowse={() => setView('browse')}
        onBack={back}
      />
    );
  }
  if (view === 'browse' && ready && hostId) {
    return (
      <DirectoryPicker
        hostId={hostId}
        targetId={targetId}
        initialPath={
          (picked.locationKind === 'custom' && directory)
          || (targetId === 'local' && catalog?.home_directory) || '~'
        }
        onSelect={pickFolder}
        onBack={back}
      />
    );
  }
  if ((view === 'resume' || view === 'history') && hostId) {
    return <ResumePage hostId={hostId} current={resume} catalog={catalog?.adapters}
      online={capabilities.isConnected} onPick={pickResume} onBack={back} />;
  }
  if (view === 'options' && ready) {
    return (
      <OptionsPage
        yolo={{
          on: yolo,
          allowed: capabilities.canLaunchYolo,
          supported: yoloSupported,
          onChange: (next) => setYoloFor(next ? yoloKey : null),
        }}
        target={!resume && hosts.length > 0 ? {
          value: targetId,
          options: [
            { value: 'local', label: t('common.local') },
            ...hosts.map((item) => ({ value: item.id, label: item.name || item.host || item.id })),
          ],
          onChange: pickTarget,
        } : null}
        worktree={!resume && targetId === 'local' ? { state: worktree, existing: place?.worktrees ?? [] } : null}
        preset={presets.length > 0 ? {
          value: picked.presetId,
          options: [
            { value: '', label: t('launch.presetNone') },
            ...presets.map((item) => ({ value: item.id, label: item.name })),
          ],
          onChange: (id) => change({ presetId: id || null }),
        } : null}
        settings={!resume && interaction === 'acp' && toolConfig
          ? { catalog: toolConfig, value: settings, onChange: setSettings }
          : null}
        resumeTitle={resume ? resume.title || resume.nativeId : null}
        onOpenResume={() => setView('resume')}
        onBack={back}
      />
    );
  }

  const changed = [
    !resume && targetId !== 'local' && (hosts.find((item) => item.id === targetId)?.name || targetId),
    !resume && targetId === 'local' && worktree.choice === 'create'
      && (worktree.branch.trim()
        ? t('newChat.changedBranch', { branch: worktree.branch.trim() })
        : t('newChat.worktreeCreate')),
    !resume && targetId === 'local' && worktree.choice === 'existing' && t('newChat.changedWorktree', {
      name: place?.worktrees.find((item) => item.path === worktree.existingPath)?.branch
        || extractDirectoryBasename(worktree.existingPath),
    }),
    presets.find((item) => item.id === picked.presetId)?.name,
    ...(resume || interaction !== 'acp' ? [] : settings.map((item) =>
      toolConfig?.selectors.find((s) => s.selector === item.selector)
        ?.options.find((o) => o.value === item.value)?.name ?? item.value)),
  ].filter(Boolean).join(' · ');

  const blockerText = (blocker: LaunchBlocker): string | null => {
    const reason = blocker.detail ? `: ${blocker.detail}` : '';
    switch (blocker.code) {
      case 'readonly': return t('launch.guard.readonly');
      case 'offline': return t('launch.guard.offline');
      case 'tool_missing': return t(interaction === 'acp' ? 'newChat.noAgents' : 'newChat.noTerminal');
      case 'acp_unsupported': return t('launch.guard.acpUnsupported', { reason });
      case 'remote_acp_refused': return t('launch.guard.remoteAcpRefused', { reason });
      case 'pty_attachments_unsupported': return t('newChat.imagesTerminal');
      case 'remote_pty_followup_unsupported': return t('launch.guard.remotePtyFollowUp');
      case 'worktree_create_non_git': return worktree.error?.text ?? null;
      // The row of the project says it.
      default: return null;
    }
  };
  const blocker = blockers.find((item) => blockerText(item));

  const notices: Array<{
    id: string;
    text: string;
    tone?: 'problem' | 'warning';
    action?: [string, () => void];
    /** A second answer, in words or as a cross. */
    dismiss?: { label?: string; run: () => void };
  }> = [];
  if (yolo) {
    notices.push({
      id: 'yolo-notice', text: t('newChat.yoloOn'), tone: 'warning', action: [t('newChat.turnOff'), () => setYoloFor(null)],
    });
  }
  if (catalogState === 'failed' && capabilities.isConnected) {
    notices.push({
      id: 'catalog', text: t('newChat.catalogFailed'), tone: 'problem',
      action: [t('common.retry'), () => setRetry((n) => n + 1)],
    });
  } else if (blocker && (ready || blocker.code === 'offline' || blocker.code === 'readonly')) {
    notices.push({
      id: 'blocker', text: blockerText(blocker)!,
      action:
        blocker.code === 'pty_attachments_unsupported' || blocker.action === 'clear_attachments'
          ? [t(files.length ? 'newChat.clearAttachments' : 'launch.guard.clearImages'), attachments.clear]
          : blocker.action === 'switch_to_acp'
            ? [t('launch.guard.switchToAcp'), () => switchInteraction('acp')]
            : blocker.action === 'switch_to_pty'
              ? [t('launch.guard.switchToPty'), () => switchInteraction('terminal')]
              : undefined,
    });
  }
  if (ready && !resume && picked.unavailable) {
    notices.push({ id: 'place-missing', text: t('newChat.placeMissing', { path: picked.unavailable }), tone: 'warning' });
  }
  if (worktree.error && !worktree.error.final && capabilities.isConnected) {
    notices.push({ id: 'worktree-check', text: worktree.error.text, action: [t('common.retry'), worktree.retry] });
  }
  if (filesRefused) {
    notices.push({
      id: 'files-refused', text: t(targetId !== 'local' ? 'newChat.filesRemote' : 'newChat.filesOldHost'),
      action: [t('newChat.clearFiles'), attachments.clearFiles],
    });
  }
  if (attachments.left) {
    const { computer, names } = attachments.left;
    notices.push({
      id: 'attachments-left', text: t('newChat.attachmentsLeft', { computer, names: attachmentText.names(names) }),
      tone: 'warning', dismiss: { run: attachments.dismissLeft },
    });
  }
  if (attachments.processing) {
    notices.push({ id: 'images-processing', text: t('newChat.imagesProcessing'), action: [t('common.cancel'), attachments.cancel] });
  }
  if (imagesRefused && blocker?.code !== 'pty_attachments_unsupported') {
    notices.push({ id: 'images', text: t('newChat.imagesResume'), action: [
      t(files.length ? 'newChat.clearAttachments' : 'launch.guard.clearImages'), attachments.clear,
    ] });
  }
  if (attachments.issues.length) {
    notices.push({
      id: 'attach', text: attachmentText.issues(attachments.issues), tone: 'problem', dismiss: { run: attachments.dismissIssues },
    });
  }
  if (dictation.notice) {
    notices.push({ id: 'voice-notice', text: dictation.notice, tone: 'problem', dismiss: { run: clearNotice } });
  }
  if (problem) {
    notices.push({
      id: 'problem',
      text: problem.kind === 'failed'
        ? problem.text
        : t(problem.kind === 'compat' ? 'launch.olderHostCompatHint' : 'newChat.outcomeUnknown'),
      tone: 'problem',
      dismiss: {
        label: problem.kind === 'unknown' ? t('newChat.looked') : undefined,
        run: () => launchState.set(host, { problem: null }),
      },
      action: problem.kind === 'compat'
        ? [t('launch.olderHostCompatAction'), () => void start(true)]
        : problem.kind === 'unknown'
          ? [t('newChat.lookForSession'), onLookForSession]
          : interaction === 'acp' && tool?.launchSupported && !tool.custom
          ? [t('launch.guard.switchToPty'), () => switchInteraction('terminal')]
          : undefined,
    });
  }

  /** With pictures as the only kind there is nothing to choose. */
  const choosesKind = Boolean(fileUpload) || cameraAvailable();
  const pick = (input: HTMLInputElement, add: (picked: File[]) => Promise<void>) => {
    const picked = Array.from(input.files ?? []);
    input.value = '';
    if (picked.length) void add(picked);
  };
  const attachThen = (input: { current: HTMLInputElement | null }) => () => {
    setAttachOpen(false);
    input.current?.click();
  };

  const computer = computerName || t('common.local');
  const where = resume ? extractDirectoryBasename(resume.cwd) : place?.name ?? extractDirectoryBasename(directory);
  const editorTitle = [where, tool?.name].filter(Boolean).join(' · ');
  return (
    <Page
      testId="new-chat-sheet"
      contentClassName={styles.writingArea}
      header={(
        <PageHeader
          title={expanded && editorTitle ? editorTitle : t('newChat.title')}
          onBack={expanded ? () => setExpanded(false) : onClose}
          backTestId="new-chat-back-btn"
          actions={expanded ? (
            <button className={styles.link} type="button" onClick={() => setExpanded(false)} data-testid="new-chat-collapse">
              {t('newChat.doneEditing')}
            </button>
          ) : (
            <>
              <Select<RemoteLaunchInteraction>
                label={t('newChat.kind')}
                value={interaction}
                options={[
                  { value: 'acp', label: t('newChat.chat'), note: t('newChat.chatNote') },
                  { value: 'terminal', label: t('newChat.terminal'), note: t('newChat.terminalNote') },
                ]}
                onChange={switchInteraction}
                disabled={!ready || submitting}
                testId="new-chat-mode"
              />
              <IconButton
                label={t('newChat.options')}
                onClick={() => setView('options')}
                disabled={!ready || submitting}
                testId="new-chat-more-options-btn"
              >
                <IconSliders size={20} />
              </IconButton>
            </>
          )}
        />
      )}
      footer={(
        <div className={styles.dock}>
          <div className={styles.notices}>
            {notices.map((notice) => (
              <div
                key={notice.id}
                className={`${styles.notice} ${notice.tone ? styles[notice.tone] : ''} ${notice.dismiss?.label ? styles.stacked : ''}`}
                role={notice.tone === 'problem' ? 'alert' : 'status'}
                data-testid={`new-chat-${notice.id}`}
              >
                {/* One reason per line when several files were not taken. */}
                <span style={{ whiteSpace: 'pre-line' }}>{notice.text}</span>
                {notice.action && (
                  <button
                    type="button"
                    className={styles.link}
                    disabled={submitting || (notice.id === 'problem' && problem?.kind === 'compat' && !canStart)}
                    onClick={notice.action[1]}
                    data-testid={notice.id === 'problem' && problem?.kind === 'compat'
                      ? 'new-chat-basic-compat-btn'
                      : `new-chat-${notice.id}-action`}
                  >
                    {notice.action[0]}
                  </button>
                )}
                {notice.dismiss && (notice.dismiss.label ? (
                  <button
                    type="button"
                    className={styles.link}
                    onClick={notice.dismiss.run}
                    data-testid={`new-chat-${notice.id}-dismiss`}
                  >
                    {notice.dismiss.label}
                  </button>
                ) : (
                  <IconButton
                    label={t('common.close')}
                    onClick={notice.dismiss.run}
                    testId={`new-chat-${notice.id}-dismiss`}
                  >
                    <IconX size={16} />
                  </IconButton>
                ))}
              </div>
            ))}
            {dictation.listening && (
              <div className={styles.notice} role="status" data-testid="new-chat-voice-status">
                <span className={styles.listening} aria-hidden="true" />
                <span>{dictation.interim || t('newChat.listening')}</span>
              </div>
            )}
          </div>
          <DraftPictures
            launch
            images={attachments.images}
            files={files}
            disabled={submitting || attachments.processing}
            onRemove={attachments.removePicture}
            onRemoveFile={attachments.removeFile}
            onRetryFile={attachments.retryFile}
          />
          {computers && hostId && !resume && (
            <div className={styles.computerPick}>
              <span>{t('newChat.computer')}</span>
              <Select
                label={t('newChat.computer')}
                value={hostId}
                options={computers.options}
                onChange={pickComputer}
                disabled={submitting || attachments.processing}
                testId="new-chat-computer"
              />
            </div>
          )}
          <div className={styles.bar}>
            {interaction === 'acp' && !resume && (
              <>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(event) => pick(event.target, attachments.addPictures)}
                  data-testid="new-chat-image-input"
                />
                <input
                  ref={cameraRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  hidden
                  onChange={(event) => pick(event.target, attachments.addPictures)}
                  data-testid="new-chat-camera-input"
                />
                {fileUpload && targetId === 'local' && (
                  <input
                    ref={uploadRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => pick(event.target, attachments.addFiles)}
                    data-testid="new-chat-file-input"
                  />
                )}
                <IconButton
                  label={t(choosesKind ? 'chat.add' : 'launch.attachImage')}
                  onClick={() => (choosesKind ? setAttachOpen(true) : fileRef.current?.click())}
                  disabled={submitting || attachments.processing}
                  testId="new-chat-attach-image-btn"
                >
                  {choosesKind ? <IconPlus size={20} /> : <IconImage size={20} />}
                </IconButton>
              </>
            )}
            <IconButton
              label={t('prompt.insertButtonLabel')}
              onClick={() => {
                const field = textRef.current;
                if (field) insertion.current = { draft: field.value, start: field.selectionStart, end: field.selectionEnd };
                setPromptsOpen(true);
              }}
              disabled={submitting || !capabilities.isConnected}
              testId="new-chat-prompt-picker-btn"
            >
              <IconBookOpen size={20} />
            </IconButton>
            <IconButton
              label={t(dictation.listening ? 'chat.voiceStop' : 'chat.voiceStart')}
              onClick={dictation.toggle}
              disabled={submitting}
              testId="new-chat-voice-btn"
            >
              {dictation.listening ? <IconMicOff size={20} /> : <IconMic size={20} />}
            </IconButton>
            <Button
              variant="primary"
              className={styles.start}
              disabled={!canStart}
              onClick={() => void start()}
              data-testid="new-chat-submit-btn"
            >
              {submitting
                ? t('newChat.starting')
                : t(resume ? 'launch.resumeSubmit' : interaction === 'acp' ? 'newChat.start' : 'newChat.startTerminal')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className={styles.compose} data-expanded={expanded || undefined}>
        <div className={styles.targetLine}>
          <span className={styles.computer} title={computer} aria-label={t('newChat.target', { computer })}>
            <IconComputer size={17} />
            <span>{computer}</span>
          </span>
          {!expanded && !resume && hostId && (
            <button type="button" className={styles.link} onClick={() => setView('history')}
              disabled={submitting} data-testid="new-chat-resume-quick">{t('newChat.pastShort')}</button>
          )}
        </div>
        {!expanded && (resume ? (
          <div className={styles.resume} data-testid="new-chat-resume-banner">
            <ListRow
              title={resume.title || resume.nativeId}
              note={[t('newChat.resuming'), extractDirectoryBasename(resume.cwd)].filter(Boolean).join(' · ')}
              icon={<ToolIcon toolId={resume.toolId} size={24} />}
            />
            <button
              type="button"
              className={styles.link}
              disabled={submitting}
              onClick={() => pickResume(null)}
              data-testid="new-chat-clear-resume-btn"
            >
              {t('common.cancel')}
            </button>
          </div>
        ) : (
          <ListGroup inset rowsClassName={styles.destinations}>
            <ListRow
              title={ready
                ? place?.name ?? (extractDirectoryBasename(directory) || directory || t('newChat.chooseProject'))
                : t(catalogState === 'failed' ? 'newChat.project' : 'newChat.loading')}
              note={ready && directory ? <span className={styles.directory}>{directory}</span> : undefined}
              wrapNote={place?.duplicate}
              icon={<IconFolder size={24} />}
              end={<IconChevronDown size={16} />}
              disabled={!ready || submitting}
              onClick={() => setView('places')}
              testId="new-chat-project"
            />
            {tool && ready && (
              <ListRow
                title={tool.name}
                icon={<ToolIcon toolId={tool.id} size={24} />}
                end={<IconChevronDown size={16} />}
                disabled={submitting}
                onClick={() => setToolsOpen(true)}
                testId="new-chat-tool"
              />
            )}
          </ListGroup>
        ))}
        {ready && changed && !expanded && (
          <button
            type="button"
            className={styles.changed}
            disabled={submitting}
            onClick={() => setView('options')}
            aria-label={`${t('newChat.options')}: ${changed}`}
            data-testid="new-chat-changed"
          >
            {changed}
          </button>
        )}
        <div className={styles.editor}>
          <div className={styles.messageTools}>
            <span>{t('newChat.prompt')}</span>
            {text && <span className={styles.count}>{t('newChat.draftLength', { count: Array.from(text).length })}</span>}
            {!expanded && (
              <IconButton label={t('newChat.expandEditor')} testId="new-chat-expand" onClick={() => {
                setExpanded(true);
                textRef.current?.focus({ preventScroll: true });
              }}><IconMaximize size={18} /></IconButton>
            )}
          </div>
          <textarea
            ref={textRef}
            rows={1}
            className={styles.message}
            value={text}
            readOnly={submitting}
            onChange={(event) => setText(event.target.value)}
            onPaste={event => {
              if (submitting || resume || interaction !== 'acp') return;
              const files = clipboardPictures(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              void attachments.addPictures(files);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canStart) {
                event.preventDefault();
                void start();
              }
            }}
            placeholder={t(resume
              ? 'newChat.resumePlaceholder'
              : interaction === 'acp' ? 'newChat.promptPlaceholder' : 'newChat.promptPlaceholderTerminal')}
            aria-label={t('newChat.prompt')}
            data-testid="new-chat-prompt-input"
          />
        </div>
      </div>

      {toolsOpen && (
        <ToolPicker tools={tools} current={tool?.id} onClose={() => setToolsOpen(false)}
          onPick={id => {
            setToolsOpen(false);
            if (id !== tool?.id) {
              setYoloFor(null);
              change({ toolId: id });
            }
          }} />
      )}
      <BottomSheet open={attachOpen} onClose={() => setAttachOpen(false)} title={t('chat.add')} testId="new-chat-attach-sheet">
        <ListGroup>
          {cameraAvailable() && (
            <ListRow title={t('chat.add.photo')} onClick={attachThen(cameraRef)} testId="new-chat-attach-photo" />
          )}
          <ListRow title={t('chat.add.image')} onClick={attachThen(fileRef)} testId="new-chat-attach-picture" />
          {fileUpload && (targetId === 'local' ? (
            <ListRow title={t('chat.add.upload')} end={t('chat.add.uploadNote')} onClick={attachThen(uploadRef)} testId="new-chat-attach-file" />
          ) : (
            <ListRow title={t('chat.add.upload')} note={t('newChat.filesRemote')} wrapNote testId="new-chat-attach-file-unavailable" />
          ))}
        </ListGroup>
      </BottomSheet>
      <PromptSheet
        launch
        connected={capabilities.isConnected}
        open={promptsOpen}
        hostId={hostId}
        onInsert={insertPrompt}
        onClose={() => setPromptsOpen(false)}
      />
    </Page>
  );
}
