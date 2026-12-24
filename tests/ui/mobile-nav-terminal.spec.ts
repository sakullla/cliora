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
  hasTouch: true,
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
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mobile nav server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function installNavBridge(page: Page) {
  await page.addInitScript(() => {
    const win = window as unknown as Record<string, any>;
    const hostA = {
      hostId: 'host-studio',
      hostName: 'Studio-Linux',
      hostPubkeyB64: 'PUB',
      hostFingerprint: 'A1B2-C3D4',
      permission: 'control',
      allowPersistentRules: false,
      endpoints: [{ kind: 'lan', url: 'ws://192.168.1.20:37219/ws', priority: 0 }],
      relayRoomId: null,
      hasRelayToken: false,
      pairedAt: 1765500000,
      lastConnectedAt: 1765600000,
      lastTransport: 'lan',
      enabled: true,
    };
    const connStatus = {
      hostId: hostA.hostId,
      hostName: hostA.hostName,
      state: 'connected',
      activeTransport: 'lan',
      activeEndpoint: 'ws://192.168.1.20:37219/ws',
      permission: 'control',
      allowPersistentRules: false,
      sessionBindingId: 'bind-1',
      reason: null,
      attemptCount: 0,
      lastConnectedAt: 1765600000,
      routeAttempts: [],
    };
    const acpSession = {
      id: 'acp-main',
      toolId: 'claude',
      projectId: 'proj-cliora',
      directory: '/srv/project/cliora',
      mode: 'normal',
      interaction: 'acp',
      state: 'ready',
      nativeSessionId: 'native-1',
      resume: 'none',
      authError: null,
      timeline: [
        {
          kind: 'message',
          id: 'u1',
          role: 'user',
          text: 'Hello',
          truncated: false,
          turnId: 't1',
          subagent: null,
        },
        {
          kind: 'message',
          id: 'a1',
          role: 'agent',
          text: 'Hi! Ready to help.',
          truncated: false,
          turnId: 't1',
          subagent: null,
        },
      ],
      plan: [],
      plans: [],
      pending: [],
      grants: [],
      terminals: [],
      omittedTerminalIds: [],
      queue: { items: [], paused: false, error: '' },
      suggestions: [],
      autoApprove: false,
      autoApproveToggle: true,
      commands: [],
      config: { modes: null, options: [], models: null },
      info: { title: 'Navigation Session', updatedAt: '2026-12-23T00:00:00Z', usage: null },
      agent: {
        protocolVersion: 1,
        agentInfo: { name: 'claude', title: 'Claude Code', version: '1.0' },
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        sessionCapabilities: { list: true, resume: true, delete: false, close: true, fork: true },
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
        state: 'idle',
        stopReason: null,
        insertion: { state: 'none', messageId: null, idempotencyKey: null },
      },
      background: { known: false, items: [] },
      media: [],
      diagnostics: [],
      lastTurnReason: '',
      endReason: '',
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
      seq: 2,
    };

    win.__CLIORA_MOBILE_BRIDGE__ = {
      subscribe: () => () => {},
      subscribeLocalNotifications: () => () => {},
      subscribeLocalNotificationActions: () => () => {},
      invoke: async (cmd: string, args: Record<string, any> = {}) => {
        switch (cmd) {
          case 'mobile_get_device_identity':
            return { deviceId: 'd1', devicePubkeyB64: 'P', fingerprint: '11-22', deviceName: 'Pixel', platform: 'android' };
          case 'mobile_native_capabilities':
            return { platform: 'android', nativeNotifications: true, cameraQrScanner: false, photoPicker: true };
          case 'mobile_list_hosts':
            return { activeHostId: hostA.hostId, hosts: [hostA] };
          case 'mobile_get_connection_status':
            return connStatus;
          case 'mobile_get_all_connection_statuses':
            return { [hostA.hostId]: connStatus };
          case 'mobile_send_rpc': {
            const method = args.request?.method;
            if (method === 'workbench_summary') {
              return {
                kind: 'workbench_summary',
                payload: {
                  host_id: hostA.hostId,
                  host_name: hostA.hostName,
                  generated_at: 1765600000,
                  attention: [],
                  secret_notices: [],
                  acp_sessions: [
                    {
                      id: acpSession.id,
                      tool_id: acpSession.toolId,
                      project_id: acpSession.projectId,
                      directory: acpSession.directory,
                      state: acpSession.state,
                      title: acpSession.info.title,
                      custom_title: null,
                      archived: false,
                      pending_count: 0,
                      timeline_count: 2,
                      last_message_preview: null,
                      seq: 2,
                      updated_at: 1765600000,
                      has_ssh_owner: false,
                      end_reason: '',
                      permission_profile: 'manual',
                      permission_profile_locked: false,
                    },
                  ],
                  pty_sessions: [],
                  pty_grids: [],
                  unattached_remote_sessions: [],
                },
              };
            }
            if (method === 'acp_get_snapshot') {
              return { kind: 'acp_snapshot', payload: { session: structuredClone(acpSession) } };
            }
            if (method === 'acp_get_worktree_diff') {
              return {
                kind: 'acp_worktree_diff',
                payload: {
                  diff: {
                    available: true,
                    reason: null,
                    branch: 'main',
                    files: [
                      {
                        path: 'src/app.ts',
                        oldPath: null,
                        status: 'modify',
                        staged: false,
                        unstaged: true,
                        additions: 2,
                        deletions: 1,
                      },
                    ],
                  },
                },
              };
            }
            if (method === 'acp_get_worktree_file_diff') {
              return {
                kind: 'acp_worktree_file_diff',
                payload: {
                  diff: {
                    path: 'src/app.ts',
                    oldText: 'const a = 1;\n',
                    newText: 'const a = 2;\nconst b = 3;\n',
                    isBinary: false,
                    truncated: false,
                  },
                  review_diff: null,
                },
              };
            }
            return { kind: 'action_ack', payload: { settled: true, already_settled: false } };
          }
          default:
            return null;
        }
      },
    };
  });
}

