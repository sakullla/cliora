import { invoke, isTauri } from '@tauri-apps/api/core';
import { normalizeAcpInitialSettings, type AcpMcpServer, type AcpMcpTransport, type AcpProtocolPreference, type AcpSystemPrompt } from '../types/acp.ts';
import type { AcpLaunchPreset, AcpLaunchPresetDraft } from '../types/acpPresets';

export const ACP_LAUNCH_PRESETS_STORAGE_KEY = 'cliora:acp-launch-presets';

const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 200;
const MAX_ADDITIONAL_DIRECTORIES = 16;
const MAX_PATH_CHARS = 4_096;
const MAX_SYSTEM_PROMPT_CHARS = 20_000;
const MAX_MCP_SERVERS = 32;
const MAX_MCP_ARGS = 128;
const MAX_URL_CHARS = 4_096;

interface ClioraNativeMock {
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T> | T;
  listAcpLaunchPresets?: () => Promise<AcpLaunchPreset[]> | AcpLaunchPreset[];
  saveAcpLaunchPreset?: (draft: AcpLaunchPresetDraft) => Promise<AcpLaunchPreset> | AcpLaunchPreset;
  deleteAcpLaunchPreset?: (id: string) => Promise<void> | void;
  list_acp_launch_presets?: () => Promise<AcpLaunchPreset[]> | AcpLaunchPreset[];
  save_acp_launch_preset?: (draft: AcpLaunchPresetDraft) => Promise<AcpLaunchPreset> | AcpLaunchPreset;
  delete_acp_launch_preset?: (id: string) => Promise<void> | void;
}

type MockWindow = Window & {
  __CLIORA_NATIVE_MOCK__?: ClioraNativeMock;
};

function getNativeMock(): ClioraNativeMock | null {
  if (typeof window === 'undefined') return null;
  const mock = (window as MockWindow).__CLIORA_NATIVE_MOCK__;
  return mock && typeof mock === 'object' ? mock : null;
}

function nativeAvailable(): boolean {
  return typeof window !== 'undefined' && isTauri();
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function normalizeProtocol(value: unknown): AcpProtocolPreference {
  return value === 'auto' ? 'auto' : 'v1';
}

function normalizeTransport(value: unknown): AcpMcpTransport {
  if (value === 'http' || value === 'sse') return value;
  return 'stdio';
}

function sanitizeMcpServers(servers: readonly AcpMcpServer[] | undefined): AcpMcpServer[] {
  const list = Array.isArray(servers) ? servers : [];
  if (list.length > MAX_MCP_SERVERS) {
    throw new Error(`MCP 服务最多 ${MAX_MCP_SERVERS} 个`);
  }
  const seen = new Set<string>();
  const clean: AcpMcpServer[] = [];
  for (const server of list) {
    const name = typeof server.name === 'string' ? server.name.trim() : '';
    if (!name) {
      throw new Error('MCP 服务名称不能为空');
    }
    if ([...name].length > MAX_NAME_CHARS || hasControlChars(name)) {
      throw new Error('MCP 服务名称无效或过长');
    }
    if (seen.has(name)) {
      throw new Error(`MCP 服务名称重复：${name}`);
    }
    seen.add(name);

    const transport = normalizeTransport(server.transport);
    if (transport === 'stdio') {
      const command = typeof server.command === 'string' ? server.command.trim() : '';
      if (!command) {
        throw new Error(`stdio MCP 服务「${name}」需要可执行命令`);
      }
      if ([...command].length > MAX_PATH_CHARS || hasControlChars(command)) {
        throw new Error(`stdio MCP 服务「${name}」命令格式无效`);
      }
      const rawArgs = Array.isArray(server.args) ? server.args : [];
      if (rawArgs.length > MAX_MCP_ARGS) {
        throw new Error(`MCP 服务「${name}」参数过多（最多 ${MAX_MCP_ARGS} 个）`);
      }
      const args: string[] = [];
      for (const arg of rawArgs) {
        if (typeof arg !== 'string' || [...arg].length > MAX_PATH_CHARS || hasControlChars(arg)) {
          throw new Error(`MCP 服务「${name}」参数包含无效字符或过长`);
        }
        args.push(arg);
      }
      // Deliberately omit `environment` and `headers` so secrets are never persisted.
      clean.push({
        name,
        transport: 'stdio',
        command,
        ...(args.length > 0 ? { args } : {}),
      });
    } else {
      const url = typeof server.url === 'string' ? server.url.trim() : '';
      const kind = transport === 'http' ? 'HTTP' : 'SSE';
      if (!url || [...url].length > MAX_URL_CHARS || hasControlChars(url) || /\s/.test(url)) {
        throw new Error(`${kind} MCP 服务地址无效`);
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`${kind} MCP 服务需要有效的 http 或 https 地址`);
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        throw new Error(`${kind} MCP 服务需要 http 或 https 地址`);
      }
      if (parsed.username || parsed.password) {
        throw new Error('MCP 服务地址不能包含内嵌凭据');
      }
      clean.push({
        name,
        transport,
        url,
      });
    }
  }
  return clean;
}

