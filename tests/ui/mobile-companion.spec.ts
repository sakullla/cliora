import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_DIST_DIR =
  process.env.CLIORA_MOBILE_DIST_DIR || path.resolve(__dirname, '../../mobile-app/dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

let server: http.Server;
let baseUrl = '';

test.use({
  viewport: { width: 390, height: 844 },
  locale: 'zh-CN',
});

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(MOBILE_DIST_DIR, 'index.html'))) {
    throw new Error(
      `mobile-app/dist/index.html not found at ${MOBILE_DIST_DIR}. Run 'npm --prefix mobile-app run build' first.`,
    );
  }

  server = http.createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0];
    const relPath = rawUrl === '/' ? 'index.html' : rawUrl.replace(/^\/+/, '');
    const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = path.join(MOBILE_DIST_DIR, safePath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(MOBILE_DIST_DIR, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mobile preview server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const m = await page.evaluate(() => ({
    w: window.innerWidth,
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(m.doc, `doc overflow (${label})`).toBeLessThanOrEqual(m.w);
  expect(m.body, `body overflow (${label})`).toBeLessThanOrEqual(m.w);
}

type HarnessOptions = {
  paired?: boolean;
  permission?: 'control' | 'readonly';
  allowPersistentRules?: boolean;
  initialOffline?: boolean;
  initialReason?: string | null;
  includeSecretNotice?: boolean;
  sessionState?: 'ready' | 'running' | 'waiting_permission' | 'closed';
  pendingMode?: 'permissions' | 'question' | 'access' | 'elicitation' | 'none';
  worktreeDiffError?: boolean;
  emptyWorktreeDiff?: boolean;
  mockVisualViewport?: boolean;
};

async function installBridge(page: Page, options: HarnessOptions = {}) {
  await page.addInitScript((opts: HarnessOptions) => {
    const win = window as unknown as Record<string, any>;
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
      permission: 'readonly',
      allowPersistentRules: false,
      endpoints: [{ kind: 'tailscale', url: 'ws://100.88.1.5:37219/ws', priority: 1 }],
      relayRoomId: null,
      hasRelayToken: false,
      pairedAt: 1765550000,
      lastConnectedAt: 1765599000,
      lastTransport: 'tailscale',
      enabled: true,
    };

    const hosts: any[] = opts.paired === false ? [] : [hostA, hostB];
    let activeHostId: string | null = opts.paired === false ? null : hostA.hostId;
    const startsOffline = Boolean(opts.initialOffline || opts.initialReason);

    const statusA: any = {
      hostId: hostA.hostId,
      hostName: hostA.hostName,
      state: startsOffline ? 'host_offline' : 'connected',
      activeTransport: startsOffline ? null : 'lan',
      activeEndpoint: startsOffline ? null : 'ws://192.168.1.20:37219/ws',
      permission: hostA.permission,
      allowPersistentRules: hostA.allowPersistentRules,
      sessionBindingId: 'bind-1',
      reason: opts.initialReason ?? (startsOffline ? 'desktop_sleeping' : null),
      attemptCount: 0,
      lastConnectedAt: 1765600000,
      routeAttempts: [],
    };
    const statusB: any = {
      hostId: hostB.hostId,
      hostName: hostB.hostName,
      state: 'connected',
      activeTransport: 'tailscale',
      activeEndpoint: hostB.endpoints[0].url,
      permission: hostB.permission,
      allowPersistentRules: false,
      sessionBindingId: 'bind-2',
      reason: null,
      attemptCount: 0,
      lastConnectedAt: 1765599000,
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

    const pendingIds: string[] = [];
    if (pendingMode === 'permissions') {
      pendingIds.push('req-perm-1', 'req-perm-2');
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
      toolId: 'claude',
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
      terminals: [],
      omittedTerminalIds: [],
      queue: { items: [], paused: false, error: '' },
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
      media: [],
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
              tool_id: 'claude',
              summary: 'cargo test --lib',
              pending_count: pendingIds.length,
              expires_at: null,
              updated_at: 1765600100,
            },
          ]
        : [];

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

    win.__MOBILE_TEST__ = {
      getRpcLog: () => [...rpcLog],
      emitEvent: (ev: any) => {
        for (const fn of listeners) fn(ev);
      },
    };

    win.__CLIORA_MOBILE_BRIDGE__ = {
      canRedeemSameOriginShortCode: true,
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
      subscribeLocalNotificationActions: () => () => {},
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
          case 'mobile_native_capabilities':
            return {
              platform: 'web',
              nativeNotifications: false,
              cameraQrScanner: false,
              photoPicker: true,
              lanDiscovery: false,
            };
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
              issuedAt: 1765600000,
              expiresAt: 1765600300,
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

            switch (method) {
              case 'workbench_summary':
                return {
                  kind: 'workbench_summary',
                  payload: {
                    host_id: activeHostId ?? hostA.hostId,
                    host_name: hostA.hostName,
                    generated_at: 1765600000,
                    attention: attentionItems,
                    secret_notices: secretNotices,
                    acp_sessions: [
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
                    ],
                    pty_sessions: [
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
              case 'acp_get_snapshot':
                return {
                  kind: 'acp_snapshot',
                  payload: {
                    session: structuredClone(acpMain),
                    has_more_history: false,
                    oldest_seq: 1,
                    total_items: acpMain.timeline.length,
                  },
                };
              case 'acp_respond_permission': {
                acpMain.pending = acpMain.pending.filter((id: string) => id !== params.request_id);
                acpMain.seq += 1;
                if (acpMain.pending.length === 0) acpMain.state = 'ready';
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_respond_batch_permission': {
                const ids = new Set((params.decisions ?? []).map((d: any) => d.request_id));
                acpMain.pending = acpMain.pending.filter((id: string) => !ids.has(id));
                acpMain.seq += 1;
                if (acpMain.pending.length === 0) acpMain.state = 'ready';
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_respond_access':
              case 'acp_respond_elicitation': {
                acpMain.pending = acpMain.pending.filter((id: string) => id !== params.request_id);
                acpMain.seq += 1;
                if (acpMain.pending.length === 0) acpMain.state = 'ready';
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_send_prompt': {
                acpMain.seq += 1;
                acpMain.timeline.push({
                  kind: 'message',
                  id: `u-${acpMain.seq}`,
                  role: 'user',
                  text: params.text,
                  truncated: false,
                  turnId: 'turn-2',
                  subagent: null,
                });
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
              }
              case 'acp_queue_add': {
                acpMain.seq += 1;
                acpMain.queue.items.push({ id: `q-${acpMain.seq}`, text: params.text });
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
                  throw { code: 'internal_error', message: 'git diff failed', retryable: true };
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
                    review_diff: null,
                  },
                };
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
                      },
                    ],
                    workspaces: [],
                    presets: [],
                    adapters: [
                      {
                        id: 'claude',
                        name: 'Claude Code',
                        installed: true,
                        acpSupported: true,
                      },
                    ],
                    remote_targets: [],
                    home_directory: '/srv/project',
                  },
                };
              case 'launch_session':
                return {
                  kind: 'launch_result',
                  payload: {
                    result: {
                      sessionId: 'acp-main',
                      interaction: 'acp',
                    },
                  },
                };
              case 'attention_list':
                return { kind: 'attention_list', payload: { items: [], secret_notices: [] } };
              default:
                return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
            }
          }
          default:
            return null;
        }
      },
    };
  }, options);
}

