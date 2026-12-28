import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { processImageAttachmentFile } from '../lib/imageAttachmentCompressor';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  extractDirectoryBasename,
  validateImageAttachment,
  type CapabilitySet,
} from '../models/companionModels';
import {
  buildBasicCompatLaunchRequest,
  buildNewSessionRequest,
  buildResumeSessionRequest,
  extractTargetProjects,
  findToolConfigCatalog,
  hasExtendedLaunchFields,
  loadObservedAcpConfigCatalog,
  mergeAcpConfigCatalogs,
  normalizeCatalogAdapters,
  supportsLaunchYolo,
  updatePreLaunchSetting,
} from '../models/launcherModels';
import type {
  HistorySession,
  LaunchCatalogPayload,
  LaunchResult,
  RemoteAcpAttachment,
  RemoteAcpInitialSetting,
  RemoteLaunchRequest,
  RemotePromptSummary,
  RemoteWorktreeBase,
  WorktreeBasePreview,
} from '../types/companion';
import { DirectoryPicker } from './DirectoryPicker';
import {
  IconBookOpen,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconFolder,
  IconImage,
  IconMic,
  IconMicOff,
  IconX,
} from './Icons';
import { Page, PageHeader } from './ui';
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
  catalog: LaunchCatalogPayload | null;
  capabilities: CapabilitySet;
  initialResume?: InitialResumeTarget | null;
  onRefreshCatalog: () => Promise<LaunchCatalogPayload | null>;
  onLaunched: (result: LaunchResult) => void;
  onClose: () => void;
};

