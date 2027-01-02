import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from './attention';

export const CLI_IDS = ['codex', 'claude_code', 'grok', 'pi', 'open_code'] as const;
export type CliId = (typeof CLI_IDS)[number];
export type Theme = 'system' | 'light' | 'dark';

export type Preferences = {
  schema_version: number;
  managed_tools: CliId[];
  theme: Theme;
  tool_icons?: Record<string, string>;
  language?: 'zh' | 'en';
  remote_ssh_enabled: boolean;
  /** Agent teams are opt-in. Absent in older stubs and means off. */
  agent_teams_enabled?: boolean;
  /** Automatically recover active agent teams after app restart (opt-in, default false). */
  agent_teams_auto_resume?: boolean;
  /** Absent in older stubs and browser defaults; read through notificationPreferences(). */
  notifications?: NotificationPreferences;
  /** Keep the system from idle sleep while an ACP turn generates (ADR-8). Absent means on. */
  keep_awake_while_generating?: boolean;
  /** Whether first-run onboarding has been completed or dismissed (R5). */
  onboarding_completed?: boolean;
};

export type ToolSummary = {
  id: CliId;
  name: string;
  installation: 'not_checked';
  configuration: 'not_checked';
};

export type Bootstrap = {
  preferences: Preferences;
  tools: ToolSummary[];
};

export type LaunchStage = 'project_directory' | 'configuration' | 'skills' | 'tool' | 'terminal';

export type ApiError = {
  code: string;
  message: string;
  action: string;
  data_directory?: string | null;
  launch_stage?: LaunchStage | null;
};

/** The only catalogue used for browser shell rendering before the native bootstrap arrives. */
export const CLI_NAMES: Record<CliId, string> = {
  codex: 'Codex',
  claude_code: 'Claude Code',
  grok: 'Grok',
  pi: 'Pi',
  open_code: 'OpenCode',
};

export function browserBootstrap(): Bootstrap {
  return {
    preferences: { schema_version: 1, managed_tools: [...CLI_IDS], theme: 'system', tool_icons: {}, remote_ssh_enabled: false, agent_teams_enabled: false, agent_teams_auto_resume: false, notifications: DEFAULT_NOTIFICATION_PREFERENCES, keep_awake_while_generating: true, onboarding_completed: true },
    tools: CLI_IDS.map((id) => ({
      id,
      name: CLI_NAMES[id],
      installation: 'not_checked',
      configuration: 'not_checked',
    })),
  };
}
