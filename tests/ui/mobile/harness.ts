/*
 * The desktop side of the mobile tests: a native bridge that answers every command with synthetic data.
 * scripts/capture-mobile.mjs loads this file with Node, so it must stay free of imports and of TypeScript
 * that needs compiling. `createHarness` is serialized into the page and may only use its argument.
 *
 * A test needs no change here for its own data: `snapshot`, `timeline`, `rpcResults` and `rpcErrors`
 * replace what the desktop answers.
 */

export type HarnessOptions = {
  webHostId?: string;
  nativeScannerUnavailable?: boolean;
  emptyUntilRestored?: boolean;
  noTerminals?: boolean;
  paired?: boolean;
  permission?: 'control' | 'readonly';
  allowPersistentRules?: boolean;
  initialOffline?: boolean;
  initialReason?: string | null;
  includeSecretNotice?: boolean;
  sessionState?: 'ready' | 'running' | 'waiting_permission' | 'closed';
  pendingMode?: 'permissions' | 'three_permissions' | 'question' | 'access' | 'elicitation' | 'none';
  batchPartialFailure?: boolean;
  sendPromptTimeout?: 'none' | 'timeout_delivered' | 'timeout_absent';
  longTimelineCount?: number;
  includeRichMediaAndSubagent?: boolean;
  initialQueue?: Array<{ id: string; text: string; attachments?: Array<{ kind: string; name: string }>; editing?: boolean }>;
  includeRemoteAndWorktree?: boolean;
  worktreeDiffError?: boolean;
  emptyWorktreeDiff?: boolean;
  mockVisualViewport?: boolean;
  lanDiscovery?: boolean;
  storageStatus?: { persistent: boolean; backend: string; hostCount: number };
  diagnostics?: {
    activeTransport?: 'lan' | 'tailscale' | 'tunnel' | 'relay' | null;
    lastResponseAt?: number | null;
    retryAt?: number | null;
    routeAttempts?: Array<{ kind: string; url: string; outcome: string; detail?: string | null }>;
  };
  webPushStatus?: {
    enabled: boolean;
    supported: boolean;
    vapid_public_key?: string | null;
    subscribed: boolean;
    subscription_count: number;
    relay_push_available: boolean;
  };
  webPushStatusDelayMs?: number;
  notifyChannels?: {
    always_external: boolean;
    channels: Array<{
      id: string;
      name: string;
      kind: 'webhook' | 'ntfy' | 'bark';
      enabled: boolean;
      redacted_target: string;
      last_sent_at?: number | null;
      last_status?: string | null;
      last_error?: string | null;
    }>;
  };
  overviewCachedHosts?: string[];
  /** The CLI of the main session. */
  toolId?: string;
  /** Further conversations of several CLIs, the first `extraWaiting` of them with a pending request. */
  extraSessions?: number;
  extraWaiting?: number;
  /** Optional override for hostB permission (defaults to 'readonly'). */
  hostBPermission?: 'control' | 'readonly';
  /** Give hostB (MacMini-Build) an actionable pending approval session for cross-host R5 tests. */
  hostBPending?: boolean;
  /** Conversations of hostB with their own names. Without it hostB answers like hostA. */
  hostBSessions?: number;
  /** The desktop sends this many items of a conversation at a time; earlier ones have to be asked for. */
  historyPage?: number;
  /** Fields of the main session snapshot, for example `plans` or `plan`. */
  snapshot?: Record<string, unknown>;
  /** Items after the built-in timeline of the main session. */
  timeline?: unknown[];
  /** The whole answer of a method, for example `{ git_delivery_status: { kind, payload } }`. */
  rpcResults?: Record<string, unknown>;
  rpcErrors?: Record<string, { code: string; message: string; retryable?: boolean }>;
  /** A desktop from before `features`: no reply markers or native ids, and the newer methods are unknown to it. */
  legacyHost?: boolean;
  /** Replaces the features the desktop names. */
  features?: string[];
};

