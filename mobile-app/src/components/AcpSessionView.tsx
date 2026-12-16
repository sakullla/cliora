import { useEffect, useMemo, useRef, useState } from 'react';
import { acpIsLive, acpTurnActive } from '@cliora/features/sessions/acpSession';
import { collectBatchablePermissions } from '@cliora/features/sessions/acp/acpBatchApproval';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  buildEffectiveElicitationContent,
  extractDirectoryBasename,
  formatRemainingCountdown,
  formatShortSessionId,
  formatToolDisplayName,
  isPersistentPermissionOptionKind,
  validateImageAttachment,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  AcpAccess,
  AcpElicitation,
  AcpSessionSnapshot,
  AcpTimelineItem,
  AcpToolCall,
  RemoteAcpAttachment,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { AcpDiffRewindPanel } from './AcpDiffRewindPanel';
import { AcpQueuePanel } from './AcpQueuePanel';
import {
  IconArrowDown,
  IconAutoTheme,
  IconCamera,
  IconChevronDown,
  IconChevronLeft,
  IconClip,
  IconLock,
  IconMic,
  IconMoon,
  IconSliders,
  IconSun,
} from './Icons';
import { MarkdownContent } from './MarkdownContent';
import { MobileSheet } from './MobileSheet';
import { useMobileTheme } from './MobileThemeProvider';

type AcpSubTab = 'chat' | 'diff' | 'queue';

type DraftImage = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

export type AcpSessionSwitchItem = {
  id: string;
  kind: 'acp' | 'pty';
  title: string;
  toolName: string;
  running: boolean;
  statusLabel: string;
  needsAttention?: boolean;
};

type AcpSessionViewProps = {
  snapshot: AcpSessionSnapshot;
  secretNotices: SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  worktreeRefreshToken: number;
  hostName?: string | null;
  sessionSwitchItems?: AcpSessionSwitchItem[];
  adapterCatalog?: AdapterCatalogLookupInput;
  onSwitchSession?: (kind: 'acp' | 'pty', sessionId: string) => void;
  onBack: () => void;
  onRefreshSnapshot: (sessionId: string) => Promise<void>;
  onToast: (message: string) => void;
};

