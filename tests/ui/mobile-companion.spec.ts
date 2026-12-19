import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Isolate preview builds when native tests embed the default dist at compile time.
const MOBILE_DIST_DIR = process.env.CLIORA_MOBILE_DIST_DIR || path.resolve(__dirname, '../../mobile-app/dist');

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

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mobile companion preview server');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.docScrollWidth,
    `Horizontal overflow (${contextLabel}): docScrollWidth=${metrics.docScrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
  expect(
    metrics.bodyScrollWidth,
    `Body horizontal overflow (${contextLabel}): bodyScrollWidth=${metrics.bodyScrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

type HarnessOptions = {
  paired?: boolean;
  permission?: 'control' | 'readonly';
  allowPersistentRules?: boolean;
  offlineOverview?: boolean;
  coldBootOffline?: boolean;
  initialOfflineReason?: string | null;
  imageCapability?: boolean;
  deferConnectForHostId?: string;
  deferOverviewForHostId?: string;
  scanQrResult?: { status: 'scanned'; value: string } | { status: 'cancelled' } | { status: 'denied'; reason?: string } | { status: 'unsupported'; reason?: string };
  openCameraSettingsResult?: boolean;
  canRedeemSameOriginShortCode?: boolean;
  emptyAttention?: boolean;
  extraPtySessions?: Array<Record<string, any>>;
  extraAcpSessions?: Array<Record<string, any>>;
  acpMainOverride?: Record<string, any>;
  extraUnattachedRemote?: Array<Record<string, any>>;
  usageReportOverride?: Record<string, any>;
  unsupportedMethods?: string[];
  mockVisualViewport?: boolean;
  failInitialListDirectories?: boolean;
  extraHistorySessions?: Array<Record<string, any>>;
  emptyOverviewHistoryCache?: boolean;
  hostBConnected?: boolean;
  hostBAttention?: Array<Record<string, any>>;
  windowsPaths?: boolean;
  extraPresets?: Array<Record<string, any>>;
  extraModelOptions?: Array<{ value: string; name: string }>;
  prompts?: Array<{
    id: string;
    title: string;
    preview: string;
    body: string;
    tags?: string[];
    favorite?: boolean;
    updated_at?: number;
    has_secret_refs?: boolean;
  }>;
  notifyChannelsByHost?: Record<
    string,
    { always_external: boolean; channels: Array<Record<string, any>> }
  >;
  subagentHistoryByChild?: Record<
    string,
    {
      items: Array<Record<string, any>>;
      totalItems?: number;
      nextOffset?: number | null;
      truncated?: boolean;
      error?: string | null;
    }
  >;
  worktreeDiffFilesOverride?: Array<Record<string, any>>;
  extraAdapters?: Array<Record<string, any>>;
  gitDeliveryStatusOverride?: Record<string, any> | null;
  mergeShouldConflict?: boolean;
  lanDiscoveryHosts?: Array<Record<string, any>>;
  webPushStatusOverride?: Record<string, any>;
  nativeHistorySessions?: Array<Record<string, any>>;
  redeemShortCodeOutcome?:
    | {
        ok: true;
        result: {
          uri: string;
          ticketId: string;
          expiresAt: number;
          targetSessionId?: string | null;
          targetSessionKind?: 'acp' | 'pty' | null;
        };
      }
    | {
        ok: false;
        error: { code: string; message: string; retryable?: boolean };
      };
};

async function installMobileCompanionBridge(page: Page, options: HarnessOptions = {}) {
  await page.addInitScript((opts: HarnessOptions) => {
    const win = window as unknown as Record<string, any>;
    let fakeVisualViewport: (EventTarget & {
      height: number;
      width: number;
      offsetTop: number;
      offsetLeft: number;
      pageTop: number;
      pageLeft: number;
      scale: number;
    }) | null = null;
    if (opts.mockVisualViewport) {
      const vp = new EventTarget() as EventTarget & {
        height: number;
        width: number;
        offsetTop: number;
        offsetLeft: number;
        pageTop: number;
        pageLeft: number;
        scale: number;
      };
      vp.width = window.innerWidth;
      vp.height = window.innerHeight;
      vp.offsetTop = 0;
      vp.offsetLeft = 0;
      vp.pageTop = 0;
      vp.pageLeft = 0;
      vp.scale = 1;
      fakeVisualViewport = vp;
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        get: () => fakeVisualViewport,
      });
    }
    const listeners = new Set<(event: any) => void>();
    const localNotifListeners = new Set<(payload: any) => void>();
    const localNotifActionListeners = new Set<(route: any) => void>();
    const rpcLog: Array<{ method: string; params?: any; hostId?: string | null }> = [];
    const invokedCommands: Array<{ cmd: string; args: any }> = [];
    const redeemedShortCodes: string[] = [];
    let openCameraSettingsCalls = 0;

    const emit = (event: any) => {
      for (const fn of listeners) fn(event);
    };
    const emitLocalNotification = (payload: any) => {
      for (const fn of localNotifListeners) fn(payload);
    };
    const emitLocalNotificationAction = (route: any) => {
      for (const fn of localNotifActionListeners) fn(route);
    };

    let deviceName = 'iPhone 16 Pro';
    const hostA: any = {
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      hostPubkeyB64: 'HOST_A_PUBKEY',
      hostFingerprint: 'A1B2-C3D4-E5F6-0001',
      permission: opts.permission ?? 'control',
      allowPersistentRules: Boolean(opts.allowPersistentRules ?? false),
      endpoints: [
        { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', priority: 0 },
        { kind: 'relay', url: 'wss://relay.selfhosted.local/ws', priority: 3 },
      ],
      relayRoomId: 'room-studio',
      hasRelayToken: true,
      pairedAt: 1765500000,
      lastConnectedAt: 1765600000,
      lastTransport: 'lan',
      enabled: true,
    };
    const hostB: any = {
      hostId: 'host-macmini',
      hostName: 'MacMini-Build',
      hostPubkeyB64: 'HOST_B_PUBKEY',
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

    const startsOffline = Boolean(
      opts.offlineOverview || opts.coldBootOffline || opts.initialOfflineReason,
    );
    const initialReason =
      opts.initialOfflineReason !== undefined
        ? opts.initialOfflineReason
        : opts.offlineOverview
          ? 'desktop_sleeping'
          : null;

    const connStatus: any = {
      hostId: activeHostId,
      hostName: activeHostId ? hostA.hostName : null,
      state: activeHostId ? (startsOffline ? 'host_offline' : 'connected') : 'host_offline',
      activeTransport: activeHostId && !startsOffline ? 'lan' : null,
      activeEndpoint: activeHostId && !startsOffline ? 'ws://192.168.1.20:37219/ws' : null,
      permission: activeHostId ? hostA.permission : null,
      allowPersistentRules: Boolean(opts.allowPersistentRules ?? false),
      sessionBindingId: 'bind-001',
      reason: initialReason,
      attemptCount: 0,
      lastConnectedAt: 1765600000,
      routeAttempts: [
        { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', outcome: startsOffline ? 'host_offline' : 'connected', detail: null },
      ],
    };

    const connStatusByHost: Record<string, any> =
      opts.paired === false
        ? {}
        : {
            [hostA.hostId]: { ...connStatus },
            [hostB.hostId]: {
              hostId: hostB.hostId,
              hostName: hostB.hostName,
              state: opts.hostBConnected ? 'connected' : 'host_offline',
              activeTransport: opts.hostBConnected ? 'tailscale' : null,
              activeEndpoint: opts.hostBConnected ? hostB.endpoints[0].url : null,
              permission: hostB.permission,
              allowPersistentRules: hostB.allowPersistentRules,
              sessionBindingId: 'bind-002',
              reason: null,
              attemptCount: 0,
              lastConnectedAt: hostB.lastConnectedAt,
              routeAttempts: [
                {
                  kind: 'tailscale',
                  url: hostB.endpoints[0].url,
                  outcome: opts.hostBConnected ? 'connected' : 'host_offline',
                  detail: null,
                },
              ],
            },
          };
    const attentionHostB: any[] = [...(opts.hostBAttention ?? [])];
    const secretNoticesHostB: any[] = [];

    const acpSessionA: any = {
      id: 'acp-main',
      toolId: 'claude',
      projectId: 'proj-cliora',
      directory: '/srv/project/cliora',
      mode: 'normal',
      interaction: 'acp',
      state: 'waiting_permission',
      nativeSessionId: 'native-claude-1',
      resume: 'none',
      authError: null,
      timeline: [
        {
          kind: 'message',
          id: 'm-user-1',
          role: 'user',
          text: 'Refactor remote authz and run tests',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'message',
          id: 'm-agent-1',
          role: 'agent',
          text: Array.from({ length: 16 }, (_, i) => `Agent analysis line ${i + 1}: checking module boundaries.`).join('\n'),
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'tool',
          id: 'tool-1',
          callId: 'call-1',
          title: 'Run cargo test',
          toolKind: 'execute',
          status: 'pending',
          content: [{ type: 'text', text: 'running 14 tests...' }],
          locations: [],
          rawInput: '{"command":"cargo test --lib"}',
          output: { text: 'test result: pending approval', error: false, truncated: false },
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: {
            requestId: 'req-perm-1',
            turnId: 'turn-1',
            description: 'Execute test suite',
            subject: 'cargo test --lib',
            options: [
              { optionId: 'allow-once-1', name: '允许一次', kind: 'allow_once' },
              { optionId: 'allow-always-1', name: '始终允许', kind: 'allow_always' },
              { optionId: 'reject-once-1', name: '拒绝一次', kind: 'reject_once' },
              { optionId: 'reject-always-1', name: '始终拒绝', kind: 'reject_always' },
            ],
            ruleCandidate: {
              toolKind: 'execute',
              commandPrefix: 'cargo test',
              label: 'cargo test',
            },
          },
        },
        {
          kind: 'tool',
          id: 'tool-2',
          callId: 'call-2',
          title: 'Read src/authz.rs',
          toolKind: 'read',
          status: 'pending',
          content: [],
          locations: [],
          rawInput: '{"path":"src/authz.rs"}',
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
          permission: {
            requestId: 'req-perm-2',
            turnId: 'turn-1',
            description: 'Read source file',
            options: [
              { optionId: 'allow-once-2', name: '允许一次', kind: 'allow_once' },
              { optionId: 'reject-once-2', name: '拒绝一次', kind: 'reject_once' },
            ],
          },
        },
        {
          kind: 'access',
          id: 'acc-item-1',
          accessKind: 'read',
          path: '/etc/cliora/extra.toml',
          detail: 'Inspect shared config',
          decision: 'pending',
          requestId: 'req-access-1',
          diff: null,
          turnId: 'turn-1',
          subagent: null,
          userPath: null,
        },
        {
          kind: 'elicitation',
          id: 'el-item-1',
          mode: 'form',
          message: 'Choose target deployment environment',
          requestedSchema: {
            type: 'object',
            required: ['env'],
            properties: {
              env: {
                type: 'string',
                title: 'Environment',
                default: 'staging',
                enum: ['staging', 'production'],
              },
              retries: {
                type: 'integer',
                title: 'Retries',
                default: 2,
              },
              note: {
                type: 'string',
                title: 'Release Note',
              },
            },
          },
          toolCallId: null,
          elicitationId: null,
          url: null,
          site: null,
          detail: null,
          decision: 'pending',
          requestId: 'req-el-1',
          turnId: 'turn-1',
          subagent: null,
        },
      ],
      pending: ['req-perm-1', 'req-perm-2', 'req-access-1', 'req-el-1'],
      grants: [],
      terminals: [],
      omittedTerminalIds: [],
      plans: [],
      plan: [
        { content: 'Audit mobile authz', priority: 'high', status: 'completed' },
        { content: 'Run unit & E2E verification', priority: 'high', status: 'in_progress' },
      ],
      commands: [],
      config: { modes: null, options: [], models: null },
      info: { title: 'Mobile Authz Refactor', updatedAt: null, usage: null },
      agent: {
        protocolVersion: 1,
        agentInfo: { name: 'claude', title: 'Claude Code', version: '1.0' },
        promptCapabilities: {
          image: opts.imageCapability !== false,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true },
        loadSession: true,
        authMethods: [],
        systemPrompt: { append: true, override: false },
        logout: false,
      },
      connection: {
        preference: 'v1',
        requested: 1,
        version: 1,
        generation: 1,
        transport: 'stdio',
        target: 'local',
        downgrade: null,
        limits: [],
      },
      foreground: {
        state: 'requires_action',
        stopReason: null,
        insertion: { state: 'none', messageId: null, idempotencyKey: null },
      },
      background: { known: false, items: [] },
      media: [],
      diagnostics: [],
      lastTurnReason: '',
      endReason: '',
      seq: 12,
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
      queue: {
        items: [
          { id: 'q-1', text: 'Then summarize diff changes', attachments: [] },
        ],
        paused: false,
        error: '',
      },
      suggestions: [],
      autoApprove: false,
      autoApproveToggle: true,
      ...(opts.acpMainOverride ?? {}),
    };

    const acpSessionHostB: any = {
      ...acpSessionA,
      id: 'acp-macmini',
      directory: '/Users/dev/mac-service',
      state: 'ready',
      pending: [],
      timeline: [
        {
          kind: 'message',
          id: 'm-b-1',
          role: 'agent',
          text: 'MacMini-Build workspace ready',
          truncated: false,
          turnId: 't-b',
          subagent: null,
        },
      ],
      info: { title: 'MacMini Release Pipeline', updatedAt: null, usage: null },
    };

    const ptySessionA: any = {
      id: 'pty-main',
      toolId: 'codex',
      projectId: 'proj-cliora',
      directory: '/srv/project/cliora',
      mode: 'normal',
      running: true,
      exitCode: null,
      startedAt: 1765599500,
    };

    let ptyGrid: any = {
      session_id: 'pty-main',
      cols: 120,
      rows: 36,
      owner: { mode: 'desktop' },
    };

    let unattachedRemote: any[] = [
      {
        interaction: 'terminal',
        controlled: true,
        remoteSessionId: 'rem-ssh-01',
        projectId: 'remote:gpu-proj',
        targetId: 'prod-gpu',
        toolId: 'claude',
        directory: '/workspace/train-pipeline',
        mode: 'normal',
        startedAt: 1765590000,
        lastSeenAt: 1765600000,
      },
      ...(opts.extraUnattachedRemote ?? []),
    ];

    const secretNotices: any[] = opts.emptyAttention
      ? []
      : [
          {
            aliases: ['PROD_OPENAI_KEY', 'GITHUB_PAT'],
            source: 'claude-code',
            expires_at: Math.floor(Date.now() / 1000) + 180,
            session_id: 'acp-main',
          },
        ];

    const attentionHostA: any[] = opts.emptyAttention
      ? []
      : [
      {
        item_id: 'attn-fail',
        kind: 'failure',
        session_id: 'acp-main',
        session_kind: 'acp',
        host_label: 'prod-gpu',
        target_id: 'prod-gpu',
        title: 'GPU Worker Lint Failure',
        project_name: 'train-pipeline',
        tool_id: 'codex',
        summary: 'eslint exited with code 2',
        pending_count: 1,
        updated_at: 1765600010,
      },
      {
        item_id: 'attn-answer',
        kind: 'answer',
        session_id: 'acp-main',
        session_kind: 'acp',
        host_label: 'local',
        target_id: null,
        title: 'Mobile Authz Refactor',
        project_name: 'cliora',
        tool_id: 'claude',
        summary: 'Choose target deployment environment',
        pending_count: 1,
        updated_at: 1765600050,
      },
      {
        item_id: 'attn-approval',
        kind: 'approval',
        session_id: 'acp-main',
        session_kind: 'acp',
        host_label: 'local',
        target_id: null,
        title: 'Mobile Authz Refactor',
        project_name: 'cliora',
        tool_id: 'claude',
        summary: 'Run cargo test & read authz.rs',
        pending_count: 2,
        updated_at: 1765600080,
      },
    ];

    let quotaItems: any[] = [
      {
        queryId: 'q-claude',
        name: 'Claude Pro Quota',
        toolId: 'claude',
        supported: true,
        status: 'ok',
        enabled: true,
        cache: {
          queryId: 'q-claude',
          generation: 1,
          attemptedAt: '2026-12-13T10:00:00Z',
          errors: [],
          success: {
            source: 'official',
            attemptedAt: '2026-12-13T10:00:00Z',
            measuredAt: '2026-12-13T10:00:00Z',
            result: {
              schemaVersion: 1,
              status: 'success',
              errors: [],
              metrics: [
                {
                  id: 'm1',
                  label: '5h Rolling Window',
                  subject: 'plan',
                  subjectId: null,
                  unit: { kind: 'requests' },
                  used: 38,
                  remaining: 62,
                  total: 100,
                  sourcePercent: 38,
                  unlimited: false,
                  expiresAt: null,
                  neverExpires: true,
                  window: null,
                  missingReason: null,
                },
                {
                  id: 'm2',
                  label: 'Weekly Burst Limit',
                  subject: 'plan',
                  subjectId: null,
                  unit: { kind: 'requests' },
                  used: 92,
                  remaining: 8,
                  total: 100,
                  sourcePercent: 92,
                  unlimited: false,
                  expiresAt: null,
                  neverExpires: true,
                  window: null,
                  missingReason: null,
                },
              ],
            },
          },
        },
      },
      {
        queryId: 'q-codex',
        name: 'Codex Quota',
        toolId: 'codex',
        supported: true,
        status: 'error',
        enabled: true,
        cache: {
          queryId: 'q-codex',
          generation: 1,
          attemptedAt: '2026-12-13T09:50:00Z',
          success: null,
          errors: [{ code: 'network', stage: 'http', message: 'Upstream timeout (504)', retryAfterSeconds: 30, metricId: null }],
        },
      },
      {
        queryId: null,
        name: 'Aider CLI',
        toolId: 'aider',
        supported: false,
        status: 'unsupported',
        reason: 'CLI adapter does not support official quota queries',
        cache: null,
      },
    ];

    const recentHistory: any[] = [
      {
        id: 'hist-1',
        toolId: 'claude',
        nativeId: 'nat-hist-1',
        title: 'Implement E2EE relay handshake',
        cwd: '/srv/project/cliora',
        model: 'claude-sonnet-4',
        projectId: 'proj-cliora',
        startedAt: 1765580000000,
        updatedAt: 1765590000000,
        favorite: false,
        partial: false,
        stale: false,
        messageCount: 14,
        usageCount: 6,
      },
      {
        id: 'hist-2',
        toolId: 'codex',
        nativeId: 'nat-hist-2',
        title: 'Fix SQLite v43 migration',
        cwd: '/srv/project/cliora',
        model: 'gpt-5-codex',
        projectId: 'proj-cliora',
        startedAt: 1765570000000,
        updatedAt: 1765575000000,
        favorite: false,
        partial: false,
        stale: false,
        messageCount: 8,
        usageCount: 3,
      },
    ];

    const searchedOnlyHistory: any = {
      id: 'hist-search-only',
      toolId: 'codex',
      nativeId: 'nat-search-99',
      title: 'Deep archive memory cleanup',
      cwd: '/srv/project/archive-service',
      model: 'gpt-5-codex',
      projectId: 'proj-archive',
      startedAt: 1765500000000,
      updatedAt: 1765510000000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 5,
      usageCount: 2,
    };

    const remoteHistorySession: any = {
      id: 'hist-remote-gpu',
      toolId: 'claude',
      nativeId: 'nat-remote-gpu-7',
      title: 'GPU checkpoint evaluation',
      cwd: '/workspace/train-pipeline',
      model: 'claude-sonnet-4',
      projectId: 'remote:gpu-proj',
      startedAt: 1765560000000,
      updatedAt: 1765565000000,
      favorite: false,
      partial: false,
      stale: false,
      messageCount: 11,
      usageCount: 4,
    };

    const allSearchableHistory: any[] = [
      ...recentHistory,
      searchedOnlyHistory,
      remoteHistorySession,
      ...(opts.extraHistorySessions ?? []),
    ];

    const usageReport = opts.usageReportOverride ?? {
      generatedAt: 1765600000000,
      from: 1765000000000,
      to: 1765600000000,
      bucket: 'day',
      currency: 'USD',
      totals: {
        requests: 42,
        usageRecords: 42,
        unknownRequestRecords: 0,
        sessions: 9,
        input: 120000,
        cacheRead: 30000,
        cacheWrite: 10000,
        output: 45000,
        total: 205000,
        cost: 3.45,
        unpricedTokens: 0,
      },
      previous: null,
      timeline: [],
      byTool: [
        { key: 'claude', label: 'Claude Code', toolId: 'claude', model: null, projectId: null, priced: true, totals: { requests: 28, usageRecords: 28, unknownRequestRecords: 0, sessions: 6, input: 80000, cacheRead: 20000, cacheWrite: 5000, output: 30000, total: 135000, cost: 2.3, unpricedTokens: 0 } },
        { key: 'codex', label: 'Codex', toolId: 'codex', model: null, projectId: null, priced: true, totals: { requests: 14, usageRecords: 14, unknownRequestRecords: 0, sessions: 3, input: 40000, cacheRead: 10000, cacheWrite: 5000, output: 15000, total: 70000, cost: 1.15, unpricedTokens: 0 } },
      ],
      byModel: [
        { key: 'claude-sonnet-4', label: 'claude-sonnet-4', toolId: 'claude', model: 'claude-sonnet-4', projectId: null, priced: true, totals: { requests: 28, usageRecords: 28, unknownRequestRecords: 0, sessions: 6, input: 80000, cacheRead: 20000, cacheWrite: 5000, output: 30000, total: 135000, cost: 2.3, unpricedTokens: 0 } },
      ],
      byProject: [],
      topSessions: [],
      models: ['claude-sonnet-4'],
      untimedRequests: 0,
      duplicateRequests: 0,
      partialSessions: 0,
      staleSessions: 0,
      mixedCurrency: false,
      latestEventAt: 1765600000000,
      priceSources: ['builtin'],
      scans: [],
    };

    const extraAcpSessions: Record<string, any> = {};
    for (const extraAcp of opts.extraAcpSessions ?? []) {
      if (extraAcp?.id) {
        extraAcpSessions[extraAcp.id] = extraAcp;
      }
    }
    const extraPtySessions: Record<string, any> = {};
    for (const extraPty of opts.extraPtySessions ?? []) {
      if (extraPty?.id) {
        extraPtySessions[extraPty.id] = extraPty;
      }
    }
    let deferredMethod = '';
    let finishRequest: ((fail?: boolean) => void) | null = null;
    let loseNextAck = '';
    const deferredConnectResolvers: Array<() => void> = [];
    const deferredOverviewResolvers: Array<() => void> = [];

    const findAcp = (id: string) => {
      if (id === acpSessionA.id) return acpSessionA;
      if (id === acpSessionHostB.id) return acpSessionHostB;
      return extraAcpSessions[id];
    };

    let forkCounter = 0;

    const handleRpc = async (request: { method: string; params?: any }, targetHostId?: string | null) => {
      const effectiveHostId = targetHostId ?? activeHostId;
      rpcLog.push({ ...request, hostId: effectiveHostId, explicitHostId: targetHostId });
      if (deferredMethod === request.method) {
        deferredMethod = '';
        await new Promise<void>((resolve, reject) => {
          finishRequest = (fail) => {
            finishRequest = null;
            if (fail) reject({ code: 'timeout', message: 'timeout' });
            else resolve();
          };
        });
      }
      const { method, params } = request;
      if (opts.unsupportedMethods?.includes(method)) {
        throw {
          code: 'invalid_request',
          message: `Invalid wire request payload: unknown variant \`${method}\``,
          retryable: false,
        };
      }
      switch (method) {
        case 'attention_list': {
          if (effectiveHostId === hostB.hostId) {
            return {
              kind: 'attention_list',
              payload: { items: [...attentionHostB], secret_notices: [...secretNoticesHostB] },
            };
          }
          return {
            kind: 'attention_list',
            payload: { items: [...attentionHostA], secret_notices: [...secretNotices] },
          };
        }
        case 'workbench_snapshot': {
          if (effectiveHostId === hostB.hostId) {
            return {
              kind: 'workbench_snapshot',
              payload: {
                host_id: hostB.hostId,
                host_name: hostB.hostName,
                generated_at: 1765600000,
                attention: [...attentionHostB],
                secret_notices: [...secretNoticesHostB],
                acp_sessions: [acpSessionHostB],
                pty_sessions: [],
                pty_grids: [],
                unattached_remote_sessions: [],
              },
            };
          }
          return {
            kind: 'workbench_snapshot',
            payload: {
              host_id: hostA.hostId,
              host_name: hostA.hostName,
              generated_at: 1765600000,
              attention: attentionHostA,
              secret_notices: secretNotices,
              acp_sessions: [acpSessionA, ...Object.values(extraAcpSessions)],
              pty_sessions: [ptySessionA, ...Object.values(extraPtySessions)],
              pty_grids: [ptyGrid],
              unattached_remote_sessions: unattachedRemote,
            },
          };
        }
        case 'acp_get_snapshot': {
          const snap = findAcp(params.session_id);
          if (!snap) {
            throw { code: 'not_found', message: `ACP session not found: ${params.session_id}`, retryable: false };
          }
          return { kind: 'acp_snapshot', payload: { session: structuredClone(snap) } };
        }
        case 'acp_respond_batch_permission': {
          const settledIds = new Set((params.decisions ?? []).map((d: any) => d.request_id));
          acpSessionA.pending = acpSessionA.pending.filter((id: string) => !settledIds.has(id));
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_respond_permission': {
          acpSessionA.pending = acpSessionA.pending.filter((id: string) => id !== params.request_id);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_respond_access': {
          acpSessionA.pending = acpSessionA.pending.filter((id: string) => id !== params.request_id);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_respond_elicitation': {
          acpSessionA.pending = acpSessionA.pending.filter((id: string) => id !== params.request_id);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_send_prompt': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.state = 'running';
          target.timeline.push({
            kind: 'message',
            id: `m-user-${Date.now()}-${rpcLog.length}`,
            role: 'user',
            text: params.text,
            truncated: false,
            turnId: `turn-${rpcLog.length}`,
            subagent: null,
            attachments: (params.attachments ?? []).map((a: any) => ({
              type: a.type,
              name: a.path || a.mime_type || 'attachment',
              delivery: null,
            })),
          });
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_stop_turn': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.state = 'ready';
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_force_stop': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.state = 'ready';
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_list_files': {
          const allFiles = [
            'src/authz.rs',
            'src/notify.rs',
            'mobile-app/src/App.tsx',
            'mobile-app/src/components/AcpSessionView.tsx',
          ];
          const q = String(params?.query ?? '').toLowerCase();
          const files = allFiles.filter((f) => !q || f.toLowerCase().includes(q));
          return {
            kind: 'acp_files',
            payload: { files: { files, truncated: false, source: 'local' } },
          };
        }
        case 'acp_get_media': {
          const isAudio = String(params?.media_id ?? '').startsWith('aud');
          return {
            kind: 'acp_media',
            payload: isAudio
              ? { mime_type: 'audio/wav', data_base64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=' }
              : {
                  mime_type: 'image/png',
                  data_base64:
                    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                },
          };
        }
        case 'acp_set_mode': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          if (target.config?.modes) {
            target.config.modes.currentModeId = params.mode_id;
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_set_config': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          if (Array.isArray(target.config?.options) && target.config.options.length > 0) {
            target.config.options = target.config.options.map((opt: any) =>
              opt.id === params.config_id ? { ...opt, currentValue: params.value } : opt,
            );
          } else if (target.config?.models) {
            target.config.models.currentModelId = params.value;
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_cancel_work_item': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.timeline = target.timeline.map((item: any) =>
            item.id === params.target || item.callId === params.target
              ? { ...item, status: 'cancelled' }
              : item,
          );
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_kill_terminal': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.terminals = (target.terminals ?? []).map((term: any) =>
            term.terminalId === params.terminal_id
              ? { ...term, released: true, exitStatus: { exitCode: 137, signal: 'SIGKILL' } }
              : term,
          );
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_reconnect': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.state = 'ready';
          target.endReason = '';
          return { kind: 'acp_snapshot', payload: { session: structuredClone(target) } };
        }
        case 'acp_resume_session': {
          const target = findAcp(params.session_id) ?? acpSessionA;
          target.state = 'ready';
          target.endReason = '';
          target.resume = 'resumed';
          return { kind: 'acp_snapshot', payload: { session: structuredClone(target) } };
        }
        case 'acp_close': {
          delete extraAcpSessions[params.session_id];
          if (params.session_id === acpSessionA.id) {
            acpSessionA.state = 'closed';
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_fork_session': {
          const source = findAcp(params.session_id) ?? acpSessionA;
          forkCounter += 1;
          const forkedId = `acp-fork-${forkCounter}`;
          const forked = structuredClone(source);
          forked.id = forkedId;
          forked.state = 'ready';
          forked.pending = [];
          forked.info = {
            ...(forked.info ?? { updatedAt: null, usage: null }),
            title: `${source.info?.title || 'Forked'} (Fork ${forkCounter})`,
          };
          if (params.initial_prompt?.text) {
            forked.timeline.push({
              kind: 'message',
              id: `m-fork-prompt-${forkCounter}`,
              role: 'user',
              text: params.initial_prompt.text,
              truncated: false,
              turnId: `turn-fork-${forkCounter}`,
              subagent: null,
            });
          }
          extraAcpSessions[forkedId] = forked;
          return { kind: 'acp_snapshot', payload: { session: structuredClone(forked) } };
        }
        case 'acp_queue_add': {
          acpSessionA.queue.items.push({
            id: `q-${acpSessionA.queue.items.length + 1}`,
            text: params.text,
            attachments: [],
          });
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_queue_update': {
          acpSessionA.queue.items = acpSessionA.queue.items.map((item: any) =>
            item.id === params.item_id ? { ...item, text: params.text } : item,
          );
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_queue_remove': {
          acpSessionA.queue.items = acpSessionA.queue.items.filter((i: any) => i.id !== params.item_id);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_queue_set_paused': {
          acpSessionA.queue.paused = Boolean(params.paused);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_queue_send_now': {
          acpSessionA.queue.items = acpSessionA.queue.items.filter((i: any) => i.id !== params.item_id);
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_get_worktree_diff':
          return {
            kind: 'acp_worktree_diff',
            payload: {
              diff: {
                available: true,
                reason: null,
                branch: 'feat/mobile-control',
                truncated: false,
                files: opts.worktreeDiffFilesOverride ?? [
                  { path: 'src/authz.rs', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 3, deletions: 1 },
                  { path: 'src/notify.rs', oldPath: null, status: 'add', staged: false, unstaged: true, additions: 4, deletions: 0 },
                ],
              },
            },
          };
        case 'acp_get_worktree_file_diff':
          return {
            kind: 'acp_worktree_file_diff',
            payload: {
              diff:
                params.path === 'src/notify.rs'
                  ? {
                      path: 'src/notify.rs',
                      oldPath: null,
                      change: 'add',
                      oldText: null,
                      newText: 'pub fn send_desensitized() {\n  // zero secret payloads\n}\n',
                      isBinary: false,
                      truncated: false,
                    }
                  : {
                      path: 'src/authz.rs',
                      oldPath: null,
                      change: 'modify',
                      oldText: 'pub fn allow_secret() -> bool {\n  false\n}\n',
                      newText: 'pub fn allow_secret() -> bool {\n  // Prompt Secrets desktop-only red line\n  let very_long_diagnostic_identifier_for_mobile_wrap_verification = "never_allow_mobile_secret";\n  false\n}\n',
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
                path: params.path,
                baseText: 'pub fn allow_secret() -> bool {\n  let mode = "legacy";\n  false\n}\n',
                currentText: 'pub fn allow_secret() -> bool {\n  // Prompt Secrets desktop-only red line\n  let mode = "strict_desktop";\n  let very_long_diagnostic_identifier_for_mobile_wrap_verification = "never_allow_mobile_secret";\n  false\n}\n',
                baseRef: 'blob-base-1',
                currentHash: 'sha256-cur-1',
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
                    promptPreview: 'Refactor remote authz and run tests',
                    createdAtMs: 1765599000000,
                    changedFiles: 2,
                    paths: ['src/authz.rs', 'src/notify.rs'],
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
                path: null,
                hasExternalConflicts: true,
                files: [
                  { path: 'src/authz.rs', action: 'restore', externalModified: true },
                  { path: 'src/notify.rs', action: 'delete', externalModified: false },
                ],
              },
            },
          };
        case 'acp_rewind_checkpoint':
          if (params.target?.kind === 'hunk') {
            return {
              kind: 'acp_hunk_revert_result',
              payload: { status: 'reverted', reason: null, path: params.target.path, undo_id: 'undo-hunk-1' },
            };
          }
          return {
            kind: 'acp_revert_result',
            payload: {
              turn_id: params.target.turn_id,
              restored: ['src/authz.rs'],
              deleted: ['src/notify.rs'],
              undo_id: 'undo-turn-1',
            },
          };
        case 'acp_undo_rewind':
          return {
            kind: 'acp_undo_result',
            payload: { status: 'restored', reason: null, paths: ['src/authz.rs', 'src/notify.rs'] },
          };
        case 'pty_replay':
          return {
            kind: 'pty_replay',
            payload: {
              session_id: params.session_id,
              data_base64: btoa('$ cargo test --workspace\r\nrunning 42 tests... ok\r\n$ '),
              start_offset: 1024,
              end_offset: 1080,
              cols: ptyGrid.cols,
              rows: ptyGrid.rows,
              truncated: true,
              owner: ptyGrid.owner,
            },
          };
        case 'pty_write_input':
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        case 'pty_set_width_mode':
          ptyGrid = {
            session_id: params.session_id,
            cols: params.take_control ? (params.cols ?? 48) : 120,
            rows: params.take_control ? (params.rows ?? 24) : 36,
            owner: params.take_control ? { mode: 'mobile', device_id: 'dev-iphone-1' } : { mode: 'desktop' },
          };
          return { kind: 'pty_grid', payload: ptyGrid };
        case 'pty_resize':
          ptyGrid = {
            ...ptyGrid,
            session_id: params.session_id,
            cols: params.cols ?? ptyGrid.cols,
            rows: params.rows ?? ptyGrid.rows,
          };
          return { kind: 'pty_grid', payload: ptyGrid };
        case 'launch_catalog':
          return {
            kind: 'launch_catalog',
            payload: {
              generated_at: 1765600000,
              home_directory: opts.windowsPaths ? '\\\\?\\C:\\Users\\dev' : '/home/dev',
              projects: [
                {
                  id: 'proj-cliora',
                  name: 'Cliora',
                  path: opts.windowsPaths ? '\\\\?\\C:\\Users\\dev\\cliora' : '/srv/project/cliora',
                  available: true,
                  preferredTool: 'claude',
                  lastOpened: 1765600000,
                  modelOverrides: {},
                  selectedProfiles: {},
                  appliedProfiles: {},
                  reapplyProfiles: {},
                  isRemote: false,
                  worktrees: [
                    {
                      name: 'wt-mobile',
                      branch: 'feat/mobile-control',
                      path: opts.windowsPaths ? '\\\\?\\C:\\Users\\dev\\cliora-wt' : '/srv/project/cliora-wt',
                      current: false,
                    },
                  ],
                },
                {
                  id: 'proj-docs',
                  name: 'Docs Site',
                  path: opts.windowsPaths ? '\\\\?\\UNC\\fileserver\\team\\docs' : '/srv/project/docs',
                  available: true,
                  preferredTool: 'codex',
                  lastOpened: 1765590000,
                  modelOverrides: {},
                  selectedProfiles: {},
                  appliedProfiles: {},
                  reapplyProfiles: {},
                  isRemote: false,
                  worktrees: [],
                  worktreeError: 'Not a git repository',
                },
              ],
              workspaces: [
                {
                  id: 'ws-platform',
                  name: 'Platform Workspace',
                  revision: 1,
                  manifestPath: null,
                  manifestRevision: null,
                  error: null,
                  repositories: [
                    {
                      id: 'repo-api',
                      name: 'api-gateway',
                      favorite: false,
                      locations: [
                        {
                          id: 'loc-api',
                          hostId: 'local',
                          path: '/srv/ws/api-gateway',
                          projectId: null,
                          targetId: null,
                          available: true,
                          kind: 'repository',
                          reason: null,
                          worktrees: [
                            { name: 'api-gateway', branch: 'main', path: '/srv/ws/api-gateway', current: true },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
              presets: [
                {
                  id: 'preset-strict',
                  name: 'Strict Review Preset',
                  protocol: 'v1',
                  additionalDirectories: [],
                  systemPrompt: null,
                  mcpServers: [],
                  endpointId: null,
                  updatedAt: 1765600000,
                },
                ...(opts.extraPresets ?? []),
              ],
              adapters: [
                {
                  descriptor: { id: 'claude', name: 'Claude Code' },
                  installed: true,
                  acpSupported: true,
                  yoloSupported: true,
                  launchSupported: true,
                },
                {
                  descriptor: { id: 'codex', name: 'Codex CLI' },
                  installed: true,
                  acpSupported: true,
                  yoloSupported: true,
                  launchSupported: true,
                },
                {
                  descriptor: { id: 'aider', name: 'Aider' },
                  installed: true,
                  acpSupported: false,
                  acpReason: 'Aider only supports interactive PTY terminal',
                  yoloSupported: false,
                  launchSupported: true,
                },
                {
                  descriptor: { id: 'kiro', name: 'Kiro CLI' },
                  installed: false,
                  acpSupported: true,
                  yoloSupported: false,
                  launchSupported: true,
                },
                ...(opts.extraAdapters ?? []),
              ],
              remote_targets: [
                {
                  id: 'prod-gpu',
                  name: 'Prod GPU',
                  host: '10.0.0.9',
                  port: 22,
                  user: 'ml',
                  authMethod: 'key',
                  enabled: true,
                  createdAt: 1765500000,
                  updatedAt: 1765500000,
                  projects: [
                    {
                      id: 'gpu-proj',
                      targetId: 'prod-gpu',
                      name: 'Train Pipeline',
                      path: '/workspace/train-pipeline',
                      updatedAt: 1765500000,
                      remoteProjectKey: 'remote:gpu-proj',
                    },
                  ],
                },
              ],
              acp_config_catalog: [
                {
                  toolId: 'claude',
                  protocol: 'v1',
                  selectors: [
                    {
                      selector: 'mode',
                      configId: null,
                      options: [
                        { value: 'architect', name: 'Architect' },
                        { value: 'code', name: 'Code' },
                      ],
                    },
                    {
                      selector: 'model',
                      configId: 'model',
                      options: [
                        { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
                        { value: 'claude-opus-4', name: 'Claude Opus 4' },
                        ...(opts.extraModelOptions ?? []),
                      ],
                    },
                    {
                      selector: 'thought_level',
                      configId: 'reasoning',
                      options: [
                        { value: 'medium', name: 'Medium' },
                        { value: 'high', name: 'High' },
                      ],
                    },
                  ],
                  updatedAt: 1765600000000,
                },
              ],
            },
          };
        case 'list_directories': {
          const reqPath = String(params?.path ?? '').trim();
          const reqTarget = params?.target_id ?? null;
          if (reqTarget === 'prod-gpu') {
            if (!reqPath || reqPath === '/workspace' || reqPath === '/workspace/train-pipeline') {
              return {
                kind: 'directories',
                payload: {
                  parent: '/workspace/train-pipeline',
                  items: ['/workspace/train-pipeline/models'],
                  truncated: false,
                  is_git_repo: true,
                },
              };
            }
          }
          if (opts.windowsPaths) {
            const norm = reqPath.replace(/^\\\\\?\\/, '');
            if (!norm || norm === 'C:\\Users\\dev' || norm === 'C:/Users/dev') {
              return {
                kind: 'directories',
                payload: {
                  parent: '\\\\?\\C:\\Users\\dev',
                  items: ['\\\\?\\C:\\Users\\dev\\cliora', '\\\\?\\C:\\Users\\dev\\notes'],
                  truncated: false,
                  is_git_repo: false,
                  drives: ['C:\\', 'D:\\'],
                },
              };
            }
            if (norm.toUpperCase() === 'C:\\' || norm.toUpperCase() === 'C:' || norm.toUpperCase() === 'C:/') {
              return {
                kind: 'directories',
                payload: {
                  parent: '\\\\?\\C:\\',
                  items: ['\\\\?\\C:\\Users'],
                  truncated: false,
                  is_git_repo: false,
                  drives: ['C:\\', 'D:\\'],
                },
              };
            }
            if (norm.toUpperCase() === 'D:\\' || norm.toUpperCase() === 'D:' || norm.toUpperCase() === 'D:/') {
              return {
                kind: 'directories',
                payload: {
                  parent: '\\\\?\\D:\\',
                  items: ['\\\\?\\D:\\work-repo'],
                  truncated: false,
                  is_git_repo: false,
                  drives: ['C:\\', 'D:\\'],
                },
              };
            }
            if (norm.toLowerCase() === 'd:\\work-repo' || norm.toLowerCase() === 'd:/work-repo') {
              return {
                kind: 'directories',
                payload: {
                  parent: '\\\\?\\D:\\work-repo',
                  items: [],
                  truncated: false,
                  is_git_repo: true,
                  drives: ['C:\\', 'D:\\'],
                },
              };
            }
          }
          if (opts.failInitialListDirectories && (!reqPath || reqPath === '~' || reqPath === '/home/dev')) {
            throw {
              code: 'not_found',
              message: 'Directory not found or host unreachable: /home/dev',
              retryable: false,
            };
          }
          if (reqPath === '/nonexistent/path') {
            throw {
              code: 'not_found',
              message: 'Directory does not exist: /nonexistent/path',
              retryable: false,
            };
          }
          if (!reqPath || reqPath === '~' || reqPath === '/home/dev') {
            return {
              kind: 'directories',
              payload: {
                parent: '/home/dev',
                items: ['/home/dev/sandbox-repo', '/home/dev/notes'],
                truncated: false,
                is_git_repo: false,
              },
            };
          }
          if (reqPath === '/home/dev/sandbox-repo') {
            return {
              kind: 'directories',
              payload: {
                parent: '/home/dev/sandbox-repo',
                items: ['/home/dev/sandbox-repo/src'],
                truncated: false,
                is_git_repo: true,
              },
            };
          }
          return {
            kind: 'directories',
            payload: {
              parent: reqPath,
              items: [],
              truncated: false,
              is_git_repo: false,
            },
          };
        }
        case 'worktree_base_preview': {
          return {
            kind: 'worktree_base_preview',
            payload: {
              preview: {
                kind: params?.base?.kind ?? 'default',
                reference: params?.base?.reference ?? 'origin/main',
                commit: 'a1b2c3d4e5f6',
                shortCommit: 'a1b2c3d',
                remote: 'origin',
                branch: 'main',
                proposedBranch: 'feat/isolated-task',
                degraded: null,
                candidates: ['origin/main', 'main', 'develop'],
                available: true,
                reason: null,
              },
            },
          };
        }
        case 'launch_session': {
          const isTerminal = params.request.interaction === 'terminal';
          if (isTerminal) {
            const newId = params.request.resume_native_id ? 'pty-resumed-1' : 'pty-launched-1';
            extraPtySessions[newId] = {
              id: newId,
              toolId: params.request.tool_id,
              projectId: params.request.project_id ?? null,
              directory: params.request.worktree_path || params.request.directory || '/srv/project/cliora',
              mode: params.request.mode ?? 'normal',
              running: true,
              exitCode: null,
            };
            return {
              kind: 'launch_result',
              payload: {
                result: {
                  toolId: params.request.tool_id,
                  projectId: params.request.project_id ?? null,
                  mode: params.request.mode ?? 'normal',
                  terminal: 'workbench',
                  interaction: 'terminal',
                  status: 'session_started',
                  sessionId: newId,
                },
              },
            };
          }
          const newId = params.request.resume_native_id ? 'acp-resumed-1' : 'acp-launched-1';
          extraAcpSessions[newId] = {
            ...acpSessionA,
            id: newId,
            state: 'ready',
            pending: [],
            timeline: [
              {
                kind: 'message',
                id: `m-${newId}`,
                role: 'agent',
                text: params.request.resume_native_id
                  ? `Resumed native session ${params.request.resume_native_id}`
                  : `Started new session in ${params.request.worktree_path || params.request.directory}`,
                truncated: false,
                turnId: 't-new',
                subagent: null,
              },
            ],
            info: {
              title: params.request.resume_native_id ? 'Resumed Session' : 'Quick Launched Session',
              updatedAt: null,
              usage: null,
            },
          };
          return {
            kind: 'launch_result',
            payload: {
              result: {
                toolId: params.request.tool_id,
                projectId: params.request.project_id ?? null,
                mode: params.request.mode ?? 'normal',
                terminal: 'workbench',
                interaction: params.request.interaction,
                status: 'acp_started',
                sessionId: newId,
              },
            },
          };
        }
        case 'attach_remote_session': {
          unattachedRemote = unattachedRemote.filter((r) => r.remoteSessionId !== params.remote_session_id);
          const attachedId = 'pty-ssh-attached';
          extraPtySessions[attachedId] = {
            id: attachedId,
            toolId: 'claude',
            projectId: 'remote:gpu-proj',
            directory: '/workspace/train-pipeline',
            mode: 'normal',
            running: true,
            exitCode: null,
          };
          return {
            kind: 'launch_result',
            payload: {
              result: {
                toolId: 'claude',
                projectId: 'remote:gpu-proj',
                mode: 'normal',
                terminal: 'workbench',
                interaction: 'terminal',
                status: 'session_started',
                sessionId: attachedId,
              },
            },
          };
        }
        case 'overview_refresh_quota': {
          quotaItems = quotaItems.map((q) =>
            q.queryId === 'q-codex'
              ? {
                  ...q,
                  status: 'ok',
                  cache: {
                    ...q.cache,
                    errors: [],
                    success: {
                      source: 'official',
                      attemptedAt: '2026-12-13T10:12:00Z',
                      measuredAt: '2026-12-13T10:12:00Z',
                      result: {
                        schemaVersion: 1,
                        status: 'success',
                        errors: [],
                        metrics: [
                          {
                            id: 'codex-m1',
                            label: 'Daily Allowance',
                            subject: 'plan',
                            subjectId: null,
                            unit: { kind: 'requests' },
                            used: 12,
                            remaining: 88,
                            total: 100,
                            sourcePercent: 12,
                            unlimited: false,
                            expiresAt: null,
                            neverExpires: true,
                            window: null,
                            missingReason: null,
                          },
                        ],
                      },
                    },
                  },
                }
              : q,
          );
          return { kind: 'overview_quota', payload: { items: quotaItems, synced_at: 1765600200 } };
        }
        case 'overview_history_list': {
          const q = (params?.query ?? '').toLowerCase();
          const tool = params?.tool_id ?? '';
          const filtered = allSearchableHistory.filter(
            (h) =>
              (!tool || h.toolId === tool) &&
              (!q || h.title.toLowerCase().includes(q)),
          );
          return { kind: 'overview_history_list', payload: { items: filtered, total: filtered.length, failures: [] } };
        }
        case 'overview_history_detail': {
          const session = allSearchableHistory.find((h) => h.id === params.session_id) ?? recentHistory[0];
          return {
            kind: 'overview_history_detail',
            payload: {
              detail: {
                session,
                messages: [
                  { id: 'hm-1', role: 'user', text: 'Implement relay framing', timestamp: 1765580000000 },
                  { id: 'hm-2', role: 'assistant', text: 'Done with ChaCha20-Poly1305 AEAD and anti-replay counters.', timestamp: 1765580060000 },
                ],
                usage: [],
                totals: usageReport.totals,
                resumeReason: null,
              },
            },
          };
        }
        case 'overview_usage_report':
          return { kind: 'overview_usage_report', payload: { report: usageReport, synced_at: 1765600100 } };
        case 'acp_subagent_history': {
          const childId = String(params?.child_session_id ?? '');
          const offset = Number(params?.offset ?? 0);
          const entry = opts.subagentHistoryByChild?.[childId];
          if (entry) {
            const allItems = entry.items ?? [];
            const pageItems = offset > 0 ? allItems.slice(offset) : allItems.slice(0, entry.nextOffset ?? allItems.length);
            const hasMore = entry.nextOffset != null && offset === 0 && allItems.length > entry.nextOffset;
            return {
              kind: 'acp_subagent_history',
              payload: {
                sessionId: params.session_id,
                childSessionId: childId,
                items: pageItems,
                totalItems: entry.totalItems ?? allItems.length,
                nextOffset: hasMore ? entry.nextOffset : null,
                truncated: Boolean(entry.truncated),
                error: entry.error ?? null,
              },
            };
          }
          return {
            kind: 'acp_subagent_history',
            payload: {
              sessionId: params.session_id,
              childSessionId: childId,
              items: [],
              totalItems: 0,
              nextOffset: null,
              truncated: false,
              error: null,
            },
          };
        }
        case 'prompts_list': {
          const allPrompts = opts.prompts ?? [
            {
              id: 'pr-review',
              title: 'Security Code Review',
              preview: 'Audit authz boundaries and secret redaction',
              body: 'Please review the changed files for authz regressions and verify {{cliora-secret:PROD_API_KEY}} is never logged.',
              tags: ['security', 'review'],
              favorite: true,
              updated_at: 1765600000,
              has_secret_refs: true,
            },
            {
              id: 'pr-tests',
              title: 'Add Regression Tests',
              preview: 'Write focused unit and UI tests',
              body: 'Add minimal regression tests covering the bug fix and edge cases.',
              tags: ['testing'],
              favorite: false,
              updated_at: 1765590000,
              has_secret_refs: false,
            },
          ];
          const q = String(params?.query ?? '').trim().toLowerCase();
          const filtered = allPrompts.filter(
            (p) => !q || `${p.title} ${p.preview} ${(p.tags ?? []).join(' ')}`.toLowerCase().includes(q),
          );
          return {
            kind: 'prompts_list',
            payload: {
              items: filtered.map((p) => ({
                id: p.id,
                title: p.title,
                preview: p.preview,
                tags: p.tags ?? [],
                favorite: Boolean(p.favorite),
                updated_at: p.updated_at ?? 1765600000,
                has_secret_refs: Boolean(p.has_secret_refs),
              })),
              total: filtered.length,
            },
          };
        }
        case 'prompts_get': {
          const allPrompts = opts.prompts ?? [
            {
              id: 'pr-review',
              title: 'Security Code Review',
              preview: 'Audit authz boundaries and secret redaction',
              body: 'Please review the changed files for authz regressions and verify {{cliora-secret:PROD_API_KEY}} is never logged.',
              tags: ['security', 'review'],
              favorite: true,
              updated_at: 1765600000,
              has_secret_refs: true,
            },
            {
              id: 'pr-tests',
              title: 'Add Regression Tests',
              preview: 'Write focused unit and UI tests',
              body: 'Add minimal regression tests covering the bug fix and edge cases.',
              tags: ['testing'],
              favorite: false,
              updated_at: 1765590000,
              has_secret_refs: false,
            },
          ];
          const found = allPrompts.find((p) => p.id === params?.id);
          if (!found) {
            throw { code: 'not_found', message: `Prompt not found: ${params?.id}`, retryable: false };
          }
          return {
            kind: 'prompts_get',
            payload: {
              id: found.id,
              title: found.title,
              body: found.body,
              tags: found.tags ?? [],
              updated_at: found.updated_at ?? 1765600000,
              has_secret_refs: Boolean(found.has_secret_refs),
            },
          };
        }
        case 'notify_channels_status': {
          const hid = effectiveHostId ?? hostA.hostId;
          const configured = opts.notifyChannelsByHost?.[hid] ?? {
            always_external: false,
            channels: [
              {
                id: 'ch-bark',
                name: 'My Bark Phone',
                kind: 'bark',
                enabled: true,
                redacted_target: 'https://api.day.app/***',
                last_sent_at: 1765600000,
                last_status: 'ok',
                last_error: null,
              },
            ],
          };
          return { kind: 'notify_channels_status', payload: configured };
        }
        case 'notify_channel_test': {
          const hid = effectiveHostId ?? hostA.hostId;
          const targetHost = hosts.find((h) => h.hostId === hid) ?? hostA;
          const effPerm = connStatusByHost[hid]?.permission ?? targetHost.permission;
          if (effPerm !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot trigger test push', retryable: false };
          }
          return {
            kind: 'notify_channel_test',
            payload: { ok: true, status_code: 200, error: null },
          };
        }
        // --- M2 R2 Git Delivery ---
        case 'git_delivery_status': {
          if ((window as any).__gitStatus) {
            return { kind: 'git_delivery_status', payload: { status: (window as any).__gitStatus } };
          }
          const baseStatus = opts.gitDeliveryStatusOverride === null
            ? { available: false, reason: 'not_a_git_repo', detachedHead: false, ahead: 0, behind: 0, isLinkedWorktree: false, stagedFiles: [], unstagedFiles: [], untrackedFiles: [], conflictedFiles: [], recentCommits: [] }
            : {
                available: true,
                reason: null,
                repoRoot: '/srv/project/cliora',
                branch: 'feat/mobile-m2',
                detachedHead: false,
                headOid: 'abc1234def5678',
                indexRevision: 'index-a',
                worktreeRevision: (window as any).__worktreeRevision ?? 'files-a',
                upstream: 'origin/feat/mobile-m2',
                remoteName: 'origin',
                remoteUrl: 'https://github.com/cliora/cliora.git',
                ahead: 2,
                behind: 1,
                inProgressOp: null,
                isLinkedWorktree: true,
                mainCheckout: '/srv/project/cliora',
                defaultBaseBranch: 'main',
                stagedFiles: [{ path: 'src/staged.ts', code: 'M', origPath: null }],
                unstagedFiles: [{ path: 'src/app.ts', code: 'M', origPath: null }],
                untrackedFiles: [],
                conflictedFiles: [],
                recentCommits: [
                  { oid: 'abc1234def5678', shortOid: 'abc1234', subject: 'feat: mobile M2', author: 'Dev', relativeTime: '5m ago' },
                ],
                prCli: 'gh',
                webPrUrl: 'https://github.com/cliora/cliora/compare/main...feat/mobile-m2',
                ...(opts.gitDeliveryStatusOverride ?? {}),
              };
          return { kind: 'git_delivery_status', payload: { status: baseStatus } };
        }
        case 'git_stage': {
          if (hostA.permission !== 'control' || !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required', retryable: false };
          }
          const response = {
            kind: 'git_delivery_status',
            payload: {
              status: {
                available: true,
                branch: 'feat/mobile-m2',
                detachedHead: false,
                ahead: 2,
                behind: 1,
                isLinkedWorktree: true,
                defaultBaseBranch: 'main',
                remoteName: 'origin',
                upstream: 'origin/feat/mobile-m2',
                indexRevision: 'index-b',
                worktreeRevision: 'files-b',
                stagedFiles: params.unstage
                  ? []
                  : [
                      { path: 'src/staged.ts', code: 'M', origPath: null },
                      { path: 'src/app.ts', code: 'M', origPath: null },
                    ],
                unstagedFiles: params.unstage ? [{ path: 'src/app.ts', code: 'M', origPath: null }] : [],
                untrackedFiles: [],
                conflictedFiles: [],
                recentCommits: [],
                prCli: 'gh',
                webPrUrl: 'https://github.com/cliora/cliora/compare/main...feat/mobile-m2',
              },
            },
          };
          (window as any).__gitStatus = response.payload.status;
          return response;
        }
        case 'git_commit': {
          if (hostA.permission !== 'control' || !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required', retryable: false };
          }
          const response = {
            kind: 'git_commit_result',
            payload: {
              result: {
                oid: 'deadbeef1234',
                shortOid: 'deadbee',
                title: params.title,
                status: {
                  available: true,
                  branch: 'feat/mobile-m2',
                  detachedHead: false,
                  ahead: 3,
                  behind: 1,
                  isLinkedWorktree: true,
                  defaultBaseBranch: 'main',
                  remoteName: 'origin',
                  upstream: 'origin/feat/mobile-m2',
                  stagedFiles: [],
                  unstagedFiles: [],
                  untrackedFiles: [],
                  conflictedFiles: [],
                  recentCommits: [
                    { oid: 'deadbeef1234', shortOid: 'deadbee', subject: params.title, author: 'Dev', relativeTime: 'just now' },
                  ],
                  prCli: 'gh',
                  webPrUrl: 'https://github.com/cliora/cliora/compare/main...feat/mobile-m2',
                },
              },
            },
          };
          (window as any).__gitStatus = response.payload.result.status;
          return response;
        }
        case 'git_push': {
          if (hostA.permission !== 'control' || !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required', retryable: false };
          }
          const response = {
            kind: 'git_push_result',
            payload: {
              result: {
                remote: params.remote || 'origin',
                branch: 'feat/mobile-m2',
                upstream: 'origin/feat/mobile-m2',
                remoteUrl: 'https://github.com/cliora/cliora.git',
                webPrUrl: 'https://github.com/cliora/cliora/compare/main...feat/mobile-m2',
                output: 'pushed',
                status: {
                  available: true,
                  branch: 'feat/mobile-m2',
                  detachedHead: false,
                  ahead: 0,
                  behind: 0,
                  isLinkedWorktree: true,
                  defaultBaseBranch: 'main',
                  remoteName: 'origin',
                  upstream: 'origin/feat/mobile-m2',
                  stagedFiles: [],
                  unstagedFiles: [],
                  untrackedFiles: [],
                  conflictedFiles: [],
                  recentCommits: [],
                  prCli: 'gh',
                  webPrUrl: 'https://github.com/cliora/cliora/compare/main...feat/mobile-m2',
                },
              },
            },
          };
          (window as any).__gitStatus = response.payload.result.status;
          return response;
        }
        case 'git_merge_worktree': {
          if (hostA.permission !== 'control' || !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required', retryable: false };
          }
          const isConflict = Boolean(opts.mergeShouldConflict) && !params.keep_conflicts;
          const response = {
            kind: 'git_merge_worktree_result',
            payload: {
              result: {
                outcome: isConflict
                  ? 'conflictAborted'
                  : params.keep_conflicts
                    ? 'conflictKept'
                    : 'merged',
                mode: params.mode,
                sourceBranch: 'feat/mobile-m2',
                targetBranch: params.target_branch || 'main',
                conflictedFiles: isConflict || params.keep_conflicts ? ['src/app.ts'] : [],
                conflictDirectory: params.keep_conflicts ? '/srv/project/cliora' : null,
                aborted: isConflict,
                agentHandoffPrompt: params.keep_conflicts ? 'Please resolve conflict in src/app.ts' : null,
                message: isConflict ? 'Conflict aborted cleanly' : 'Merged into main',
                status: {
                  available: true,
                  branch: 'feat/mobile-m2',
                  detachedHead: false,
                  ahead: 0,
                  behind: 0,
                  isLinkedWorktree: true,
                  defaultBaseBranch: 'main',
                  stagedFiles: [],
                  unstagedFiles: [],
                  untrackedFiles: [],
                  conflictedFiles: [],
                  recentCommits: [],
                  prCli: 'gh',
                  webPrUrl: null,
                },
              },
            },
          };
          (window as any).__gitStatus = response.payload.result.status;
          return response;
        }
        case 'git_create_pr': {
          if (hostA.permission !== 'control' || !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required', retryable: false };
          }
          return {
            kind: 'git_create_pr_result',
            payload: {
              result: {
                created: true,
                cliUsed: 'gh',
                prUrl: 'https://github.com/cliora/cliora/pull/42',
                fallbackWebUrl: null,
                branch: 'feat/mobile-m2',
                message: 'PR #42 created',
              },
            },
          };
        }
        // --- M2 R3 Workspace Read-Only Files ---
        case 'workspace_list_tree': {
          const rel = params.relative_path || '';
          const q = (params.query || '').toLowerCase();
          const allEntries =
            rel === 'src'
              ? [
                  { name: 'app.ts', path: 'src/app.ts', kind: 'file', sizeBytes: 180, hasChildren: null },
                  { name: 'logo.png', path: 'src/logo.png', kind: 'file', sizeBytes: 4096, hasChildren: null },
                  { name: 'huge.log', path: 'src/huge.log', kind: 'file', sizeBytes: 3_500_000, hasChildren: null },
                ]
              : [
                  { name: 'src', path: 'src', kind: 'dir', sizeBytes: null, hasChildren: true },
                  { name: 'README.md', path: 'README.md', kind: 'file', sizeBytes: 64, hasChildren: null },
                ];
          const filtered = q
            ? allEntries.filter((e) => e.name.toLowerCase().includes(q) || e.path.toLowerCase().includes(q))
            : allEntries;
          return {
            kind: 'workspace_tree',
            payload: {
              tree: {
                root: '/srv/project/cliora',
                relativePath: rel,
                entries: filtered,
                truncated: false,
                showHidden: Boolean(params.show_hidden),
              },
            },
          };
        }
        case 'workspace_read_file': {
          const p = params.relative_path;
          if (p.endsWith('.png')) {
            return {
              kind: 'workspace_file',
              payload: {
                file: {
                  path: p,
                  status: 'binary',
                  content: null,
                  sizeBytes: 4096,
                  truncated: false,
                  language: null,
                  reason: 'binary_file',
                },
              },
            };
          }
          if (p.endsWith('.log')) {
            return {
              kind: 'workspace_file',
              payload: {
                file: {
                  path: p,
                  status: 'tooLarge',
                  content: null,
                  sizeBytes: 3_500_000,
                  truncated: true,
                  language: null,
                  reason: 'exceeds_limit',
                },
              },
            };
          }
          return {
            kind: 'workspace_file',
            payload: {
              file: {
                path: p,
                status: 'ok',
                content: [
                  'export function bootMobile() {',
                  '  const targetToken = "cliora_needle";',
                  '  const count = 42;',
                  '  return { targetToken, count };',
                  '}',
                ].join('\n'),
                sizeBytes: 180,
                totalLines: 5,
                startLine: 1,
                endLine: 5,
                truncated: false,
                language: 'typescript',
                reason: null,
              },
            },
          };
        }
        // --- M2 R6 Session Maintenance ---
        case 'acp_compact': {
          if (hostA.permission !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot compact', retryable: false };
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false, detail: 'native' } };
        }
        case 'acp_rename_session': {
          if (hostA.permission !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot rename', retryable: false };
          }
          if (params.session_id === acpSessionA.id) {
            acpSessionA.customTitle = params.title || null;
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_set_archived': {
          if (hostA.permission !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot archive', retryable: false };
          }
          if (params.session_id === acpSessionA.id) {
            acpSessionA.archived = Boolean(params.archived);
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        case 'acp_history_list': {
          const list = opts.nativeHistorySessions ?? [
            { sessionId: 'native-active-1', title: 'Current Active Thread', updatedAt: '2026-12-19 06:00' },
            { sessionId: 'native-old-2', title: 'Old Refactoring Thread', updatedAt: '2026-12-18 18:00' },
          ];
          return {
            kind: 'acp_history_list',
            payload: {
              page: {
                sessions: list,
                nextCursor: null,
                activeNativeId: 'native-active-1',
              },
            },
          };
        }
        case 'acp_history_delete': {
          if (hostA.permission !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot delete history', retryable: false };
          }
          if (params.native_id === 'native-active-1') {
            throw { code: 'conflict', message: 'Cannot delete active session', retryable: false };
          }
          return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
        }
        // --- M2 R9 Web Push ---
        case 'web_push_status': {
          return {
            kind: 'web_push_status',
            payload: {
              enabled: true,
              supported: true,
              vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
              subscribed: false,
              subscription_count: 0,
              companion_entry_url: 'https://studio.tailnet.ts.net',
              relay_push_available: true,
              ...(opts.webPushStatusOverride ?? {}),
            },
          };
        }
        case 'web_push_subscribe': {
          return {
            kind: 'web_push_status',
            payload: {
              enabled: true,
              supported: true,
              vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
              subscribed: true,
              subscription_count: 1,
              companion_entry_url: 'https://studio.tailnet.ts.net',
              relay_push_available: true,
            },
          };
        }
        case 'web_push_unsubscribe': {
          return {
            kind: 'web_push_status',
            payload: {
              enabled: true,
              supported: true,
              vapid_public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
              subscribed: false,
              subscription_count: 0,
              companion_entry_url: 'https://studio.tailnet.ts.net',
              relay_push_available: true,
            },
          };
        }
        // --- M2 R14 Permission Profile ---
        case 'acp_set_permission_profile': {
          if (hostA.permission !== 'control') {
            throw { code: 'forbidden', message: 'Read-only device cannot change permission profile', retryable: false };
          }
          const nextProfile = params.profile;
          if (nextProfile !== 'manual' && !hostA.allowPersistentRules) {
            throw { code: 'forbidden', message: 'HighRiskPersistent required to upgrade profile', retryable: false };
          }
          if (params.session_id === acpSessionA.id) {
            acpSessionA.permissionProfile = nextProfile;
            acpSessionA.autoApprove = nextProfile === 'auto_yolo';
          }
          return {
            kind: 'acp_permission_profile',
            payload: {
              session_id: params.session_id,
              profile: nextProfile,
              locked: false,
            },
          };
        }
        default:
          throw { code: 'not_found', message: `Unhandled RPC ${method}`, retryable: false };
      }
    };

    win.__MOBILE_TEST_CONTROL__ = {
      rpcLog,
      invokedCommands,
      redeemedShortCodes,
      getOpenCameraSettingsCalls: () => openCameraSettingsCalls,
      emit,
      emitLocalNotification,
      emitLocalNotificationAction,
      deferNext: (method: string) => { deferredMethod = method; },
      dropNextAck: (method: string) => { loseNextAck = method; },
      hasDeferred: () => finishRequest !== null,
      releaseDeferred: (fail?: boolean) => finishRequest?.(fail),
      getSessionSnapshot: (id: string) => structuredClone(findAcp(id)),
      setVisualViewport: (height: number, offsetTop = 0) => {
        if (!fakeVisualViewport) return;
        fakeVisualViewport.height = height;
        fakeVisualViewport.offsetTop = offsetTop;
        fakeVisualViewport.pageTop = offsetTop;
        fakeVisualViewport.dispatchEvent(new Event('resize'));
        fakeVisualViewport.dispatchEvent(new Event('scroll'));
      },
      addExtraAcpSession: (id: string, title: string, messageText: string) => {
        extraAcpSessions[id] = {
          ...structuredClone(acpSessionA),
          id,
          state: 'ready',
          pending: [],
          timeline: [
            {
              kind: 'message',
              id: `m-${id}`,
              role: 'agent',
              text: messageText,
              truncated: false,
              turnId: 'turn-b',
              subagent: null,
            },
          ],
          info: { title, updatedAt: null, usage: null },
        };
      },
      resolveDeferredConnect: () => {
        while (deferredConnectResolvers.length > 0) {
          deferredConnectResolvers.shift()?.();
        }
      },
      resolveDeferredOverview: () => {
        while (deferredOverviewResolvers.length > 0) {
          deferredOverviewResolvers.shift()?.();
        }
      },
      setConnectionState: (state: string, reason?: string | null) => {
        connStatus.state = state;
        connStatus.reason = reason ?? null;
        connStatus.attemptCount = state === 'reconnecting' ? 2 : 0;
        connStatus.activeTransport = state === 'connected' ? 'lan' : null;
        if (connStatus.hostId) {
          connStatusByHost[connStatus.hostId] = { ...connStatus };
        }
        emit({ kind: 'connection_status_changed', payload: { ...connStatus } });
      },
      setHostConnectionState: (hostId: string, state: string, reason?: string | null) => {
        const host = hosts.find((h) => h.hostId === hostId);
        if (!host) return;
        const next = {
          ...(connStatusByHost[hostId] ?? {
            hostId: host.hostId,
            hostName: host.hostName,
            permission: host.permission,
            allowPersistentRules: host.allowPersistentRules,
            sessionBindingId: 'bind-host',
            routeAttempts: [],
            lastConnectedAt: host.lastConnectedAt,
          }),
          state,
          reason: reason ?? null,
          attemptCount: state === 'reconnecting' ? 2 : 0,
          activeTransport: state === 'connected' ? (host.lastTransport ?? 'lan') : null,
          activeEndpoint: state === 'connected' ? (host.endpoints[0]?.url ?? null) : null,
        };
        connStatusByHost[hostId] = next;
        if (activeHostId === hostId) {
          Object.assign(connStatus, next);
        }
        emit({ kind: 'connection_status_changed', payload: { ...next } });
      },
      emitAttentionUpdate: (items: any[], nextSecretNotices: any[] = []) => {
        attentionHostA.length = 0;
        attentionHostA.push(...items);
        secretNotices.length = 0;
        secretNotices.push(...nextSecretNotices);
        emit({
          kind: 'remote_event',
          payload: {
            host_id: activeHostId,
            seq: 120,
            event: {
              event: 'attention_updated',
              data: { items, secret_notices: nextSecretNotices },
            },
          },
        });
      },
      emitHostAttentionUpdate: (hostId: string, items: any[], nextSecretNotices: any[] = []) => {
        if (hostId === hostB.hostId) {
          attentionHostB.length = 0;
          attentionHostB.push(...items);
          secretNoticesHostB.length = 0;
          secretNoticesHostB.push(...nextSecretNotices);
        } else {
          attentionHostA.length = 0;
          attentionHostA.push(...items);
          secretNotices.length = 0;
          secretNotices.push(...nextSecretNotices);
        }
        emit({
          kind: 'remote_event',
          payload: {
            host_id: hostId,
            seq: 121,
            event: {
              event: 'attention_updated',
              data: { items, secret_notices: nextSecretNotices },
            },
          },
        });
      },
      emitAcpEvent: (sessionId: string, payload: any) => {
        emit({
          kind: 'remote_event',
          payload: {
            host_id: activeHostId,
            seq: payload?.seq ?? 125,
            event: {
              event: 'acp_event',
              data: {
                session_id: sessionId,
                seq: payload?.seq ?? 125,
                payload: { sessionId, ...payload },
              },
            },
          },
        });
      },
      mutateAcpSession: (sessionId: string, patch: Record<string, any>) => {
        const target = findAcp(sessionId);
        if (target) {
          Object.assign(target, patch);
        }
      },
      setDevicePolicy: (permission: 'readonly' | 'control', allowPersistentRules: boolean) => {
        connStatus.permission = permission;
        connStatus.allowPersistentRules = allowPersistentRules;
        emit({
          kind: 'remote_event',
          payload: {
            host_id: activeHostId,
            seq: 99,
            event: {
              event: 'device_policy_changed',
              data: { permission, allow_persistent_rules: allowPersistentRules },
            },
          },
        });
      },
    };

    win.__CLIORA_MOBILE_BRIDGE__ = {
      scanQr: opts.scanQrResult ? async () => opts.scanQrResult! : undefined,
      openCameraSettings: async () => {
        openCameraSettingsCalls += 1;
        return opts.openCameraSettingsResult ?? true;
      },
      ...(opts.canRedeemSameOriginShortCode !== undefined
        ? { canRedeemSameOriginShortCode: opts.canRedeemSameOriginShortCode }
        : {}),
      ...(opts.redeemShortCodeOutcome
        ? {
            redeemShortCode: async (shortCode: string) => {
              redeemedShortCodes.push(shortCode);
              const outcome = opts.redeemShortCodeOutcome!;
              if (outcome.ok) {
                return outcome.result;
              }
              throw outcome.error;
            },
          }
        : {}),
      subscribe: (handler: (event: any) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      subscribeLocalNotifications: (handler: (payload: any) => void) => {
        localNotifListeners.add(handler);
        return () => localNotifListeners.delete(handler);
      },
      subscribeLocalNotificationActions: (handler: (route: any) => void) => {
        localNotifActionListeners.add(handler);
        return () => localNotifActionListeners.delete(handler);
      },
      invoke: async (cmd: string, args: Record<string, any> = {}) => {
        invokedCommands.push({ cmd, args });
        switch (cmd) {
          case 'mobile_get_device_identity':
            return {
              deviceId: 'dev-iphone-1',
              devicePubkeyB64: 'DEV_PUBKEY',
              fingerprint: '1122-3344-5566-7788',
              deviceName,
              platform: 'ios',
            };
          case 'mobile_update_device_name':
            deviceName = args.name;
            return {
              deviceId: 'dev-iphone-1',
              devicePubkeyB64: 'DEV_PUBKEY',
              fingerprint: '1122-3344-5566-7788',
              deviceName,
              platform: 'ios',
            };
          case 'mobile_native_capabilities':
            return {
              platform: 'ios',
              nativeNotifications: true,
              cameraQrScanner: false,
              photoPicker: true,
              lanDiscovery: Boolean(opts.lanDiscoveryHosts && opts.lanDiscoveryHosts.length > 0),
            };
          case 'mobile_discover_lan_hosts':
            return opts.lanDiscoveryHosts ?? [];
          case 'mobile_apply_discovered_host_route': {
            const target = hosts.find((h) => h.hostId === args.hostId);
            if (!target) {
              throw { code: 'not_found', message: 'Unpaired host', retryable: false };
            }
            target.endpoints = [
              { kind: 'lan', url: args.wsUrl, priority: 0 },
              ...target.endpoints.filter((ep: any) => ep.url !== args.wsUrl),
            ];
            return { ...target, endpoints: [...target.endpoints] };
          }
          case 'mobile_list_hosts':
            return { activeHostId, hosts: hosts.map((h) => ({ ...h, endpoints: [...h.endpoints] })) };
          case 'mobile_get_connection_status': {
            const targetHostId = args.hostId ?? activeHostId;
            if (targetHostId && connStatusByHost[targetHostId]) {
              return { ...connStatusByHost[targetHostId] };
            }
            return { ...connStatus };
          }
          case 'mobile_get_all_connection_statuses': {
            const snapshot: Record<string, any> = {};
            for (const [hid, st] of Object.entries(connStatusByHost)) {
              snapshot[hid] = { ...st };
            }
            return snapshot;
          }
          case 'mobile_connect_enabled_hosts': {
            const snapshot: Record<string, any> = {};
            for (const [hid, st] of Object.entries(connStatusByHost)) {
              snapshot[hid] = { ...st };
            }
            return snapshot;
          }
          case 'mobile_update_host_endpoints': {
            const target = hosts.find((h) => h.hostId === args.hostId);
            if (!target) {
              throw { code: 'not_found', message: `Host not found: ${args.hostId}`, retryable: false };
            }
            target.endpoints = (args.endpoints ?? []).map((ep: any, idx: number) => ({
              kind: ep.kind,
              url: String(ep.url).trim(),
              priority: ep.priority ?? idx,
            }));
            const nextStatus = {
              ...(connStatusByHost[target.hostId] ?? connStatus),
              hostId: target.hostId,
              hostName: target.hostName,
              state: target.enabled === false ? 'host_offline' : 'connected',
              activeTransport: target.enabled === false ? null : (target.endpoints[0]?.kind ?? 'lan'),
              activeEndpoint: target.enabled === false ? null : (target.endpoints[0]?.url ?? null),
              permission: target.permission,
              allowPersistentRules: target.allowPersistentRules,
              reason: null,
            };
            connStatusByHost[target.hostId] = nextStatus;
            if (activeHostId === target.hostId) {
              Object.assign(connStatus, nextStatus);
            }
            emit({ kind: 'connection_status_changed', payload: { ...nextStatus } });
            return { ...target, endpoints: [...target.endpoints] };
          }
          case 'mobile_set_host_enabled': {
            const target = hosts.find((h) => h.hostId === args.hostId);
            if (!target) {
              throw { code: 'not_found', message: `Host not found: ${args.hostId}`, retryable: false };
            }
            target.enabled = Boolean(args.enabled);
            const nextStatus = {
              ...(connStatusByHost[target.hostId] ?? connStatus),
              hostId: target.hostId,
              hostName: target.hostName,
              state: target.enabled ? 'connected' : 'host_offline',
              activeTransport: target.enabled ? (target.lastTransport ?? 'lan') : null,
              activeEndpoint: target.enabled ? (target.endpoints[0]?.url ?? null) : null,
              permission: target.permission,
              allowPersistentRules: target.allowPersistentRules,
              reason: null,
            };
            connStatusByHost[target.hostId] = nextStatus;
            if (activeHostId === target.hostId) {
              Object.assign(connStatus, nextStatus);
            }
            emit({ kind: 'connection_status_changed', payload: { ...nextStatus } });
            return { ...target, endpoints: [...target.endpoints] };
          }
          case 'mobile_remove_host': {
            const idx = hosts.findIndex((h) => h.hostId === args.hostId);
            if (idx >= 0) hosts.splice(idx, 1);
            delete connStatusByHost[args.hostId];
            if (activeHostId === args.hostId) {
              activeHostId = hosts[0]?.hostId ?? null;
            }
            return { activeHostId, hosts: hosts.map((h) => ({ ...h, endpoints: [...h.endpoints] })) };
          }
          case 'mobile_inspect_pairing_uri':
            if (String(args.uri).includes('expired')) {
              throw { code: 'pairing_expired', message: 'Ticket expired', retryable: false };
            }
            if (!String(args.uri).startsWith('cliora-pair://v1/')) {
              throw { code: 'pairing_invalid', message: 'Invalid URI', retryable: false };
            }
            if (String(args.uri).includes('lan-unreachable')) {
              return {
                ticketId: 'tkt-lan-only',
                hostId: hostA.hostId,
                hostName: 'LAN-Only-Desktop',
                hostFingerprint: hostA.hostFingerprint,
                endpoints: [{ kind: 'lan', url: 'ws://192.168.1.99:37219/ws', priority: 0 }],
                relayRoomId: null,
                hasRelayToken: false,
                issuedAt: 1765599900,
                expiresAt: 1765600200,
              };
            }
            return {
              ticketId: 'tkt-1',
              hostId: hostA.hostId,
              hostName: hostA.hostName,
              hostFingerprint: hostA.hostFingerprint,
              endpoints: hostA.endpoints,
              relayRoomId: hostA.relayRoomId,
              hasRelayToken: true,
              issuedAt: 1765599900,
              expiresAt: 1765600200,
            };
          case 'mobile_pair_host':
            if (String(args.uri).includes('expired')) {
              throw { code: 'pairing_expired', message: 'Ticket expired', retryable: false };
            }
            if (String(args.uri).includes('lan-unreachable') || String(args.uri).includes('unreachable')) {
              throw {
                code: 'reconnecting',
                message: 'Unable to reach desktop host on any advertised route',
                retryable: true,
              };
            }
            if (!hosts.some((h) => h.hostId === hostA.hostId)) {
              hosts.push(hostA, hostB);
            }
            activeHostId = hostA.hostId;
            connStatus.hostId = hostA.hostId;
            connStatus.hostName = hostA.hostName;
            connStatus.state = 'connected';
            connStatus.activeTransport = 'lan';
            connStatus.permission = hostA.permission;
            connStatusByHost[hostA.hostId] = { ...connStatus };
            return { host: hostA, transport: 'lan', attempts: [] };
          case 'mobile_select_host': {
            const found = hosts.find((h) => h.hostId === args.hostId) ?? hostA;
            activeHostId = found.hostId;
            connStatus.hostId = found.hostId;
            connStatus.hostName = found.hostName;
            connStatus.state = found.enabled === false ? 'host_offline' : 'connected';
            connStatus.activeTransport = found.enabled === false ? null : (found.lastTransport ?? 'lan');
            connStatus.permission = found.permission;
            connStatus.allowPersistentRules = found.allowPersistentRules;
            connStatus.reason = null;
            connStatusByHost[found.hostId] = { ...connStatus };
            return { ...connStatus };
          }
          case 'mobile_connect': {
            const targetHostId = args.hostId ?? activeHostId ?? hostA.hostId;
            const targetHost = hosts.find((h) => h.hostId === targetHostId) ?? hostA;
            if (opts.deferConnectForHostId && opts.deferConnectForHostId === targetHostId) {
              await new Promise<void>((resolve) => {
                deferredConnectResolvers.push(resolve);
              });
            }
            const connectedForTarget = {
              ...connStatus,
              hostId: targetHost.hostId,
              hostName: targetHost.hostName,
              state: 'connected',
              activeTransport: targetHost.lastTransport ?? 'lan',
              permission: targetHost.permission,
              allowPersistentRules: targetHost.allowPersistentRules,
              reason: null,
            };
            connStatusByHost[targetHost.hostId] = connectedForTarget;
            if (activeHostId === targetHost.hostId) {
              Object.assign(connStatus, connectedForTarget);
            }
            return connectedForTarget;
          }
          case 'mobile_disconnect': {
            const targetHostId = args.hostId ?? activeHostId;
            if (targetHostId && connStatusByHost[targetHostId]) {
              connStatusByHost[targetHostId] = {
                ...connStatusByHost[targetHostId],
                state: 'host_offline',
                activeTransport: null,
              };
            }
            if (!targetHostId || targetHostId === activeHostId) {
              connStatus.state = 'host_offline';
              connStatus.activeTransport = null;
              return { ...connStatus };
            }
            return { ...connStatusByHost[targetHostId] };
          }
          case 'mobile_notify_foreground':
            return { ...connStatus };
          case 'mobile_send_rpc': {
            const response = await handleRpc(args.request, args.hostId ?? null);
            if (loseNextAck === args.request.method) {
              loseNextAck = '';
              throw { code: 'rpc_timeout', message: 'No reply' };
            }
            return response;
          }
          case 'mobile_get_overview': {
            const targetHostId = args.hostId ?? activeHostId ?? hostA.hostId;
            const isHostB = targetHostId === hostB.hostId;
            const targetHostName = isHostB ? hostB.hostName : hostA.hostName;
            if (opts.deferOverviewForHostId && opts.deferOverviewForHostId === targetHostId) {
              await new Promise<void>((resolve) => {
                deferredOverviewResolvers.push(resolve);
              });
            }
            const fromCache = Boolean(args.preferCache || connStatus.state !== 'connected');
            const hostUsageReport = isHostB
              ? {
                  ...usageReport,
                  totals: { ...usageReport.totals, total: 88000, cost: 1.4 },
                }
              : usageReport;
            return {
              hostId: targetHostId,
              hostName: targetHostName,
              fromCache,
              cachedAt: 1765598000,
              snapshot: {
                host_id: targetHostId,
                host_name: targetHostName,
                synced_at: 1765600000,
                adapter_catalog: {},
                quota_items: quotaItems,
                usage_report: hostUsageReport,
                recent_history: opts.emptyOverviewHistoryCache ? [] : recentHistory,
                failures: [],
              },
            };
          }
          default:
            return null;
        }
      },
    };
  }, options);
}

test('pairing flow, multi-desktop host switching, and three-state connection banner at 390x844', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: false });

  await page.goto(baseUrl);
  await expect(page.getByTestId('no-host-empty')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'empty-unpaired');

  // Open Pairing Sheet and verify expired code rejection + valid ticket preview & pairing
  await page.getByTestId('empty-pair-btn').click();
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();
  await page.getByTestId('pair-uri-input').fill('cliora-pair://v1/expired-ticket');
  await expect(page.getByTestId('pair-error')).toContainText('已过期');
  await assertNoHorizontalOverflow(page, 'pairing-expired');

  await page.getByTestId('pair-uri-input').fill('cliora-pair://v1/valid-studio-ticket');
  await expect(page.getByTestId('pair-ticket-preview')).toContainText('Studio-Linux');
  await expect(page.getByTestId('pair-ticket-preview')).toContainText('LAN → RELAY');
  await page.getByTestId('pair-submit-btn').click();

  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('header-host-switcher')).toContainText('Studio-Linux');
  await assertNoHorizontalOverflow(page, 'workbench-after-pair');

  // Multi-desktop host switching isolates data cleanly
  await page.getByTestId('header-host-switcher').click();
  await expect(page.getByTestId('host-switcher-popover')).toBeVisible();
  await page.getByTestId('quick-switch-host-host-macmini').click();
  await expect(page.getByTestId('header-host-switcher')).toContainText('MacMini-Build');
  await expect(page.getByTestId('acp-session-card-acp-macmini')).toBeVisible();
  await expect(page.getByTestId('acp-session-card-acp-main')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'host-b-switched');

  // Explicit three-state connection banners: reconnecting -> host_offline -> connected
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('reconnecting', 'wifi_lost'));
  await expect(page.getByTestId('connection-banner')).toHaveAttribute('data-connection-state', 'reconnecting');
  await expect(page.getByTestId('connection-banner')).toContainText('桌面任务可能仍在运行');
  await assertNoHorizontalOverflow(page, 'banner-reconnecting');

  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'desktop_sleeping'));
  await expect(page.getByTestId('connection-banner')).toHaveAttribute('data-connection-state', 'host_offline');
  await expect(page.getByTestId('connection-banner')).toContainText('桌面主机已离线或休眠');
  await assertNoHorizontalOverflow(page, 'banner-host-offline');

  // Verify explicit session_ended banner inside a session when PTY exits while host stays connected
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('connected', null));
  await page.getByTestId('header-host-switcher').click();
  await page.getByTestId('quick-switch-host-host-studio').click();
  await page.getByTestId('pty-session-card-pty-main').click();
  await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.emit({
      kind: 'remote_event',
      payload: {
        host_id: 'host-studio',
        seq: 120,
        event: { event: 'pty_exit', data: { session_id: 'pty-main', exit_code: 0 } },
      },
    }),
  );
  await expect(page.getByTestId('connection-banner')).toHaveAttribute('data-connection-state', 'session_ended');
  await expect(page.getByTestId('connection-banner')).toContainText('当前会话已结束');
  await expect(page.getByTestId('pty-command-input')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'banner-session-ended');

  expect(pageErrors).toEqual([]);
});

test('Attention pinning order, Prompt Secrets red line, and unattached SSH session attach', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await expect(page.getByTestId('attention-list')).toBeVisible();

  // The actionable requests share a local session. A same-id remote failure stays separate.
  const kinds = await page
    .locator('[data-testid^="attention-card-"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-attention-kind')));
  expect(kinds).toEqual(['approval', 'failure', 'secret_desktop_only']);
  const localCard = page.getByTestId('acp-session-card-acp-main');
  await expect(localCard).not.toContainText('Prod GPU');
  await page.getByTestId('attention-open-attn-fail').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('无法确认执行环境');
  await expect(page.getByTestId('acp-session-view')).toHaveCount(0);
  const group = page.getByTestId('attention-card-attn-approval');
  await expect(group.getByTestId('attention-open-attn-answer')).toBeVisible();
  await expect(group.getByTestId('attention-open-attn-approval')).toContainText('2');
  await group.getByTestId('attention-open-attn-answer').click();
  await expect(page.getByTestId('approval-sheet')).toBeVisible();
  await expect(page.getByTestId('approval-sheet').locator('.dock-card').first()).toContainText('Choose target');
  await page.getByTestId('acp-review-close').click();
  await page.getByTestId('session-back-btn').click();

  // Prompt Secrets card displays aliases + desktop-only notice and ZERO approve buttons
  const secretCard = page.locator('[data-attention-kind="secret_desktop_only"]').first();
  await expect(secretCard).toContainText('PROD_OPENAI_KEY, GITHUB_PAT');
  await expect(secretCard).toContainText('严禁审批或读取 Prompt Secrets');
  await expect(secretCard.locator('button')).toHaveCount(0);

  // Local + SSH host filtering uses configured SSH target display name (`Prod GPU`)
  await expect(page.getByTestId('host-filter-prod-gpu')).toContainText('SSH · Prod GPU');
  await page.getByTestId('host-filter-prod-gpu').click();
  await expect(page.getByTestId('unattached-ssh-rem-ssh-01')).toBeVisible();
  await expect(page.getByTestId('unattached-ssh-rem-ssh-01')).toContainText('SSH · Prod GPU');
  await assertNoHorizontalOverflow(page, 'workbench-ssh-filtered');

  // Attach unattached SSH remote session (`projectId: 'remote:gpu-proj'`) and verify it groups under `prod-gpu`
  await page.getByTestId('attach-ssh-btn-rem-ssh-01').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'ssh-attached-pty');

  await page.getByTestId('session-back-btn').click();
  await expect(page.getByTestId('host-filter-gpu-proj')).toHaveCount(0);
  await page.getByTestId('host-filter-prod-gpu').click();
  await expect(page.getByTestId('pty-session-card-pty-ssh-attached')).toBeVisible();
  await expect(page.getByTestId('pty-session-card-pty-ssh-attached')).toContainText('SSH · Prod GPU');
  await assertNoHorizontalOverflow(page, 'workbench-ssh-attached-grouped');

  expect(pageErrors).toEqual([]);
});

test('ACP conversation: collapsible steps, sticky Layer-1 dock, Prompt Secrets red line, photo, queue, stop & readonly lock', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true, allowPersistentRules: false });

  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'acp-chat-initial');

  // Collapsible tool step expands on tap
  await expect(page.getByTestId('tool-body-tool-1')).toHaveCount(0);
  await page.getByTestId('tool-toggle-tool-1').click();
  await expect(page.getByTestId('tool-body-tool-1')).toContainText('cargo test --lib');

  // Sticky Action Dock verifies Prompt Secrets red line (0 buttons), locked persistent rule, allow_always/reject_always & autoApprove (now inside `···` menu)
  await expect(page.getByTestId('batch-allow-btn')).toHaveCount(0);
  await page.getByTestId('acp-dock-collapse-btn').click();
  const secretDockCard = page.getByTestId('dock-secret-redline-card');
  await expect(secretDockCard).toContainText('PROD_OPENAI_KEY');
  await expect(secretDockCard.locator('button')).toHaveCount(0);
  await page.getByTestId('acp-review-close').click();
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('acp-settings-menu')).toBeVisible();
  await expect(page.getByTestId('acp-auto-approve-btn')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-settings-menu')).toHaveCount(0);
  await page.getByTestId('acp-dock-collapse-btn').click();
  await expect(page.getByTestId('perm-rule-req-perm-1')).toBeDisabled();
  await expect(page.getByTestId('perm-opt-req-perm-1-allow-always-1')).toBeDisabled();
  await expect(page.getByTestId('perm-opt-req-perm-1-reject-always-1')).toBeDisabled();
  await expect(page.getByTestId('perm-opt-req-perm-1-allow-once-1')).toBeEnabled();
  await expect(page.getByTestId('perm-opt-req-perm-1-reject-once-1')).toBeEnabled();

  // Batch allow 2 ordinary permissions
  await expect(page.getByTestId('batch-allow-btn')).toBeVisible();
  await page.getByTestId('batch-allow-btn').click();
  const preview = page.getByTestId('approval-preview');
  await expect(preview.locator('.dock-card')).toHaveCount(2);
  await expect(preview).toContainText('Run cargo test');
  await expect(preview).toContainText('Read src/authz.rs');
  await expect(preview).not.toContainText('PROD_OPENAI_KEY');
  await page.getByTestId('batch-confirm-btn').click();
  await expect(page.getByTestId('dock-perm-req-perm-1')).toHaveCount(0);

  // Out-of-directory access confirmation
  await page.getByTestId('access-once-req-access-1').click();
  await expect(page.getByTestId('dock-access-req-access-1')).toHaveCount(0);

  // Structured Form Elicitation: schema.default for required `env` submits without re-selecting, and clearing numeric `retries` omits 0
  await page.getByTestId('el-field-retries').fill('');
  await page.getByTestId('el-field-note').fill('mobile-verified');
  await page.getByTestId('el-accept-req-el-1').click();
  await expect(page.getByTestId('dock-elicitation-req-el-1')).toHaveCount(0);
  await page.getByTestId('acp-review-close').click();
  const elCall = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog.find((r: any) => r.method === 'acp_respond_elicitation'),
  );
  expect(elCall?.params?.content).toEqual({ env: 'staging', note: 'mobile-verified' });

  // Photo attachment error (unsupported MIME) preserves typed draft text, then valid PNG attaches cleanly; voice dictation button is completely removed (R1)
  await expect(page.getByTestId('acp-voice-btn')).toHaveCount(0);
  await page.getByTestId('acp-composer-input').fill('Check the screenshot and continue');
  await page.getByTestId('acp-photo-input').setInputFiles({
    name: 'notes.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4'),
  });
  await expect(page.getByTestId('composer-error')).toContainText('仅支持 PNG');
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Check the screenshot and continue');

  await page.getByTestId('acp-photo-input').setInputFiles({
    name: 'bug.png',
    mimeType: 'image/png',
    buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  });
  await expect(page.getByTestId('draft-attachments')).toContainText('bug.png');

  await page.getByTestId('acp-send-btn').click();
  await expect(page.getByTestId('acp-stop-btn')).toBeVisible();
  await page.getByTestId('acp-stop-btn').click();
  await expect(page.getByTestId('acp-send-btn')).toBeVisible();

  // Queue sub-view accessed cleanly via `···` menu (single-row minimalist header, R4): add, pause/resume, send-now
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-queue').click();
  await expect(page.getByTestId('acp-subview-bar')).toBeVisible();
  await expect(page.getByTestId('acp-queue-panel')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'acp-queue');
  await page.getByTestId('queue-add-input').fill('Run clippy next');
  await page.getByTestId('queue-add-btn').click();
  await expect(page.getByTestId('queue-item-q-2')).toContainText('Run clippy next');
  await page.getByTestId('queue-toggle-pause-btn').click();
  await expect(page.getByTestId('acp-queue-panel')).toContainText('队列已暂停');
  await page.getByTestId('queue-send-now-q-2').click();
  await expect(page.getByTestId('queue-item-q-2')).toHaveCount(0);

  // Live downgrade to readonly locks composer & queue mutations immediately
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setDevicePolicy('readonly', false));
  await expect(page.getByTestId('acp-readonly-notice')).toBeVisible();
  await expect(page.getByTestId('queue-toggle-pause-btn')).toBeDisabled();

  expect(pageErrors).toEqual([]);
});

