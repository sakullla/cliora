/**
 * Local-only SQLite persistence contracts for Compare groups and workbench
 * session organization / fork lineage / cross-CLI handoff metadata (R2 / R3).
 */

export type WorkbenchCompareGroupRecord = {
  id: string;
  title: string;
  repositoryRoot: string;
  adoptedCandidateId: string | null;
  data: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
};

export type WorkbenchSessionMetaRecord = {
  sessionId: string;
  starred: boolean;
  pinned: boolean;
  sortOrder: number | null;
  archived: boolean;
  customName: string | null;
  parentSessionId: string | null;
  forkAnchorId: string | null;
  handoffSourceId: string | null;
  meta: Record<string, unknown>;
  updatedAt: number;
};

/**
 * Partial patch sent to `upsert_workbench_session_meta`.
 * - Omitted key (`undefined`): keeps existing column value.
 * - Explicit `null`: clears nullable column value.
 */
export type WorkbenchSessionMetaPatch = {
  sessionId: string;
  starred?: boolean;
  pinned?: boolean;
  sortOrder?: number | null;
  archived?: boolean;
  customName?: string | null;
  parentSessionId?: string | null;
  forkAnchorId?: string | null;
  handoffSourceId?: string | null;
  meta?: Record<string, unknown>;
};

export type WorkbenchLegacyMetaMigration = {
  compareGroups: WorkbenchCompareGroupRecord[];
  sessionMeta: WorkbenchSessionMetaRecord[];
};

export type WorkbenchMetaMigrationResult = {
  importedCompareGroups: number;
  importedSessionMeta: number;
  alreadyMigrated: boolean;
};

export type WorkbenchMetaSnapshot = WorkbenchLegacyMetaMigration & { legacyMigrated: boolean };

export type WorkbenchEdit =
  | { kind: 'patch'; meta: WorkbenchSessionMetaPatch }
  | { kind: 'restore'; restored: Record<string, string> }
  | { kind: 'saveGroup'; group: WorkbenchCompareGroupRecord }
  | { kind: 'deleteGroup'; id: string };
