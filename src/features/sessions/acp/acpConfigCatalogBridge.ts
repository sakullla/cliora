import { acp, nativeAvailable } from '../../../lib/native';
import { hydrateAcpConfigCatalog, setAcpConfigCatalogBackend } from './acpConfigCatalog';

let bound = false;

/**
 * Bind `acpConfigCatalog` to backend SQLite IPC (`acp_config_catalog_v1`) once
 * and trigger hydration + one-time legacy `localStorage` migration (R15).
 */
export function ensureAcpConfigCatalogBridge(): Promise<void> {
  if (!nativeAvailable) return Promise.resolve();
  if (!bound) {
    bound = true;
    setAcpConfigCatalogBackend({
      list: () => acp.configCatalogList(),
      record: (toolId, protocol, selectors) => acp.configCatalogRecord(toolId, protocol, selectors),
      importEntries: (entries) => acp.configCatalogImport(entries),
    });
  }
  return hydrateAcpConfigCatalog().then(() => {});
}