test('ACP mobile stacked colored Diff and confirmed Turn/Hunk checkpoint rewind & undo', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-header-diff-btn')).toBeVisible();
  await page.getByTestId('acp-header-diff-btn').click();

  await expect(page.getByTestId('acp-subview-bar')).toBeVisible();
  await expect(page.getByTestId('acp-diff-panel')).toBeVisible();
  await expect(page.getByTestId('stacked-diff-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'acp-diff-wrap-on');

  // Toggle long-line wrap off and verify page still has zero horizontal overflow (scroll stays inside diff card)
  await page.getByTestId('diff-wrap-toggle').click();
  await expect(page.getByTestId('diff-wrap-toggle')).toContainText('折行：关');
  await assertNoHorizontalOverflow(page, 'acp-diff-wrap-off');

  // Quick jump between files
  await page.getByTestId('diff-file-chip-src/notify.rs').click();
  await expect(page.getByTestId('stacked-diff-view')).toContainText('src/notify.rs');
  await page.getByTestId('diff-file-chip-src/authz.rs').click();

  // Confirmed Hunk Rewind
  await page.getByTestId('hunk-rewind-btn-0').click();
  await expect(page.getByTestId('rewind-confirm-dialog')).toBeVisible();
  await page.getByTestId('rewind-confirm-submit').click();
  await expect(page.getByTestId('undo-rewind-banner')).toBeVisible();

  // Confirmed Turn Checkpoint Preview + Rewind + Undo
  await page.getByTestId('checkpoint-preview-btn-turn-1').click();
  await expect(page.getByTestId('rewind-confirm-dialog')).toContainText('外部修改冲突');
  await expect(page.getByTestId('rewind-confirm-dialog')).toContainText('src/authz.rs');
  await assertNoHorizontalOverflow(page, 'rewind-confirm-dialog');
  await page.getByTestId('rewind-confirm-submit').click();
  await expect(page.getByTestId('undo-rewind-banner')).toBeVisible();

  // Confirm Undo Rewind
  await page.getByTestId('undo-rewind-btn').click();
  await expect(page.getByTestId('rewind-confirm-dialog')).toBeVisible();
  await page.getByTestId('rewind-confirm-submit').click();
  await expect(page.getByTestId('undo-rewind-banner')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test('PTY terminal: replay truncation, accessory keybar, and desktop/mobile width toggle', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await page.getByTestId('pty-session-card-pty-main').click();

  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await expect(page.getByTestId('pty-truncated-banner')).toBeVisible();
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'desktop');
  await expect(page.getByTestId('pty-width-owner-badge')).toContainText('120×36');
  await assertNoHorizontalOverflow(page, 'pty-desktop-width-120cols');

  // Accessory keybar sends Esc, Ctrl+C, Up arrow, and soft-keyboard command
  await page.getByTestId('pty-key-esc').click();
  await page.getByTestId('pty-key-ctrl_c').click();
  await page.getByTestId('pty-key-up').click();
  await page.getByTestId('pty-command-input').fill('ls -la');
  await page.getByTestId('pty-send-btn').click();

  // Explicitly take mobile width control via session settings sheet, then return to desktop width
  await page.getByTestId('pty-width-owner-badge').click();
  await expect(page.getByTestId('pty-settings-menu')).toBeVisible();
  await page.getByTestId('pty-width-mobile-btn').click();
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'mobile');
  await assertNoHorizontalOverflow(page, 'pty-mobile-width');

  await page.getByTestId('pty-width-desktop-btn').click();
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'desktop');
  await page.getByTestId('pty-settings-menu').getByRole('button', { name: '关闭' }).click();
  await expect(page.getByTestId('pty-settings-menu')).toHaveCount(0);

  // Verify CompanionEvent::Subscribed.pty_replays catch-up + UTF-8 multibyte overlap deduplication (R2/R6)
  await page.evaluate(() => {
    const enc = (s: string) => {
      const bytes = new TextEncoder().encode(s);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    };
    const delta = '你好世界\r\n';
    const deltaBytes = new TextEncoder().encode(delta).length;
    (window as any).__MOBILE_TEST_CONTROL__.emit({
      kind: 'subscribed',
      payload: {
        host_id: 'host-studio',
        result: {
          acp_catchups: [],
          pty_replays: [
            {
              session_id: 'pty-main',
              data_base64: enc(delta),
              start_offset: 1080,
              end_offset: 1080 + deltaBytes,
              cols: 120,
              rows: 36,
              truncated: false,
              owner: { mode: 'desktop' },
            },
          ],
          attention: [],
          secret_notices: [],
        },
      },
    });
    // Send overlapping live chunk starting 3 bytes before end ('界\r\n' + 'DONE')
    (window as any).__MOBILE_TEST_CONTROL__.emit({
      kind: 'remote_event',
      payload: {
        host_id: 'host-studio',
        seq: 130,
        event: {
          event: 'pty_output',
          data: {
            session_id: 'pty-main',
            offset: 1080 + deltaBytes - 5,
            data_base64: enc('界\r\nDONE'),
          },
        },
      },
    });
  });
  await expect(page.getByTestId('pty-transcript-mirror')).toContainText('你好世界\r\nDONE');

  const ptyWrites = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog
      .filter((r: any) => r.method === 'pty_write_input')
      .map((r: any) => atob(r.params.data_base64)),
  );
  expect(ptyWrites).toEqual(['\x1b', '\x03', '\x1b[A', 'ls -la\r']);

  expect(pageErrors).toEqual([]);
});

