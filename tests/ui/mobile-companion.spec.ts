import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { WebIdentityKeyPair, WebPublicIdentity, type WebSessionCipher } from '../../mobile-app/src/lib/webEngine/crypto';
import { issuePairingTicket, signPairResponse } from '../../mobile-app/src/lib/webEngine/pairing';
import { WebServerHandshake } from '../../mobile-app/src/lib/webEngine/handshake';
import { encodeRelayFrame } from '../../mobile-app/src/lib/webEngine/relay';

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
  webHostId?: string;
  nativeScannerUnavailable?: boolean;
  emptyUntilRestored?: boolean;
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
  initialQueue?: Array<{ id: string; text: string }>;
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
};

async function installBridge(page: Page, options: HarnessOptions = {}) {
  await page.addInitScript(createHarness, options);
}

// Native tests install this in the page. Web tests run it in the test process
// so each desktop remains alive independently of navigation and page shutdown.
function createHarness(opts: HarnessOptions) {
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
                        metrics: [{ label: 'Session', used: 25, total: 100, remaining: 75, unit: { kind: 'percent' } }],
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
                      metrics: [{ label: 'Session', used: 30, total: 100, remaining: 70, unit: { kind: 'percent' } }],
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
                      metrics: [{ label: 'Session', used: 25, total: 100, remaining: 75, unit: { kind: 'percent' } }],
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
                    acp_sessions: opts.emptyUntilRestored && !win.desktopRestored ? [] : [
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
                acpMain.seq += 1;
                acpMain.queue.items.push({ id: `q-${acpMain.seq}`, text: params.text });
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
                          metrics: [{ label: 'Session', used: 20, total: 100, remaining: 80, unit: { kind: 'percent' } }],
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
                          metrics: [{ label: 'Daily', used: 5, total: 50, remaining: 45, unit: { kind: 'percent' } }],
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
                return {
                  kind: 'launch_result',
                  payload: {
                    result: {
                      sessionId: params.request.interaction === 'terminal' ? 'pty-hidden' : 'acp-main',
                      interaction: params.request.interaction,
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

async function registerDesktop(page: Page, name: string, updateSummary?: (summary: any) => void) {
  const host = WebIdentityKeyPair.generate();
  const hostId = host.publicIdentity().hostId();
  const desktop = createHarness({ webHostId: hostId });
  const url = baseUrl.replace('http:', 'ws:') + '/ws/' + name;
  const endpoints = [{ kind: 'lan' as const, url, priority: 0 }];
  const ticket = issuePairingTicket(host, name, endpoints);
  let device: WebPublicIdentity;
  await page.routeWebSocket(url, (socket) => {
    let handshake: WebServerHandshake;
    let cipher: WebSessionCipher | undefined;
    socket.onMessage(async (bytes) => {
      if (typeof bytes === 'string') throw new Error('Binary frame expected');
      if (!cipher) {
        const msg = JSON.parse(bytes.toString());
        if (msg.stage === 'pair_request') {
          if (device) throw new Error('Pairing ticket reused');
          device = WebPublicIdentity.fromB64(msg.device_pubkey_b64);
          const receipt = signPairResponse(host, msg.ticket_id, name, device,
            'control', endpoints, null, Math.floor(Date.now() / 1000));
          socket.send(Buffer.from(JSON.stringify({ stage: 'pair_response', ...receipt })));
        } else if (msg.stage === 'client_hello') {
          const hello = WebServerHandshake.respond(host, msg, device, 'control', false);
          handshake = hello.handshake;
          socket.send(Buffer.from(JSON.stringify({ stage: 'server_hello', ...hello.serverHello })));
        } else {
          cipher = handshake.verifyClientFinish(msg).cipher;
          let seq = 0;
          desktop.emitRemote = (event: unknown) => {
            socket.send(Buffer.from(cipher!.encryptJson({ type: 'event', seq: ++seq, event })));
          };
        }
        return;
      }
      const wire = cipher.decryptJson<{ type: string; id: string; request: unknown }>(bytes);
      if (wire.type !== 'request') return;
      const result = await desktop.reply(wire.request);
      if (result.data?.kind === 'workbench_summary') {
        const summary = result.data.payload;
        summary.host_id = hostId;
        summary.host_name = name;
        updateSummary?.(summary);
      }
      socket.send(Buffer.from(cipher.encryptJson({ type: 'response', id: wire.id, result })));
    });
  });
  return { hostId, desktop, link: baseUrl + '/#pair=' + Buffer.from(JSON.stringify(ticket)).toString('base64url') };
}

async function openPairedPwa(page: Page, updateSummary?: (summary: any) => void) {
  const { hostId, link, desktop } = await registerDesktop(page, 'Studio-Linux', updateSummary);
  await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
  await page.goto(link);
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page).toHaveURL(baseUrl + '/');
  return { hostId, desktop };
}

async function addMac(page: Page, updateSummary: (summary: any) => void) {
  const mac = await registerDesktop(page, 'Cliora-Macos', (summary) => {
    summary.acp_sessions[0].id = 'mac-session';
    summary.acp_sessions[0].title = 'Mac conversation';
    summary.attention = [];
    updateSummary(summary);
  });
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switcher-add-btn').click();
  await page.getByTestId('pair-uri-input').fill(mac.link);
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Cliora-Macos');
  return mac.hostId;
}

test('pairing a second desktop clears the first desktop’s archive filter', async ({ page }) => {
  const { hostId: firstId } = await openPairedPwa(page, (summary) => {
    summary.acp_sessions.push({ ...summary.acp_sessions[0], id: 'old', archived: true });
  });
  await page.getByTestId('home-filter-archived').click();
  await expect(page.getByTestId('conversation-row-old')).toBeVisible();
  await addMac(page, () => {});
  await expect(page.getByTestId('conversation-row-mac-session')).toBeVisible();
  await expect(page.getByTestId('conversation-row-old')).toHaveCount(0);
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-' + firstId).click();
  await expect(page.getByTestId('conversation-row-old')).toBeVisible();
  await page.getByTestId('home-filter-all').click();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await expect(page.getByTestId('conversation-row-mac-session')).toHaveCount(0);
});

test('a newly paired desktop recovers from an initially empty workbench and can refresh in place', async ({ page }) => {
  await openPairedPwa(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  let available = false;
  let title = 'Mac conversation';
  await addMac(page, (summary) => {
    if (!available) summary.acp_sessions = [];
    else summary.acp_sessions[0].title = title;
  });
  await expect(page.getByTestId('home-new-chat-fab')).toBeEnabled();
  await expect(page.getByTestId('conversation-row-acp-main')).toHaveCount(0);
  available = true;
  const row = page.getByTestId('conversation-row-mac-session');
  await expect(row).toContainText(title);
  title = 'Updated on Mac';
  await page.getByTestId('home-refresh-sessions').click();
  await expect(row).toContainText(title);
});

test('a second desktop returning the wrong host or a missing list shows retry, never an empty workbench', async ({ page }) => {
  await openPairedPwa(page);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  let mode = 'wrong-host';
  await addMac(page, (summary) => {
    if (mode === 'wrong-host') summary.host_id = 'another-desktop';
    if (mode === 'missing-list') delete summary.acp_sessions;
  });
  const retry = page.getByTestId('inline-retry-btn');
  await expect(retry).toContainText('同步失败');
  await expect(page.getByTestId('home-empty-sessions')).toHaveCount(0);
  await expect(page.getByTestId('conversation-list')).toHaveCount(0);
  mode = 'missing-list';
  await retry.click();
  await expect(retry).toBeVisible();
  await expect(page.getByTestId('home-empty-sessions')).toHaveCount(0);
  mode = 'ready';
  await retry.click();
  await expect(page.getByTestId('conversation-row-mac-session')).toBeVisible();
  await expect(retry).toHaveCount(0);
});

test('a delta for an unknown conversation refreshes only the current desktop summary', async ({ page }) => {
  await installBridge(page);
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await page.evaluate(() => {
    const win = window as any;
    const bridge = win.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      const response = await invoke(cmd, args);
      if (response?.kind === 'workbench_summary' && args.hostId === 'host-studio') {
        const sessions = response.payload.acp_sessions;
        sessions.push({ ...sessions[0], id: 'late-session' });
      }
      return response;
    };
    win.__MOBILE_TEST__.emitEvent({
      kind: 'remote_event', payload: { host_id: 'host-studio', seq: 3,
        event: { event: 'acp_event', data: { session_id: 'late-session', seq: 2,
          payload: { sessionId: 'late-session', seq: 2, update: 'status', status: { state: 'ready' } },
        } },
      },
    });
  });
  await expect(page.getByTestId('conversation-row-late-session')).toBeVisible();
});

test('home refreshes an empty list on a desktop activity signal even without focused session events', async ({ page }) => {
  await installBridge(page, { emptyUntilRestored: true, pendingMode: 'none' });
  await page.clock.install();
  await page.goto(baseUrl);
  await expect(page.getByTestId('home-empty-sessions')).toBeVisible();
  // Desktop restoration finishes after the bounded startup rechecks.
  await page.clock.runFor(5000);
  await page.evaluate(() => {
    const win = window as any;
    win.desktopRestored = true;
    win.__MOBILE_TEST__.emitEvent({
      kind: 'remote_event', payload: { host_id: 'host-studio', seq: 4,
        event: { event: 'attention_updated', data: { items: [], secret_notices: [] } },
      },
    });
  });
  await page.clock.runFor(500);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
});

test('reopening a paired standalone PWA reconnects without the launch fragment or a new ticket', async ({ page }) => {
  const { desktop } = await openPairedPwa(page);
  const conversation = page.getByTestId('conversation-row-acp-main');
  await expect(conversation).toBeVisible();
  const summaryCount = () => desktop.getRpcLog().filter((entry: any) => entry.method === 'workbench_summary').length;
  const previous = summaryCount();
  await page.reload();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(conversation).toBeVisible();
  await expect(page.getByTestId('pairing-sheet')).toHaveCount(0);
  await expect.poll(summaryCount).toBeGreaterThan(previous);
});

for (const runtime of ['native', 'PWA']) {
  test(`${runtime} asks for OS notification permission only on tap`, async ({ page }) => {
    await installBridge(page);
    await page.addInitScript((native) => {
      const win = window as any;
      win.permissionRequests = 0;
      const grant = () => {
        win.permissionRequests++;
        return Promise.resolve('granted');
      };
      if (native) {
        win.__TAURI_INTERNALS__ = { invoke(cmd: string) {
          if (cmd === 'plugin:notification|is_permission_granted') return Promise.resolve(null);
          if (cmd === 'plugin:notification|request_permission') return grant();
          throw new Error(cmd);
        } };
      } else {
        win.Notification = { permission: 'default', requestPermission: grant };
      }
    }, runtime === 'native');
    await page.goto(baseUrl);
    await page.getByTestId('home-settings-btn').click();
    const button = page.getByTestId('settings-notification-permission');
    await expect(button).toBeVisible();
    expect(await page.evaluate(() => (window as any).permissionRequests)).toBe(0);
    await button.click();
    await expect(button).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).permissionRequests)).toBe(1);
  });
}

test('notification settings reach the native dispatcher per host and survive a restart', async ({ page }) => {
  await installBridge(page);
  await page.goto(baseUrl);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-notif-completed').click();
  const muted = () => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.mutedByHost);
  const expected = { 'host-studio': ['completed'], 'host-macmini': [] };
  await expect.poll(muted).toEqual(expected);
  await page.reload();
  await expect.poll(muted).toEqual(expected);
});