// Native tests install this in the page. Web tests run it in the test process
// so each desktop remains alive independently of navigation and page shutdown.
export function createHarness(opts: HarnessOptions) {
    const win: Record<string, any> = opts.webHostId ? {} : window;
    const rpcLog: Array<{ method: string; params?: any; hostId?: string | null }> = [];
    const listeners = new Set<(event: any) => void>();

    if (opts.mockVisualViewport) {
      const vp = new EventTarget() as any;
      vp.width = window.innerWidth;
      vp.height = window.innerHeight;
      vp.offsetTop = 0;
      vp.offsetLeft = 0;
      vp.scale = 1;
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vp });
      win.__SET_VISUAL_VIEWPORT__ = (height: number, offsetTop = 0) => {
        vp.height = height;
        vp.offsetTop = offsetTop;
        vp.dispatchEvent(new Event('resize'));
      };
    }

    const hostA = {
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      hostPubkeyB64: 'HOST_A_PUB',
      hostFingerprint: 'A1B2-C3D4-E5F6-0001',
      permission: opts.permission ?? 'control',
      allowPersistentRules: Boolean(opts.allowPersistentRules ?? false),
      endpoints: [
        { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', priority: 0 },
        { kind: 'relay', url: 'wss://relay.local/ws', priority: 3 },
      ],
      relayRoomId: 'room-studio',
      hasRelayToken: true,
      pairedAt: 1765500000,
      lastConnectedAt: 1765600000,
      lastTransport: 'lan',
      enabled: true,
    };

    const hostB = {
      hostId: 'host-macmini',
      hostName: 'MacMini-Build',
      hostPubkeyB64: 'HOST_B_PUB',
      hostFingerprint: 'F0E1-D2C3-B4A5-0002',
      permission: opts.hostBPermission ?? 'readonly',
      allowPersistentRules: false,
      endpoints: [{ kind: 'tailscale', url: 'ws://100.88.1.5:37219/ws', priority: 1 }],
      relayRoomId: null,
      hasRelayToken: false,
      pairedAt: 1765550000,
      lastConnectedAt: 1765599000,
      lastTransport: 'tailscale',
      enabled: true,
    };
    let hostBPendingOpen = Boolean(opts.hostBPending);
    let hostBSeq = 3;
    const forkedSnapshots = new Map<string, any>();

    const hosts: any[] = opts.paired === false ? [] : [hostA, hostB];
    let activeHostId: string | null = opts.paired === false ? null : hostA.hostId;
    const startsOffline = Boolean(opts.initialOffline || opts.initialReason);

    const statusA: any = {
      hostId: hostA.hostId,
      hostName: hostA.hostName,
      state: startsOffline ? 'host_offline' : 'connected',
      activeTransport:
        opts.diagnostics?.activeTransport !== undefined
          ? opts.diagnostics.activeTransport
          : startsOffline
            ? null
            : 'lan',
      activeEndpoint: startsOffline ? null : 'ws://192.168.1.20:37219/ws',
      permission: hostA.permission,
      allowPersistentRules: hostA.allowPersistentRules,
      sessionBindingId: 'bind-1',
      reason: opts.initialReason ?? (startsOffline ? 'desktop_sleeping' : null),
      attemptCount: 0,
      lastConnectedAt: 1765600000,
      lastResponseAt: opts.diagnostics?.lastResponseAt ?? 1765600123,
      retryAt: opts.diagnostics?.retryAt ?? null,
      routeAttempts: opts.diagnostics?.routeAttempts ?? [],
    };
    const statusB: any = {
      hostId: hostB.hostId,
      hostName: hostB.hostName,
      state: startsOffline ? 'host_offline' : 'connected',
      activeTransport: startsOffline ? null : 'tailscale',
      activeEndpoint: startsOffline ? null : hostB.endpoints[0].url,
      permission: hostB.permission,
      allowPersistentRules: false,
      sessionBindingId: 'bind-2',
      reason: startsOffline ? 'desktop_sleeping' : null,
      attemptCount: 0,
      lastConnectedAt: 1765599000,
      lastResponseAt: 1765599123,
      retryAt: null,
      routeAttempts: [],
    };

    const pendingMode = opts.pendingMode ?? 'permissions';
    const timeline: any[] = [
      {
        kind: 'message',
        id: 'm-user-1',
        role: 'user',
        text: 'Refactor auth middleware and verify tests',
        truncated: false,
        turnId: 'turn-1',
        subagent: null,
      },
      {
        kind: 'message',
        id: 'm-thought-1',
        role: 'thought',
        text: 'Checking existing authz tests and module layout.',
        truncated: false,
        turnId: 'turn-1',
        subagent: null,
      },
      {
        kind: 'tool',
        id: 'tool-read-1',
        callId: 'call-read-1',
        title: 'Read src/authz.rs',
        toolKind: 'read',
        status: 'completed',
        content: [],
        locations: [{ path: '/srv/project/cliora/src/authz.rs', line: 1 }],
        rawInput: '{"path":"src/authz.rs"}',
        output: { text: 'fn check_policy() -> bool { true }', error: false, truncated: false },
        capabilities: [],
        turnId: 'turn-1',
        subagent: null,
        permission: null,
      },
      {
        kind: 'tool',
        id: 'tool-edit-1',
        callId: 'call-edit-1',
        title: 'Edit src/authz.rs',
        toolKind: 'edit',
        status: 'completed',
        content: [],
        locations: [{ path: '/srv/project/cliora/src/authz.rs', line: 10 }],
        rawInput: '{"path":"src/authz.rs"}',
        output: { text: 'Updated 1 file', error: false, truncated: false },
        capabilities: [],
        turnId: 'turn-1',
        subagent: null,
        permission: null,
      },
      {
        kind: 'message',
        id: 'm-agent-1',
        role: 'agent',
        text: Array.from(
          { length: 12 },
          (_, i) => `Analysis paragraph ${i + 1}: verified policy boundaries and updated tests.`,
        ).join('\n\n'),
        truncated: false,
        turnId: 'turn-1',
        subagent: null,
      },
    ];

    if (opts.includeRichMediaAndSubagent) {
      timeline.push(
        {
          kind: 'tool',
          id: 'tool-rich-1',
          callId: 'call-rich-1',
          title: 'Patch authz.rs',
          toolKind: 'edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              path: 'src/authz.rs',
              oldPath: 'src/authz.rs',
              change: 'modify',
              oldText: 'fn old() { false }',
              newText: 'fn old() { true }',
              isBinary: false,
              truncated: false,
            },
            {
              type: 'terminal',
              terminalId: 'term-sub-1',
            },
          ],
          locations: [{ path: 'src/authz.rs', line: 12 }],
          rawInput: '{}',
          output: { text: 'Patched', error: false, truncated: false },
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: null,
        },
        {
          kind: 'subagent',
          id: 'sub-1',
          sessionId: 'child-sub-1',
          parent: null,
          referenceSessionId: 'child-sub-1',
          title: 'Security Reviewer Subagent',
          description: 'Auditing token checks',
          summary: 'Checked 3 handlers',
          state: 'completed',
          stopReason: 'end_turn',
          cwd: '/srv/project/cliora',
          additionalDirectories: null,
          capabilities: [],
          plan: [],
          config: [],
          usage: null,
          role: 'reviewer',
          agentType: 'claude',
          model: 'sonnet',
          workspace: '/srv/project/cliora',
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'message',
          id: 'm-media-1',
          role: 'agent',
          text: 'Here is the diagnostic screenshot:',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
      );
    }

    if (opts.longTimelineCount && opts.longTimelineCount > 0) {
      for (let i = 0; i < opts.longTimelineCount; i += 1) {
        timeline.push({
          kind: 'message',
          id: `m-long-${i}`,
          role: i % 2 === 0 ? 'user' : 'agent',
          text:
            i === 12
              ? 'Needle keyword ALPHA_MARKER_42 inside an early turn.'
              : `Long conversation entry #${i} discussing architecture and reliability.`,
          truncated: false,
          turnId: `turn-long-${Math.floor(i / 2)}`,
          subagent: null,
        });
      }
    }

    if (opts.timeline) timeline.push(...opts.timeline);

    const pendingIds: string[] = [];
    if (pendingMode === 'permissions' || pendingMode === 'three_permissions') {
      pendingIds.push('req-perm-1', 'req-perm-2');
      if (pendingMode === 'three_permissions') pendingIds.push('req-perm-3');
      timeline.push(
        {
          kind: 'tool',
          id: 'tool-perm-1',
          callId: 'call-perm-1',
          title: 'Run cargo test',
          toolKind: 'execute',
          status: 'pending',
          content: [],
          locations: [],
          rawInput: '{"command":"cargo test --lib"}',
          output: null,
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: {
            requestId: 'req-perm-1',
            turnId: 'turn-1',
            description: 'Execute Rust unit tests',
            subject: 'cargo test --lib',
            ruleCandidate: { label: 'Allow cargo test', kind: 'command' },
            options: [
              { optionId: 'allow-once-1', name: '允许一次', kind: 'allow_once' },
              { optionId: 'allow-always-1', name: '始终允许', kind: 'allow_always' },
              { optionId: 'reject-once-1', name: '拒绝', kind: 'reject_once' },
            ],
          },
        },
        {
          kind: 'tool',
          id: 'tool-perm-2',
          callId: 'call-perm-2',
          title: 'Read Cargo.toml',
          toolKind: 'read',
          status: 'pending',
          content: [],
          locations: [],
          rawInput: '{"path":"Cargo.toml"}',
          output: null,
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: {
            requestId: 'req-perm-2',
            turnId: 'turn-1',
            description: 'Inspect manifest',
            options: [
              { optionId: 'allow-once-2', name: '允许一次', kind: 'allow_once' },
              { optionId: 'reject-once-2', name: '拒绝', kind: 'reject_once' },
            ],
          },
        },
      );
      if (pendingMode === 'three_permissions') {
        timeline.push({
          kind: 'tool',
          id: 'tool-perm-3',
          callId: 'call-perm-3',
          title: 'Write audit log',
          toolKind: 'edit',
          status: 'pending',
          content: [],
          locations: [],
          rawInput: '{"path":"audit.log"}',
          output: null,
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: {
            requestId: 'req-perm-3',
            turnId: 'turn-1',
            description: 'Append audit entry',
            options: [
              { optionId: 'allow-once-3', name: '允许一次', kind: 'allow_once' },
              { optionId: 'reject-once-3', name: '拒绝', kind: 'reject_once' },
            ],
          },
        });
      }
    } else if (pendingMode === 'question') {
      pendingIds.push('req-q-1');
      timeline.push({
        kind: 'tool',
        id: 'tool-q-1',
        callId: 'call-q-1',
        title: 'Choose test target',
        toolKind: 'other',
        status: 'pending',
        content: [],
        locations: [],
        rawInput: null,
        output: null,
        capabilities: [],
        turnId: 'turn-1',
        subagent: null,
        permission: {
          userQuestion: true,
          requestId: 'req-q-1',
          turnId: 'turn-1',
          description: 'Which test target should run?',
          options: [
            { optionId: 'opt-unit', name: 'Unit tests only', kind: 'allow_once' },
            { optionId: 'opt-all', name: 'Full integration suite', kind: 'allow_once' },
          ],
        },
      });
    } else if (pendingMode === 'access') {
      pendingIds.push('req-acc-1');
      timeline.push({
        kind: 'access',
        id: 'acc-1',
        accessKind: 'read',
        path: '/etc/cliora/extra.toml',
        detail: 'Read shared config outside workspace',
        decision: 'pending',
        requestId: 'req-acc-1',
        turnId: 'turn-1',
        subagent: null,
      });
    } else if (pendingMode === 'elicitation') {
      pendingIds.push('req-elic-1');
      timeline.push({
        kind: 'elicitation',
        id: 'elic-1',
        mode: 'form',
        message: 'Provide release environment',
        requestedSchema: {
          type: 'object',
          properties: {
            env: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
          },
        },
        toolCallId: null,
        elicitationId: null,
        url: null,
        site: null,
        detail: null,
        decision: 'pending',
        requestId: 'req-elic-1',
        turnId: 'turn-1',
        subagent: null,
      });
    }

    const sessionState =
      opts.sessionState ?? (pendingIds.length > 0 ? 'waiting_permission' : 'ready');

    const acpMain: any = {
      id: 'acp-main',
      toolId: opts.toolId ?? 'claude',
      projectId: 'proj-cliora',
      directory: '/srv/project/cliora',
      mode: 'normal',
      interaction: 'acp',
      state: sessionState,
      nativeSessionId: 'native-1',
      resume: 'none',
      authError: null,
      timeline,
      plan: [],
      plans: [],
      pending: pendingIds,
      grants: [],
      terminals: opts.includeRichMediaAndSubagent
        ? [{ terminalId: 'term-sub-1', command: 'cargo test --lib', output: 'test result: ok. 12 passed', exitStatus: { exitCode: 0, signal: null } }]
        : [],
      omittedTerminalIds: [],
      queue: { items: opts.initialQueue ? opts.initialQueue.map((q) => ({ ...q })) : [], paused: false, error: '' },
      suggestions: [],
      autoApprove: false,
      autoApproveToggle: true,
      commands: [
        { name: 'compact', description: 'Compact session context', input: null },
        { name: 'review', description: 'Review current changes', input: null },
      ],
      config: {
        modes: {
          currentModeId: 'code',
          availableModes: [
            { id: 'code', name: 'Code', description: null },
            { id: 'plan', name: 'Plan', description: null },
          ],
        },
        models: {
          currentModelId: 'claude-sonnet',
          availableModels: [
            { modelId: 'claude-sonnet', name: 'Sonnet 4', description: null },
            { modelId: 'claude-opus', name: 'Opus 4', description: null },
          ],
        },
        options: [],
      },
      info: { title: 'Authz Refactor', updatedAt: '2026-12-23T00:10:00Z', usage: null },
      agent: {
        protocolVersion: 1,
        agentInfo: { name: 'claude', title: 'Claude Code', version: '1.0' },
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true, steer: true },
        loadSession: true,
        authMethods: [],
        systemPrompt: { append: true, override: false },
        logout: false,
      },
      connection: {
        preference: 'auto',
        requested: 1,
        version: 1,
        generation: 1,
        transport: 'stdio',
        target: 'local',
        downgrade: null,
        limits: [],
      },
      foreground: {
        state: sessionState === 'running' ? 'running' : 'idle',
        stopReason: null,
        actionTurnId: sessionState === 'running' ? 'turn-2' : undefined,
        insertion: { state: 'none', messageId: null, idempotencyKey: null },
      },
      background: { known: false, items: [] },
      media: opts.includeRichMediaAndSubagent
        ? [
            {
              id: 'img-diag-1',
              messageId: 'm-media-1',
              kind: 'image',
              mimeType: 'image/png',
              available: true,
              reason: null,
            },
          ]
        : [],
      diagnostics: [],
      lastTurnReason: '',
      endReason: sessionState === 'closed' ? 'closed' : '',
      services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
      transport: {
        kind: 'stdio',
        target: 'local',
        name: null,
        host: null,
        scheme: null,
        secure: null,
        auth: 'none',
        generation: 1,
        phase: 'ready',
        error: null,
      },
      seq: 10,
      customTitle: null,
      archived: false,
      permissionProfile: 'manual',
      permissionProfileLocked: false,
      ...opts.snapshot,
    };

    const attentionItems: any[] =
      pendingIds.length > 0
        ? [
            {
              item_id: 'attn-1',
              kind: pendingMode === 'question' || pendingMode === 'elicitation' ? 'answer' : 'approval',
              session_id: 'acp-main',
              session_kind: 'acp',
              host_label: 'local',
              target_id: null,
              title: 'Authz Refactor',
              project_name: 'cliora',
              tool_id: acpMain.toolId,
              summary: 'cargo test --lib',
              pending_count: pendingIds.length,
              expires_at: null,
              updated_at: 1765600100,
            },
          ]
        : [];

    const extraTools = ['codex', 'claude_code', 'opencode', 'kimi_code', 'grok'];
    const extraTitles = ['Fix the flaky upload test', '整理发布说明', 'Compare the two parser versions',
      '排查夜间备份失败的原因', 'Add keyboard shortcuts to the image viewer', '把配置迁移到新格式'];
    const extraProjects = ['atlas-web', 'notes-api', 'pixel-tools', 'home-server'];
    const extraSessions = Array.from({ length: opts.extraSessions ?? 0 }, (_, i) => {
      const waiting = i < (opts.extraWaiting ?? 0);
      const round = Math.floor(i / extraTitles.length);
      return {
        id: `acp-extra-${i + 1}`,
        tool_id: extraTools[i % extraTools.length],
        project_id: `proj-extra-${i % extraProjects.length}`,
        directory: `/srv/project/${extraProjects[i % extraProjects.length]}`,
        state: waiting ? 'waiting_permission' : i === 3 ? 'running' : 'ready',
        title: extraTitles[i % extraTitles.length] + (round ? ` ${round + 1}` : ''),
        custom_title: null,
        archived: false,
        pending_count: waiting ? 1 : 0,
        timeline_count: 4,
        last_message_preview: null,
        seq: 4,
        updated_at: 1765599000 - i * 5400,
        has_ssh_owner: false,
        end_reason: '',
        permission_profile: 'manual',
        permission_profile_locked: false,
      };
    });
    for (const session of extraSessions) {
      if (session.pending_count === 0) continue;
      attentionItems.push({
        item_id: `attn-${session.id}`,
        kind: 'approval',
        session_id: session.id,
        session_kind: 'acp',
        host_label: 'local',
        target_id: null,
        title: session.title,
        project_name: session.directory.split('/').pop(),
        tool_id: session.tool_id,
        summary: '1 pending permission approval(s)',
        pending_count: 1,
        expires_at: null,
        updated_at: session.updated_at,
      });
    }

    const secretNotices: any[] = opts.includeSecretNotice
      ? [
          {
            aliases: ['PROD_API_KEY'],
            source: 'claude-code',
            expires_at: Math.floor(Date.now() / 1000) + 180,
            session_id: 'acp-main',
          },
        ]
      : [];

    // What the agent last produced, per conversation. `finishReply` changes it as a turn on the desktop would.
    const endedTurns = new Map<string, { turnId: string; outcome: string; messageId?: string; length?: number }>();
    const summarize = (sessions: any[], prefix = '') => opts.legacyHost ? sessions : sessions.map((session) => {
      const ended = endedTurns.get(prefix + session.id);
      const reply = session.id === acpMain.id && !prefix
        ? acpMain.timeline.findLast((item: any) => item.kind === 'message' && item.role === 'agent' && !item.subagent)
        : null;
      return {
        ...session,
        native_id: session.id === acpMain.id ? acpMain.nativeSessionId : `native-${session.id}`,
        reply_marker: {
          message_id: reply?.id ?? ended?.messageId ?? `reply-${session.id}`,
          length: reply?.text.length ?? ended?.length ?? 24,
          outcome: ended?.outcome ?? 'end_turn',
          turn_id: ended?.turnId ?? 'turn-1',
        },
      };
    });

    // Uploaded files by the id the page chose, with the rules of mobile_remote/attachments.rs.
    const hostBList = Array.from({ length: opts.hostBSessions ?? 0 }, (_, i) => ({
      // The first ids are those of hostA: two computers know nothing of each other.
      id: `acp-extra-${i + 1}`,
      tool_id: 'codex',
      project_id: null,
      directory: `/srv/build/job-${i + 1}`,
      state: 'ready',
      title: i === 0 ? extraTitles[0] : `Build job ${i + 1}`,
      custom_title: null,
      archived: false,
      pending_count: 0,
      timeline_count: 2,
      last_message_preview: null,
      seq: 2,
      updated_at: 1765598000 - i * 5400,
      has_ssh_owner: false,
      end_reason: '',
      permission_profile: 'manual',
      permission_profile_locked: false,
    }));

    const uploads = new Map<string, { name: string; total: number; bytes: string; sent: boolean }>();
    const refuse = (code: string, message: string) => ({ code, message, retryable: false });
    const checkUploads = (attachments: any[] = []) => {
      if (attachments.filter((item) => item.type !== 'audio').length > 8) {
        throw refuse('invalid_request', 'attachment_limit: at most 8');
      }
      return attachments.map((item) => {
        if (item.type !== 'uploaded') return { type: item.type, name: item.path ?? item.mime_type };
        const upload = opts.legacyHost ? undefined : uploads.get(item.upload_id);
        if (!upload) throw refuse('not_found', 'attachment_not_found: upload again');
        if (upload.bytes.length < upload.total) throw refuse('invalid_request', 'attachment_incomplete: not finished');
        return { type: 'file', name: upload.name };
      });
    };
    const markSent = (attachments: any[] = []) => {
      for (const item of attachments) if (item.type === 'uploaded') uploads.get(item.upload_id)!.sent = true;
    };

    // Kept while the device is subscribed, as in mobile_remote/webpush.rs.
    const pushSubscribed = new Set<string>();
    const pushPreferences = new Map<string, any>();

    win.__MOBILE_TEST__ = {
      getPushPreferences: (hostId = hostA.hostId) => pushPreferences.get(hostId) ?? null,
      /** What arrived so far: name, size and content of every upload. */
      getUploads: () => [...uploads].map(([id, upload]) => ({ id, ...upload, received: upload.bytes.length })),
      /** A turn of a conversation ends on the desktop, with `text` as its reply when given. */
      finishReply: (sessionId: string, { text = '', outcome = 'end_turn', hostId }: { text?: string; outcome?: string; hostId?: string } = {}) => {
        const turnKey = hostId === hostB.hostId && hostBList.length ? `b:${sessionId}` : sessionId;
        const previous = endedTurns.get(turnKey);
        const turnId = `turn-done-${endedTurns.size + 1}-${Number(previous?.turnId.split('-').pop() ?? 0) + 1}`;
        endedTurns.set(turnKey, {
          turnId, outcome,
          messageId: text ? `reply-${turnId}` : previous?.messageId,
          length: text ? text.length : previous?.length,
        });
        const target: any = hostId === hostB.hostId && hostBList.length ? hostBList.find((session) => session.id === sessionId)
          : sessionId === acpMain.id ? acpMain : extraSessions.find((session) => session.id === sessionId);
        if (target) {
          target.state = 'ready';
          target.seq += 1;
        }
        if (target === acpMain) {
          acpMain.lastTurnReason = outcome;
          if (text) {
            acpMain.timeline.push({
              kind: 'message', id: `reply-${turnId}`, role: 'agent', text, truncated: false, turnId, subagent: null,
            });
          }
        }
        const ofB = hostId === hostB.hostId;
        const event = { event: 'attention_updated', data: ofB
          ? { items: [], secret_notices: [] } : { items: attentionItems, secret_notices: secretNotices } };
        if (win.__MOBILE_TEST__.emitRemote) win.__MOBILE_TEST__.emitRemote(event);
        else {
          for (const fn of listeners) {
            fn({ kind: 'remote_event', payload: {
              host_id: ofB || sessionId === 'acp-hostb-1' ? hostB.hostId : activeHostId ?? hostA.hostId, event,
            } });
          }
        }
      },
      launchTools: [
        { id: 'missing', name: 'Missing', installed: false, acpSupported: true },
        { id: 'terminal', name: 'Terminal', installed: true, acpSupported: false, yoloSupported: true },
        { id: 'desktop', name: 'Desktop only', installed: true, launchSupported: false, acpSupported: true },
        { id: 'claude', name: 'Claude Code', installed: true, acpSupported: true,
          acp: { entry: { yolo: { kind: 'client' } } }, yoloSupported: false },
        { id: 'custom-test', name: 'Test Agent', installed: true, acpSupported: true, custom: true },
      ],
      getRpcLog: () => [...rpcLog],
      emitEvent: (ev: any) => {
        for (const fn of listeners) fn(ev);
      },
    };

    const bridge = {
      canRedeemSameOriginShortCode: !opts.nativeScannerUnavailable,
      scanQr: async () => ({ status: 'unsupported' }),
      redeemShortCode: async (code: string) => ({
        uri: `cliora-pair://v2/redeemed-${code}`,
        ticketId: 't-short',
        expiresAt: Math.floor(Date.now() / 1000) + 120,
      }),
      subscribe: (fn: (ev: any) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      subscribeLocalNotifications: () => () => {},
      subscribeLocalNotificationActions: (fn: (route: any) => void) => {
        win.__MOBILE_TEST__.tapNotification = fn;
        return () => {};
      },
      invoke: async (cmd: string, args: Record<string, any> = {}) => {
        switch (cmd) {
          case 'mobile_get_device_identity':
            return {
              deviceId: 'dev-1',
              devicePubkeyB64: 'PUB',
              fingerprint: '1122-3344',
              deviceName: 'iPhone 16 Pro',
              platform: 'ios',
            };
          case 'mobile_update_device_name':
            return {
              deviceId: 'dev-1',
              devicePubkeyB64: 'PUB',
              fingerprint: '1122-3344',
              deviceName: args.name,
              platform: 'ios',
            };
          case 'mobile_set_notification_context':
            win.__MOBILE_TEST__.notificationContext = args.context;
            return;
          case 'mobile_native_capabilities':
            return {
              platform: opts.nativeScannerUnavailable ? 'ios' : 'web',
              nativeNotifications: false,
              cameraQrScanner: Boolean(opts.nativeScannerUnavailable),
              photoPicker: true,
              lanDiscovery: Boolean(opts.lanDiscovery),
            };
          case 'mobile_storage_status':
            return (
              opts.storageStatus ?? {
                persistent: true,
                backend: 'local_storage',
                hostCount: hosts.length,
              }
            );
          case 'mobile_discover_lan_hosts':
            return [
              {
                hostId: hostA.hostId,
                hostName: hostA.hostName,
                ip: '192.168.1.88',
                port: 37219,
                wsUrl: 'ws://192.168.1.88:37219/ws',
                matchedHostId: hostA.hostId,
                isPaired: true,
                ipChanged: true,
              },
            ];
          case 'mobile_apply_discovered_host_route': {
            const h = hosts.find((x) => x.hostId === args.hostId);
            if (h) {
              h.endpoints = [
                { kind: 'lan', url: args.wsUrl, priority: 0 },
                ...h.endpoints.filter((e: any) => e.kind !== 'lan'),
              ];
            }
            return h;
          }
          case 'mobile_get_overview': {
            const hid = args.hostId ?? activeHostId ?? hostA.hostId;
            const hostObj = hosts.find((h) => h.hostId === hid) ?? hostA;
            const isOnline = (hid === hostB.hostId ? statusB : statusA).state === 'connected';
            const cachedSet = new Set(opts.overviewCachedHosts ?? [hostA.hostId]);
            if (!isOnline) {
              if (!cachedSet.has(hid)) {
                throw { code: 'host_offline', message: 'Host offline and no cache', retryable: true };
              }
              return {
                hostId: hid,
                hostName: hostObj.hostName,
                fromCache: true,
                cachedAt: 1765600100,
                snapshot: {
                  host_id: hid,
                  host_name: hostObj.hostName,
                  synced_at: 1765600100,
                  adapter_catalog: {},
                  quota_items: [
                    {
                      name: 'Claude Code',
                      toolId: 'claude',
                      supported: true,
                      status: 'ok',
                      cache: {
                        provider: 'claude',
                        success: { result: { metrics: [{ label: 'Session', used: 25, total: 100, remaining: 75, unit: { kind: 'percent' } }] } },
                      },
                    },
                  ],
                  usage_report: {
                    currency: 'USD',
                    totals: { total: 120000, input: 80000, output: 40000, requests: 14, sessions: 4, cost: 1.42 },
                    byTool: [
                      {
                        key: 'claude',
                        label: 'Claude Code',
                        totals: { total: 120000, input: 80000, output: 40000, requests: 14, sessions: 4, cost: 1.42 },
                      },
                    ],
                    byModel: [],
                  },
                  recent_history: [
                    {
                      id: 'hist-1',
                      toolId: 'claude',
                      nativeId: 'nat-hist-1',
                      title: 'Cached Release Audit',
                      cwd: '/srv/project/cliora',
                      updatedAt: 1765600050,
                      messageCount: 6,
                    },
                  ],
                  failures: [],
                },
              };
            }
            return {
              hostId: hid,
              hostName: hostObj.hostName,
              fromCache: false,
              cachedAt: 1765600200,
              snapshot: {
                host_id: hid,
                host_name: hostObj.hostName,
                synced_at: 1765600200,
                adapter_catalog: {},
                quota_items: [
                  {
                    name: 'Claude Code',
                    toolId: 'claude',
                    supported: true,
                    status: 'ok',
                    cache: {
                      provider: 'claude',
                      success: { result: { metrics: [{ label: 'Session', used: 30, total: 100, remaining: 70, unit: { kind: 'percent' } }] } },
                    },
                  },
                  {
                    name: 'Codex CLI',
                    toolId: 'codex',
                    supported: false,
                    status: 'unsupported',
                    reason: 'Provider does not expose quota',
                  },
                  {
                    name: 'Gemini CLI',
                    toolId: 'gemini',
                    supported: true,
                    status: 'error',
                    reason: 'Upstream timeout',
                  },
                ],
                usage_report: {
                  currency: 'USD',
                  totals: { total: 480000, input: 320000, output: 160000, requests: 42, sessions: 9, cost: 4.85 },
                  byTool: [
                    {
                      key: 'claude',
                      label: 'Claude Code',
                      totals: { total: 480000, input: 320000, output: 160000, requests: 42, sessions: 9, cost: 4.85 },
                    },
                  ],
                  byModel: [],
                },
                recent_history: [
                  {
                    id: 'hist-1',
                    toolId: 'claude',
                    nativeId: 'nat-hist-1',
                    title: 'Authz Migration Session',
                    cwd: '/srv/project/cliora',
                    updatedAt: 1765600150,
                    messageCount: 8,
                  },
                ],
                failures: [],
              },
            };
          }
          case 'mobile_get_cached_overview': {
            const hid = args.hostId ?? activeHostId ?? hostA.hostId;
            const cachedSet = new Set(opts.overviewCachedHosts ?? [hostA.hostId]);
            if (!cachedSet.has(hid)) return null;
            return {
              host_id: hid,
              host_name: hostA.hostName,
              cached_at: 1765600100,
              snapshot: {
                host_id: hid,
                host_name: hostA.hostName,
                synced_at: 1765600100,
                adapter_catalog: {},
                quota_items: [
                  {
                    name: 'Claude Code',
                    toolId: 'claude',
                    supported: true,
                    status: 'ok',
                    cache: {
                      provider: 'claude',
                      success: { result: { metrics: [{ label: 'Session', used: 25, total: 100, remaining: 75, unit: { kind: 'percent' } }] } },
                    },
                  },
                ],
                usage_report: null,
                recent_history: [
                  {
                    id: 'hist-1',
                    toolId: 'claude',
                    nativeId: 'nat-hist-1',
                    title: 'Cached Release Audit',
                    cwd: '/srv/project/cliora',
                    updatedAt: 1765600050,
                    messageCount: 6,
                  },
                ],
                failures: [],
              },
            };
          }
          case 'mobile_list_hosts':
            return { activeHostId, hosts: [...hosts] };
          case 'mobile_get_connection_status': {
            const target = args.hostId ?? activeHostId;
            if (!target) return { ...statusA, hostId: null, hostName: null, state: 'host_offline' };
            return target === hostB.hostId ? statusB : statusA;
          }
          case 'mobile_get_all_connection_statuses':
            return hosts.length ? { [hostA.hostId]: statusA, [hostB.hostId]: statusB } : {};
          case 'mobile_connect_enabled_hosts':
            return hosts.length ? { [hostA.hostId]: statusA, [hostB.hostId]: statusB } : {};
          case 'mobile_select_host':
            activeHostId = args.hostId;
            return activeHostId === hostB.hostId ? statusB : statusA;
          case 'mobile_connect': {
            const target = args.hostId ?? activeHostId;
            if (target === hostA.hostId) {
              statusA.state = 'connected';
              statusA.activeTransport = 'lan';
              statusA.reason = null;
              return statusA;
            }
            return statusB;
          }
          case 'mobile_disconnect':
            statusA.state = 'host_offline';
            statusA.activeTransport = null;
            return statusA;
          case 'mobile_inspect_pairing_uri':
            return {
              ticketId: 'ticket-1',
              hostId: 'host-new',
              hostName: 'Workstation-New',
              hostFingerprint: '9988-7766',
              endpoints: [{ kind: 'lan', url: 'ws://192.168.1.99:37219/ws', priority: 0 }],
              relayRoomId: null,
              hasRelayToken: false,
              issuedAt: Math.floor(Date.now() / 1000),
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            };
          case 'mobile_pair_host': {
            const newHost = {
              ...hostA,
              hostId: 'host-new',
              hostName: 'Workstation-New',
            };
            hosts.push(newHost);
            activeHostId = newHost.hostId;
            statusA.hostId = newHost.hostId;
            statusA.hostName = newHost.hostName;
            statusA.state = 'connected';
            return { host: newHost, transport: 'lan', attempts: [] };
          }
          case 'mobile_update_host_endpoints': {
            const h = hosts.find((x) => x.hostId === args.hostId);
            if (h) h.endpoints = args.endpoints;
            return h;
          }
          case 'mobile_remove_host': {
            const idx = hosts.findIndex((x) => x.hostId === args.hostId);
            if (idx >= 0) hosts.splice(idx, 1);
            if (activeHostId === args.hostId) activeHostId = hosts[0]?.hostId ?? null;
            return { activeHostId, hosts: [...hosts] };
          }
          case 'mobile_notify_foreground':
            return activeHostId === hostB.hostId ? statusB : statusA;
          case 'mobile_send_rpc': {
            const req = args.request ?? {};
            const method = req.method as string;
            const params = req.params ?? {};
            rpcLog.push({ method, params, hostId: args.hostId ?? null });
            if (opts.rpcErrors?.[method]) throw opts.rpcErrors[method];
            if (opts.rpcResults?.[method]) return structuredClone(opts.rpcResults[method]);
            if (opts.legacyHost && ['acp_attachment_upload', 'acp_attachment_discard', 'web_push_set_preferences'].includes(method)) {
              throw refuse('invalid_request', `Invalid wire request payload: unknown variant \`${method}\`, expected one of \`host_status\``);
            }

            switch (method) {
              case 'host_status': {
                const host = (args.hostId ?? activeHostId) === hostB.hostId ? hostB : hostA;
                return {
                  kind: 'host_status',
                  payload: {
                    host_id: opts.webHostId ?? host.hostId,
                    host_name: host.hostName,
                    protocol: 'cliora-remote-v2',
                    app_version: opts.legacyHost ? '0.4.302' : '0.4.303',
                    permission: host.permission,
                    allow_persistent_rules: host.allowPersistentRules,
                    keep_awake_enabled: true,
                    transport: host.lastTransport,
                    server_time: Math.floor(Date.now() / 1000),
                    ...(opts.legacyHost ? {} : { features: opts.features ?? ['reply_marker', 'attachment_upload', 'push_preferences'] }),
                  },
                };
              }
              case 'acp_attachment_upload': {
                const { upload_id: id, name, total_bytes: total, offset, data_base64: data } = params;
                if (total < 1) throw refuse('invalid_request', 'attachment_empty: the file is empty');
                if (total > 5 * 1024 * 1024) throw refuse('invalid_request', 'attachment_too_large: at most 5 MiB');
                const chunk = atob(data);
                if (!chunk.length || chunk.length > 256 * 1024 || offset + chunk.length > total) {
                  throw refuse('invalid_request', 'attachment_invalid: wrong chunk');
                }
                let upload = uploads.get(id);
                if (!upload && offset === 0) {
                  upload = { name: name.split(/[\\/]/).pop() || 'file', total, bytes: '', sent: false };
                  uploads.set(id, upload);
                }
                const received = upload?.bytes.length ?? 0;
                if (upload && offset <= received) {
                  const overlap = Math.min(received - offset, chunk.length);
                  if (upload.total !== total || upload.bytes.slice(offset, offset + overlap) !== chunk.slice(0, overlap)) {
                    throw refuse('conflict', 'attachment_content_mismatch: different content');
                  }
                  upload.bytes += chunk.slice(overlap);
                }
                const now = upload?.bytes.length ?? 0;
                return {
                  kind: 'acp_attachment_upload',
                  payload: { upload_id: id, received_bytes: now, total_bytes: total, complete: now === total },
                };
              }
              case 'acp_attachment_discard': {
                if (uploads.get(params.upload_id)?.sent) {
                  throw refuse('conflict', 'attachment_already_sent: part of a message');
                }
                const removed = uploads.delete(params.upload_id);
                return { kind: 'action_ack', payload: { settled: removed, already_settled: !removed } };
              }
              case 'workbench_summary': {
                const targetHid = args.hostId ?? activeHostId ?? hostA.hostId;
                if (targetHid === hostB.hostId && opts.hostBPending) {
                  const hostBAttn = hostBPendingOpen
                    ? [{
                        item_id: 'attn-hostb-1',
                        kind: 'approval',
                        session_id: 'acp-hostb-1',
                        session_kind: 'acp',
                        host_label: 'local',
                        target_id: null,
                        title: 'Release Pipeline Check',
                        project_name: 'macmini-ci',
                        tool_id: 'codex',
                        summary: 'cargo clippy --all-targets',
                        pending_count: 1,
                        expires_at: null,
                        updated_at: 1765600120,
                      }]
                    : [];
                  return {
                    kind: 'workbench_summary',
                    payload: {
                      host_id: hostB.hostId,
                      host_name: hostB.hostName,
                      generated_at: 1765600000,
                      attention: hostBAttn,
                      secret_notices: [],
                      acp_sessions: summarize([
                        {
                          id: 'acp-hostb-1',
                          tool_id: 'codex',
                          project_id: 'proj-hostb',
                          directory: '/srv/project/macmini-ci',
                          state: hostBPendingOpen ? 'waiting_permission' : 'ready',
                          title: 'Release Pipeline Check',
                          custom_title: null,
                          archived: false,
                          pending_count: hostBPendingOpen ? 1 : 0,
                          timeline_count: 3,
                          last_message_preview: null,
                          seq: hostBSeq,
                          updated_at: 1765600120,
                          has_ssh_owner: false,
                          end_reason: '',
                          permission_profile: 'manual',
                          permission_profile_locked: false,
                        },
                      ]),
                      pty_sessions: [],
                      pty_grids: [],
                      unattached_remote_sessions: [],
                    },
                  };
                }
                if (targetHid === hostB.hostId && opts.hostBSessions !== undefined) {
                  return { kind: 'workbench_summary', payload: {
                    host_id: hostB.hostId, host_name: hostB.hostName, generated_at: 1765600000, attention: [],
                    secret_notices: [], acp_sessions: summarize(structuredClone(hostBList), 'b:'), pty_sessions: [],
                    pty_grids: [], unattached_remote_sessions: [],
                  } };
                }
                const liveAttention = attentionItems.filter((item: any) => {
                  if (item.session_id === acpMain.id) return acpMain.pending.length > 0;
                  const ex = extraSessions.find((s) => s.id === item.session_id);
                  return ex ? ex.pending_count > 0 : true;
                });
                return {
                  kind: 'workbench_summary',
                  payload: {
                    host_id: targetHid,
                    host_name: hostA.hostName,
                    generated_at: 1765600000,
                    attention: liveAttention,
                    secret_notices: secretNotices,
                    acp_sessions: summarize(opts.emptyUntilRestored && !win.desktopRestored ? [] : [
                      {
                        id: acpMain.id,
                        tool_id: acpMain.toolId,
                        project_id: acpMain.projectId,
                        directory: acpMain.directory,
                        state: acpMain.state,
                        title: acpMain.info.title,
                        custom_title: acpMain.customTitle,
                        archived: acpMain.archived,
                        pending_count: acpMain.pending.length,
                        timeline_count: acpMain.timeline.length,
                        last_message_preview: null,
                        seq: acpMain.seq,
                        updated_at: 1765600100,
                        has_ssh_owner: false,
                        end_reason: acpMain.endReason,
                        permission_profile: acpMain.permissionProfile,
                        permission_profile_locked: acpMain.permissionProfileLocked,
                      },
                      ...extraSessions,
                    ]),
                    pty_sessions: opts.noTerminals ? [] : [
                      {
                        id: 'pty-hidden',
                        toolId: 'claude',
                        projectId: 'proj-cliora',
                        directory: '/srv/project/cliora',
                        mode: 'normal',
                        interaction: 'pty',
                        running: true,
                        exitCode: null,
                      },
                    ],
                    pty_grids: [],
                    unattached_remote_sessions: [],
                  },
                };
              }
              case 'acp_get_snapshot': {
                if (forkedSnapshots.has(params.session_id)) {
                  const forked = structuredClone(forkedSnapshots.get(params.session_id));
                  return {
                    kind: 'acp_snapshot',
                    payload: {
                      session: forked,
                      has_more_history: false,
                      oldest_seq: 1,
                      total_items: forked.timeline.length,
                    },
                  };
                }
                if (params.session_id === 'acp-hostb-1') {
                  const hostBSession = structuredClone(acpMain);
                  Object.assign(hostBSession, {
                    id: 'acp-hostb-1',
                    toolId: 'codex',
                    projectId: 'proj-hostb',
                    directory: '/srv/project/macmini-ci',
                    state: hostBPendingOpen ? 'waiting_permission' : 'ready',
                    pending: hostBPendingOpen ? ['req-hostb-1'] : [],
                    info: { ...hostBSession.info, title: 'Release Pipeline Check' },
                    seq: hostBSeq,
                    timeline: hostBSession.timeline.filter((item: any) => !item.permission && item.decision !== 'pending'),
                  });
                  if (hostBPendingOpen) {
                    hostBSession.timeline.push({
                      kind: 'tool',
                      id: 'tool-hostb-1',
                      callId: 'call-hostb-1',
                      title: 'cargo clippy --all-targets',
                      toolKind: 'execute',
                      status: 'pending',
                      content: [],
                      locations: [],
                      rawInput: '{"command":"cargo clippy --all-targets"}',
                      output: null,
                      capabilities: [],
                      turnId: 'turn-1',
                      subagent: null,
                      permission: {
                        requestId: 'req-hostb-1',
                        turnId: 'turn-1',
                        description: 'Run clippy checks on MacMini-Build',
                        subject: 'cargo clippy --all-targets',
                        options: [
                          { optionId: 'allow-b', name: '允许一次', kind: 'allow_once' },
                          { optionId: 'reject-b', name: '拒绝', kind: 'reject_once' },
                        ],
                      },
                    });
                  }
                  return {
                    kind: 'acp_snapshot',
                    payload: {
                      session: hostBSession,
                      has_more_history: false,
                      oldest_seq: 1,
                      total_items: hostBSession.timeline.length,
                    },
                  };
                }
                const extra = extraSessions.find((session) => session.id === params.session_id);
                const session = structuredClone(acpMain);
                if (extra) {
                  const requestId = `req-${extra.id}`;
                  Object.assign(session, {
                    id: extra.id,
                    toolId: extra.tool_id,
                    projectId: extra.project_id,
                    directory: extra.directory,
                    state: extra.state,
                    pending: extra.pending_count ? [requestId] : [],
                    info: { ...session.info, title: extra.title },
                    seq: extra.seq,
                    timeline: session.timeline.filter((item: any) => !item.permission && item.decision !== 'pending'),
                  });
                  if (extra.pending_count) {
                    session.timeline.push({
                      kind: 'tool', id: `tool-${extra.id}`, callId: `call-${extra.id}`, title: 'npm run build',
                      toolKind: 'execute', status: 'pending', content: [], locations: [],
                      rawInput: '{"command":"npm run build"}', output: null, capabilities: [], turnId: 'turn-1',
                      subagent: null,
                      permission: {
                        requestId, turnId: 'turn-1', description: 'Build the project', subject: 'npm run build',
                        options: [
                          { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
                          { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
                        ],
                      },
                    });
                  }
                }
                const total = session.timeline.length;
                const end = params.before_seq ? params.before_seq - 1 : total;
                const from = opts.historyPage ? Math.max(0, end - opts.historyPage) : 0;
                session.timeline = session.timeline.slice(from, end);
                return {
                  kind: 'acp_snapshot',
                  payload: { session, has_more_history: from > 0, oldest_seq: from + 1, total_items: total },
                };
              }
              case 'acp_respond_permission': {
                if (params.session_id === 'acp-hostb-1') {
                  hostBPendingOpen = false;
                  hostBSeq += 1;
                  emit({
                    kind: 'remote_event',
                    payload: {
                      host_id: hostB.hostId,
                      event: { event: 'attention_updated', data: { items: [], secret_notices: [] } },
                    },
                  });
                } else if (params.session_id && params.session_id !== acpMain.id) {
                  const extra = extraSessions.find((s) => s.id === params.session_id);
                  if (extra) {
                    extra.pending_count = 0;
                    extra.state = 'ready';
                    extra.seq += 1;
                  }
                } else {
                  acpMain.pending = acpMain.pending.filter((id: string) => id !== params.request_id);
                  acpMain.seq += 1;
                  if (acpMain.pending.length === 0) acpMain.state = 'ready';
                }
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_respond_batch_permission': {
                const decisions = params.decisions ?? [];
                if (opts.batchPartialFailure && decisions.length >= 3) {
                  acpMain.pending = acpMain.pending.filter(
                    (id: string) => id !== decisions[0].request_id && id !== decisions[1].request_id,
                  );
                  acpMain.seq += 1;
                  return {
                    kind: 'action_ack',
                    payload: {
                      settled: false,
                      already_settled: false,
                      batch_results: [
                        { request_id: decisions[0].request_id, status: 'settled' },
                        { request_id: decisions[1].request_id, status: 'already_settled' },
                        {
                          request_id: decisions[2].request_id,
                          status: 'failed',
                          error: 'temporary backend timeout',
                        },
                      ],
                    },
                  };
                }
                const ids = new Set(decisions.map((d: any) => d.request_id));
                acpMain.pending = acpMain.pending.filter((id: string) => !ids.has(id));
                acpMain.seq += 1;
                if (acpMain.pending.length === 0) acpMain.state = 'ready';
                return {
                  kind: 'action_ack',
                  payload: {
                    settled: true,
                    already_settled: false,
                    batch_results: decisions.map((d: any) => ({
                      request_id: d.request_id,
                      status: 'settled',
                    })),
                  },
                };
              }
              case 'acp_add_permission_rule':
                return { kind: 'acp_permission_rule', payload: { rule: { id: 'rule-1' } } };
              case 'acp_respond_access':
              case 'acp_respond_elicitation': {
                acpMain.pending = acpMain.pending.filter((id: string) => id !== params.request_id);
                acpMain.seq += 1;
                if (acpMain.pending.length === 0) acpMain.state = 'ready';
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_send_prompt': {
                const attachments = checkUploads(params.attachments);
                if (
                  opts.sendPromptTimeout &&
                  opts.sendPromptTimeout !== 'none' &&
                  !win.__MOBILE_TEST__.promptTimeoutConsumed
                ) {
                  win.__MOBILE_TEST__.promptTimeoutConsumed = true;
                  if (opts.sendPromptTimeout === 'timeout_delivered') {
                    acpMain.seq += 1;
                    acpMain.timeline.push({
                      kind: 'message',
                      id: `u-lost-${acpMain.seq}`,
                      role: 'user',
                      text: params.text,
                      truncated: false,
                      turnId: 'turn-2',
                      subagent: null,
                    });
                  } else {
                    acpMain.seq += 1;
                  }
                  throw { code: 'timeout', message: 'Request timed out', retryable: true };
                }
                markSent(params.attachments);
                acpMain.seq += 1;
                acpMain.timeline.push({
                  kind: 'message',
                  id: `u-${acpMain.seq}`,
                  role: 'user',
                  text: params.text,
                  truncated: false,
                  turnId: 'turn-2',
                  subagent: null,
                  ...(attachments.length ? { attachments } : {}),
                });
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_get_media':
                return {
                  kind: 'acp_media',
                  payload: {
                    mime_type: 'image/png',
                    data_base64:
                      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
                  },
                };
              case 'acp_subagent_history':
                return {
                  kind: 'acp_subagent_history',
                  payload: {
                    sessionId: params.session_id,
                    childSessionId: params.child_session_id,
                    items: [
                      {
                        kind: 'message',
                        id: 'sub-msg-1',
                        role: 'agent',
                        text: 'Verified JWT audience check in src/authz.rs',
                        truncated: false,
                      },
                    ],
                    totalItems: 1,
                    nextOffset: null,
                    truncated: false,
                  },
                };
              case 'acp_queue_add': {
                const attachments = checkUploads(params.attachments).map(({ type, name }) => ({ kind: type, name }));
                markSent(params.attachments);
                acpMain.seq += 1;
                acpMain.queue.items.push({
                  id: `q-${acpMain.seq}`, text: params.text, ...(attachments.length ? { attachments } : {}),
                });
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_update': {
                acpMain.seq += 1;
                acpMain.queue.items = acpMain.queue.items.map((it: any) =>
                  it.id === params.item_id ? { ...it, text: params.text } : it,
                );
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_reorder': {
                acpMain.seq += 1;
                const list = [...acpMain.queue.items];
                const idx = list.findIndex((it: any) => it.id === params.item_id);
                const nextIdx = idx + Number(params.delta || 0);
                if (idx >= 0 && nextIdx >= 0 && nextIdx < list.length) {
                  const [moved] = list.splice(idx, 1);
                  list.splice(nextIdx, 0, moved);
                  acpMain.queue.items = list;
                }
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_remove': {
                acpMain.seq += 1;
                acpMain.queue.items = acpMain.queue.items.filter((it: any) => it.id !== params.item_id);
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_set_paused': {
                acpMain.seq += 1;
                acpMain.queue.paused = params.paused;
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_send_now': {
                acpMain.seq += 1;
                acpMain.queue.items = acpMain.queue.items.filter((it: any) => it.id !== params.item_id);
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_stop_turn':
                acpMain.state = 'stopping';
                acpMain.seq += 1;
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              case 'acp_list_files':
                return {
                  kind: 'acp_files',
                  payload: { files: { files: ['src/authz.rs', 'src/main.rs'], truncated: false } },
                };
              case 'acp_get_worktree_diff':
                if (opts.worktreeDiffError) {
                  throw { code: 'internal_error', message: 'git diff failed', retryable: false };
                }
                return {
                  kind: 'acp_worktree_diff',
                  payload: {
                    diff: {
                      available: true,
                      reason: null,
                      branch: 'main',
                      files: opts.emptyWorktreeDiff
                        ? []
                        : [
                            {
                              path: 'src/authz.rs',
                              oldPath: null,
                              status: 'modify',
                              staged: false,
                              unstaged: true,
                              additions: 4,
                              deletions: 1,
                            },
                          ],
                    },
                  },
                };
              case 'acp_get_worktree_file_diff':
                return {
                  kind: 'acp_worktree_file_diff',
                  payload: {
                    diff: {
                      path: params.path,
                      oldText: 'fn check() -> bool {\n  false\n}\n',
                      newText: 'fn check() -> bool {\n  verify_signature()\n  true\n}\n',
                      isBinary: false,
                      truncated: false,
                    },
                    review_diff: {
                      available: true,
                      reason: null,
                      scope: params.review_scope ?? 'all',
                      path: params.path,
                      oldText: 'fn check() -> bool {\n  false\n}\n',
                      newText: 'fn check() -> bool {\n  verify_signature()\n  true\n}\n',
                      isBinary: false,
                      truncated: false,
                    },
                  },
                };
              case 'acp_review_file_diff':
                return {
                  kind: 'acp_review_file_diff',
                  payload: {
                    diff: {
                      available: true,
                      reason: null,
                      scope: params.scope ?? 'turn',
                      path: params.path,
                      oldText: 'fn check() -> bool {\n  false\n}\n',
                      newText: 'fn check() -> bool {\n  verify_signature()\n  true\n}\n',
                      isBinary: false,
                      truncated: false,
                    },
                  },
                };
              case 'acp_list_checkpoints':
                return {
                  kind: 'acp_checkpoints',
                  payload: {
                    checkpoints: {
                      available: true,
                      reason: null,
                      items: [
                        {
                          turnId: 'turn-1',
                          label: 'Turn 1: Refactor authz',
                          createdAt: '2026-12-23T00:05:00Z',
                          files: ['src/authz.rs'],
                        },
                      ],
                    },
                  },
                };
              case 'acp_preview_rewind':
                return {
                  kind: 'acp_rewind_preview',
                  payload: {
                    preview: {
                      turnId: 'turn-1',
                      files: [{ path: 'src/authz.rs', action: 'restore', conflict: false }],
                      conflicts: [],
                    },
                  },
                };
              case 'acp_rewind_checkpoint':
                if (params.target?.kind === 'hunk') {
                  return {
                    kind: 'acp_hunk_revert_result',
                    payload: { status: 'reverted', path: params.target.path, undo_id: 'undo-hunk-1' },
                  };
                }
                return {
                  kind: 'acp_revert_result',
                  payload: {
                    turn_id: params.target?.turnId ?? 'turn-1',
                    restored: ['src/authz.rs'],
                    deleted: [],
                    undo_id: 'undo-turn-1',
                  },
                };
              case 'acp_undo_rewind':
                return {
                  kind: 'acp_undo_result',
                  payload: { status: 'restored', paths: ['src/authz.rs'] },
                };
              case 'git_delivery_status': {
                const st = win.__MOBILE_TEST__.gitState ?? {
                  available: true,
                  repoRoot: '/srv/project/cliora',
                  branch: 'feat/authz',
                  detachedHead: false,
                  headOid: 'abc1234',
                  upstream: 'origin/feat/authz',
                  remoteName: 'origin',
                  remoteUrl: 'https://github.com/org/cliora.git',
                  ahead: 0,
                  behind: 0,
                  inProgressOp: null,
                  isLinkedWorktree: false,
                  mainCheckout: null,
                  defaultBaseBranch: 'main',
                  indexRevision: 'rev-1',
                  worktreeRevision: 'wt-1',
                  stagedFiles: [],
                  unstagedFiles: [{ path: 'src/authz.rs', code: 'M', origPath: null }],
                  untrackedFiles: [],
                  conflictedFiles: [],
                  recentCommits: [],
                  prCli: 'gh',
                  webPrUrl: 'https://github.com/org/cliora/pull/new/feat/authz',
                };
                win.__MOBILE_TEST__.gitState = st;
                return { kind: 'git_delivery_status', payload: { status: structuredClone(st) } };
              }
              case 'git_stage': {
                const st = win.__MOBILE_TEST__.gitState;
                if (params.unstage) {
                  st.unstagedFiles = [...st.unstagedFiles, ...st.stagedFiles];
                  st.stagedFiles = [];
                } else {
                  st.stagedFiles = [...st.stagedFiles, ...st.unstagedFiles];
                  st.unstagedFiles = [];
                }
                return { kind: 'git_delivery_status', payload: { status: structuredClone(st) } };
              }
              case 'git_commit': {
                const st = win.__MOBILE_TEST__.gitState;
                st.stagedFiles = [];
                st.unstagedFiles = [];
                st.ahead += 1;
                return {
                  kind: 'git_commit_result',
                  payload: {
                    result: { oid: 'deadbeef', shortOid: 'deadbee', title: params.title, status: structuredClone(st) },
                  },
                };
              }
              case 'git_push': {
                const st = win.__MOBILE_TEST__.gitState;
                st.ahead = 0;
                return {
                  kind: 'git_push_result',
                  payload: {
                    result: {
                      remote: 'origin',
                      branch: st.branch,
                      upstream: 'origin/feat/authz',
                      remoteUrl: st.remoteUrl,
                      webPrUrl: st.webPrUrl,
                      output: 'Everything up-to-date',
                      status: structuredClone(st),
                    },
                  },
                };
              }
              case 'git_create_pr':
                return {
                  kind: 'git_create_pr_result',
                  payload: {
                    result: {
                      created: true,
                      cliUsed: 'gh',
                      prUrl: 'https://github.com/org/cliora/pull/42',
                      fallbackWebUrl: null,
                      branch: 'feat/authz',
                      message: 'Created PR #42',
                    },
                  },
                };
              case 'prompts_list':
                return {
                  kind: 'prompts_list',
                  payload: {
                    items: [
                      {
                        id: 'tpl-sec',
                        title: 'Deploy with Secret Placeholder',
                        preview: 'Deploy using {{cliora-secret:uuid-prod-1}}',
                        tags: ['deploy'],
                        favorite: true,
                        updated_at: 1765600000,
                        has_secret_refs: true,
                      },
                    ],
                    total: 1,
                  },
                };
              case 'prompts_get':
                return {
                  kind: 'prompts_get',
                  payload: {
                    id: params.id,
                    title: 'Deploy with Secret Placeholder',
                    body: 'Run deploy with token {{cliora-secret:uuid-prod-1}} safely.',
                    tags: ['deploy'],
                    updated_at: 1765600000,
                    has_secret_refs: true,
                  },
                };
              case 'worktree_base_preview':
                return {
                  kind: 'worktree_base_preview',
                  payload: {
                    preview: {
                      available: true,
                      resolvedRef: 'main',
                      resolvedCommit: '08cb34a',
                      proposedBranch: 'feat/mobile-wt-1',
                      reason: null,
                    },
                  },
                };
              case 'overview_usage_report': {
                const is30 = params.days === 30;
                const totals = is30
                  ? { total: 1250000, input: 800000, output: 450000, requests: 120, sessions: 25, cost: 12.3 }
                  : { total: 480000, input: 320000, output: 160000, requests: 42, sessions: 9, cost: 4.85 };
                return {
                  kind: 'overview_usage_report',
                  payload: {
                    synced_at: 1765600250,
                    report: {
                      currency: 'USD',
                      totals,
                      byTool: [{ key: 'claude', label: 'Claude Code', totals }],
                      byModel: [],
                    },
                  },
                };
              }
              case 'overview_refresh_quota':
                return {
                  kind: 'overview_quota',
                  payload: {
                    synced_at: 1765600260,
                    items: [
                      {
                        name: 'Claude Code',
                        toolId: 'claude',
                        supported: true,
                        status: 'ok',
                        cache: {
                          provider: 'claude',
                          success: { result: { metrics: [{ label: 'Session', used: 20, total: 100, remaining: 80, unit: { kind: 'percent' } }] } },
                        },
                      },
                      {
                        name: 'Codex CLI',
                        toolId: 'codex',
                        supported: false,
                        status: 'unsupported',
                        reason: 'Provider does not expose quota',
                      },
                      {
                        name: 'Gemini CLI',
                        toolId: 'gemini',
                        supported: true,
                        status: 'ok',
                        cache: {
                          provider: 'gemini',
                          success: { result: { metrics: [{ label: 'Daily', used: 5, total: 50, remaining: 45, unit: { kind: 'percent' } }] } },
                        },
                      },
                    ],
                  },
                };
              case 'overview_history_list':
                return {
                  kind: 'overview_history_list',
                  payload: {
                    items: [
                      {
                        id: 'hist-1',
                        toolId: 'claude',
                        nativeId: 'nat-hist-1',
                        title: 'Authz Migration Session',
                        cwd: '/srv/project/cliora',
                        updatedAt: 1765600150,
                        messageCount: 8,
                      },
                    ],
                    total: 1,
                    failures: [],
                  },
                };
              case 'overview_history_detail':
                return {
                  kind: 'overview_history_detail',
                  payload: {
                    detail: {
                      id: params.session_id,
                      toolId: 'claude',
                      title: 'Authz Migration Session',
                      messages: [
                        { id: 'hm-1', role: 'user', text: 'Audit authz routes' },
                        { id: 'hm-2', role: 'assistant', text: 'Completed audit cleanly.' },
                      ],
                    },
                  },
                };
              case 'web_push_status':
                if (opts.webPushStatusDelayMs && opts.webPushStatusDelayMs > 0) {
                  await new Promise((r) => setTimeout(r, opts.webPushStatusDelayMs));
                }
                return {
                  kind: 'web_push_status',
                  payload: opts.webPushStatus ?? {
                    enabled: true,
                    supported: true,
                    vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
                    subscribed: false,
                    subscription_count: 0,
                    relay_push_available: true,
                  },
                };
              case 'notify_channels_status':
                return {
                  kind: 'notify_channels_status',
                  payload: opts.notifyChannels ?? {
                    always_external: false,
                    channels: [],
                  },
                };
              case 'notify_channel_test':
                return {
                  kind: 'notify_channel_test',
                  payload: { ok: true, status_code: 200, error: null },
                };
              case 'pty_set_width_mode':
              case 'pty_resize':
                return {
                  kind: 'pty_grid',
                  payload: {
                    session_id: params.session_id,
                    cols: params.cols ?? 48,
                    rows: params.rows ?? 24,
                    owner: params.take_control === false ? { kind: 'desktop' } : { kind: 'this_mobile' },
                  },
                };
              case 'pty_close':
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              case 'acp_rename_session':
                acpMain.customTitle = params.title;
                acpMain.seq += 1;
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              case 'acp_compact':
              case 'acp_set_archived':
              case 'acp_close':
              case 'acp_set_mode':
              case 'acp_set_config':
              case 'set_focus_session':
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              case 'acp_set_permission_profile':
                acpMain.permissionProfile = params.profile;
                acpMain.seq += 1;
                return {
                  kind: 'acp_permission_profile',
                  payload: { session_id: params.session_id, profile: params.profile, locked: false },
                };
              case 'launch_catalog':
                return {
                  kind: 'launch_catalog',
                  payload: {
                    generated_at: 1765600000,
                    projects: [
                      {
                        id: 'proj-cliora',
                        name: 'Cliora',
                        path: '/srv/project/cliora',
                        available: true,
                        preferredTool: 'claude',
                        lastOpened: 1765600000,
                        modelOverrides: {},
                        selectedProfiles: {},
                        appliedProfiles: {},
                        reapplyProfiles: {},
                        worktrees: opts.includeRemoteAndWorktree
                          ? [{ path: '/srv/project/cliora', branch: 'main', isMain: true }]
                          : undefined,
                      },
                    ],
                    workspaces: [],
                    presets: opts.includeRemoteAndWorktree
                      ? [{ id: 'preset-fast', name: 'Fast Review', toolId: 'claude', initialSettings: [] }]
                      : [],
                    adapters: win.__MOBILE_TEST__.launchTools,
                    remote_targets: opts.includeRemoteAndWorktree
                      ? [
                          {
                            id: 'ssh-prod-box',
                            name: 'Prod Build SSH',
                            host: '10.0.0.5',
                            enabled: true,
                            projects: [
                              {
                                id: 'rproj-1',
                                name: 'Remote API',
                                path: '/opt/remote-api',
                                remoteProjectKey: 'ssh-prod-box:/opt/remote-api',
                              },
                            ],
                          },
                        ]
                      : [],
                    home_directory: '/srv/project',
                  },
                };
              case 'list_directories': {
                const parent = params.path === '~' ? '/srv/project' : params.path;
                if (parent === '/denied') throw { code: 'invalid_request', message: 'Access denied' };
                const items = parent === '/srv/project' ? ['/srv/project/Other']
                  : parent === 'D:\\' ? ['D:\\My Projects'] : [];
                return {
                  kind: 'directories',
                  payload: { parent, items, truncated: false, is_git_repo: false, drives: ['D:\\'] },
                };
              }
              case 'pty_replay':
                return { kind: 'pty_replay', payload: {
                  session_id: params.session_id, data_base64: btoa('ready> '), start_offset: 0,
                  end_offset: 7, cols: 80, rows: 24, truncated: false, owner: { kind: 'desktop' },
                } };
              case 'launch_session':
                if (win.__MOBILE_TEST__.failAcp && params.request.interaction === 'acp') {
                  throw { code: 'invalid_request', message: 'Bridge unavailable', retryable: false };
                }
                checkUploads(params.request.initial_attachments);
                if (params.request.initial_attachments?.some((item: any) => item.type === 'uploaded' && uploads.get(item.upload_id)!.sent)) {
                  throw refuse('conflict', 'attachment_already_sent: used by another conversation');
                }
                markSent(params.request.initial_attachments);
                return {
                  kind: 'launch_result',
                  payload: {
                    result: {
                      sessionId: params.request.interaction === 'terminal' ? 'pty-hidden' : 'acp-main',
                      interaction: params.request.interaction,
                    },
                  },
                };
              case 'workspace_list_tree': {
                const rel = String(params.relative_path || '').replace(/^\/+|\/+$/g, '');
                const showHidden = Boolean(params.show_hidden);
                const query = String(params.query || '').trim().toLowerCase();
                const allRoot = [
                  { name: 'src', path: 'src', kind: 'dir', sizeBytes: null, hasChildren: true },
                  { name: 'README.md', path: 'README.md', kind: 'file', sizeBytes: 1280, hasChildren: false },
                  { name: 'Cargo.toml', path: 'Cargo.toml', kind: 'file', sizeBytes: 640, hasChildren: false },
                  { name: '.env.example', path: '.env.example', kind: 'file', sizeBytes: 120, hasChildren: false },
                ];
                const allSrc = [
                  { name: 'authz.rs', path: 'src/authz.rs', kind: 'file', sizeBytes: 2048, hasChildren: false },
                  { name: 'main.rs', path: 'src/main.rs', kind: 'file', sizeBytes: 820, hasChildren: false },
                  { name: 'logo.png', path: 'src/logo.png', kind: 'file', sizeBytes: 18432, hasChildren: false },
                ];
                const isHidden = (e: { name: string }) => e.name.startsWith('.');
                let entries = rel === 'src' ? allSrc : allRoot;
                if (!showHidden) entries = entries.filter((e) => !isHidden(e));
                if (query) {
                  entries = [...allRoot, ...allSrc]
                    .filter((e) => (showHidden || !isHidden(e)) && (e.name.toLowerCase().includes(query) || e.path.toLowerCase().includes(query)));
                }
                return {
                  kind: 'workspace_tree',
                  payload: {
                    tree: {
                      root: '/srv/project/cliora',
                      relativePath: rel,
                      entries,
                      truncated: false,
                      showHidden,
                    },
                  },
                };
              }
              case 'workspace_read_file': {
                const filePath = String(params.relative_path || '');
                if (filePath.endsWith('.png')) {
                  return {
                    kind: 'workspace_file',
                    payload: {
                      file: {
                        path: filePath,
                        status: 'binary',
                        content: null,
                        sizeBytes: 18432,
                        truncated: false,
                        reason: 'binary',
                      },
                    },
                  };
                }
                const sourceLines = filePath === 'README.md'
                  ? ['# Cliora', '', 'End-to-end encrypted mobile companion.']
                  : [
                      'pub struct AuthPolicy {',
                      '    pub allow_remote: bool,',
                      '}',
                      '',
                      'pub fn check_policy(policy: &AuthPolicy) -> bool {',
                      '    policy.allow_remote',
                      '}',
                    ];
                const startLine = Math.max(1, Number(params.start_line || 1));
                const maxLines = Math.max(1, Number(params.max_lines || 400));
                const slice = sourceLines.slice(startLine - 1, startLine - 1 + maxLines);
                const endLine = startLine + slice.length - 1;
                return {
                  kind: 'workspace_file',
                  payload: {
                    file: {
                      path: filePath,
                      status: 'ok',
                      content: slice.join('\n'),
                      sizeBytes: sourceLines.join('\n').length,
                      totalLines: sourceLines.length,
                      startLine,
                      endLine,
                      truncated: endLine < sourceLines.length,
                      language: filePath.endsWith('.rs') ? 'rust' : filePath.endsWith('.md') ? 'markdown' : null,
                    },
                  },
                };
              }
              case 'acp_fork_session': {
                const forkedId = `acp-fork-${forkedSnapshots.size + 1}`;
                const forked = structuredClone(acpMain);
                forked.id = forkedId;
                forked.pending = [];
                forked.state = 'ready';
                forked.seq = 1;
                forked.info = { ...forked.info, title: `Fork · ${acpMain.info?.title || 'Session'}` };
                forked.timeline = forked.timeline.filter((item: any) => !item.permission);
                forkedSnapshots.set(forkedId, forked);
                extraSessions.unshift({
                  id: forkedId,
                  tool_id: forked.toolId,
                  project_id: forked.projectId,
                  directory: forked.directory,
                  state: 'ready',
                  title: forked.info.title,
                  custom_title: null,
                  archived: false,
                  pending_count: 0,
                  timeline_count: forked.timeline.length,
                  last_message_preview: null,
                  seq: 1,
                  updated_at: 1765600200,
                  has_ssh_owner: false,
                  end_reason: '',
                  permission_profile: 'manual',
                  permission_profile_locked: false,
                });
                return { kind: 'acp_snapshot', payload: { session: forked } };
              }
              case 'acp_kill_terminal': {
                const term = (acpMain.terminals || []).find((t: any) => t.terminalId === params.terminal_id);
                if (term) {
                  term.released = true;
                  term.exit = { exitCode: 137, signal: 'SIGKILL' };
                }
                acpMain.seq += 1;
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_cancel_work_item': {
                for (const item of acpMain.timeline) {
                  if (item.kind === 'tool' && (item.callId === params.item_id || item.id === params.item_id)) {
                    item.status = 'cancelled';
                  }
                  if (item.kind === 'subagent' && (item.sessionId === params.item_id || item.id === params.item_id)) {
                    item.state = 'cancelled';
                  }
                }
                acpMain.seq += 1;
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'web_push_subscribe':
                pushSubscribed.add(args.hostId ?? activeHostId ?? hostA.hostId);
                return {
                  kind: 'web_push_status',
                  payload: {
                    enabled: true,
                    supported: true,
                    vapid_public_key: opts.webPushStatus?.vapid_public_key
                      ?? 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
                    subscribed: true,
                    subscription_count: 1,
                    relay_push_available: true,
                  },
                };
              case 'web_push_set_preferences': {
                const target = args.hostId ?? activeHostId ?? hostA.hostId;
                if (!opts.webPushStatus?.subscribed && !pushSubscribed.has(target)) {
                  throw refuse('invalid_request', '此设备尚未开启后台推送，无法保存推送偏好');
                }
                const muted = params.preferences.muted_sessions.map((id: string) => id.trim()).filter(Boolean);
                const preferences = { ...params.preferences, muted_sessions: [...new Set(muted)].slice(-200) };
                pushPreferences.set(target, preferences);
                return { kind: 'web_push_preferences', payload: structuredClone(preferences) };
              }
              case 'web_push_unsubscribe':
                pushSubscribed.delete(args.hostId ?? activeHostId ?? hostA.hostId);
                pushPreferences.delete(args.hostId ?? activeHostId ?? hostA.hostId);
                return { kind: 'web_push_status', payload: {
                  enabled: true, supported: true, vapid_public_key: opts.webPushStatus?.vapid_public_key ?? null,
                  subscribed: false, subscription_count: 0, relay_push_available: true,
                } };
              case 'attention_list': {
                const targetHid = args.hostId ?? activeHostId ?? hostA.hostId;
                if (targetHid === hostB.hostId && hostBPendingOpen) {
                  return {
                    kind: 'attention_list',
                    payload: {
                      items: [{
                        item_id: 'attn-hostb-1',
                        kind: 'approval',
                        session_id: 'acp-hostb-1',
                        session_kind: 'acp',
                        host_label: 'local',
                        target_id: null,
                        title: 'Release Pipeline Check',
                        project_name: 'macmini-ci',
                        tool_id: 'codex',
                        summary: 'cargo clippy --all-targets',
                        pending_count: 1,
                        expires_at: null,
                        updated_at: 1765600120,
                      }],
                      secret_notices: [],
                    },
                  };
                }
                return { kind: 'attention_list', payload: { items: [], secret_notices: [] } };
              }
              default:
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
            }
          }
          default:
            return null;
        }
      },
    };
    if (opts.nativeScannerUnavailable) Object.defineProperty(window, 'createImageBitmap', { value: undefined });
    if (opts.webHostId) {
      activeHostId = opts.webHostId;
      // Reuse only desktop RPC fixtures. The browser runs the real PWA transport.
      win.__MOBILE_TEST__.reply = async (request: any) => {
        if (request.method === 'subscribe') return { status: 'ok', data: {
          kind: 'subscribed', payload: { acp_catchups: [], pty_replays: [], attention: [], secret_notices: [] },
        } };
        try {
          const data = await bridge.invoke('mobile_send_rpc', { request, hostId: opts.webHostId });
          return { status: 'ok', data };
        } catch (error) {
          return { status: 'err', error };
        }
      };
      return win.__MOBILE_TEST__;
    }
    win.__CLIORA_MOBILE_BRIDGE__ = bridge;
}