test('Quick Launch & History Resume sheet respects locked YOLO, eliminates native selects, and opens new/resumed sessions', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true, allowPersistentRules: false });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();
  await expect(page.getByTestId('quick-launch-sheet').locator('select')).toHaveCount(0);
  await page.getByTestId('launcher-advanced').locator('summary').click();
  await expect(page.getByTestId('launch-perm-yolo')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'quick-launch-sheet');

  // Pick existing Git worktree & ACP preset via searchable chip pickers (zero native <select>)
  await page.getByTestId('launcher-chip-worktree').click();
  await expect(page.getByTestId('launcher-worktree-picker')).toBeVisible();
  await page.getByTestId('launcher-wt-opt-existing-0').click();

  await page.getByTestId('launcher-chip-preset').click();
  await expect(page.getByTestId('launcher-preset-picker')).toBeVisible();
  await page.getByTestId('launcher-preset-opt-preset-strict').click();

  await page.getByTestId('launch-prompt-input').fill('Verify mobile build');
  await page.getByTestId('launch-submit-btn').click();

  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-timeline')).toContainText('/srv/project/cliora-wt');

  // Resume from history via Quick Launch sheet after having selected a worktree in New mode:
  // worktree_path and target_id must NOT leak into resume request!
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launch-mode-resume').click();
  await expect(page.getByTestId('launcher-history-card-hist-1')).toBeVisible();
  await page.getByTestId('launcher-history-card-hist-1').click();
  await expect(page.getByTestId('launcher-resume-dock')).toBeVisible();
  await page.getByTestId('launcher-resume-prompt').fill('Continue checking relay tests');
  await page.getByTestId('launch-submit-btn').click();

  await expect(page.getByTestId('acp-timeline')).toContainText('Resumed native session nat-hist-1');
  const resumeReq = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter(
      (r: any) => r.method === 'launch_session',
    );
    return calls[calls.length - 1]?.params?.request;
  });
  expect(resumeReq.resume_native_id).toBe('nat-hist-1');
  expect(resumeReq.worktree_path).toBeNull();
  expect(resumeReq.worktree_mode).toBeNull();
  expect(resumeReq.target_id).toBeNull();
  expect(resumeReq.directory).toBe('/srv/project/cliora');
  expect(resumeReq.initial_prompt).toBe('Continue checking relay tests');

  // Resume a searched-only history session (not in recent_history) from Overview -> History -> Detail
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('nav-overview').click();
  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('history-search-input').fill('archive');
  await page.getByTestId('history-row-hist-search-only').click();
  await page.getByTestId('history-detail-resume-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();
  await expect(page.getByTestId('launcher-resume-dock')).toContainText('Deep archive memory cleanup');
  await page.getByTestId('launch-submit-btn').click();
  const searchedResumeReq = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter(
      (r: any) => r.method === 'launch_session',
    );
    return calls[calls.length - 1]?.params?.request;
  });
  expect(searchedResumeReq.resume_native_id).toBe('nat-search-99');
  expect(searchedResumeReq.directory).toBe('/srv/project/archive-service');
  expect(searchedResumeReq.project_id).toBe('proj-archive');
  expect(searchedResumeReq.worktree_path).toBeNull();
  expect(searchedResumeReq.target_id).toBeNull();
  expect(pageErrors).toEqual([]);
});