for (const runtime of ['native bridge', 'standalone PWA'] as const) {
  test.describe(runtime, () => {
    let hostId: string;
    let desktop: ReturnType<typeof createHarness>;
    test.beforeEach(async ({ page }) => {
      if (runtime === 'standalone PWA') {
        ({ hostId, desktop } = await openPairedPwa(page));
      } else {
        hostId = 'host-studio';
        await installBridge(page);
        await page.goto(baseUrl);
      }
    });

    const emit = async (page: Page, event: unknown) => {
      if (desktop) desktop.emitRemote(event);
      else await page.evaluate(({ hostId, event }) => (window as any).__MOBILE_TEST__.emitEvent({
        kind: 'remote_event', payload: { host_id: hostId, seq: 1, event },
      }), { hostId, event });
    };

    test('terminal launch filters tools, obeys desktop policy, replays and writes to the selected host', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      const yolo = page.getByTestId('new-chat-yolo');
      await expect(yolo).toBeDisabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await yolo.click();
      await page.getByTestId('new-chat-mode-terminal').click();
      await expect(page.locator('[data-testid^="new-chat-tool-"]')).toHaveText(['Terminal', 'Claude Code']);
      await expect(yolo).toBeDisabled();
      await page.getByTestId('new-chat-tool-terminal').click();
      await expect(yolo).toHaveAttribute('aria-pressed', 'false');
      await yolo.click();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: false } });
      await expect(yolo).toBeDisabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await expect(yolo).toHaveAttribute('aria-pressed', 'false');
      await yolo.click();
      await page.getByTestId('new-chat-submit-btn').click();
      const input = page.getByTestId('terminal-input');
      await expect(input).toBeEnabled();
      const rows = page.locator('.xterm-rows');
      await expect(rows).toContainText('ready>');
      await emit(page, { event: 'pty_output', data: {
        session_id: 'pty-hidden', offset: 5, data_base64: btoa('> live'),
      } });
      await expect(rows).toContainText('ready> live');
      await emit(page, { event: 'pty_output', data: {
        session_id: 'pty-hidden', offset: 50, data_base64: btoa('gap'),
      } });
      await expect(rows).not.toContainText('live');
      await expect(rows).toContainText('ready>');
      await expect(rows).not.toContainText('gap');
      await input.fill('你好');
      await page.getByTestId('terminal-send').click();
      await expect(input).toHaveValue('');
      await assertNoHorizontalOverflow(page, 'terminal');
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId, params: { request: expect.objectContaining({ interaction: 'terminal', mode: 'yolo', tool_id: 'terminal' }) },
      })]);
      expect(calls.filter((c: any) => c.method === 'pty_write_input')).toEqual([{
        hostId, method: 'pty_write_input', params: { session_id: 'pty-hidden', data_base64: Buffer.from('你好\r').toString('base64') },
      }]);
      await page.getByTestId('terminal-back').click();
      await page.getByTestId('terminal-row-pty-hidden').click();
      await expect(input).toBeEnabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'readonly', allow_persistent_rules: false } });
      await expect(input).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Ctrl+C' })).toBeDisabled();
      await emit(page, { event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } });
      await expect(page.getByTestId('terminal-screen')).toContainText('进程已退出');
    });

    test('ACP client approval can be enabled independently of terminal flags', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await page.getByTestId('new-chat-yolo').click();
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('new-chat-sheet')).toBeHidden();
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId, params: { request: expect.objectContaining({ interaction: 'acp', mode: 'yolo', tool_id: 'claude' }) },
      })]);
    });

    test('ACP failure allows an explicit terminal switch with the same prompt and tool', async ({ page }) => {
      if (desktop) desktop.failAcp = true;
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.failAcp = true; });
      await page.getByTestId('home-new-chat-fab').click();
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await page.getByTestId('new-chat-submit-btn').click();
      await page.getByText('一键切为 PTY 终端').click();
      await expect(page.getByTestId('new-chat-tool-claude')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
      await expect(page.getByTestId('new-chat-submit-btn')).toHaveText('启动终端');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('terminal-input')).toBeEnabled();
    });

    test('new chat refreshes the enabled tools and never retains a disabled selection', async ({ page }) => {
      const open = page.getByTestId('home-new-chat-fab');
      const sheet = page.getByTestId('new-chat-sheet');
      await open.click();
      await expect(sheet.locator('[data-testid^="new-chat-tool-"]')).toHaveText(['Claude Code', 'Test Agent']);
      await page.getByTestId('new-chat-tool-custom-test').click();
      await page.getByTestId('new-chat-sheet-close').click();
      if (desktop) desktop.launchTools.pop();
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools.pop(); });
      await open.click();
      await expect(page.getByTestId('new-chat-tool-claude')).toHaveAttribute('aria-pressed', 'true');
      await expect(sheet.locator('[data-testid^="new-chat-tool-"]')).toHaveCount(1);
      await page.getByTestId('new-chat-sheet-close').click();
      if (desktop) desktop.launchTools = [];
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools = []; });
      await open.click();
      await expect(sheet).toContainText('暂无可用工具');
      await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
    });

    test('new chat browses folders on the selected desktop and launches in the confirmed directory', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      const sheet = page.getByTestId('new-chat-sheet');
      const click = (name: string) => sheet.getByRole('button', { name, exact: true }).click();
      const path = page.getByTestId('new-chat-custom-path');
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await click('自定义目录路径');
      await path.fill('/denied');
      await click('选择文件夹');
      await expect(sheet.getByRole('alert')).toContainText('Access denied');
      await expect(sheet.getByText('选择此目录')).toBeDisabled();
      await click('取消');
      await expect(path).toHaveValue('/denied');
      await path.clear();
      await expect(path).toBeVisible();
      await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
      await click('选择项目');
      await click('选择文件夹');
      await click('Other');
      await expect(sheet.getByText('/srv/project/Other')).toBeVisible();
      await click('上一级');
      await expect(sheet.getByText('Other')).toBeVisible();
      await sheet.getByText('D:\\', { exact: true }).click();
      await click('My Projects');
      await expect(sheet.getByText('此目录下没有子文件夹')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'directory picker');
      await click('选择此目录');
      await expect(path).toHaveValue('D:\\My Projects');
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(sheet).toBeHidden();
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId,
        params: { request: expect.objectContaining({
          tool_id: 'claude', directory: 'D:\\My Projects', project_id: null, initial_prompt: 'Keep my draft',
        }) },
      })]);
    });
  });
}

