/**
 * Which turns of a host ended normally, for the "task completed" alert. Mirrors `HostSessions` in
 * `mobile-app/src-tauri/src/notifications.rs`.
 *
 * A desktop sends the events of the open conversation only. Of the others it says that something moved, and the
 * summary read then tells by the reply marker which turn ended. The marker also knows what the events do not: that
 * the user stopped a turn which the agent reports as `end_turn`.
 */

import type { AcpReplyMarker, AcpSessionSummary } from '../../types/companion.ts';

/** Summaries that are read for this are at least so far apart, counted from the last one read for any reason. */
export const COMPLETION_PAUSE_MS = 4000;

type SessionFacts = { nativeId: string | null; name: string };
type SummarySession = Pick<AcpSessionSummary, 'id' | 'title' | 'custom_title' | 'native_id' | 'reply_marker'>;

function endedNormally(known: AcpReplyMarker | undefined, next: AcpReplyMarker, reported: boolean): boolean {
  if (next.outcome !== 'end_turn') return false;
  // Seen for the first time: it may have ended long ago, unless its end was just reported.
  if (!known) return reported;
  if (next.turn_id || known.turn_id) return Boolean(next.turn_id) && next.turn_id !== known.turn_id;
  return known.outcome !== next.outcome || known.message_id !== next.message_id;
}

export class HostSessions {
  private readonly markers = new Map<string, AcpReplyMarker>();
  /** Turns whose events say `end_turn`, until a summary confirms that nobody stopped them. */
  private readonly reported = new Set<string>();
  private readonly facts = new Map<string, SessionFacts>();
  /** Whether the desktop sends markers. Null until it has shown a session or named its features. */
  tellsMarkers: boolean | null = null;

  /** After a new connection the first summary is the start: what ended meanwhile was pushed or shows as unread. */
  restart(): void {
    this.markers.clear();
    this.reported.clear();
  }

  report(sessionId: string): void {
    this.reported.add(sessionId);
  }

  /** The desktop has no summary to ask for: its events are all there is. */
  takeReported(): string[] {
    const ids = [...this.reported];
    this.reported.clear();
    return ids;
  }

  hasReported(): boolean {
    return this.reported.size > 0;
  }

  /** Takes in a summary and names the conversations with a turn that ended normally since the last one. */
  observe(sessions: readonly SummarySession[]): string[] {
    const completed: string[] = [];
    if (sessions.length > 0) this.tellsMarkers = sessions.some((session) => session.reply_marker);
    for (const session of sessions) {
      this.note(session.id, session.native_id, session.custom_title || session.title);
      const reported = this.reported.delete(session.id);
      const marker = session.reply_marker;
      if (marker ? endedNormally(this.markers.get(session.id), marker, reported) : reported) completed.push(session.id);
      if (marker) this.markers.set(session.id, marker);
    }
    const listed = new Set(sessions.map(({ id }) => id));
    for (const known of [this.markers, this.facts]) {
      for (const id of known.keys()) if (!listed.has(id)) known.delete(id);
    }
    return completed;
  }

  note(sessionId: string, nativeId?: string | null, name?: string | null): void {
    const known = this.facts.get(sessionId);
    this.facts.set(sessionId, { nativeId: nativeId || known?.nativeId || null, name: name || known?.name || '' });
  }

  nativeId(sessionId: string): string | null {
    return this.facts.get(sessionId)?.nativeId ?? null;
  }

  name(sessionId: string): string {
    return this.facts.get(sessionId)?.name ?? '';
  }
}