test('2-level Home IA: Host Switcher pill, Settings gear, Pending Approvals strip, Prompt Secrets redline, zero bottom tabs & zero PTY', async ({
  page,
}) => {
  await installBridge(page, { includeSecretNotice: true });
  await page.goto(baseUrl);

  await expect(page.getByTestId('home-screen')).toBeVisible();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page.getByTestId('home-settings-btn')).toBeVisible();
  await expect(page.getByTestId('home-new-chat-fab')).toBeVisible();

  // No bottom 3-tab bar, no PTY terminal rows
  await expect(page.locator('nav[role="tablist"]')).toHaveCount(0);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-pty-hidden')).toHaveCount(0);

  // Pinned Pending Approvals strip + read-only Prompt Secrets notice (zero approve buttons!)
  const strip = page.getByTestId('pending-approvals-strip');
  await expect(strip).toBeVisible();
  const secretCard = page.getByTestId('secret-readonly-notice');
  await expect(secretCard).toBeVisible();
  await expect(secretCard).toContainText('PROD_API_KEY');
  await expect(secretCard.locator('button')).toHaveCount(0);

  await assertNoHorizontalOverflow(page, 'home-390');
});

test('Unpaired onboarding -> 1-step PairingSheet (URI preview & 8-char short code)', async ({
  page,
}) => {
  await installBridge(page, { paired: false });
  await page.goto(baseUrl);

  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();
  await page.getByTestId('home-pair-desktop-btn').click();
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();

  // Paste pairing URI -> live host preview appears
  await page.getByTestId('pair-uri-input').fill('cliora-pair://v2/sample-ticket');
  await expect(page.getByTestId('pair-preview-card')).toContainText('Workstation-New');

  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('pairing-sheet')).toBeHidden();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Workstation-New');
});