test('PWA can cold-start offline and decode a photo after a single online visit', async ({ page, context }) => {
  await page.clock.setFixedTime(1700000010000);
  await page.goto(baseUrl);
  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await page.reload();
  await page.getByTestId('home-pair-desktop-btn').click({ timeout: 5000 });
  await page.getByTestId('pair-image-input').setInputFiles(path.resolve(__dirname, '../fixtures/mobile-pairing-qr.png'));
  await expect(page.getByTestId('pair-preview-card')).toContainText('QR Fixture');
  const cached = await page.evaluate(async () => {
    const keys = await caches.keys();
    return Promise.all(keys.map(async (key) => (await (await caches.open(key)).keys()).map((r) => r.url)));
  });
  expect(cached.flat().every((url) => !/[?#]|\/api\/|\/ws\b|\/healthz/.test(url))).toBe(true);
});

test('iPhone Chrome guides installation and keeps the guide in Settings after dismissal', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone CriOS/130 Mobile Safari' });
  });
  await page.goto(baseUrl);
  const install = page.getByTestId('pwa-install');
  await expect(install).toContainText('Chrome 地址栏');
  await install.click();
  const guide = page.getByTestId('install-guide');
  await expect(guide).toContainText('添加到主屏幕');
  await expect(guide).toContainText('分开保存配对');
  await assertNoHorizontalOverflow(page, 'installation guide');
  await page.getByTestId('install-guide-close').click();
  await page.getByRole('button', { name: '隐藏首页安装提示' }).click();
  await expect(install).toHaveCount(0);
  await page.getByTestId('home-settings-btn').click();
  await expect(install).toBeVisible();
});

