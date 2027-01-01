import type { Scope } from '../types/native';

export type SavedMemory = { kind: 'memory'; toolId: string; scope: Scope; projectPath: string | null; id: string; path: string | null };
/** What a flow just stored on this computer, precise enough to open that one entry. */
export type SavedAsset = { kind: 'prompt'; id: string } | { kind: 'skill'; id: string } | SavedMemory;