test('Read-only Overview (unsupported quota, error retry, history reader, offline cache) & zh/en switching', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'overview-quota');

  // Verify ok, error + retry, and unsupported adapter quota cards
  await expect(page.getByTestId('quota-card-q-claude')).toHaveAttribute('data-quota-status', 'ok');
  await expect(page.getByTestId('quota-card-aider')).toHaveAttribute('data-quota-status', 'unsupported');
  await expect(page.getByTestId('quota-reason-aider')).toContainText('does not support official quota queries');
  await expect(page.getByTestId('quota-card-q-codex')).toHaveAttribute('data-quota-status', 'error');
  await expect(page.getByTestId('quota-error-q-codex')).toContainText('Upstream timeout');

  // Retry errored quota card
  await page.getByTestId('quota-retry-q-codex').click();
  await expect(page.getByTestId('quota-card-q-codex')).toHaveAttribute('data-quota-status', 'ok');

  // Searchable History reader + detail modal
  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('history-search-input').fill('SQLite');
  await expect(page.getByTestId('history-row-hist-2')).toBeVisible();
  await expect(page.getByTestId('history-row-hist-1')).toHaveCount(0);
  await page.getByTestId('history-row-hist-2').click();
  await expect(page.getByTestId('history-detail-modal')).toContainText('ChaCha20-Poly1305');
  await assertNoHorizontalOverflow(page, 'overview-history-detail');
  await page.getByTestId('history-detail-modal').getByRole('button', { name: '关闭' }).click();

  // Usage summary tab
  await page.getByTestId('overview-tab-usage').click();
  await expect(page.getByTestId('overview-usage-panel')).toContainText('205.0k');
  await assertNoHorizontalOverflow(page, 'overview-usage');

  // Bilingual zh <-> en switching & Hosts tab layout check
  await page.getByTestId('header-lang-toggle').click();
  await expect(page.getByTestId('nav-workbench')).toContainText('Workbench');
  await expect(page.getByTestId('nav-overview')).toContainText('Overview');
  await expect(page.getByTestId('nav-hosts')).toContainText('Hosts');
  await assertNoHorizontalOverflow(page, 'overview-en');

  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('hosts-view')).toBeVisible();
  await expect(page.getByTestId('host-card-host-studio')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'hosts-en');
  // Device name input can be cleared cleanly and edited
  await page.getByTestId('hosts-device-name-input').fill('');
  await expect(page.getByTestId('hosts-device-name-input')).toHaveValue('');
  await expect(page.getByTestId('hosts-device-name-save')).toBeDisabled();
  await page.getByTestId('hosts-device-name-input').fill('My Pixel');
  await page.getByTestId('hosts-device-name-save').click();
  await page.getByTestId('lang-zh-btn').click();
  await expect(page.getByTestId('nav-hosts')).toContainText('主机');
  await assertNoHorizontalOverflow(page, 'hosts-zh');

  // Verify live connected -> host_offline transition immediately shows Offline Cache banner on Overview (R9)
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-offline-cache-banner')).toHaveCount(0);
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'desktop_sleeping'));
  await expect(page.getByTestId('overview-offline-cache-banner')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'overview-live-to-offline-cache');

  // Also verify initial-load offline cache banner
  await installMobileCompanionBridge(page, { paired: true, offlineOverview: true });
  await page.goto(baseUrl);
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-offline-cache-banner')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'overview-offline-cache');

  expect(pageErrors).toEqual([]);
});

test('Cold-boot auto-connects paired desktop host when initial state is host_offline with reason=null, and respects explicit revocation', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Real cold-boot scenario: paired activeHostId, initial state='host_offline', reason=null
  await installMobileCompanionBridge(page, { paired: true, coldBootOffline: true });
  await page.goto(baseUrl);

  // Workbench loads cleanly without getting stuck on a false HostOffline banner
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('acp-session-card-acp-main')).toBeVisible();
  await expect(page.getByTestId('connection-banner')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'cold-boot-auto-connected');

  const connectCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.filter(
      (entry: any) => entry.cmd === 'mobile_connect',
    ),
  );
  expect(connectCalls.length).toBeGreaterThanOrEqual(1);
  expect(connectCalls[0].args?.hostId).toBe('host-studio');

  // 2. Explicit revocation reason must NOT auto-connect on bootstrap
  await installMobileCompanionBridge(page, {
    paired: true,
    initialOfflineReason: 'device_revoked',
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('connection-banner')).toHaveAttribute('data-connection-state', 'host_offline');
  await expect(page.getByTestId('connection-banner')).toContainText('吊销');
  await assertNoHorizontalOverflow(page, 'cold-boot-revoked-no-autoconnect');

  const revokedConnectCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.filter(
      (entry: any) => entry.cmd === 'mobile_connect',
    ),
  );
  expect(revokedConnectCalls).toHaveLength(0);

  expect(pageErrors).toEqual([]);
});

test('Local notification banner & OS notification action navigate to target host/session and keep Prompt Secrets desktop-only', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();

  // (a) Receive cliora-mobile:local-notification for ACP approval on another paired host -> tap banner switches host & opens ACP session
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-1',
      hostId: 'host-macmini',
      hostName: 'MacMini-Build',
      kind: 'approval',
      title: 'Approval needed',
      body: 'MacMini Release Pipeline awaits approval',
      sessionId: 'acp-macmini',
      sessionKind: 'acp',
      timestamp: 1765600200,
    });
  });

  await expect(page.getByTestId('local-notification-banner')).toBeVisible();
  await expect(page.getByTestId('local-notification-banner')).toContainText('MacMini-Build');
  await assertNoHorizontalOverflow(page, 'local-notification-banner-visible');

  await page.getByTestId('local-notification-open-btn').click();
  await expect(page.getByTestId('local-notification-banner')).toHaveCount(0);
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-active-host', 'MacMini-Build');
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-session-view')).toHaveAttribute('data-host-name', 'MacMini-Build');
  await expect(page.getByTestId('acp-timeline')).toContainText('MacMini-Build workspace ready');
  await assertNoHorizontalOverflow(page, 'notif-navigated-acp-other-host');

  // (b) Receive cliora-mobile:local-notification-action (native OS tap) for PTY session on host-studio -> opens PTY terminal
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotificationAction({
      hostId: 'host-studio',
      sessionId: 'pty-main',
      sessionKind: 'pty',
      kind: 'failure',
    });
  });

  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-active-host', 'Studio-Linux');
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await expect(page.getByTestId('pty-session-view')).toHaveAttribute('data-host-name', 'Studio-Linux');
  await expect(page.getByTestId('pty-session-header')).toContainText('Studio-Linux');
  await assertNoHorizontalOverflow(page, 'notif-action-navigated-pty');

  // (c) Tap a secret_desktop_only notification -> navigates to Workbench Attention without any secret approval button
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-secret-1',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'secret_desktop_only',
      title: 'Prompt Secrets approval on desktop',
      body: 'Aliases: PROD_OPENAI_KEY',
      sessionId: 'acp-main',
      sessionKind: 'secret_prompt',
      timestamp: 1765600260,
    });
  });

  const secretBanner = page.getByTestId('local-notification-banner');
  await expect(secretBanner).toHaveAttribute('data-notification-kind', 'secret_desktop_only');
  await expect(secretBanner).not.toContainText('PROD_OPENAI_KEY');
  await expect(secretBanner).toContainText('请回桌面审批密钥');
  await page.getByTestId('local-notification-open-btn').click();

  await expect(page.getByTestId('workbench-view')).toBeVisible();
  const secretCard = page.locator('[data-attention-kind="secret_desktop_only"]').first();
  await expect(secretCard).toBeVisible();
  await expect(secretCard.locator('button')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'notif-navigated-secret-workbench');

  // Verify dismiss button closes banner without navigating away
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-dismiss-1',
      hostId: 'host-macmini',
      hostName: 'MacMini-Build',
      kind: 'completed',
      title: 'Turn completed',
      body: 'Ready for review',
      sessionId: 'acp-macmini',
      sessionKind: 'acp',
      timestamp: 1765600300,
    });
  });
  await expect(page.getByTestId('local-notification-banner')).toBeVisible();
  await page.getByTestId('local-notification-dismiss-btn').click();
  await expect(page.getByTestId('local-notification-banner')).toHaveCount(0);
  await expect(page.getByTestId('header-host-switcher')).toContainText('Studio-Linux');

  // (d) Direct same-host ACP Session A -> Session B switch isolates per-session drafts and restores Session A's draft when switching back (R2)
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.addExtraAcpSession(
      'acp-secondary',
      'Secondary ACP Task',
      'Secondary ACP Session B ready',
    );
  });
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await page.getByTestId('acp-composer-input').fill('Draft only for Session A');
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Draft only for Session A');

  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-same-host-acp-b',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'approval',
      title: 'Secondary ACP needs attention',
      body: 'Secondary ACP Task',
      sessionId: 'acp-secondary',
      sessionKind: 'acp',
      timestamp: 1765600360,
    });
  });
  await page.getByTestId('local-notification-open-btn').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-timeline')).toContainText('Secondary ACP Session B ready');
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('');
  await page.getByTestId('acp-composer-input').fill('Draft only for Session B');

  // Switching back to Session A restores Session A's persisted draft without leaking Session B's draft
  await page.getByTestId('session-switcher-btn').click();
  await page.getByTestId('session-switch-item-acp-acp-main').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Draft only for Session A');

  // Switch back to Session B and confirm its own persisted draft is still intact
  await page.getByTestId('session-switcher-btn').click();
  await page.getByTestId('session-switch-item-acp-acp-secondary').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Draft only for Session B');
  await assertNoHorizontalOverflow(page, 'notif-direct-acp-switch-isolated-draft');

  // (e) Tapping a notification for a missing ACP or PTY session falls back cleanly to Workbench with bottom-nav visible
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-missing-acp',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'approval',
      title: 'Deleted ACP session',
      body: 'No longer exists',
      sessionId: 'acp-deleted-999',
      sessionKind: 'acp',
      timestamp: 1765600400,
    });
  });
  await page.getByTestId('local-notification-open-btn').click();
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('bottom-nav')).toBeVisible();

  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotificationAction({
      hostId: 'host-studio',
      sessionId: 'pty-deleted-999',
      sessionKind: 'pty',
      kind: 'failure',
    });
  });
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('bottom-nav')).toBeVisible();

  // (f) Tapping a notification while the target host is offline stays on Workbench with bottom-nav visible
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'desktop_sleeping');
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-offline-session',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'approval',
      title: 'Host went offline',
      body: 'Cannot open live session',
      sessionId: 'acp-main',
      sessionKind: 'acp',
      timestamp: 1765600450,
    });
  });
  await page.getByTestId('local-notification-open-btn').click();
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('bottom-nav')).toBeVisible();
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'notif-offline-fallback-nav-works');

  expect(pageErrors).toEqual([]);
});

test('Switching hosts while bootstrap connect or overview fetch is in flight prevents stale Host A data overwriting Host B', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // Part 1: Switch from Host A to Host B while cold-boot mobile_connect(host-studio) is still in flight
  await installMobileCompanionBridge(page, {
    paired: true,
    coldBootOffline: true,
    deferConnectForHostId: 'host-studio',
    deferOverviewForHostId: 'host-studio',
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('connection-banner')).toHaveAttribute('data-connection-state', 'reconnecting');

  await page.getByTestId('header-host-switcher').click();
  await page.getByTestId('quick-switch-host-host-macmini').click();
  await expect(page.getByTestId('header-host-switcher')).toContainText('MacMini-Build');
  await expect(page.getByTestId('acp-session-card-acp-macmini')).toBeVisible();

  // Resolve the stale in-flight bootstrap connect for host-studio; Host B must remain active and uncorrupted
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.resolveDeferredConnect();
    (window as any).__MOBILE_TEST_CONTROL__.resolveDeferredOverview();
  });
  await page.waitForTimeout(100);
  await expect(page.getByTestId('header-host-switcher')).toContainText('MacMini-Build');
  await expect(page.getByTestId('acp-session-card-acp-macmini')).toBeVisible();
  await expect(page.getByTestId('acp-session-card-acp-main')).toHaveCount(0);

  // Part 2: Switch from Host A (with in-flight getOverview) to Host B; resolving stale Host A overview must not overwrite Host B overview
  await installMobileCompanionBridge(page, {
    paired: true,
    deferOverviewForHostId: 'host-studio',
  });
  await page.goto(baseUrl);
  await expect(page.getByTestId('acp-session-card-acp-main')).toBeVisible();

  // Switch to Host B while Host A's bootstrap getOverview is still pending
  await page.getByTestId('header-host-switcher').click();
  await page.getByTestId('quick-switch-host-host-macmini').click();
  await expect(page.getByTestId('header-host-switcher')).toContainText('MacMini-Build');
  await expect(page.getByTestId('acp-session-card-acp-macmini')).toBeVisible();

  // Now resolve stale Host A overview
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.resolveDeferredOverview();
  });
  await page.waitForTimeout(100);

  await page.getByTestId('nav-overview').click();
  await page.getByTestId('overview-tab-usage').click();
  await expect(page.getByTestId('overview-usage-panel')).toContainText('88.0k');
  await expect(page.getByTestId('overview-usage-panel')).not.toContainText('205.0k');
  await assertNoHorizontalOverflow(page, 'host-switch-inflight-overview-isolated');

  expect(pageErrors).toEqual([]);
});

test('Light/Dark theme switching syncs data-theme, theme-color, xterm canvas, semantic quota bars, localized history roles & collapsible host diagnostics with zero overflow at 390x844', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();

  // Switch to Hosts tab and verify diagnostics are collapsed by default, then expand
  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('host-diag-body-host-studio')).toHaveCount(0);
  await page.getByTestId('host-diag-toggle-host-studio').click();
  await expect(page.getByTestId('host-diag-body-host-studio')).toBeVisible();
  await expect(page.getByTestId('host-diag-body-host-studio')).toContainText('A1B2-C3D4-E5F6-0001');
  await expect(page.getByTestId('host-diag-body-host-studio')).toContainText('已连接');
  await assertNoHorizontalOverflow(page, 'hosts-diagnostics-light');

  // Switch theme to Dark via Hosts 3-mode selector and verify html[data-theme] + meta[name=theme-color]
  await page.getByTestId('theme-dark-btn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#14161a');
  await assertNoHorizontalOverflow(page, 'hosts-dark');

  // Overview in Dark mode: semantic quota bar tones (ok & danger) + localized history roles
  await page.getByTestId('nav-overview').click();
  await expect(page.locator('[data-testid="quota-card-q-claude"] .progress-fill[data-tone="ok"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="quota-card-q-claude"] .progress-fill[data-tone="danger"]')).toHaveCount(1);
  await assertNoHorizontalOverflow(page, 'overview-quota-dark');

  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('history-row-hist-1').click();
  await expect(page.getByTestId('history-detail-modal')).toContainText('你');
  await expect(page.getByTestId('history-detail-modal')).toContainText('Agent');
  await expect(page.getByTestId('history-detail-modal')).not.toContainText('assistant');
  await assertNoHorizontalOverflow(page, 'overview-history-detail-dark');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('history-detail-modal')).toHaveCount(0);

  // Workbench & ACP Chat/Diff/Queue in Dark mode (via single-row header & `···` menu)
  await page.getByTestId('nav-workbench').click();
  await assertNoHorizontalOverflow(page, 'workbench-dark');
  await page.getByTestId('acp-session-card-acp-main').click();
  await assertNoHorizontalOverflow(page, 'acp-chat-dark');
  await page.getByTestId('acp-header-diff-btn').click();
  await expect(page.getByTestId('acp-diff-panel')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'acp-diff-dark');
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-queue').click();
  await expect(page.getByTestId('acp-queue-panel')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'acp-queue-dark');

  // PTY terminal syncs canvas theme between Dark and Light via top-bar theme toggle
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('pty-session-card-pty-main').click();
  await expect(page.getByTestId('pty-terminal-stage')).toBeVisible();
  const darkStageBg = await page.getByTestId('pty-terminal-stage').evaluate((el) => getComputedStyle(el).backgroundColor);
  await assertNoHorizontalOverflow(page, 'pty-dark');

  // In-session theme cycle via compact more menu: dark -> light (soft paper canvas #f7f8fa)
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('pty-settings-menu')).toBeVisible();
  await page.getByTestId('session-theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#f6f7f9');
  await page.getByTestId('pty-settings-menu').getByRole('button', { name: '关闭' }).click();
  const lightStageBg = await page.getByTestId('pty-terminal-stage').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(lightStageBg).not.toBe(darkStageBg);
  expect(lightStageBg).toBe('rgb(247, 248, 250)');
  await assertNoHorizontalOverflow(page, 'pty-light');

  expect(pageErrors).toEqual([]);
});

test('PairingSheet handles native QR camera permission denied fallback, scanned #pair URL deep-link, short code detection, and floating host popover without layout shift', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Camera permission denied shows settings button + native fallback (no 8-char short code suggestion) without crashing
  await installMobileCompanionBridge(page, {
    paired: false,
    scanQrResult: { status: 'denied', reason: 'camera_permission_denied' },
  });
  await page.goto(baseUrl);
  await page.getByTestId('empty-pair-btn').click();
  await page.getByTestId('pair-scan-qr-btn').click();
  await expect(page.getByTestId('pair-camera-denied')).toBeVisible();
  await expect(page.getByTestId('pair-camera-denied')).toContainText('相机权限已被拒绝');
  await expect(page.getByTestId('pair-camera-denied')).not.toContainText('短码');
  await page.getByTestId('pair-open-settings-btn').click();
  const settingsCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.getOpenCameraSettingsCalls(),
  );
  expect(settingsCalls).toBe(1);

  // In native runtime, entering an 8-char short code warns it is desktop-Web-only and disables submit
  await page.getByTestId('pair-uri-input').fill('ab12cd34');
  await expect(page.getByTestId('pair-short-code-unsupported')).toBeVisible();
  await expect(page.getByTestId('pair-short-code-hint')).toHaveCount(0);
  await expect(page.getByTestId('pair-submit-btn')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'pairing-denied-and-shortcode');

  // 2. Scanned Web `#pair=...&session=acp-main&kind=acp` URL previews host & pairs straight into session
  await installMobileCompanionBridge(page, {
    paired: false,
    scanQrResult: {
      status: 'scanned',
      value: 'http://192.168.1.20:37219/#pair=valid-studio-ticket&session=acp-main&kind=acp',
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('empty-pair-btn').click();
  await page.getByTestId('pair-scan-qr-btn').click();
  await expect(page.getByTestId('pair-ticket-preview')).toContainText('Studio-Linux');
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'paired-via-scanned-web-url-deeplink');

  // Floating host popover does not shift `.app-main` top position
  await page.getByTestId('session-back-btn').click();
  const mainTopBefore = await page.locator('.app-main').evaluate((el) => el.getBoundingClientRect().top);
  await page.getByTestId('header-host-switcher').click();
  await expect(page.getByTestId('host-switcher-popover')).toBeVisible();
  const mainTopAfter = await page.locator('.app-main').evaluate((el) => el.getBoundingClientRect().top);
  expect(mainTopAfter).toBe(mainTopBefore);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('host-switcher-popover')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test('Web #pair URL hash auto-pairs into target session, immediately scrubs location.hash, and surfaces expired hash errors', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Valid `#pair=...&session=acp-main&kind=acp` auto-pairs and opens ACP session while scrubbing URL hash
  await installMobileCompanionBridge(page, { paired: false });
  await page.goto(`${baseUrl}/#pair=valid-studio-ticket&session=acp-main&kind=acp`);

  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-view')).toHaveAttribute('data-host-name', 'Studio-Linux');
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-active-host', 'Studio-Linux');
  const scrubbedHash = await page.evaluate(() => window.location.hash);
  expect(scrubbedHash).toBe('');
  await assertNoHorizontalOverflow(page, 'hash-auto-pair-acp');

  // 2. Expired `#pair=...` scrubs hash and opens PairingSheet with localized expiry error
  await installMobileCompanionBridge(page, { paired: false });
  await page.goto(`${baseUrl}/#pair=expired-ticket`);
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();
  await expect(page.getByTestId('pair-error')).toContainText('已过期');
  const scrubbedExpiredHash = await page.evaluate(() => window.location.hash);
  expect(scrubbedExpiredHash).toBe('');

  expect(pageErrors).toEqual([]);
});

test('ACP Markdown code blocks, image thumbnails, collapsible approval dock, PTY clipboard failure reporting & localized connection errors', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);
  // Add an ACP session with Markdown + fenced code block
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.addExtraAcpSession(
      'acp-md',
      'Markdown Demo',
      '## Check Result\nVerified **E2EE** with `ChaCha20-Poly1305`.\n\n```rust\nfn ok() -> bool { true }\n```',
    );
  });

  // Trigger refresh and open Markdown session
  await page.getByTestId('workbench-refresh-btn').click();
  await page.getByTestId('acp-session-card-acp-md').click();
  await expect(page.getByTestId('md-code-block')).toBeVisible();
  await expect(page.getByTestId('md-code-block')).toContainText('fn ok() -> bool { true }');
  await assertNoHorizontalOverflow(page, 'acp-markdown-code-block');

  // Draft image attachment renders a visual thumbnail `<img>`
  await page.getByTestId('acp-photo-input').setInputFiles({
    name: 'thumb.png',
    mimeType: 'image/png',
    buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  });
  await expect(page.locator('[data-testid="draft-attachments"] img')).toHaveCount(1);

  // Collapsible approval dock in main ACP session
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('acp-dock-collapse-btn').click();
  await expect(page.getByTestId('dock-perm-req-perm-1')).toBeVisible();
  await page.getByTestId('acp-review-close').click();
  await expect(page.getByTestId('dock-perm-req-perm-1')).toHaveCount(0);
  await page.getByTestId('acp-dock-collapse-btn').click();
  await expect(page.getByTestId('dock-perm-req-perm-1')).toBeVisible();

  await page.getByTestId('acp-review-close').click();

  // PTY clipboard failure reports error toast instead of fake "已复制"
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('pty-session-card-pty-main').click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new Error('Clipboard denied')),
      },
    });
  });
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('pty-settings-menu')).toBeVisible();
  await page.getByTestId('pty-copy-btn').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('复制失败');

  // Readable localized connection error banner never leaks raw English reason tokens
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'desktop_sleeping'));
  await expect(page.getByTestId('connection-banner')).toContainText('休眠');
  await expect(page.getByTestId('connection-banner')).not.toContainText('desktop_sleeping');

  expect(pageErrors).toEqual([]);
});

test('Regression: language toggle never re-runs bootstrap, failed #pair preserves existing paired workspace, and unreachable LAN/route errors show localized Wi-Fi/Tailscale guidance', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Toggling UI language must NOT re-execute cold-start bootstrap RPCs
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();

  const countIdentityCalls = () =>
    page.evaluate(
      () =>
        (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.filter(
          (entry: any) => entry.cmd === 'mobile_get_device_identity',
        ).length,
    );
  const beforeLangToggle = await countIdentityCalls();
  expect(beforeLangToggle).toBe(1);

  await page.getByTestId('header-lang-toggle').click();
  await expect(page.getByTestId('nav-workbench')).toContainText('Workbench');
  await page.waitForTimeout(80);
  expect(await countIdentityCalls()).toBe(1);

  await page.getByTestId('header-lang-toggle').click();
  await expect(page.getByTestId('nav-workbench')).toContainText('工作台');
  await page.waitForTimeout(80);
  expect(await countIdentityCalls()).toBe(1);

  // 2. Expired `#pair=` URL when already paired opens PairingSheet with error, and closing it preserves existing paired workspace (NOT `no-host-empty`)
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(`${baseUrl}/#pair=expired-ticket`);
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();
  await expect(page.getByTestId('pair-error')).toContainText('已过期');
  await page.getByTestId('pairing-sheet').getByRole('button', { name: '关闭' }).click();
  await expect(page.getByTestId('pairing-sheet')).toHaveCount(0);
  await expect(page.getByTestId('no-host-empty')).toHaveCount(0);
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('header-host-switcher')).toContainText('Studio-Linux');
  await assertNoHorizontalOverflow(page, 'expired-hash-restores-existing-host');

  // 3. Unreachable LAN-only pairing error & ConnectionBanner unreachable route error show localized Wi-Fi / Tailscale guidance (never raw English transport string)
  await installMobileCompanionBridge(page, { paired: false });
  await page.goto(`${baseUrl}/#pair=lan-unreachable-ticket`);
  await expect(page.getByTestId('pairing-sheet')).toBeVisible();
  await expect(page.getByTestId('pair-error')).toContainText('同一 Wi-Fi');
  await expect(page.getByTestId('pair-error')).toContainText('Tailscale');
  await expect(page.getByTestId('pair-error')).not.toContainText('Unable to reach desktop host');

  // Also test manual PairingSheet submission with LAN-only unreachable host
  await page.getByTestId('pair-uri-input').fill('cliora-pair://v1/lan-unreachable-manual');
  await expect(page.getByTestId('pair-ticket-preview')).toContainText('LAN-Only-Desktop');
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('pair-error')).toContainText('同一 Wi-Fi');
  await expect(page.getByTestId('pair-error')).toContainText('Tailscale');
  await expect(page.getByTestId('pair-error')).not.toContainText('Unable to reach desktop host');
  await assertNoHorizontalOverflow(page, 'pairing-lan-unreachable-localized');

  // ConnectionBanner with unreachable route reason shows localized Wi-Fi/Tailscale guidance
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.setConnectionState(
      'reconnecting',
      'Unable to reach desktop host on any configured route',
    ),
  );
  await expect(page.getByTestId('connection-banner')).toContainText('Wi-Fi');
  await expect(page.getByTestId('connection-banner')).toContainText('Tailscale');
  await expect(page.getByTestId('connection-banner')).not.toContainText('Unable to reach desktop host');
  await assertNoHorizontalOverflow(page, 'banner-unreachable-localized');

  expect(pageErrors).toEqual([]);
});

test('Short-code pairing contract: desktop Web submit, unsupported-origin/rate-limited errors, and Native Companion App guard', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // (a) Desktop-served Web/PWA short-code submit: redeems short code and pairs straight into targetSessionId
  await installMobileCompanionBridge(page, {
    paired: false,
    canRedeemSameOriginShortCode: true,
    redeemShortCodeOutcome: {
      ok: true,
      result: {
        uri: 'cliora-pair://v1/valid-studio-ticket',
        ticketId: 'tkt-short-1',
        expiresAt: 1765600200,
        targetSessionId: 'acp-main',
        targetSessionKind: 'acp',
      },
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('empty-pair-btn').click();
  await expect(page.getByTestId('pair-uri-input')).toHaveAttribute('placeholder', /ABCD-1234/);
  await page.getByTestId('pair-uri-input').fill('ABCD-1234');
  await expect(page.getByTestId('pair-short-code-hint')).toBeVisible();
  await expect(page.getByTestId('pair-short-code-hint')).toContainText('ABCD-1234');
  await expect(page.getByTestId('pair-submit-btn')).toBeEnabled();
  await page.getByTestId('pair-submit-btn').click();

  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-view')).toHaveAttribute('data-host-name', 'Studio-Linux');
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-active-host', 'Studio-Linux');
  const redeemedCalls = await page.evaluate(() => ({
    redeemed: (window as any).__MOBILE_TEST_CONTROL__.redeemedShortCodes,
    paired: (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.filter(
      (entry: any) => entry.cmd === 'mobile_pair_host',
    ),
  }));
  expect(redeemedCalls.redeemed).toEqual(['ABCD-1234']);
  expect(redeemedCalls.paired).toHaveLength(1);
  expect(redeemedCalls.paired[0].args?.uri).toBe('cliora-pair://v1/valid-studio-ticket');
  await assertNoHorizontalOverflow(page, 'short-code-desktop-web-paired');

  // (b1) Relay / non-desktop Web origin short-code submit: displays unsupported-origin guidance (never "expired" / "已过期")
  await installMobileCompanionBridge(page, {
    paired: false,
    canRedeemSameOriginShortCode: true,
    redeemShortCodeOutcome: {
      ok: false,
      error: {
        code: 'short_code_unsupported_origin',
        message: 'not supported',
        retryable: false,
      },
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('empty-pair-btn').click();
  await page.getByTestId('pair-uri-input').fill('ABCD-1234');
  await page.getByTestId('pair-submit-btn').click();

  const unsupportedErr = page.getByTestId('pair-error');
  await expect(unsupportedErr).toBeVisible();
  await expect(unsupportedErr).toContainText('桌面端 Cliora Web');
  await expect(unsupportedErr).toContainText('cliora-pair://');
  await expect(unsupportedErr).not.toContainText('已过期');
  await expect(unsupportedErr).not.toContainText(/expired/i);
  await assertNoHorizontalOverflow(page, 'short-code-unsupported-origin-error');

  // (b2) Rate-limited short-code submit displays localized rate-limit guidance
  await installMobileCompanionBridge(page, {
    paired: false,
    canRedeemSameOriginShortCode: true,
    redeemShortCodeOutcome: {
      ok: false,
      error: {
        code: 'rate_limited',
        message: 'Too many short-code attempts',
        retryable: true,
      },
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('empty-pair-btn').click();
  await page.getByTestId('pair-uri-input').fill('ABCD-1234');
  await page.getByTestId('pair-submit-btn').click();

  const rateLimitErr = page.getByTestId('pair-error');
  await expect(rateLimitErr).toBeVisible();
  await expect(rateLimitErr).toContainText('次数过多');
  await expect(rateLimitErr).not.toContainText('已过期');
  await assertNoHorizontalOverflow(page, 'short-code-rate-limited-error');

  // (c) Native Companion App guard: no short-code suggestions, warning banner, disabled submit, and zero /api/pair-code fetches
  const pairCodeRequests: string[] = [];
  const onRequest = (req: { url: () => string }) => {
    if (req.url().includes('/api/pair-code')) {
      pairCodeRequests.push(req.url());
    }
  };
  page.on('request', onRequest);

  await installMobileCompanionBridge(page, {
    paired: false,
    canRedeemSameOriginShortCode: false,
    scanQrResult: { status: 'denied', reason: 'camera_permission_denied' },
  });
  await page.goto(baseUrl);
  // Unpaired empty-state welcome copy in Native App must NOT advertise 8-char short codes
  await expect(page.getByTestId('no-host-empty')).toBeVisible();
  await expect(page.getByTestId('no-host-empty')).toContainText('cliora-pair://');
  await expect(page.getByTestId('no-host-empty')).not.toContainText('短码');
  await expect(page.getByTestId('no-host-empty')).not.toContainText(/short code/i);
  await page.getByTestId('empty-pair-btn').click();

  // Trigger camera denied -> must NOT suggest 8-char short codes
  await page.getByTestId('pair-scan-qr-btn').click();
  await expect(page.getByTestId('pair-camera-denied')).toBeVisible();
  await expect(page.getByTestId('pair-camera-denied')).toContainText('cliora-pair://');
  await expect(page.getByTestId('pair-camera-denied')).not.toContainText('短码');
  await expect(page.getByTestId('pair-camera-denied')).not.toContainText(/short code/i);

  // Placeholder must NOT advertise 8-char short codes
  const nativePlaceholder = (await page.getByTestId('pair-uri-input').getAttribute('placeholder')) ?? '';
  expect(nativePlaceholder).toContain('cliora-pair://');
  expect(nativePlaceholder).not.toContain('ABCD-1234');
  expect(nativePlaceholder).not.toContain('短码');
  expect(nativePlaceholder.toLowerCase()).not.toContain('short code');

  // Typing 8-char short code renders warning notice, disables submit, and makes zero /api/pair-code requests
  await page.getByTestId('pair-uri-input').fill('ABCD-1234');
  await expect(page.getByTestId('pair-short-code-unsupported')).toBeVisible();
  await expect(page.getByTestId('pair-short-code-unsupported')).toContainText('cliora-pair://');
  await expect(page.getByTestId('pair-short-code-hint')).toHaveCount(0);
  await expect(page.getByTestId('pair-submit-btn')).toBeDisabled();
  await page.waitForTimeout(150);
  expect(pairCodeRequests).toEqual([]);
  await assertNoHorizontalOverflow(page, 'short-code-native-app-guard');

  page.off('request', onRequest);
  expect(pageErrors).toEqual([]);
});

test('Immersive session shell hides global chrome, switches sessions in-place, and locks visualViewport without status-bar overlap when soft keyboard opens', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true, mockVisualViewport: true });

  await page.goto(baseUrl);
  await expect(page.getByTestId('top-bar')).toBeVisible();
  await expect(page.getByTestId('bottom-nav')).toBeVisible();
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-in-session', 'false');

  // 1. Entering ACP session hides global top-bar & bottom-nav, keeping a single-row immersive header
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-in-session', 'true');
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('bottom-nav')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-header')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'immersive-acp-initial');

  // Input font-size >= 16px prevents iOS Safari auto-zoom on focus
  const acpFontSize = await page
    .getByTestId('acp-composer-input')
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(acpFontSize).toBeGreaterThanOrEqual(16);

  // Simulate iOS Safari/PWA soft keyboard open with visualViewport scroll offset
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(504, 24));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'true');
  const acpVpMetrics = await page.evaluate(() => {
    const rootStyle = document.documentElement.style;
    const shell = document.querySelector('[data-testid="mobile-app-shell"]')!.getBoundingClientRect();
    const header = document.querySelector('[data-testid="acp-session-header"]')!.getBoundingClientRect();
    const composer = document.querySelector('[data-testid="acp-composer-input"]')!.getBoundingClientRect();
    return {
      vvh: rootStyle.getPropertyValue('--vvh'),
      vvt: rootStyle.getPropertyValue('--vvt'),
      shellTop: shell.top,
      shellBottom: shell.bottom,
      headerTop: header.top,
      composerBottom: composer.bottom,
    };
  });
  expect(acpVpMetrics.vvh).toBe('504px');
  expect(acpVpMetrics.vvt).toBe('24px');
  expect(acpVpMetrics.shellTop).toBeGreaterThanOrEqual(23.5);
  expect(acpVpMetrics.shellBottom).toBeLessThanOrEqual(528.5);
  expect(acpVpMetrics.headerTop).toBeGreaterThanOrEqual(23.5);
  expect(acpVpMetrics.composerBottom).toBeLessThanOrEqual(528.5);
  await expect(page.getByTestId('acp-dock-collapse-btn')).toContainText('5');
  await expect(page.getByTestId('batch-allow-btn')).toHaveCount(0);
  await expect.poll(() => page.locator('.session-scroll').evaluate((el) => el.clientHeight)).toBeGreaterThan(180);
  await assertNoHorizontalOverflow(page, 'immersive-acp-keyboard-open');

  // Dismiss keyboard
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(844, 0));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'false');

  // 2. Quick-switch from ACP directly to PTY without returning to Workbench
  await page.getByTestId('session-switcher-btn').click();
  await expect(page.getByTestId('session-switcher-sheet')).toBeVisible();
  await expect(page.getByTestId('session-switcher-host')).toContainText('Studio-Linux');
  await expect(page.getByTestId('session-switch-item-acp-acp-main')).toContainText('当前');
  await page.getByTestId('session-switch-item-pty-pty-main').click();

  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await expect(page.getByTestId('top-bar')).toHaveCount(0);
  await expect(page.getByTestId('bottom-nav')).toHaveCount(0);
  await expect(page.getByTestId('pty-session-header')).toBeVisible();

  const ptyFontSize = await page
    .getByTestId('pty-command-input')
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(ptyFontSize).toBeGreaterThanOrEqual(16);

  // Simulate soft keyboard open inside PTY session
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(480, 16));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'true');
  const ptyVpMetrics = await page.evaluate(() => {
    const header = document.querySelector('[data-testid="pty-session-header"]')!.getBoundingClientRect();
    const controls = document.querySelector('[data-testid="pty-controls"]')!.getBoundingClientRect();
    return {
      headerTop: header.top,
      controlsBottom: controls.bottom,
    };
  });
  expect(ptyVpMetrics.headerTop).toBeGreaterThanOrEqual(15.5);
  expect(ptyVpMetrics.controlsBottom).toBeLessThanOrEqual(496.5);
  await assertNoHorizontalOverflow(page, 'immersive-pty-keyboard-open');

  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(844, 0));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'false');

  // Quick-switch back from PTY to ACP, then back to Workbench restores global chrome
  await page.getByTestId('session-switcher-btn').click();
  await page.getByTestId('session-switch-item-acp-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();

  await page.getByTestId('session-back-btn').click();
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await expect(page.getByTestId('top-bar')).toBeVisible();
  await expect(page.getByTestId('bottom-nav')).toBeVisible();
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-in-session', 'false');
  await assertNoHorizontalOverflow(page, 'returned-to-workbench');

  expect(pageErrors).toEqual([]);
});