test('Android preserves a single-use installation request across navigation and hides it after install', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android Chrome/130 Mobile' });
  });
  await page.goto(baseUrl);
  const install = page.getByTestId('pwa-install');
  await expect(install).toContainText('Chrome 右上角');
  await page.evaluate(() => {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: () => { document.title = 'install requested'; },
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });
    window.dispatchEvent(event);
  });
  await page.getByTestId('home-settings-btn').click();
  await expect(install).toContainText('轻点安装');
  await install.click();
  await expect(page).toHaveTitle('install requested');
  await expect(install).toContainText('Chrome 右上角');
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  await expect(install).toHaveCount(0);
});

for (const runtime of ['iOS Home Screen', 'native WebView'] as const) {
  test(`${runtime} without BarcodeDetector scans the same desktop ticket from camera and photos`, async ({ page }) => {
    // A synthetic v2 ticket rendered by mobile_remote::qr::encode_qr_matrix. No live credentials.
    const qr = fs.readFileSync(path.resolve(__dirname, '../fixtures/mobile-pairing-qr.png'));
    const native = runtime === 'native WebView';
    if (native) await installBridge(page, { paired: false, nativeScannerUnavailable: true });
    await page.clock.setFixedTime(1700000010000);
    await page.addInitScript((data) => {
      Object.defineProperty(navigator, 'userAgent', { value: 'iPhone Mobile Safari' });
      Object.defineProperty(navigator, 'standalone', { value: true });
      Object.defineProperty(window, 'BarcodeDetector', { value: undefined });
      Object.defineProperty(navigator, 'mediaDevices', { value: {
        async getUserMedia() {
          const img = new Image();
          img.src = 'data:image/png;base64,' + data;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.width;
          canvas.height = img.height;
          const context = canvas.getContext('2d')!;
          const stream = canvas.captureStream(10);
          (window as any).__testCamera = stream;
          const draw = () => {
            if (!stream.active) return;
            context.drawImage(img, 0, 0);
            requestAnimationFrame(draw);
          };
          draw();
          return stream;
        },
      } });
    }, qr.toString('base64'));
    await page.goto(baseUrl);
    if (!native) await expect(page.getByText(/主屏幕应用单独保存/)).toBeVisible();
    await expect(page.getByTestId('pwa-install')).toHaveCount(0);
    await page.getByTestId('home-pair-desktop-btn').click();
    await page.getByTestId('pair-scan-btn').click();
    const preview = page.getByTestId('pair-preview-card');
    const name = native ? 'Workstation-New' : 'QR Fixture';
    await expect(preview).toContainText(name);
    const scanned = await page.getByTestId('pair-uri-input').inputValue();
    expect(scanned).toMatch(/cliora-pair:\/\/v2\/|#pair=/);
    expect(await page.evaluate(() => (window as any).__testCamera.active)).toBe(false);
    await page.getByTestId('pair-uri-input').fill('');
    await expect(preview).toHaveCount(0);
    await page.getByTestId('pair-image-input').setInputFiles({ name: 'qr.png', mimeType: 'image/png', buffer: qr });
    await expect(preview).toContainText(name);
    await expect(page.getByTestId('pair-uri-input')).toHaveValue(scanned);
    await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
  });
}

test('relay page explains a tunnel mismatch after QR launch and never offers short codes', async ({ page }) => {
  await page.route('**/healthz', (route) => route.fulfill({
    json: { protocol: 'cliora-remote-v2', status: 'ok', active_rooms: 1, max_frame_bytes: 8388608 },
  }));
  const wsUrl = baseUrl.replace('http:', 'ws:') + '/ws';
  await page.routeWebSocket(wsUrl, (ws) => {
    ws.onMessage(() => ws.send(Buffer.from(encodeRelayFrame({
      type: 'error', code: 'protocol_error', message: 'invalid register frame',
    }))));
  });
  const ticket = issuePairingTicket(WebIdentityKeyPair.generate(), 'Test Desktop',
    [{ kind: 'tunnel', url: wsUrl, priority: 30 }]);
  await page.goto(baseUrl + '/#pair=' + Buffer.from(JSON.stringify(ticket)).toString('base64url'));
  await expect(page.getByTestId('pair-preview-card')).toContainText('Test Desktop');
  await expect(page.getByTestId('pair-error')).toContainText('外部隧道指向了中继服务');
  const input = page.getByTestId('pair-uri-input');
  await expect(input).toHaveAttribute('placeholder', /完整配对链接/);
  await expect(page.getByTestId('pairing-sheet')).not.toContainText('8 位短码');
  await input.fill('ABCD-1234');
  await expect(page.getByTestId('pair-error')).toContainText('不支持短码');
  await expect(page.getByTestId('pair-submit-btn')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'relay pairing');
});

test('desktop web companion still offers short codes', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByTestId('home-pair-desktop-btn').click();
  const input = page.getByTestId('pair-uri-input');
  await expect(input).toHaveAttribute('placeholder', /8 位短码/);
  await input.fill('ABCD-1234');
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
});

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

  // One-tap batch preview & confirm + single approval directly in bottom dock (R1)
  await expect(page.getByTestId('approval-dock-card')).toBeVisible();
  await expect(page.getByTestId('approve-once-req-perm-1')).toBeVisible();
  await expect(page.getByTestId('approve-all-batch-btn')).toBeVisible();
  await page.getByTestId('approve-all-batch-btn').click();
  await expect(page.getByTestId('batch-preview-panel')).toBeVisible();
  await page.getByTestId('batch-preview-confirm-btn').click();
  await expect(page.getByTestId('approval-dock-card')).toBeHidden();

  await assertNoHorizontalOverflow(page, 'chat-390');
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

test('R1: lost send receipt persists across reload, reconciles without silent resend, and unlocks draft', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'ready',
    sendPromptTimeout: 'timeout_absent',
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();

  const input = page.getByTestId('chat-composer-input');
  await input.fill('Verify lost receipt flow');
  await page.getByTestId('composer-send-btn').click();

  // Unverified send bar appears and locks composer without silent resend
  await expect(page.getByTestId('send-pending-bar')).toBeVisible();
  await expect(page.getByTestId('composer-send-btn')).toBeDisabled();

  // Persists across full page reload
  await page.reload();
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('send-pending-bar')).toBeVisible();

  // Check delivery status -> reports absent (not auto-resent)
  await page.getByTestId('send-pending-check-btn').click();
  await expect(page.getByTestId('send-pending-status')).toContainText('未发现');

  // Verify no duplicate acp_send_prompt occurred on reload/check
  const sendCallsBefore = await page.evaluate(
    () => (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'acp_send_prompt').length,
  );
  expect(sendCallsBefore).toBe(0);

  // Explicitly unlock draft -> composer editable with original text preserved
  await page.getByTestId('send-pending-unlock-btn').click();
  await expect(page.getByTestId('send-pending-bar')).toHaveCount(0);
  await expect(input).toHaveValue('Verify lost receipt flow');
  await expect(page.getByTestId('composer-send-btn')).toBeEnabled();
});

