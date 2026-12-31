import type { Page } from '@playwright/test';
import type { AcpCheckpointList, AcpEndpointSettings, AcpEndpointSummary, AcpRevertPreview, AcpRevertResult, AcpWorktreeChanges, AcpWorktreeFileDiff, EndpointLaunchOptions, EndpointTest, AcpNativeSession, AcpSessionSnapshot } from '../../src/types/acp';

/**
 * Synthetic native IPC for the ACP conversation surface. Nothing here spawns a CLI,
 * calls a model or reads a real conversation: the host is a plain object the test
 * drives, so the assertions are about Cliora's own wiring only.
 */
/** The one tool's ACP declaration, exactly as the registry publishes it. The UI must
 *  follow this field, not the tool id, so a test can declare any of the three states. */
type AcpDeclaration = {
  state: 'supported' | 'unverified' | 'unsupported';
  evidence?: 'interactive' | 'handshake' | 'documented' | 'none';
  reason?: string;
  defaultProtocol?: 'v1' | 'auto';
  entry?: { executable: string; args: string[]; origin: 'native' | 'vendor' | 'bridge'; dependency?: { name: string; installHint: string; installer?: 'npm' | 'pipx' }; capabilities?: Record<string, boolean>; yolo?: { kind: 'client' } | { kind: 'args'; args: string[] } | { kind: 'mode'; modeId: string } };
};

type Config = {
  interaction?: 'terminal' | 'acp';
  /** Defaults to a verified entry so the existing conversation flows stay unchanged. */
  acp?: AcpDeclaration;
  interactionError?: string | null;
  conversations?: Snapshot[];
  remoteHost?: boolean;
  failInteractionSave?: boolean;
  failLaunch?: string | null;
  sessions?: Array<Record<string, unknown>>;
  /** The terminal launch's own YOLO arguments; defaults to available. */
  yoloAvailable?: boolean;
  /** acp_authenticate rejects with this reason. */
  failAuth?: string | null;
  /** Accepting or reopening a url elicitation fails with this reason. */
  failUrlOpen?: string | null;
  /** Fields the interactive-login preview reports instead of the defaults. */
  loginPreview?: Partial<{ program: string; args: string[]; directory: string; host: string; account: string | null }>;
  /** acp_outgoing_requests answers these; a cancelled one must be listed here. */
  outgoing?: Array<{ id: number; method: string }>;
  /** acp_list_files answers from these relative paths (substring match). */
  files?: string[];
  /** acp_list_files reports more paths than it returned. */
  filesTruncated?: boolean;
  /** acp_list_files rejects with this reason while set. */
  failFiles?: string | null;
  /** acp_read_image answers: a path maps to its image or to a refusal reason; any
   *  other path is refused. */
  images?: Record<string, { name?: string; mimeType: string; dataBase64: string; size?: number } | string>;
  /** acp_native_sessions answers these pages in order (cursor `page-N`). */
  nativeSessions?: AcpNativeSession[][];
  /** acp_native_sessions rejects with this reason (an agent without session/list). */
  nativeSessionsError?: string | null;
  /** acp_media answers these payloads: a media record id maps to its base64 data. */
  mediaData?: Record<string, string>;
  /** The app theme the bootstrap reports; the terminal theme follows it. */
  theme?: 'light' | 'dark';
  /** acp_endpoints answers these rows. */
  endpoints?: AcpEndpointSummary[];
  /** list_acp_launch_presets answers these rows. */
  launchPresets?: Array<Record<string, unknown>>;
  /** acp_test_endpoint answers this result. */
  endpointTest?: EndpointTest;
  /** acp_save_endpoint rejects with this reason while set. */
  failEndpointSave?: string | null;
  /** Saved sessions whose startup restore fails with a detail message. */
  restoreFailures?: Array<{ session: Record<string, unknown>; detail: string; candidates?: unknown[] }>;
  holdRestoreReport?: boolean;
  /** acp_worktree_changes answers per session id (or default). */
  worktreeChanges?: Record<string, AcpWorktreeChanges> | AcpWorktreeChanges;
  /** acp_worktree_file_diff answers keyed by path. */
  worktreeDiffs?: Record<string, AcpWorktreeFileDiff>;
  /** workspace_compare_file_diff answers keyed by `left|right|path` or `path`. */
  compareDiffs?: Record<string, AcpWorktreeFileDiff>;
  /** workspace_git_file_diff answers keyed by `directory|path` or `path`. */
  directoryWorktreeDiffs?: Record<string, AcpWorktreeFileDiff>;
  /** acp_checkpoints answers per session id (or default). */
  checkpoints?: Record<string, AcpCheckpointList> | AcpCheckpointList;
  /** acp_preview_revert answers keyed by `turnId` or `turnId:path`. */
  revertPreviews?: Record<string, AcpRevertPreview>;
  /** acp_revert_checkpoint rejects with this reason while set. */
  failRevert?: string | null;
  /** acp_review_file_diff answers from these files, keyed by the path the view asks for;
   *  acp_revert_hunk and acp_undo_revert edit them like the host edits the disk. */
  reviewFiles?: Record<string, { baseText: string | null; currentText: string | null }>;
  /** acp_fork_session rejects with this reason while set. */
  failFork?: string | null;
  /** acp_fork_session forks, then rejects with `acp_fork_start_failed` and this reason
   *  while set: the new conversation did not start (ADR-4). */
  failForkStart?: string | null;
  /** acp_export_markdown rejects with this reason while set. */
  failExport?: string | null;
  /** Destination path returned by `plugin:dialog|save` for Markdown export (null simulates cancel). */
  exportDestination?: string | null;
  /** acp_respond_permission rejects for listed requestIds with the given message. */
  failPermissionRequests?: Record<string, string>;
  /** acp_respond_permission waits for window.__acpReleasePermission() while set. */
  holdPermission?: boolean;
  /** Optional saved prompt fixtures for `query_prompts` / `get_prompt` (R8 `@` Prompt mentions). */
  promptFixtures?: Array<{ id: string; title: string; body: string; version?: number; preview?: string; tags?: string[]; favorite?: boolean }>;
  /** Optional `secret_access_options` response fixture for local secret prompt preparation tests. */
  secretAccessOptions?: Record<string, unknown>;
  /** Restored session id map returned by `restore_workbench_sessions` (`oldId -> newId`). */
  restoredSessions?: Record<string, string>;
  /** Draft attachments the host already keeps, by draft key (ADR-6). They live in
   *  sessionStorage like the host's database, so a reload reads them back. */
  draftAttachments?: Record<string, unknown[]>;
  /** Serialized byte limit enforced by acp_draft_attachments_set (defaults to 24 MiB). */
  draftAttachmentMaxBytes?: number;
  /** Absolute file paths that no longer exist: a kept file there comes back `missing`. */
  missingPaths?: string[];
  /** The saved keep-awake preference (ADR-8); absent means the default (on). Kept in
   *  sessionStorage like the host's preferences, so a reload reads back what was saved. */
  keepAwakeWhileGenerating?: boolean;
  /** Saved "always allow" rules the host already keeps (ADR-9). Kept in sessionStorage
   *  like the host's table, so a reload reads them back. */
  permissionRules?: Array<Record<string, unknown>>;
  /** Optional simulated desktop chrome platform (`windows` / `macos` / `linux`) for
   *  tests that assert platform-specific titlebar dragging regardless of CI host OS. */
  windowChrome?: 'windows' | 'macos' | 'linux';
  /** Optional lazy subagent history pages keyed by `childSessionId` (array of pages or error string). */
  subagentHistory?: Record<string, Array<{
    items: unknown[];
    truncated?: boolean;
    totalItems?: number;
    nextOffset?: number | null;
    error?: string | null;
  }> | string>;
  /** Optional local prompt secret descriptors returned by `list_prompt_secrets` (zero plaintext). */
  promptSecrets?: Array<{
    id: string;
    alias: string;
    reference: string;
    version?: number;
    createdAt?: number;
    updatedAt?: number;
    status: 'available' | 'missing' | 'unknown' | 'unreadable';
  }>;
  /** `list_prompt_secrets` rejects with this reason while set. */
  failPromptSecrets?: string | null;
  /** `twiglane_start_review` rejects with this reason while set. */
  failTwiglane?: string | null;
};

/** The host's own snapshot shape: the mock never invents a field the host lacks. */
type Snapshot = AcpSessionSnapshot;

