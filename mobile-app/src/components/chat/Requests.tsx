import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { displayPath } from '@cliora/features/sessions/acp/acpView';
import { buildQuestionStep } from '@cliora/features/sessions/acp/askUserModel';
import { fieldChoices, initialFormValues, type FormErrors, type FormValue } from '@cliora/features/sessions/acp/composerModel';
import type { AcpAccess, AcpElicitation, AcpElicitationField } from '@cliora/types/acp';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { describePermission, type PendingEntry } from '../../models/approvalModel';
import { IconCheck } from '../Icons';
import { MarkdownProse } from '../MarkdownProse';
import { Select, SwitchRow } from '../ui';
import { DiffBlock } from './DiffBlock';
import styles from './Requests.module.css';

/* The four kinds of requests: what is asked and the content that matters. The buttons belong to the dock. */

function Heading({ children, more }: { children: ReactNode; more?: ReactNode }) {
  return (
    <div className={styles.heading}>
      <h2 className={styles.title}>{children}</h2>
      {more}
    </div>
  );
}

/** A command in full. A long one starts with its first lines. */
function Command({ text }: { text: string }) {
  const { t } = useMobileI18n();
  const ref = useRef<HTMLPreElement | null>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <>
      <pre ref={ref} className={open ? styles.command : styles.commandShort} data-testid="approval-command">{text}</pre>
      {long && !open && (
        <button type="button" className={styles.expand} onClick={() => setOpen(true)} data-testid="approval-command-expand">
          {t('approval.showAll')}
        </button>
      )}
    </>
  );
}