test('R1: batch approval preview excludes Prompt Secrets, shows partial failure breakdown, retries failed only, and gates persistent rule', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'three_permissions',
    includeSecretNotice: true,
    batchPartialFailure: true,
    allowPersistentRules: true,
  });
  await page.goto(baseUrl);
  await page.getByTestId('pending-item-attn-1').click();

  // Prompt Secrets stays strictly read-only with zero action buttons
  const secretCard = page.getByTestId('chat-secret-readonly-notice');
  await expect(secretCard).toBeVisible();
  await expect(secretCard.locator('button')).toHaveCount(0);

  // Persistent rule button is available when high-risk rules are allowed
  await expect(page.getByTestId('add-permission-rule-req-perm-1')).toBeVisible();

  // Open batch preview -> contains 3 standard permissions, zero Prompt Secrets
  await page.getByTestId('approve-all-batch-btn').click();
  const preview = page.getByTestId('batch-preview-panel');
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(3);
  await expect(preview).not.toContainText('PROD_API_KEY');

  // Confirm batch -> partial result panel shows 1 settled, 1 already_settled, 1 failed
  await page.getByTestId('batch-preview-confirm-btn').click();
  await expect(page.getByTestId('batch-result-panel')).toBeVisible();
  await expect(page.getByTestId('batch-result-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-already-settled')).toBeVisible();
  await expect(page.getByTestId('batch-result-failed')).toBeVisible();

  // Retry failed opens preview for ONLY the 1 remaining failed item
  await page.getByTestId('batch-retry-failed-btn').click();
  await expect(preview).toBeVisible();
  await expect(preview.locator('[data-testid^="batch-preview-item-"]')).toHaveCount(1);
  await expect(page.getByTestId('batch-preview-item-req-perm-3')).toBeVisible();
  await page.getByTestId('batch-preview-confirm-btn').click();

  // Last batch call contained only req-perm-3
  const batchCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__
      .getRpcLog()
      .filter((c: any) => c.method === 'acp_respond_batch_permission'),
  );
  expect(batchCalls).toHaveLength(2);
  expect(batchCalls[1].params.decisions).toHaveLength(1);
  expect(batchCalls[1].params.decisions[0].request_id).toBe('req-perm-3');
});

test('R2: media lazy load & lightbox, structured tool content, subagent history, 420-item virtualization, search, quote, and capsule memory', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'ready',
    includeRichMediaAndSubagent: true,
    longTimelineCount: 420,
  });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-timeline')).toBeVisible();

  // Virtualized DOM count stays bounded well below 420 messages
  const renderedRows = await page.locator('[data-testid="chat-timeline"] [data-index]').count();
  expect(renderedRows).toBeGreaterThan(0);
  expect(renderedRows).toBeLessThan(80);

  // Search finds early turn marker ALPHA_MARKER_42 and scrolls to it
  await page.getByTestId('chat-search-btn').click();
  await page.getByTestId('chat-search-input').fill('ALPHA_MARKER_42');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  await expect(page.getByText('Needle keyword ALPHA_MARKER_42')).toBeVisible();

  // Quote to draft appends without overwriting existing user text
  const composer = page.getByTestId('chat-composer-input');
  await composer.fill('Existing note');
  await page.getByTestId('msg-quote-m-long-12').click();
  await expect(composer).toHaveValue(/Existing note[\s\S]*ALPHA_MARKER_42/);
  await page.getByTestId('chat-search-close').click();

  // Search for rich media & subagent items in early turn
  await page.getByTestId('chat-search-btn').click();
  await page.getByTestId('chat-search-input').fill('diagnostic screenshot');
  await expect(page.getByTestId('chat-search-count')).toContainText('1 / 1');
  const mediaImg = page.locator('[data-testid="chat-timeline"] img').first();
  await expect(mediaImg).toBeVisible();
  await mediaImg.click();
  await expect(page.getByTestId('media-lightbox')).toBeVisible();
  await page.getByTestId('media-lightbox-close').click();
  await page.getByTestId('chat-search-close').click();

  // Scroll to top of timeline so turn-1 process capsule is mounted stably in virtualizer
  await page.getByTestId('chat-scroll-container').evaluate((el) => {
    el.scrollTop = 0;
  });
  // Expand process capsule -> inspect structured tool diff & terminal, then subagent lazy history
  const toggle = page.getByTestId('process-toggle-process:m-thought-1');
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Round-trip to ChangesScreen preserves capsule expanded state
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await page.getByTestId('changes-back-btn').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Tool detail renders structured diff & terminal blocks
  await page.getByTestId('process-step-tool-rich-1').click();
  await expect(page.getByTestId('tool-detail-diff')).toBeVisible();
  await expect(page.getByTestId('tool-detail-terminal')).toContainText('12 passed');
  await page.getByTestId('step-detail-sheet-close').click();

  // Subagent detail lazily fetches acp_subagent_history
  await page.locator('[data-testid^="process-subagent-"]').first().click();
  await expect(page.getByTestId('subagent-history-list')).toContainText('Verified JWT audience check');
  await page.getByTestId('step-detail-sheet-close').click();
});

test('R3: terminal dual width mode, latched Ctrl+C, font size controls, and 2-step close', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('terminal-row-pty-hidden').click();
  await expect(page.getByTestId('terminal-screen')).toBeVisible();

  // Default desktop width mode does not spam pty_resize on open
  const initialResizes = await page.evaluate(
    () => (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'pty_resize').length,
  );
  expect(initialResizes).toBe(0);

  // Switch to mobile width mode -> triggers pty_set_width_mode(take_control: true)
  await page.getByTestId('terminal-width-toggle').click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_set_width_mode' && c.params.take_control === true),
      ),
    )
    .toBe(true);

  // Font size larger / smaller updates readout
  const fontReadout = page.getByTestId('terminal-font-size');
  const beforeFont = await fontReadout.textContent();
  await page.getByTestId('terminal-font-larger').click();
  await expect(fontReadout).not.toHaveText(beforeFont ?? '');

  // Latched Ctrl + c sends \x03 immediately and auto-releases latch
  await page.getByTestId('terminal-key-ctrl').click();
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('terminal-input').fill('c');
  await expect(page.getByTestId('terminal-key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'pty_write_input' && c.params.data_base64 === btoa('\x03')),
      ),
    )
    .toBe(true);

  // 2-step terminal close confirmation -> calls pty_close and returns home
  await page.getByTestId('terminal-close-btn').click();
  await expect(page.getByTestId('terminal-close-confirm-btn')).toBeVisible();
  await page.getByTestId('terminal-close-confirm-btn').click();
  await expect(page.getByTestId('home-screen')).toBeVisible();
  const closed = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'pty_close'),
  );
  expect(closed).toBe(true);
});

