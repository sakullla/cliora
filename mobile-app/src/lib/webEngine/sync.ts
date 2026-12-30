/**
 * Per-host isolated ACP `seq` catch-up, PTY replay offset tracking, and three-state session
 * lifecycle status (`connected` / `reconnecting` / `host_offline` / `session_ended`).
 *
 * Mirrors `mobile-app/src-tauri/src/sync.rs`.
 */

import type { ConnectionState, PtyGridState } from '../../../../src/types/mobileRemote.ts';
import type {
  AcpCatchUpPayload,
  AcpSessionSummary,
  HostSyncCursors,
  PtyReplayPayload,
  RpcRequest,
  SessionEndedInfo,
} from '../../types/companion.ts';
import { decodeBase64 } from './encoding.ts';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function extractAcpState(payload: unknown): string | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const status = asRecord(rec.status);
  if (status && typeof status.state === 'string') return status.state;
  const snapshot = asRecord(rec.snapshot);
  if (snapshot && typeof snapshot.state === 'string') return snapshot.state;
  if (typeof rec.state === 'string') return rec.state;
  return null;
}

function extractAcpEndReason(payload: unknown): string | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  const status = asRecord(rec.status);
  if (status) {
    if (typeof status.endReason === 'string' && status.endReason) return status.endReason;
    if (typeof status.end_reason === 'string' && status.end_reason) return status.end_reason;
  }
  const snapshot = asRecord(rec.snapshot);
  if (snapshot) {
    if (typeof snapshot.endReason === 'string' && snapshot.endReason) return snapshot.endReason;
    if (typeof snapshot.end_reason === 'string' && snapshot.end_reason) return snapshot.end_reason;
  }
  if (typeof rec.endReason === 'string' && rec.endReason) return rec.endReason;
  if (typeof rec.end_reason === 'string' && rec.end_reason) return rec.end_reason;
  return null;
}

export class WebHostSyncState {
  private readonly acpCursors = new Map<string, number>();
  private readonly activeTurns = new Set<string>();
  private readonly ptyOffsets = new Map<string, number>();
  private readonly ptyGrids = new Map<string, PtyGridState>();
  private readonly endedSessions = new Map<string, SessionEndedInfo>();
  private focusedSessionId: string | null = null;
  private summaryOnly = false;

  isCompletingTurn(sessionId: string, seq: number, payload: unknown): boolean {
    const status = asRecord(asRecord(payload)?.status);
    return seq > (this.acpCursors.get(sessionId) ?? -1)
      && this.activeTurns.has(sessionId)
      && status?.state === 'ready'
      && (status.lastTurnReason ?? status.last_turn_reason) === 'end_turn';
  }

  recordAcpEvent(sessionId: string, seq: number, payload: unknown, now: number): SessionEndedInfo | null {
    const prev = this.acpCursors.get(sessionId) ?? 0;
    if (seq < prev) return null;
    if (seq > prev) {
      this.acpCursors.set(sessionId, seq);
    } else if (!this.acpCursors.has(sessionId)) {
      this.acpCursors.set(sessionId, prev);
    }

    const stateStr = extractAcpState(payload);
    if (stateStr) {
      return this.applyAcpState(sessionId, stateStr, extractAcpEndReason(payload), now);
    }
    return null;
  }

  recordAcpSnapshot(snapshot: unknown, now: number): SessionEndedInfo | null {
    const rec = asRecord(snapshot);
    if (!rec) return null;
    const sessionId =
      typeof rec.id === 'string'
        ? rec.id
        : typeof rec.sessionId === 'string'
          ? rec.sessionId
          : null;
    if (!sessionId) return null;
    const seq = typeof rec.seq === 'number' ? rec.seq : 0;
    const prev = this.acpCursors.get(sessionId) ?? 0;
    if (seq < prev) return null;
    if (seq > prev || !this.acpCursors.has(sessionId)) {
      this.acpCursors.set(sessionId, Math.max(prev, seq));
    }
    const stateStr = extractAcpState(rec);
    if (!stateStr) return null;
    return this.applyAcpState(sessionId, stateStr, extractAcpEndReason(rec), now);
  }

