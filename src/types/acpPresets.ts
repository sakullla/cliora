import type {
  AcpInitialSetting,
  AcpMcpServer,
  AcpProtocolPreference,
  AcpSystemPrompt,
  AcpSystemPromptMode,
} from './acp';

export type {
  AcpInitialSetting,
  AcpMcpServer,
  AcpProtocolPreference,
  AcpSystemPrompt,
  AcpSystemPromptMode,
};

/**
 * Persistent ACP launch preset shared across SQLite, portable sync and Tauri IPC.
 * Mirrors `crate::acp_presets::AcpLaunchPreset` (camelCase).
 * Sensitive MCP credentials (`environment`, `headers`) are never stored or returned.
 */
export interface AcpLaunchPreset {
  id: string;
  name: string;
  protocol: AcpProtocolPreference;
  additionalDirectories: string[];
  systemPrompt: AcpSystemPrompt | null;
  mcpServers: AcpMcpServer[];
  endpointId: string | null;
  /** Mode, model and thought level chosen before launch. Absent on a preset saved before the field existed: read as empty. */
  initialSettings?: AcpInitialSetting[];
  /** Unix epoch timestamp in milliseconds. */
  updatedAt: number;
}

/**
 * Save payload for `save_acp_launch_preset`.
 * Omit `id` (or pass empty/null) to create a new preset; pass an existing `id` to update it.
 */
export interface AcpLaunchPresetDraft {
  id?: string | null;
  name: string;
  protocol: AcpProtocolPreference;
  additionalDirectories: string[];
  systemPrompt: AcpSystemPrompt | null;
  mcpServers: AcpMcpServer[];
  endpointId: string | null;
  /** Mode, model and thought level; omitted or empty saves none. */
  initialSettings?: AcpInitialSetting[];
}