test('R4: changes review scopes, line comments added to draft without auto-send, rewind + undo, and Git delivery high-risk gating', async ({
  page,
}) => {
  // First verify Git write gate blocks when allowPersistentRules is false
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: false });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-tab-git').click();
  await expect(page.getByTestId('changes-git-permission-banner')).toBeVisible();
  await expect(page.getByTestId('changes-git-stage-all')).toBeDisabled();

  // Now enable control + high-risk write authorization
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true });
  await page.goto(baseUrl);
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-composer-input').fill('Draft prefix');
  await page.getByTestId('chat-changes-btn').click();

  // Switch review scope to turn, open file diff, add line comment
  await page.getByTestId('changes-scope-turn').click();
  await page.getByTestId('changes-file-src/authz.rs').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();
  await page.locator('[data-testid^="changes-line-comment-btn-"]').first().click();
  await page.getByTestId('changes-comment-input').fill('Please double-check signature expiry');
  await page.getByTestId('changes-comment-save-btn').click();

  // Add comment to draft -> returns to chat with comment appended and ZERO acp_send_prompt calls
  await page.getByTestId('changes-diff-add-draft-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(
    /Draft prefix[\s\S]*Please double-check signature expiry/,
  );
  const autoSent = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'acp_send_prompt'),
  );
  expect(autoSent).toBe(false);

  // Checkpoint rewind preview -> confirm -> undo
  await page.getByTestId('chat-changes-btn').click();
  await page.getByTestId('changes-checkpoint-preview-turn-1').click();
  await expect(page.getByTestId('changes-rewind-preview-files')).toContainText('src/authz.rs');
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect(page.getByTestId('changes-undo-banner')).toBeVisible();
  await page.getByTestId('changes-undo-rewind-btn').click();
  await page.getByTestId('changes-rewind-confirm-btn').click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__.getRpcLog().some((c: any) => c.method === 'acp_undo_rewind'),
      ),
    )
    .toBe(true);

  // Git delivery: Stage -> Commit -> Push -> Create PR
  await page.getByTestId('changes-tab-git').click();
  await page.getByTestId('changes-git-stage-all').click();
  await page.getByTestId('changes-git-commit-title').fill('feat: harden authz');
  await page.getByTestId('changes-git-commit-btn').click();
  await page.getByTestId('changes-git-push-btn').click();
  await page.getByTestId('changes-git-pr-title').fill('Harden authz middleware');
  await page.getByTestId('changes-git-pr-btn').click();
  await expect(page.getByTestId('changes-git-pr-result')).toContainText('Created PR #42');
  await expect(page.getByTestId('changes-git-pr-link')).toHaveAttribute('href', /pull\/42/);
});

test('R5: NewChat worktree & SSH target, prompt templates preserving secret placeholders, queue edit/reorder, and voice dictation', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'running',
    includeRemoteAndWorktree: true,
    initialQueue: [
      { id: 'q-1', text: 'First queued step' },
      { id: 'q-2', text: 'Second queued step' },
    ],
  });
  await page.addInitScript(() => {
    class MockSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult: ((e: any) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript: 'dictated from mic' }, length: 1 }],
          });
        }, 20);
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }
    (window as any).SpeechRecognition = MockSpeechRecognition;
    (window as any).webkitSpeechRecognition = MockSpeechRecognition;
  });
  await page.goto(baseUrl);

  // 1. NewChatSheet: Worktree create preview + Prompt template with {{cliora-secret:...}} + SSH target
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-more-options-btn').click();
  await expect(page.getByTestId('new-chat-advanced-panel')).toBeVisible();
  await page.getByTestId('new-chat-worktree-create').click();
  await expect(page.getByTestId('new-chat-worktree-preview')).toContainText('feat/mobile-wt-1');

  // Insert prompt template preserving {{cliora-secret:uuid-prod-1}} verbatim
  await page.getByTestId('new-chat-prompt-picker-btn').click();
  await page.getByTestId('new-chat-prompt-tpl-tpl-sec').click();
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue(/\{\{cliora-secret:uuid-prod-1\}\}/);

  // Switch to SSH remote target and verify launch request carries target_id
  await page.getByTestId('new-chat-target-ssh-prod-box').click();
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeHidden();
  const launchCall = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().find((c: any) => c.method === 'launch_session'),
  );
  expect(launchCall.params.request.target_id).toBe('ssh-prod-box');

  // 2. ChatComposer voice dictation -> populates draft only, NEVER auto-sends
  await page.getByTestId('composer-voice-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(/dictated from mic/);
  await page.getByTestId('voice-stop-btn').click();
  const autoSends = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'acp_send_prompt'),
  );
  expect(autoSends).toHaveLength(0);

  // 3. Queue drawer: inline edit + reorder
  await page.getByTestId('composer-queue-strip').click();
  await page.getByTestId('queue-edit-q-1').click();
  await page.getByTestId('queue-edit-input-q-1').fill('Updated first step');
  await page.getByTestId('queue-save-q-1').click();
  await page.getByTestId('queue-down-q-1').click();

  const queueMethods = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__
      .getRpcLog()
      .filter((c: any) => c.method === 'acp_queue_update' || c.method === 'acp_queue_reorder')
      .map((c: any) => c.method),
  );
  expect(queueMethods).toEqual(['acp_queue_update', 'acp_queue_reorder']);
});

