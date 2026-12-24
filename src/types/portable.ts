export interface PortableItem {
  key: string;
  kind: string;
  toolId?: string | null;
  label: string;
  status: 'available' | 'new' | 'same' | 'conflict';
  pendingFields: string[];
  localPreview?: string | null;
  incomingPreview?: string;
}

export interface PortableApplyTarget { profileId: string; projectId: string | null }
export interface PortableProjectLink { projectId: string; path: string }
export interface PortableImportReport { imported: number; targets: { label: string; status: 'linked' | 'applied' | 'failed' | 'blocked'; detail: string | null }[] }

export interface RestoreBlocker {
  key: string;
  label: string;
  action: string;
  detail: string;
  code?: string;
  missingPath?: string;
  selectedPath?: string;
}

export interface PortablePreview {
  previewId: string;
  items: PortableItem[];
  pendingProjects: number;
}

export interface WebdavSetup {
  endpoint: string;
  username: string;
  authPassword: string;
  encryptionPassword: string;
  previousEncryptionPassword: string;
  confirmedSpaceId?: string;
  enabled: boolean;
}

export interface SyncConflict {
  key: string;
  localKey?: string | null;
  label: string;
  localPresent: boolean;
  localDigest: string;
  remoteVersions: number;
  remoteDeleted: boolean;
  versions: { id: string; digest: string; deleted: boolean }[];
}

export interface SyncTransfer {
  direction: string;
  key: string;
  label: string;
  kind: string;
  deleted: boolean;
}

export interface SyncReceipt {
  at: number;
  compared: number;
  uploaded: number;
  downloaded: number;
  transfers: SyncTransfer[];
}

export interface SyncProgress {
  phase: string;
  detail: string;
  done: number;
  total: number;
  key: string;
  direction: string;
  kind: string;
  deleted: boolean;
}

export interface SyncLocalOnlyItem { key: string; label: string; kind: string; reason: string }

export interface SyncStatus {
  localOnly?: SyncLocalOnlyItem[];
  configured: boolean;
  enabled: boolean;
  endpoint: string | null;
  lastSuccess: number | null;
  lastError: string | null;
  retryAfter: number | null;
  uploaded: number;
  downloaded: number;
  pendingChanges: number;
  conflicts: SyncConflict[];
  blockers?: RestoreBlocker[];
  transfers?: SyncTransfer[];
  compared?: number;
  receipt?: SyncReceipt | null;
}

export interface ConflictPreview {
  key: string;
  localSummary: string;
  localContent: string;
  versions: { id: string; summary: string; content: string; deleted: boolean; at?: number }[];
}