function sanitizeDirectories(directories: readonly string[] | undefined): string[] {
  const list = Array.isArray(directories) ? directories : [];
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if ([...trimmed].length > MAX_PATH_CHARS || hasControlChars(trimmed)) {
      throw new Error('附加目录路径包含无效字符或过长');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      clean.push(trimmed);
    }
  }
  if (clean.length > MAX_ADDITIONAL_DIRECTORIES) {
    throw new Error(`附加目录最多 ${MAX_ADDITIONAL_DIRECTORIES} 个`);
  }
  return clean;
}

function sanitizeSystemPrompt(prompt: AcpSystemPrompt | null | undefined): AcpSystemPrompt | null {
  if (!prompt) return null;
  const text = typeof prompt.text === 'string' ? prompt.text : '';
  if (text.includes('\0')) {
    throw new Error('系统提示词不能包含空字节');
  }
  if ([...text].length > MAX_SYSTEM_PROMPT_CHARS) {
    throw new Error(`系统提示词过长（最多 ${MAX_SYSTEM_PROMPT_CHARS} 字符）`);
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  return {
    mode: prompt.mode === 'override' ? 'override' : 'append',
    text: trimmed,
  };
}

function sanitizeEndpointId(endpointId: string | null | undefined): string | null {
  if (typeof endpointId !== 'string') return null;
  const trimmed = endpointId.trim();
  if (!trimmed) return null;
  if ([...trimmed].length > MAX_ID_CHARS || hasControlChars(trimmed)) {
    throw new Error('Endpoint ID 格式无效');
  }
  return trimmed;
}

function generatePresetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `acp-preset-${crypto.randomUUID()}`;
  }
  return `acp-preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeDraftToPreset(draft: AcpLaunchPresetDraft): AcpLaunchPreset {
  const rawId = typeof draft.id === 'string' ? draft.id.trim() : '';
  if (rawId && ([...rawId].length > MAX_ID_CHARS || hasControlChars(rawId))) {
    throw new Error('预设 ID 格式无效');
  }
  const name = typeof draft.name === 'string' ? draft.name.trim() : '';
  if (!name) {
    throw new Error('预设名称不能为空');
  }
  if ([...name].length > MAX_NAME_CHARS) {
    throw new Error(`预设名称过长（最多 ${MAX_NAME_CHARS} 字符）`);
  }
  if (hasControlChars(name)) {
    throw new Error('预设名称不能包含控制字符');
  }
  return {
    id: rawId || generatePresetId(),
    name,
    protocol: normalizeProtocol(draft.protocol),
    additionalDirectories: sanitizeDirectories(draft.additionalDirectories),
    systemPrompt: sanitizeSystemPrompt(draft.systemPrompt),
    mcpServers: sanitizeMcpServers(draft.mcpServers),
    endpointId: sanitizeEndpointId(draft.endpointId),
    initialSettings: normalizeAcpInitialSettings(draft.initialSettings),
    updatedAt: Date.now(),
  };
}

function sortPresets(presets: AcpLaunchPreset[]): AcpLaunchPreset[] {
  return [...presets].sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

function readLocalPresets(): AcpLaunchPreset[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(ACP_LAUNCH_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const presets: AcpLaunchPreset[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Partial<AcpLaunchPreset>;
      if (typeof candidate.id !== 'string' || !candidate.id.trim()) continue;
      if (typeof candidate.name !== 'string' || !candidate.name.trim()) continue;
      try {
        const sanitized = sanitizeDraftToPreset({
          id: candidate.id,
          name: candidate.name,
          protocol: normalizeProtocol(candidate.protocol),
          additionalDirectories: Array.isArray(candidate.additionalDirectories)
            ? candidate.additionalDirectories
            : [],
          systemPrompt: candidate.systemPrompt ?? null,
          mcpServers: Array.isArray(candidate.mcpServers) ? candidate.mcpServers : [],
          endpointId: candidate.endpointId ?? null,
          initialSettings: normalizeAcpInitialSettings(candidate.initialSettings),
        });
        sanitized.updatedAt =
          typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) && candidate.updatedAt >= 0
            ? Math.trunc(candidate.updatedAt)
            : 0;
        presets.push(sanitized);
      } catch {
        // Ignore corrupt individual entries rather than dropping the entire list.
      }
    }
    return sortPresets(presets);
  } catch {
    return [];
  }
}

function writeLocalPresets(presets: AcpLaunchPreset[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  window.localStorage.setItem(
    ACP_LAUNCH_PRESETS_STORAGE_KEY,
    JSON.stringify(sortPresets(presets)),
  );
}

/**
 * List all saved ACP launch presets ordered by most recently updated first.
 */
export async function listAcpLaunchPresets(): Promise<AcpLaunchPreset[]> {
  const mock = getNativeMock();
  if (mock) {
    if (typeof mock.listAcpLaunchPresets === 'function') {
      return await mock.listAcpLaunchPresets();
    }
    if (typeof mock.list_acp_launch_presets === 'function') {
      return await mock.list_acp_launch_presets();
    }
    if (typeof mock.invoke === 'function') {
      const result = await mock.invoke<AcpLaunchPreset[] | null | undefined>('list_acp_launch_presets');
      if (Array.isArray(result)) return result;
      return [];
    }
  }
  if (nativeAvailable()) {
    const result = await invoke<AcpLaunchPreset[] | null | undefined>('list_acp_launch_presets');
    return Array.isArray(result) ? result : [];
  }
  return readLocalPresets();
}

/**
 * Create or update an ACP launch preset.
 * Runtime MCP credentials (`environment`, `headers`) are stripped before storage.
 */
export async function saveAcpLaunchPreset(draft: AcpLaunchPresetDraft): Promise<AcpLaunchPreset> {
  const mock = getNativeMock();
  if (mock) {
    if (typeof mock.saveAcpLaunchPreset === 'function') {
      return await mock.saveAcpLaunchPreset(draft);
    }
    if (typeof mock.save_acp_launch_preset === 'function') {
      return await mock.save_acp_launch_preset(draft);
    }
    if (typeof mock.invoke === 'function') {
      return await mock.invoke<AcpLaunchPreset>('save_acp_launch_preset', { draft });
    }
  }
  if (nativeAvailable()) {
    return await invoke<AcpLaunchPreset>('save_acp_launch_preset', { draft });
  }
  const preset = sanitizeDraftToPreset(draft);
  const existing = readLocalPresets().filter((item) => item.id !== preset.id);
  existing.push(preset);
  writeLocalPresets(existing);
  return preset;
}

/**
 * Delete an ACP launch preset by id.
 */
export async function deleteAcpLaunchPreset(id: string): Promise<void> {
  const mock = getNativeMock();
  if (mock) {
    if (typeof mock.deleteAcpLaunchPreset === 'function') {
      await mock.deleteAcpLaunchPreset(id);
      return;
    }
    if (typeof mock.delete_acp_launch_preset === 'function') {
      await mock.delete_acp_launch_preset(id);
      return;
    }
    if (typeof mock.invoke === 'function') {
      await mock.invoke<void>('delete_acp_launch_preset', { id });
      return;
    }
  }
  if (nativeAvailable()) {
    await invoke<void>('delete_acp_launch_preset', { id });
    return;
  }
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed) {
    throw new Error('预设 ID 不能为空');
  }
  const existing = readLocalPresets();
  const next = existing.filter((item) => item.id !== trimmed);
  if (next.length === existing.length) {
    throw new Error('预设不存在，可能已被删除');
  }
  writeLocalPresets(next);
}

export const acpPresetsApi = {
  list: listAcpLaunchPresets,
  save: saveAcpLaunchPreset,
  delete: deleteAcpLaunchPreset,
};