test('PTY dual-mode input (collapsible IME row, high-frequency keys & IME guard), desktop-width pty_resize protection, and mobile-width auto-resize sync', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true, mockVisualViewport: true });

  await page.goto(baseUrl);
  await page.getByTestId('pty-session-card-pty-main').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'desktop');

  // Desktop 120-col PTY shows clear horizontal swipe reading hint on 390px phone
  await expect(page.getByTestId('pty-desktop-swipe-hint')).toBeVisible();

  // Primary high-frequency keys exist in first-screen accessory bar
  for (const keyId of ['esc', 'tab', 'ctrl', 'up', 'down', 'left', 'right', 'ctrl_c', 'enter']) {
    await expect(page.getByTestId(`pty-key-${keyId}`)).toBeVisible();
  }

  // Collapse and re-expand the IME command input row
  await expect(page.getByTestId('pty-input-row')).toBeVisible();
  await expect(page.getByTestId('pty-input-toggle')).toHaveAttribute('aria-expanded', 'true');
  await page.getByTestId('pty-input-toggle').click();
  await expect(page.getByTestId('pty-input-row')).toHaveCount(0);
  await expect(page.getByTestId('pty-input-toggle')).toHaveAttribute('aria-expanded', 'false');
  await assertNoHorizontalOverflow(page, 'pty-input-collapsed');

  await page.getByTestId('pty-input-toggle').click();
  await expect(page.getByTestId('pty-input-row')).toBeVisible();
  await expect(page.getByTestId('pty-input-toggle')).toHaveAttribute('aria-expanded', 'true');

  // High-frequency keys + sticky Ctrl modifier + IME isComposing Enter protection
  await page.getByTestId('pty-key-tab').click();
  await page.getByTestId('pty-key-down').click();
  await page.getByTestId('pty-key-left').click();
  await page.getByTestId('pty-key-right').click();
  await page.getByTestId('pty-key-enter').click();

  await page.getByTestId('pty-key-ctrl').click();
  await expect(page.getByTestId('pty-key-ctrl')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('pty-command-input').fill('l');
  await page.getByTestId('pty-send-btn').click();
  await expect(page.getByTestId('pty-key-ctrl')).toHaveAttribute('aria-pressed', 'false');

  // Enter during IME composition (`isComposing: true`) must NOT prematurely submit
  await page.getByTestId('pty-command-input').fill('中文命令');
  await page.getByTestId('pty-command-input').evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }),
    );
  });
  await expect(page.getByTestId('pty-command-input')).toHaveValue('中文命令');
  // Real Enter after composition submits cleanly
  await page.getByTestId('pty-command-input').press('Enter');
  await expect(page.getByTestId('pty-command-input')).toHaveValue('');

  const sentSequences = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog
      .filter((r: any) => r.method === 'pty_write_input')
      .map((r: any) => {
        const bin = atob(r.params.data_base64);
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        return new TextDecoder().decode(bytes);
      }),
  );
  expect(sentSequences).toEqual(['\t', '\x1b[B', '\x1b[D', '\x1b[C', '\r', '\x0c', '中文命令\r']);

  // Desktop width mode NEVER sends `pty_resize` even on viewport resize, input toggle, or font zoom
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(520, 0));
  await page.getByTestId('pty-input-toggle').click();
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('pty-zoom-in').click();
  await page.getByTestId('pty-settings-menu').getByRole('button', { name: '关闭' }).click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(844, 0));
  await page.waitForTimeout(320);

  const desktopResizeCalls = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'pty_resize'),
  );
  expect(desktopResizeCalls).toHaveLength(0);

  // Switch to mobile width mode -> swipe hint hides, and subsequent viewport/font changes auto-sync `pty_resize`
  await page.getByTestId('pty-width-owner-badge').click();
  await page.getByTestId('pty-width-mobile-btn').click();
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'mobile');
  await page.getByTestId('pty-settings-menu').getByRole('button', { name: '关闭' }).click();
  await expect(page.getByTestId('pty-desktop-swipe-hint')).toHaveCount(0);

  // Trigger stage height change via visualViewport keyboard open -> debounced `pty_resize` fires automatically
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(480, 0));
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'pty_resize').length,
      ),
    )
    .toBeGreaterThanOrEqual(1);

  const afterViewportResizeCount = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'pty_resize').length,
  );

  // Font zoom while in mobile width mode also auto-syncs `pty_resize` with updated cols/rows
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('pty-zoom-out').click();
  await page.getByTestId('pty-settings-menu').getByRole('button', { name: '关闭' }).click();
  await expect
    .poll(async () =>
      page.evaluate(() =>
        (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'pty_resize').length,
      ),
    )
    .toBeGreaterThan(afterViewportResizeCount);

  const latestResize = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'pty_resize');
    return calls[calls.length - 1]?.params;
  });
  expect(latestResize.session_id).toBe('pty-main');
  expect(latestResize.cols).toBeGreaterThanOrEqual(32);
  expect(latestResize.rows).toBeGreaterThanOrEqual(12);
  await expect(page.getByTestId('pty-width-owner-badge')).toContainText(`${latestResize.cols}×${latestResize.rows}`);
  await assertNoHorizontalOverflow(page, 'pty-mobile-auto-resized');

  expect(pageErrors).toEqual([]);
});

test('Workbench Windows path titles, UUID noise reduction, compact clear-attention bar, Overview usage formatting/share bars & light terminal #f7f8fa alignment', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const rawUuidTarget = '956c20be-1111-4222-8333-123456801be3';
  const verboseRemoteSessionId = `cliora-${rawUuidTarget}-abcdef801be3`;

  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    extraPtySessions: [
      {
        id: 'pty-win',
        toolId: 'open_code',
        projectId: 'proj-win',
        directory: 'C:\\Users\\12976\\project\\cliora\\',
        mode: 'normal',
        running: true,
        exitCode: null,
        startedAt: 1765599600,
      },
      {
        id: 'pty-uuid-ssh',
        toolId: 'claude',
        projectId: `remote:${rawUuidTarget}`,
        targetId: rawUuidTarget,
        directory: '/srv/work/inference-api',
        mode: 'normal',
        running: true,
        exitCode: null,
        startedAt: 1765599700,
      },
    ],
    extraUnattachedRemote: [
      {
        interaction: 'terminal',
        controlled: true,
        remoteSessionId: verboseRemoteSessionId,
        projectId: `remote:${rawUuidTarget}`,
        targetId: rawUuidTarget,
        toolId: 'codex',
        directory: '/opt/services/data-sync',
        mode: 'normal',
        startedAt: 1765591000,
        lastSeenAt: 1765600100,
      },
    ],
    usageReportOverride: {
      generatedAt: 1765600000000,
      from: 1765000000000,
      to: 1765600000000,
      bucket: 'day',
      currency: 'USD',
      totals: {
        requests: 357230,
        usageRecords: 357230,
        unknownRequestRecords: 0,
        sessions: 1248,
        input: 40_000_000_000,
        cacheRead: 10_000_000_000,
        cacheWrite: 2_419_860_000,
        output: 10_000_000_000,
        total: 62_419_860_000,
        cost: 10535.77,
        unpricedTokens: 0,
      },
      previous: null,
      timeline: [],
      byTool: [
        {
          key: 'open_code',
          label: 'open_code',
          toolId: 'open_code',
          model: null,
          projectId: null,
          priced: true,
          totals: {
            requests: 214338,
            usageRecords: 214338,
            unknownRequestRecords: 0,
            sessions: 748,
            input: 30_000_000_000,
            cacheRead: 5_000_000_000,
            cacheWrite: 2_000_000_000,
            output: 8_000_000_000,
            total: 45_000_000_000,
            cost: 7200.5,
            unpricedTokens: 0,
          },
        },
        {
          key: 'claude',
          label: 'claude',
          toolId: 'claude',
          model: null,
          projectId: null,
          priced: true,
          totals: {
            requests: 142892,
            usageRecords: 142892,
            unknownRequestRecords: 0,
            sessions: 500,
            input: 10_000_000_000,
            cacheRead: 5_000_000_000,
            cacheWrite: 419_860_000,
            output: 2_000_000_000,
            total: 17_419_860_000,
            cost: 3335.27,
            unpricedTokens: 0,
          },
        },
      ],
      byModel: [
        {
          key: 'claude-sonnet-4',
          label: 'claude-sonnet-4',
          toolId: 'claude',
          model: 'claude-sonnet-4',
          projectId: null,
          priced: true,
          totals: {
            requests: 120000,
            usageRecords: 120000,
            unknownRequestRecords: 0,
            sessions: 400,
            input: 1_800_000,
            cacheRead: 250_000,
            cacheWrite: 100_000,
            output: 300_000,
            total: 2_450_000,
            cost: 120.5,
            unpricedTokens: 0,
          },
        },
        {
          key: 'gpt-5-codex',
          label: 'gpt-5-codex',
          toolId: 'codex',
          model: 'gpt-5-codex',
          projectId: null,
          priced: true,
          totals: {
            requests: 22000,
            usageRecords: 22000,
            unknownRequestRecords: 0,
            sessions: 100,
            input: 200_000,
            cacheRead: 50_000,
            cacheWrite: 20_000,
            output: 80_000,
            total: 350_000,
            cost: 15.2,
            unpricedTokens: 0,
          },
        },
      ],
      byProject: [],
      topSessions: [],
      models: ['claude-sonnet-4', 'gpt-5-codex'],
      untimedRequests: 0,
      duplicateRequests: 0,
      partialSessions: 0,
      staleSessions: 0,
      mixedCurrency: false,
      latestEventAt: 1765600000000,
      priceSources: ['builtin'],
      scans: [],
    },
  });

  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();

  // 1. Compact single-line clear-attention bar when zero blocking items exist
  await expect(page.getByTestId('attention-clear-bar')).toBeVisible();
  await expect(page.getByTestId('attention-list')).toHaveCount(0);
  await expect(page.getByTestId('workbench-quick-launch-btn')).toBeVisible();

  // 2. Windows path basename extraction & canonical tool name on PTY session card
  const winCard = page.getByTestId('pty-session-card-pty-win');
  await expect(winCard.locator('.card__title')).toHaveText('cliora');
  await expect(winCard).toContainText('OpenCode');
  await expect(winCard).not.toContainText('open_code');

  // 3. Unresolved UUID SSH target collapses to short tag `SSH · #956c` (never raw 36-char UUID)
  const uuidChip = page.getByTestId(`host-filter-${rawUuidTarget}`);
  await expect(uuidChip).toHaveText('SSH · #956c');
  const uuidPtyCard = page.getByTestId('pty-session-card-pty-uuid-ssh');
  await expect(uuidPtyCard).toContainText('SSH · #956c');
  await expect(uuidPtyCard).not.toContainText(rawUuidTarget);

  // 4. Unattached remote session uses directory basename as main title and short 6-char tail `#801be3`
  const unattachedCard = page.getByTestId(`unattached-ssh-${verboseRemoteSessionId}`);
  await expect(unattachedCard.locator('.card__title')).toHaveText('data-sync');
  await expect(unattachedCard).toContainText('#801be3');
  await expect(unattachedCard).toContainText('SSH · #956c');
  await expect(unattachedCard).not.toContainText(verboseRemoteSessionId);
  await assertNoHorizontalOverflow(page, 'workbench-denoised-and-compact-bar');

  // 5. Overview Usage tab: B/M/k units, thousands separators, canonical tool names & proportional share bars
  await page.getByTestId('nav-overview').click();
  await page.getByTestId('overview-tab-usage').click();
  await expect(page.getByTestId('usage-stat-requests')).toHaveText('357,230');
  await expect(page.getByTestId('usage-stat-sessions')).toHaveText('1,248');
  await expect(page.getByTestId('usage-stat-tokens')).toHaveText('62.42B');
  await expect(page.getByTestId('usage-stat-cost')).toHaveText('$10,535.77');

  const openCodeRow = page.getByTestId('usage-tool-row-open_code');
  await expect(openCodeRow).toContainText('OpenCode');
  await expect(openCodeRow).not.toContainText('open_code');
  await expect(openCodeRow).toContainText('72%');
  await expect(openCodeRow).toContainText('45.00B');
  await expect(openCodeRow).toContainText('214,338');

  const claudeRow = page.getByTestId('usage-tool-row-claude');
  await expect(claudeRow).toContainText('Claude Code');
  await expect(claudeRow).toContainText('28%');
  await expect(claudeRow).toContainText('17.42B');
  await expect(claudeRow).toContainText('142,892');

  const [openCodeBarWidth, claudeBarWidth] = await Promise.all([
    page.getByTestId('usage-tool-bar-open_code').evaluate((el) => Number.parseFloat((el as HTMLElement).style.width)),
    page.getByTestId('usage-tool-bar-claude').evaluate((el) => Number.parseFloat((el as HTMLElement).style.width)),
  ]);
  expect(openCodeBarWidth).toBeGreaterThan(70);
  expect(claudeBarWidth).toBeGreaterThan(25);
  expect(openCodeBarWidth).toBeGreaterThan(claudeBarWidth);

  await expect(page.getByTestId('usage-by-model-card')).toContainText('2.45M');
  await expect(page.getByTestId('usage-by-model-card')).toContainText('350.0k');
  await assertNoHorizontalOverflow(page, 'overview-usage-formatted');

  // 6. Light theme terminal stage canvas aligns with soft paper `#f7f8fa` & Windows title in session header
  await page.getByTestId('nav-workbench').click();
  await page.getByTestId('pty-session-card-pty-win').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  await expect(page.getByTestId('session-header-title')).toHaveText('cliora');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  const lightCanvas = await page.evaluate(() => {
    const stage = document.querySelector('[data-testid="pty-terminal-stage"]') as HTMLElement;
    const xtermScrollable = stage.querySelector('.xterm-scrollable-element') as HTMLElement | null;
    const termBgVar = getComputedStyle(document.documentElement).getPropertyValue('--term-bg').trim();
    return {
      stageBg: getComputedStyle(stage).backgroundColor,
      xtermBg: xtermScrollable ? getComputedStyle(xtermScrollable).backgroundColor : null,
      termBgVar,
    };
  });
  expect(lightCanvas.termBgVar.toLowerCase()).toBe('#f7f8fa');
  expect(lightCanvas.stageBg).toBe('rgb(247, 248, 250)');
  expect(lightCanvas.xtermBg).toBe('rgb(247, 248, 250)');
  await assertNoHorizontalOverflow(page, 'pty-win-light-canvas');

  expect(pageErrors).toEqual([]);
});

test('long mobile ACP history virtualizes 400 messages and reveals older search hits without losing drafts', async ({ page }) => {
  const timeline = Array.from({ length: 400 }, (_, index) => ({
    kind: 'message',
    id: `history-${index}`,
    role: index % 2 ? 'agent' : 'user',
    text: index === 0 ? 'unique_old_prompt' : `**Message** ${index}`,
    turnId: `turn-${Math.floor(index / 2)}`,
    truncated: false,
    subagent: null,
    protocolBound: true,
  }));
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    acpMainOverride: { state: 'ready', pending: [], timeline },
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-virtual-list')).toHaveAttribute('data-virtualized', 'true');
  await expect(page.getByTestId('acp-msg-history-399')).toBeInViewport();
  await expect(page.getByTestId('acp-msg-history-0')).toHaveCount(0);
  const messages = page.locator('[data-item-id^="history-"]');
  const initialMounted = await messages.count();
  // Virtualizer mounts only viewport + overscan rows, never all 400 DOM nodes
  expect(initialMounted).toBeGreaterThan(0);
  expect(initialMounted).toBeLessThan(60);

  // User scroll-up escapes sticky auto-follow and surfaces jump-to-bottom FAB
  await page.locator('.session-scroll').evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollTop - 1600);
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.getByTestId('acp-scroll-bottom-btn')).toBeVisible();

  const readingTop = await page.locator('.session-scroll').evaluate((el) => el.scrollTop);
  await page.getByTestId('session-switcher-btn').click();
  await page.getByTestId('session-switch-item-pty-pty-main').click();
  await page.getByTestId('session-switcher-btn').click();
  await page.getByTestId('session-switch-item-acp-acp-main').click();
  await expect.poll(() => page.locator('.session-scroll').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(readingTop - 300);
  await expect(page.getByTestId('acp-scroll-bottom-btn')).toBeVisible();

  await page.getByTestId('acp-composer-input').fill('unfinished');
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-search').click();
  await page.getByTestId('acp-search-input').fill('unique_old_prompt');
  await expect(page.getByTestId('acp-msg-history-0')).toBeInViewport();
  await expect(page.getByTestId('acp-msg-history-0').locator('mark.acp-search-mark')).toContainText('unique_old_prompt');
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('unfinished');
});

test('390x844 mobile ACP full chat features: process folding, Markdown tables/code wrap, terminal/media/diff, slash/@/suggestions/config, AskUser, Layer-2, fork, search/outline/export, TPS & recovery', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    acpMainOverride: {
      state: 'ready',
      pending: ['req-ask-1'],
      commands: [
        { name: 'compact', description: 'Compact conversation context', inputHint: null },
        { name: 'review', description: 'Review current diff', inputHint: '[scope]' },
      ],
      suggestions: [
        { label: 'Summarize test failures', prompt: 'Summarize test failures' },
        { label: 'Add regression coverage', prompt: 'Add regression coverage' },
      ],
      config: {
        modes: {
          currentModeId: 'architect',
          availableModes: [
            { id: 'architect', name: 'Architect', description: 'Plan carefully' },
            { id: 'code', name: 'Code', description: 'Edit files directly' },
          ],
        },
        options: [],
        models: {
          currentModelId: 'claude-sonnet-4',
          availableModels: [
            { modelId: 'claude-sonnet-4', name: 'Claude Sonnet 4', description: null },
            { modelId: 'claude-opus-4', name: 'Claude Opus 4', description: null },
          ],
        },
      },
      info: {
        title: 'Full ACP Feature Showcase',
        updatedAt: null,
        usage: { used: 42000, size: 200000, cost: { amount: 0.42, currency: 'USD' } },
      },
      terminals: [
        {
          terminalId: 'term-live-1',
          command: 'cargo test --lib',
          args: [],
          cwd: '/srv/project/cliora',
          output: 'running 18 tests\ntest authz::ok ... ok\n',
          truncated: false,
          released: false,
          exitStatus: null,
          agentOwned: false,
          cancel: true,
          subagent: null,
        },
      ],
      media: [
        {
          id: 'img-1',
          kind: 'image',
          mimeType: 'image/png',
          bytes: 128,
          title: 'Architecture Diagram',
          available: true,
          reason: null,
        },
      ],
      timeline: [
        {
          kind: 'message',
          id: 'm-user-rich-1',
          role: 'user',
          text: 'Inspect authz, run tests, and explain the metrics table.',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
          protocolBound: true,
        },
        {
          kind: 'message',
          id: 'th-1',
          role: 'thought',
          text: 'Analyzing hidden_keyword_inside_folded_step before running tests.',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'tool',
          id: 'tool-exec-1',
          callId: 'call-exec-1',
          title: 'Run cargo test',
          toolKind: 'execute',
          status: 'completed',
          content: [
            { type: 'terminal', terminalId: 'term-live-1' },
            {
              type: 'diff',
              path: 'src/authz.rs',
              oldText: 'let allowed = false;\n',
              newText: 'let allowed = true;\n',
            },
            { type: 'image', mediaId: 'img-1', mimeType: 'image/png', title: 'Architecture Diagram' },
          ],
          locations: [{ path: 'src/authz.rs', line: 10 }],
          rawInput: '{"cmd":"cargo test"}',
          output: { text: '18 passed', error: false, truncated: false },
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'tool',
          id: 'tool-fail-1',
          callId: 'call-fail-1',
          title: 'Lint check',
          toolKind: 'execute',
          status: 'failed',
          content: [{ type: 'text', text: 'lint warning on line 42' }],
          locations: [],
          rawInput: '{"cmd":"cargo clippy"}',
          output: { text: 'clippy failed', error: true, truncated: false },
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'subagent',
          id: 'sub-1',
          sessionId: 'sub-session-1',
          title: 'Security Reviewer',
          status: 'completed',
          summary: 'Verified zero secret leakage.',
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'compaction',
          id: 'cmp-1',
          status: 'completed',
          summary: 'Compacted earlier 12 turns.',
          progress: null,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'message',
          id: 'm-agent-rich-1',
          role: 'agent',
          text: [
            '| Module | Status |',
            '| --- | --- |',
            '| authz | pass |',
            '| relay | pass |',
            '',
            '```ts',
            'const longLineExampleForSoftWrapToggle = "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz";',
            '```',
          ].join('\n'),
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'turn',
          id: 'turn-end-1',
          turnId: 'turn-1',
          reason: 'end_turn',
          subagent: null,
        },
        {
          kind: 'tool',
          id: 'tool-ask-1',
          callId: 'call-ask-1',
          title: 'AskUserQuestion',
          toolKind: 'other',
          status: 'pending',
          content: [],
          locations: [],
          rawInput: null,
          capabilities: [],
          turnId: 'turn-2',
          subagent: null,
          permission: {
            requestId: 'req-ask-1',
            turnId: 'turn-2',
            description: 'Which test profile should we run next?',
            options: [
              { optionId: 'fast', name: 'Fast unit tests', kind: 'allow_once' },
              { optionId: 'full', name: 'Full E2E suite', kind: 'allow_once' },
            ],
            userQuestion: {
              question: 'Which test profile should we run next?',
              header: 'Test Profile',
              multiSelect: false,
            },
          },
        },
      ],
    },
  });

  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-diff-badge')).toHaveText('2');

  // 1. Markdown table & code block soft-wrap/scroll toggle
  await expect(page.getByTestId('md-table')).toBeVisible();
  await expect(page.getByTestId('md-table')).toContainText('authz');
  const codeWrapBtn = page.getByTestId('md-code-wrap-toggle').first();
  await expect(codeWrapBtn).toHaveAttribute('aria-pressed', 'true');
  await codeWrapBtn.click();
  await expect(codeWrapBtn).toHaveAttribute('aria-pressed', 'false');

  // 2. Process folding, failed highlight, terminal kill, inline diff & lazy media lightbox
  const processCard = page.locator('[data-testid^="acp-process-"]').first();
  await expect(processCard).toBeVisible();
  await expect(page.locator('[data-testid^="process-failed-"]').first()).toBeVisible();
  // Expand the exec tool inside the process card to check terminal, inline diff, and lazy media
  const execToggle = page.getByTestId('tool-toggle-tool-exec-1');
  if (!(await execToggle.isVisible())) {
    await page.locator('[data-testid^="process-toggle-"]').first().click();
  }
  await execToggle.click();
  await expect(page.getByTestId('tool-terminal-term-live-1')).toContainText('running 18 tests');
  await page.getByTestId('tool-terminal-kill-term-live-1').click();
  await expect(page.getByTestId('tool-terminal-term-live-1')).toContainText('137');

  const inlineDiffToggle = page.locator('[data-testid^="tool-diff-tool-exec-1-"][data-testid$="-toggle"]').first();
  await inlineDiffToggle.click();
  await expect(page.locator('[data-testid^="tool-diff-tool-exec-1-"][data-testid$="-lines"]').first()).toContainText(
    'let allowed = true;',
  );

  const mediaImgBtn = page.getByTestId('tool-media-img-1-img-btn');
  await expect(mediaImgBtn).toBeVisible();
  await mediaImgBtn.click();
  await expect(page.getByTestId('acp-media-lightbox')).toBeVisible();
  await page.getByTestId('acp-media-lightbox-close').click();
  await expect(page.getByTestId('acp-media-lightbox')).toHaveCount(0);

  // Subagent & compaction cards visible
  await expect(page.getByTestId('acp-subagent-sub-1')).toContainText('Security Reviewer');
  await expect(page.getByTestId('acp-compaction-cmp-1')).toBeVisible();

  // 3. Dedicated AskUserQuestion card in action dock
  await page.getByTestId('acp-dock-collapse-btn').click();
  await expect(page.getByTestId('acp-ask-user-card')).toBeVisible();
  await page.getByTestId('ask-user-opt-req-ask-1-fast').click();
  await page.getByTestId('ask-user-submit-btn').click();
  await expect(page.getByTestId('acp-ask-user-card')).toHaveCount(0);

  if (await page.getByTestId('acp-review-close').count()) await page.getByTestId('acp-review-close').click();

  // 4. Context chip + hover/tap popover + /compact trigger
  await expect(page.getByTestId('acp-context-chip')).toBeVisible();
  await page.getByTestId('acp-context-trigger').click();
  await expect(page.getByTestId('acp-context-popover')).toBeVisible();
  await expect(page.getByTestId('acp-context-popover')).toContainText('21%');
  await page.getByTestId('acp-context-trigger').click();
  await expect(page.getByTestId('acp-context-popover')).toHaveCount(0);

  // 5. Slash menu, @ file mention attachment, suggestions, and mode/model switching
  await expect(page.getByTestId('acp-suggestions-bar')).toBeVisible();
  await page.getByTestId('acp-suggestion-chip-0').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Summarize test failures');

  await page.getByTestId('acp-composer-input').fill('/com');
  await expect(page.getByTestId('acp-slash-menu')).toBeVisible();
  await page.getByTestId('slash-cmd-compact').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('/compact ');

  await page.getByTestId('acp-composer-input').fill('Check @authz');
  await expect(page.getByTestId('acp-mention-menu')).toBeVisible();
  await page.getByTestId('mention-file-src/authz.rs').click();
  await expect(page.getByTestId('draft-file-src/authz.rs')).toBeVisible();

  await page.getByTestId('acp-setting-mode').click();
  await page.getByTestId('acp-setting-opt-code').click();
  await expect(page.getByTestId('acp-setting-mode')).toContainText('Code');

  await page.getByTestId('acp-setting-model').click();
  await page.getByTestId('acp-setting-opt-claude-opus-4').click();
  await expect(page.getByTestId('acp-setting-model')).toContainText('Opus 4');

  // 6. Search (auto-expands hidden step & highlights <mark>), Outline, Export via `···` menu
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-search').click();
  await expect(page.getByTestId('acp-search-bar')).toBeVisible();
  await page.getByTestId('acp-search-input').fill('hidden_keyword_inside_folded_step');
  await expect(page.getByTestId('acp-search-counter')).toContainText('1/1');
  await expect(page.getByTestId('acp-msg-th-1').locator('mark.acp-search-mark')).toContainText(
    'hidden_keyword_inside_folded_step',
  );
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-search-bar')).toHaveCount(0);

  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-outline').click();
  await expect(page.getByTestId('acp-outline-sheet')).toBeVisible();
  await page.getByTestId('outline-turn-1').click();
  await expect(page.getByTestId('acp-outline-sheet')).toHaveCount(0);

  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-export').click();
  await expect(page.getByTestId('acp-export-sheet')).toBeVisible();
  await expect(page.getByTestId('acp-export-preview')).toContainText('Full ACP Feature Showcase');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-export-sheet')).toHaveCount(0);

  // 7. Layer-2 queue peek bar visible + Fork session switches into new forked session
  await expect(page.getByTestId('acp-layer2-bar')).toBeVisible();
  await page.getByTestId('msg-fork-m-user-rich-1').click();
  await expect(page.getByTestId('session-header-title')).toContainText('(Fork 1)');

  // 8. Ended session recovery (Reconnect clears both acp-ended-notice and endedSessions banner)
  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    ctl.mutateAcpSession('acp-fork-1', {
      state: 'failed',
      endReason: 'process_crashed',
    });
    ctl.emitAcpEvent('acp-fork-1', {
      kind: 'status',
      seq: 130,
      status: {
        state: 'failed',
        foreground: {
          state: 'idle',
          stopReason: null,
          insertion: { state: 'none', messageId: null, idempotencyKey: null },
        },
        background: { known: false, items: [] },
        pending: [],
        lastTurnReason: 'failed',
        endReason: 'process_crashed',
      },
    });
    ctl.emit({
      kind: 'session_ended',
      payload: {
        host_id: 'host-studio',
        info: {
          sessionId: 'acp-fork-1',
          reason: 'process_crashed',
          exitCode: 1,
          endedAt: 1765600999,
        },
      },
    });
  });
  await expect(page.getByTestId('acp-ended-notice')).toBeVisible();
  await expect(page.getByTestId('connection-banner')).toHaveAttribute(
    'data-connection-state',
    'session_ended',
  );
  await page.getByTestId('acp-resume-btn').click();
  await expect(page.getByTestId('session-header-title')).toContainText('Resumed Session');
  await expect(page.getByTestId('acp-ended-notice')).toHaveCount(0);
  await expect(page.getByTestId('connection-banner')).toHaveCount(0);

  await assertNoHorizontalOverflow(page, 'mobile-390-full-acp-features');
  expect(pageErrors).toEqual([]);
});

