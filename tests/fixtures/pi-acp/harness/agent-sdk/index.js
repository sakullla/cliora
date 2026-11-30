// Minimal agent-side ACP transport used by tests to exercise the real bridge.
// It mirrors only the SDK surface the bridge calls: ndJsonStream,
// AgentSideConnection (request/notify/sessionUpdate/requestPermission/extMethod)
// and RequestError. No protocol validation is performed here.
export class RequestError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
  static methodNotFound(method) { return new RequestError(-32601, `Method not found: ${method}`); }
  static invalidParams(message) { return new RequestError(-32602, message); }
  static internalError(data, message) { return new RequestError(-32603, message ?? 'Internal error', data); }
  static authRequired(data, message) { return new RequestError(-32000, message ?? 'Authentication required', data); }
}

export function ndJsonStream(output, input) {
  const writer = output.getWriter();
  const decoder = new TextDecoder();
  let buffer = '';
  const readable = new ReadableStream({
    async start(controller) {
      const reader = input.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.trim()) controller.enqueue(JSON.parse(line));
          }
        }
      } finally {
        controller.close();
      }
    },
  });
  const writable = new WritableStream({
    async write(message) { await writer.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`)); },
  });
  return { readable, writable };
}

const METHODS = {
  initialize: 'initialize',
  authenticate: 'authenticate',
  'session/new': 'newSession',
  'session/load': 'loadSession',
  'session/list': 'listSessions',
  'session/delete': 'deleteSession',
  'session/prompt': 'prompt',
  'session/cancel': 'cancel',
  'session/set_mode': 'setSessionMode',
  'session/set_config_option': 'setSessionConfigOption',
};

export class AgentSideConnection {
  constructor(toAgent, stream) {
    this.agent = toAgent(this);
    this.pending = new Map();
    this.nextId = 1;
    this.writer = stream.writable.getWriter();
    void this.pump(stream.readable);
  }

  async pump(readable) {
    const reader = readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.method) void this.dispatch(value);
      else if (value.id !== undefined) this.settle(value);
    }
  }

  settle(message) {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new RequestError(message.error.code, message.error.message, message.error.data));
    else pending.resolve(message.result);
  }

  request(method, params) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    void this.writer.write({ jsonrpc: '2.0', id, method, params });
    return promise;
  }

  notify(method, params) { void this.writer.write({ jsonrpc: '2.0', method, params }); }

  sessionUpdate(params) {
    this.notify('session/update', params);
    return Promise.resolve();
  }

  requestPermission(params) { return this.request('session/request_permission', params); }

  extMethod(method, params) { return this.request(method, params); }

  async dispatch(message) {
    const name = METHODS[message.method];
    const handler = name ? this.agent?.[name] : undefined;
    const reply = (payload) => {
      if (message.id === undefined) return undefined;
      void this.writer.write({ jsonrpc: '2.0', id: message.id, ...payload });
      return undefined;
    };
    if (typeof handler !== 'function') {
      reply({ error: { code: -32601, message: `Method not found: ${message.method}` } });
      return;
    }
    try {
      const result = await handler.call(this.agent, message.params ?? {});
      reply({ result: result ?? null });
    } catch (error) {
      reply({ error: { code: error?.code ?? -32603, message: String(error?.message ?? error), data: error?.data } });
    }
  }
}
