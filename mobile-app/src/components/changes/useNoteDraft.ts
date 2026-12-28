import { useRef, useState } from 'react';
import type { AcpDiffComment } from '@cliora/features/sessions/acp/diffCommentsModel';

export type Line = Pick<AcpDiffComment, 'side' | 'line' | 'lineKind' | 'codeExcerpt'>;
/** A new note on a line, or a saved note that is being changed. */
export type NoteTarget = { line: Line } | { id: string };

/** Texts nobody saved yet, by conversation and file. They outlive the page of the file, not the app. */
const unsaved = new Map<string, { target: NoteTarget; text: string; saved: string }>();
const keyOf = (commentKey: string, path: string) => `${commentKey}\n${path}`;

export const hasUnsavedNote = (commentKey: string, path: string) => unsaved.has(keyOf(commentKey, path));

/** The files of a conversation with such a text, also when they are no longer among the changes. */
export const unsavedNotePaths = (commentKey: string) => [...unsaved.keys()]
  .filter((key) => key.startsWith(keyOf(commentKey, ''))).map((key) => key.slice(commentKey.length + 1));

/** The one note of a file that is being written. Leaving the file keeps it; only cancel and save drop it. */
export function useNoteDraft(commentKey: string, path: string) {
  const key = keyOf(commentKey, path);
  const [target, setTarget] = useState<NoteTarget | null>(() => unsaved.get(key)?.target ?? null);
  /** Outlives the editor, which is mounted anew when its line moves. */
  const text = useRef(unsaved.get(key)?.text ?? '');
  const saved = useRef(unsaved.get(key)?.saved ?? '');

  const isDirty = () => Boolean(text.current.trim()) && text.current !== saved.current;
  const keep = (next: NoteTarget | null) => {
    if (next && isDirty()) unsaved.set(key, { target: next, text: text.current, saved: saved.current });
    else unsaved.delete(key);
  };
  /** Takes the text along to another line. */
  const move = (next: NoteTarget | null) => {
    keep(next);
    setTarget(next);
  };
  const start = (next: NoteTarget | null, body = '') => {
    text.current = body;
    saved.current = body;
    move(next);
  };
  return {
    target, text, isDirty, move, start,
    close: () => start(null),
    write: (value: string) => {
      text.current = value;
      keep(target);
    },
  };
}
