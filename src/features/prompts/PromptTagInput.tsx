import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import styles from './Prompts.module.css';

const separators = /[,，、]/;

export const splitTags = (value: string) =>
  [...new Set(value.split(separators).map((item) => item.trim()).filter(Boolean))];

export function mergeTags(existing: readonly string[], raw: string): string[] {
  const incoming = splitTags(raw);
  if (!incoming.length) return [...existing];
  const next = [...existing];
  for (const tag of incoming) {
    if (!next.includes(tag)) next.push(tag);
  }
  return next;
}

/**
 * Multi-tag combobox shared by the prompt, rule and import forms. Known tags are offered in a
 * floating list while the field is in use, so they never take form space. Nothing is highlighted
 * until an arrow key moves into the list: Enter keeps committing exactly what was typed.
 */
export function PromptTagInput({
  tags,
  inputValue,
  onTagsChange,
  onInputChange,
  suggestions = [],
  ariaLabel,
  placeholder,
  disabled = false,
}: {
  tags: string[];
  inputValue: string;
  onTagsChange: (tags: string[]) => void;
  onInputChange: (value: string) => void;
  suggestions?: string[];
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [box, setBox] = useState<{ left: number; width: number; maxHeight: number; top?: number; bottom?: number } | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  // Only the tag being typed filters the list; text before a pasted separator is already complete.
  const segments = inputValue.split(separators);
  const needle = segments[segments.length - 1].trim().toLowerCase();
  const taken = new Set([...tags, ...splitTags(segments.slice(0, -1).join(','))]);
  const matches = [...new Set(suggestions)].filter((tag) => !taken.has(tag) && (!needle || tag.toLowerCase().includes(needle)));
  const expanded = open && !disabled && matches.length > 0;
  const current = expanded && active >= 0 ? Math.min(active, matches.length - 1) : -1;

  function show() { if (!open) setActive(-1); setOpen(true); }
  function hide() { setOpen(false); setActive(-1); }

  useEffect(() => { if (disabled) hide(); }, [disabled]);

  useLayoutEffect(() => {
    const anchor = frame.current;
    if (!expanded || !anchor) { setBox(null); return; }
    // A modal dialog makes everything outside it inert, so the list has to live inside it.
    const host = anchor.closest('dialog');
    setPortalTarget(host ?? document.body);
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upward = below < 160 && above > below;
      const next = {
        left: rect.left, width: rect.width,
        maxHeight: Math.max(96, Math.min(224, upward ? above : below)),
        top: upward ? undefined : rect.bottom + 4,
        bottom: upward ? window.innerHeight - rect.top + 4 : undefined,
      };
      setBox((old) => old && old.left === next.left && old.width === next.width && old.maxHeight === next.maxHeight && old.top === next.top && old.bottom === next.bottom ? old : next);
    };
    place();
    // Adding a tag can wrap the field onto another line; the list follows its edge.
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    // The opening dialog is transformed and offsets fixed children until its animation ends.
    host?.addEventListener('animationend', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      host?.removeEventListener('animationend', place);
    };
  }, [expanded]);

  useLayoutEffect(() => {
    if (current >= 0) list.current?.children[current]?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  function commit(raw: string) {
    hide();
    if (raw.trim()) onTagsChange(mergeTags(tags, raw));
    onInputChange('');
  }

  /** Keeps the list open so several known tags can be added in a row. */
  function choose(tag: string) {
    onTagsChange(mergeTags(tags, [...segments.slice(0, -1), tag].join(',')));
    onInputChange('');
    setActive(-1);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // WebKit reports the Enter that ends a composition as keyCode 229 after isComposing is cleared.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!matches.length) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      if (!expanded) { setOpen(true); setActive(step > 0 ? 0 : matches.length - 1); return; }
      setActive(current < 0 ? (step > 0 ? 0 : matches.length - 1) : (current + step + matches.length) % matches.length);
      return;
    }
    if (event.key === 'Escape' && expanded) {
      // The first Escape belongs to the list; the dialog around it stays open.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      hide();
      return;
    }
    if (event.key === 'Enter' && current >= 0) {
      event.preventDefault();
      choose(matches[current]);
      return;
    }
    if (event.key === 'Enter' || (event.key.length === 1 && separators.test(event.key))) {
      event.preventDefault();
      commit(inputValue);
      return;
    }
    if (event.key === 'Backspace' && !inputValue && tags.length) onTagsChange(tags.slice(0, -1));
  }

  return (
    <div className={styles.tagField}>
      <div ref={frame} className={styles.tagList} data-field-frame="">
        {tags.map((tag) => (
          <button
            type="button"
            key={tag}
            className={styles.tagItem}
            disabled={disabled}
            aria-label={t('prompts.removeTag', { tag })}
            title={tag}
            onClick={() => onTagsChange(tags.filter((item) => item !== tag))}
          >
            <span>#{tag}</span>
            <span aria-hidden="true">×</span>
          </button>
        ))}
        <input
          data-tag-input=""
          className={styles.tagInput}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
          autoComplete="off"
          disabled={disabled}
          aria-label={ariaLabel}
          value={inputValue}
          placeholder={tags.length ? '' : placeholder}
          onFocus={show}
          onClick={show}
          onChange={(event) => { onInputChange(event.target.value); setOpen(true); setActive(-1); }}
          onBlur={(event) => {
            hide();
            if (!inputValue.trim()) return;
            // A blur that lands on Save keeps the text pending: new chips would grow this row between
            // press and release and the click would miss. Saving consumes the pending text itself.
            if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest('[data-dialog-save]')) return;
            commit(inputValue);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {expanded && box && portalTarget && createPortal(
        <div
          ref={list}
          id={listId}
          className={styles.tagOptions}
          role="listbox"
          aria-label={t('prompts.tagSuggestions')}
          style={box}
          // Hover is only a tint: a resting pointer must not change what Enter commits. Focus stays in the field, so a press here is never a blur that commits half-typed text.
          onMouseDown={(event) => event.preventDefault()}
        >
          {matches.map((tag, index) => (
            <div
              key={tag}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === current}
              title={tag}
              onClick={() => choose(tag)}
            >
              #{tag}
            </div>
          ))}
        </div>,
        portalTarget,
      )}
    </div>
  );
}
