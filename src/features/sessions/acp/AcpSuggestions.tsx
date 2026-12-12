import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpPromptSuggestion } from '../../../types/acp';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';

/**
 * Follow-up suggestions the agent published, as chips above the input (G4). Picking
 * one (a click here, or Tab in the empty input for the first) only fills the draft:
 * nothing is sent until the person sends it. Renders nothing for an empty list, so an
 * agent that never publishes suggestions shows no trace of the feature.
 */
export function AcpSuggestions({ suggestions, onAccept }: {
  suggestions: readonly AcpPromptSuggestion[];
  onAccept: (suggestion: AcpPromptSuggestion) => void;
}) {
  const { t } = useTranslation();
  if (!suggestions.length) return null;
  return <div className={styles.suggestions} role="group" aria-label={t('sessions.acpSuggestionsLabel')} data-acp-suggestions="">
    <Icon name="sparkle" size={12} className={styles.suggestionsGlyph} />
    {suggestions.map((suggestion, index) => <button
      key={`${index}:${suggestion.label}`}
      type="button"
      className={styles.suggestionChip}
      data-acp-suggestion={index}
      title={visibleControls(suggestion.prompt)}
      aria-label={t('sessions.acpSuggestionUse', { label: visibleControls(suggestion.label) })}
      // The input keeps the caret, so a picked suggestion lands where it is typed on.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onAccept(suggestion)}
    >
      <span className={styles.suggestionLabel}>{visibleControls(suggestion.label)}</span>
      {index === 0 && <kbd className={styles.suggestionKey} aria-hidden="true">Tab</kbd>}
    </button>)}
  </div>;
}