test('1280x800 Web wide-screen 3-pane workbench, collapsible Diff/Queue inspector, keyboard shortcuts (Enter/IME/Esc/Ctrl+K), unread document.title, active-session notification suppression & zh/en light/dark', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await installMobileCompanionBridge(page, {
    paired: true,
    extraAcpSessions: [
      {
        id: 'acp-secondary',
        toolId: 'codex',
        projectId: 'proj-cliora',
        directory: '/srv/project/cliora',
        mode: 'normal',
        interaction: 'acp',
        state: 'ready',
        nativeSessionId: 'native-codex-2',
        resume: 'none',
        authError: null,
        timeline: [
          {
            kind: 'message',
            id: 'm-sec-1',
            role: 'agent',
            text: 'Secondary wide-screen session ready for inspection.',
            truncated: false,
            turnId: 'turn-sec-1',
            subagent: null,
          },
        ],
        pending: [],
        grants: [],
        terminals: [],
        omittedTerminalIds: [],
        plans: [],
        plan: [],
        commands: [],
        config: { modes: null, options: [], models: null },
        info: { title: 'Secondary Codex Task', updatedAt: null, usage: null },
        agent: null,
        connection: null,
        foreground: null,
        background: { known: false, items: [] },
        media: [],
        diagnostics: [],
        lastTurnReason: '',
        endReason: '',
        seq: 1,
        services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
        transport: null,
        queue: { items: [], paused: false, error: '' },
        suggestions: [],
        autoApprove: false,
        autoApproveToggle: true,
      },
    ],
  });

  await page.goto(baseUrl);

  // 1. Wide 3-pane workbench layout active (>=960px), persistent left rail, Prompt-First launcher canvas, no mobile bottom-nav
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-wide-layout', 'true');
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await expect(page.getByTestId('wide-main-stage')).toBeVisible();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('session-launcher-canvas').locator('select')).toHaveCount(0);
  await expect(page.getByTestId('bottom-nav')).toHaveCount(0);
  await expect(page.getByTestId('workbench-view')).toHaveAttribute('data-rail-mode', 'true');

  // 2. Unread browser document.title badge reflects pending attention + secret notices (4 items)
  await expect.poll(() => page.title()).toBe('(3) Cliora');
  await assertNoHorizontalOverflow(page, 'wide-1280-empty-light-zh');

  // 3. Selecting an ACP session in the left rail opens 3-pane view: Left Rail + Center Chat + Right Diff/Queue Inspector Drawer
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-card-acp-main')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('acp-session-view')).toHaveAttribute('data-wide-layout', 'true');
  await expect(page.getByTestId('acp-timeline')).toBeVisible();
  await expect(page.getByTestId('acp-composer')).toBeVisible();
  await expect(page.getByTestId('acp-inspector-drawer')).toBeVisible();
  await expect(page.getByTestId('acp-diff-panel')).toBeVisible();
  await expect(page.getByTestId('acp-diff-badge')).toHaveText('2');

  // Verify all 3 panes sit side-by-side horizontally without overlap
  const paneBoxes = await Promise.all([
    page.getByTestId('wide-left-rail').boundingBox(),
    page.getByTestId('acp-timeline').boundingBox(),
    page.getByTestId('acp-inspector-drawer').boundingBox(),
  ]);
  expect(paneBoxes[0] && paneBoxes[1] && paneBoxes[2]).toBeTruthy();
  expect(paneBoxes[0]!.x + paneBoxes[0]!.width).toBeLessThanOrEqual(paneBoxes[1]!.x + 2);
  expect(paneBoxes[1]!.x + paneBoxes[1]!.width).toBeLessThanOrEqual(paneBoxes[2]!.x + 2);

  // Switch right inspector drawer to Queue tab, collapse it, and expand it back
  await page.getByTestId('acp-inspector-tab-queue').click();
  await expect(page.getByTestId('acp-queue-panel')).toBeVisible();
  await expect(page.getByTestId('acp-timeline')).toBeVisible();
  await page.getByTestId('acp-inspector-close-btn').click();
  await expect(page.getByTestId('acp-inspector-drawer')).toHaveCount(0);
  await page.getByTestId('acp-inspector-toggle-btn').click();
  await expect(page.getByTestId('acp-inspector-drawer')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-1280-3pane-acp-light-zh');

  // 4. Keyboard shortcuts: Ctrl+K quick session switcher + filtering + Enter selection
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('quick-session-switcher')).toBeVisible();
  await page.getByTestId('quick-switcher-input').fill('Secondary');
  await expect(page.getByTestId('quick-switcher-item-acp-acp-secondary')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('quick-session-switcher')).toHaveCount(0);
  await expect(page.getByTestId('acp-timeline')).toContainText('Secondary wide-screen session ready');
  await expect(page.getByTestId('acp-session-card-acp-secondary')).toHaveAttribute('data-selected', 'true');

  // 5. Composer Enter sends on wide, Shift+Enter inserts newline, IME composition Enter does NOT send
  const composer = page.getByTestId('acp-composer-input');
  await composer.click();
  await composer.fill('First line');
  await composer.press('Shift+Enter');
  await composer.type('Second line');
  await expect(composer).toHaveValue('First line\nSecond line');

  // Simulate IME composition Enter: must NOT trigger acp_send_prompt
  const sendCountBeforeIme = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
  );
  await composer.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '测试' }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测试' }));
  });
  const sendCountAfterIme = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
  );
  expect(sendCountAfterIme).toBe(sendCountBeforeIme);

  // Plain Enter outside IME sends prompt on wide Web (default 'enter' shortcut mode)
  await composer.press('Enter');
  await expect.poll(async () =>
    page.evaluate(
      () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
    ),
  ).toBe(sendCountBeforeIme + 1);

  // Stop the turn so composer returns to direct send mode for shortcut toggle check
  await page.getByTestId('acp-stop-btn').click();
  await expect(page.getByTestId('acp-send-btn')).toBeVisible();

  // Configurable send-shortcut preference: switch to Ctrl/Cmd+Enter mode, verify Enter inserts newline & Ctrl+Enter sends
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('acp-settings-menu')).toBeVisible();
  const shortcutToggle = page.getByTestId('session-send-shortcut-toggle');
  await expect(shortcutToggle).toHaveAttribute('data-send-shortcut', 'enter');
  await shortcutToggle.click();
  await expect(shortcutToggle).toHaveAttribute('data-send-shortcut', 'mod_enter');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-settings-menu')).toHaveCount(0);

  const sendCountBeforeMod = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
  );
  await composer.click();
  await composer.fill('Mod enter line 1');
  await composer.press('Enter');
  await composer.type('Mod enter line 2');
  await expect(composer).toHaveValue('Mod enter line 1\nMod enter line 2');
  const sendCountAfterPlainEnter = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
  );
  expect(sendCountAfterPlainEnter).toBe(sendCountBeforeMod);

  await composer.press('Control+Enter');
  await expect.poll(async () =>
    page.evaluate(
      () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'acp_send_prompt').length,
    ),
  ).toBe(sendCountBeforeMod + 1);

  // Pressing Escape while composer is focused with no menu/search open blurs composer focus
  await composer.click();
  await expect(composer).toBeFocused();
  await composer.press('Escape');
  await expect(composer).not.toBeFocused();

  // Layered Escape: opening Ctrl+K quick switcher on top of session search bar closes ONLY quick switcher on first Esc, then search bar on second Esc
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-search').click();
  await expect(page.getByTestId('acp-search-bar')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('quick-session-switcher')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('quick-session-switcher')).toHaveCount(0);
  await expect(page.getByTestId('acp-search-bar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-search-bar')).toHaveCount(0);

  // 6. Active-session notification suppression: same-session alert suppressed, different-session alert displayed
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-active-suppressed',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'approval',
      title: 'Should be suppressed for active session',
      body: 'Secondary Codex Task',
      sessionId: 'acp-secondary',
      sessionKind: 'acp',
      timestamp: 1765600500,
    });
  });
  await expect(page.getByTestId('local-notification-banner')).toHaveCount(0);

  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      id: 'notif-other-shown',
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      kind: 'approval',
      title: 'Main session needs approval',
      body: 'Mobile Authz Refactor',
      sessionId: 'acp-main',
      sessionKind: 'acp',
      timestamp: 1765600510,
    });
  });
  await expect(page.getByTestId('local-notification-banner')).toBeVisible();
  await expect(page.getByTestId('local-notification-banner')).toContainText('待审批');
  await expect(page.getByTestId('local-notification-banner')).not.toContainText('Mobile Authz Refactor');
  await page.getByTestId('local-notification-dismiss-btn').click();

  // 7. English locale with pending attention > 0: verify left-rail nav buttons never clip across 960x800, 1280x800 & 1440x900
  await page.getByTestId('header-theme-toggle').click();
  await page.getByTestId('header-theme-toggle').click();
  await page.getByTestId('header-lang-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByTestId('nav-attention-badge')).toHaveText('3');

  for (const vp of [
    { width: 960, height: 800 },
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(vp);
    await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-wide-layout', 'true');
    const navMetrics = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('.wide-rail__nav-btn'));
      return buttons.map((btn) => {
        const label = btn.querySelector<HTMLElement>('.wide-rail__nav-label');
        return {
          testId: btn.dataset.testid ?? '',
          btnScrollWidth: btn.scrollWidth,
          btnClientWidth: btn.clientWidth,
          labelScrollWidth: label ? label.scrollWidth : 0,
          labelClientWidth: label ? label.clientWidth : 0,
        };
      });
    });
    expect(navMetrics.length).toBe(3);
    for (const m of navMetrics) {
      expect(
        m.btnScrollWidth,
        `Left-rail nav button ${m.testId} overflowed at ${vp.width}x${vp.height}: scrollWidth=${m.btnScrollWidth} > clientWidth=${m.btnClientWidth}`,
      ).toBeLessThanOrEqual(m.btnClientWidth);
      expect(
        m.labelScrollWidth,
        `Left-rail nav label ${m.testId} clipped at ${vp.width}x${vp.height}: scrollWidth=${m.labelScrollWidth} > clientWidth=${m.labelClientWidth}`,
      ).toBeLessThanOrEqual(m.labelClientWidth);
    }
    await assertNoHorizontalOverflow(page, `wide-${vp.width}x${vp.height}-en-attention`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 8. Clearing the pending tasks leaves the independently unread alert.
  await page.getByTestId('activity-history').locator('summary').click();
  await expect(page.getByTestId('activity-unread')).toContainText('1');
  await page.getByTestId('activity-read-all').click();
  await expect.poll(() => page.title()).toBe('(3) Cliora');
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.emitAttentionUpdate([], []);
  });
  await expect.poll(() => page.title()).toBe('Cliora');

  await assertNoHorizontalOverflow(page, 'wide-1280-acp-en');

  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('overview-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-1280-overview-en');

  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('hosts-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-1280-hosts-en');

  // 9. Resizing down to 390x844 mobile portrait restores single-column mobile layout cleanly (single-row header without subbar)
  await page.getByTestId('nav-workbench').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-wide-layout', 'false');
  await expect(page.getByTestId('wide-left-rail')).toHaveCount(0);
  await expect(page.getByTestId('acp-inspector-drawer')).toHaveCount(0);
  await expect(page.locator('.session-subbar')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-header')).toBeVisible();
  await expect(page.getByTestId('acp-composer-capsule')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-to-mobile-390-downgrade');

  expect(pageErrors).toEqual([]);
});

test('Mobile 390x844 Prompt-First Launcher: MRU, capability guards, custom dir/workspace, PTY attachment block, isolated worktree, pre-launch config & readonly/offline draft preservation (R4–R8)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, { paired: true, allowPersistentRules: false });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();
  await expect(page.getByTestId('quick-launch-sheet').locator('select')).toHaveCount(0);

  await page.getByTestId('launcher-advanced').locator('summary').click();
  // 1. Pre-launch mode/model/thought_level chips appear for `claude` (catalog exists)
  await expect(page.getByTestId('launcher-config-mode')).toBeVisible();
  await expect(page.getByTestId('launcher-config-model')).toBeVisible();
  await expect(page.getByTestId('launcher-config-thought_level')).toBeVisible();

  await page.getByTestId('launcher-config-model').click();
  await expect(page.getByTestId('launcher-config-picker')).toBeVisible();
  await page.getByTestId('launcher-config-opt-claude-opus-4').click();
  await expect(page.getByTestId('launcher-config-model')).toContainText('Claude Opus 4');

  // 2. Tool capability guards: ACP-unsupported `aider` shows explicit guard + 1-click PTY switch; uninstalled `kiro` blocks launch
  await page.getByTestId('launcher-chip-tool').click();
  await expect(page.getByTestId('launcher-tool-picker')).toBeVisible();
  await page.getByTestId('launcher-tool-opt-aider').click();
  await expect(page.getByTestId('launcher-acp-unsupported-guard')).toBeVisible();
  await expect(page.getByTestId('launcher-acp-unsupported-guard')).toContainText('Aider only supports interactive PTY terminal');
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();
  await page.getByTestId('launcher-guard-switch-pty').click();
  await expect(page.getByTestId('launcher-acp-unsupported-guard')).toHaveCount(0);

  await page.getByTestId('launcher-chip-tool').click();
  await page.getByTestId('launcher-tool-opt-kiro').click();
  await expect(page.getByTestId('launcher-not-installed-guard')).toBeVisible();
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();

  // Tool without ACP config catalog (`codex`) must NOT render empty config selectors
  await page.getByTestId('launcher-chip-tool').click();
  await page.getByTestId('launcher-tool-opt-codex').click();
  await page.getByTestId('launch-interaction-acp').click();
  await expect(page.getByTestId('launcher-config-chips')).toHaveCount(0);

  // Switch back to `claude` and re-select pre-launch model
  await page.getByTestId('launcher-chip-tool').click();
  await page.getByTestId('launcher-tool-opt-claude').click();
  await page.getByTestId('launcher-config-model').click();
  await page.getByTestId('launcher-config-opt-claude-opus-4').click();

  // 3. Image attachment + PTY attachment block guard (never silently drops attachments)
  await page.getByTestId('launch-prompt-input').fill('Fix layout and add isolated worktree');
  await page.getByTestId('launcher-photo-input').setInputFiles({
    name: 'mock-ui.png',
    mimeType: 'image/png',
    buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  });
  await expect(page.getByTestId('launcher-draft-attachments')).toContainText('mock-ui.png');

  await page.getByTestId('launch-interaction-pty').click();
  await expect(page.getByTestId('launcher-pty-attachments-guard')).toBeVisible();
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();
  await expect(page.getByTestId('launcher-draft-attachments')).toContainText('mock-ui.png');
  await page.getByTestId('launcher-guard-switch-acp').click();
  await expect(page.getByTestId('launcher-pty-attachments-guard')).toHaveCount(0);

  // 4. Location Picker: Business Workspaces + Custom Directory browser (invalid path preserves input -> valid Git dir)
  await page.getByTestId('launcher-chip-location').click();
  await expect(page.getByTestId('launcher-location-picker')).toBeVisible();
  await page.getByTestId('launcher-loc-tab-workspaces').click();
  await expect(page.getByTestId('launcher-ws-repo-ws-platform-repo-api')).toBeVisible();

  await page.getByTestId('launcher-loc-tab-custom').click();
  await expect(page.getByTestId('launcher-custom-dir-browser')).toBeVisible();
  await page.getByTestId('launcher-custom-dir-input').fill('/nonexistent/path');
  await page.getByTestId('launcher-custom-dir-go').click();
  await expect(page.getByTestId('launcher-custom-dir-error')).toContainText('Directory does not exist');
  await expect(page.getByTestId('launcher-custom-dir-input')).toHaveValue('/nonexistent/path');

  await page.getByTestId('launcher-custom-dir-input').fill('/home/dev');
  await page.getByTestId('launcher-custom-dir-go').click();
  await page.getByTestId('launcher-custom-dir-item-sandbox-repo').click();
  await expect(page.getByTestId('launcher-custom-dir-git-badge')).toBeVisible();
  await page.getByTestId('launcher-custom-dir-select').click();
  await expect(page.getByTestId('launcher-chip-location')).toContainText('sandbox-repo');

  // 5. Isolated Git Worktree creation (`worktree_base_preview` + custom branch)
  await page.getByTestId('launcher-chip-worktree').click();
  await page.getByTestId('launcher-wt-opt-create').click();
  await expect(page.getByTestId('launcher-wt-preview')).toContainText('a1b2c3d');
  await page.getByTestId('launcher-wt-branch-input').fill('feat/mobile-wt-test');
  await page.getByTestId('launcher-wt-apply-btn').click();

  await assertNoHorizontalOverflow(page, 'mobile-launcher-full-configured');
  await page.getByTestId('launch-submit-btn').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();

  const launchReq = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter(
      (r: any) => r.method === 'launch_session',
    );
    return calls[calls.length - 1]?.params?.request;
  });
  expect(launchReq.directory).toBe('/home/dev/sandbox-repo');
  expect(launchReq.worktree_mode).toBe('create');
  expect(launchReq.worktree_branch).toBe('feat/mobile-wt-test');
  expect(launchReq.initial_attachments).toHaveLength(1);
  expect(launchReq.acp_initial_settings).toEqual([
    { selector: 'model', configId: 'model', value: 'claude-opus-4' },
  ]);

  // 6. MRU persistence: re-opening launcher recalls custom directory `/home/dev/sandbox-repo` & tool `claude`
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('launcher-chip-location')).toContainText('sandbox-repo');
  await expect(page.getByTestId('launcher-chip-tool')).toContainText('Claude Code');

  // 7. Offline & readonly preserve user draft while disabling submit
  await page.getByTestId('launch-prompt-input').fill('Draft preserved while offline');
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'desktop_sleeping'));
  await expect(page.getByTestId('launcher-access-banner')).toBeVisible();
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();
  await expect(page.getByTestId('launch-prompt-input')).toHaveValue('Draft preserved while offline');

  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    ctl.setConnectionState('connected', null);
    ctl.setDevicePolicy('readonly', false);
  });
  await expect(page.getByTestId('launcher-access-banner')).toContainText('只读');
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();
  await expect(page.getByTestId('launch-prompt-input')).toHaveValue('Draft preserved while offline');

  expect(pageErrors).toEqual([]);
});

test('Web 1280x800 Wide Canvas Prompt-First Launcher: Escape/Back to session, proactive searchable Resume, History Preview, Remote PTY follow-up lock & Unattached SSH attach (R4, R7)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await installMobileCompanionBridge(page, { paired: true });

  await page.goto(baseUrl);

  // 1. Empty wide stage renders centered Prompt-First canvas with proactive recent history + unattached SSH footer
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('launcher-canvas-recent-history')).toContainText('Implement E2EE relay handshake');
  await expect(page.getByTestId('launcher-unattached-ssh-section')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-canvas-light-zh');

  // 2. Open an active session, then click left rail '+' to open Canvas with Back button & Escape return
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('launcher-back-to-session-btn')).toBeVisible();

  // Layered Escape: open Tool Picker, first Escape closes only Tool Picker, second Escape returns to active session
  await page.getByTestId('launcher-chip-tool').click();
  await expect(page.getByTestId('launcher-tool-picker')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('launcher-tool-picker')).toHaveCount(0);
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('session-launcher-canvas')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-view')).toBeVisible();

  // 3. Re-open Canvas -> Resume tab: search proactively, open Detail Preview modal, and verify Remote PTY follow-up disabled
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launch-mode-resume').click();
  await expect(page.getByTestId('launcher-resume-panel')).toBeVisible();

  await page.getByTestId('launcher-resume-search').fill('GPU');
  await expect(page.getByTestId('launcher-history-card-hist-remote-gpu')).toBeVisible();
  await page.getByTestId('launcher-history-preview-hist-remote-gpu').click();
  await expect(page.getByTestId('launcher-history-detail-modal')).toBeVisible();
  await page.getByTestId('launcher-history-detail-select-btn').click();
  await expect(page.getByTestId('launcher-resume-dock')).toBeVisible();

  // Remote PTY disables follow-up prompt explicitly; switching back to ACP re-enables it
  await page.getByTestId('launcher-resume-interaction-pty').click();
  await expect(page.getByTestId('launcher-resume-prompt')).toBeDisabled();
  await expect(page.getByTestId('launcher-resume-prompt-disabled-hint')).toBeVisible();
  await page.getByTestId('launcher-resume-interaction-acp').click();
  await expect(page.getByTestId('launcher-resume-prompt')).toBeEnabled();

  // Attach unattached SSH remote session directly from launcher Resume view
  await page.getByTestId('launcher-attach-ssh-rem-ssh-01').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();

  // Verify dark mode + English locale canvas has zero horizontal overflow
  await page.getByTestId('header-theme-toggle').click();
  await page.getByTestId('header-theme-toggle').click();
  await page.getByTestId('header-lang-toggle').click();
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'wide-canvas-dark-en');

  expect(pageErrors).toEqual([]);
});

test('Older desktop host without list_directories degrades gracefully to manual path entry (R5)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, {
    paired: true,
    unsupportedMethods: ['list_directories', 'worktree_base_preview'],
  });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launcher-chip-location').click();
  await page.getByTestId('launcher-loc-tab-custom').click();

  await expect(page.getByTestId('launcher-custom-dir-unsupported')).toBeVisible();
  await page.getByTestId('launcher-custom-dir-input').fill('/srv/legacy/repo');
  await page.getByTestId('launcher-custom-dir-use-typed').click();
  await expect(page.getByTestId('launcher-chip-location')).toContainText('repo');

  await page.getByTestId('launch-submit-btn').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-timeline')).toContainText('/srv/legacy/repo');

  expect(pageErrors).toEqual([]);
});

test('Custom directory initial browse failure stops after 1 RPC, preserves typed path, and allows explicit retry (R5)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await installMobileCompanionBridge(page, {
    paired: true,
    failInitialListDirectories: true,
  });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launcher-chip-location').click();
  await page.getByTestId('launcher-loc-tab-custom').click();

  await expect(page.getByTestId('launcher-custom-dir-error')).toContainText('Directory not found or host unreachable');

  // Wait briefly to guarantee no infinite auto-browse retry loop fires
  await page.waitForTimeout(350);
  const initialCallCount = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'list_directories').length,
  );
  expect(initialCallCount).toBe(1);

  // User types a corrected directory path; error remains readable and input is NOT reset
  const dirInput = page.getByTestId('launcher-custom-dir-input');
  await dirInput.fill('/home/dev/sandbox-repo');
  await page.waitForTimeout(200);
  await expect(dirInput).toHaveValue('/home/dev/sandbox-repo');
  await expect(page.getByTestId('launcher-custom-dir-error')).toBeVisible();

  const countBeforeManualRetry = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'list_directories').length,
  );
  expect(countBeforeManualRetry).toBe(1);

  // Explicit Browse click retries cleanly and loads the valid Git directory
  await page.getByTestId('launcher-custom-dir-go').click();
  await expect(page.getByTestId('launcher-custom-dir-error')).toHaveCount(0);
  await expect(page.getByTestId('launcher-custom-dir-git-badge')).toBeVisible();
  const countAfterManualRetry = await page.evaluate(
    () => (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter((r: any) => r.method === 'list_directories').length,
  );
  expect(countAfterManualRetry).toBe(2);

  await page.getByTestId('launcher-custom-dir-select').click();
  await expect(page.getByTestId('launcher-chip-location')).toContainText('sandbox-repo');
  expect(pageErrors).toEqual([]);
});

test('Remote PTY resume follow-up guard avoids deadlock, preserves tool filter chips, and respects PTY-only quick resume (R7)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyOverviewHistoryCache: true,
    extraHistorySessions: [
      {
        id: 'hist-aider-pty',
        toolId: 'aider',
        nativeId: 'nat-aider-42',
        title: 'Refactor CLI flags with Aider',
        cwd: '/srv/project/cliora',
        model: 'gpt-4o',
        projectId: 'proj-cliora',
        startedAt: 1765570000000,
        updatedAt: 1765575000000,
        favorite: false,
        partial: false,
        stale: false,
        messageCount: 6,
        usageCount: 2,
      },
    ],
  });

  await page.goto(baseUrl);
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await page.getByTestId('launch-mode-resume').click();
  await expect(page.getByTestId('launcher-resume-panel')).toBeVisible();

  // 1. Selecting a tool filter chip preserves all previously discovered tool chips even with empty Overview cache
  await expect(page.getByTestId('launcher-resume-tool-claude')).toBeVisible();
  await expect(page.getByTestId('launcher-resume-tool-aider')).toBeVisible();
  await page.getByTestId('launcher-resume-tool-aider').click();
  await expect(page.getByTestId('launcher-history-card-hist-aider-pty')).toBeVisible();
  await expect(page.getByTestId('launcher-resume-tool-claude')).toBeVisible();
  await expect(page.getByTestId('launcher-resume-tool-all')).toBeVisible();

  // 2. Quick-resuming a PTY-only tool (`aider`) uses `interaction: 'terminal'` (not hardcoded `'acp'`)
  await page.getByTestId('launcher-history-quick-resume-hist-aider-pty').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  const aiderLaunchReq = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter(
      (r: any) => r.method === 'launch_session',
    );
    return calls[calls.length - 1]?.params?.request;
  });
  expect(aiderLaunchReq.tool_id).toBe('aider');
  expect(aiderLaunchReq.interaction).toBe('terminal');
  expect(aiderLaunchReq.resume_native_id).toBe('nat-aider-42');

  // 3. Remote PTY follow-up deadlock regression: type follow-up in ACP then switch to Remote PTY
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launch-mode-resume').click();
  await page.getByTestId('launcher-resume-tool-all').click();
  await page.getByTestId('launcher-history-card-hist-remote-gpu').click();
  await expect(page.getByTestId('launcher-resume-dock')).toBeVisible();

  const followUpInput = page.getByTestId('launcher-resume-prompt');
  await followUpInput.fill('Continue GPU checkpoint eval with lr=1e-4');
  await expect(page.getByTestId('launch-submit-btn')).toBeEnabled();

  // Switch to Remote PTY: textarea stays visibly populated (disabled), guard offers BOTH Switch to ACP & Clear Follow-up
  await page.getByTestId('launcher-resume-interaction-pty').click();
  await expect(followUpInput).toBeDisabled();
  await expect(followUpInput).toHaveValue('Continue GPU checkpoint eval with lr=1e-4');
  await expect(page.getByTestId('launcher-remote-pty-followup-guard')).toBeVisible();
  await expect(page.getByTestId('launcher-guard-resume-switch-acp')).toBeVisible();
  await expect(page.getByTestId('launcher-guard-clear-followup')).toBeVisible();
  await expect(page.getByTestId('launch-submit-btn')).toBeDisabled();

  // Switch back to ACP preserves text and unblocks submit
  await page.getByTestId('launcher-guard-resume-switch-acp').click();
  await expect(followUpInput).toBeEnabled();
  await expect(followUpInput).toHaveValue('Continue GPU checkpoint eval with lr=1e-4');
  await expect(page.getByTestId('launcher-remote-pty-followup-guard')).toHaveCount(0);
  await expect(page.getByTestId('launch-submit-btn')).toBeEnabled();

  // Switch to Remote PTY again and click Clear Follow-up -> unblocks Remote PTY submit cleanly
  await page.getByTestId('launcher-resume-interaction-pty').click();
  await expect(page.getByTestId('launcher-remote-pty-followup-guard')).toBeVisible();
  await page.getByTestId('launcher-guard-clear-followup').click();
  await expect(followUpInput).toHaveValue('');
  await expect(page.getByTestId('launcher-remote-pty-followup-guard')).toHaveCount(0);
  await expect(page.getByTestId('launch-submit-btn')).toBeEnabled();

  await page.getByTestId('launch-submit-btn').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();
  const remotePtyReq = await page.evaluate(() => {
    const calls = (window as any).__MOBILE_TEST_CONTROL__.rpcLog.filter(
      (r: any) => r.method === 'launch_session',
    );
    return calls[calls.length - 1]?.params?.request;
  });
  expect(remotePtyReq.interaction).toBe('terminal');
  expect(remotePtyReq.resume_native_id).toBe('nat-remote-gpu-7');
  expect(remotePtyReq.initial_prompt).toBeNull();

  // 4. Returning from deep-linked Resume via Back button resets initialMode to 'new' on subsequent empty-stage entry
  await page.getByTestId('nav-overview').click();
  await page.getByTestId('overview-tab-history').click();
  await page.getByTestId('history-search-input').fill('GPU');
  await page.getByTestId('history-row-hist-remote-gpu').click();
  await page.getByTestId('history-detail-resume-btn').click();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('launcher-resume-panel')).toBeVisible();
  await page.getByTestId('launcher-back-to-session-btn').click();
  await expect(page.getByTestId('pty-session-view')).toBeVisible();

  await page.getByTestId('session-back-btn').click();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('launch-prompt-input')).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test('Mobile 390x844 narrow launcher sheet stays anchored to visualViewport when soft keyboard opens (R4)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await installMobileCompanionBridge(page, {
    paired: true,
    mockVisualViewport: true,
  });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();

  // Simulate mobile soft keyboard open (visualViewport shrinks to 480px with 20px offsetTop)
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(480, 20));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'true');

  const metrics = await page.evaluate(() => {
    const backdrop = document.querySelector('.sheet-backdrop')!.getBoundingClientRect();
    const sheet = document.querySelector('[data-testid="quick-launch-sheet"]')!.getBoundingClientRect();
    const promptInput = document.querySelector('[data-testid="launch-prompt-input"]')!.getBoundingClientRect();
    const submitBtn = document.querySelector('[data-testid="launch-submit-btn"]')!.getBoundingClientRect();
    return {
      backdropTop: backdrop.top,
      backdropBottom: backdrop.bottom,
      sheetTop: sheet.top,
      sheetBottom: sheet.bottom,
      promptTop: promptInput.top,
      promptBottom: promptInput.bottom,
      submitTop: submitBtn.top,
      submitBottom: submitBtn.bottom,
    };
  });

  // Visual viewport spans [20, 500]; backdrop, sheet, prompt input, and submit CTA must all stay within it
  expect(metrics.backdropTop).toBeGreaterThanOrEqual(19.5);
  expect(metrics.backdropBottom).toBeLessThanOrEqual(500.5);
  expect(metrics.sheetTop).toBeGreaterThanOrEqual(19.5);
  expect(metrics.sheetBottom).toBeLessThanOrEqual(500.5);
  expect(metrics.promptTop).toBeGreaterThanOrEqual(19.5);
  expect(metrics.promptBottom).toBeLessThanOrEqual(500.5);
  expect(metrics.submitTop).toBeGreaterThanOrEqual(19.5);
  expect(metrics.submitBottom).toBeLessThanOrEqual(500.5);
  await assertNoHorizontalOverflow(page, 'mobile-launcher-sheet-keyboard-open');

  // Dismiss soft keyboard restores normal layout cleanly
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setVisualViewport(844, 0));
  await expect(page.locator('html')).toHaveAttribute('data-keyboard-open', 'false');
  await assertNoHorizontalOverflow(page, 'mobile-launcher-sheet-keyboard-closed');

  expect(pageErrors).toEqual([]);
});

test('R1: voice dictation UI and copy are completely removed across mobile & wide views (zh/en) while ACP timeline audio attachment playback remains intact', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    acpMainOverride: {
      state: 'ready',
      pending: [],
      media: [
        {
          id: 'aud-1',
          kind: 'audio',
          mimeType: 'audio/wav',
          bytes: 44,
          title: 'Agent Voice Report',
          available: true,
          reason: null,
        },
      ],
      timeline: [
        {
          kind: 'message',
          id: 'm-u-aud',
          role: 'user',
          text: 'Generate audio summary',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'tool',
          id: 'tool-aud-1',
          callId: 'call-aud-1',
          title: 'Synthesize audio clip',
          toolKind: 'other',
          status: 'completed',
          content: [{ type: 'audio', mediaId: 'aud-1', mimeType: 'audio/wav' }],
          locations: [],
          rawInput: null,
          capabilities: [],
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'message',
          id: 'm-a-aud',
          role: 'agent',
          text: 'Audio summary attached.',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    },
  });

  // 1. Mobile 390x844 (zh & en): Launcher + ACP have zero voice buttons and no voice/dictation placeholder copy
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();
  await expect(page.getByTestId('launcher-voice-btn')).toHaveCount(0);
  await expect(page.getByTestId('acp-voice-btn')).toHaveCount(0);
  const zhLaunchPh = (await page.getByTestId('launch-prompt-input').getAttribute('placeholder')) ?? '';
  expect(zhLaunchPh).not.toMatch(/语音|听写|voice|dictat/i);
  await page.getByTestId('launcher-sheet-close-btn').click();

  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-voice-btn')).toHaveCount(0);
  const zhAcpPh = (await page.getByTestId('acp-composer-input').getAttribute('placeholder')) ?? '';
  expect(zhAcpPh).not.toMatch(/语音|听写|voice|dictat/i);

  // Audio attachment inside ACP timeline still lazy-loads and renders <audio controls>
  const procToggle = page.locator('[data-testid^="process-toggle-"]').first();
  if (await procToggle.isVisible()) {
    await procToggle.click();
  }
  await page.getByTestId('tool-toggle-tool-aud-1').click();
  const audioEl = page.getByTestId('tool-media-aud-1-audio');
  await expect(audioEl).toBeVisible();
  await expect(audioEl).toHaveAttribute('src', /^data:audio\/wav;base64,/);
  await assertNoHorizontalOverflow(page, 'r1-mobile-acp-audio-playback');

  // 2. Wide 1280x800 in English: verify Canvas launcher + ACP composer placeholders also have zero voice copy
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId('header-lang-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByTestId('acp-voice-btn')).toHaveCount(0);
  const enAcpPh = (await page.getByTestId('acp-composer-input').getAttribute('placeholder')) ?? '';
  expect(enAcpPh).not.toMatch(/语音|听写|voice|dictat/i);

  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('session-launcher-canvas')).toBeVisible();
  await expect(page.getByTestId('launcher-voice-btn')).toHaveCount(0);
  const enLaunchPh = (await page.getByTestId('launch-prompt-input').getAttribute('placeholder')) ?? '';
  expect(enLaunchPh).not.toMatch(/语音|听写|voice|dictat/i);
  await assertNoHorizontalOverflow(page, 'r1-wide-en-no-voice');

  expect(pageErrors).toEqual([]);
});