type BrowserSpeechRecognition = {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

const LONG_MESSAGE_LINE_THRESHOLD = 12;

export function AcpSessionView({
  snapshot,
  secretNotices,
  capabilities,
  worktreeRefreshToken,
  hostName,
  sessionSwitchItems = [],
  adapterCatalog,
  onSwitchSession,
  onBack,
  onRefreshSnapshot,
  onToast,
}: AcpSessionViewProps) {
  const { t, locale } = useMobileI18n();
  const { themePreference, cycleTheme } = useMobileTheme();
  const [subTab, setSubTab] = useState<AcpSubTab>('chat');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [draftText, setDraftText] = useState('');
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({});
  const [nowSecs, setNowSecs] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);

  useEffect(() => {
    const id = window.setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore stop errors on unmount
      }
    };
  }, []);

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    nearBottomRef.current = true;
    setShowScrollToBottom(false);
  };

  const handleTimelineScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNear = distanceFromBottom < 88;
    nearBottomRef.current = isNear;
    setShowScrollToBottom(!isNear && el.scrollHeight > el.clientHeight + 120);
  };

  useEffect(() => {
    if (subTab !== 'chat') {
      setShowScrollToBottom(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowScrollToBottom(false);
    }
  }, [subTab, snapshot.timeline.length, snapshot.seq]);

  const sessionLive = acpIsLive(snapshot);
  const turnActive = acpTurnActive(snapshot);
  const authRequired = snapshot.state === 'auth_required';

  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);

  const livePendingItems = useMemo(() => {
    const out: AcpTimelineItem[] = [];
    for (const item of snapshot.timeline) {
      if (item.kind === 'tool' && item.permission && pendingSet.has(item.permission.requestId)) {
        out.push(item);
      } else if (item.kind === 'access' && item.decision === 'pending' && item.requestId && pendingSet.has(item.requestId)) {
        out.push(item);
      } else if (
        item.kind === 'elicitation' &&
        item.decision === 'pending' &&
        item.requestId &&
        pendingSet.has(item.requestId)
      ) {
        out.push(item);
      }
    }
    return out;
  }, [snapshot.timeline, pendingSet]);

  const relevantSecretNotices = useMemo(
    () => secretNotices.filter((n) => !n.session_id || n.session_id === snapshot.id),
    [secretNotices, snapshot.id],
  );

  const batchPlan = useMemo(() => collectBatchablePermissions(livePendingItems), [livePendingItems]);

  const dockItemCount = livePendingItems.length + relevantSecretNotices.length;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length) return;
    setComposerError(null);

    for (const file of files) {
      const check = validateImageAttachment(
        { mimeType: file.type, size: file.size },
        draftImages.length,
        snapshot.agent?.promptCapabilities,
      );
      if (!check.ok) {
        setComposerError(t(`acp.attachError.${check.code}`));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        if (!base64) return;
        setDraftImages((prev) => [
          ...prev,
          {
            id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: file.name || 'photo.png',
            mimeType: file.type || 'image/png',
            dataBase64: base64,
            size: file.size,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleToggleVoice = () => {
    setVoiceNotice(null);
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setListening(false);
      return;
    }

    const win = window as unknown as Record<string, unknown>;
    const Ctor = (win.SpeechRecognition ?? win.webkitSpeechRecognition) as
      | (new () => BrowserSpeechRecognition)
      | undefined;

    if (!Ctor) {
      setVoiceNotice(t('acp.voiceFallback'));
      return;
    }

    try {
      const rec = new Ctor();
      rec.lang = locale === 'zh' ? 'zh-CN' : 'en-US';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript?.trim();
        if (transcript) {
          setDraftText((prev) => (prev ? `${prev} ${transcript}` : transcript));
        }
      };
      rec.onerror = () => {
        setListening(false);
        setVoiceNotice(t('acp.voiceFallback'));
      };
      rec.onend = () => {
        setListening(false);
      };
      recognitionRef.current = rec;
      setListening(true);
      rec.start();
    } catch {
      setListening(false);
      setVoiceNotice(t('acp.voiceFallback'));
    }
  };

  const buildAttachments = (): RemoteAcpAttachment[] =>
    draftImages.map((img) => ({
      type: 'image',
      mime_type: img.mimeType,
      data_base64: img.dataBase64,
    }));

  const handleSend = async (asQueue: boolean) => {
    const trimmed = draftText.trim();
    if (!trimmed && draftImages.length === 0) return;
    setBusyAction(asQueue ? 'queue' : 'send');
    setComposerError(null);
    try {
      const attachments = buildAttachments();
      if (asQueue) {
        await remoteRpc.acpQueueAdd(snapshot.id, trimmed, attachments);
      } else {
        await remoteRpc.acpSendPrompt(snapshot.id, trimmed, attachments);
      }
      setDraftText('');
      setDraftImages([]);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopTurn = async () => {
    setBusyAction('stop');
    setComposerError(null);
    try {
      await remoteRpc.acpStopTurn(snapshot.id);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAutoApprove = async () => {
    if (!capabilities.canSetAutoApprove) {
      onToast(t('acp.autoApproveLocked'));
      return;
    }
    setBusyAction('auto_approve');
    try {
      await remoteRpc.acpSetAutoApprove(snapshot.id, !snapshot.autoApprove);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondPermission = async (
    requestId: string,
    optionId: string | null,
    cancelled = false,
  ) => {
    setBusyAction(`perm-${requestId}`);
    try {
      const ack = await remoteRpc.acpRespondPermission(snapshot.id, requestId, optionId, cancelled);
      if (ack.already_settled) {
        onToast(t('acp.alreadySettled'));
      }
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddPersistentRule = async (requestId: string) => {
    if (!capabilities.canManagePersistentRules) {
      onToast(t('acp.ruleLocked'));
      return;
    }
    setBusyAction(`rule-${requestId}`);
    try {
      await remoteRpc.acpAddPermissionRule(snapshot.id, requestId);
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBatchRespond = async (mode: 'allow' | 'reject') => {
    const plan = mode === 'allow' ? batchPlan.allowOnce : batchPlan.rejectOnce;
    if (plan.length < 2) return;
    setBusyAction(`batch-${mode}`);
    try {
      const ack = await remoteRpc.acpRespondBatchPermission(
        snapshot.id,
        plan.map((item) => ({
          request_id: item.requestId,
          option_id: item.optionId,
          cancelled: false,
        })),
      );
      if (ack.already_settled) {
        onToast(t('acp.alreadySettled'));
      }
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondAccess = async (
    requestId: string,
    decision: 'once' | 'session' | 'deny',
  ) => {
    setBusyAction(`acc-${requestId}`);
    try {
      const ack = await remoteRpc.acpRespondAccess(snapshot.id, requestId, decision);
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondElicitation = async (
    el: AcpElicitation,
    action: 'accept' | 'decline' | 'cancel',
  ) => {
    if (!el.requestId) return;
    let content: Record<string, unknown> | null = null;
    if (action === 'accept' && el.mode === 'form') {
      const effective = buildEffectiveElicitationContent(
        el.requestedSchema?.properties,
        formValues[el.requestId],
      );
      const required = el.requestedSchema?.required ?? [];
      for (const fieldName of required) {
        const val = effective[fieldName];
        if (val === undefined || val === '' || (Array.isArray(val) && val.length === 0)) {
          const title = el.requestedSchema?.properties?.[fieldName]?.title || fieldName;
          setComposerError(t('acp.elicitation.required', { field: title }));
          return;
        }
      }
      content = effective;
    }

    setBusyAction(`el-${el.requestId}`);
    setComposerError(null);
    try {
      const ack = await remoteRpc.acpRespondElicitation(snapshot.id, el.requestId, action, content);
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onRefreshSnapshot(snapshot.id);
    } catch (err) {
      setComposerError(normalizeCommandError(err).message);
    } finally {
      setBusyAction(null);
    }
  };

  const setElicitationField = (requestId: string, field: string, value: unknown) => {
    setFormValues((prev) => ({
      ...prev,
      [requestId]: {
        ...(prev[requestId] ?? {}),
        [field]: value,
      },
    }));
  };

  const toolDisplayName =
    formatToolDisplayName(snapshot.toolId, adapterCatalog) || snapshot.toolId;
  const title =
    snapshot.info?.title ||
    extractDirectoryBasename(
      snapshot.directory,
      toolDisplayName || formatShortSessionId(snapshot.id) || snapshot.id,
    );
  const completedPlanCount = (snapshot.plan ?? []).filter((e) => e.status === 'completed').length;
  const stateKey = `wb.state.${snapshot.state}` as Parameters<typeof t>[0];
  const statusTone =
    snapshot.state === 'waiting_permission' || snapshot.state === 'auth_required'
      ? 'warn'
      : !sessionLive || snapshot.state === 'failed' || snapshot.state === 'closed'
        ? 'off'
        : 'ok';

  const switcherList: AcpSessionSwitchItem[] =
    sessionSwitchItems.length > 0
      ? sessionSwitchItems
      : [
          {
            id: snapshot.id,
            kind: 'acp',
            title,
            toolName: toolDisplayName,
            running: sessionLive,
            statusLabel: t(stateKey),
          },
        ];

  const renderToolCard = (item: AcpToolCall) => {
    const isOpen = Boolean(expandedIds[item.id]);
    const textBlocks = item.content.filter((c) => c.type === 'text');
    const diffBlocks = item.content.filter((c) => c.type === 'diff');
    return (
      <div key={item.id} className="tool-capsule" data-testid={`tool-step-${item.id}`}>
        <button
          type="button"
          className="tool-capsule__header"
          onClick={() => toggleExpand(item.id)}
          aria-expanded={isOpen}
          data-testid={`tool-toggle-${item.id}`}
        >
          <span className="pill pill--neutral">{item.toolKind}</span>
          <span className="tool-capsule__title">{item.title || item.callId}</span>
          <span
            className={`pill ${
              item.status === 'failed'
                ? 'pill--danger'
                : item.status === 'completed'
                  ? 'pill--ok'
                  : 'pill--warning'
            }`}
          >
            {item.status}
          </span>
          <span className="tool-capsule__chev">{isOpen ? '▾' : '▸'}</span>
        </button>

        {isOpen && (
          <div className="tool-capsule__body" data-testid={`tool-body-${item.id}`}>
            {item.rawInput && (
              <pre className="code-box">{item.rawInput}</pre>
            )}
            {item.output?.text && (
              <pre className={`code-box ${item.output.error ? 'code-box--error' : ''}`}>
                {item.output.text}
              </pre>
            )}
            {textBlocks.map((block, i) => (
              <pre key={i} className="code-box">
                {block.type === 'text' ? block.text : ''}
              </pre>
            ))}
            {diffBlocks.map((block, i) =>
              block.type === 'diff' ? (
                <div key={i} className="inline-diff-chip">
                  <span className="pill pill--accent">{block.change}</span>
                  <span className="mono-wrap">{block.path}</span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="session-screen"
      data-testid="acp-session-view"
      data-host-name={hostName ?? ''}
    >
      {/* Immersive Single-Row Session Header + Compact Sub-Tabs (R1) */}
      <header className="session-header session-header--immersive" data-testid="acp-session-header">
        <div className="session-header__row">
          <button
            type="button"
            className="icon-btn icon-btn--compact session-header__back"
            onClick={onBack}
            aria-label={t('session.backToWorkbench')}
            data-testid="session-back-btn"
          >
            <IconChevronLeft size={18} />
          </button>

          <button
            type="button"
            className="session-switcher-trigger"
            onClick={() => setSwitcherOpen(true)}
            aria-expanded={switcherOpen}
            aria-label={t('session.switchAria')}
            data-testid="session-switcher-btn"
          >
            <span className={`status-dot status-dot--${statusTone}`} />
            <span className="session-switcher-trigger__text">
              <span className="session-switcher-trigger__title" data-testid="session-header-title">
                {title}
              </span>
              <span className="session-switcher-trigger__sub">
                {toolDisplayName} · {t(stateKey)}
              </span>
            </span>
            <IconChevronDown size={14} className="session-switcher-trigger__chev" />
          </button>

          <div className="session-header__actions">
            <button
              type="button"
              className={`pill-btn ${snapshot.autoApprove ? 'pill-btn--warn' : ''}`}
              disabled={!capabilities.canSetAutoApprove || busyAction === 'auto_approve'}
              title={!capabilities.canSetAutoApprove ? t('acp.autoApproveLocked') : undefined}
              onClick={handleToggleAutoApprove}
              data-testid="acp-auto-approve-btn"
            >
              {!capabilities.canSetAutoApprove && <IconLock size={12} />}
              <span>{t('acp.autoApprove')}</span>
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--compact"
              onClick={() => setMenuOpen(true)}
              aria-label={t('session.moreMenu')}
              aria-expanded={menuOpen}
              data-testid="session-more-btn"
            >
              <IconSliders size={15} />
            </button>
          </div>
        </div>

        <div className="segmented segmented--compact">
          <button
            type="button"
            className={`segmented__btn ${subTab === 'chat' ? 'is-active' : ''}`}
            onClick={() => setSubTab('chat')}
            data-testid="acp-subtab-chat"
          >
            {t('acp.tab.chat')}
          </button>
          <button
            type="button"
            className={`segmented__btn ${subTab === 'diff' ? 'is-active' : ''}`}
            onClick={() => setSubTab('diff')}
            data-testid="acp-subtab-diff"
          >
            {t('acp.tab.diff')}
          </button>
          <button
            type="button"
            className={`segmented__btn ${subTab === 'queue' ? 'is-active' : ''}`}
            onClick={() => setSubTab('queue')}
            data-testid="acp-subtab-queue"
          >
            {t('acp.tab.queue')}
            {snapshot.queue?.items.length > 0 && (
              <span className="pill pill--accent">{snapshot.queue.items.length}</span>
            )}
          </button>
        </div>
      </header>

      {/* Main Scrollable Area */}
      <div className="session-scroll-wrap">
        <div
          ref={scrollRef}
          className="session-scroll"
          onScroll={subTab === 'chat' ? handleTimelineScroll : undefined}
        >
        {capabilities.isReadOnly && (
          <div className="notice-box notice-box--info" data-testid="acp-readonly-notice">
            {t('wb.readonlyHint')}
          </div>
        )}

        {authRequired && (
          <div className="notice-box notice-box--warning" data-testid="acp-auth-required">
            {t('acp.authRequired')}
            {snapshot.authError ? ` (${snapshot.authError})` : ''}
          </div>
        )}

        {!sessionLive && (
          <div className="notice-box notice-box--info" data-testid="acp-ended-notice">
            {t('acp.endedHint', { reason: snapshot.endReason || snapshot.state })}
          </div>
        )}

        {subTab === 'diff' ? (
          <AcpDiffRewindPanel
            sessionId={snapshot.id}
            capabilities={capabilities}
            refreshToken={worktreeRefreshToken}
            onToast={onToast}
          />
        ) : subTab === 'queue' ? (
          <AcpQueuePanel
            sessionId={snapshot.id}
            queue={snapshot.queue ?? { items: [], paused: false, error: '' }}
            capabilities={capabilities}
            onMutated={() => void onRefreshSnapshot(snapshot.id)}
          />
        ) : (
          <div className="timeline-stack" data-testid="acp-timeline">
            {/* Collapsible Plan Progress */}
            {snapshot.plan?.length > 0 && (
              <div className="card card--subtle" data-testid="acp-plan-card">
                <button
                  type="button"
                  className="collapse-header"
                  onClick={() => setPlanExpanded((p) => !p)}
                >
                  <span>
                    {t('acp.planTitle', {
                      done: completedPlanCount,
                      total: snapshot.plan.length,
                    })}
                  </span>
                  <span>{planExpanded ? '▾' : '▸'}</span>
                </button>
                {planExpanded && (
                  <ul className="plan-list">
                    {snapshot.plan.map((entry, idx) => (
                      <li key={idx} className={`plan-item plan-item--${entry.status}`}>
                        <span>
                          {entry.status === 'completed'
                            ? '✓'
                            : entry.status === 'in_progress'
                              ? '●'
                              : '○'}
                        </span>
                        <span>{entry.content}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Timeline items */}
            {snapshot.timeline.map((item) => {
              if (item.kind === 'message') {
                const isThought = item.role === 'thought';
                const lines = item.text.split('\n');
                const isLong = lines.length > LONG_MESSAGE_LINE_THRESHOLD || item.text.length > 700;
                const isExpanded = Boolean(expandedIds[item.id]);
                const shouldCollapse = (isThought || isLong) && !isExpanded;
                const visibleText = shouldCollapse
                  ? isThought
                    ? lines.slice(0, 2).join('\n')
                    : lines.slice(0, 6).join('\n') + '…'
                  : item.text;

                return (
                  <article
                    key={item.id}
                    className={`msg-bubble msg-bubble--${item.role}`}
                    data-testid={`acp-msg-${item.id}`}
                  >
                    <div className="msg-bubble__meta">
                      <span>{t(`acp.role.${item.role}`)}</span>
                      {item.truncated && <span className="pill pill--warning">{t('acp.truncated')}</span>}
                    </div>
                    {isThought ? (
                      <div className="msg-bubble__text">{visibleText}</div>
                    ) : (
                      <MarkdownContent text={visibleText} onToast={onToast} />
                    )}
                    {item.attachments && item.attachments.length > 0 && (
                      <div className="attach-chip-row">
                        {item.attachments.map((att, idx) => (
                          <span key={idx} className="pill pill--neutral">
                            <IconClip size={12} /> {att.name}
                          </span>
                        ))}
                      </div>
                    )}
                    {(isThought || isLong) && (
                      <button
                        type="button"
                        className="btn-link"
                        onClick={() => toggleExpand(item.id)}
                        data-testid={`msg-expand-${item.id}`}
                      >
                        {isExpanded
                          ? t('acp.collapseLong')
                          : t('acp.expandLong', { lines: lines.length })}
                      </button>
                    )}
                  </article>
                );
              }

              if (item.kind === 'tool') {
                return renderToolCard(item);
              }

              if (item.kind === 'notice') {
                return (
                  <div
                    key={item.id}
                    className={`notice-box notice-box--${item.level === 'error' ? 'danger' : item.level === 'warning' ? 'warning' : 'info'}`}
                  >
                    {item.text}
                  </div>
                );
              }

              return null;
            })}
          </div>
        )}
        </div>

        {subTab === 'chat' && showScrollToBottom && (
          <button
            type="button"
            className="scroll-bottom-fab"
            onClick={() => scrollToBottom('smooth')}
            data-testid="acp-scroll-bottom-btn"
          >
            <IconArrowDown size={14} />
            <span>{t('acp.scrollToBottom')}</span>
          </button>
        )}
      </div>

      {/* Authoritative Sticky Layer-1 Action Dock (R4, R10) */}
      {subTab === 'chat' && dockItemCount > 0 && (
        <div
          className={`sticky-dock ${dockCollapsed ? 'sticky-dock--collapsed' : ''}`}
          data-testid="acp-action-dock"
        >
          <div className="sticky-dock__header">
            <div className="sticky-dock__header-left">
              <span>{t('acp.dockTitle', { count: dockItemCount })}</span>
              <button
                type="button"
                className="sticky-dock__toggle"
                onClick={() => setDockCollapsed((c) => !c)}
                aria-expanded={!dockCollapsed}
                data-testid="acp-dock-collapse-btn"
              >
                {dockCollapsed ? t('common.expand') : t('common.collapse')}
              </button>
            </div>
            {batchPlan.hasBatchActions && capabilities.canApproveStandard && (
              <div className="sticky-dock__batch">
                {batchPlan.canBatchAllow && (
                  <button
                    type="button"
                    className="btn btn--xs btn--primary"
                    disabled={busyAction !== null}
                    onClick={() => handleBatchRespond('allow')}
                    data-testid="batch-allow-btn"
                  >
                    {t('acp.batchAllow', { count: batchPlan.allowOnce.length })}
                  </button>
                )}
                {batchPlan.canBatchReject && (
                  <button
                    type="button"
                    className="btn btn--xs btn--danger-outline"
                    disabled={busyAction !== null}
                    onClick={() => handleBatchRespond('reject')}
                    data-testid="batch-reject-btn"
                  >
                    {t('acp.batchReject', { count: batchPlan.rejectOnce.length })}
                  </button>
                )}
              </div>
            )}
          </div>

          {!dockCollapsed && <div className="sticky-dock__cards">
            {/* Prompt Secrets Red-Line Readonly Cards (NO approve buttons!) */}
            {relevantSecretNotices.map((notice, idx) => (
              <div
                key={`sec-${idx}-${notice.expires_at}`}
                className="dock-card dock-card--secret"
                data-testid="dock-secret-redline-card"
              >
                <div className="card__top">
                  <span className="pill pill--danger">{t('wb.attn.secret_desktop_only')}</span>
                  <span className="meta-text">
                    {formatRemainingCountdown(notice.expires_at, nowSecs)
                      ? t('wb.secretExpires', {
                          time: formatRemainingCountdown(notice.expires_at, nowSecs)!,
                        })
                      : ''}
                  </span>
                </div>
                <div className="dock-card__title">
                  {t('wb.secretAliases', { aliases: notice.aliases.join(', ') })}
                </div>
                <div className="secret-redline-box__notice">{t('wb.secretCardNotice')}</div>
              </div>
            ))}

            {/* Tool Permissions, Access Confirmations, Elicitations */}
            {livePendingItems.map((item) => {
              if (item.kind === 'tool' && item.permission) {
                const perm = item.permission;
                return (
                  <div
                    key={perm.requestId}
                    className="dock-card"
                    data-testid={`dock-perm-${perm.requestId}`}
                  >
                    <div className="dock-card__title">{item.title || item.callId}</div>
                    {perm.description && <div className="meta-text">{perm.description}</div>}
                    {perm.subject && <div className="meta-text mono-wrap">{perm.subject}</div>}

                    {capabilities.canApproveStandard && (
                      <div className="action-row">
                        {perm.options.map((opt) => {
                          const isPersistentOption = isPersistentPermissionOptionKind(opt.kind);
                          const locked = isPersistentOption && !capabilities.canManagePersistentRules;
                          return (
                            <button
                              key={opt.optionId}
                              type="button"
                              className={`btn btn--xs ${
                                opt.kind.startsWith('allow')
                                  ? 'btn--primary'
                                  : opt.kind.startsWith('reject')
                                    ? 'btn--danger-outline'
                                    : 'btn--secondary'
                              }`}
                              disabled={busyAction !== null || locked}
                              title={locked ? t('acp.ruleLocked') : undefined}
                              onClick={() =>
                                handleRespondPermission(perm.requestId, opt.optionId, false)
                              }
                              data-testid={`perm-opt-${perm.requestId}-${opt.optionId}`}
                            >
                              {locked && <IconLock size={12} />}
                              {opt.name}
                            </button>
                          );
                        })}

                        {perm.ruleCandidate && (
                          <button
                            type="button"
                            className="btn btn--xs btn--secondary"
                            disabled={busyAction !== null || !capabilities.canManagePersistentRules}
                            title={
                              !capabilities.canManagePersistentRules ? t('acp.ruleLocked') : undefined
                            }
                            onClick={() => handleAddPersistentRule(perm.requestId)}
                            data-testid={`perm-rule-${perm.requestId}`}
                          >
                            {!capabilities.canManagePersistentRules && <IconLock size={12} />}
                            {t('acp.ruleAlwaysAllow')} ({perm.ruleCandidate.label})
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              }

              if (item.kind === 'access' && item.requestId) {
                const acc: AcpAccess = item;
                return (
                  <div
                    key={acc.requestId}
                    className="dock-card"
                    data-testid={`dock-access-${acc.requestId}`}
                  >
                    <div className="dock-card__title">
                      {t('acp.access.title', { kind: acc.accessKind })}
                    </div>
                    <div className="meta-text mono-wrap">{acc.path}</div>
                    {acc.detail && <div className="meta-text mono-wrap">{acc.detail}</div>}
                    {capabilities.canApproveStandard && (
                      <div className="action-row">
                        <button
                          type="button"
                          className="btn btn--xs btn--primary"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondAccess(acc.requestId!, 'once')}
                          data-testid={`access-once-${acc.requestId}`}
                        >
                          {t('acp.access.once')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--xs btn--secondary"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondAccess(acc.requestId!, 'session')}
                          data-testid={`access-session-${acc.requestId}`}
                        >
                          {t('acp.access.session')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--xs btn--danger-outline"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondAccess(acc.requestId!, 'deny')}
                          data-testid={`access-deny-${acc.requestId}`}
                        >
                          {t('acp.access.deny')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              }

              if (item.kind === 'elicitation' && item.requestId) {
                const el: AcpElicitation = item;
                const reqId: string = item.requestId;
                const currentVals = formValues[reqId] ?? {};
                const props = Object.entries(el.requestedSchema?.properties ?? {});
                return (
                  <div
                    key={reqId}
                    className="dock-card"
                    data-testid={`dock-elicitation-${reqId}`}
                  >
                    <div className="dock-card__title">
                      {el.mode === 'url'
                        ? t('acp.elicitation.urlTitle')
                        : t('acp.elicitation.formTitle')}
                    </div>
                    <div className="body-text">{el.message}</div>
                    {el.mode === 'url' && el.url && (
                      <div className="meta-text mono-wrap">
                        {el.site ? `${el.site} · ` : ''}
                        {el.url}
                      </div>
                    )}

                    {el.mode === 'form' && capabilities.canApproveStandard && (
                      <div className="elicitation-fields">
                        {props.map(([fieldKey, schema]) => {
                          const label = schema.title || fieldKey;
                          const choices =
                            schema.enum?.map((v) => ({ value: v, title: v })) ??
                            schema.oneOf?.map((o) => ({ value: o.const, title: o.title || o.const })) ??
                            schema.anyOf?.map((o) => ({ value: o.const, title: o.title || o.const }));

                          if (schema.type === 'boolean') {
                            return (
                              <label key={fieldKey} className="checkbox-row">
                                <input
                                  type="checkbox"
                                  checked={Boolean(currentVals[fieldKey] ?? schema.default ?? false)}
                                  onChange={(e) =>
                                    setElicitationField(reqId, fieldKey, e.target.checked)
                                  }
                                  data-testid={`el-field-${fieldKey}`}
                                />
                                <span>{label}</span>
                              </label>
                            );
                          }

                          if (choices && choices.length > 0) {
                            return (
                              <label key={fieldKey} className="field">
                                <span className="field__label">{label}</span>
                                <select
                                  className="field__select"
                                  value={String(currentVals[fieldKey] ?? schema.default ?? '')}
                                  onChange={(e) =>
                                    setElicitationField(reqId, fieldKey, e.target.value)
                                  }
                                  data-testid={`el-field-${fieldKey}`}
                                >
                                  <option value="">--</option>
                                  {choices.map((c) => (
                                    <option key={c.value} value={c.value}>
                                      {c.title}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            );
                          }

                          const isNumeric = schema.type === 'number' || schema.type === 'integer';
                          const rawValue =
                            fieldKey in currentVals ? currentVals[fieldKey] : schema.default;
                          const displayValue =
                            rawValue === undefined || rawValue === null ? '' : String(rawValue);

                          return (
                            <label key={fieldKey} className="field">
                              <span className="field__label">{label}</span>
                              <input
                                type={isNumeric ? 'number' : 'text'}
                                className="field__input"
                                value={displayValue}
                                onChange={(e) => {
                                  const nextStr = e.target.value;
                                  if (isNumeric) {
                                    if (nextStr === '') {
                                      setElicitationField(reqId, fieldKey, undefined);
                                    } else {
                                      const parsed = Number(nextStr);
                                      setElicitationField(
                                        reqId,
                                        fieldKey,
                                        Number.isNaN(parsed) ? undefined : parsed,
                                      );
                                    }
                                  } else {
                                    setElicitationField(reqId, fieldKey, nextStr);
                                  }
                                }}
                                data-testid={`el-field-${fieldKey}`}
                              />
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {capabilities.canApproveStandard && (
                      <div className="action-row">
                        <button
                          type="button"
                          className="btn btn--xs btn--primary"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondElicitation(el, 'accept')}
                          data-testid={`el-accept-${reqId}`}
                        >
                          {t('acp.elicitation.accept')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--xs btn--danger-outline"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondElicitation(el, 'decline')}
                          data-testid={`el-decline-${reqId}`}
                        >
                          {t('acp.elicitation.decline')}
                        </button>
                        <button
                          type="button"
                          className="btn btn--xs btn--ghost"
                          disabled={busyAction !== null}
                          onClick={() => handleRespondElicitation(el, 'cancel')}
                        >
                          {t('acp.elicitation.cancel')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              }
              return null;
            })}
          </div>}
        </div>
      )}

      {/* Mobile Composer Bar (Chat sub-tab) */}
      {subTab === 'chat' && (
        <div className="composer-bar" data-testid="acp-composer">
          {composerError && (
            <div className="notice-box notice-box--danger" role="alert" data-testid="composer-error">
              {composerError}
            </div>
          )}
          {voiceNotice && (
            <div className="notice-box notice-box--info" data-testid="voice-notice">
              {voiceNotice}
            </div>
          )}

          {draftImages.length > 0 && (
            <div className="attach-thumb-row" data-testid="draft-attachments">
              {draftImages.map((img) => (
                <div key={img.id} className="attach-thumb">
                  <img
                    className="attach-thumb__img"
                    src={`data:${img.mimeType};base64,${img.dataBase64}`}
                    alt={img.name}
                  />
                  <span className="attach-thumb__name">{img.name}</span>
                  <button
                    type="button"
                    className="attach-thumb__remove"
                    onClick={() =>
                      setDraftImages((prev) => prev.filter((item) => item.id !== img.id))
                    }
                    aria-label={t('common.delete')}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="composer-bar__row">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="sr-only"
              onChange={handleFileChange}
              data-testid="acp-photo-input"
            />
            <button
              type="button"
              className="icon-btn"
              disabled={!capabilities.canWriteSession || authRequired}
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('acp.photo')}
              data-testid="acp-photo-btn"
            >
              <IconCamera size={17} />
            </button>
            <button
              type="button"
              className={`icon-btn ${listening ? 'is-active' : ''}`}
              disabled={!capabilities.canWriteSession || authRequired}
              onClick={handleToggleVoice}
              aria-label={t('acp.voice')}
              data-testid="acp-voice-btn"
            >
              <IconMic size={17} />
            </button>
            <textarea
              className="composer-bar__input"
              rows={2}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              disabled={!capabilities.canWriteSession || authRequired}
              placeholder={
                listening ? t('acp.voiceListening') : t('acp.composerPlaceholder')
              }
              data-testid="acp-composer-input"
            />
            <div className="composer-bar__submit-col">
              {turnActive && capabilities.canWriteSession ? (
                <>
                  <button
                    type="button"
                    className="btn btn--sm btn--danger"
                    disabled={busyAction !== null}
                    onClick={handleStopTurn}
                    data-testid="acp-stop-btn"
                  >
                    ■ {t('acp.stop')}
                  </button>
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    disabled={busyAction !== null || (!draftText.trim() && draftImages.length === 0)}
                    onClick={() => handleSend(true)}
                    data-testid="acp-enqueue-btn"
                  >
                    + {t('acp.enqueue')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  disabled={
                    !capabilities.canWriteSession ||
                    authRequired ||
                    busyAction !== null ||
                    (!draftText.trim() && draftImages.length === 0)
                  }
                  onClick={() => handleSend(false)}
                  data-testid="acp-send-btn"
                >
                  {t('acp.send')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Same-Host Active Session Quick Switcher Sheet (R1) */}
      <MobileSheet
        open={switcherOpen}
        onClose={() => setSwitcherOpen(false)}
        testId="session-switcher-sheet"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('session.switchTitle')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-switcher-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setSwitcherOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <div className="switcher-list">
            {switcherList.map((item) => {
              const isCurrent = item.kind === 'acp' && item.id === snapshot.id;
              return (
                <button
                  key={`${item.kind}-${item.id}`}
                  type="button"
                  className={`switcher-item ${isCurrent ? 'is-current' : ''}`}
                  onClick={() => {
                    setSwitcherOpen(false);
                    if (!isCurrent && onSwitchSession) {
                      onSwitchSession(item.kind, item.id);
                    }
                  }}
                  data-testid={`session-switch-item-${item.kind}-${item.id}`}
                >
                  <div className="switcher-item__main">
                    <div className="switcher-item__top">
                      <span
                        className={`kind-tag ${
                          item.kind === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                        }`}
                      >
                        {item.kind === 'acp' ? 'ACP' : 'PTY'}
                      </span>
                      <span className="switcher-item__title">{item.title}</span>
                    </div>
                    <div className="meta-text">
                      {item.toolName} · {item.statusLabel}
                    </div>
                  </div>
                  <div className="switcher-item__right">
                    {isCurrent ? (
                      <span className="pill pill--accent">{t('session.switchCurrent')}</span>
                    ) : (
                      <span
                        className={`status-dot status-dot--${
                          item.needsAttention ? 'warn' : item.running ? 'ok' : 'off'
                        }`}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          {switcherList.length <= 1 && (
            <div className="meta-text" style={{ textAlign: 'center', paddingTop: 4 }}>
              {t('session.switchEmpty')}
            </div>
          )}
        </div>
      </MobileSheet>

      {/* Session Appearance & Host Info Sheet (R1) */}
      <MobileSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        testId="acp-settings-menu"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('session.appearance')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-menu-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setMenuOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <div className="settings-group card">
            <div className="settings-row">
              <span className="settings-row__label">{t('common.theme')}</span>
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                onClick={cycleTheme}
                data-testid="session-theme-toggle"
              >
                {themePreference === 'dark' ? (
                  <IconMoon size={14} />
                ) : themePreference === 'light' ? (
                  <IconSun size={14} />
                ) : (
                  <IconAutoTheme size={14} />
                )}
                <span>{t(`theme.${themePreference}`)}</span>
              </button>
            </div>
          </div>
        </div>
      </MobileSheet>
    </div>
  );
}