  recordPtySnapshot(session: unknown, now: number): SessionEndedInfo | null {
    const rec = asRecord(session);
    if (!rec) return null;
    const sessionId =
      typeof rec.id === 'string'
        ? rec.id
        : typeof rec.sessionId === 'string'
          ? rec.sessionId
          : null;
    if (!sessionId) return null;
    if (!this.ptyOffsets.has(sessionId)) {
      this.ptyOffsets.set(sessionId, 0);
    }
    if (rec.running === false) {
      const exitCode =
        typeof rec.exitCode === 'number'
          ? rec.exitCode
          : typeof rec.exit_code === 'number'
            ? rec.exit_code
            : null;
      const exitReason =
        typeof rec.exitReason === 'string' && rec.exitReason
          ? rec.exitReason
          : typeof rec.exit_reason === 'string' && rec.exit_reason
            ? rec.exit_reason
            : null;
      const reason = exitReason
        ? `pty_${exitReason}`
        : exitCode !== null
          ? `pty_exited_${exitCode}`
          : 'pty_exited';
      return this.markSessionEnded(sessionId, reason, exitCode, now);
    }
    if (rec.running === true) {
      this.endedSessions.delete(sessionId);
    }
    return null;
  }

  private applyAcpState(
    sessionId: string,
    stateStr: string,
    endReason: string | null,
    now: number,
  ): SessionEndedInfo | null {
    // A turn that is being stopped does not complete, whatever reason its agent gives.
    if (stateStr === 'running' || stateStr === 'waiting_permission') {
      this.activeTurns.add(sessionId);
    } else {
      this.activeTurns.delete(sessionId);
    }
    if (stateStr === 'ended' || stateStr === 'failed' || stateStr === 'closed' || stateStr === 'exited') {
      const reason = endReason ? `acp_${endReason}` : `acp_${stateStr}`;
      return this.markSessionEnded(sessionId, reason, null, now);
    }
    if (
      stateStr === 'running' ||
      stateStr === 'ready' ||
      stateStr === 'starting' ||
      stateStr === 'waiting_permission' ||
      stateStr === 'stopping' ||
      stateStr === 'auth_required'
    ) {
      this.endedSessions.delete(sessionId);
    }
    return null;
  }

  applyAcpCatchup(payload: AcpCatchUpPayload, now: number): void {
    if (payload.mode === 'delta') {
      for (const ev of payload.events) {
        const rec = asRecord(ev);
        const evSeq = rec && typeof rec.seq === 'number' ? rec.seq : payload.latest_seq;
        this.recordAcpEvent(payload.session_id, evSeq, ev, now);
      }
      const prev = this.acpCursors.get(payload.session_id) ?? 0;
      if (payload.latest_seq > prev || !this.acpCursors.has(payload.session_id)) {
        this.acpCursors.set(payload.session_id, Math.max(prev, payload.latest_seq));
      }
    } else {
      const prev = this.acpCursors.get(payload.session_id) ?? 0;
      if (payload.latest_seq < prev) return;
      if (payload.latest_seq > prev || !this.acpCursors.has(payload.session_id)) {
        this.acpCursors.set(payload.session_id, Math.max(prev, payload.latest_seq));
      }
      const stateStr = extractAcpState(payload.snapshot);
      if (stateStr) {
        this.applyAcpState(payload.session_id, stateStr, extractAcpEndReason(payload.snapshot), now);
      }
    }
  }

  recordPtyOutput(sessionId: string, startOffset: number, dataBase64: string): void {
    let decodedLen = 0;
    try {
      decodedLen = decodeBase64(dataBase64).length;
    } catch {
      decodedLen = 0;
    }
    const endOffset = startOffset + decodedLen;
    const prev = this.ptyOffsets.get(sessionId) ?? 0;
    if (endOffset > prev || !this.ptyOffsets.has(sessionId)) {
      this.ptyOffsets.set(sessionId, Math.max(prev, endOffset));
    }
  }

  applyPtyReplay(payload: PtyReplayPayload): void {
    const prev = this.ptyOffsets.get(payload.session_id) ?? 0;
    if (payload.end_offset > prev || !this.ptyOffsets.has(payload.session_id)) {
      this.ptyOffsets.set(payload.session_id, Math.max(prev, payload.end_offset));
    }
    this.ptyGrids.set(payload.session_id, {
      session_id: payload.session_id,
      cols: payload.cols,
      rows: payload.rows,
      owner: payload.owner,
    });
  }

  recordPtyGrid(grid: PtyGridState): void {
    this.ptyGrids.set(grid.session_id, grid);
  }

