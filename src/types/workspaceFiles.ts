export type WorkspaceEntryKind = 'dir' | 'file';

export type WorkspaceTreeEntry = {
  name: string;
  path: string;
  kind: WorkspaceEntryKind;
  sizeBytes?: number | null;
  hasChildren?: boolean | null;
};

export type WorkspaceTreeListing = {
  root: string;
  relativePath: string;
  entries: WorkspaceTreeEntry[];
  truncated: boolean;
  showHidden: boolean;
};

export type WorkspaceFileStatus = 'ok' | 'binary' | 'tooLarge';

export type WorkspaceFileContent = {
  path: string;
  status: WorkspaceFileStatus;
  content?: string | null;
  sizeBytes: number;
  totalLines?: number | null;
  startLine?: number | null;
  endLine?: number | null;
  truncated: boolean;
  language?: string | null;
  reason?: string | null;
};