test('Offline host shows ONLY subtle inline retry pill (no giant banner) and reconnects on tap', async ({
  page,
}) => {
  await installBridge(page, { initialOffline: true, pendingMode: 'none' });
  await page.goto(baseUrl);

  await expect(page.getByTestId('inline-retry-btn')).toBeVisible();
  await page.getByTestId('inline-retry-btn').click();
  await expect(page.getByTestId('inline-retry-btn')).toBeHidden();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
});

test('Chat timeline: default-collapsed 1-line process capsule, inline expand, step detail, and one-tap approval dock', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'permissions', includeSecretNotice: true });
  await page.goto(baseUrl);

  await page.getByTestId('pending-item-attn-1').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await expect(page.getByTestId('chat-title')).toContainText('Authz Refactor');

  // Process capsule starts collapsed as 1 quiet line
  const toggle = page.locator('[data-testid^="process-toggle-"]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Tap an expanded step -> opens Step Detail sheet
  await page.getByTestId('process-step-tool-read-1').click();
  await expect(page.getByTestId('step-detail-sheet')).toBeVisible();
  await expect(page.getByTestId('step-detail-sheet')).toContainText('check_policy');
  await page.getByTestId('step-detail-sheet-close').click();

  // Prompt Secrets notice inside Chat stays strictly read-only (zero buttons)
  const chatSecret = page.getByTestId('chat-secret-readonly-notice');
  await expect(chatSecret).toBeVisible();
  await expect(chatSecret.locator('button')).toHaveCount(0);

  // One-tap batch & single approval directly in bottom dock
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  await expect(page.getByTestId('approve-once-req-perm-1')).toBeVisible();
  await expect(page.getByTestId('approve-all-batch-btn')).toBeVisible();
  await page.getByTestId('approve-all-batch-btn').click();
  await expect(page.getByTestId('approval-dock-card')).toBeHidden();

  await assertNoHorizontalOverflow(page, 'chat-390');
});

test('One-tap AskUserQuestion directly in ApprovalDock and Read-only mode guard', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'question', permission: 'control' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  await page.getByTestId('ask-opt-req-q-1-opt-unit').click();
  await page.getByTestId('ask-user-submit-btn').click();
  await expect(page.getByTestId('approval-dock-card')).toBeHidden();

  // Verify read-only mode blocks approvals & sending
  await installBridge(page, { pendingMode: 'permissions', permission: 'readonly' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-readonly-strip')).toBeVisible();
  await expect(page.getByTestId('approval-readonly-note')).toBeVisible();
  await expect(page.getByTestId('approve-once-req-perm-1')).toHaveCount(0);
  await expect(page.getByTestId('chat-composer-input')).toBeDisabled();
});

test('Thumb-friendly Composer: clearly labeled Send/Stop/Steer, slash & mention overlays, and Model/Mode sheet', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  const input = page.getByTestId('chat-composer-input');
  await expect(page.getByTestId('composer-send-btn')).toContainText('发送');

  // Slash overlay
  await input.fill('/com');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await page.getByTestId('slash-cmd-compact').click();
  await expect(input).toHaveValue('/compact ');

  // @ file mention overlay
  await input.fill('Check @auth');
  await expect(page.getByTestId('mention-menu')).toBeVisible();
  await page.getByTestId('mention-file-src/authz.rs').click();
  await expect(input).toHaveValue(/src\/authz\.rs/);

  // Model/Mode sheet
  await page.getByTestId('composer-config-chip').click();
  await expect(page.getByTestId('composer-config-sheet')).toBeVisible();
  await page.getByTestId('config-opt-mode-plan').click();
  await expect(page.getByTestId('composer-config-sheet')).toBeHidden();

  // Send prompt
  await input.fill('Ship the clean mobile PWA');
  await page.getByTestId('composer-send-btn').click();
  await expect(input).toHaveValue('');

  // Running state shows clearly labeled Stop + Steer/Queue
  await installBridge(page, { pendingMode: 'none', sessionState: 'running' });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('composer-stop-btn')).toContainText('停止');
  await page.getByTestId('chat-composer-input').fill('Also check dark theme');
  await expect(page.getByTestId('composer-queue-btn')).toBeVisible();
  await expect(page.getByTestId('composer-steer-toggle')).toBeVisible();
});