type LocalImageAttachment = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
};

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtorLike = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtorLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtorLike;
    webkitSpeechRecognition?: SpeechRecognitionCtorLike;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function NewChatSheet({
  open,
  hostId,
  catalog,
  capabilities,
  initialResume = null,
  onRefreshCatalog,
  onLaunched,
  onClose,
}: NewChatSheetProps) {
  const { t, locale } = useMobileI18n();
  const [catalogState, setCatalogState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [retry, setRetry] = useState(0);
  const [browsing, setBrowsing] = useState(false);

  // Target & location state
  const [targetId, setTargetId] = useState<string>('local');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [pathDraft, setCustomPath] = useState<string | null>(null);

  // Tool, interaction & permissions
  const [selectedToolId, setSelectedToolId] = useState<string>('');
  const [interaction, setInteraction] = useState<'acp' | 'terminal'>('acp');
  const [yoloTool, setYoloTool] = useState<string | null>(null);

  // Progressive disclosure ("More options")
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Git Worktree options
  const [worktreeChoice, setWorktreeChoice] = useState<'current' | 'existing' | 'create'>('current');
  const [existingWorktreePath, setExistingWorktreePath] = useState<string>('');
  const [worktreeBaseKind, setWorktreeBaseKind] = useState<'default' | 'head' | 'reference'>('default');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState('');
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [worktreePreview, setWorktreePreview] = useState<WorktreeBasePreview | null>(null);
  const [worktreePreviewLoading, setWorktreePreviewLoading] = useState(false);
  const [worktreePreviewError, setWorktreePreviewError] = useState<string | null>(null);

  // Resume history state
  const [historyItems, setHistoryItems] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedResume, setSelectedResume] = useState<HistorySession | null>(null);

  // Preset & initial ACP config selectors
  const [selectedPresetId, setSelectedPresetId] = useState<string>('');
  const [initialSettings, setInitialSettings] = useState<RemoteAcpInitialSetting[]>([]);

  // Prompt, attachments, prompt templates & voice dictation
  const [promptText, setPromptText] = useState('');
  const [attachments, setAttachments] = useState<LocalImageAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [promptPickerOpen, setPromptPickerOpen] = useState(false);
  const [promptQuery, setPromptQuery] = useState('');
  const [promptTemplates, setPromptTemplates] = useState<RemotePromptSummary[]>([]);
  const [promptTemplatesLoading, setPromptTemplatesLoading] = useState(false);
  const [promptTemplatesError, setPromptTemplatesError] = useState<string | null>(null);
  const [insertingPromptId, setInsertingPromptId] = useState<string | null>(null);

  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceInterim, setVoiceInterim] = useState('');
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingCompatRequest, setPendingCompatRequest] = useState<RemoteLaunchRequest | null>(
    null,
  );

  const stopVoiceDictation = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // ignore stop race
      }
    }
    setVoiceListening(false);
    setVoiceInterim('');
  }, []);

  useEffect(() => {
    if (!open) {
      stopVoiceDictation();
      setInteraction('acp');
      setYoloTool(null);
      setBrowsing(false);
      setCatalogState('loading');
      setShowAdvanced(false);
      setPromptPickerOpen(false);
      setAttachError(null);
      setVoiceNotice(null);
      setWorktreeChoice('current');
      setWorktreeBranch('');
      setWorktreePreview(null);
      setWorktreePreviewError(null);
      setSelectedResume(null);
      setSelectedPresetId('');
      setInitialSettings([]);
      setTargetId('local');
      setPendingCompatRequest(null);
      return;
    }

    let active = true;
    setError(null);
    setPendingCompatRequest(null);
    setCatalogState('loading');

    if (initialResume) {
      setShowAdvanced(true);
      setInteraction('acp');
      setSelectedToolId(initialResume.toolId);
      setYoloTool(null);
      setSelectedResume({
        id: `resume:${initialResume.nativeSessionId}`,
        toolId: initialResume.toolId,
        nativeId: initialResume.nativeSessionId,
        title: initialResume.title || initialResume.nativeSessionId,
        cwd: initialResume.directory ?? null,
        model: null,
        projectId: initialResume.projectId ?? null,
        startedAt: null,
        updatedAt: null,
        favorite: false,
        partial: false,
        stale: false,
        messageCount: 0,
        usageCount: 0,
      });
    }

    void onRefreshCatalog().then((data) => {
      if (active) setCatalogState(data ? 'ready' : 'failed');
    });
    return () => {
      active = false;
    };
  }, [open, retry, onRefreshCatalog, initialResume, stopVoiceDictation]);

  useEffect(() => {
    return () => {
      stopVoiceDictation();
    };
  }, [stopVoiceDictation]);

  const remoteTargets = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const rt of catalog?.remote_targets ?? []) {
      if (rt.enabled === false) continue;
      if (!rt.id || seen.has(rt.id)) continue;
      seen.add(rt.id);
      out.push({ id: rt.id, label: rt.name || rt.host || rt.id });
    }
    for (const p of catalog?.projects ?? []) {
      if (p.isRemote && p.targetId && !seen.has(p.targetId)) {
        seen.add(p.targetId);
        out.push({ id: p.targetId, label: p.targetId });
      }
    }
    return out;
  }, [catalog]);

  const projects = useMemo(
    () => extractTargetProjects(catalog, targetId),
    [catalog, targetId],
  );

  const allAdapters = useMemo(
    () => normalizeCatalogAdapters(catalog?.adapters ?? []),
    [catalog],
  );

  const adapters = useMemo(
    () =>
      allAdapters.filter(
        (a) =>
          a.launchSupported &&
          (targetId !== 'local' || a.installed) &&
          (interaction === 'acp'
            ? a.acpSupported && (targetId === 'local' || !a.remoteAcpRefusal)
            : !a.custom),
      ),
    [allAdapters, interaction, targetId],
  );

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? projects[0];
  const selectedTool = selectedResume
    ? allAdapters.find((tool) => tool.id === selectedResume.toolId)
    : adapters.find((tool) => tool.id === selectedToolId) ?? adapters[0];
  const supportsYolo = supportsLaunchYolo(selectedTool, interaction);
  const allowYolo = capabilities.canLaunchYolo && supportsYolo;
  const yolo = Boolean(selectedTool && allowYolo && yoloTool === selectedTool.id);

  useEffect(() => {
    if (!allowYolo || !selectedTool || selectedTool.id !== yoloTool) setYoloTool(null);
  }, [allowYolo, selectedTool, yoloTool]);

  // Clear any pending basic-compat fallback prompt whenever the user modifies launch options
  useEffect(() => {
    setPendingCompatRequest(null);
  }, [
    targetId,
    selectedProjectId,
    useCustomPath,
    pathDraft,
    selectedToolId,
    interaction,
    worktreeChoice,
    existingWorktreePath,
    worktreeBaseKind,
    worktreeBaseRef,
    worktreeBranch,
    selectedResume,
    selectedPresetId,
    initialSettings,
    attachments,
    yoloTool,
  ]);

  // Reset worktree mode when switching to remote target
  useEffect(() => {
    if (targetId !== 'local') {
      setWorktreeChoice('current');
      setWorktreePreview(null);
      setWorktreePreviewError(null);
    }
  }, [targetId]);

  const custom = useCustomPath || projects.length === 0;
  const customPath =
    pathDraft ?? (projects.length === 0 && targetId === 'local' ? catalog?.home_directory ?? '' : '');
  const effectiveDirectory = custom
    ? customPath.trim()
    : (selectedProject?.path ?? '').trim();

  const worktreeBase: RemoteWorktreeBase = useMemo(() => {
    if (worktreeBaseKind === 'head') return { kind: 'head' };
    if (worktreeBaseKind === 'reference' && worktreeBaseRef.trim()) {
      return { kind: 'reference', reference: worktreeBaseRef.trim() };
    }
    return { kind: 'default' };
  }, [worktreeBaseKind, worktreeBaseRef]);

  // Load worktree base preview when "create" worktree is active
  useEffect(() => {
    if (
      !open ||
      !hostId ||
      targetId !== 'local' ||
      worktreeChoice !== 'create' ||
      selectedResume ||
      !effectiveDirectory
    ) {
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      setWorktreePreviewLoading(true);
      setWorktreePreviewError(null);
      void remoteRpc
        .worktreeBasePreview(
          {
            directory: effectiveDirectory,
            base: worktreeBase,
            taskText: promptText.trim() || null,
          },
          hostId,
        )
        .then((preview) => {
          if (!active) return;
          setWorktreePreview(preview);
          if (!preview.available) {
            setWorktreePreviewError(preview.reason || t('launch.guard.worktreeNonGit'));
          }
        })
        .catch((err) => {
          if (!active) return;
          setWorktreePreview(null);
          setWorktreePreviewError(
            isUnsupportedHostMethodError(err)
              ? t('launch.worktreeUnsupportedHost')
              : normalizeCommandError(err).message,
          );
        })
        .finally(() => {
          if (active) setWorktreePreviewLoading(false);
        });
    }, 180);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, hostId, targetId, worktreeChoice, selectedResume, effectiveDirectory, worktreeBase, promptText, t]);

  // Lazily load recent history when advanced options open
  useEffect(() => {
    if (!open || !showAdvanced || !hostId || catalogState !== 'ready') return;
    let active = true;
    setHistoryLoading(true);
    void remoteRpc
      .overviewHistoryList({ limit: 20, offset: 0 }, hostId)
      .then((res) => {
        if (!active) return;
        const resumable = (res.items ?? []).filter((item) => Boolean(item.nativeId));
        setHistoryItems(resumable);
      })
      .catch(() => {
        if (active) setHistoryItems([]);
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, showAdvanced, hostId, catalogState]);

  // Lazily load prompt templates when prompt picker opens
  useEffect(() => {
    if (!open || !promptPickerOpen || !hostId) return;
    let active = true;
    setPromptTemplatesLoading(true);
    setPromptTemplatesError(null);
    const timer = window.setTimeout(() => {
      void remoteRpc
        .promptsList({ query: promptQuery.trim() || null, limit: 30, hostId })
        .then((res) => {
          if (!active) return;
          setPromptTemplates(res.items ?? []);
        })
        .catch((err) => {
          if (!active) return;
          setPromptTemplates([]);
          setPromptTemplatesError(
            isUnsupportedHostMethodError(err)
              ? t('prompt.unsupportedHost')
              : normalizeCommandError(err).message,
          );
        })
        .finally(() => {
          if (active) setPromptTemplatesLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, promptPickerOpen, promptQuery, hostId, t]);

  const mergedConfigCatalog = useMemo(
    () =>
      mergeAcpConfigCatalogs(
        catalog?.acp_config_catalog,
        loadObservedAcpConfigCatalog(hostId),
      ),
    [catalog?.acp_config_catalog, hostId],
  );

  const toolConfigCatalog = useMemo(
    () => findToolConfigCatalog(mergedConfigCatalog, selectedTool?.id),
    [mergedConfigCatalog, selectedTool?.id],
  );

  useEffect(() => {
    setInitialSettings([]);
  }, [selectedTool?.id]);

  const switchInteraction = (mode: typeof interaction) => {
    if (interaction === mode) return;
    setSelectedToolId(selectedTool?.id ?? '');
    setInteraction(mode);
    setYoloTool(null);
    setError(null);
  };

  const handleSelectTarget = (nextTargetId: string) => {
    if (nextTargetId === targetId) return;
    setTargetId(nextTargetId);
    setSelectedProjectId('');
    setUseCustomPath(false);
    setCustomPath(null);
    setError(null);
  };

  const handleAttachFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setAttachError(null);
    const next = [...attachments];
    let existingBytes = next.reduce((acc, item) => acc + item.dataBase64.length, 0);

    for (const file of Array.from(fileList)) {
      const check = validateImageAttachment(
        { mimeType: file.type || 'image/png', size: file.size },
        next.length,
      );
      if (!check.ok) {
        setAttachError(t(`acp.attachError.${check.code}`));
        break;
      }
      const processed = await processImageAttachmentFile(file, existingBytes);
      if (!processed.ok) {
        if (processed.code === 'heic_unsupported') {
          setAttachError(t('acp.attachError.heic_unsupported'));
        } else if (processed.code === 'aggregate_too_large') {
          setAttachError(t('acp.attachError.aggregate_too_large'));
        } else {
          setAttachError(t('acp.attachError.unsupported_mime'));
        }
        break;
      }
      next.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'image',
        mimeType: processed.mimeType,
        dataBase64: processed.dataBase64,
      });
      existingBytes += processed.dataBase64.length;
    }

    setAttachments(next);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleInsertPromptTemplate = async (summary: RemotePromptSummary) => {
    if (!hostId || insertingPromptId) return;
    setInsertingPromptId(summary.id);
    setPromptTemplatesError(null);
    try {
      const doc = await remoteRpc.promptsGet(summary.id, hostId);
      setPromptText((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed}\n\n${doc.body}` : doc.body;
      });
      setPromptPickerOpen(false);
    } catch (err) {
      setPromptTemplatesError(normalizeCommandError(err).message);
    } finally {
      setInsertingPromptId(null);
    }
  };

  const handleToggleVoice = () => {
    if (voiceListening) {
      stopVoiceDictation();
      return;
    }
    setVoiceNotice(null);
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceNotice(t('chat.voiceUnsupported'));
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = locale === 'zh' ? 'zh-CN' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (ev: SpeechRecognitionEventLike) => {
        let finalChunk = '';
        let interimChunk = '';
        const startIdx = ev.resultIndex ?? 0;
        for (let i = startIdx; i < ev.results.length; i += 1) {
          const result = ev.results[i];
          const text = result?.[0]?.transcript ?? '';
          if (!text) continue;
          if (result.isFinal) finalChunk += text;
          else interimChunk += text;
        }
        if (finalChunk) {
          setPromptText((prev) => {
            if (!prev) return finalChunk;
            const sep = /\s$/.test(prev) || /^\s/.test(finalChunk) ? '' : ' ';
            return `${prev}${sep}${finalChunk}`;
          });
        }
        setVoiceInterim(interimChunk);
      };
      rec.onerror = (ev: SpeechRecognitionErrorEventLike) => {
        const code = (ev.error ?? '').toLowerCase();
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceNotice(t('chat.voiceDenied'));
        } else if (code !== 'aborted' && code !== 'no-speech') {
          setVoiceNotice(t('acp.voice.error'));
        }
        stopVoiceDictation();
      };
      rec.onend = () => {
        recognitionRef.current = null;
        setVoiceListening(false);
        setVoiceInterim('');
      };
      recognitionRef.current = rec;
      rec.start();
      setVoiceListening(true);
    } catch {
      setVoiceNotice(t('chat.voiceUnsupported'));
      stopVoiceDictation();
    }
  };

  const isResumeMode = Boolean(selectedResume);
  const canStart =
    capabilities.canLaunchNormal &&
    catalogState === 'ready' &&
    Boolean(hostId) &&
    !submitting &&
    (isResumeMode
      ? Boolean(selectedResume?.nativeId)
      : Boolean(selectedTool) &&
        (custom ? customPath.trim().length > 0 : Boolean(selectedProject)) &&
        (worktreeChoice !== 'create' || !worktreePreviewError));

  const handleStart = async (compatOverride?: RemoteLaunchRequest) => {
    if (!hostId || submitting) return;
    if (!compatOverride && !canStart) return;
    if (!compatOverride && !selectedResume && !selectedTool) return;
    stopVoiceDictation();
    setSubmitting(true);
    setError(null);

    const req =
      compatOverride ??
      (selectedResume
        ? buildResumeSessionRequest({
            session: selectedResume,
            interaction,
            presetId: selectedPresetId || null,
            permMode: yolo ? 'yolo' : 'normal',
            followUpPrompt: promptText.trim(),
            catalog,
          })
        : buildNewSessionRequest({
            toolId: selectedTool!.id,
            interaction,
            targetId,
            locationKind: custom ? 'custom' : 'project',
            projectId: custom ? null : selectedProject?.id ?? null,
            workspaceId: null,
            repositoryId: null,
            directory: custom ? customPath.trim() : selectedProject?.path ?? null,
            worktreeChoice: targetId === 'local' ? worktreeChoice : 'current',
            existingWorktreePath:
              targetId === 'local' && worktreeChoice === 'existing'
                ? existingWorktreePath || null
                : null,
            worktreeBase: targetId === 'local' && worktreeChoice === 'create' ? worktreeBase : null,
            worktreeBranch:
              targetId === 'local' && worktreeChoice === 'create' ? worktreeBranch : '',
            presetId: selectedPresetId || null,
            permMode: yolo ? 'yolo' : 'normal',
            initialPrompt: promptText.trim(),
            attachments:
              interaction === 'acp'
                ? attachments.map(
                    (att): RemoteAcpAttachment => ({
                      type: 'image',
                      mime_type: att.mimeType,
                      data_base64: att.dataBase64,
                    }),
                  )
                : [],
            acpInitialSettings: initialSettings,
            catalogEntry: toolConfigCatalog,
          }));

    try {
      const result = await remoteRpc.launchSession(req, hostId);
      setPendingCompatRequest(null);
      setPromptText('');
      setAttachments([]);
      setSelectedResume(null);
      onLaunched(result);
    } catch (err) {
      if (!compatOverride && isUnsupportedHostMethodError(err) && hasExtendedLaunchFields(req)) {
        // Require explicit user confirmation before dropping worktree_mode/attachments/initial_settings
        setPendingCompatRequest(buildBasicCompatLaunchRequest(req));
        setError(t('launch.olderHostCompatHint'));
      } else {
        setPendingCompatRequest(null);
        setError(normalizeCommandError(err).message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const projectWorktrees = selectedProject?.worktrees ?? [];

  const stopBrowsing = () => setBrowsing(false);
  useBackHandler(BACK_PRIORITY.SESSION, open, onClose, { swipeBack: true, id: 'new-chat-screen' });
  // A layer of its own, so that a quick second Back leaves the page and not the app.
  useBackHandler(BACK_PRIORITY.SESSION_SUBVIEW, open && browsing, stopBrowsing, {
    swipeBack: true,
    id: 'new-chat-browse',
  });

  if (!open) return null;

  return (
    <Page
      testId="new-chat-sheet"
      header={(
        <PageHeader
          title={t(browsing ? 'newChat.browse' : 'newChat.title')}
          onBack={browsing ? stopBrowsing : onClose}
          backTestId="new-chat-back-btn"
        />
      )}
    >
      <div className={styles.stack}>
        {catalogState === 'loading' ? (
          <div className={styles.loading}>{t('common.loading')}</div>
        ) : catalogState === 'failed' || !catalog || !hostId ? (
          <div className={styles.section}>
            <div className={styles.error} role="alert">
              {t('newChat.catalogFailed')}
            </div>
            <button type="button" className={styles.chip} onClick={() => setRetry((n) => n + 1)}>
              {t('common.retry')}
            </button>
          </div>
        ) : browsing ? (
          <DirectoryPicker
            hostId={hostId}
            targetId={targetId}
            initialPath={
              (custom && customPath.trim()) ||
              (targetId === 'local' ? catalog.home_directory || '~' : '~')
            }
            onSelect={(path) => {
              setCustomPath(path);
              setUseCustomPath(true);
              setBrowsing(false);
              setError(null);
            }}
            onCancel={() => setBrowsing(false)}
          />
        ) : (
          <fieldset className={styles.options} disabled={submitting}>
            <div className={styles.chipRow}>
              {(['acp', 'terminal'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={interaction === mode}
                  className={`${styles.chip} ${interaction === mode ? styles.chipActive : ''}`}
                  data-testid={`new-chat-mode-${mode}`}
                  onClick={() => switchInteraction(mode)}
                >
                  {t(mode === 'acp' ? 'newChat.chat' : 'newChat.terminal')}
                </button>
              ))}
            </div>

            {selectedResume && (
              <div className={styles.resumeBanner} data-testid="new-chat-resume-banner">
                <div className={styles.resumeBannerMeta}>
                  <span className={styles.resumeBadge}>{t('newChat.resumeHistory')}</span>
                  <span className={styles.resumeTitle}>
                    {selectedResume.title || selectedResume.nativeId}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.toggleLink}
                  onClick={() => {
                    setSelectedResume(null);
                    setYoloTool(null);
                    setError(null);
                  }}
                  data-testid="new-chat-clear-resume-btn"
                >
                  {t('common.cancel')}
                </button>
              </div>
            )}

            {!isResumeMode && (
              <div className={styles.section}>
                <div className={styles.labelRow}>
                  <span className={styles.label}>{t('newChat.project')}</span>
                  <button
                    type="button"
                    className={styles.toggleLink}
                    onClick={() => setBrowsing(true)}
                  >
                    {t('newChat.browse')}
                  </button>
                  {projects.length > 0 && (
                    <button
                      type="button"
                      className={styles.toggleLink}
                      onClick={() => setUseCustomPath((v) => !v)}
                    >
                      {useCustomPath ? t('newChat.chooseProject') : t('newChat.customPath')}
                    </button>
                  )}
                </div>

                {custom ? (
                  <input
                    type="text"
                    className={styles.pathInput}
                    aria-label={t('launch.customDirPathLabel')}
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    placeholder={t('newChat.customPathPlaceholder')}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-testid="new-chat-custom-path"
                  />
                ) : (
                  <div className={styles.projectList}>
                    {projects.map((proj) => {
                      const active = proj.id === selectedProject?.id;
                      return (
                        <button
                          key={proj.id}
                          type="button"
                          className={`${styles.projectRow} ${
                            active ? styles.projectRowActive : ''
                          }`}
                          onClick={() => setSelectedProjectId(proj.id)}
                          data-testid={`new-chat-project-${proj.id}`}
                        >
                          <IconFolder size={16} className={styles.folderIcon} />
                          <span className={styles.projectMeta}>
                            <span className={styles.projectName}>
                              {proj.name || extractDirectoryBasename(proj.path ?? '')}
                            </span>
                            <span className={styles.projectDir}>{proj.path ?? ''}</span>
                          </span>
                          {active && <IconCheck size={16} className={styles.checkIcon} />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {!isResumeMode && (
              <div className={styles.section}>
                <span className={styles.label}>{t('newChat.agent')}</span>
                {adapters.length === 0 ? (
                  <div className={styles.emptyHint}>
                    {t(interaction === 'acp' ? 'newChat.noAgents' : 'newChat.noTerminal')}
                  </div>
                ) : (
                  <div className={styles.chipRow}>
                    {adapters.map((adapter) => {
                      const active = adapter.id === selectedTool?.id;
                      return (
                        <button
                          key={adapter.id}
                          aria-pressed={active}
                          type="button"
                          className={`${styles.chip} ${active ? styles.chipActive : ''}`}
                          onClick={() => {
                            setSelectedToolId(adapter.id);
                            setError(null);
                          }}
                          data-testid={`new-chat-tool-${adapter.id}`}
                        >
                          {adapter.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {selectedTool && (
              <div className={styles.section}>
                <span className={styles.label}>{t('launch.permLabel')}</span>
                <div className={styles.chipRow}>
                  <button
                    type="button"
                    aria-pressed={!yolo}
                    onClick={() => setYoloTool(null)}
                    className={`${styles.chip} ${!yolo ? styles.chipActive : ''}`}
                  >
                    {t('launch.permNormal')}
                  </button>
                  <button
                    type="button"
                    disabled={!allowYolo}
                    aria-pressed={yolo}
                    onClick={() => setYoloTool(selectedTool.id)}
                    data-testid="new-chat-yolo"
                    className={`${styles.chip} ${yolo ? styles.chipActive : ''}`}
                  >
                    {t('launch.permYolo')}
                  </button>
                </div>
                {!allowYolo && (
                  <span className={styles.hint}>
                    {t(supportsYolo ? 'launch.yoloLocked' : 'launch.yoloUnsupportedTool')}
                  </span>
                )}
              </div>
            )}

            {/* Progressive Disclosure: More Options (SSH Targets, Worktree, Resume History, Presets & Initial Config) */}
            <div className={styles.section}>
              <button
                type="button"
                className={styles.advancedToggle}
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
                data-testid="new-chat-more-options-btn"
              >
                <span>{t(showAdvanced ? 'newChat.hideOptions' : 'newChat.moreOptions')}</span>
                {showAdvanced ? <IconChevronUp size={16} /> : <IconChevronDown size={16} />}
              </button>

              {showAdvanced && (
                <div className={styles.advancedPanel} data-testid="new-chat-advanced-panel">
                  {/* SSH Remote Host Target */}
                  {!isResumeMode && remoteTargets.length > 0 && (
                    <div className={styles.section} data-testid="new-chat-target-section">
                      <span className={styles.label}>{t('newChat.remoteHost')}</span>
                      <div className={styles.chipRow}>
                        <button
                          type="button"
                          aria-pressed={targetId === 'local'}
                          className={`${styles.chip} ${targetId === 'local' ? styles.chipActive : ''}`}
                          onClick={() => handleSelectTarget('local')}
                          data-testid="new-chat-target-local"
                        >
                          {t('common.local')}
                        </button>
                        {remoteTargets.map((rt) => (
                          <button
                            key={rt.id}
                            type="button"
                            aria-pressed={targetId === rt.id}
                            className={`${styles.chip} ${
                              targetId === rt.id ? styles.chipActive : ''
                            }`}
                            onClick={() => handleSelectTarget(rt.id)}
                            data-testid={`new-chat-target-${rt.id}`}
                          >
                            {rt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Git Worktree */}
                  {!isResumeMode && targetId === 'local' && (
                    <div className={styles.section} data-testid="new-chat-worktree-section">
                      <span className={styles.label}>{t('newChat.worktree')}</span>
                      <div className={styles.chipRow}>
                        <button
                          type="button"
                          aria-pressed={worktreeChoice === 'current'}
                          className={`${styles.chip} ${
                            worktreeChoice === 'current' ? styles.chipActive : ''
                          }`}
                          onClick={() => setWorktreeChoice('current')}
                          data-testid="new-chat-worktree-current"
                        >
                          {t('newChat.worktreeCurrent')}
                        </button>
                        {projectWorktrees.length > 0 && (
                          <button
                            type="button"
                            aria-pressed={worktreeChoice === 'existing'}
                            className={`${styles.chip} ${
                              worktreeChoice === 'existing' ? styles.chipActive : ''
                            }`}
                            onClick={() => {
                              setWorktreeChoice('existing');
                              if (!existingWorktreePath && projectWorktrees[0]?.path) {
                                setExistingWorktreePath(projectWorktrees[0].path);
                              }
                            }}
                            data-testid="new-chat-worktree-existing"
                          >
                            {t('launch.worktreeExisting')}
                          </button>
                        )}
                        <button
                          type="button"
                          aria-pressed={worktreeChoice === 'create'}
                          className={`${styles.chip} ${
                            worktreeChoice === 'create' ? styles.chipActive : ''
                          }`}
                          onClick={() => setWorktreeChoice('create')}
                          data-testid="new-chat-worktree-create"
                        >
                          {t('newChat.worktreeCreate')}
                        </button>
                      </div>

                      {worktreeChoice === 'existing' && projectWorktrees.length > 0 && (
                        <div className={styles.chipRow}>
                          {projectWorktrees.map((wt) => (
                            <button
                              key={wt.path}
                              type="button"
                              aria-pressed={existingWorktreePath === wt.path}
                              className={`${styles.chip} ${
                                existingWorktreePath === wt.path ? styles.chipActive : ''
                              }`}
                              onClick={() => setExistingWorktreePath(wt.path)}
                            >
                              {wt.branch || wt.name}
                            </button>
                          ))}
                        </div>
                      )}

                      {worktreeChoice === 'create' && (
                        <div className={styles.worktreeBox} data-testid="new-chat-worktree-preview">
                          <div className={styles.chipRow}>
                            {(['default', 'head', 'reference'] as const).map((kind) => (
                              <button
                                key={kind}
                                type="button"
                                aria-pressed={worktreeBaseKind === kind}
                                className={`${styles.chipSmall} ${
                                  worktreeBaseKind === kind ? styles.chipActive : ''
                                }`}
                                onClick={() => setWorktreeBaseKind(kind)}
                              >
                                {kind === 'default'
                                  ? t('launch.worktreeBaseDefault')
                                  : kind === 'head'
                                    ? t('launch.worktreeBaseHead')
                                    : t('launch.worktreeBaseLabel')}
                              </button>
                            ))}
                          </div>

                          {worktreeBaseKind === 'reference' && (
                            <input
                              type="text"
                              className={styles.pathInput}
                              value={worktreeBaseRef}
                              onChange={(e) => setWorktreeBaseRef(e.target.value)}
                              placeholder={t('launch.worktreeBaseCustomPlaceholder')}
                            />
                          )}

                          <input
                            type="text"
                            className={styles.pathInput}
                            value={worktreeBranch}
                            onChange={(e) => setWorktreeBranch(e.target.value)}
                            placeholder={t('launch.worktreeBranchPlaceholder')}
                            data-testid="new-chat-worktree-branch-input"
                          />

                          {worktreePreviewLoading && !worktreePreview ? (
                            <span className={styles.hint}>{t('launch.worktreePreviewLoading')}</span>
                          ) : worktreePreviewError ? (
                            <span className={styles.errorText}>{worktreePreviewError}</span>
                          ) : worktreePreview?.available ? (
                            <div className={styles.previewMeta}>
                              <IconBranch size={14} />
                              <span>
                                {t('launch.worktreePreviewResolved', {
                                  ref: worktreePreview.reference || worktreePreview.branch || 'HEAD',
                                  commit: worktreePreview.shortCommit || '',
                                })}
                              </span>
                              {worktreePreview.proposedBranch && !worktreeBranch.trim() && (
                                <span className={styles.hint}>
                                  {t('launch.worktreeBranchProposed', {
                                    branch: worktreePreview.proposedBranch,
                                  })}
                                </span>
                              )}
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Resume from History Session */}
                  <div className={styles.section} data-testid="new-chat-resume-section">
                    <span className={styles.label}>{t('newChat.resumeHistory')}</span>
                    <div className={styles.chipRow}>
                      <button
                        type="button"
                        aria-pressed={!selectedResume}
                        className={`${styles.chipSmall} ${!selectedResume ? styles.chipActive : ''}`}
                        onClick={() => {
                          setSelectedResume(null);
                          setYoloTool(null);
                          setError(null);
                        }}
                        data-testid="new-chat-resume-none"
                      >
                        {t('newChat.resumeNone')}
                      </button>
                    </div>
                    {historyLoading ? (
                      <span className={styles.hint}>{t('common.loading')}</span>
                    ) : historyItems.length > 0 ? (
                      <div className={styles.projectList}>
                        {historyItems.slice(0, 8).map((item) => {
                          const active = selectedResume?.nativeId === item.nativeId;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              className={`${styles.projectRow} ${
                                active ? styles.projectRowActive : ''
                              }`}
                              onClick={() => {
                                setSelectedResume(item);
                                setSelectedToolId(item.toolId);
                                setInteraction('acp');
                                setYoloTool(null);
                                setError(null);
                              }}
                              data-testid={`new-chat-resume-item-${item.id}`}
                            >
                              <span className={styles.projectMeta}>
                                <span className={styles.projectName}>
                                  {item.title || item.nativeId}
                                </span>
                                <span className={styles.projectDir}>
                                  {item.toolId}
                                  {item.cwd ? ` · ${extractDirectoryBasename(item.cwd)}` : ''}
                                </span>
                              </span>
                              {active && <IconCheck size={16} className={styles.checkIcon} />}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  {/* ACP Presets & Pre-launch Config Selectors */}
                  {interaction === 'acp' && (catalog.presets.length > 0 || toolConfigCatalog) && (
                    <div className={styles.section} data-testid="new-chat-preset-section">
                      {catalog.presets.length > 0 && (
                        <>
                          <span className={styles.label}>{t('newChat.preset')}</span>
                          <div className={styles.chipRow}>
                            <button
                              type="button"
                              aria-pressed={!selectedPresetId}
                              className={`${styles.chipSmall} ${
                                !selectedPresetId ? styles.chipActive : ''
                              }`}
                              onClick={() => setSelectedPresetId('')}
                              data-testid="new-chat-preset-none"
                            >
                              {t('launch.presetNone')}
                            </button>
                            {catalog.presets.map((preset) => (
                              <button
                                key={preset.id}
                                type="button"
                                aria-pressed={selectedPresetId === preset.id}
                                className={`${styles.chipSmall} ${
                                  selectedPresetId === preset.id ? styles.chipActive : ''
                                }`}
                                onClick={() => setSelectedPresetId(preset.id)}
                                data-testid={`new-chat-preset-${preset.id}`}
                              >
                                {preset.name}
                              </button>
                            ))}
                          </div>
                        </>
                      )}

                      {toolConfigCatalog &&
                        toolConfigCatalog.selectors.map((sel) => {
                          const currentVal =
                            initialSettings.find((s) => s.selector === sel.selector)?.value ?? '';
                          return (
                            <div key={sel.selector} className={styles.section}>
                              <span className={styles.label}>
                                {t(`launch.configSelector.${sel.selector}`)}
                              </span>
                              <div className={styles.chipRow}>
                                <button
                                  type="button"
                                  aria-pressed={!currentVal}
                                  className={`${styles.chipSmall} ${
                                    !currentVal ? styles.chipActive : ''
                                  }`}
                                  onClick={() =>
                                    setInitialSettings((prev) =>
                                      updatePreLaunchSetting(prev, sel.selector, '', sel.configId),
                                    )
                                  }
                                >
                                  {t('launch.configDefault')}
                                </button>
                                {sel.options.map((opt) => (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    aria-pressed={currentVal === opt.value}
                                    className={`${styles.chipSmall} ${
                                      currentVal === opt.value ? styles.chipActive : ''
                                    }`}
                                    onClick={() =>
                                      setInitialSettings((prev) =>
                                        updatePreLaunchSetting(
                                          prev,
                                          sel.selector,
                                          opt.value,
                                          sel.configId,
                                        ),
                                      )
                                    }
                                    data-testid={`new-chat-config-${sel.selector}-${opt.value}`}
                                  >
                                    {opt.name}
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Prompt Input + Prompt Templates + Image Attachments + Voice Input */}
            <div className={styles.section}>
              <div className={styles.labelRow}>
                <span className={styles.label}>{t('newChat.prompt')}</span>
                <div className={styles.promptTools}>
                  <button
                    type="button"
                    className={styles.toolChip}
                    onClick={() => setPromptPickerOpen((v) => !v)}
                    data-testid="new-chat-prompt-picker-btn"
                  >
                    <IconBookOpen size={14} />
                    <span>{t('prompt.insertButtonLabel')}</span>
                  </button>
                  {interaction === 'acp' && !isResumeMode && (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/gif,image/webp"
                        multiple
                        className={styles.hiddenFileInput}
                        onChange={(e) => void handleAttachFiles(e.target.files)}
                        data-testid="new-chat-image-input"
                      />
                      <button
                        type="button"
                        className={styles.toolChip}
                        onClick={() => fileInputRef.current?.click()}
                        data-testid="new-chat-attach-image-btn"
                      >
                        <IconImage size={14} />
                        <span>{t('launch.attachImage')}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`${styles.toolChip} ${voiceListening ? styles.toolChipActive : ''}`}
                    aria-pressed={voiceListening}
                    onClick={handleToggleVoice}
                    data-testid="new-chat-voice-btn"
                  >
                    {voiceListening ? <IconMicOff size={14} /> : <IconMic size={14} />}
                    <span>{t(voiceListening ? 'chat.voiceStop' : 'chat.voiceStart')}</span>
                  </button>
                </div>
              </div>

              {promptPickerOpen && (
                <div className={styles.promptPickerBox} data-testid="new-chat-prompt-picker">
                  <input
                    type="search"
                    className={styles.pathInput}
                    value={promptQuery}
                    onChange={(e) => setPromptQuery(e.target.value)}
                    placeholder={t('prompt.searchPlaceholder')}
                    data-testid="new-chat-prompt-search"
                  />
                  {promptTemplatesLoading ? (
                    <span className={styles.hint}>{t('prompt.loading')}</span>
                  ) : promptTemplatesError ? (
                    <span className={styles.errorText}>{promptTemplatesError}</span>
                  ) : promptTemplates.length === 0 ? (
                    <span className={styles.hint}>{t('chat.promptsEmpty')}</span>
                  ) : (
                    <div className={styles.projectList}>
                      {promptTemplates.map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          className={styles.projectRow}
                          disabled={insertingPromptId === tpl.id}
                          onClick={() => void handleInsertPromptTemplate(tpl)}
                          data-testid={`new-chat-prompt-tpl-${tpl.id}`}
                        >
                          <span className={styles.projectMeta}>
                            <span className={styles.projectName}>
                              {tpl.title}
                              {tpl.has_secret_refs && (
                                <span className={styles.secretBadge}>
                                  {t('prompt.secretRefsBadge')}
                                </span>
                              )}
                            </span>
                            <span className={styles.projectDir}>{tpl.preview}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  <span className={styles.hint}>{t('chat.promptsSecretNotice')}</span>
                </div>
              )}

              {voiceListening && (
                <div className={styles.voiceBanner} role="status" data-testid="new-chat-voice-status">
                  <span className={styles.voicePulse} aria-hidden="true" />
                  <span>
                    {t('chat.voiceListening')}
                    {voiceInterim ? ` ${voiceInterim}` : ''}
                  </span>
                </div>
              )}

              {voiceNotice && (
                <div className={styles.hint} role="status" data-testid="new-chat-voice-notice">
                  {voiceNotice}
                </div>
              )}

              <textarea
                className={styles.textarea}
                rows={3}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder={t(
                  interaction === 'acp' ? 'newChat.promptPlaceholder' : 'launch.promptPlaceholderPty',
                )}
                data-testid="new-chat-prompt-input"
              />

              {attachError && (
                <div className={styles.errorText} role="alert">
                  {attachError}
                </div>
              )}

              {attachments.length > 0 && (
                <div className={styles.attachmentRow} data-testid="new-chat-attachment-list">
                  {attachments.map((att, idx) => (
                    <div key={att.id} className={styles.attachmentChip}>
                      <img
                        src={`data:${att.mimeType};base64,${att.dataBase64}`}
                        alt={att.name}
                        className={styles.attachmentThumb}
                      />
                      <span className={styles.attachmentName}>{att.name}</span>
                      <button
                        type="button"
                        className={styles.attachmentRemove}
                        aria-label={t('launch.removeImage')}
                        onClick={() =>
                          setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                        }
                        data-testid={`new-chat-attachment-remove-${idx}`}
                      >
                        <IconX size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {error && (
              <div className={styles.error} role="alert">
                {error}
                {pendingCompatRequest && (
                  <div>
                    <button
                      type="button"
                      className={styles.toggleLink}
                      disabled={submitting}
                      onClick={() => void handleStart(pendingCompatRequest)}
                      data-testid="new-chat-basic-compat-btn"
                    >
                      {t('launch.olderHostCompatAction')}
                    </button>
                  </div>
                )}
                {!pendingCompatRequest &&
                  interaction === 'acp' &&
                  selectedTool &&
                  !selectedTool.custom && (
                    <div>
                      <button
                        type="button"
                        className={styles.toggleLink}
                        onClick={() => switchInteraction('terminal')}
                      >
                        {t('launch.guard.switchToPty')}
                      </button>
                    </div>
                  )}
              </div>
            )}

            <button
              type="button"
              className={styles.startBtn}
              disabled={!canStart}
              onClick={() => void handleStart()}
              data-testid="new-chat-submit-btn"
            >
              {submitting
                ? t('newChat.starting')
                : isResumeMode
                  ? t('launch.resumeSubmit')
                  : t(interaction === 'acp' ? 'newChat.start' : 'newChat.startTerminal')}
            </button>
          </fieldset>
        )}
      </div>
    </Page>
  );
}