export async function installAcpMock(page: Page, config: Config = {}) {
  await page.addInitScript((config: Config) => {
    if (config.windowChrome === 'windows') {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', configurable: true });
    } else if (config.windowChrome === 'macos') {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', configurable: true });
    } else if (config.windowChrome === 'linux') {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', configurable: true });
    }
    if (config.remoteHost) localStorage.setItem('cliora:remote-target', 'ssh-fixture');
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number[]> } = { handlers: [], listens: {} };
    const conversations: Snapshot[] = (config.conversations ?? []).map((item) => JSON.parse(JSON.stringify(item)));
    const state = {
      interaction: config.interaction ?? 'acp',
      interactionError: config.interactionError ?? null,
      failInteractionSave: config.failInteractionSave ?? false,
      failLaunch: config.failLaunch ?? null,
      conversations,
      forgottenRestoreIds: [] as string[],
      releaseRestoreReport: null as (() => void) | null,
      installedOn: [] as string[],
      interactionSaves: [] as string[],
      /** set_power_settings: each saved keep-awake value (ADR-8). */
      powerSaves: [] as boolean[],
      launches: [] as Array<Record<string, unknown>>,
      prompts: [] as Array<[string, string]>,
      attachments: [] as Array<[string, unknown[]]>,
      authentications: [] as Array<[string, string]>,
      failAuth: config.failAuth ?? null,
      elicitationAnswers: [] as Array<[string, string, string, unknown]>,
      /** acp_respond_url_elicitation: accept/decline/cancel per request id. */
      urlElicitationAnswers: [] as Array<[string, string, string]>,
      /** acp_open_elicitation_url: a second attempt at opening an accepted page. */
      urlElicitationOpens: [] as Array<[string, string]>,
      /** While set, accepting or reopening a link request fails with this reason. */
      failUrlOpen: config.failUrlOpen ?? null,
      /** acp_events_ack: the event batches the window took. */
      confirmedBatches: [] as number[],
      /** acp_logout: the method id, or null for whatever the agent holds. */
      logouts: [] as Array<[string, string | null]>,
      /** acp_cancel_work_item: session, kind (tool/terminal/session), target and the
       *  child the tool call belongs to (null for the conversation's own). */
      workItemCancels: [] as Array<[string, string, string, string | null]>,
      /** acp_cancel_request: the request id the client withdrew. */
      requestCancels: [] as Array<[string, number | string]>,
      /** acp_compact: session ids that invoked native protocol compaction. */
      compacts: [] as string[],
      /** acp_load_subagent_history calls: [sessionId, childSessionId, offset, limit]. */
      subagentHistoryLoads: [] as Array<[string, string, number | null, number | null]>,
      /** list_prompt_secrets call count. */
      promptSecretQueries: 0,
      failPromptSecrets: config.failPromptSecrets ?? null as string | null,
      /** twiglane_start_review calls and optional failure reason. */
      twiglaneStarts: [] as string[],
      failTwiglane: config.failTwiglane ?? null as string | null,
      /** open_companion_terminal calls (ownerSessionId). */
      companionTerminalOpens: [] as string[],
      /** acp_outgoing_requests: the requests still waiting for the agent. */
      outgoing: (config.outgoing ?? []) as Array<{ id: number; method: string }>,
      /** preview_launch requests, so a test sees what the confirmation was built from. */
      previews: [] as Array<Record<string, unknown>>,
      fileQueries: [] as Array<[string, string, number]>,
      fileRefreshFlags: [] as boolean[],
      /** acp_list_files refuses with this reason while set (tests set it at run time). */
      failFiles: config.failFiles ?? null as string | null,
      /** acp_native_sessions waits for window.__acpReleaseHistory() while set. */
      holdHistory: false,
      imageReads: [] as Array<[string, string]>,
      workspaceImageReads: [] as Array<[string, string]>,
      /** acp_media answers from here: a media id maps to its base64 payload. */
      mediaReads: [] as Array<[string, string]>,
      mediaData: (config.mediaData ?? {}) as Record<string, string>,
      /** acp_read_image waits for window.__acpReleaseImage() while set. */
      holdImage: false,
      /** acp_list_files waits for window.__acpReleaseFiles() while set. */
      holdFiles: false,
      /** The answer of the one request a hold is waiting for; released by the window
       *  hooks below, which exist before any request does so a release that arrives
       *  while the caller is still typing is not lost. */
      releaseFiles: null as null | (() => void),
      releaseImage: null as null | (() => void),
      releaseHistory: null as null | ((reason?: string) => void),
      historyQueries: [] as Array<[string, string | null]>,
      secretAccessQueries: [] as Array<{ references?: string; toolId?: string }>,
      deletions: [] as Array<[string, string]>,
      modes: [] as Array<[string, string]>,
      configs: [] as Array<[string, string, unknown]>,
      failSetting: null as string | null,
      /** acp_set_mode/acp_set_config wait for window.__acpReleaseSetting() while set. */
      holdSetting: false,
      releaseSetting: null as null | (() => void),
      /** acp_prompt rejects with this reason while set (tests set it at run time). */
      failPrompt: null as string | null,
      /** acp_cancel rejects with this reason while set (tests set it at run time). */
      failCancel: null as string | null,
      /** acp_force_stop rejects with this reason while set (tests set it at run time). */
      failForceStop: null as string | null,
      /** acp_prompt waits for window.__acpReleasePrompt(reason?) while set. */
      holdPrompt: false,
      cancels: [] as string[],
      forceStops: [] as string[],
      answers: [] as Array<[string, string, string | null]>,
      failPermissionRequests: { ...(config.failPermissionRequests ?? {}) } as Record<string, string>,
      holdPermission: Boolean(config.holdPermission),
      releasePermission: null as null | (() => void),
      accessAnswers: [] as Array<[string, string, string]>,
      revokes: [] as Array<[string, string[]]>,
      /** acp_revoke_grants rejects with this reason while set. */
      failRevoke: null as string | null,
      kills: [] as Array<[string, string]>,
      opens: [] as Array<[string, string]>,
      closes: [] as string[],
      sessions: (config.sessions ?? []) as Array<Record<string, unknown>>,
      /** acp_endpoints answers from here; a save appends one row. */
      endpoints: (config.endpoints ?? []) as AcpEndpointSummary[],
      launchPresets: (config.launchPresets ?? []) as Array<Record<string, unknown>>,
      endpointSaves: [] as AcpEndpointSettings[],
      endpointDeletes: [] as string[],
      endpointTests: [] as string[],
      endpointDraftTests: [] as AcpEndpointSettings[],
      endpointStarts: [] as Array<[string, string | null, EndpointLaunchOptions | null]>,
      failEndpointSave: config.failEndpointSave ?? null,
      endpointTest: (config.endpointTest ?? null) as EndpointTest | null,
      /** acp_reconnect: the sessions a new connection generation was opened for. */
      reconnects: [] as string[],
      /** acp_resume_session: the endpoint sessions asked to replay their history. */
      resumes: [] as string[],
      worktreeQueries: [] as string[],
      worktreeDiffQueries: [] as Array<[string, string]>,
      checkpointQueries: [] as string[],
      revertPreviews: [] as Array<[string, string, string | null]>,
      reverts: [] as Array<[string, string, string | null]>,
      reviewQueries: [] as Array<[string, string, string]>,
      hunkReverts: [] as Array<{ sessionId: string; scope: string; path: string; baseRef: string; expectedHash: string; hunk: Record<string, number> }>,
      hunkStageActions: [] as Array<{ action: 'stage' | 'unstage'; directory: string; path: string; baseRef: string; expectedHash: string; hunk: Record<string, number> }>,
      undos: [] as Array<[string, string]>,
      reviewFiles: JSON.parse(JSON.stringify(config.reviewFiles ?? {})) as Record<string, { baseText: string | null; currentText: string | null }>,
      undoRecord: null as null | { id: string; files: Array<{ path: string; before: string | null; after: string | null }> },
      undoSeq: 0,
      forks: [] as Array<[string, string | null, string | null]>,
      /** The checkpoint, revert, undo and fork commands in the order they arrived (ADR-6). */
      rewindCalls: [] as string[],
      /** The prompt each fork was asked to send once resumed, in fork order (ADR-4). */
      forkPrompts: [] as Array<{ text: string; attachments: unknown[] } | null>,
      exports: [] as Array<[string, string]>,
      failRevert: config.failRevert ?? null,
      failFork: config.failFork ?? null,
      failForkStart: config.failForkStart ?? null,
      failExport: config.failExport ?? null,
      exportDestination: config.exportDestination ?? null as string | null,
      saveDialogs: [] as Array<Record<string, unknown>>,
      /** acp_draft_attachments_set/delete calls, in order: [key, attachments | null]. */
      draftAttachmentWrites: [] as Array<[string, unknown[] | null]>,
      /** acp_set_auto_approve calls: [session, enabled] (ADR-9). */
      autoApproveChanges: [] as Array<[string, boolean]>,
      /** acp_set_permission_profile calls: [session, profile] (R14). */
      permissionProfileChanges: [] as Array<[string, string]>,
      /** SQLite-backed acp_config_catalog_v1 mock store (R15). */
      configCatalog: [] as Array<Record<string, unknown>>,
      /** Custom stdio ACP agents & Registry mock store (R16). */
      customAgents: [] as Array<Record<string, unknown>>,
      registrySources: [{ id: 'official', name: 'Official ACP Registry', url: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', official: true, enabled: true }] as Array<Record<string, unknown>>,
      registryEntries: [] as Array<Record<string, unknown>>,
      /** Requests the host decided without a card: [session, requestId, code]. */
      autoDecisions: [] as Array<[string, string, string]>,
      /** acp_add_permission_rule calls: [session, requestId]. */
      ruleAdds: [] as Array<[string, string]>,
      /** acp_permission_rule_delete calls: rule ids. */
      ruleDeletes: [] as string[],
      /** window_start_dragging calls (ADR-11). */
      windowDragStarts: 0,
      /** plugin:window|toggle_maximize calls (ADR-11). */
      windowToggleMaximizes: 0,
      /** plugin:window|minimize calls. */
      windowMinimizes: 0,
      /** plugin:window|close calls. */
      windowCloses: 0,
      /** Current synthetic maximized state returned by plugin:window|is_maximized. */
      windowMaximized: false,
    };
    // What the host publishes before the workbench has subscribed waits for the
    // subscription, in order: a test that pushes an event right after the first render
    // must not race the asynchronous listen (a lost terminal record, a card without
    // its record). Other channels keep the plain "nobody listens, nothing happens".
    const early: Record<string, unknown[]> = {};
    const queued = (name: string) => name === 'cliora:acp-event';
    const emit = (name: string, payload: unknown) => {
      const ids = bridge.listens[name];
      if (!ids?.length) {
        if (queued(name)) (early[name] ??= []).push(payload);
        return;
      }
      for (const index of ids) bridge.handlers[index]?.({ payload });
    };
    // Published on the descriptor exactly like the registry does, entry included.
    const acpDeclaration = (): Record<string, unknown> => {
      const declared = config.acp ?? { state: 'supported' as const, evidence: 'interactive' as const, reason: '' };
      return {
        state: declared.state,
        evidence: declared.evidence ?? (declared.state === 'unsupported' ? 'none' : 'handshake'),
        reason: declared.reason ?? '',
        ...(declared.defaultProtocol ? { defaultProtocol: declared.defaultProtocol } : {}),
        ...(declared.entry ? { entry: { capabilities: { session: true, authorization: true, cancel: true, resume: false }, args: [], origin: 'native', executable: 'codex-acp', ...declared.entry } } : {}),
      };
    };
    const settings = () => ({
      selected: 'workbench',
      terminals: [{ id: 'workbench', label: '工作台', available: true }, { id: 'windows_terminal', label: 'Windows Terminal', available: true }],
      cliMode: 'normal' as const,
      projectMode: 'normal' as const,
      interaction: state.interaction,
      interactionError: state.interactionError,
      presets: [],
    });
    const find = (id: string) => conversations.find((item) => item.id === id);
    // The host's draft attachment rows (src-tauri/src/acp/drafts.rs), kept across a reload.
    const DRAFT_STORE = 'cliora:mock-acp-draft-attachments';
    if (sessionStorage.getItem(DRAFT_STORE) === null) sessionStorage.setItem(DRAFT_STORE, JSON.stringify(config.draftAttachments ?? {}));
    const draftStore = (): Record<string, any[]> => JSON.parse(sessionStorage.getItem(DRAFT_STORE) ?? '{}');
    // The host's saved keep-awake preference (ADR-8), kept across a reload.
    const POWER_STORE = 'cliora:mock-keep-awake';
    if (sessionStorage.getItem(POWER_STORE) === null && config.keepAwakeWhileGenerating !== undefined) sessionStorage.setItem(POWER_STORE, String(config.keepAwakeWhileGenerating));
    const keepAwake = () => sessionStorage.getItem(POWER_STORE) !== 'false';
    // The host's "always allow" rules table (ADR-9), kept across a reload.
    const RULE_STORE = 'cliora:mock-acp-permission-rules';
    if (sessionStorage.getItem(RULE_STORE) === null) sessionStorage.setItem(RULE_STORE, JSON.stringify(config.permissionRules ?? []));
    const ruleStore = (): any[] => JSON.parse(sessionStorage.getItem(RULE_STORE) ?? '[]');
    const saveRules = (rules: any[]) => sessionStorage.setItem(RULE_STORE, JSON.stringify(rules));
    let ruleSeq = 0;
    /* The host's own decision for one authorization request (src-tauri/src/acp/mod.rs
       open_permission and permission_rules.rs): auto-approval first, then a saved rule of
       this project and agent, otherwise a card that may offer a rule candidate. */
    const RULE_KINDS = ['execute', 'read', 'edit', 'delete', 'move', 'search', 'fetch'];
    const commandTokens = (command: unknown): string[] | null => {
      if (typeof command !== 'string' || /[\n\r;&|`$<>()]/.test(command)) return null;
      const tokens = command.trim().split(/\s+/).filter(Boolean);
      return tokens.length ? tokens : null;
    };
    const requestScope = (call: Record<string, any>) => {
      const kind = String(call.toolKind ?? '');
      if (!RULE_KINDS.includes(kind)) return null;
      if (kind !== 'execute') return { toolKind: kind, tokens: null as string[] | null };
      const tokens = commandTokens(call.command);
      return tokens ? { toolKind: kind, tokens } : null;
    };
    const ruleProjectKey = (snapshot: any) => String(snapshot.projectId ?? snapshot.directory ?? '').trim();
    let currentTheme = config.theme ?? 'light';
    const preferences = () => ({ schema_version: 1, managed_tools: ['codex'], theme: currentTheme, remote_ssh_enabled: !!config.remoteHost, keep_awake_while_generating: keepAwake() });
    const codexSummary = { id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' };
    /* The host's queue (src-tauri/src/acp/queue.rs): it lives with the session and sends
       its head when a turn ends. Tests drive the host's state with __acpSessionState; the
       mock acts on each change the way the host acts on its own turn ends. */
    type MockQueued = { id: string; text: string; attachments: unknown[]; labels: Array<{ kind: string; name: string }>; immediate?: boolean; editing?: boolean };
    type MockQueue = { items: MockQueued[]; paused: boolean; error: string };
    const schedules: Record<string, { handled: string | null; inFlight: string | null | undefined; sending: boolean; stopped?: boolean }> = {};
    let queueSeq = 0;
    const queueOf = (id: string): MockQueue => {
      const snapshot = find(id) as any;
      if (!snapshot) return { items: [], paused: false, error: '' };
      snapshot.queue ??= { items: [], paused: false, error: '' };
      return snapshot.queue;
    };
    const view = (queue: MockQueue, snapshot?: any) => {
      const steerMode = snapshot?.agent?.sessionCapabilities?.steer ? 'native' : 'interruptFallback';
      const hasPending = Boolean(snapshot && ((snapshot.pending?.length ?? 0) > 0 || snapshot.state === 'waiting_permission'));
      return {
        items: queue.items.map(({ id, text, labels, immediate, editing }) => ({
          id,
          text,
          attachments: labels,
          intent: immediate ? 'steer' : 'queue',
          ...(immediate ? { immediate, steerMode, ...(hasPending ? { blockedByPending: true } : {}) } : {}),
          ...(editing ? { editing } : {}),
        })),
        paused: queue.paused,
        error: queue.error,
      };
    };
    const publishQueue = (id: string, next: MockQueue) => {
      const snapshot = find(id) as any;
      if (!snapshot) return;
      snapshot.queue = next.items.length ? next : { items: [], paused: false, error: '' };
      emit('cliora:acp-event', { sessionId: id, seq: Number(snapshot.seq ?? 1), kind: 'snapshot', snapshot: { ...snapshot, queue: view(snapshot.queue, snapshot) } });
    };
    const turnEnds = (id: string) => ((find(id)?.timeline ?? []) as Array<{ kind: string; id: string; reason?: string }>).filter((item) => item.kind === 'turn');
    const pauseQueue = (queue: MockQueue): MockQueue => ({ ...queue, paused: true, items: queue.items.map(({ immediate, ...rest }) => (void immediate, rest)) });
    const deliver = async (id: string, text: string, attachments: unknown[]) => {
      if (state.failPrompt) throw { message: state.failPrompt };
      if (state.holdPrompt) {
        await new Promise((resolve, reject) => {
          (window as any).__acpReleasePrompt = (reason?: string) => {
            state.holdPrompt = false;
            if (reason) { reject({ message: reason }); return; }
            resolve(null);
          };
        });
      }
      state.prompts.push([id, text]); state.attachments.push([id, attachments]);
    };
    const stepQueue = (id: string) => {
      const snapshot = find(id) as any;
      if (!snapshot) return;
      const turns = turnEnds(id);
      const schedule = schedules[id] ??= { handled: turns.at(-1)?.id ?? null, inFlight: undefined, sending: false };
      const live = !['closed', 'failed'].includes(snapshot.state);
      const busy = ['running', 'stopping', 'waiting_permission'].includes(snapshot.state);
      const login = snapshot.state === 'auth_required';
      const idle = snapshot.state === 'ready';
      const after = (handled: string | null) => { const at = turns.findIndex((turn) => turn.id === handled); return handled === null ? turns : turns.slice(at + 1); };
      if (schedule.inFlight !== undefined && (busy || after(schedule.inFlight).length)) schedule.inFlight = undefined;
      let reason: string | null = null;
      const fresh = after(schedule.handled);
      if (fresh.length && (idle || login || !live)) { schedule.handled = fresh.at(-1)!.id; reason = fresh.at(-1)!.reason ?? 'unknown'; schedule.stopped = false; }
      // A stop ends the turn as cancelled even when a test publishes only the state.
      else if (schedule.stopped && idle) { reason = 'cancelled'; schedule.stopped = false; }
      const queue = queueOf(id);
      if (!queue.items.length || !live) return;
      if (login) { if (!queue.paused) publishQueue(id, pauseQueue(queue)); return; }
      const head = queue.items[0];
      if (reason && reason !== 'end_turn' && !(reason === 'cancelled' && head.immediate)) {
        if (!queue.paused || head.immediate) publishQueue(id, pauseQueue(queue));
        return;
      }
      if (schedule.inFlight !== undefined || schedule.sending || !idle || head.editing) return;
      if (queue.paused && !head.immediate) return;
      schedule.sending = true;
      schedule.inFlight = turns.at(-1)?.id ?? null;
      publishQueue(id, { ...queue, items: queue.items.slice(1) });
      void deliver(id, head.text, head.attachments).then(() => {
        schedule.sending = false;
        stepQueue(id);
      }, (failure: { message?: string }) => {
        schedule.sending = false;
        schedule.inFlight = undefined;
        const current = queueOf(id);
        const { immediate, ...rest } = head; void immediate;
        publishQueue(id, { paused: true, error: String(failure?.message ?? failure), items: [rest, ...current.items.map(({ immediate: _, ...item }) => (void _, item))] });
      });
    };
    const applyQueue = (id: string, op: Record<string, any>) => {
      if (op.op === 'guide') {
        const live = find(id) as any;
        if (live.state !== 'running' || live.pending?.length || live.foreground.actionTurnId !== op.turnId ||
          live.agent?.sessionCapabilities?.steer !== !op.interrupt) throw new Error('stale action');
        if (op.interrupt) state.cancels.push(id);
        op = op.prompt.kind === 'draft' ? { ...op.prompt, op: 'addSteer' } : { op: 'steer', id: op.prompt.id };
      }
      const snapshot = find(id) as any;
      const queue = queueOf(id);
      let items = [...queue.items];
      let next: MockQueue = { ...queue, items };
      let taken: MockQueued | null = null;
      const index = items.findIndex((item) => item.id === op.id);
      const isSteerTrigger = op.op === 'addSteer' || op.op === 'steer' || op.op === 'sendNow' || (op.op === 'add' && op.immediate);
      if (op.op === 'add') {
        const entry: MockQueued = { id: `queued-${++queueSeq}`, text: op.text, attachments: op.attachments ?? [], labels: op.labels ?? [], ...(op.immediate ? { immediate: true } : {}) };
        next.items = op.immediate ? [entry, ...items.map(({ immediate, ...rest }) => (void immediate, rest))] : [...items, entry];
      } else if (op.op === 'addSteer') {
        const entry: MockQueued = { id: `queued-${++queueSeq}`, text: op.text, attachments: op.attachments ?? [], labels: op.labels ?? [], immediate: true };
        next.items = [entry, ...items.map(({ immediate, ...rest }) => (void immediate, rest))];
      } else if (op.op === 'update' && index >= 0) {
        const { editing, ...rest } = items[index]; void editing;
        items[index] = { ...rest, text: op.text };
      } else if (op.op === 'edit') {
        next.items = items.map(({ editing, ...rest }) => (void editing, rest.id === op.id ? { ...rest, editing: true } : rest));
      } else if (op.op === 'move' && index >= 0) {
        const target = index + (op.delta > 0 ? 1 : -1);
        if (target >= 0 && target < items.length) { const [entry] = items.splice(index, 1); items.splice(target, 0, entry); }
      } else if (op.op === 'remove' && index >= 0) {
        [taken] = items.splice(index, 1);
        if (!items.length) next = { items: [], paused: false, error: '' };
      } else if ((op.op === 'sendNow' || op.op === 'steer') && index >= 0) {
        const [entry] = items.splice(index, 1);
        const { editing, ...rest } = entry; void editing;
        next.items = [{ ...rest, immediate: true }, ...items.map(({ immediate, ...item }) => (void immediate, item))];
      } else if (op.op === 'pause') next = pauseQueue(queue);
      else if (op.op === 'resume') next = { ...queue, paused: false, error: '' };

      // R11: native mid-turn steering injects at step boundary without cancelling the turn,
      // UNLESS a permission/AskUserQuestion is pending (never bypass pending approvals!).
      const hasPending = Boolean(snapshot && ((snapshot.pending?.length ?? 0) > 0 || snapshot.state === 'waiting_permission'));
      const nativeSteer = Boolean(snapshot?.agent?.sessionCapabilities?.steer);
      if (isSteerTrigger && nativeSteer && !hasPending && snapshot?.state === 'running' && next.items[0]?.immediate && !next.items[0]?.editing) {
        const [steered] = next.items.splice(0, 1);
        (state as any).steered ??= [];
        (state as any).steered.push([id, steered.text]);
        snapshot.timeline = [
          ...(snapshot.timeline ?? []),
          { kind: 'message', id: `steer-msg-${++queueSeq}`, role: 'user', text: steered.text, truncated: false, turnId: 'turn-active', subagent: null },
        ];
        publishQueue(id, next);
        return { queue: view(queueOf(id), snapshot), taken: null };
      }

      publishQueue(id, next);
      if (!hasPending) stepQueue(id);
      return { queue: view(queueOf(id), snapshot), taken: taken ? { id: taken.id, text: taken.text, attachments: taken.attachments, labels: taken.labels } : null };
    };
    // The host's content hash, stood in by the text itself: equal text, equal hash.
    const reviewHash = (text: string | null) => (text == null ? 'absent' : `h:${text.length}:${text}`);
    const reviewBaseRef = (text: string | null) => (text == null ? 'absent' : `blob:${text.length}`);
    const spliceLines = (base: string, current: string, hunk: Record<string, number>) => {
      const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      const baseLines = lines(base);
      const currentLines = lines(current);
      const oldFrom = hunk.oldStart - 1;
      const newFrom = hunk.newStart - 1;
      if (oldFrom < 0 || newFrom < 0 || oldFrom + hunk.oldCount > baseLines.length || newFrom + hunk.newCount > currentLines.length) return null;
      return [...currentLines.slice(0, newFrom), ...baseLines.slice(oldFrom, oldFrom + hunk.oldCount), ...currentLines.slice(newFrom + hunk.newCount)].join('');
    };
    const reviewUnavailable = (sessionId: string) => {
      const found = find(sessionId);
      if (found?.transport?.target === 'endpoint') return 'endpoint_unsupported';
      if (found?.transport?.target === 'remote') return 'ssh_unsupported';
      return null;
    };
    Object.assign(window, {
      isTauri: true,
      __acpTest: state,
      /** Let the one held answer through (or reject it). Defined from the start, so a
       *  release typed before the request was made still ends the hold. */
      __acpReleaseFiles: () => { const done = state.releaseFiles; state.releaseFiles = null; state.holdFiles = false; done?.(); },
      __acpReleaseImage: () => { const done = state.releaseImage; state.releaseImage = null; state.holdImage = false; done?.(); },
      __acpReleaseHistory: (reason?: string) => { const done = state.releaseHistory; state.releaseHistory = null; state.holdHistory = false; done?.(reason); },
      __acpReleaseSetting: () => { const done = state.releaseSetting; state.releaseSetting = null; state.holdSetting = false; done?.(); },
      __acpReleasePermission: () => { const done = state.releasePermission; state.releasePermission = null; state.holdPermission = false; done?.(); },
      __acpEvent: (event: Record<string, unknown>) => {
        // The mock is the host side: what it publishes stays readable afterwards, so a
        // media record announced by an event answers a later acp_media read for it.
        const snapshot = find(String(event.sessionId ?? ''));
        if (snapshot && event.kind === 'media' && Array.isArray(event.records)) {
          snapshot.media = event.records;
        }
        const published = snapshot && event.kind === 'snapshot' && event.snapshot
          ? { ...event, snapshot: { ...(event.snapshot as object), queue: view(queueOf(snapshot.id)) } }
          : event;
        emit('cliora:acp-event', published);
        if (snapshot) setTimeout(() => stepQueue(snapshot.id), 0);
      },
      /** A native (desktop) drop: the webview delivers paths at a physical position. */
      __acpDrop: (paths: string[], position: { x: number; y: number }) => emit('tauri://drag-drop', { type: 'drop', paths, position }),
      /** Any other native event, e.g. the startup update offer `cliora:update-available`. */
      __acpEmit: (name: string, payload: unknown) => emit(name, payload),
      __acpSessionState: (id: string, patch: Record<string, unknown>) => {
        const snapshot = find(id);
        if (snapshot) Object.assign(snapshot, patch);
        emit('cliora:acp-event', { sessionId: id, seq: Number(patch.seq ?? snapshot?.seq ?? 1), kind: 'snapshot', snapshot: snapshot && { ...snapshot, queue: view(queueOf(id)) } });
        if (snapshot) setTimeout(() => stepQueue(id), 0);
      },
      /** The agent asks for authorization (ADR-9): the mock decides it like the host —
       *  auto-approval, then a saved rule, otherwise a card (with a rule candidate when
       *  the request's scope reads reliably). `command` is the execute request's command. */
      __acpAskPermission: (sessionId: string, call: { callId: string; title: string; toolKind: string; command?: string; requestId: string; turnId?: string; options?: Array<{ optionId: string; name: string; kind: string }> }) => {
        const snapshot = find(sessionId) as any;
        if (!snapshot) return;
        const turnId = call.turnId ?? 'turn-1';
        const options = call.options ?? [
          { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
          { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
          { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
        ];
        const tool: any = {
          kind: 'tool', id: `tool:${call.callId}`, callId: call.callId, title: call.title, toolKind: call.toolKind, status: 'pending',
          content: [], locations: [], rawInput: call.command ? JSON.stringify({ command: call.command }) : null, capabilities: [], turnId, subagent: null, permission: null,
        };
        const projectKey = ruleProjectKey(snapshot);
        const scope = projectKey ? requestScope(call) : null;
        const notice = (code: string, rule?: any) => ({
          kind: 'notice', id: `notice-${call.requestId}`, level: 'info', code, text: `已自动允许：${call.title}（允许一次）`, turnId, source: 'host', subagent: null,
          ...(rule ? { rule: { ruleId: rule.id, toolKind: rule.toolKind, ...(rule.commandPrefix ? { commandPrefix: rule.commandPrefix } : {}), label: rule.label } } : {}),
        });
        const rule = scope && ruleStore().find((item) => item.projectKey === projectKey && item.toolId === snapshot.toolId && item.toolKind === scope.toolKind
          && (scope.tokens
            ? !!item.commandPrefix && item.commandPrefix.split(/\s+/).every((token: string, index: number) => scope.tokens![index] === token)
            : !item.commandPrefix));
        if (snapshot.autoApprove || rule) {
          const code = snapshot.autoApprove ? 'yolo_allowed' : 'rule_allowed';
          state.autoDecisions.push([sessionId, call.requestId, code]);
          snapshot.timeline = [...snapshot.timeline, { ...tool, status: 'in_progress' }, notice(code, snapshot.autoApprove ? undefined : rule)];
        } else {
          const candidate = scope ? { toolKind: scope.toolKind, ...(scope.tokens ? { commandPrefix: scope.tokens.slice(0, 2).join(' ') } : {}), label: scope.tokens ? scope.tokens.slice(0, 2).join(' ') : scope.toolKind } : null;
          tool.permission = { userQuestion: false, requestId: call.requestId, turnId, options, ...(candidate ? { ruleCandidate: candidate } : {}) };
          snapshot.timeline = [...snapshot.timeline, tool];
          snapshot.pending = [...snapshot.pending, call.requestId];
          snapshot.state = 'waiting_permission';
        }
        snapshot.seq = Number(snapshot.seq ?? 1) + 1;
        emit('cliora:acp-event', { sessionId, seq: snapshot.seq, kind: 'snapshot', snapshot: { ...snapshot, queue: view(queueOf(sessionId)) } });
      },
      /** An edit made outside Cliora to a reviewed file (the next review sees it). */
      __acpEditReviewFile: (path: string, text: string | null) => {
        const file = state.reviewFiles[path];
        if (file) file.currentText = text;
      },
      /** Update the mock host's snapshot without emitting an event (simulates a missed transition). */
      __acpSetHostSnapshot: (id: string, patch: Record<string, unknown>) => {
        const snapshot = find(id);
        if (snapshot) Object.assign(snapshot, patch);
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: preferences(), tools: [codexSummary] };
          if (command === 'set_theme') {
            currentTheme = args.theme ?? currentTheme;
            return { preferences: preferences(), tools: [codexSummary] };
          }
          if (command === 'set_language') return { preferences: { ...preferences(), language: args.language }, tools: [codexSummary] };
          if (command === 'set_power_settings') {
            state.powerSaves.push(Boolean(args.keepAwakeWhileGenerating));
            sessionStorage.setItem(POWER_STORE, String(Boolean(args.keepAwakeWhileGenerating)));
            return { preferences: preferences(), tools: [codexSummary] };
          }
          if (command === 'list_cli_adapters') return {
            registered: [{
              id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: config.yoloAvailable ?? true, resumeLatestAvailable: false, projectModelOverride: false,
              launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' },
              resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
              acp: acpDeclaration(),
            }],
            managedIds: ['codex'],
            preservedUnknown: [],
          };
          if (command === 'get_launch_settings') return settings();
          if (command === 'set_launch_interaction') {
            state.interactionSaves.push(args.mode);
            if (state.failInteractionSave) throw { message: '启动方式写入失败' };
            state.interaction = args.mode;
            state.interactionError = null;
            return settings();
          }
          if (command === 'set_preferred_terminal') return settings();
          if (command === 'get_tray_status') return { available: true, error: null };
          if (command === 'window_start_dragging') { state.windowDragStarts += 1; return null; }
          if (command === 'plugin:window|is_maximized') return state.windowMaximized;
          if (command === 'plugin:window|toggle_maximize') { state.windowToggleMaximizes += 1; state.windowMaximized = !state.windowMaximized; return null; }
          if (command === 'plugin:window|minimize') { state.windowMinimizes += 1; return null; }
          if (command === 'plugin:window|close') { state.windowCloses += 1; return null; }
          if (command === 'list_workbench_sessions') return state.sessions;
          if (command === 'list_workbench_restore_sessions') {
            const restoredEntries = !sessionStorage.getItem('__acpMockRestoredDone')
              ? Object.entries(config.restoredSessions ?? {}).map(([oldId, newId]) => {
                const target = find(newId);
                return {
                  id: oldId,
                  toolId: target?.toolId ?? 'codex',
                  projectId: target?.projectId ?? null,
                  directory: target?.directory ?? 'C:/work',
                  mode: target?.mode ?? 'normal',
                  interaction: 'acp',
                  startedAt: 1,
                  stoppedAt: 2,
                  nativeId: target?.nativeSessionId ?? null,
                  accountId: null,
                  contextId: null,
                };
              })
              : [];
            return [
              ...restoredEntries,
              ...(config.restoreFailures ?? []).map((item) => item.session),
            ].filter((session) => !state.forgottenRestoreIds.includes(String(session.id)));
          }
          if (command === 'restore_workbench_sessions') {
            const failures = (config.restoreFailures ?? []).map((item) => ({ session: item.session, detail: item.detail, candidates: item.candidates ?? [] }));
            if (config.holdRestoreReport) {
              const first = failures[0];
              if (first) emit('cliora:workbench-restore', {
                restoreId: 'batch', savedSessionId: first.session.id, stage: 'failed', detail: first.detail,
              });
              await new Promise<void>((resolve) => { state.releaseRestoreReport = resolve; });
              state.releaseRestoreReport = null;
            }
            const restored = !sessionStorage.getItem('__acpMockRestoredDone') ? (config.restoredSessions ?? {}) : {};
            if (Object.keys(restored).length) sessionStorage.setItem('__acpMockRestoredDone', '1');
            return { restored, failures };
          }
          if (command === 'forget_workbench_restore') {
            state.forgottenRestoreIds.push(args.sessionId);
            return null;
          }
          if (command === 'get_workbench_grid_layout') {
            return (window as any).__workbenchGridLayout ?? null;
          }
          if (command === 'save_workbench_grid_layout') {
            (window as any).__workbenchGridLayout = args.layout;
            return null;
          }
          if (command === 'list_projects') return [];
          if (command === 'list_business_workspaces' || command === 'list_workspace_session_contexts') return [];
          if (command === 'list_remote_projects') return config.remoteHost ? [{ id: 'folder', targetId: 'ssh-fixture', name: 'repo', path: '/srv/repo', updatedAt: 1 }] : [];
          if (command === 'list_remote_targets') return config.remoteHost ? [{ id: 'ssh-fixture', name: 'SSH fixture', host: 'example.test', user: 'fixture', port: 22, authMethod: 'key', enabled: true, defaultPath: '/srv/repo', updatedAt: 1 }] : [];
          if (command === 'acp_dependency_installed') return state.installedOn.includes(args.targetId ?? 'local');
          if (command === 'acp_dependency_probe') {
            const installed = state.installedOn.includes(args.targetId ?? 'local');
            return {
              status: installed ? 'installed' : 'missing',
              packageName: '',
              executable: String(args.toolId ?? ''),
              path: installed ? '/usr/local/bin/acp-bridge' : null,
              version: installed ? '1.0.0' : null,
              managed: installed,
              obsoletePackage: null,
              obsoletePath: null,
              detail: null,
            };
          }
          if (command === 'acp_dependency_latest_version') return '1.0.0';
          if ((command === 'maintain_registered_cli' || command === 'maintain_remote_cli') && args.action === 'install_acp') {
            state.installedOn.push(command === 'maintain_remote_cli' ? args.targetId : 'local');
            return { output: 'installed', version: null };
          }
          if (command === 'list_remote_sessions') return [];
          if (command === 'list_worktree_ledger') return [];
          if (command === 'acp_events_ack') { state.confirmedBatches.push(args.batch); return null; }
          // The host answers only what the window lacks.
          if (command === 'list_acp_sessions') return conversations.filter((item) => !(args.known?.[item.id] >= item.seq)).map((item) => ({ ...item, queue: view(queueOf(item.id)) }));
          if (command === 'acp_session') { const found = find(args.sessionId); return found ? { ...found, queue: view(queueOf(found.id)) } : null; }
          if (command === 'acp_queue') return applyQueue(args.sessionId, args.op);
          if (command === 'acp_prompt') {
            if (state.failPrompt) throw { message: state.failPrompt };
            // A prompt whose attachment waits for an approval card: it answers only when
            // the test releases it (with a reason to reject, as a stop or a denial does).
            if (state.holdPrompt) {
              return new Promise((resolve, reject) => {
                (window as any).__acpReleasePrompt = (reason?: string) => {
                  state.holdPrompt = false;
                  if (reason) { reject({ message: reason }); return; }
                  state.prompts.push([args.sessionId, args.text]); state.attachments.push([args.sessionId, args.attachments ?? []]);
                  resolve(null);
                };
              });
            }
            state.prompts.push([args.sessionId, args.text]); state.attachments.push([args.sessionId, args.attachments ?? []]); return null;
          }
          if (command === 'acp_authenticate') {
            state.authentications.push([args.sessionId, args.methodId]);
            if (state.failAuth) throw { message: state.failAuth };
            return null;
          }
          if (command === 'acp_respond_elicitation') { state.elicitationAnswers.push([args.sessionId, args.requestId, args.action, args.content ?? null]); return null; }
          if (command === 'acp_respond_url_elicitation') {
            state.urlElicitationAnswers.push([args.sessionId, args.requestId, args.action]);
            if (state.failUrlOpen && args.action === 'accept') throw { message: state.failUrlOpen };
            return null;
          }
          if (command === 'acp_open_elicitation_url') {
            state.urlElicitationOpens.push([args.sessionId, args.elicitationId]);
            if (state.failUrlOpen) throw { message: state.failUrlOpen };
            return null;
          }
          if (command === 'acp_logout') { state.logouts.push([args.sessionId, args.methodId ?? null]); return null; }
          if (command === 'acp_cancel_work_item') { state.workItemCancels.push([args.sessionId, args.kind, args.target, args.subagent ?? null]); return null; }
          if (command === 'acp_cancel_request') { state.requestCancels.push([args.sessionId, args.requestId]); return null; }
          if (command === 'acp_compact') {
            state.compacts.push(String(args.sessionId ?? ''));
            return null;
          }
          if (command === 'acp_load_subagent_history') {
            const childId = String(args.childSessionId ?? '');
            const offset = args.offset == null ? null : Number(args.offset);
            const limit = args.limit == null ? null : Number(args.limit);
            state.subagentHistoryLoads.push([String(args.sessionId ?? ''), childId, offset, limit]);
            const configured = config.subagentHistory?.[childId];
            if (typeof configured === 'string') {
              throw { message: configured };
            }
            if (Array.isArray(configured) && configured.length > 0) {
              const pageIdx = offset && offset > 0 ? Math.min(configured.length - 1, Math.floor(offset / Math.max(1, limit ?? 30))) : 0;
              const page = configured[pageIdx] ?? configured[0];
              return {
                sessionId: childId,
                items: page.items ?? [],
                truncated: Boolean(page.truncated),
                totalItems: page.totalItems ?? (page.items?.length ?? 0),
                nextOffset: page.nextOffset ?? null,
                error: page.error ?? null,
              };
            }
            return {
              sessionId: childId,
              items: [],
              truncated: false,
              totalItems: 0,
              nextOffset: null,
              error: null,
            };
          }
          if (command === 'list_prompt_secrets') {
            state.promptSecretQueries += 1;
            if (state.failPromptSecrets) throw { message: state.failPromptSecrets };
            return (config.promptSecrets ?? []).map((item) => ({
              id: item.id,
              alias: item.alias,
              reference: item.reference,
              version: item.version ?? 1,
              createdAt: item.createdAt ?? 1730000000,
              updatedAt: item.updatedAt ?? 1730000000,
              status: item.status,
            }));
          }
          if (command === 'twiglane_start_review') {
            state.twiglaneStarts.push(String(args.sessionId ?? ''));
            if (state.failTwiglane) throw { message: state.failTwiglane };
            return { reviewId: 'rev-1', sessionId: String(args.sessionId ?? ''), status: 'launched' };
          }
          if (command === 'open_companion_terminal') {
            state.companionTerminalOpens.push(String(args.ownerSessionId ?? ''));
            return {
              id: `comp-${state.companionTerminalOpens.length}`,
              ownerSessionId: String(args.ownerSessionId ?? ''),
              directory: 'C:/work',
              shell: '/bin/zsh',
              running: true,
              exitCode: null,
              startedAt: Date.now(),
            };
          }
          if (command === 'list_companion_terminals') return [];
          if (command === 'close_companion_terminal') return null;
          if (command === 'resolve_git_roots') return {};
          if (command === 'inspect_worktree_cleanup') {
            return {
              managed: false,
              worktreePath: String(args.path ?? ''),
              mainCheckout: null,
              branch: null,
              missing: false,
              otherRunningSessions: [],
              dirtyFiles: [],
              unmergedCommits: [],
              cleanAndMerged: true,
              detail: null,
            };
          }
          if (command === 'worktree_copy_files') return [];
          if (command === 'save_worktree_copy_files') return { mainCheckout: String(args.directory ?? ''), paths: Array.isArray(args.paths) ? args.paths : [] };
          if (command === 'workspace_list_files') return { files: [], truncated: false, root: String(args.directory ?? '') };
          if (command === 'workspace_git_changes') return { available: false, branch: null, files: [], truncated: false };
          if (command === 'workspace_git_file_diff') {
            const key = `${args.directory}|${args.path}`;
            const found = config.directoryWorktreeDiffs?.[key]
              ?? config.directoryWorktreeDiffs?.[args.path]
              ?? config.worktreeDiffs?.[args.path];
            if (!found) throw { message: '目标文件不存在于 HEAD 或工作区' };
            return found;
          }
          if (command === 'workspace_compare_file_diff') {
            const key = `${args.leftDirectory}|${args.rightDirectory}|${args.path}`;
            const found = config.compareDiffs?.[key]
              ?? config.compareDiffs?.[args.path]
              ?? config.worktreeDiffs?.[args.path];
            if (!found) throw { message: '目标文件在两个候选工作区中均不存在' };
            return found;
          }
          if (command === 'acp_outgoing_requests') return state.outgoing;
          if (command === 'preview_launch') {
            const request = (args.request ?? {}) as Record<string, unknown>;
            state.previews.push(request);
            const preview = {
              toolId: String(request.toolId ?? 'codex'),
              interaction: 'terminal',
              terminal: 'workbench',
              program: '/usr/local/bin/kimi',
              args: request.acpTerminalLogin ? ['acp', '--login'] : [],
              directory: String(request.directory ?? 'C:/work'),
              host: 'local',
              login: request.acpTerminalLogin === true,
              account: null,
            };
            return config.loginPreview ? { ...preview, ...config.loginPreview } : preview;
          }
          if (command === 'acp_list_files') {
            state.fileQueries.push([args.sessionId, args.query ?? '', args.limit ?? 50]);
            state.fileRefreshFlags.push(Boolean(args.refresh));
            if (state.failFiles) throw { message: state.failFiles };
            const query = String(args.query ?? '').toLowerCase();
            const files = (config.files ?? []).filter((path) => path.toLowerCase().includes(query)).slice(0, Number(args.limit ?? 50));
            const answer = { files, truncated: !!config.filesTruncated, source: 'git' };
            if (state.holdFiles) return new Promise((resolve) => { state.releaseFiles = () => resolve(answer); });
            return answer;
          }
          if (command === 'acp_read_image') {
            state.imageReads.push([args.sessionId, args.path]);
            const known = (config.images ?? {})[args.path];
            const answer = () => {
              if (known === undefined) throw { message: '文件不存在' };
              if (typeof known === 'string') throw { message: known };
              const name = known.name ?? String(args.path).split(/[\\/]/).pop();
              return { name, mimeType: known.mimeType, dataBase64: known.dataBase64, size: known.size ?? Math.floor(known.dataBase64.length * 3 / 4) };
            };
            if (state.holdImage) {
              return new Promise((resolve, reject) => {
                state.releaseImage = () => { try { resolve(answer()); } catch (error) { reject(error); } };
              });
            }
            return answer();
          }
          if (command === 'acp_read_workspace_image') {
            state.workspaceImageReads.push([args.sessionId, args.path]);
            const snap = find(args.sessionId);
            if (!snap) throw { message: 'ACP 会话不存在或已结束' };
            if (snap.transport?.target !== 'local') throw { message: '远程 ACP 与端点会话不支持预览工作区图片' };
            const raw = String(args.path ?? '').trim();
            if (!raw) throw { message: '图片路径为空' };
            if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw) || raw.includes('://') || /^file:/i.test(raw)) {
              throw { message: '只支持工作区内的相对路径' };
            }
            const parts = raw.split(/[\\/]/);
            if (parts.some((part) => part === '..')) throw { message: '不允许通过上级目录路径访问工作区外图片' };
            const normalized = parts.filter((part) => part && part !== '.').join('/');
            const known = (config.images ?? {})[raw] ?? (config.images ?? {})[normalized];
            if (known === undefined) throw { message: '文件不存在' };
            if (typeof known === 'string') throw { message: known };
            const name = known.name ?? normalized.split('/').pop() ?? raw;
            return { name, mimeType: known.mimeType, dataBase64: known.dataBase64, size: known.size ?? Math.floor(known.dataBase64.length * 3 / 4) };
          }
          if (command === 'acp_media') {
            state.mediaReads.push([args.sessionId, args.mediaId]);
            const snapshot = find(args.sessionId);
            const record = snapshot?.media?.find((item) => item.id === args.mediaId);
            if (!record) throw { message: '该媒体不属于这个会话' };
            if (!record.available || !state.mediaData[args.mediaId]) throw { message: '该媒体原始数据未随会话提供' };
            return { mimeType: record.mimeType, size: record.size, dataBase64: state.mediaData[args.mediaId] };
          }
          if (command === 'acp_native_sessions') {
            state.historyQueries.push([args.sessionId, args.cursor ?? null]);
            const answer = () => {
              if (config.nativeSessionsError) throw { message: config.nativeSessionsError };
              const pages = config.nativeSessions ?? [[]];
              const index = args.cursor ? Number(String(args.cursor).replace('page-', '')) : 0;
              return { sessions: pages[index] ?? [], nextCursor: index + 1 < pages.length ? `page-${index + 1}` : null };
            };
            // A slow read: the dialog must stay usable and cancellable meanwhile.
            if (state.holdHistory) {
              return new Promise((resolve, reject) => {
                state.releaseHistory = (reason?: string) => {
                  if (reason) { reject({ message: reason }); return; }
                  resolve(answer());
                };
              });
            }
            return answer();
          }
          if (command === 'acp_delete_native_session') { state.deletions.push([args.sessionId, args.nativeId]); return null; }
          if (command === 'acp_cancel') {
            state.cancels.push(args.sessionId);
            if ((state as any).holdStop) return new Promise(() => {});
            if (state.failCancel) throw { message: state.failCancel };
            const turns = turnEnds(args.sessionId);
            (schedules[args.sessionId] ??= { handled: turns.at(-1)?.id ?? null, inFlight: undefined, sending: false }).stopped = true;
            return null;
          }
          if (command === 'acp_force_stop') {
            state.forceStops.push(args.sessionId);
            if (state.failForceStop) throw { message: state.failForceStop };
            const current = find(args.sessionId) as any;
            if (current && ['running', 'stopping', 'waiting_permission'].includes(String(current.state))) {
              const turnId = [...(current.timeline ?? [])].reverse().find((item: any) => item.turnId)?.turnId ?? 'turn-1';
              const nextSeq = Number(current.seq ?? 1) + 1;
              const noticeItem = {
                kind: 'notice' as const,
                id: `notice-force-stop-${nextSeq}`,
                level: 'warning' as const,
                code: 'force_stopped',
                text: 'agent 未在预期时间内响应停止，已强制结束本轮。',
                turnId,
                source: 'host' as const,
                subagent: null,
              };
              const turnEndItem = {
                kind: 'turn' as const,
                id: `${turnId}-end`,
                turnId,
                reason: 'cancelled' as const,
              };
              current.state = 'ready';
              current.stoppingSince = null;
              current.pending = [];
              current.lastTurnReason = 'cancelled';
              current.seq = nextSeq;
              current.timeline = [...(current.timeline ?? []), noticeItem, turnEndItem];
              emit('cliora:acp-event', { sessionId: args.sessionId, seq: nextSeq, kind: 'snapshot', snapshot: { ...current, queue: view(queueOf(args.sessionId)) } });
              const turns = turnEnds(args.sessionId);
              (schedules[args.sessionId] ??= { handled: turns.at(-1)?.id ?? null, inFlight: undefined, sending: false }).stopped = true;
              stepQueue(args.sessionId);
            }
            return null;
          }
          if (command === 'acp_respond_permission') {
            if (state.holdPermission) {
              await new Promise<void>((resolve) => { state.releasePermission = resolve; });
            }
            state.answers.push([args.sessionId, args.requestId, args.optionId ?? null]);
            const reason = state.failPermissionRequests[args.requestId];
            if (reason) throw { message: reason };
            return null;
          }
          if (command === 'acp_respond_access') { state.accessAnswers.push([args.sessionId, args.accessId, args.decision]); return null; }
          if (command === 'acp_revoke_grants') {
            state.revokes.push([args.sessionId, args.kinds]);
            if (state.failRevoke) throw { message: state.failRevoke };
            return null;
          }
          if (command === 'acp_kill_terminal') { state.kills.push([args.sessionId, args.terminalId]); return null; }
          if (command === 'open_workbench_path') { state.opens.push([args.sessionId, args.path]); return null; }
          if (command === 'open_external_url') { (state.externalUrls ??= []).push(args.url); return null; }
          if (command === 'acp_set_mode') {
            state.modes.push([args.sessionId, args.modeId]);
            if (state.failSetting) throw { message: state.failSetting };
            // A change on its way: the selector must keep the keyboard meanwhile.
            if (state.holdSetting) return new Promise((resolve) => { state.releaseSetting = () => resolve(null); });
            return null;
          }
          if (command === 'acp_set_config') {
            state.configs.push([args.sessionId, args.configId, args.value]);
            if (state.failSetting) throw { message: state.failSetting };
            if (state.holdSetting) return new Promise((resolve) => { state.releaseSetting = () => resolve(null); });
            return null;
          }
          if (command === 'acp_close') {
            state.closes.push(args.sessionId);
            const index = conversations.findIndex((item) => item.id === args.sessionId);
            if (index >= 0) conversations.splice(index, 1);
            return null;
          }
          if (command === 'acp_endpoints') return state.endpoints;
          if (command === 'list_acp_launch_presets') return state.launchPresets;
          if (command === 'save_acp_launch_preset') {
            const draft = (args.draft ?? {}) as Record<string, unknown>;
            const id = String(draft.id || `preset-${state.launchPresets.length + 1}`);
            const row = { ...draft, id, updatedAt: Date.now() };
            const index = state.launchPresets.findIndex((item) => item.id === id);
            if (index >= 0) state.launchPresets[index] = row;
            else state.launchPresets.push(row);
            return row;
          }
          if (command === 'delete_acp_launch_preset') {
            state.launchPresets = state.launchPresets.filter((item) => item.id !== args.id);
            return null;
          }
          if (command === 'acp_save_endpoint') {
            if (state.failEndpointSave) throw { message: state.failEndpointSave };
            const settings = args.settings as AcpEndpointSettings;
            state.endpointSaves.push(settings);
            const url = new URL(settings.url);
            const row: AcpEndpointSummary = {
              id: settings.id || `endpoint-${state.endpoints.length + 1}`,
              name: settings.name,
              kind: settings.kind,
              url: settings.url,
              host: url.host,
              scheme: url.protocol === 'wss:' || url.protocol === 'https:' ? 'wss' : 'ws',
              secure: url.protocol === 'https:' || url.protocol === 'wss:',
              loopback: url.hostname === '127.0.0.1' || url.hostname === 'localhost',
              auth: settings.auth,
              credentialReference: settings.credentialReference,
              http2PriorKnowledge: settings.http2PriorKnowledge,
            };
            const index = state.endpoints.findIndex((item) => item.id === row.id);
            if (index >= 0) state.endpoints[index] = row;
            else state.endpoints.push(row);
            return row;
          }
          if (command === 'acp_delete_endpoint') {
            state.endpointDeletes.push(args.endpointId);
            state.endpoints = state.endpoints.filter((item) => item.id !== args.endpointId);
            return null;
          }
          if (command === 'acp_test_endpoint') {
            state.endpointTests.push(args.endpointId);
            return state.endpointTest ?? {
              ok: true,
              transport: { kind: 'http', target: 'endpoint', name: null, host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'none', generation: 1, phase: 'ready', error: null },
              agent: 'fixture-agent',
              protocolVersion: 1,
              services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
              error: null,
              certificate: null,
            };
          }
          if (command === 'acp_test_endpoint_draft') {
            const draft = args.settings as AcpEndpointSettings;
            state.endpointDraftTests.push(draft);
            let host = 'agent.example.com';
            let secure = true;
            try {
              const parsed = new URL(draft.url);
              host = parsed.host || host;
              secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
            } catch { /* fallback host for draft preview */ }
            return state.endpointTest ?? {
              ok: true,
              transport: { kind: draft.kind ?? 'http', target: 'endpoint', name: draft.name || null, host, scheme: secure ? 'wss' : 'ws', secure, auth: draft.auth ?? 'none', generation: 1, phase: 'ready', error: null },
              agent: 'fixture-agent',
              protocolVersion: 1,
              services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
              error: null,
              certificate: null,
            };
          }
          if (command === 'acp_start_endpoint') {
            const options = (args.options as EndpointLaunchOptions | null) ?? null;
            state.endpointStarts.push([args.endpointId, args.initialPrompt ?? null, options]);
            const base = conversations[0];
            if (!base) throw { message: 'mock: an endpoint session needs one conversation fixture' };
            const ep = state.endpoints.find((item) => item.id === args.endpointId);
            const started = {
              ...base,
              id: `endpoint-${conversations.length + 1}`,
              toolId: 'endpoint',
              projectId: null,
              directory: '',
              mode: options?.mode ?? base.mode,
              autoApprove: (options?.mode ?? base.mode) === 'yolo',
              state: 'ready' as const,
              endReason: '' as const,
              connection: {
                ...base.connection,
                preference: options?.protocol ?? base.connection.preference,
                transport: ep?.kind ?? 'http',
                target: 'endpoint' as const,
              },
              transport: {
                kind: ep?.kind ?? 'http',
                target: 'endpoint' as const,
                endpointId: args.endpointId,
                name: ep?.name ?? base.transport.name,
                host: ep?.host ?? base.transport.host ?? 'agent.example.com',
                scheme: ep?.scheme ?? base.transport.scheme ?? 'wss',
                secure: ep?.secure ?? base.transport.secure ?? true,
                auth: ep?.auth ?? 'none',
                generation: 1,
                phase: 'ready' as const,
                error: null,
              },
            };
            conversations.unshift(started);
            return started;
          }
          if (command === 'acp_reconnect') {
            state.reconnects.push(args.sessionId);
            const found = find(args.sessionId);
            if (!found) throw { message: 'ACP 会话不存在或已结束' };
            const nextGen = (found.transport?.generation ?? found.connection?.generation ?? 1) + 1;
            if (found.transport) {
              found.transport = { ...found.transport, phase: 'ready', error: null, generation: nextGen };
            }
            if (found.connection) {
              found.connection = { ...found.connection, generation: nextGen };
            }
            found.state = 'ready';
            found.endReason = '';
            found.seq = Number(found.seq ?? 1) + 1;
            found.timeline = [
              ...found.timeline,
              {
                kind: 'notice',
                id: `reconnect-${found.seq}`,
                level: 'info',
                code: 'transportReconnected',
                text: `已建立第 ${nextGen} 代连接；上一个连接未确认的写入没有重放，继续历史请在对话中显式恢复`,
                turnId: '',
                subagent: null,
              },
            ];
            const published = { ...found, queue: view(queueOf(found.id)) };
            emit('cliora:acp-event', { sessionId: found.id, seq: found.seq, kind: 'snapshot', snapshot: published });
            return published;
          }
          if (command === 'acp_resume_session') {
            state.resumes.push(args.sessionId);
            const found = find(args.sessionId);
            if (!found) throw { message: 'ACP 会话不存在或已结束' };
            if (found.transport?.target === 'endpoint' && found.transport.phase !== 'ready') {
              throw { message: '端点传输已断开，无法在已关闭的连接上恢复历史' };
            }
            found.state = 'ready';
            found.resume = 'resumed';
            found.endReason = '';
            found.seq = Number(found.seq ?? 1) + 1;
            found.timeline = [
              ...found.timeline,
              {
                kind: 'notice',
                id: `resumed-${found.seq}`,
                level: 'info',
                code: 'transportResumed',
                text: '已在新连接上恢复原协议会话并重放历史',
                turnId: '',
                subagent: null,
              },
            ];
            const published = { ...found, queue: view(queueOf(found.id)) };
            emit('cliora:acp-event', { sessionId: found.id, seq: found.seq, kind: 'snapshot', snapshot: published });
            return published;
          }
          if (command === 'acp_worktree_changes') {
            state.worktreeQueries.push(args.sessionId);
            const configured = config.worktreeChanges;
            if (configured) {
              if ('available' in configured) return configured;
              if (configured[args.sessionId]) return configured[args.sessionId];
            }
            const found = find(args.sessionId);
            if (found?.transport?.target === 'endpoint') {
              return { available: false, reason: 'endpoint_unsupported', branch: null, files: [], truncated: false };
            }
            return { available: true, reason: null, branch: 'main', files: [], truncated: false };
          }
          if (command === 'git_delivery_status') {
            return {
              indexRevision: null,
              worktreeRevision: null,
              available: false,
              reason: 'not_git_repo',
              repoRoot: null,
              branch: null,
              detachedHead: false,
              headOid: null,
              upstream: null,
              remoteName: null,
              remoteUrl: null,
              ahead: 0,
              behind: 0,
              inProgressOp: null,
              isLinkedWorktree: false,
              mainCheckout: null,
              defaultBaseBranch: null,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              conflictedFiles: [],
              recentCommits: [],
              prCli: null,
              webPrUrl: null,
            };
          }
          if (command === 'git_delivery_stage_hunk' || command === 'git_delivery_unstage_hunk') {
            const action = command === 'git_delivery_stage_hunk' ? 'stage' : 'unstage';
            state.hunkStageActions.push({
              action,
              directory: String(args.directory ?? ''),
              path: String(args.path ?? ''),
              baseRef: String(args.baseRef ?? ''),
              expectedHash: String(args.expectedHash ?? ''),
              hunk: args.hunk,
            });
            const file = state.reviewFiles[args.path];
            if (file) {
              if (reviewBaseRef(file.baseText) !== args.baseRef) {
                return { status: 'conflict', reason: 'base_changed', path: args.path, deliveryStatus: null };
              }
              if (reviewHash(file.currentText) !== args.expectedHash) {
                return { status: 'conflict', reason: 'file_changed', path: args.path, deliveryStatus: null };
              }
            }
            return { status: 'applied', reason: null, path: String(args.path ?? ''), deliveryStatus: null };
          }
          if (command === 'acp_worktree_file_diff') {
            state.worktreeDiffQueries.push([args.sessionId, args.path]);
            const found = config.worktreeDiffs?.[args.path];
            if (!found) throw { message: '目标文件不存在于 HEAD 或工作区' };
            return found;
          }
          if (command === 'acp_checkpoints') {
            state.checkpointQueries.push(args.sessionId);
            const configured = config.checkpoints;
            if (configured) {
              if ('available' in configured) return configured;
              if (configured[args.sessionId]) return configured[args.sessionId];
            }
            const found = find(args.sessionId);
            if (found?.transport?.target === 'endpoint') {
              return { available: false, reason: 'endpoint_unsupported', items: [] };
            }
            if (found?.transport?.target === 'remote') {
              return { available: false, reason: 'ssh_unsupported', items: [] };
            }
            return { available: true, reason: null, items: [] };
          }
          if (command === 'acp_preview_revert') {
            state.revertPreviews.push([args.sessionId, args.turnId, args.path ?? null]);
            state.rewindCalls.push('acp_preview_revert');
            const key = args.path ? `${args.turnId}:${args.path}` : String(args.turnId);
            return config.revertPreviews?.[key] ?? config.revertPreviews?.[String(args.turnId)] ?? {
              turnId: args.turnId,
              path: args.path ?? null,
              files: args.path ? [{ path: args.path, action: 'restore', externalModified: false }] : [],
              hasExternalConflicts: false,
            };
          }
          if (command === 'acp_review_file_diff') {
            state.reviewQueries.push([args.sessionId, args.scope, args.path]);
            const refused = reviewUnavailable(args.sessionId);
            const wtFallback = args.scope === 'worktree' ? config.worktreeDiffs?.[args.path] : undefined;
            const file = state.reviewFiles[args.path] ?? (wtFallback && !wtFallback.isBinary
              ? { baseText: wtFallback.oldText, currentText: wtFallback.change === 'delete' ? null : wtFallback.newText }
              : undefined);
            if (refused || !file || (file.baseText == null && file.currentText == null)) {
              return { available: false, reason: refused ?? 'not_found', path: args.path, baseText: null, currentText: null, baseRef: '', currentHash: '' };
            }
            return { available: true, reason: null, path: args.path, baseText: file.baseText, currentText: file.currentText, baseRef: reviewBaseRef(file.baseText), currentHash: reviewHash(file.currentText) };
          }
          if (command === 'acp_revert_hunk') {
            state.hunkReverts.push({ sessionId: args.sessionId, scope: args.scope, path: args.path, baseRef: args.baseRef, expectedHash: args.expectedHash, hunk: args.hunk });
            const outcome = (status: string, reason: string | null) => ({ status, reason, path: args.path, undoId: null });
            const refused = reviewUnavailable(args.sessionId);
            if (refused) return outcome('unavailable', refused);
            const found = find(args.sessionId);
            if (found && ['running', 'stopping', 'waiting_permission'].includes(String(found.state))) return outcome('turn_busy', null);
            const file = state.reviewFiles[args.path];
            if (!file) return outcome('unavailable', 'not_found');
            if (reviewBaseRef(file.baseText) !== args.baseRef) return outcome('conflict', 'base_changed');
            if (reviewHash(file.currentText) !== args.expectedHash) return outcome('conflict', 'file_changed');
            const next = spliceLines(file.baseText ?? '', file.currentText ?? '', args.hunk);
            if (next == null) return outcome('conflict', 'hunk_mismatch');
            const remove = file.baseText == null && next === '';
            const after = remove ? null : next;
            const before = file.currentText;
            file.currentText = after;
            state.undoSeq += 1;
            state.undoRecord = { id: `undo-${state.undoSeq}`, files: [{ path: args.path, before, after }] };
            return { status: 'reverted', reason: null, path: args.path, undoId: state.undoRecord.id };
          }
          if (command === 'acp_undo_revert') {
            state.undos.push([args.sessionId, args.undoId]);
            state.rewindCalls.push('acp_undo_revert');
            const refused = reviewUnavailable(args.sessionId);
            if (refused) return { status: 'unavailable', reason: refused, paths: [] };
            const record = state.undoRecord;
            if (!record || record.id !== args.undoId) return { status: 'expired', reason: null, paths: [] };
            const changed = record.files.filter((item) => state.reviewFiles[item.path] && state.reviewFiles[item.path].currentText !== item.after).map((item) => item.path);
            if (changed.length) return { status: 'changed_since_revert', reason: null, paths: changed };
            for (const item of record.files) {
              if (state.reviewFiles[item.path]) state.reviewFiles[item.path].currentText = item.before;
            }
            state.undoRecord = null;
            return { status: 'restored', reason: null, paths: record.files.map((item) => item.path) };
          }
          if (command === 'acp_revert_checkpoint') {
            state.reverts.push([args.sessionId, args.turnId, args.path ?? null]);
            state.rewindCalls.push('acp_revert_checkpoint');
            if (state.failRevert) throw { message: state.failRevert };
            // A whole-turn revert touches what its configured preview listed (ADR-6).
            const planned = args.path ? [] : (config.revertPreviews?.[String(args.turnId)]?.files ?? []);
            const touched = args.path ? [args.path] : planned.filter((file) => file.action === 'restore').map((file) => file.path);
            const removed = planned.filter((file) => file.action === 'delete').map((file) => file.path);
            state.undoSeq += 1;
            state.undoRecord = touched.length || removed.length ? { id: `undo-${state.undoSeq}`, files: [...touched, ...removed].map((path: string) => {
              const file = state.reviewFiles[path];
              const before = file?.currentText ?? null;
              if (file) file.currentText = file.baseText;
              return { path, before, after: file?.baseText ?? null };
            }) } : null;
            const result: AcpRevertResult = {
              turnId: args.turnId,
              restored: touched,
              deleted: removed,
              undoId: state.undoRecord?.id ?? null,
            };
            const found = find(args.sessionId);
            if (found) {
              found.seq = Number(found.seq ?? 1) + 1;
              found.timeline = [
                ...found.timeline,
                {
                  kind: 'notice',
                  id: `checkpoint-revert-${found.seq}`,
                  level: 'info',
                  code: 'checkpoint_reverted',
                  text: `已恢复工作区文件（${args.path ?? args.turnId}），仅回退本地代码文件、未改写远端对话上下文。`,
                  turnId: '',
                  subagent: null,
                },
              ];
              emit('cliora:acp-event', { sessionId: found.id, seq: found.seq, kind: 'snapshot', snapshot: { ...found, queue: view(queueOf(found.id)) } });
            }
            return result;
          }
          if (command === 'acp_fork_session') {
            state.forks.push([args.sessionId, args.sourceNativeId ?? null, args.messageId ?? null]);
            state.rewindCalls.push('acp_fork_session');
            const initialPrompt = (args.initialPrompt ?? null) as { text: string; attachments: unknown[] } | null;
            state.forkPrompts.push(initialPrompt ? JSON.parse(JSON.stringify(initialPrompt)) : null);
            if (state.failFork) throw { message: state.failFork };
            const source = find(args.sessionId);
            if (!source) throw { message: 'ACP 会话不存在或已结束' };
            if (!source.agent?.sessionCapabilities?.fork) {
              throw { message: '该 agent 没有声明会话分叉能力（sessionCapabilities.fork），无法执行协议分叉' };
            }
            if (state.failForkStart) throw { code: 'acp_fork_start_failed', message: state.failForkStart };
            const forked: Snapshot = {
              ...JSON.parse(JSON.stringify(source)),
              id: `fork-${conversations.length + 1}`,
              nativeSessionId: `forked-native-${conversations.length + 1}`,
              state: 'ready',
              seq: 1,
            };
            if (initialPrompt) {
              // Like the host: the fork holds the history before the message it was
              // asked to branch at, then sends the prompt once resumed.
              const at = forked.timeline.findIndex((item) => item.id === args.messageId);
              const kept = at >= 0 ? forked.timeline.slice(0, at) : forked.timeline;
              forked.timeline = [...kept, {
                kind: 'message', id: `${forked.id}-turn-1-user`, role: 'user', text: initialPrompt.text.trim(),
                truncated: false, turnId: `${forked.id}-turn-1`, subagent: null,
              }] as Snapshot['timeline'];
              state.prompts.push([forked.id, initialPrompt.text.trim()]);
            }
            conversations.unshift(forked);
            return forked;
          }
          if (command === 'acp_side_question') {
            const question = String(args.question ?? '').trim();
            return {
              supported: true,
              question,
              answer: `Side answer: ${question}`,
              thought: null,
              truncated: false,
              latencyMs: 40,
              notice: null,
            };
          }
          if (command === 'acp_set_auto_approve') {
            state.autoApproveChanges.push([args.sessionId, Boolean(args.enabled)]);
            const snapshot = find(args.sessionId) as any;
            if (!snapshot?.autoApproveToggle) throw { message: '此会话不支持运行中切换自动批准' };
            snapshot.autoApprove = Boolean(args.enabled);
            snapshot.permissionProfile = args.enabled ? 'auto_yolo' : 'manual';
            snapshot.mode = args.enabled ? 'yolo' : 'normal';
            snapshot.seq = Number(snapshot.seq ?? 1) + 1;
            emit('cliora:acp-event', { sessionId: snapshot.id, seq: snapshot.seq, kind: 'snapshot', snapshot: { ...snapshot, queue: view(queueOf(snapshot.id)) } });
            return null;
          }
          if (command === 'acp_set_permission_profile') {
            state.permissionProfileChanges.push([args.sessionId, String(args.profile)]);
            const snapshot = find(args.sessionId) as any;
            if (!snapshot) throw { message: '会话不存在' };
            if (snapshot.permissionProfileLocked) throw { message: '此会话通过启动参数锁定为 YOLO 模式，运行中无法切换权限档位' };
            if (args.profile === 'auto_yolo' && !snapshot.autoApproveToggle) throw { message: '此会话不支持运行中切换为 Auto-YOLO' };
            snapshot.permissionProfile = String(args.profile);
            snapshot.autoApprove = args.profile === 'auto_yolo';
            snapshot.mode = args.profile === 'auto_yolo' ? 'yolo' : 'normal';
            snapshot.seq = Number(snapshot.seq ?? 1) + 1;
            emit('cliora:acp-event', { sessionId: snapshot.id, seq: snapshot.seq, kind: 'snapshot', snapshot: { ...snapshot, queue: view(queueOf(snapshot.id)) } });
            return null;
          }
          if (command === 'acp_config_catalog_list') return state.configCatalog;
          if (command === 'acp_config_catalog_record') {
            const entry = { toolId: args.toolId, protocol: args.protocol, selectors: args.selectors ?? [], updatedAt: Date.now() };
            state.configCatalog = [entry, ...state.configCatalog.filter((e) => !(e.toolId === entry.toolId && e.protocol === entry.protocol))];
            return true;
          }
          if (command === 'acp_config_catalog_import') {
            const incoming = Array.isArray(args.entries) ? args.entries : [];
            for (const entry of incoming) {
              if (!state.configCatalog.some((e) => e.toolId === entry.toolId && e.protocol === entry.protocol)) {
                state.configCatalog.push(entry);
              }
            }
            return state.configCatalog;
          }
          if (command === 'acp_custom_agents_list') return state.customAgents;
          if (command === 'acp_custom_agents_enabled') {
            return state.customAgents
              .filter((a) => a.enabled && a.confirmed)
              .map((a) => ({
                id: a.id,
                toolId: `custom:${a.id}`,
                name: a.name,
                command: a.command,
                args: a.args ?? [],
                enabled: Boolean(a.enabled),
                confirmed: Boolean(a.confirmed),
                sourceUrl: a.sourceUrl ?? null,
                packageSpec: a.packageSpec ?? null,
                version: a.version ?? null,
                description: a.description ?? null,
              }));
          }
          if (command === 'acp_custom_agent_save') {
            const agent = { ...(args.agent ?? {}), id: args.agent?.id || `custom-agent-${state.customAgents.length + 1}`, updatedAt: Date.now() };
            agent.env = (agent.env ?? []).map((row: any, index: number) => Object.hasOwn(args.secretValues ?? {}, row.key)
              ? { key: row.key, credentialReference: 'acp-custom-env-mock-' + index } : row);
            const idx = state.customAgents.findIndex((a) => a.id === agent.id);
            if (idx >= 0) state.customAgents[idx] = agent; else state.customAgents.push(agent);
            return agent;
          }
          if (command === 'acp_custom_agent_delete') {
            state.customAgents = state.customAgents.filter((a) => a.id !== args.id);
            return null;
          }
          if (command === 'acp_custom_agent_store_secret') {
            return args.existingRef || `acp-custom-env-mock-${Date.now()}`;
          }
          if (command === 'acp_custom_agent_test') {
            return { ok: true, agentName: 'Mock Stdio ACP', agentVersion: '1.0.0', protocolVersion: 1, capabilities: null, error: null, diagnostics: [] };
          }
          if (command === 'acp_start_custom_agent') {
            const id = `custom-session-${conversations.length + 1}`;
            const snap = snapshot({ id, toolId: String(args.agentId || 'custom:mock'), directory: String(args.directory || '/work'), autoApproveToggle: true });
            conversations.push(snap);
            return snap;
          }
          if (command === 'acp_registry_sources') return state.registrySources;
          if (command === 'acp_registry_save_source') {
            const src = { ...(args.source ?? {}), id: args.source?.id || `private-${state.registrySources.length + 1}` };
            const idx = state.registrySources.findIndex((s) => s.id === src.id);
            if (idx >= 0) state.registrySources[idx] = src; else state.registrySources.push(src);
            return state.registrySources;
          }
          if (command === 'acp_registry_delete_source') {
            state.registrySources = state.registrySources.filter((s) => s.id !== args.id);
            return state.registrySources;
          }
          if (command === 'acp_registry_fetch') {
            return { entries: state.registryEntries, sources: state.registrySources, fromCache: Boolean(args.cacheOnly), cachedAt: Date.now(), warnings: [] };
          }
          if (command === 'acp_registry_install_agent') {
            const entry = args.entry ?? {};
            const rawId = String(entry.id ?? '').trim();
            const id = rawId.startsWith('registry-') ? rawId : `registry-${rawId}`;
            const rawCommand = String(entry.command ?? '').trim();
            const pkgSpec = typeof entry.packageSpec === 'string' ? entry.packageSpec.trim() : null;
            const isArchive = Boolean(pkgSpec && /^https?:\/\//i.test(pkgSpec));
            const isRelative = rawCommand.length > 0 && !rawCommand.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(rawCommand);
            const resolvedCommand = isArchive && isRelative
              ? `/mock-app-data/acp-registry-bins/${id}/${entry.version || 'latest'}/${rawCommand.replace(/^\.\/+/, '')}`
              : rawCommand;
            const existing = state.customAgents.find((a) => a.id === id);
            const env = [...(existing?.env ?? [])];
            if (entry.env && typeof entry.env === 'object') {
              for (const [k, v] of Object.entries(entry.env)) {
                if (!env.some((item: any) => item.key === k)) {
                  env.push({ key: k, value: String(v), credentialReference: null });
                }
              }
            }
            const agent = {
              id,
              name: String(entry.name ?? rawId),
              command: resolvedCommand,
              args: Array.isArray(entry.args) ? entry.args : [],
              cwd: existing?.cwd ?? null,
              env,
              probeCapabilities: existing?.probeCapabilities ?? true,
              enabled: true,
              confirmed: true,
              sourceUrl: entry.repository ?? entry.homepage ?? entry.sourceUrl ?? existing?.sourceUrl ?? null,
              packageSpec: pkgSpec,
              version: entry.version ?? null,
              description: entry.description || existing?.description || null,
              updatedAt: Date.now(),
            };
            const idx = state.customAgents.findIndex((a) => a.id === agent.id);
            if (idx >= 0) state.customAgents[idx] = agent; else state.customAgents.push(agent);
            return agent;
          }
          if (command === 'acp_add_permission_rule') {
            state.ruleAdds.push([args.sessionId, args.requestId]);
            const snapshot = find(args.sessionId) as any;
            const tool = (snapshot?.timeline ?? []).find((item: any) => item.kind === 'tool' && item.permission?.requestId === args.requestId);
            const candidate = tool?.permission?.ruleCandidate;
            if (!snapshot || !tool || !snapshot.pending.includes(args.requestId)) throw { message: '该授权请求已结束' };
            if (!candidate || !ruleProjectKey(snapshot)) throw { message: '此请求无法保存为规则' };
            const once = tool.permission.options.filter((option: any) => option.kind === 'allow_once');
            const rules = ruleStore();
            const existing = rules.find((rule) => rule.projectKey === ruleProjectKey(snapshot) && rule.toolId === snapshot.toolId
              && rule.toolKind === candidate.toolKind && (rule.commandPrefix ?? null) === (candidate.commandPrefix ?? null));
            const rule = existing ?? {
              id: `rule-${Date.now()}-${++ruleSeq}`, projectKey: ruleProjectKey(snapshot), toolId: snapshot.toolId,
              toolKind: candidate.toolKind, commandPrefix: candidate.commandPrefix ?? null, label: candidate.label, createdAt: Math.floor(Date.now() / 1000),
            };
            if (!existing) saveRules([...rules, rule]);
            state.answers.push([args.sessionId, args.requestId, once[0]?.optionId ?? null]);
            Object.assign(tool, { permission: null, status: 'in_progress' });
            snapshot.pending = snapshot.pending.filter((id: string) => id !== args.requestId);
            if (snapshot.state === 'waiting_permission' && !snapshot.pending.length) snapshot.state = 'running';
            snapshot.seq = Number(snapshot.seq ?? 1) + 1;
            emit('cliora:acp-event', { sessionId: snapshot.id, seq: snapshot.seq, kind: 'snapshot', snapshot: { ...snapshot, queue: view(queueOf(snapshot.id)) } });
            return rule;
          }
          if (command === 'acp_permission_rules_list') return ruleStore();
          if (command === 'acp_permission_rule_delete') {
            state.ruleDeletes.push(args.id);
            saveRules(ruleStore().filter((rule) => rule.id !== args.id));
            return null;
          }
          if (command === 'acp_draft_attachments_get') {
            const kept = draftStore()[args.draftKey] ?? [];
            const missing = new Set(config.missingPaths ?? []);
            return kept.map((item: any) => (item.type === 'file' && missing.has(item.path) ? { ...item, missing: true } : item));
          }
          if (command === 'acp_draft_attachments_set') {
            state.draftAttachmentWrites.push([args.draftKey, args.attachments]);
            const attachments = (args.attachments as any[]).map(({ missing, ...item }) => (void missing, item));
            const maxBytes = config.draftAttachmentMaxBytes ?? 24 * 1024 * 1024;
            if (attachments.length && JSON.stringify(attachments).length > maxBytes) {
              throw { message: '草稿附件超过 24 MiB 上限，未保存' };
            }
            const store = draftStore();
            if (attachments.length) store[args.draftKey] = attachments;
            else delete store[args.draftKey];
            sessionStorage.setItem(DRAFT_STORE, JSON.stringify(store));
            return null;
          }
          if (command === 'acp_draft_attachments_delete') {
            state.draftAttachmentWrites.push([args.draftKey, null]);
            const store = draftStore();
            delete store[args.draftKey];
            sessionStorage.setItem(DRAFT_STORE, JSON.stringify(store));
            return null;
          }
          if (command === 'acp_export_markdown') {
            state.exports.push([args.destination, args.content]);
            if (state.failExport) throw { message: state.failExport };
            return null;
          }
          if (command === 'plugin:dialog|save') {
            state.saveDialogs.push(args);
            return state.exportDestination;
          }
          if (command === 'secret_access_options') {
            state.secretAccessQueries.push({ references: args.references, toolId: args.toolId });
            return {
              referenceAliases: {},
              cli: { executable: 'cliora', entry: '--cliora-internal-secret-cli-v1' },
              installations: [],
              directReads: [],
              grants: [],
              executors: [],
              availablePrograms: [],
              ...(config.secretAccessOptions ?? {}),
            };
          }
          if (command === 'query_env_groups') {
            return { items: [], total: 0, nextOffset: null, tags: [] };
          }
          if (command === 'record_env_group_usage' || command === 'delete_env_group') {
            return null;
          }
          if (command === 'query_prompts') {
            const fixtures = config.promptFixtures ?? [];
            const search = String(args.query?.search ?? '').trim().toLowerCase();
            const matched = fixtures.filter((item) => !search
              || item.title.toLowerCase().includes(search)
              || item.body.toLowerCase().includes(search)
              || (item.tags ?? []).some((tag) => tag.toLowerCase().includes(search)));
            return {
              items: matched.map((item) => ({
                id: item.id,
                title: item.title,
                preview: item.preview ?? item.body.slice(0, 120),
                tags: item.tags ?? [],
                favorite: Boolean(item.favorite),
                version: item.version ?? 1,
                scope: 'global',
                updatedAt: 1,
              })),
              total: matched.length,
            };
          }
          if (command === 'get_prompt') {
            const fixtures = config.promptFixtures ?? [];
            const item = fixtures.find((entry) => entry.id === args.id);
            if (!item) throw { message: '提示词模板不存在' };
            return {
              id: item.id,
              title: item.title,
              body: item.body,
              tags: item.tags ?? [],
              favorite: Boolean(item.favorite),
              version: item.version ?? 1,
              scope: 'global',
              updatedAt: 1,
            };
          }
          if (command === 'launch_cli') {
            const request = args.request as Record<string, unknown>;
            state.launches.push(request);
            if (state.failLaunch && request.interaction !== 'terminal') throw new Error(state.failLaunch as string);
            if (request.interaction === 'terminal') {
              const id = state.sessions.some((item) => item.id === 't1') ? `t-${state.sessions.length + 1}` : 't1';
              state.sessions.unshift({ id, toolId: request.toolId, projectId: request.projectId ?? null, directory: String(request.directory || 'C:/work'), mode: request.mode ?? 'normal', running: true, exitCode: null, startedAt: Date.now() });
              return { toolId: request.toolId, projectId: request.projectId ?? null, mode: request.mode ?? 'normal', terminal: 'workbench', interaction: 'terminal', status: 'session_started', sessionId: id };
            }
            const id = find('a1') ? `a-${conversations.length + 1}` : 'a1';
            const worktreeDir = request.worktreeIntent === 'explicit'
              ? `${String(request.directory || 'C:/work')}-wt-${id}`
              : String(request.directory || 'C:/work');
            const firstText = String(request.initialPrompt || 'first prompt');
            const snapshot: Snapshot = {
              hasSshOwner: String(request.projectId ?? '').startsWith('remote:'),
              id, toolId: String(request.toolId), projectId: (request.projectId as string | null) ?? null, directory: worktreeDir,
              mode: request.mode === 'yolo' ? 'yolo' : 'normal', interaction: 'acp', state: 'running', nativeSessionId: (request.resumeNativeId as string | null) ?? `native-${id}`, resume: request.resumeNativeId ? 'resumed' : 'none', authError: null,
              timeline: [{ kind: 'message', id: 'turn-0-user', role: 'user', text: firstText, truncated: false, turnId: 'turn-0', subagent: null }],
              pending: [], grants: [], terminals: [], omittedTerminalIds: [], plans: [], plan: [], commands: [], config: { modes: null, options: [], models: null },
              info: { title: null, updatedAt: null, usage: null },
              agent: { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false }, loadSession: false, authMethods: [], systemPrompt: { append: false, override: false }, logout: false },
              connection: { preference: (request.protocol as 'v1' | 'auto' | null) ?? 'v1', requested: request.protocol === 'auto' ? 2 : 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: request.protocol === 'auto' ? { code: -32022, requested: 2, supported: [1], message: 'unsupported protocol version' } : null, limits: [] },
              foreground: { state: 'unknown', stopReason: null, insertion: { state: 'sent', messageId: 'turn-0-user', idempotencyKey: null } },
              background: { known: false, items: [] },
              media: [],
              diagnostics: [], lastTurnReason: '', endReason: '', seq: 1,
              services: String(request.projectId ?? '').startsWith('remote:')
                ? { kind: 'remote', fs: false, terminal: false, files: false, reason: 'sshTargetChannelUnverified' }
                : { kind: 'local', fs: true, terminal: true, files: true, reason: null },
              transport: String(request.projectId ?? '').startsWith('remote:')
                ? { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null }
                : { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
              queue: { items: [], paused: false, error: '' },
              suggestions: [],
              autoApprove: request.mode === 'yolo',
              autoApproveToggle: false,
              permissionProfile: request.mode === 'yolo' ? 'auto_yolo' : 'manual',
              permissionProfileLocked: false,
              stoppingSince: null,
            };
            if (!find(id)) conversations.push(snapshot);
            return { toolId: request.toolId, projectId: request.projectId ?? null, mode: snapshot.mode, terminal: 'workbench', interaction: 'acp', status: 'acp_started', sessionId: id };
          }
          if (command === 'plugin:event|listen') {
            bridge.listens[args.event] = [...(bridge.listens[args.event] ?? []), args.handler];
            const waiting = early[args.event];
            if (waiting?.length) {
              delete early[args.event];
              // After listen resolves, as a real event would arrive.
              setTimeout(() => { for (const payload of waiting) emit(args.event, payload); }, 0);
            }
            return args.handler;
          }
          if (command === 'plugin:event|unlisten') {
            if (args.event && typeof args.eventId === 'number') {
              bridge.listens[args.event] = (bridge.listens[args.event] ?? []).filter((id) => id !== args.eventId);
            }
            return null;
          }
          return null;
        },
      },
    });
  }, config);
}

export function snapshot(overrides: Partial<Snapshot> & { id: string }): Snapshot {
  return {
    hasSshOwner: false,
    toolId: 'codex', projectId: null, directory: 'C:/work', mode: 'normal', interaction: 'acp', state: 'ready',
    nativeSessionId: 'native-1', resume: 'none', authError: null, timeline: [], pending: [], grants: [], terminals: [], omittedTerminalIds: [], plans: [], plan: [], commands: [],
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    agent: { protocolVersion: 1, agentInfo: null, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false }, loadSession: false, authMethods: [], systemPrompt: { append: false, override: false }, logout: false },
    connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
    foreground: { state: 'unknown', stopReason: null, insertion: { state: 'none', messageId: null, idempotencyKey: null } },
    background: { known: false, items: [] },
    media: [],
    diagnostics: [], lastTurnReason: '', endReason: '', seq: 1,
    services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
    transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
    queue: { items: [], paused: false, error: '' },
    suggestions: [],
    autoApprove: false,
    autoApproveToggle: false,
    permissionProfile: 'manual',
    permissionProfileLocked: false,
    stoppingSince: null,
    ...overrides,
  };
}

/** One agent reply as a timeline message. */
export function agentMessage(id: string, text: string, extra: Record<string, unknown> = {}) {
  return { kind: 'message' as const, id, role: 'agent' as const, text, truncated: false, turnId: 'turn-1', subagent: null, ...extra };
}

/** One tool call as the host publishes it, merged in place by its id. */
export function toolCall(callId: string, extra: Record<string, unknown> = {}) {
  return { id: `tool:${callId}`, callId, title: callId, toolKind: 'other', status: 'pending', content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: null, ...extra };
}

/**
 * Clicks an item in an already-open WorkbenchMenu, automatically opening
 * second-level submenus when the target action is nested inside a group.
 */
export async function clickWorkbenchMenuItem(page: Page, name: string | RegExp) {
  const root = page.locator('[data-workbench-menu="root"]');
  await root.waitFor({ state: 'visible' });
  const matcher = typeof name === 'string' ? { name, exact: true } : { name };
  const topLevel = root.getByRole('menuitem', matcher);
  if (await topLevel.count()) {
    await topLevel.first().click();
    return;
  }
  const triggers = root.locator('[role="menuitem"][aria-haspopup="menu"]');
  const count = await triggers.count();
  for (let index = 0; index < count; index += 1) {
    const trigger = triggers.nth(index);
    const submenuId = await trigger.getAttribute('data-submenu-id');
    if (await trigger.getAttribute('aria-expanded') !== 'true') {
      await trigger.click();
    }
    const submenu = submenuId
      ? page.locator(`[data-workbench-menu="submenu"][data-submenu-for="${submenuId}"]`)
      : page.locator('[data-workbench-menu="submenu"]');
    await submenu.waitFor({ state: 'visible' });
    const nested = submenu.getByRole('menuitem', matcher);
    if (await nested.count()) {
      await nested.first().click();
      return;
    }
  }
  await page.getByRole('menuitem', matcher).click();
}

/** Opens an entry of the selected session's "⋯" menu in the stage bar (supports two-level submenus). */
export async function openPaneMenuItem(page: Page, name: string | RegExp) {
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await clickWorkbenchMenuItem(page, name);
}

export async function openWorkbench(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
}

/** One tool call as a timeline entry of a snapshot. */
export function toolItem(callId: string, extra: Record<string, unknown> = {}) {
  return { kind: 'tool' as const, ...toolCall(callId, extra) };
}

/** One plan as its own timeline entry (v2 keys plans by id). */
export function planItem(planId: string, entries: Array<{ content: string; priority: 'high' | 'medium' | 'low'; status: 'pending' | 'in_progress' | 'completed' }>, extra: Record<string, unknown> = {}) {
  return { kind: 'plan' as const, id: `plan:${planId}`, planId, entries, markdown: null, turnId: 'turn-1', subagent: null, ...extra };
}