test('Compact Session ··· Sheet (4 essential actions, zero nested sheets) & Portrait 2-Step Changes Viewer', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: false });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  // Open compact session menu
  await page.getByTestId('chat-menu-btn').click();
  const menu = page.getByTestId('session-menu-sheet');
  await expect(menu).toBeVisible();
  await expect(page.getByTestId('menu-action-rename')).toBeVisible();
  await expect(page.getByTestId('menu-action-compact')).toBeVisible();
  await expect(page.getByTestId('menu-permission-mode')).toBeVisible();
  await expect(page.getByTestId('menu-action-archive')).toBeVisible();
  await expect(page.getByTestId('menu-action-close')).toBeVisible();

  // High-risk upgrade to auto_yolo disabled when allowPersistentRules=false
  await expect(page.getByTestId('perm-mode-auto_yolo')).toBeDisabled();

  // Inline rename inside the same sheet (zero nested sheet!)
  await page.getByTestId('menu-action-rename').click();
  await page.getByTestId('session-rename-input').fill('Clean Mobile Chat');
  await page.getByTestId('session-rename-save-btn').click();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('chat-title')).toContainText('Clean Mobile Chat');

  // Portrait 2-Step Changes Viewer
  await expect(page.getByTestId('chat-changes-badge')).toContainText('1');
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await expect(page.getByTestId('changes-file-src/authz.rs')).toContainText('+4');

  // Step 2: Unified Diff
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();
  await expect(page.getByTestId('changes-diff-view')).toContainText('verify_signature');
  await assertNoHorizontalOverflow(page, 'changes-diff-390');

  // Step back -> Step 1 -> Chat
  await page.getByTestId('changes-diff-back-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await page.getByTestId('changes-back-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('Settings grouped list: Advanced Network route editor, Dark/Light theme, EN/ZH language, and New Chat launch', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);

  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();

  // Toggle Dark theme
  await page.getByTestId('settings-theme-dark').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  // Toggle English language
  await page.getByTestId('settings-lang-en').click();
  await expect(page.getByTestId('settings-screen')).toContainText('Settings');

  // Expand host -> Advanced Network tucked cleanly inside
  await page.getByTestId('settings-host-host-studio').locator('button').first().click();
  await page.getByTestId('settings-advanced-net-host-studio').click();
  await expect(page.getByTestId('advanced-network-editor')).toBeVisible();

  await assertNoHorizontalOverflow(page, 'settings-dark-390');

  // Back to Home -> Launch New Chat
  await page.getByTestId('settings-back-btn').click();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('Keyboard visualViewport anchoring & sticky-bottom scroll stability (no jump on process unfold)', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', mockVisualViewport: true });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  // Simulate virtual keyboard opening
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(520, 0));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'true');
  await expect(page.getByTestId('chat-composer')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'keyboard-open-390');

  // Close virtual keyboard
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(844, 0));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'false');

  // Scroll up -> unlocks sticky-bottom & shows jump pill; expanding process does NOT jump back to bottom
  const scroller = page.getByTestId('chat-scroll-container');
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.getByTestId('chat-jump-bottom-btn')).toBeVisible();
  const topBeforeExpand = await scroller.evaluate((el) => el.scrollTop);
  await page.locator('[data-testid^="process-toggle-"]').first().click();
  const topAfterExpand = await scroller.evaluate((el) => el.scrollTop);
  expect(topAfterExpand).toBe(topBeforeExpand);
});