test('R2: all 4 launcher picker search bars stay single-line fixed height, Windows verbatim prefixes are stripped with drive switching, and SSH remote Git badge renders cleanly', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 390, height: 844 });
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    windowsPaths: true,
    extraPresets: Array.from({ length: 6 }, (_, i) => ({
      id: `preset-extra-${i + 1}`,
      name: `Extra Preset ${i + 1}`,
      protocol: 'v1',
      additionalDirectories: [],
      systemPrompt: null,
      mcpServers: [],
      endpointId: null,
      updatedAt: 1765600000 - i * 1000,
    })),
    extraModelOptions: Array.from({ length: 6 }, (_, i) => ({
      value: `claude-extra-${i + 1}`,
      name: `Claude Extra ${i + 1}`,
    })),
  });

  await page.goto(baseUrl);
  await page.getByTestId('workbench-quick-launch-btn').click();
  await expect(page.getByTestId('quick-launch-sheet')).toBeVisible();

  // Helper verifying search input wrap stays compact single-line (<= 52px) both with items and with 0 filtered results
  const assertCompactPickerSearch = async (sheetTestId: string, searchTestId: string, label: string) => {
    const sheet = page.getByTestId(sheetTestId);
    await expect(sheet).toBeVisible();
    const searchInput = sheet.getByTestId(searchTestId);
    await expect(searchInput).toBeVisible();
    const wrap = sheet.locator('.session-search-bar__input-wrap').first();
    const boxBefore = await wrap.boundingBox();
    expect(boxBefore, `${label} search wrap box (populated)`).not.toBeNull();
    expect(boxBefore!.height, `${label} search wrap stretched when populated`).toBeLessThanOrEqual(52);

    await searchInput.fill('__definitely_zero_matches__');
    const boxEmpty = await wrap.boundingBox();
    expect(boxEmpty, `${label} search wrap box (empty list)`).not.toBeNull();
    expect(boxEmpty!.height, `${label} search wrap stretched when empty`).toBeLessThanOrEqual(52);
    await assertNoHorizontalOverflow(page, `r2-picker-${label}`);
    await searchInput.fill('');
  };

  // 1. Location Picker: single-line search + Windows verbatim `\\?\` & `\\?\UNC\` stripped
  await page.getByTestId('launcher-chip-location').click();
  await assertCompactPickerSearch('launcher-location-picker', 'launcher-location-search', 'location');
  const locPickerText = await page.getByTestId('launcher-location-picker').innerText();
  expect(locPickerText).not.toContain('\\\\?\\');
  await expect(page.getByTestId('launcher-project-opt-proj-cliora')).toContainText('C:\\Users\\dev\\cliora');
  await expect(page.getByTestId('launcher-project-opt-proj-docs')).toContainText('\\\\fileserver\\team\\docs');

  // Windows custom directory browser: zero `\\?\`, drive switcher C:\ -> D:\, select D:\work-repo with Git badge
  await page.getByTestId('launcher-loc-tab-custom').click();
  await expect(page.getByTestId('launcher-custom-dir-browser')).toBeVisible();
  await expect(page.getByTestId('launcher-custom-dir-input')).toHaveValue('C:\\Users\\dev');
  await expect(page.getByTestId('launcher-custom-dir-drives')).toBeVisible();
  await expect(page.getByTestId('launcher-drive-btn-C:\\')).toBeVisible();
  await expect(page.getByTestId('launcher-drive-btn-D:\\')).toBeVisible();
  await page.getByTestId('launcher-drive-btn-D:\\').click();
  await expect(page.getByTestId('launcher-custom-dir-input')).toHaveValue('D:\\');
  await page.getByTestId('launcher-custom-dir-item-work-repo').click();
  await expect(page.getByTestId('launcher-custom-dir-git-badge')).toBeVisible();
  await expect(page.getByTestId('launcher-custom-dir-browser')).not.toContainText('\\\\?\\');
  await page.getByTestId('launcher-custom-dir-select').click();
  await expect(page.getByTestId('launcher-resolved-path')).toContainText('D:\\work-repo');
  await expect(page.getByTestId('launcher-resolved-path')).not.toContainText('\\\\?\\');

  // 2. CLI Tool Picker search bar fixed height
  await page.getByTestId('launcher-chip-tool').click();
  await assertCompactPickerSearch('launcher-tool-picker', 'launcher-tool-search', 'tool');
  await page.keyboard.press('Escape');

  await page.getByTestId('launcher-advanced').locator('summary').click();
  // 3. ACP Preset Picker search bar fixed height (>5 presets)
  await page.getByTestId('launcher-chip-preset').click();
  await assertCompactPickerSearch('launcher-preset-picker', 'launcher-preset-search', 'preset');
  await page.keyboard.press('Escape');

  // 4. ACP Pre-Launch Config Picker search bar fixed height (>6 options)
  await page.getByTestId('launcher-config-model').click();
  await assertCompactPickerSearch('launcher-config-picker', 'launcher-config-search', 'config');
  await page.keyboard.press('Escape');

  // 5. SSH Remote Directory Git recognition badge (`prod-gpu`)
  await page.getByTestId('launcher-chip-host').click();
  await page.getByTestId('launcher-host-opt-prod-gpu').click();
  await page.getByTestId('launcher-chip-location').click();
  await page.getByTestId('launcher-loc-tab-custom').click();
  await expect(page.getByTestId('launcher-custom-dir-git-badge')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'r2-ssh-remote-git-dir');

  expect(pageErrors).toEqual([]);
});

test('R4, R5 & R15: Quiet Studio single-row header, collapsed unified process with 8-step window, live subagents visible outside process, syntax highlight, <mark> search, inline changed files, word diff & review comments, subagent history lazy-load, read-only Prompt picker & persisted font scaling', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 390, height: 844 });

  // Part 1: 0 changed files hides conditional header changes badge cleanly
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    worktreeDiffFilesOverride: [],
    acpMainOverride: { state: 'ready', pending: [] },
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-header')).toBeVisible();
  await expect(page.locator('.session-subbar')).toHaveCount(0);
  await expect(page.getByTestId('acp-header-diff-btn')).toHaveCount(0);

  // Part 2: Full R4 / R5 / R15 showcase
  const manySteps = Array.from({ length: 10 }, (_, idx) => ({
    kind: 'tool',
    id: `step-${idx + 1}`,
    callId: `call-step-${idx + 1}`,
    title: idx === 0 ? 'Inspect Cargo.toml' : `Check module ${idx + 1}`,
    toolKind: idx === 0 ? 'read' : 'search',
    status: 'completed',
    content:
      idx === 9
        ? [
            {
              type: 'diff',
              path: 'src/authz.rs',
              change: 'modify',
              oldText: 'pub fn allow_secret() -> bool {\n  false\n}\n',
              newText: 'pub fn allow_secret() -> bool {\n  // audited\n  false\n}\n',
            },
          ]
        : [],
    locations: [],
    rawInput: `{"step":${idx + 1}}`,
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
  }));

  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    subagentHistoryByChild: {
      'child-done-hist': {
        totalItems: 3,
        nextOffset: 2,
        items: [
          {
            kind: 'message',
            id: 'sub-hist-1',
            role: 'agent',
            text: 'Lazy-loaded subagent step 1: verified authz matrix.',
            truncated: false,
            turnId: 'sub-t1',
            subagent: 'child-done-hist',
          },
          {
            kind: 'message',
            id: 'sub-hist-2',
            role: 'agent',
            text: 'Lazy-loaded subagent step 2: zero secret leaks found.',
            truncated: false,
            turnId: 'sub-t1',
            subagent: 'child-done-hist',
          },
          {
            kind: 'message',
            id: 'sub-hist-3',
            role: 'agent',
            text: 'Lazy-loaded subagent page 2: final summary complete.',
            truncated: false,
            turnId: 'sub-t1',
            subagent: 'child-done-hist',
          },
        ],
      },
    },
    acpMainOverride: {
      state: 'running',
      pending: [],
      timeline: [
        {
          kind: 'message',
          id: 'm-user-r45',
          role: 'user',
          text: 'Audit authz and run subagents',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        ...manySteps,
        {
          kind: 'subagent',
          id: 'sub-done',
          sessionId: 'child-done-hist',
          parent: null,
          title: 'Completed Auditor',
          description: 'Finished audit with lazy history',
          state: 'completed',
          stopReason: 'end_turn',
          summary: 'Audit finished cleanly.',
          capabilities: [],
          turnId: 'turn-1',
        },
        {
          kind: 'subagent',
          id: 'sub-live',
          sessionId: 'child-live-run',
          parent: null,
          title: 'Active Codex Runner',
          description: 'Running cargo test',
          state: 'running',
          stopReason: null,
          summary: 'Executing mobile_remote suite',
          capabilities: ['cancel'],
          turnId: 'turn-1',
        },
        {
          kind: 'subagent',
          id: 'sub-fresh',
          sessionId: 'child-fresh-null',
          parent: null,
          title: 'Freshly Announced Worker',
          description: null,
          state: null,
          stopReason: null,
          summary: '',
          capabilities: [],
          turnId: 'turn-1',
        },
        {
          kind: 'message',
          id: 'm-agent-r45',
          role: 'agent',
          text: [
            'Search needle **alpha_token** appears twice: alpha_token.',
            '',
            '```rust',
            'pub fn verify_token(alpha_token: &str) -> bool {',
            '  !alpha_token.is_empty()',
            '}',
            '```',
          ].join('\n'),
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    },
  });

  await page.goto(baseUrl);

  // Read-only Prompt Picker inside SessionLauncher (R5, R9)
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launcher-prompt-picker-btn').click();
  await expect(page.getByTestId('prompt-picker-sheet')).toBeVisible();
  await expect(page.getByTestId('prompt-picker-secret-hint')).toBeVisible();
  await expect(page.getByTestId('prompt-secret-badge-pr-review')).toBeVisible();
  await page.getByTestId('prompt-picker-item-pr-review').click();
  await expect(page.getByTestId('prompt-picker-sheet')).toHaveCount(0);
  await expect(page.getByTestId('launch-prompt-input')).toHaveValue(/\{\{cliora-secret:PROD_API_KEY\}\}/);
  await page.getByTestId('launcher-sheet-close-btn').click();

  // Open ACP session
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();

  // Single-row minimalist header & conditional diff badge
  await expect(page.locator('.session-subbar')).toHaveCount(0);
  const headerBox = await page.getByTestId('acp-session-header').boundingBox();
  expect(headerBox).not.toBeNull();
  expect(headerBox!.height).toBeLessThanOrEqual(68);
  await expect(page.getByTestId('acp-header-diff-btn')).toBeVisible();
  await expect(page.getByTestId('acp-diff-badge')).toHaveText('2');

  // De-boxed timeline classes + sculpted 16px full-width composer capsule
  await expect(page.getByTestId('acp-msg-m-user-r45')).toHaveClass(/msg-bubble--user/);
  await expect(page.getByTestId('acp-msg-m-agent-r45')).toHaveClass(/msg-flow--agent/);
  const composerFontSize = await page
    .getByTestId('acp-composer-input')
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(composerFontSize).toBeGreaterThanOrEqual(16);

  // R4 & R15: Unified process is collapsed by default EVEN WHILE RUNNING, yet live/fresh subagents stay directly visible outside it!
  const procToggle = page.locator('[data-testid^="process-toggle-"]').first();
  await expect(procToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('acp-subagent-sub-live')).toBeVisible();
  await expect(page.getByTestId('acp-subagent-sub-live')).toContainText('Active Codex Runner');
  await expect(page.getByTestId('acp-subagent-sub-fresh')).toBeVisible();
  await expect(page.getByTestId('acp-subagent-sub-fresh')).toContainText('Freshly Announced Worker');
  // Completed subagent is folded inside collapsed process
  await expect(page.getByTestId('acp-subagent-sub-done')).toHaveCount(0);

  // Expand process -> progressive 8-step window shows "earlier" button, reveals earlier steps on tap
  await procToggle.click();
  await expect(procToggle).toHaveAttribute('aria-expanded', 'true');
  const earlierBtn = page.locator('[data-testid^="process-show-earlier-"]').first();
  await expect(earlierBtn).toBeVisible();
  await expect(page.getByTestId('tool-step-step-1')).toHaveCount(0);
  await earlierBtn.click();
  await expect(page.getByTestId('tool-step-step-1')).toBeVisible();

  // R5: Subagent history lazy-load on first expand + pagination load-more
  await expect(page.getByTestId('acp-subagent-sub-done')).toBeVisible();
  await page.getByTestId('subagent-toggle-sub-done').click();
  await expect(page.getByTestId('subagent-children-sub-done')).toContainText('Lazy-loaded subagent step 1');
  await expect(page.getByTestId('subagent-children-sub-done')).toContainText('Lazy-loaded subagent step 2');
  await page.getByTestId('subagent-load-history-sub-done').click();
  await expect(page.getByTestId('subagent-children-sub-done')).toContainText('Lazy-loaded subagent page 2');

  // R5: Code syntax highlighting (`data-highlighted="true"` + Lezer `tok-*` spans styled with `--acp-syn-*` tokens)
  const codeBlock = page.getByTestId('md-code-block').first();
  await expect(codeBlock.locator('code[data-highlighted="true"]')).toBeVisible();
  expect(await codeBlock.locator('span[class*="tok-"]').count()).toBeGreaterThan(0);
  const synKeywordToken = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--acp-syn-keyword').trim(),
  );
  expect(synKeywordToken.length).toBeGreaterThan(0);

  // R5: In-body search `<mark class="acp-search-mark">` highlighting & prev/next navigation
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-search').click();
  await page.getByTestId('acp-search-input').fill('alpha_token');
  await expect(page.getByTestId('acp-search-counter')).toContainText('1/');
  expect(await page.locator('mark.acp-search-mark').count()).toBeGreaterThanOrEqual(2);
  await page.getByTestId('acp-search-next-btn').click();
  await page.getByTestId('acp-search-close-btn').click();

  // R5: Read-only Prompt picker inside ACP composer
  await page.getByTestId('acp-prompt-picker-btn').click();
  await expect(page.getByTestId('prompt-picker-sheet')).toBeVisible();
  await page.getByTestId('prompt-picker-search').fill('Regression');
  await page.getByTestId('prompt-picker-item-pr-tests').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue(/minimal regression tests/i);

  // R5: Persisted ACP font-size scaling via `···` menu
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('acp-font-size-value')).toHaveText('14px');
  await page.getByTestId('acp-font-increase').click();
  await page.getByTestId('acp-font-increase').click();
  await expect(page.getByTestId('acp-font-size-value')).toHaveText('16px');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-timeline')).toHaveAttribute('data-acp-font-size', '16');

  // R5: Inline changed files strip jumps straight into Diff panel -> word-level diff & review comments!
  await page.getByTestId('process-file-chip-src/authz.rs').click();
  await expect(page.getByTestId('acp-diff-panel')).toBeVisible();
  await expect(page.getByTestId('stacked-diff-view')).toContainText('src/authz.rs');
  // Word-level diff pieces rendered on modified lines (`.diff-word-del` & `.diff-word-ins`)
  await expect(page.locator('[data-testid="stacked-diff-view"] .diff-word-del').first()).toBeVisible();
  await expect(page.locator('[data-testid="stacked-diff-view"] .diff-word-ins').first()).toBeVisible();

  // Add, verify, and submit a diff review comment (while session is running -> enqueues via acp_queue_add)
  await page.getByTestId('diff-file-comment-btn').click();
  await expect(page.getByTestId('diff-comment-editor')).toBeVisible();
  await page.getByTestId('diff-comment-input').fill('Please add a unit test for this guard');
  await page.getByTestId('diff-comment-save').click();
  await expect(page.getByTestId('diff-comments-bar')).toBeVisible();
  await page.getByTestId('diff-comments-send-btn').click();
  const commentSent = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog.some(
      (r: any) =>
        (r.method === 'acp_queue_add' || r.method === 'acp_send_prompt') &&
        String(r.params?.text ?? '').includes('Please add a unit test for this guard'),
    ),
  );
  expect(commentSent).toBe(true);

  // Readonly mode disables review comment submission and displays readonly hint
  await page.getByTestId('acp-header-diff-btn').click();
  await page.getByTestId('diff-file-comment-btn').click();
  await page.getByTestId('diff-comment-input').fill('Readonly check comment');
  await page.getByTestId('diff-comment-save').click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setDevicePolicy('readonly', false));
  await expect(page.getByTestId('diff-comments-readonly-hint')).toBeVisible();
  await expect(page.getByTestId('diff-comments-send-btn')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'r4-r5-r15-mobile-diff-comments-readonly');

  // Verify ACP font size persisted across reload
  await page.reload();
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-timeline')).toHaveAttribute('data-acp-font-size', '16');

  // Part 3: Older host graceful degradation for prompts_list & acp_subagent_history
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    unsupportedMethods: ['prompts_list', 'acp_subagent_history'],
    acpMainOverride: {
      state: 'ready',
      pending: [],
      timeline: [
        {
          kind: 'message',
          id: 'm-u-old',
          role: 'user',
          text: 'Check old host',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
        {
          kind: 'subagent',
          id: 'sub-old',
          sessionId: 'child-old-1',
          title: 'Old Host Subagent',
          state: 'completed',
          stopReason: 'end_turn',
          summary: '',
          capabilities: [],
          turnId: 'turn-1',
        },
        {
          kind: 'message',
          id: 'm-a-old',
          role: 'agent',
          text: 'Done.',
          truncated: false,
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    },
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('acp-prompt-picker-btn').click();
  await expect(page.getByTestId('prompt-picker-unsupported')).toBeVisible();
  await page.getByTestId('prompt-picker-close-btn').click();
  await page.locator('[data-testid^="process-toggle-"]').first().click();
  await page.getByTestId('subagent-toggle-sub-old').click();
  await expect(page.getByTestId('subagent-history-unsupported-sub-old')).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test('R6 & R9: multi-host concurrent Attention & isolation, host endpoint editor validation/save, per-host enable toggle, and desensitized offline push status & test push (mobile + wide)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const hostBAttentionItem = {
    item_id: 'attn-b-1',
    kind: 'approval',
    session_id: 'acp-macmini',
    session_kind: 'acp',
    host_label: 'local',
    target_id: null,
    title: 'MacMini Release Pipeline',
    project_name: 'mac-service',
    tool_id: 'claude',
    summary: 'Approve release deploy script',
    pending_count: 1,
    updated_at: 1765600900,
  };

  await page.setViewportSize({ width: 390, height: 844 });
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    hostBConnected: true,
    hostBAttention: [hostBAttentionItem],
    notifyChannelsByHost: {
      'host-studio': {
        always_external: false,
        channels: [
          {
            id: 'ch-bark',
            name: 'My Bark Phone',
            kind: 'bark',
            enabled: true,
            redacted_target: 'https://api.day.app/***',
            last_sent_at: 1765600000,
            last_status: 'ok',
            last_error: null,
          },
        ],
      },
      'host-macmini': {
        always_external: true,
        channels: [
          {
            id: 'ch-ntfy',
            name: 'Build Ntfy',
            kind: 'ntfy',
            enabled: true,
            redacted_target: 'https://ntfy.sh/***',
            last_sent_at: null,
            last_status: null,
            last_error: null,
          },
        ],
      },
    },
  });

  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();

  // 1. Multi-host concurrent Attention: Host A active, Host B online in background pushes approval -> visible in switcher badge & Workbench cross-host section
  await page.evaluate((item) => {
    (window as any).__MOBILE_TEST_CONTROL__.emitHostAttentionUpdate('host-macmini', [item]);
  }, hostBAttentionItem);

  await expect(page.getByTestId('host-switcher-other-badge')).toHaveText('+1');
  await expect(page.getByTestId('cross-host-attention-section')).toBeVisible();
  await expect(page.getByTestId('cross-host-attention-host-macmini-attn-b-1')).toContainText('MacMini-Build');
  await expect(page.getByTestId('cross-host-attention-host-macmini-attn-b-1')).toContainText('Approve release deploy script');

  await page.getByTestId('header-host-switcher').click();
  await expect(page.getByTestId('quick-switch-host-badge-host-macmini')).toHaveText('1');
  await page.keyboard.press('Escape');

  // Host B going offline does NOT disrupt Host A at all
  await page.evaluate(() => {
    (window as any).__MOBILE_TEST_CONTROL__.setHostConnectionState('host-macmini', 'host_offline', 'network_lost');
  });
  await expect(page.getByTestId('connection-banner')).toHaveCount(0);
  await expect(page.getByTestId('host-switcher-other-badge')).toHaveCount(0);
  await expect(page.getByTestId('acp-session-card-acp-main')).toBeVisible();

  // Host B reconnects & pushes attention -> 1-tap jump switches straight to MacMini-Build & opens acp-macmini
  await page.evaluate((item) => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    ctl.setHostConnectionState('host-macmini', 'connected', null);
    ctl.emitHostAttentionUpdate('host-macmini', [item]);
  }, hostBAttentionItem);
  await expect(page.getByTestId('cross-host-attention-open-host-macmini-attn-b-1')).toBeVisible();
  await page.getByTestId('cross-host-attention-open-host-macmini-attn-b-1').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-session-view')).toHaveAttribute('data-host-name', 'MacMini-Build');
  await expect(page.getByTestId('acp-timeline')).toContainText('MacMini-Build workspace ready');

  // 2. HostsView: Endpoint/Route editor validation & save, per-host enable toggle, Offline Push desensitized status & test push
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('hosts-view')).toBeVisible();
  await expect(page.getByTestId('hosts-online-summary')).toContainText('2');
  await assertNoHorizontalOverflow(page, 'r6-hosts-mobile-light');

  // Offline Push Coverage: control host (`host-studio`) displays desensitized target & allows test push; readonly host (`host-macmini`) disables test push
  await expect(page.getByTestId('host-push-panel-host-studio')).toContainText('My Bark Phone');
  await expect(page.getByTestId('host-push-target-host-studio-ch-bark')).toHaveText('https://api.day.app/***');
  await page.getByTestId('host-push-test-host-studio-ch-bark').click();
  await expect(page.getByTestId('host-push-feedback-host-studio')).toBeVisible();
  const testPushCalled = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.rpcLog.some(
      (r: any) => r.method === 'notify_channel_test' && r.params?.channel_id === 'ch-bark' && r.hostId === 'host-studio',
    ),
  );
  expect(testPushCalled).toBe(true);

  await expect(page.getByTestId('host-push-readonly-host-macmini')).toBeVisible();
  await expect(page.getByTestId('host-push-test-host-macmini-ch-ntfy')).toBeDisabled();

  // Endpoint / Route Editor Sheet: reject invalid HTTP scheme -> save valid Tailscale endpoint -> triggers mobile_update_host_endpoints
  await page.getByTestId('edit-host-routes-btn-host-studio').click();
  await expect(page.getByTestId('host-routes-sheet')).toBeVisible();
  await page.getByTestId('route-url-input-0').fill('http://192.168.1.99:37219/ws');
  await page.getByTestId('host-routes-save-btn').click();
  await expect(page.getByTestId('host-routes-error')).toBeVisible();
  const updateCallsAfterInvalid = await page.evaluate(() =>
    (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.filter(
      (e: any) => e.cmd === 'mobile_update_host_endpoints',
    ).length,
  );
  expect(updateCallsAfterInvalid).toBe(0);

  await page.getByTestId('route-url-input-0').fill('ws://192.168.1.55:37219/ws');
  await page.getByTestId('host-routes-add-btn').click();
  await page.getByTestId('route-kind-2-tailscale').click();
  await page.getByTestId('route-url-input-2').fill('ws://100.64.0.10:37219/ws');
  await page.getByTestId('route-up-2').click();
  await page.getByTestId('host-routes-save-btn').click();
  await expect(page.getByTestId('host-routes-sheet')).toHaveCount(0);

  const savedEndpoints = await page.evaluate(() => {
    const call = (window as any).__MOBILE_TEST_CONTROL__.invokedCommands.find(
      (e: any) => e.cmd === 'mobile_update_host_endpoints',
    );
    return call?.args?.endpoints ?? [];
  });
  expect(savedEndpoints.map((e: any) => e.url)).toEqual([
    'ws://192.168.1.55:37219/ws',
    'ws://100.64.0.10:37219/ws',
    'wss://relay.selfhosted.local/ws',
  ]);

  // Per-host concurrent enable toggle
  await page.getByTestId('host-enabled-toggle-host-macmini').click();
  await expect(page.getByTestId('host-card-host-macmini')).toHaveAttribute('data-host-enabled', 'false');
  await page.getByTestId('host-enabled-toggle-host-macmini').click();
  await expect(page.getByTestId('host-card-host-macmini')).toHaveAttribute('data-host-enabled', 'true');

  // Verify HostsView in Wide 1280x800 + Dark + English has zero overflow
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId('theme-dark-btn').click();
  await page.getByTestId('lang-en-btn').click();
  await expect(page.getByTestId('hosts-view')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'r6-hosts-wide-dark-en');

  // 3. Legacy host without notify_channels_status degrades gracefully
  await page.setViewportSize({ width: 390, height: 844 });
  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    unsupportedMethods: ['notify_channels_status'],
  });
  await page.goto(baseUrl);
  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('host-push-unsupported-host-studio')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'r6-hosts-legacy-push-fallback');

  expect(pageErrors).toEqual([]);
});

test('M2 R5: Virtualized timeline & Rich Markdown (GFM table, task list, lazy Mermaid + toggle + fallback, lazy KaTeX + fallback) at 390x844 & 1280x800 light/dark', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const richMarkdown = [
    '### M2 Rich Markdown Verification',
    '',
    '- [x] Virtualized ACP timeline ready',
    '- [ ] Verify Mermaid & KaTeX fallback',
    '',
    '| Column Alpha | Column Beta | Column Gamma | Column Delta | Column Epsilon |',
    '| :--- | :---: | ---: | :--- | :--- |',
    '| very_long_identifier_token_alpha | 123.45 | 99.9% | mobile_companion_table | local_scroll_only |',
    '',
    'Inline energy formula $E = mc^2$ and currency $100 and $200 stay text.',
    '',
    '$$',
    '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '$$',
    '\\frac{1}{',
    '$$',
    '',
    '```mermaid',
    'flowchart LR',
    '  Phone[Mobile PWA] --> Relay[Self-Hosted Relay]',
    '  Relay --> Desktop[Cliora Host]',
    '```',
    '',
    '```mermaid',
    'flowchart INVALID {{{ ???',
    '```',
  ].join('\n');

  const timeline = [
    ...Array.from({ length: 210 }, (_, idx) => ({
      kind: 'message',
      id: `m2-hist-${idx}`,
      role: idx % 2 ? 'agent' : 'user',
      text: idx === 4 ? 'm2_early_search_target' : `History entry #${idx}`,
      turnId: `t-${Math.floor(idx / 2)}`,
      truncated: false,
      subagent: null,
      protocolBound: true,
    })),
    {
      kind: 'message',
      id: 'm2-rich-msg',
      role: 'agent',
      text: richMarkdown,
      turnId: 't-rich',
      truncated: false,
      subagent: null,
      protocolBound: true,
    },
  ];

  await installMobileCompanionBridge(page, {
    paired: true,
    emptyAttention: true,
    acpMainOverride: { state: 'ready', pending: [], timeline },
  });

  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-virtual-list')).toHaveAttribute('data-virtualized', 'true');
  const renderedRows = await page.locator('[data-acp-virtual-row]').count();
  expect(renderedRows).toBeLessThan(60);

  // Rich Markdown blocks render cleanly at 390x844 light
  const richCard = page.getByTestId('acp-msg-m2-rich-msg');
  await expect(richCard).toBeVisible();
  await expect(richCard.getByTestId('md-task-list')).toBeVisible();
  await expect(richCard.getByTestId('md-task-item')).toHaveCount(2);
  await expect(richCard.getByTestId('md-table-wrap')).toBeVisible();
  await expect(richCard.getByTestId('md-math-inline').locator('.katex')).toBeVisible();
  await expect(richCard.getByTestId('md-math-display').locator('.katex')).toBeVisible();
  await expect(richCard.getByTestId('md-math-display-fallback')).toContainText('\\frac{1}{');
  await expect(richCard).toContainText('$100 and $200');

  // Lazy Mermaid renders sanitized SVG & toggles to source cleanly; invalid Mermaid falls back safely
  const mermaidBlocks = richCard.getByTestId('md-mermaid-block');
  await expect(mermaidBlocks).toHaveCount(2);
  await expect(mermaidBlocks.nth(0).getByTestId('md-mermaid-diagram').locator('svg')).toBeVisible({ timeout: 10000 });
  await mermaidBlocks.nth(0).getByTestId('md-mermaid-view-source').click();
  await expect(mermaidBlocks.nth(0).getByTestId('md-mermaid-source')).toContainText('Mobile PWA');
  await mermaidBlocks.nth(0).getByTestId('md-mermaid-view-diagram').click();
  await expect(mermaidBlocks.nth(0).getByTestId('md-mermaid-diagram').locator('svg')).toBeVisible();
  await expect(mermaidBlocks.nth(1).getByTestId('md-mermaid-fallback')).toBeVisible({ timeout: 10000 });

  await assertNoHorizontalOverflow(page, 'm2-r5-rich-390-light');

  // Search jumps smoothly from bottom of 211-item virtualized list to early item #4
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-search').click();
  await page.getByTestId('acp-search-input').fill('m2_early_search_target');
  await expect(page.getByTestId('acp-msg-m2-hist-4')).toBeInViewport();
  await expect(page.getByTestId('acp-msg-m2-hist-4').locator('mark.acp-search-mark')).toContainText('m2_early_search_target');

  // Close search before resizing to 1280x800 wide dark theme with zero overflow
  await page.getByTestId('acp-search-close-btn').click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('session-theme-toggle').click();
  await page.keyboard.press('Escape');
  await assertNoHorizontalOverflow(page, 'm2-r5-rich-1280-dark');

  expect(pageErrors).toEqual([]);
});