test('R6: Overview panel online quota/usage/history + 1-tap restore, and host-isolated offline cache', async ({
  page,
}) => {
  // Online flow
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-screen')).toBeVisible();

  // Quota tab distinguishes ok / unsupported / error+retry
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-codex')).toContainText(/不支持/);
  await expect(page.getByTestId('overview-quota-retry-gemini')).toBeVisible();
  await page.getByTestId('overview-quota-retry-gemini').click();

  // Usage tab switches 7d -> 30d
  await page.getByTestId('overview-tab-usage').click();
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('42');
  await page.getByTestId('overview-usage-30d').click();
  await expect(page.getByTestId('overview-usage-kpis')).toContainText('120');

  // History tab search -> detail -> 1-tap restore opens NewChatSheet with resume banner
  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('overview-history-search').fill('Authz');
  await page.getByTestId('overview-history-item-hist-1').click();
  await expect(page.getByTestId('overview-history-messages')).toContainText('Completed audit cleanly');
  await page.getByTestId('overview-history-restore-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeVisible();
  await expect(page.getByTestId('new-chat-resume-banner')).toContainText('Authz Migration Session');

  // Offline flow: hostA has cache, hostB has NO cache (strict host isolation)
  await installBridge(page, {
    pendingMode: 'none',
    initialOffline: true,
    overviewCachedHosts: ['host-studio'],
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-offline-banner')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toBeVisible();

  // Switch to host-macmini (uncached) -> shows offline empty state, zero data leaked from host-studio
  await page.getByTestId('overview-back-btn').click();
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-host-macmini').click();
  await page.getByTestId('home-overview-btn').click();
  await expect(page.getByTestId('overview-offline-empty')).toBeVisible();
  await expect(page.getByTestId('overview-quota-card-claude')).toHaveCount(0);
});

test('R7: adaptive layout across 360/390/768/1024/1280 viewports with live resize draft preservation', async ({
  page,
}) => {
  await installBridge(page, { pendingMode: 'none', sessionState: 'ready' });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(baseUrl);
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('wide-left-rail')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'home-360');

  // Open conversation on narrow screen and type draft
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('chat-composer-input').fill('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-360');

  // Resize to 768x1024 (portrait tablet, still <900 single-column)
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-768');

  // Resize to 1024x768 (>=900 wide rail + main canvas) -> chat & draft preserved without unmount
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'wide');
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-1024');

  // Collapse & expand rail: collapsed strip must NEVER occlude chat-back-btn or chat-title
  await page.getByTestId('wide-rail-collapse-btn').click();
  await expect(page.getByTestId('wide-rail-collapsed-strip')).toBeVisible();
  await expect(page.getByTestId('wide-rail-expand-btn')).toBeVisible();
  await expect(page.getByTestId('wide-left-rail')).toBeHidden();

  const collapsed1024Hit = await page.evaluate(() => {
    const expand = document.querySelector('[data-testid="wide-rail-expand-btn"]')?.getBoundingClientRect();
    const back = document.querySelector('[data-testid="chat-back-btn"]')?.getBoundingClientRect();
    const title = document.querySelector('[data-testid="chat-title"]')?.getBoundingClientRect();
    if (!expand || !back || !title) return null;
    const hitEl = document.elementFromPoint(back.left + back.width / 2, back.top + back.height / 2);
    const backEl = document.querySelector('[data-testid="chat-back-btn"]');
    return {
      expandRight: expand.right,
      backLeft: back.left,
      titleLeft: title.left,
      hitsBackBtn: Boolean(backEl && hitEl && (hitEl === backEl || backEl.contains(hitEl))),
      hitsExpandBtn: Boolean(hitEl?.closest('[data-testid="wide-rail-expand-btn"]')),
    };
  });
  expect(collapsed1024Hit).not.toBeNull();
  expect(collapsed1024Hit!.expandRight).toBeLessThanOrEqual(collapsed1024Hit!.backLeft);
  expect(collapsed1024Hit!.expandRight).toBeLessThanOrEqual(collapsed1024Hit!.titleLeft);
  expect(collapsed1024Hit!.hitsBackBtn).toBe(true);
  expect(collapsed1024Hit!.hitsExpandBtn).toBe(false);

  // Resize to 1280x800 with rail still collapsed -> verify zero header occlusion AND comfortable reading width
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'wide-split');

  const wide1280Metrics = await page.evaluate(() => {
    const expand = document.querySelector('[data-testid="wide-rail-expand-btn"]')?.getBoundingClientRect();
    const back = document.querySelector('[data-testid="chat-back-btn"]')?.getBoundingClientRect();
    const title = document.querySelector('[data-testid="chat-title"]')?.getBoundingClientRect();
    const canvas = document.querySelector('[data-testid="main-canvas"]')?.getBoundingClientRect();
    const timeline = document.querySelector('[data-testid="chat-timeline"]')?.getBoundingClientRect();
    const composer = document.querySelector('[data-testid="chat-composer"]')?.getBoundingClientRect();
    if (!expand || !back || !title || !canvas || !timeline || !composer) return null;
    const hitEl = document.elementFromPoint(back.left + back.width / 2, back.top + back.height / 2);
    const backEl = document.querySelector('[data-testid="chat-back-btn"]');
    return {
      expandRight: expand.right,
      backLeft: back.left,
      titleLeft: title.left,
      hitsBackBtn: Boolean(backEl && hitEl && (hitEl === backEl || backEl.contains(hitEl))),
      canvasWidth: canvas.width,
      timelineWidth: timeline.width,
      composerWidth: composer.width,
    };
  });
  expect(wide1280Metrics).not.toBeNull();
  expect(wide1280Metrics!.expandRight).toBeLessThanOrEqual(wide1280Metrics!.backLeft);
  expect(wide1280Metrics!.expandRight).toBeLessThanOrEqual(wide1280Metrics!.titleLeft);
  expect(wide1280Metrics!.hitsBackBtn).toBe(true);
  expect(wide1280Metrics!.canvasWidth).toBeGreaterThan(1000);
  expect(wide1280Metrics!.timelineWidth).toBeLessThanOrEqual(820.5);
  expect(wide1280Metrics!.composerWidth).toBeLessThanOrEqual(820.5);

  // Expand rail back and open Changes side-by-side with Chat
  await page.getByTestId('wide-rail-expand-btn').click();
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('chat-split-shell')).toBeVisible();
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-split-1280');

  // Escape with a modal sheet open closes ONLY the sheet, keeping chat-changes-pane open
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('session-menu-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-menu-sheet')).toHaveCount(0);
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();

  // Expand diff full-width -> first Escape collapses expanded diff, second Escape closes split pane & restores focus to chat-changes-btn
  await page.getByTestId('split-changes-expand-btn').click();
  await expect(page.getByTestId('chat-screen')).toHaveAttribute('aria-hidden', 'true');
  const expandedPaneWidth = await page.getByTestId('chat-changes-pane').evaluate((el) => el.getBoundingClientRect().width);
  expect(expandedPaneWidth).toBeGreaterThan(900);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-changes-pane')).toBeVisible();
  await expect(page.getByTestId('chat-screen')).not.toHaveAttribute('aria-hidden', 'true');

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-changes-pane')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
    .toBe('chat-changes-btn');

  // Resize back to 390x844 -> draft still preserved, zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('app-shell')).toHaveAttribute('data-layout-mode', 'narrow');
  await expect(page.getByTestId('chat-composer-input')).toHaveValue('Preserve across resize');
  await assertNoHorizontalOverflow(page, 'chat-390-after-resize');
});