  seedFromWorkbench(
    acpSessions: readonly unknown[],
    ptySessions: readonly unknown[],
    ptyGrids: readonly PtyGridState[],
    now: number,
  ): void {
    for (const s of acpSessions) {
      this.recordAcpSnapshot(s, now);
    }
    for (const p of ptySessions) {
      this.recordPtySnapshot(p, now);
    }
    for (const g of ptyGrids) {
      this.recordPtyGrid(g);
    }
  }

  markSessionEnded(
    sessionId: string,
    reason: string,
    exitCode: number | null,
    endedAt: number,
  ): SessionEndedInfo {
    const info: SessionEndedInfo = {
      sessionId,
      reason,
      exitCode,
      endedAt,
    };
    this.endedSessions.set(sessionId, info);
    return info;
  }

  isSessionEnded(sessionId: string): boolean {
    return this.endedSessions.has(sessionId);
  }

  seedFromWorkbenchSummary(
    acpSummaries: readonly AcpSessionSummary[],
    ptySessions: readonly unknown[],
    ptyGrids: readonly PtyGridState[],
    now: number,
  ): void {
    for (const s of acpSummaries) {
      const prev = this.acpCursors.get(s.id) ?? 0;
      if (s.seq >= prev || !this.acpCursors.has(s.id)) {
        this.acpCursors.set(s.id, Math.max(prev, s.seq));
        this.applyAcpState(s.id, s.state, s.end_reason || null, now);
      }
    }
    for (const p of ptySessions) {
      this.recordPtySnapshot(p, now);
    }
    for (const g of ptyGrids) {
      this.recordPtyGrid(g);
    }
  }

  setFocusedSession(sessionId: string | null): void {
    const trimmed = sessionId?.trim() || null;
    this.focusedSessionId = trimmed;
    this.summaryOnly = true;
  }

  /** The desktop leaves out the events of every conversation that is not open. */
  sendsOpenSessionOnly(): boolean {
    return this.summaryOnly;
  }

  getFocusedSession(): string | null {
    return this.focusedSessionId;
  }

  buildSubscribeRequest(): RpcRequest {
    const acp_cursors: Record<string, number> = {};
    for (const [k, v] of this.acpCursors.entries()) acp_cursors[k] = v;
    const pty_offsets: Record<string, number> = {};
    for (const [k, v] of this.ptyOffsets.entries()) pty_offsets[k] = v;
    return {
      method: 'subscribe',
      params: {
        acp_cursors,
        pty_offsets,
        ...(this.focusedSessionId ? { focused_session_id: this.focusedSessionId } : {}),
        ...(this.summaryOnly ? { summary_only: true } : {}),
      },
    };
  }

  snapshot(hostId: string): HostSyncCursors {
    const acpCursors: Record<string, number> = {};
    for (const [k, v] of this.acpCursors.entries()) acpCursors[k] = v;
    const ptyOffsets: Record<string, number> = {};
    for (const [k, v] of this.ptyOffsets.entries()) ptyOffsets[k] = v;
    const ptyGrids: Record<string, PtyGridState> = {};
    for (const [k, v] of this.ptyGrids.entries()) ptyGrids[k] = v;
    const endedSessions: Record<string, SessionEndedInfo> = {};
    for (const [k, v] of this.endedSessions.entries()) endedSessions[k] = v;
    return { hostId, acpCursors, ptyOffsets, ptyGrids, endedSessions };
  }
}

export class WebSyncRegistry {
  private readonly hosts = new Map<string, WebHostSyncState>();

  hostMut(hostId: string): WebHostSyncState {
    let state = this.hosts.get(hostId);
    if (!state) {
      state = new WebHostSyncState();
      this.hosts.set(hostId, state);
    }
    return state;
  }

  removeHost(hostId: string): void {
    this.hosts.delete(hostId);
  }

  snapshot(hostId: string): HostSyncCursors {
    const state = this.hosts.get(hostId);
    if (!state) {
      return {
        hostId,
        acpCursors: {},
        ptyOffsets: {},
        ptyGrids: {},
        endedSessions: {},
      };
    }
    return state.snapshot(hostId);
  }

  sessionConnectionState(
    hostId: string,
    sessionId: string,
    hostState: ConnectionState,
  ): ConnectionState {
    if (this.hosts.get(hostId)?.isSessionEnded(sessionId)) {
      return 'session_ended';
    }
    return hostState;
  }
}