test('M2 R2 & R3: Git Delivery HighRiskPersistent lock/unlock, worktree conflict handoff & Read-Only File Browser line-range quote', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Standard Control WITHOUT HighRiskPersistent: Git status visible, write buttons locked
  await installMobileCompanionBridge(page, {
    paired: true,
    permission: 'control',
    allowPersistentRules: false,
    emptyAttention: true,
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-diff').click();

  await expect(page.getByTestId('git-delivery-section')).toBeVisible();
  await expect(page.getByTestId('git-branch-name')).toContainText('feat/mobile-m2');
  await expect(page.getByTestId('git-ahead-behind')).toContainText('↑2 ↓1');
  await page.getByTestId('git-actions-toggle-btn').click();
  await expect(page.getByTestId('git-high-risk-locked-notice')).toBeVisible();
  await expect(page.getByTestId('git-commit-submit-btn')).toBeDisabled();
  await expect(page.getByTestId('git-push-btn')).toBeDisabled();
  await assertNoHorizontalOverflow(page, 'm2-r2-locked-390');

  // 2. Control WITH HighRiskPersistent: Stage, Commit, Push, Worktree Merge conflict abort + handoff, PR & R3 Files
  await installMobileCompanionBridge(page, {
    paired: true,
    permission: 'control',
    allowPersistentRules: true,
    mergeShouldConflict: true,
    emptyAttention: true,
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-diff').click();

  await page.getByTestId('git-actions-toggle-btn').click();
  await expect(page.getByTestId('git-high-risk-locked-notice')).toHaveCount(0);
  await page.getByTestId('git-stage-all-btn').click();
  await page.evaluate(() => { (window as any).__worktreeRevision = 'files-changed'; });
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(page.getByTestId('git-error')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__gitStatus)).toBeFalsy();
  await page.evaluate(() => { (window as any).__worktreeRevision = 'files-a'; });
  await page.getByTestId('git-stage-all-btn').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await page.getByTestId('git-commit-title-input').fill('feat: ship M2 mobile delivery');
  await page.getByTestId('git-commit-submit-btn').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('deadbee');
  await page.getByTestId('git-push-btn').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('feat/mobile-m2');

  // Merge conflict aborts cleanly, lists conflicted files, and allows handoff to agent
  await page.getByTestId('git-merge-submit-btn').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();
  await expect(page.getByTestId('git-merge-conflict-box')).toBeVisible();
  await expect(page.getByTestId('git-merge-conflict-box')).toContainText('src/app.ts');
  await page.getByTestId('git-keep-conflicts-btn').click();
  await page.locator('[data-git-confirm] [data-confirm]').click();

  // R3 Read-Only Workspace File Browser + line-range @src/app.ts:L2-L4 insertion
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-files').click();
  await expect(page.getByTestId('acp-files-panel')).toBeVisible();
  await page.getByTestId('file-tree-dir-src').click();
  await expect(page.getByTestId('file-tree-file-src/app.ts')).toBeVisible();

  // Binary and oversized guards
  await page.getByTestId('file-tree-file-src/logo.png').click();
  await expect(page.getByTestId('files-binary-notice')).toBeVisible();
  await page.getByTestId('files-back-to-tree-btn').click();
  await page.getByTestId('file-tree-file-src/huge.log').click();
  await expect(page.getByTestId('files-too-large-notice')).toBeVisible();
  await page.getByTestId('files-back-to-tree-btn').click();

  // Open source file, search inside, select L2-L4, quote into composer
  await page.getByTestId('file-tree-file-src/app.ts').click();
  await expect(page.getByTestId('files-code-lines')).toBeVisible();
  await page.getByTestId('files-in-file-search').fill('cliora_needle');
  await expect(page.getByTestId('files-search-count')).toContainText('1 / 1');
  await page.getByTestId('files-line-2').click();
  await page.getByTestId('files-line-4').click();
  await expect(page.getByTestId('files-selected-ref')).toHaveText('@src/app.ts:L2-L4');
  await page.getByTestId('files-quote-range-btn').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('@src/app.ts:L2-L4 ');
  await assertNoHorizontalOverflow(page, 'm2-r3-files-390');

  // Verify wide 1280x800 inspector has Files tab too
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId('acp-inspector-tab-files').click();
  await expect(page.getByTestId('acp-files-panel')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'm2-r3-files-1280');

  expect(pageErrors).toEqual([]);
});

test('M2 R6, R14 & R16: Session compact/rename/archive/history delete, Permission Profile emergency brake & read-only custom agent badge', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installMobileCompanionBridge(page, {
    paired: true,
    permission: 'control',
    allowPersistentRules: false,
    emptyAttention: true,
    acpMainOverride: {
      state: 'ready',
      pending: [],
      permissionProfile: 'workspace_safe',
      permissionProfileLocked: false,
      autoApprove: false,
      autoApproveToggle: true,
    },
    extraAdapters: [
      {
        descriptor: { id: 'custom-stdio-bot', name: 'My Custom Stdio Agent' },
        installed: true,
        acpSupported: true,
        yoloSupported: false,
        launchSupported: true,
        custom: true,
      },
    ],
  });

  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('session-more-btn').click();

  // R14: Under Control without HighRiskPersistent, upgrading to Auto-YOLO is locked,
  // while emergency brake downgrade from Workspace Safe -> Manual IS enabled!
  await expect(page.getByTestId('acp-profile-opt-auto_yolo')).toBeDisabled();
  await expect(page.getByTestId('acp-profile-opt-manual')).toBeEnabled();
  await page.getByTestId('acp-profile-emergency-brake').click();
  await expect(page.getByTestId('acp-profile-opt-workspace_safe')).toBeDisabled();

  // R6: Compact, Rename, Native History Delete, Archive
  await page.getByTestId('acp-menu-compact').click();
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-rename').click();
  await page.getByTestId('acp-rename-input').fill('Sprint 42 Audit');
  await page.getByTestId('acp-rename-save-btn').click();
  await expect(page.getByTestId('session-header-title')).toHaveText('Sprint 42 Audit');

  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-agent-history').click();
  await expect(page.getByTestId('acp-history-item-native-active-1')).toBeVisible();
  await expect(page.getByTestId('acp-history-delete-native-active-1')).toHaveCount(0);
  await page.getByTestId('acp-history-delete-native-old-2').click();
  await page.getByTestId('acp-history-confirm-delete-native-old-2').click();
  await expect(page.getByTestId('acp-history-item-native-old-2')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-archive').click();
  await page.getByTestId('session-back-btn').click();
  // Archived session is tucked behind toggle on Workbench
  await expect(page.getByTestId('wb-toggle-archived-btn')).toBeVisible();
  await page.getByTestId('wb-toggle-archived-btn').click();
  await expect(page.getByTestId('acp-archived-badge-acp-main')).toBeVisible();

  // R16: Read-only Custom stdio ACP Agent selectable in Launcher with Custom badge (zero edit/delete controls)
  await page.getByTestId('workbench-quick-launch-btn').click();
  await page.getByTestId('launcher-chip-tool').click();
  await expect(page.getByTestId('launcher-custom-badge-custom-stdio-bot')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'm2-r6-r14-r16-390');

  expect(pageErrors).toEqual([]);
});

test('M2 R7, R8 & R9: sw.js served cleanly, LAN discovery route update, Route HTTPS guidance, Web Push UI & deep-link jump to Layer-1 dock', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Verify /sw.js is served from dist/ with cache safety rules
  const swResp = await page.request.get(`${baseUrl}/sw.js`);
  expect(swResp.status()).toBe(200);
  const swText = await swResp.text();
  expect(swText).toContain('cliora-pwa-shell-');
  expect(swText).toContain('CLIORA_NOTIFICATION_CLICK');

  // 2. R9 Deep-link URL (`?hostId=host-studio&sessionId=acp-main&kind=approval`) jumps straight to Layer-1 approval dock
  await installMobileCompanionBridge(page, {
    paired: true,
    permission: 'control',
    lanDiscoveryHosts: [
      {
        hostId: 'host-studio',
        hostName: 'Studio-Linux',
        ip: '192.168.1.88',
        port: 37219,
        wsUrl: 'ws://192.168.1.88:37219/ws',
        matchedHostId: 'host-studio',
        isPaired: true,
        ipChanged: true,
      },
      {
        hostId: 'host-unknown-lan',
        hostName: 'Stranger-MacBook',
        ip: '192.168.1.99',
        port: 37219,
        wsUrl: 'ws://192.168.1.99:37219/ws',
        matchedHostId: null,
        isPaired: false,
        ipChanged: false,
      },
    ],
  });
  await page.goto(`${baseUrl}/?hostId=host-studio&sessionId=acp-main&kind=approval`);
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await expect(page.getByTestId('acp-action-dock')).toBeVisible();
  await expect(page.getByTestId('approval-sheet')).toBeVisible();
  await page.getByTestId('acp-review-close').click();
  await expect(page.getByTestId('approval-sheet')).toHaveCount(0);
  // Deep-link params are scrubbed from URL cleanly
  expect(page.url()).not.toContain('sessionId=');

  // 3. R8 LAN Discovery & Route Editor HTTPS Guidance + R9 Web Push Panel in HostsView
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('nav-hosts').click();
  await expect(page.getByTestId('host-webpush-panel-host-studio')).toBeVisible();

  await page.getByTestId('hosts-lan-discover-btn').click();
  await expect(page.getByTestId('hosts-lan-discover-results')).toBeVisible();
  await expect(page.getByTestId('lan-update-route-host-studio')).toBeVisible();
  // Unpaired LAN host NEVER gets an update/connect bypass button
  await expect(page.getByTestId('lan-update-route-host-unknown-lan')).toHaveCount(0);
  await page.getByTestId('lan-update-route-host-studio').click();
  await expect(page.getByTestId('mobile-toast')).toContainText('Studio-Linux');

  // Route Editor displays origin & Tailscale HTTPS setup guidance
  await page.getByTestId('edit-host-routes-btn-host-studio').click();
  await expect(page.getByTestId('host-routes-guidance')).toBeVisible();
  await expect(page.getByTestId('host-routes-use-origin-btn')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'm2-r8-r9-hosts-390');

  expect(pageErrors).toEqual([]);
});

test('older mobile comments stay local until their host and session are confirmed', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:acp-diff-comments', JSON.stringify({
      'acp-main': [{ id: 'legacy', path: 'src/removed.rs', line: 2, body: 'Review older note' }],
      '["other","acp-main"]': [{ id: 'other', path: 'lib.rs', line: 2, body: 'Other host' }],
    }));
  });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-diff').click();
  const recovery = page.getByTestId('diff-legacy');
  await recovery.locator('summary').click();
  await expect(recovery).toContainText('host-studio');
  await expect(recovery).toContainText('acp-main');
  await expect(recovery).toContainText('Review older note');
  await expect(recovery).not.toContainText('Other host');
  await expect(page.getByTestId('diff-comments-send-btn')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'mobile-legacy');
  await page.getByTestId('diff-legacy-confirm').click();
  await expect(recovery).toHaveCount(0);
  await expect(page.getByTestId('diff-comment-card-legacy')).toContainText('Review older note');
  await expect(page.getByTestId('diff-comments-send-btn')).toBeVisible();
  const data = await page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-diff-comments')!));
  expect(data['acp-main']).toBeUndefined();
  expect(data['["host-studio","acp-main"]'][0].body).toBe('Review older note');
  expect(data['["other","acp-main"]'][0].body).toBe('Other host');
});

async function openDraftSession(page: Page, state: 'running' | 'ready') {
  await installMobileCompanionBridge(page, { paired: true, emptyAttention: true });
  await page.goto(baseUrl);
  const card = page.getByTestId('acp-session-card-acp-main');
  await expect(card).toBeVisible();
  await page.evaluate(state => {
    (window as any).__MOBILE_TEST_CONTROL__.mutateAcpSession('acp-main', { state, pending: [], seq: 20 });
  }, state);
  await card.click();
}

test('mobile attachment drafts survive switching, offline reconnect and failure, and block incomplete sends after reload', async ({ page }) => {
  await openDraftSession(page, 'ready');
  const input = page.getByTestId('acp-composer-input');
  await input.fill('Check @authz');
  await page.getByTestId('mention-file-src/authz.rs').click();
  await page.getByTestId('acp-photo-input').setInputFiles({
    name: 'review.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]),
  });
  const thumb = page.getByTestId('draft-attachments').locator('img');
  await expect(thumb).toHaveCount(1);
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('host_offline', 'sleeping'));
  await expect(input).toBeDisabled();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setConnectionState('connected', null));
  await expect(input).toBeEnabled();
  await expect(page.getByTestId('draft-file-src/authz.rs')).toBeVisible();
  await expect(thumb).toHaveAttribute('src', 'data:image/png;base64,iVBORw==');
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.deferNext('acp_send_prompt'));
  await page.getByTestId('acp-send-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.hasDeferred())).toBeTruthy();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.releaseDeferred(true));
  await expect(page.getByTestId('acp-check-delivery')).toBeVisible();
  await expect(thumb).toBeVisible();
  await expect(page.getByTestId('draft-file-src/authz.rs')).toBeVisible();
  await page.reload();
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-missing-attachments')).toContainText('2 个附件');
  await expect(page.getByTestId('acp-check-delivery')).toBeVisible();
  await expect(input).toHaveValue(/Check @src\/authz.rs/);
  await expect(page.getByTestId('acp-send-btn')).toBeDisabled();
});

for (const running of [true, false]) {
  test('lost mobile ACK checks for ' + (running ? 'a queue item' : 'a user message') + ' without replay', async ({ page }) => {
    await page.setViewportSize({ width: running ? 360 : 1280, height: running ? 504 : 800 });
    await openDraftSession(page, running ? 'running' : 'ready');
    const method = running ? 'acp_queue_add' : 'acp_send_prompt';
    await page.evaluate(method => (window as any).__MOBILE_TEST_CONTROL__.dropNextAck(method), method);
    const input = page.getByTestId('acp-composer-input');
    await input.fill('Check once');
    await page.getByTestId(running ? 'acp-enqueue-btn' : 'acp-send-btn').click();
    const check = page.getByTestId('acp-check-delivery');
    await expect(check).toBeVisible();
    await expect(input).toHaveValue('Check once');
    await input.press('Control+Enter');
    await expect(page.locator('[data-testid="acp-enqueue-btn"],[data-testid="acp-send-btn"]')).toBeDisabled();
    await check.click();
    await expect(page.getByTestId('acp-delivery-sheet')).toContainText(running ? '队列中出现' : '对话中出现');
    await expect(page.getByTestId('acp-delivery-release')).toHaveCount(0);
    await assertNoHorizontalOverflow(page, 'mobile-lost-ack');
    await page.getByTestId('acp-delivery-discard').click();
    await expect(input).toHaveValue('');
    expect(await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
      .filter((r: any) => ['acp_queue_add', 'acp_send_prompt'].includes(r.method)))).toHaveLength(1);
  });
}

test('lost mobile ACK in the queue panel cannot replay or consume the chat draft', async ({ page }) => {
  await openDraftSession(page, 'ready');
  await page.getByTestId('acp-composer-input').fill('Keep draft');
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-menu-queue').click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.dropNextAck('acp_queue_add'));
  await page.getByTestId('queue-add-input').fill('Queue only');
  await page.getByTestId('queue-add-btn').click();
  await page.getByTestId('acp-check-delivery').click();
  await expect(page.getByTestId('acp-delivery-sheet')).toContainText('队列中出现');
  await expect(page.getByTestId('queue-add-btn')).toBeDisabled();
  await page.getByTestId('acp-delivery-discard').click();
  await expect(page.getByTestId('queue-add-input')).toHaveValue('');
  await expect(page.getByTestId('queue-item-q-2')).toContainText('Queue only');
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue('Keep draft');
});

test('lost mobile ACK requires a fresh snapshot and an explicit unlock before retry', async ({ page }) => {
  await openDraftSession(page, 'running');
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.deferNext('acp_queue_add'));
  const input = page.getByTestId('acp-composer-input');
  const send = page.getByTestId('acp-enqueue-btn');
  await input.fill('Check retry');
  await send.click();
  await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.hasDeferred())).toBeTruthy();
  await page.getByTestId('session-back-btn').click();
  await page.getByTestId('acp-session-card-acp-main').click();
  await expect(send).toBeDisabled();
  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    ctl.releaseDeferred(true);
    ctl.mutateAcpSession('acp-main', { seq: 10 });
  });
  const check = page.getByTestId('acp-check-delivery');
  await check.click();
  await expect(page.getByTestId('mobile-toast')).toContainText('未能获取最新记录');
  await expect(send).toBeDisabled();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.mutateAcpSession('acp-main', { seq: 21 }));
  await check.click();
  await expect(send).toBeDisabled();
  await page.getByTestId('acp-delivery-release').click();
  await expect(input).toHaveValue('Check retry');
  await send.click();
  await expect(input).toHaveValue('');
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
    .filter((r: any) => r.method === 'acp_queue_add'))).toHaveLength(2);
});

test('mobile review keeps drafts, validates the exact batch and ignores stale reconnect snapshots', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  const dock = page.getByTestId('acp-dock-collapse-btn');
  await dock.click();
  await page.getByTestId('el-field-note').fill('Keep this note');
  await page.keyboard.press('Escape');
  await expect(dock).toBeFocused();
  await dock.click();
  await expect(page.getByTestId('el-field-note')).toHaveValue('Keep this note');
  await page.getByTestId('batch-allow-btn').click();
  await expect(page.getByTestId('batch-confirm-btn')).toBeEnabled();
  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    const original = ctl.getSessionSnapshot('acp-main');
    for (const seq of [24, 12]) {
      const snapshot = { ...original, seq };
      if (seq === 24) snapshot.pending = original.pending.filter((id: string) => id !== 'req-perm-1');
      ctl.emit({ kind: 'subscribed', payload: { host_id: 'host-studio', result: {
        acp_catchups: [{ mode: 'full_snapshot', session_id: snapshot.id, latest_seq: seq, snapshot }],
      } } });
    }
  });
  await expect(page.getByTestId('batch-confirm-btn')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('batch-allow-btn')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
    .filter((entry: any) => entry.method === 'acp_respond_batch_permission'))).toEqual([]);
  await assertNoHorizontalOverflow(page, '360px-review');
});

test('message actions quote into existing draft, reading density persists and Web rail folds', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 880 });
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await page.getByTestId('acp-session-card-acp-main').click();
  await page.getByTestId('acp-composer-input').fill('draft');
  await page.getByTestId('msg-actions-m-user-1').click();
  await page.getByTestId('message-quote').click();
  await expect(page.getByTestId('acp-composer-input')).toHaveValue(/draft\s+> Refactor remote authz/);
  await page.getByTestId('session-more-btn').click();
  await page.getByTestId('acp-density').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('acp-timeline')).toHaveAttribute('data-density', 'compact');
  await assertNoHorizontalOverflow(page, '430px-compact');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByTestId('wide-rail-toggle').click();
  await expect(page.getByTestId('wide-left-rail')).toBeHidden();
  await page.getByTestId('wide-rail-toggle').click();
  await expect(page.getByTestId('wide-left-rail')).toBeVisible();
  await expect(page.getByTestId('acp-timeline')).toHaveAttribute('data-density', 'compact');
  await assertNoHorizontalOverflow(page, '1280px-unfolded');
});

test('PTY write uncertainty retains the line and drops control on permission downgrade', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true, unsupportedMethods: ['pty_write_input'] });
  await page.goto(baseUrl);
  await page.getByTestId('pty-session-card-pty-main').click();
  const input = page.getByTestId('pty-command-input');
  await input.fill('check my output');
  await input.press('Enter');
  await expect(page.locator('.pty-body [role="alert"]')).toContainText('核对终端结果');
  await expect(input).toHaveValue('check my output');
  await page.getByTestId('pty-key-ctrl').click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setDevicePolicy('readonly', false));
  await expect(input).toBeDisabled();
  await expect(page.getByTestId('pty-key-ctrl')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('session-more-btn').click();
  await expect(page.getByTestId('pty-width-mobile-btn')).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
    .filter((entry: any) => entry.method === 'pty_write_input').length)).toBe(1);
});

test('per-host event switches and duplicate suppression protect notification previews', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await page.getByTestId('nav-hosts').click();
  await page.getByTestId('notif-settings-host-studio').locator('summary').click();
  await page.getByTestId('notif-setting-host-studio-completed').uncheck();
  const notify = (kind: string, timestamp: number) => page.evaluate(([kind, timestamp]) => {
    (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotification({
      hostId: 'host-studio', hostName: 'Studio-Linux', id: 'same', kind, timestamp,
      title: 'private caption', body: 'private body',
    });
  }, [kind, timestamp] as const);
  const banner = page.getByTestId('local-notification-banner');
  await notify('completed', 2);
  await expect(banner).toHaveCount(0);
  await notify('approval', 3);
  await expect(banner).toBeVisible();
  await expect(banner).not.toContainText('private');
  await page.getByTestId('local-notification-dismiss-btn').click();
  await notify('approval', 3);
  await notify('approval', 1);
  await expect(banner).toHaveCount(0);
  await notify('approval', 4);
  await expect(banner).toBeVisible();
});

for (const change of ['reopen', 'host switch', 'downgrade', 'expired', 'timeout', 'none']) {
  test('AskUser serial dispatch respects ' + change + ' during a delayed first answer', async ({ page }) => {
    const questions = ['first', 'second'].map((id) => ({
      kind: 'tool', id, callId: id, title: 'AskUserQuestion', toolKind: 'other', status: 'pending',
      content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn', subagent: null,
      permission: {
        requestId: id, turnId: 'turn', description: id,
        options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
        userQuestion: { question: id, header: id, multiSelect: false },
      },
    }));
    await installMobileCompanionBridge(page, { paired: true, hostBConnected: true,
      acpMainOverride: { pending: ['first', 'second'], timeline: questions },
    });
    await page.goto(baseUrl);
    await page.getByTestId('attention-open-attn-answer').click();
    await page.getByTestId('ask-user-opt-first-yes').click();
    await page.getByTestId('ask-user-opt-second-yes').click();
    await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.deferNext('acp_respond_permission'));
    await page.getByTestId('ask-user-submit-btn').click();
    await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.hasDeferred())).toBe(true);
    if (change === 'reopen') {
      await page.getByTestId('acp-review-close').click();
      await page.getByTestId('acp-dock-collapse-btn').click();
      await expect(page.getByTestId('ask-user-submit-btn')).toBeDisabled();
    } else if (change === 'host switch') {
      await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.emitLocalNotificationAction({
        hostId: 'host-macmini', sessionId: 'acp-macmini', sessionKind: 'acp', kind: 'completed',
      }));
      await expect(page.getByTestId('mobile-app-shell')).toHaveAttribute('data-active-host', 'MacMini-Build');
      await expect(page.getByTestId('approval-sheet')).toHaveCount(0);
    } else if (change === 'downgrade') {
      await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.setDevicePolicy('readonly', false));
      await expect(page.getByTestId('acp-composer-input')).toBeDisabled();
    } else if (change === 'expired') {
      await page.evaluate(() => {
        const ctl = (window as any).__MOBILE_TEST_CONTROL__;
        const snapshot = ctl.getSessionSnapshot('acp-main');
        snapshot.seq += 10;
        snapshot.pending = ['first'];
        ctl.mutateAcpSession(snapshot.id, snapshot);
        ctl.emit({ kind: 'subscribed', payload: { host_id: 'host-studio', result: {
          acp_catchups: [{ mode: 'full_snapshot', session_id: snapshot.id, latest_seq: snapshot.seq, snapshot }],
        } } });
      });
      await expect(page.getByTestId('ask-user-step-1')).toHaveCount(0);
    }
    await page.evaluate((fail) => (window as any).__MOBILE_TEST_CONTROL__.releaseDeferred(fail), change === 'timeout');
    if (change === 'timeout') {
      await expect(page.getByTestId('approval-sheet')).toContainText('提交结果不明');
    } else if (change === 'none') {
      await expect(page.getByTestId('acp-ask-user-card')).toHaveCount(0);
    } else if (change !== 'host switch') {
      await expect(page.getByTestId('ask-user-opt-first-yes')).toHaveCount(0);
    }
    const calls = await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
      .filter((r: any) => r.method === 'acp_respond_permission'));
    expect(calls.map((r: any) => r.params.request_id)).toEqual(change === 'none' ? ['first', 'second'] : ['first']);
    expect(calls.every((r: any) => r.explicitHostId === 'host-studio')).toBe(true);
  });
}

test('approval displays sanitized input and paths, invalidating a preview on parameter changes', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('workbench-view')).toBeVisible();
  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    const snapshot = ctl.getSessionSnapshot('acp-main');
    for (const tool of snapshot.timeline.filter((item: any) => item.kind === 'tool')) {
      tool.title = 'Run command';
      tool.permission.subject = null;
      tool.permission.description = '';
      tool.locations = [{ path: 'src/index.ts', line: 19 }];
      tool.rawInput = JSON.stringify({ command: 'run ' + tool.id, password: 'synthetic-hidden' });
    }
    ctl.mutateAcpSession(snapshot.id, { timeline: snapshot.timeline });
  });
  await page.getByTestId('attention-open-attn-approval').click();
  const sheet = page.getByTestId('approval-sheet');
  await expect(sheet).toContainText('run tool-1');
  await expect(sheet).toContainText('src/index.ts:19');
  await expect(sheet).not.toContainText('synthetic-hidden');
  await page.getByTestId('batch-allow-btn').click();
  await expect(sheet).toContainText('run tool-2');
  await expect(sheet).toContainText('run tool-1');
  await expect(sheet).not.toContainText('synthetic-hidden');
  for (const input of ['different command', '']) {
    await page.evaluate((value) => {
      const ctl = (window as any).__MOBILE_TEST_CONTROL__;
      const snapshot = ctl.getSessionSnapshot('acp-main');
      const tool = snapshot.timeline.find((item: any) => item.id === 'tool-1');
      tool.rawInput = value;
      if (!value) tool.locations = [];
      snapshot.seq += value ? 1 : 2;
      ctl.emit({ kind: 'subscribed', payload: { host_id: 'host-studio', result: {
        acp_catchups: [{ mode: 'full_snapshot', session_id: snapshot.id, latest_seq: snapshot.seq, snapshot }],
      } } });
    }, input);
    await expect(page.getByTestId('batch-confirm-btn')).toBeDisabled();
  }
  await page.getByTestId('acp-review-close').click();
  await page.getByTestId('acp-dock-collapse-btn').click();
  await expect(page.getByTestId('batch-allow-btn')).toHaveCount(0);
});

test('cached PTY delta never replaces the full replay and overlapping catchup only appends fresh bytes', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true });
  await page.goto(baseUrl);
  const open = page.getByTestId('pty-session-card-pty-main');
  const mirror = page.getByTestId('pty-transcript-mirror');
  await open.click();
  await expect(mirror).toContainText('running 42 tests');
  const delta = (offset: number, text: string) => page.evaluate(({ offset, text }) => {
    (window as any).__MOBILE_TEST_CONTROL__.emit({ kind: 'subscribed', payload: {
      host_id: 'host-studio', result: {
        pty_replays: [{ session_id: 'pty-main', data_base64: btoa(text), start_offset: offset,
          end_offset: offset + text.length, cols: 77, rows: 26, truncated: false,
          owner: { mode: 'mobile', device_id: 'dev-iphone-1' } }],
      },
    } });
  }, { offset, text });
  for (const tail of ['old delta', '']) {
    await delta(1080, tail);
    await page.getByTestId('session-back-btn').click();
    await open.click();
    await expect(mirror).toContainText('running 42 tests');
    await expect(mirror).not.toContainText('old delta');
    await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'desktop');
  }
  await page.getByTestId('session-back-btn').click();
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.deferNext('pty_replay'));
  await open.click();
  await expect.poll(() => page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.hasDeferred())).toBe(true);
  await delta(1078, 'xxnew-tail');
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'mobile');
  await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.releaseDeferred());
  await expect(mirror).toContainText('running 42 tests');
  await expect(mirror).toContainText('new-tail');
  await expect(mirror).not.toContainText('xxnew-tail');
  await expect(page.getByTestId('pty-width-owner-badge')).toHaveAttribute('data-width-mode', 'mobile');
});

test('activity retains desensitized completion, disconnect and quota records separately from tasks', async ({ page }) => {
  await installMobileCompanionBridge(page, { paired: true, emptyAttention: true, hostBConnected: true });
  await page.goto(baseUrl);
  await expect(page.getByTestId('attention-clear-bar')).toBeVisible();
  await page.evaluate(() => {
    const ctl = (window as any).__MOBILE_TEST_CONTROL__;
    for (const hostId of ['host-studio', 'host-macmini']) {
      for (const timestamp of [9, 9, 7]) {
        ctl.emitLocalNotification({ kind: 'completed', hostId, id: 'joined', timestamp,
          sessionKind: 'acp', sessionId: 'acp-main', title: 'hidden caption', body: 'sensitive body' });
      }
    }
    ctl.emitLocalNotification({ kind: 'quota', hostId: 'host-studio', id: 'quota', timestamp: 12 });
    ctl.setHostConnectionState('host-macmini', 'host_offline', 'connection_lost');
  });
  await page.getByTestId('local-notification-dismiss-btn').click();
  const history = page.getByTestId('activity-history');
  await history.locator('summary').click();
  await expect(history.getByTestId('activity-entry')).toHaveCount(4);
  await expect(history).not.toContainText('hidden caption');
  await expect(history).not.toContainText('sensitive body');
  await expect(page.getByTestId('attention-clear-bar')).toBeVisible();
  await expect.poll(() => page.title()).toBe('Cliora · 未读 4');
  await history.locator('[data-kind="disconnected"]').getByRole('button', { name: '标为已读' }).click();
  await expect(page.getByTestId('activity-unread')).toContainText('3');
  await history.locator('[data-kind="completed"][data-host="host-studio"] .activity-entry__open').click();
  await expect(page.getByTestId('acp-session-view')).toBeVisible();
  await page.getByTestId('session-back-btn').click();
  await history.locator('summary').click();
  await expect(history.locator('[data-kind="completed"][data-host="host-macmini"]')).toHaveAttribute('data-read', 'false');
  await expect(history.locator('[data-kind="completed"][data-host="host-studio"]')).toHaveAttribute('data-read', 'true');
  await page.getByTestId('activity-read-all').click();
  await expect.poll(() => page.title()).toBe('Cliora');
  await expect(history.getByTestId('activity-entry')).toHaveCount(4);
  await assertNoHorizontalOverflow(page, 'mobile-notification-history');
});

for (const steer of [true, false]) {
  test('running send combines queue and ' + (steer ? 'guidance' : 'confirmed interruption'), async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await installMobileCompanionBridge(page, { paired: true });
    await page.goto(baseUrl);
    const card = page.getByTestId('acp-session-card-acp-main');
    await expect(card).toBeVisible();
    await page.evaluate((supports) => {
      const ctl = (window as any).__MOBILE_TEST_CONTROL__;
      const session = ctl.getSessionSnapshot('acp-main');
      session.agent.sessionCapabilities.steer = supports;
      session.foreground.actionTurnId = 'turn-verified';
      ctl.mutateAcpSession(session.id, { state: 'running', foreground: session.foreground, pending: [], agent: session.agent, seq: 200 });
    }, steer);
    await card.click();
    const input = page.getByTestId('acp-composer-input');
    await input.fill('优先验证登录');
    const send = page.getByTestId('acp-enqueue-btn');
    await expect(send).toHaveText('排队发送');
    await page.locator('[data-acp-switch-send]').click();
    await expect(send).toHaveText(steer ? '补充指导' : '中断后发送');
    await assertNoHorizontalOverflow(page, 'merged-send');
    await send.click();
    if (!steer) {
      const dialog = page.locator('[data-acp-confirm-action]');
      await dialog.getByText('取消').click();
      await expect(input).toHaveValue('优先验证登录');
      await send.click();
      await dialog.locator('[data-confirm]').click();
    }
    await expect(input).toHaveValue('');
    const calls = await page.evaluate(() => (window as any).__MOBILE_TEST_CONTROL__.rpcLog
      .filter((r: any) => r.method === 'acp_queue_add' || r.method === 'acp_stop_turn'));
    expect(calls).toHaveLength(1);
    expect(calls[0].params.action).toEqual({ turn_id: 'turn-verified', interrupt: !steer });
  });
}

// Explicit benchmark only. Point CLIORA_MOBILE_DIST_DIR at each production
// build and run with one worker so both builds share this exact IPC fixture.
if (process.env.CLIORA_PERF_COMPARE === '1') {
  test('companion workload comparison', async ({ page }) => {
    const issues: string[] = [];
    page.on('pageerror', error => issues.push(error.message));
    const timeline = Array.from({ length: 800 }, (_, i) => ({
      kind: 'message', id: 'history-' + i, role: i % 2 ? 'agent' : 'user', turnId: 't-' + i,
      text: i % 2
        ? '**检查完成** · ' + i + '\n\n~~~ts\nconst active = tasks.filter(t => t.running);\n~~~\n\n'
        : '核对任务状态',
      truncated: false, subagent: null, protocolBound: true,
    }));
    await installMobileCompanionBridge(page, {
      paired: true, emptyAttention: true,
      acpMainOverride: { state: 'ready', pending: [], timeline, seq: 10 },
    });
    await page.goto(baseUrl);
    const card = page.getByTestId('acp-session-card-acp-main');
    await expect(card).toBeVisible();
    const opened = Date.now();
    await card.click();
    await expect(page.getByTestId('acp-msg-history-799')).toBeInViewport();
    const openMs = Date.now() - opened;

    const measure = (phase: 'live' | 'gap' | 'multi') => page.evaluate(async (phase) => {
      const ctl = (window as any).__MOBILE_TEST_CONTROL__;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const mark = 'mark-' + phase + '-done';
      const chunk = (sessionId: string, messageId: string, i: number, last: number) => ({
        kind: 'chunk', seq: 10 + i, role: 'agent', sessionId, messageId,
        turnId: sessionId === 'acp-main' ? 't-799' : 'turn-b',
        text: i === last ? ' ' + mark : ' xx', truncated: false, subagent: null,
      });
      const catchUp = (updates: unknown[]) => ctl.emit({
        kind: 'subscribed',
        payload: { host_id: 'host-studio', result: { pty_replays: [], acp_catchups: updates } },
      });
      const extra = Array.from({ length: 5 }, (_, k) => 'extra-' + k);
      if (phase === 'multi') {
        for (const id of extra) ctl.addExtraAcpSession(id, id, 'second-' + id);
        catchUp(extra.map(id => ({
          mode: 'full_snapshot', session_id: id,
          snapshot: {
            id, state: 'ready', seq: 10, pending: [],
            timeline: [{
              kind: 'message', role: 'agent', id: 'm-' + id, text: 'second-' + id,
              turnId: 'turn-b', truncated: false, subagent: null,
            }],
          },
        })));
      }
      await frame();
      const start = performance.now();
      if (phase === 'live') {
        for (let i = 1; i <= 240; i++) {
          ctl.emitAcpEvent('acp-main', chunk('acp-main', 'history-799', i, 240));
          if (i % 20 === 0) await frame();
        }
      } else if (phase === 'gap') {
        const events = Array.from({ length: 2500 }, (_, i) => chunk('acp-main', 'history-799', i + 241, 2740));
        catchUp([{ mode: 'delta', session_id: 'acp-main', events }]);
      } else {
        for (let i = 1; i <= 100; i++) {
          for (const id of extra) ctl.emitAcpEvent(id, chunk(id, 'm-' + id, i, 100));
          ctl.emitAcpEvent('acp-main', chunk('acp-main', 'history-799', 2740 + i, 2840));
        }
      }
      for (let i = 0; i < 120; i++) {
        await frame();
        if (document.querySelector('[data-testid="acp-msg-history-799"]')?.textContent?.includes(mark)) {
          return performance.now() - start;
        }
      }
      throw new Error('Missing final chunk in ' + phase);
    }, phase);
    const live = await measure('live');
    const gap = await measure('gap');
    const multi = await measure('multi');
    const input = await page.getByTestId('acp-composer-input').evaluate(async (element: HTMLTextAreaElement) => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const samples: number[] = [];
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      for (let i = 0; i < 15; i++) {
        await frame();
        const start = performance.now();
        setter.call(element, 'verify ' + i);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        await frame();
        samples.push(performance.now() - start);
      }
      return samples.sort((a, b) => a - b)[7];
    });
    const scroll = await page.locator('.session-scroll').evaluate(async element => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      const start = performance.now();
      for (let i = 0; i < 25; i++) {
        element.scrollTop -= 96;
        await frame();
      }
      return (performance.now() - start) / 25;
    });
    await page.evaluate(() => {
      const ctl = (window as any).__MOBILE_TEST_CONTROL__;
      ctl.addExtraAcpSession('switch', 'Switch', 'Second task loaded');
      ctl.emitLocalNotification({
        id: 'switch-to-test', hostId: 'host-studio', hostName: 'Studio-Linux',
        kind: 'approval', title: 'Switch', body: 'Second task', sessionId: 'switch',
        sessionKind: 'acp', timestamp: 1765600360,
      });
    });
    const open = page.getByTestId('local-notification-open-btn');
    await expect(open).toBeVisible();
    const start = Date.now();
    await open.click();
    await expect(page.getByTestId('acp-timeline')).toContainText('Second task loaded');
    const switchMs = Date.now() - start;
    const session = await page.context().newCDPSession(page);
    await session.send('HeapProfiler.collectGarbage');
    const heap = (await session.send('Runtime.getHeapUsage')).usedSize;
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    console.log('COMPANION-PERF ' + JSON.stringify({ openMs, live, gap, multi, input, scroll, switchMs, heap, overflow, issues }));
    expect(issues).toEqual([]);
    expect(overflow).toBeLessThanOrEqual(1);
  });
}