export function PermissionRequest({
  tool,
  directory,
  more,
  onToast,
}: {
  tool: Extract<PendingEntry, { kind: 'permission' }>['tool'];
  directory: string;
  more: ReactNode;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const detail = useMemo(() => describePermission(tool, directory), [tool, directory]);
  const title = detail.title ?? t('approval.runCommand');
  const severalFiles = new Set(detail.diffs.map((file) => file.path)).size > 1;
  const paths = detail.diffs.length > 0 ? [] : detail.paths.filter((path) => !title.includes(path));
  return (
    <>
      <Heading more={more}>{title}</Heading>
      {detail.description && <p className={styles.text}>{detail.description}</p>}
      {detail.command && <Command text={detail.command} />}
      {detail.commandCut && <p className={styles.note} data-testid="approval-command-cut">{t('approval.commandCut')}</p>}
      {paths.map((path) => <p key={path} className={styles.path}>{path}</p>)}
      {/* Before the content: its end can be far below what is on screen. */}
      {detail.contentCut && <p className={styles.cut} data-testid="approval-content-cut">{t('approval.contentCut')}</p>}
      {detail.inputHidden && <p className={styles.note} data-testid="approval-input-hidden">{t('approval.inputHidden')}</p>}
      {detail.text && <div className={styles.block}><MarkdownProse text={detail.text} onToast={onToast} /></div>}
      {detail.input.length > 0 && (
        <dl className={styles.input}>
          {detail.input.map(({ name, value }) => (
            <div key={name}>
              {name && <dt>{name}</dt>}
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {detail.diffs.map((file, index) => {
        const path = displayPath(directory, file.path);
        const told = !severalFiles && title.includes(path) && (!file.oldPath || file.oldPath === file.path);
        return (
          <div key={index} className={styles.block} data-testid="approval-diff">
            <DiffBlock file={file} path={told ? null : path} />
          </div>
        );
      })}
      {detail.diffMissing && <p className={styles.note} data-testid="approval-diff-missing">{t('approval.noDiff')}</p>}
    </>
  );
}

export function AccessRequest({ item, more }: { item: AcpAccess; more: ReactNode }) {
  const { t } = useMobileI18n();
  return (
    <>
      <Heading more={more}>{t(`approval.access.${item.accessKind}`)}</Heading>
      <p className={styles.path}>{item.path}</p>
      {item.detail && (item.accessKind === 'execute' ? <Command text={item.detail} /> : <p className={styles.text}>{item.detail}</p>)}
      {item.accessKind === 'write' && <p className={styles.note} data-testid="approval-diff-missing">{t('approval.noDiffOutside')}</p>}
    </>
  );
}

function Choices({
  label,
  options,
  selected,
  multiple,
  disabled,
  testId,
  onSelect,
}: {
  label: string;
  options: ReadonlyArray<{ value: string; title: string; description?: string | null }>;
  selected: readonly string[];
  multiple?: boolean;
  disabled: boolean;
  testId: string;
  onSelect: (value: string) => void;
}) {
  return (
    <div role={multiple ? 'group' : 'radiogroup'} aria-label={label}>
      {options.map((option) => {
        const on = selected.includes(option.value);
        return (
          <button
            key={option.value}
            type="button"
            role={multiple ? 'checkbox' : 'radio'}
            aria-checked={on}
            disabled={disabled}
            className={styles.choice}
            onClick={() => onSelect(option.value)}
            data-testid={`${testId}-${option.value}`}
          >
            <span className={`${styles.mark} ${multiple ? styles.square : ''}`} aria-hidden="true">
              {on && <IconCheck size={14} />}
            </span>
            <span className={styles.choiceText}>
              <span>{option.title}</span>
              {option.description && <span className={styles.choiceNote}>{option.description}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function QuestionRequest({
  item,
  selected,
  disabled,
  onSelect,
}: {
  item: Extract<PendingEntry, { kind: 'question' }>['item'];
  selected: string;
  disabled: boolean;
  onSelect: (optionId: string) => void;
}) {
  const step = buildQuestionStep(item);
  // The question itself is the heading; the short name of the tool call says less.
  const [question, ...rest] = [step.promptMessage, step.description, step.title].filter((text): text is string => Boolean(text));
  return (
    <>
      <Heading>{question}</Heading>
      {rest.length > 1 && <p className={styles.text}>{rest[0]}</p>}
      <Choices
        label={question}
        options={item.permission.options.map((option) => ({ value: option.optionId, title: option.name }))}
        selected={selected ? [selected] : []}
        disabled={disabled}
        testId={`ask-opt-${item.permission.requestId}`}
        onSelect={onSelect}
      />
    </>
  );
}

const ERRORS: Record<string, 'approval.form.required' | 'approval.form.invalid'> = {
  'sessions.acpFormErrorRequired': 'approval.form.required',
};

export function ElicitationRequest({
  item,
  values: entered,
  errors,
  disabled,
  onChange,
}: {
  item: AcpElicitation;
  values: Record<string, FormValue> | undefined;
  errors: FormErrors;
  disabled: boolean;
  onChange: (values: Record<string, FormValue>) => void;
}) {
  const { t } = useMobileI18n();
  if (item.mode === 'url') {
    return (
      <>
        <Heading>{item.message || item.site || t('approval.openOnComputer')}</Heading>
        <p className={styles.path}>{item.url ?? item.site}</p>
        {item.detail && <p className={styles.text}>{item.detail}</p>}
        <p className={styles.note}>{t('approval.openOnComputerNote')}</p>
      </>
    );
  }
  const schema = item.requestedSchema ?? { properties: {} };
  const values = entered ?? initialFormValues(schema);
  const required = new Set(schema.required ?? []);
  return (
    <>
      <Heading>{item.message}</Heading>
      <div className={styles.fields}>
        {Object.entries(schema.properties ?? {}).map(([name, field]) => {
          const label = field.title || name;
          const problem = errors[name];
          return (
            <div key={name}>
              <Field
                name={name}
                label={required.has(name) || field.type === 'boolean' ? label : t('approval.form.optional', { field: label })}
                field={field}
                value={values[name]}
                invalid={Boolean(problem)}
                disabled={disabled}
                onChange={(value) => onChange({ ...values, [name]: value })}
              />
              {problem && (
                <p className={styles.problem} role="alert">{t(ERRORS[problem.key] ?? 'approval.form.invalid', { field: label })}</p>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function Field({
  name,
  label,
  field,
  value,
  invalid,
  disabled,
  onChange,
}: {
  name: string;
  label: string;
  field: AcpElicitationField;
  value: FormValue | undefined;
  invalid: boolean;
  disabled: boolean;
  onChange: (value: FormValue) => void;
}) {
  const { t } = useMobileI18n();
  const testId = `elicitation-field-${name}`;
  if (field.type === 'boolean') {
    return (
      <SwitchRow title={label} note={field.description} checked={value === true} disabled={disabled} onChange={onChange} testId={testId} />
    );
  }
  const choices = fieldChoices(field.type === 'array' ? field.items ?? {} : field);
  const note = field.description && <span className={styles.fieldNote}>{field.description}</span>;
  if (field.type === 'array') {
    const list = Array.isArray(value) ? value : [];
    return (
      <>
        <span className={styles.label}>{label}</span>
        {note}
        <Choices
          label={label}
          options={choices}
          selected={list}
          multiple
          disabled={disabled}
          testId={testId}
          onSelect={(item) => onChange(list.includes(item) ? list.filter((other) => other !== item) : [...list, item])}
        />
      </>
    );
  }
  const text = typeof value === 'string' ? value : '';
  if (choices.length > 6) {
    return (
      <>
        <span className={styles.label}>{label}</span>
        {note}
        <Select
          label={label}
          value={text}
          options={[
            ...(text ? [] : [{ value: '', label: t('approval.form.choose') }]),
            ...choices.map((choice) => ({ value: choice.value, label: choice.title, note: choice.description ?? undefined })),
          ]}
          disabled={disabled}
          onChange={onChange}
          testId={testId}
        />
      </>
    );
  }
  if (choices.length > 0) {
    return (
      <>
        <span className={styles.label}>{label}</span>
        {note}
        <Choices label={label} options={choices} selected={text ? [text] : []} disabled={disabled} testId={testId} onSelect={onChange} />
      </>
    );
  }
  const numeric = field.type === 'number' || field.type === 'integer';
  return (
    <label>
      <span className={styles.label}>{label}</span>
      {note}
      <input
        className={styles.field}
        type={field.format === 'email' ? 'email' : field.format === 'uri' ? 'url' : field.format === 'date' ? 'date' : 'text'}
        inputMode={numeric ? 'decimal' : undefined}
        value={text}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        data-testid={testId}
      />
    </label>
  );
}
