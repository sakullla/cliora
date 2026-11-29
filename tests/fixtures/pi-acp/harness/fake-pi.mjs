#!/usr/bin/env node
// Fake `pi` speaking the RPC subprotocol. It answers the commands the bridge
// needs to create a session and then replays a scripted event list, waiting for
// extension_ui_response frames where the script asks for one.
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const script = JSON.parse(readFileSync(process.env.FAKE_PI_SCRIPT, 'utf8'));
const logPath = process.env.FAKE_PI_LOG;
const pendingResponses = [];
const waiting = [];

function out(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function log(entry) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}

function nextResponse() {
  if (pendingResponses.length) return Promise.resolve(pendingResponses.shift());
  return new Promise((resolve) => waiting.push(resolve));
}

function data(command) {
  switch (command) {
    case 'get_state':
      return {
        model: { provider: 'fake', id: 'fake-model' },
        thinkingLevel: 'off',
        isStreaming: false,
        isCompacting: false,
        steeringMode: 'all',
        followUpMode: 'queue',
        sessionFile: null,
        sessionId: 'fake-session',
        sessionName: null,
        autoCompactionEnabled: false,
        messageCount: 0,
        pendingMessageCount: 0,
      };
    case 'get_available_models':
      return { models: [{ provider: 'fake', id: 'fake-model', name: 'Fake Model' }] };
    case 'get_available_thinking_levels':
      return { levels: ['off'] };
    case 'get_commands':
      return { commands: [] };
    case 'get_session_stats':
      return { sessionId: 'fake-session', totalMessages: 1, tokens: { total: 1 } };
    default:
      return {};
  }
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  log({ direction: 'in', message });
  if (message.type === 'extension_ui_response') {
    const resolve = waiting.shift();
    if (resolve) resolve(message);
    else pendingResponses.push(message);
    return;
  }
  if (message.type === 'prompt') {
    out({ type: 'response', id: message.id, command: 'prompt', success: true, data: {} });
    for (const step of script.events ?? []) {
      if (step.waitResponse) {
        const answer = await nextResponse();
        log({ direction: 'response', message: answer });
        continue;
      }
      out(step.emit);
    }
    out({ type: 'agent_settled', aborted: false });
    return;
  }
  if (message.type === 'abort') {
    out({ type: 'response', id: message.id, command: 'abort', success: true, data: {} });
    return;
  }
  out({ type: 'response', id: message.id, command: message.type, success: true, data: data(message.type) });
});
