/**
 * Frontend contract for the native attention hub. Field names mirror the Rust
 * `serde(rename_all = "camelCase")` structs; nothing here is persisted.
 */

export type AttentionReason = 'approval' | 'answer' | 'failure';

export type AttentionSession = {
  sessionId: string;
  targetId?: string | null;
  toolId: string;
  toolName: string;
  title: string;
  place: string;
  running: boolean;
  reason?: AttentionReason | null;
  sinceMs: number;
};

export type AttentionSnapshot = {
  sessions: AttentionSession[];
};

export type NotificationPreferences = {
  enabled: boolean;
  needsYou: boolean;
  failure: boolean;
  completed: boolean;
  sound: boolean;
  dndEnabled: boolean;
  dndStart: string;
  dndEnd: string;
  shortcutEnabled: boolean;
  shortcut: string;
};

export type NotificationStatus = {
  /** What the desktop plugin reports; desktop builds currently always say granted. */
  permission: 'granted' | 'denied' | 'unknown';
  /** What the platform can actually draw: a number, a dot, or only the tray menu. */
  badge: 'number' | 'dot' | 'menu';
  shortcutRegistered: boolean;
  shortcutError: string | null;
  trayAvailable: boolean;
  lastError: string | null;
};

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  needsYou: true,
  failure: true,
  completed: false,
  sound: true,
  dndEnabled: false,
  dndStart: '22:00',
  dndEnd: '08:00',
  shortcutEnabled: true,
  shortcut: 'CmdOrCtrl+Shift+U',
};

/** Older UI stubs and browser defaults may omit the object; one default keeps them readable. */
export function notificationPreferences(value: Partial<NotificationPreferences> | undefined | null): NotificationPreferences {
  return { ...DEFAULT_NOTIFICATION_PREFERENCES, ...(value ?? {}) };
}