test('R8: Settings WebPush reasons, external notify test, route diagnostics, LAN discovery, locale sync & app badge', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'permissions',
    lanDiscovery: true,
    storageStatus: { persistent: false, backend: 'local_storage', hostCount: 2 },
    diagnostics: {
      activeTransport: 'relay',
      lastResponseAt: 1765600123,
      retryAt: 1765600180,
      routeAttempts: [
        { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', outcome: 'failed', detail: 'connection refused' },
        { kind: 'relay', url: 'wss://relay.local/ws', outcome: 'connected', detail: 'ok' },
      ],
    },
    webPushStatus: {
      enabled: true,
      supported: true,
      vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      subscribed: false,
      subscription_count: 0,
      relay_push_available: false,
    },
    notifyChannels: {
      always_external: false,
      channels: [
        {
          id: 'ch-ntfy',
          name: 'Ops Ntfy',
          kind: 'ntfy',
          enabled: true,
          redacted_target: 'https://ntfy.sh/cliora-***',
          last_status: 'ok',
        },
      ],
    },
  });
  await page.addInitScript(() => {
    const win = window as any;
    win.__BADGE_LOG__ = [];
    win.Notification = { permission: 'default', requestPermission: () => Promise.resolve('granted') };
    (navigator as any).setAppBadge = (n: number) => {
      win.__BADGE_LOG__.push(n);
      return Promise.resolve();
    };
    (navigator as any).clearAppBadge = () => {
      win.__BADGE_LOG__.push(0);
      return Promise.resolve();
    };
  });
  await page.goto(baseUrl);

  // App badge updated for pending approvals and locale synced to LocalNotificationContext
  await expect
    .poll(() => page.evaluate(() => (window as any).__BADGE_LOG__.at(-1)))
    .toBeGreaterThan(0);
  await expect
    .poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.locale))
    .toBe('zh');

  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();

  // Switch language -> locale syncs to 'en'
  await page.getByTestId('settings-lang-en').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__MOBILE_TEST__.notificationContext?.locale))
    .toBe('en');
  await page.getByTestId('settings-lang-zh').click();

  // Expand host -> Diagnostics panel shows routeAttempts, lastResponseAt, retryAt
  await page.getByTestId('settings-host-host-studio').locator('button').first().click();
  await page.getByTestId('settings-diag-btn-host-studio').click();
  await expect(page.getByTestId('host-diagnostics-panel')).toBeVisible();
  await expect(page.getByTestId('diag-attempt-lan')).toContainText('connection refused');
  await expect(page.getByTestId('diag-attempt-relay')).toContainText('wss://relay.local/ws');

  // Web Push relay disabled explanation visible BEFORE applying LAN route (not silently hidden)
  await expect(page.getByTestId('settings-webpush-section')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toContainText('--enable-web-push');

  // Native LAN mDNS scan & 1-tap route update
  await page.getByTestId('settings-scan-lan-btn').click();
  await expect(page.getByTestId('lan-discovered-list')).toContainText('192.168.1.88');
  await page.getByTestId('apply-lan-route-host-studio').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('局域网地址');

  // External notify channel status & test trigger
  await expect(page.getByTestId('notify-channel-ch-ntfy')).toContainText('Ops Ntfy');
  await page.getByTestId('notify-channel-test-ch-ntfy').click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST__
          .getRpcLog()
          .some((c: any) => c.method === 'notify_channel_test' && c.params.channel_id === 'ch-ntfy'),
      ),
    )
    .toBe(true);

  // Non-persistent storage hint visible
  await expect(page.getByTestId('storage-non-persistent-hint')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'settings-390');
});

test('R8: Settings shows iOS non-standalone Web Push guidance explicitly', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Mobile Safari' });
    Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
    delete (window as any).PushManager;
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('webpush-reason-ios')).toContainText('添加到主屏幕');
});

test('R8: Settings distinguishes desktop Web Push disabled on LAN from relay --enable-web-push without loading flash', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    diagnostics: {
      activeTransport: 'lan',
    },
    webPushStatus: {
      enabled: false,
      supported: true,
      vapid_public_key: null,
      subscribed: false,
      subscription_count: 0,
      relay_push_available: false,
    },
    webPushStatusDelayMs: 350,
  });
  await page.addInitScript(() => {
    (window as any).Notification = {
      permission: 'default',
      requestPermission: () => Promise.resolve('granted'),
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('settings-webpush-section')).toBeVisible();

  // While web_push_status is still in-flight, loading indicator is shown and host-disabled does NOT flash
  await expect(page.getByTestId('webpush-status-loading')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-host-disabled')).toHaveCount(0);
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toHaveCount(0);

  // Once resolved with enabled=false & supported=true on LAN, shows desktop host-disabled banner (NOT relay --enable-web-push)
  await expect(page.getByTestId('webpush-reason-host-disabled')).toBeVisible();
  await expect(page.getByTestId('webpush-reason-host-disabled')).toContainText('桌面端尚未启用 Web Push');
  await expect(page.getByTestId('webpush-reason-relay-disabled')).toHaveCount(0);
  await expect(page.getByTestId('settings-webpush-toggle-btn')).toHaveCount(0);
});

test('R8: real PBKDF2+ChaCha20 encrypted profile backup exports, rejects wrong passphrase, and restores after storage wipe', async ({
  page,
}) => {
  await openPairedPwa(page);
  await page.getByTestId('home-settings-btn').click();

  // Export encrypted profile backup with passphrase
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-export-btn').click();
  const exported = await page.getByTestId('backup-export-output').inputValue();
  expect(exported).toContain('cliora-mobile-backup-v1');
  expect(exported).not.toContain('Studio-Linux'); // ciphertext only, zero plaintext host info

  // Wipe localStorage and reload (device is now unpaired)
  await page.evaluate(() => window.localStorage.clear());
  await page.reload();
  await expect(page.getByTestId('home-pair-desktop-btn')).toBeVisible();

  // Open settings -> try wrong passphrase -> rejected cleanly
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('backup-import-input').fill(exported);
  await page.getByTestId('backup-passphrase-input').fill('WrongPass#9999');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('backup-error')).toBeVisible();

  // Enter correct passphrase -> restores paired host Studio-Linux
  await page.getByTestId('backup-passphrase-input').fill('StrongPass#2026');
  await page.getByTestId('backup-import-btn').click();
  await expect(page.getByTestId('settings-screen')).toContainText('Studio-Linux');
});

