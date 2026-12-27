#!/usr/bin/env node
/**
 * R17 ACP Dialect Offline Contract & Opt-In Live Acceptance Harness.
 *
 * Offline mode (default): deterministic, zero CLI / model / network cost.
 * Live mode (`--live`): strictly opt-in via CLIORA_LIVE_ACP_TESTS=1 and
 * CLIORA_LIVE_ACP_PLAN=/abs/path/plan.json.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const DIALECT_TARGETS = [
  {
    toolId: 'open_code',
    adapterDir: 'src-tauri/src/adapters/opencode',
    fixture: 'tests/fixtures/acp/opencode-v1-v2.json',
    expectedStatus: 'unverified',
  },
  {
    toolId: 'cursor',
    adapterDir: 'src-tauri/src/adapters/cursor',
    fixture: 'tests/fixtures/acp/cursor-v1-v2.json',
    expectedStatus: 'unverified',
  },
  {
    toolId: 'kimi_code',
    adapterDir: 'src-tauri/src/adapters/kimi_code',
    fixture: 'tests/fixtures/acp/kimi-code-v1-v2.json',
    expectedStatus: 'unverified',
  },
  {
    toolId: 'cline',
    adapterDir: 'src-tauri/src/adapters/cline',
    fixture: 'tests/fixtures/acp/cline-v1-v2.json',
    expectedStatus: 'unverified',
  },
];

const FORBIDDEN_SHARED_CLI_DISPATCH = [
  /tool_id\s*==\s*"(open_code|opencode|cursor|kimi_code|cline|claude|claude_code|codex|antigravity)"/,
  /match\s+.*tool_id\s*\{[\s\S]{0,200}"(open_code|cursor|kimi_code|cline|claude|codex)"/,
];

function collectRsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectRsFiles(full));
    else if (entry.name.endsWith('.rs')) out.push(full);
  }
  return out;
}

function stripCfgTests(source) {
  const idx = source.indexOf('#[cfg(test)]');
  return idx >= 0 ? source.slice(0, idx) : source;
}

function runOfflineChecks() {
  const checks = [];
  const docPath = join(ROOT, 'docs/verification/acp-dialect-acceptance.md');
  const docText = existsSync(docPath) ? readFileSync(docPath, 'utf8') : '';

  checks.push({
    name: 'acceptance-doc-exists',
    ok: docText.length > 0,
    detail: docText ? 'docs/verification/acp-dialect-acceptance.md present' : 'missing acceptance doc',
  });

  // 1. Adapter modules, fixtures, and honest unverified alignment.
  for (const target of DIALECT_TARGETS) {
    const acpRs = join(ROOT, target.adapterDir, 'acp.rs');
    const modRs = join(ROOT, target.adapterDir, 'mod.rs');
    const fxPath = join(ROOT, target.fixture);

    const hasAcp = existsSync(acpRs);
    const modSource = existsSync(modRs) ? readFileSync(modRs, 'utf8') : '';
    const hasWiring = modSource.includes('mod acp;')
      && modSource.includes('fn acp_normalize_tool_call')
      && modSource.includes('fn acp_user_question')
      && modSource.includes('fn acp_extract_usage_meta');

    let fixtureOk = false;
    let fixtureReason = 'missing fixture';
    if (existsSync(fxPath)) {
      try {
        const parsed = JSON.parse(readFileSync(fxPath, 'utf8'));
        const hasDrift = Boolean(parsed.schemaDriftToolCall);
        const hasUsage = Boolean(parsed.usageUpdate);
        const rawText = JSON.stringify(parsed);
        const hasLeak = /(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})/.test(rawText);
        fixtureOk = hasDrift && hasUsage && !hasLeak;
        fixtureReason = fixtureOk ? 'valid sanitized fixture with usage & drift cases' : 'fixture missing required cases or failed sanitization';
      } catch (err) {
        fixtureReason = `invalid JSON: ${err.message}`;
      }
    }

    const expectedCall = target.expectedStatus === 'unverified'
      ? 'AcpCapability::unverified('
      : 'AcpCapability::supported(';
    const statusAligned = modSource.includes(expectedCall)
      && docText.includes(`\`${target.toolId}\``)
      && docText.includes(`\`${target.expectedStatus}\``);

    checks.push({
      name: `dialect-${target.toolId}`,
      ok: hasAcp && hasWiring && fixtureOk && statusAligned,
      detail: `acp.rs=${hasAcp} wired=${hasWiring} fixture=(${fixtureReason}) statusAligned=${statusAligned}`,
    });
  }

  // 2. Zero concrete CLI ID dispatch in shared src-tauri/src/acp/ and src-tauri/crates/cliora-acp-core/src/.
  const sharedDirs = [
    join(ROOT, 'src-tauri/src/acp'),
    join(ROOT, 'src-tauri/crates/cliora-acp-core/src'),
  ];
  const violations = [];
  for (const sharedDir of sharedDirs) {
    for (const file of collectRsFiles(sharedDir)) {
      const prodCode = stripCfgTests(readFileSync(file, 'utf8'));
      for (const pattern of FORBIDDEN_SHARED_CLI_DISPATCH) {
        if (pattern.test(prodCode)) {
          violations.push(`${file.slice(ROOT.length + 1)} matched ${pattern}`);
        }
      }
    }
  }
  checks.push({
    name: 'zero-shared-cli-dispatch',
    ok: violations.length === 0,
    detail: violations.length === 0
      ? 'src-tauri/src/acp/ and src-tauri/crates/cliora-acp-core/src/ have zero concrete CLI ID branches'
      : violations.join('; '),
  });

  return checks;
}

async function probeInitialize(target) {
  const timeoutMs = Number(target.timeoutMs) > 0 ? Number(target.timeoutMs) : 15000;
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      resolveProbe({ toolId: target.toolId, ok, detail });
    };

    const child = spawn(target.command, Array.isArray(target.args) ? target.args : [], {
      cwd: target.cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(false, `initialize timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 1 && msg.result) {
            clearTimeout(timer);
            try { child.kill('SIGTERM'); } catch {}
            const ver = msg.result.protocolVersion ?? 'unknown';
            const agent = msg.result.agentInfo?.name || msg.result.info?.name || 'unknown';
            finish(true, `initialize ok (protocolVersion=${ver}, agent=${agent})`);
            return;
          }
          if (msg.id === 1 && msg.error) {
            clearTimeout(timer);
            try { child.kill('SIGTERM'); } catch {}
            finish(false, `initialize error: ${msg.error.message || msg.error.code}`);
            return;
          }
        } catch {}
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish(false, `spawn failed: ${err.message}`);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      finish(false, `exited before initialize reply (code=${code})`);
    });

    const req = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientInfo: { name: 'cliora-live-verify', version: '0.1.0' },
        clientCapabilities: {},
      },
    });
    child.stdin.write(`${req}\n`);
  });
}

async function runLiveChecks() {
  if (process.env.CLIORA_LIVE_ACP_TESTS !== '1') {
    return { exitCode: 3, error: 'Live ACP verification requires CLIORA_LIVE_ACP_TESTS=1' };
  }
  const planPath = process.env.CLIORA_LIVE_ACP_PLAN || '';
  if (!planPath || !isAbsolute(planPath) || !existsSync(planPath)) {
    return { exitCode: 3, error: 'Live ACP verification requires absolute CLIORA_LIVE_ACP_PLAN path' };
  }
  let plan;
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    return { exitCode: 2, error: `Invalid plan JSON: ${err.message}` };
  }
  if (!Array.isArray(plan.targets) || plan.targets.length === 0) {
    return { exitCode: 2, error: 'Plan must include a non-empty targets array' };
  }
  const filter = (process.env.CLIORA_LIVE_ACP_TOOLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const selected = filter.length
    ? plan.targets.filter((t) => filter.includes(t.toolId))
    : plan.targets;
  if (selected.length === 0) {
    return { exitCode: 3, error: 'No plan targets matched CLIORA_LIVE_ACP_TOOLS' };
  }
  const results = [];
  for (const target of selected) {
    results.push(await probeInitialize(target));
  }
  const allOk = results.every((r) => r.ok);
  return { exitCode: allOk ? 0 : 1, results };
}

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const live = args.has('--live');

const offline = runOfflineChecks();
const offlineOk = offline.every((c) => c.ok);

if (!live) {
  if (asJson) {
    console.log(JSON.stringify({ mode: 'offline', ok: offlineOk, checks: offline }, null, 2));
  } else {
    for (const check of offline) {
      console.log(`[${check.ok ? 'PASS' : 'FAIL'}] ${check.name}: ${check.detail}`);
    }
    console.log('[SKIP] live-acp-acceptance (pass --live with CLIORA_LIVE_ACP_TESTS=1)');
  }
  process.exit(offlineOk ? 0 : 1);
}

const liveOutcome = await runLiveChecks();
if (asJson) {
  console.log(JSON.stringify({ mode: 'live', offlineOk, offline, live: liveOutcome }, null, 2));
} else {
  for (const check of offline) {
    console.log(`[${check.ok ? 'PASS' : 'FAIL'}] ${check.name}: ${check.detail}`);
  }
  if (liveOutcome.error) {
    console.error(`[ERROR] ${liveOutcome.error}`);
  } else {
    for (const r of liveOutcome.results || []) {
      console.log(`[${r.ok ? 'PASS' : 'FAIL'}] live-${r.toolId}: ${r.detail}`);
    }
  }
}
process.exit(!offlineOk ? 1 : liveOutcome.exitCode);
