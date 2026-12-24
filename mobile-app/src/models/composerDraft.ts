import type { AcpSessionSnapshot } from '../types/companion';
import { clearSessionDraft, loadSessionDraft, saveSessionDraft } from './companionModels.ts';

type DraftImage = { id: string; name: string; mimeType: string; dataBase64: string; size: number };
type DraftFile = { id: string; name: string; path: string };
type Submission = {
  text: string;
  fromQueuePanel: boolean;
  reviewOnly?: boolean;
  attachmentIds: string[];
  seq: number;
  previous: string[];
};
type Draft = {
  text: string;
  queueText: string;
  images: DraftImage[];
  files: DraftFile[];
  missing: string[];
  submission?: Submission;
  sending?: boolean;
};

// An equal message can be a temporary echo or a send from another device.
// Use matches only to prevent replay, never as proof of delivery.
function matchingIds(snapshot: AcpSessionSnapshot, text: string) {
  const ids: string[] = [];
  for (const item of snapshot.queue?.items ?? []) {
    if (item.text.trim() === text) ids.push('queue:' + item.id);
  }
  for (const item of snapshot.timeline) {
    if (item.kind === 'message' && item.role === 'user' && !item.subagent && item.text.trim() === text) {
      ids.push('message:' + item.id);
    }
  }
  return ids;
}

export function deliveryCandidates(submission: Submission, snapshot: AcpSessionSnapshot) {
  return matchingIds(snapshot, submission.text.trim()).filter(id => !submission.previous.includes(id));
}

export function checkSubmission(submission: Submission, snapshot: AcpSessionSnapshot) {
  if (snapshot.seq < submission.seq) return 'stale';
  const [match] = deliveryCandidates(submission, snapshot);
  return match ? match.startsWith('queue:') ? 'queued' : 'message' : 'absent';
}

export function sendRejected(code: string) {
  return code.startsWith('forbidden_') || [
    'invalid_request', 'not_found', 'conflict', 'unsupported_capability', 'unauthenticated',
    'session_ended', 'service_disabled', 'no_active_host',
  ].includes(code);
}

const stores = new Map<string, ReturnType<typeof createComposerDraft>>();

export function composerDraft(host: string, session: string) {
  const key = JSON.stringify([host, session]);
  let store = stores.get(key);
  if (!store) {
    store = createComposerDraft(host, session);
    stores.set(key, store);
  }
  return store;
}

// Keep image bytes and file paths in memory across session remounts. Persist
// only opaque attachment IDs so a process restart cannot send a partial draft.
function createComposerDraft(host: string, session: string) {
  const key = 'cliora.mobile.draftState.' + JSON.stringify([host, session]);
  const listeners = new Set<() => void>();
  const empty: Draft = { text: '', queueText: '', images: [], files: [], missing: [] };
  let draft: Draft = { ...empty, text: loadSessionDraft(host, session) };
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const { missing, submission, queueText } = JSON.parse(raw);
      if (!Array.isArray(missing) || (submission && (
        typeof submission.text !== 'string' || !Number.isFinite(submission.seq) ||
        !Array.isArray(submission.attachmentIds) || !Array.isArray(submission.previous)
      ))) throw new Error('Invalid draft metadata');
      draft = { ...draft, missing, submission, queueText: typeof queueText === 'string' ? queueText : '' };
    }
  } catch {
    if (draft.text) draft.missing = ['unavailable'];
  }

  function update(patch: Partial<Draft>) {
    draft = { ...draft, ...patch };
    const { text, images, files, submission, queueText } = draft;
    const missing = [...draft.missing, ...images.map(i => i.id), ...files.map(f => f.id)];
    try {
      if (missing.length || submission || queueText) localStorage.setItem(key, JSON.stringify({ missing, submission, queueText }));
      else localStorage.removeItem(key);
      saveSessionDraft(host, session, text);
    } catch {
      // Keep the complete working copy in memory. Never leave just the text on disk.
      clearSessionDraft(host, session);
    }
    listeners.forEach(listener => listener());
  }

  function setter<K extends 'text' | 'queueText' | 'images' | 'files'>(field: K) {
    return (next: Draft[K] | ((current: Draft[K]) => Draft[K])) =>
      update({ [field]: typeof next === 'function' ? next(draft[field]) : next });
  }

  return {
    read: () => draft,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setDraftText: setter('text'),
    setQueueText: setter('queueText'),
    setDraftImages: setter('images'),
    setDraftFiles: setter('files'),
    failRead(id: string) {
      if (draft.images.some(img => img.id === id)) {
        update({ images: draft.images.filter(img => img.id !== id), missing: [...draft.missing, id] });
      }
    },
    discardMissing: () => update({ missing: [] }),
    clear: () => update({ ...empty, sending: false, submission: undefined }),
    begin(snapshot: AcpSessionSnapshot, fromQueuePanel = false, directReview?: string) {
      if (draft.submission || (!fromQueuePanel && !directReview &&
        (draft.missing.length || draft.images.some(item => !item.dataBase64)))) return;
      const text = directReview ?? (fromQueuePanel ? draft.queueText : draft.text);
      const submission: Submission = {
        text, fromQueuePanel,
        ...(directReview && { reviewOnly: true }),
        attachmentIds: fromQueuePanel || directReview ? [] : [...draft.images, ...draft.files].map(i => i.id),
        seq: snapshot.seq,
        previous: matchingIds(snapshot, text.trim()),
      };
      update({ submission, sending: true });
      return submission;
    },
    finish(submission: Submission, result: 'consume' | 'unknown' | 'release') {
      if (draft.submission !== submission) return;
      if (result === 'unknown') return update({ sending: false });
      const field = submission.fromQueuePanel ? 'queueText' : 'text';
      const keep = (id: string) => !submission.attachmentIds.includes(id);
      update({
        sending: false, submission: undefined,
        ...(result === 'consume' && !submission.reviewOnly && {
          [field]: draft[field] === submission.text ? '' : draft[field],
          images: draft.images.filter(i => keep(i.id)),
          files: draft.files.filter(f => keep(f.id)),
          missing: draft.missing.filter(keep),
        }),
      });
    },
  };
}
