import { useLayoutEffect, useRef, useState } from 'react';
import { MatchedText, matchesWords, searchWords } from '@cliora/components/MatchedText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { NormalizedCatalogAdapter } from '../../models/launcherModels';
import { BottomSheet } from '../BottomSheet';
import { ToolIcon } from '../ToolIcon';
import { ListRow, SearchField } from '../ui';
import styles from '../NewChatSheet.module.css';

type Props = {
  tools: NormalizedCatalogAdapter[];
  current?: string;
  onPick: (toolId: string) => void;
  onClose: () => void;
};

export function ToolPicker({ tools, current, onPick, onClose }: Props) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState('');
  const rows = useRef<HTMLDivElement>(null);
  const words = searchWords(query);
  const filtered = tools.filter(tool => matchesWords(words, tool.name, tool.id));
  const searchable = tools.length > 6 || !!query;
  const names = new Map<string, number>();
  tools.forEach(tool => names.set(tool.name, (names.get(tool.name) ?? 0) + 1));

  useLayoutEffect(() => {
    const list = rows.current;
    const scroller = list?.parentElement;
    if (!scroller || !list) return;
    if (query) scroller.scrollTop = 0;
    else list.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
  }, [query, current]);

  return (
    <BottomSheet open onClose={onClose} tall={searchable} title={t('newChat.agent')} testId="new-chat-tools">
      {searchable && (
        <div className={styles.toolSearch}>
          <SearchField label={t('newChat.findTool')} value={query} onChange={setQuery} testId="new-chat-tool-search"
            onKeyDown={event => {
              if (event.key === 'Enter' && filtered.length === 1) {
                event.preventDefault();
                onPick(filtered[0].id);
              }
            }} />
        </div>
      )}
      <div ref={rows} className={styles.sheetRows}>
        {filtered.map(item => (
          <ListRow
            key={item.id}
            title={<MatchedText text={item.name} query={query} />}
            note={(names.get(item.name) ?? 0) > 1 || !matchesWords(words, item.name)
              ? <MatchedText text={item.id} query={query} /> : undefined}
            icon={<ToolIcon toolId={item.id} size={24} />}
            current={item.id === current}
            onClick={() => onPick(item.id)}
            testId={`new-chat-tool-${item.id}`}
          />
        ))}
      </div>
      {!filtered.length && <p className={styles.empty} role="status">{t('chat.searchNoMatches')}</p>}
    </BottomSheet>
  );
}
