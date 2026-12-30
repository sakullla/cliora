import type { AcpEndpointSettings } from '../../types/acp';

type Kind = AcpEndpointSettings['kind'];
type Issue = 'invalid' | 'userinfo' | 'query' | 'path' | 'insecure' | 'protocol';
type Check = {
  issue?: Issue;
  host?: string;
  secure?: boolean;
  localHttp?: boolean;
  correction?: string;
  transport?: Kind;
};

/** Form feedback for the rules in cliora-acp-core/transport::plan_endpoint.
 * The native validation still runs on every test and save. Never build a
 * suggestion from an address with credentials, query parameters or a hash. */
export function endpointAddress(value: string, kind: Kind): Check {
  const raw = value.trim();
  if (!/^(?:https?|wss?):\/\//i.test(raw) || /[\s\\]/.test(raw)) return { issue: 'invalid' };
  let url: URL;
  try { url = new URL(raw); } catch { return { issue: 'invalid' }; }
  if (!url.hostname) return { issue: 'invalid' };
  if (url.username || url.password) return { issue: 'userinfo' };
  if (/[?#]/.test(raw)) return { issue: 'query' };
  const loopback = url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
    || url.hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(url.hostname);
  const secure = ['https:', 'wss:'].includes(url.protocol);
  const transport: Kind = url.protocol.startsWith('ws') ? 'websocket' : 'http';
  if (!secure && !loopback) {
    url.protocol = transport === 'http' ? 'https:' : 'wss:';
    return { issue: 'insecure', correction: url.href };
  }
  if (url.pathname !== '/acp') {
    url.pathname = '/acp';
    return { issue: 'path', correction: url.href };
  }
  if (kind !== transport) return { issue: 'protocol', transport };
  return { host: url.host, secure, localHttp: url.protocol === 'http:' && loopback };
}

export function validConnectionReference(value: string) {
  const raw = value.trim();
  if (!raw.startsWith('connection-')) return false;
  const uuid = raw.slice('connection-'.length);
  if (/^[a-f\d]{32}$/i.test(uuid)) return true;
  const id = uuid.startsWith('{') && uuid.endsWith('}') ? uuid.slice(1, -1) : uuid.replace(/^urn:uuid:/, '');
  return /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
}
