import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import { WebIdentityKeyPair, WebPublicIdentity, type WebSessionCipher } from '../../../mobile-app/src/lib/webEngine/crypto';
import { issuePairingTicket, signPairResponse } from '../../../mobile-app/src/lib/webEngine/pairing';
import { WebServerHandshake } from '../../../mobile-app/src/lib/webEngine/handshake';
import { createHarness, type HarnessOptions } from './harness';
import { serveMobileDist } from './server';

export { expect };

const directory = path.dirname(fileURLToPath(import.meta.url));

/** A synthetic v2 ticket rendered by mobile_remote::qr::encode_qr_matrix. No live credentials. */
export const PAIRING_QR = path.resolve(directory, '../../fixtures/mobile-pairing-qr.png');

/** The address of the mobile build under test, set before the first test of a worker. */
export let baseUrl = '';

/** Specs import `test` from here: it serves CLIORA_MOBILE_DIST_DIR (default mobile-app/dist) for the worker. */
export const test = base.extend<{}, { mobileServer: void }>({
  viewport: { width: 390, height: 844 },
  locale: 'zh-CN',
  mobileServer: [async ({}, use) => {
    const server = await serveMobileDist(
      process.env.CLIORA_MOBILE_DIST_DIR || path.resolve(directory, '../../../mobile-app/dist'),
    );
    baseUrl = server.url;
    await use();
    await server.close();
  }, { scope: 'worker', auto: true }],
});

/** Closes a sheet with its close button, which only the keyboard and screen readers can reach. */
export async function closeSheet(page: Page, testId: string) {
  await page.getByTestId(`${testId}-close`).press('Enter');
  await expect(page.getByTestId(testId)).toHaveCount(0);
}

export async function assertNoHorizontalOverflow(page: Page, label: string) {
  const m = await page.evaluate(() => ({
    w: window.innerWidth,
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(m.doc, `doc overflow (${label})`).toBeLessThanOrEqual(m.w);
  expect(m.body, `body overflow (${label})`).toBeLessThanOrEqual(m.w);
}

export async function installBridge(page: Page, options: HarnessOptions = {}) {
  await page.addInitScript(createHarness, options);
}

export async function registerDesktop(page: Page, name: string, updateSummary?: (summary: any) => void) {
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

export async function openPairedPwa(page: Page, updateSummary?: (summary: any) => void) {
  const { hostId, link, desktop } = await registerDesktop(page, 'Studio-Linux', updateSummary);
  await page.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
  await page.goto(link);
  await expect(page.getByTestId('pair-preview-card')).toContainText('Studio-Linux');
  await page.getByTestId('pair-submit-btn').click();
  await expect(page.getByTestId('host-switcher-pill')).toContainText('Studio-Linux');
  await expect(page).toHaveURL(baseUrl + '/');
  return { hostId, desktop };
}

export async function addMac(page: Page, updateSummary: (summary: any) => void) {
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
