type State = 'idle' | 'working' | 'blocked' | 'done' | 'error';
type Kind = 'permission' | 'question' | 'auth';
export type ProgramStatus = {
  state: State;
  kind?: Kind;
  progress?: number;
  app?: string;
  title?: string;
  message?: string;
};

type Report = { id: string; status: ProgramStatus | null };

function decodeText(encoded: string | undefined, limit: number): string | undefined {
  if (!encoded) return undefined;
  if (encoded.length > Math.ceil(limit / 3) * 4) throw new Error('Oversized OSC text');
  const binary = atob(encoded);
  if (binary.length > limit) throw new Error('Oversized OSC text');
  const value = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  if (/\p{Cc}/u.test(value)) throw new Error('Control character in OSC text');
  return value.replace(/\p{Cf}/gu, '').trim().slice(0, 160) || undefined;
}

function parseReport(payload: string): Report | null {
  if (payload.length > 4087 || /[^\x20-\x7e]/.test(payload)) return null;
  const fields = new Map<string, string>();
  for (const item of payload.split(':')) {
    const pair = /^\s*([a-z]+)\s*=\s*([A-Za-z0-9_.,+/=-]*)\s*$/.exec(item);
    if (!pair) continue;
    if (pair[1].length > 16) return null;
    fields.set(pair[1], pair[2]);
  }
  const state = fields.get('state');
  const id = fields.get('id') ?? '';
  const app = fields.get('app') || undefined;
  if (id.length > 128 || (id && !/^[\w.+-]{1,32}(\/[\w.+-]{1,32}){0,7}$/.test(id))) return null;
  if (app && app.length > 32) return null;
  const kind = fields.get('kind');
  const position = fields.get('progress');
  const progress = position !== undefined && /^\d{1,3}$/.test(position) && Number(position) <= 100 ? Number(position) : undefined;
  try {
    const title = decodeText(fields.get('title'), 192);
    const message = decodeText(fields.get('msg'), 2048);
    if (state === 'clear') return { id, status: null };
    if (state !== 'idle' && state !== 'working' && state !== 'blocked' && state !== 'done' && state !== 'error') return null;
    const active = state === 'working' || state === 'blocked';
    return { id, status: {
      state,
      kind: state === 'blocked' && (kind === 'permission' || kind === 'question' || kind === 'auth') ? kind : undefined,
      progress: active ? progress : undefined,
      app, title, message,
    } };
  } catch {
    return null;
  }
}

const priority: Record<State, number> = { idle: 0, done: 1, working: 2, error: 3, blocked: 4 };

/** Terminal-local records, with the most urgent one projected into the workbench. */
export class TerminalProgramStatuses {
  private readonly records = new Map<string, ProgramStatus>();

  report(payload: string): void {
    const report = parseReport(payload);
    if (!report) return;
    if (report.status) {
      if (!this.records.has(report.id) && this.records.size >= 64) return;
      this.records.delete(report.id);
      this.records.set(report.id, report.status);
    } else {
      for (const id of this.records.keys()) {
        if (!report.id || id === report.id || id.startsWith(report.id + '/')) this.records.delete(id);
      }
    }
  }

  prompt(): void {
    for (const [id, report] of this.records) {
      if (report.state === 'working' || report.state === 'blocked' || report.state === 'idle') this.records.delete(id);
    }
  }

  reset(): void {
    this.records.clear();
  }

  current(): ProgramStatus | undefined {
    let current: ProgramStatus | undefined;
    for (const report of this.records.values()) {
      if (!current || priority[report.state] >= priority[current.state]) current = report;
    }
    return current;
  }
}
