import { useMemo, useState } from 'react';
import { matchesWords, searchWords } from '../../components/MatchedText';
import { SearchField } from '../../components/SearchField';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Badge, Button, IconButton } from '../../components/ui';
import type { McpProbeResult } from '../../types/resources';
import styles from './McpProbeResultPanel.module.css';

const HIGH_TOOL_COUNT = 15;
const HIGH_CONTEXT_TOKENS = 3000;

export function McpProbeResultPanel({
  result,
  loading = false,
  isGlobalScope = false,
  onReprobe,
  onDismiss,
}: {
  result: McpProbeResult | null;
  loading?: boolean;
  isGlobalScope?: boolean;
  onReprobe?: () => void;
  onDismiss?: () => void;
}) {
  const { t, i18n } = useTranslation();

  if (loading && !result) {
    return (
      <section className={styles.panel} aria-label={t('tools.mcpProbe.panelTitle')} role="status">
        <div className={styles.head}>
          <span className={styles.title}>
            <Icon name="plug" size={14} />
            <strong>{t('tools.mcpProbe.probing')}</strong>
          </span>
        </div>
      </section>
    );
  }

  if (!result) return null;

  const locale = i18n.language === 'en' ? 'en-US' : 'zh-CN';
  const checkedTime = result.checkedAt
    ? new Date(result.checkedAt * 1000).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '';
  const highContext = result.ok && isGlobalScope && (result.tools.length >= HIGH_TOOL_COUNT || result.estimatedContextTokens >= HIGH_CONTEXT_TOKENS);
  const serverLabel = [result.serverName, result.serverVersion].filter(Boolean).join(' v');

  return (
    <section className={styles.panel} data-state={result.ok ? 'ok' : 'failed'} aria-label={t('tools.mcpProbe.panelTitle')}>
      <div className={styles.head}>
        <div className={styles.title}>
          <span className={styles.dot} data-tone={result.ok ? 'ok' : 'error'} aria-hidden="true" />
          <strong>{t(result.ok ? 'tools.mcpProbe.statusOk' : 'tools.mcpProbe.statusFailed')}</strong>
          <Badge tone={result.ok ? 'success' : 'danger'}>{t('tools.mcpProbe.latency', { ms: result.latencyMs })}</Badge>
          {serverLabel && <span className={styles.meta}>{t('tools.mcpProbe.serverInfo', { name: serverLabel })}</span>}
          {result.protocolVersion && <span className={styles.meta}>{t('tools.mcpProbe.protocol', { version: result.protocolVersion })}</span>}
        </div>
        <div className={styles.headActions}>
          {checkedTime && <span className={styles.meta}>{t('tools.mcpProbe.checkedAt', { time: checkedTime })}</span>}
          {onReprobe && (
            <Button size="sm" variant="ghost" disabled={loading} icon={<Icon name="refresh" size={13} />} onClick={onReprobe}>
              {loading ? t('tools.mcpProbe.probing') : t('tools.mcpProbe.reprobe')}
            </Button>
          )}
          {onDismiss && (
            <IconButton size="sm" aria-label={t('tools.mcpProbe.dismiss')} title={t('tools.mcpProbe.dismiss')} icon={<Icon name="close" size={13} />} onClick={onDismiss} />
          )}
        </div>
      </div>

      {result.ok ? (
        <>
          <div className={styles.stats}>
            <Badge>{t('tools.mcpProbe.toolsCount', { count: result.tools.length })}</Badge>
            {result.resourceCount !== null && result.resourceCount !== undefined && (
              <Badge>{t('tools.mcpProbe.resourcesCount', { count: result.resourceCount })}</Badge>
            )}
            {result.promptCount !== null && result.promptCount !== undefined && (
              <Badge>{t('tools.mcpProbe.promptsCount', { count: result.promptCount })}</Badge>
            )}
            <Badge title={t('tools.mcpProbe.estimatedTokensNote')}>
              {t('tools.mcpProbe.estimatedTokens', { tokens: new Intl.NumberFormat(locale).format(result.estimatedContextTokens) })}
            </Badge>
          </div>

          {highContext && (
            <p className={styles.warnHint} role="status">
              <Icon name="alert" size={14} />
              <span>{t('tools.mcpProbe.highContextHint')}</span>
            </p>
          )}

          {result.tools.length > 0 ? (
            <ToolInventory key={result.checkedAt} tools={result.tools} />
          ) : (
            <p className={styles.empty}>{t('tools.mcpProbe.noTools')}</p>
          )}
        </>
      ) : (
        <div className={styles.failure} role="alert">
          {result.errorCategory && <Badge tone="danger">{t('tools.mcpProbe.errorCategory', { category: result.errorCategory })}</Badge>}
          {result.error && <p className={styles.errorMessage}>{result.error}</p>}
          {result.stderrExcerpt && (
            <details className={styles.stderr} open>
              <summary>{t('tools.mcpProbe.stderrTitle')}</summary>
              <pre className={styles.stderrPre}>{result.stderrExcerpt}</pre>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

const PAGE_SIZE = 24;

function ToolInventory({ tools }: { tools: McpProbeResult['tools'] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(tools.length <= 8);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const matches = useMemo(() => {
    const words = searchWords(query);
    return words.length ? tools.filter(tool => matchesWords(words, tool.name, tool.description, ...tool.parameters)) : tools;
  }, [tools, query]);
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const current = Math.min(pages - 1, page);
  const start = current * PAGE_SIZE;
  return (
    <details className={styles.toolsDetails} open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{t('tools.mcpProbe.toolsTitle')} ({tools.length})</summary>
      {expanded && <>
        {tools.length > PAGE_SIZE && <div className={styles.inventoryActions}>
          <SearchField size="sm" type="search" value={query} label={t('tools.mcpProbe.search')}
            placeholder={t('tools.mcpProbe.search')} onChange={text => { setQuery(text); setPage(0); }} />
          <div className={styles.headActions}>
            <Button size="sm" variant="ghost" disabled={!current} onClick={() => setPage(current - 1)}>{t('tools.mcpProbe.previous')}</Button>
            <span className={styles.meta} role="status">{matches.length ? (current + 1) + ' / ' + pages : t('tools.mcpProbe.noMatch')}</span>
            <Button size="sm" variant="ghost" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>{t('tools.mcpProbe.next')}</Button>
          </div>
        </div>}
        <ul key={start} className={styles.toolList}>
          {matches.slice(start, start + PAGE_SIZE).map((tool, index) => (
            <li key={tool.name + index} className={styles.toolRow}>
              <div className={styles.toolHead}>
                <code className={styles.toolName}>{tool.name}</code>
                <span className={styles.toolParams}>
                  {tool.parameters.length > 0
                    ? t('tools.mcpProbe.params', { list: tool.parameters.join(', ') })
                    : t('tools.mcpProbe.noParams')}
                </span>
              </div>
              {tool.description && <p className={styles.toolDesc}>{tool.description}</p>}
            </li>
          ))}
        </ul>
      </>}
    </details>
  );
}