async function dispatchEdgeSwipeBack(page: Page) {
  await page.evaluate(() => {
    const mkTouch = (x: number, y: number) =>
      new Touch({
        identifier: 1,
        target: document.body,
        clientX: x,
        clientY: y,
        pageX: x,
        pageY: y,
        screenX: x,
        screenY: y,
      });
    const t0 = mkTouch(8, 300);
    window.dispatchEvent(new TouchEvent('touchstart', { touches: [t0], targetTouches: [t0], changedTouches: [t0], bubbles: true, cancelable: true }));
    const t1 = mkTouch(40, 302);
    window.dispatchEvent(new TouchEvent('touchmove', { touches: [t1], targetTouches: [t1], changedTouches: [t1], bubbles: true, cancelable: true }));
    const t2 = mkTouch(140, 304);
    window.dispatchEvent(new TouchEvent('touchmove', { touches: [t2], targetTouches: [t2], changedTouches: [t2], bubbles: true, cancelable: true }));
    window.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t2], bubbles: true, cancelable: true }));
  });
}

test('Layered back navigation steps Diff -> Changes List -> Chat -> Home and dismisses sheets first', async ({
  page,
}) => {
  await installNavBridge(page);
  await page.goto(baseUrl);

  // Open Chat
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();

  // Open Session Menu sheet -> Back closes sheet only, keeping Chat open
  await page.getByTestId('chat-menu-btn').click();
  await expect(page.getByTestId('session-menu-sheet')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('session-menu-sheet')).toBeHidden();
  await expect(page.getByTestId('chat-screen')).toBeVisible();

  // Open Changes Files -> Open File Diff -> Back steps Diff -> Files -> Chat -> Home
  await page.getByTestId('chat-changes-btn').click();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();
  await page.getByTestId('changes-file-src/app.ts').click();
  await expect(page.getByTestId('changes-diff-view')).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('changes-files-view')).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('chat-screen')).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('home-screen')).toBeVisible();
});

test('Left-edge swipe-back gesture navigates back from Chat and Settings cleanly', async ({
  page,
}) => {
  await installNavBridge(page);
  await page.goto(baseUrl);

  // Chat -> edge swipe -> Home
  await page.getByTestId('conversation-row-acp-main').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  await dispatchEdgeSwipeBack(page);
  await expect(page.getByTestId('home-screen')).toBeVisible();

  // Settings -> edge swipe -> Home
  await page.getByTestId('home-settings-btn').click();
  await expect(page.getByTestId('settings-screen')).toBeVisible();
  await dispatchEdgeSwipeBack(page);
  await expect(page.getByTestId('home-screen')).toBeVisible();
});
