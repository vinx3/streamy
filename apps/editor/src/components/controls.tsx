// Small building blocks; the look lives in styles.css.
import { ChevronDown, Minus, Plus } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';

export function Switch(props: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      className={`switch ${props.checked ? 'on' : ''}`}
      onClick={() => props.onChange(!props.checked)}
    >
      <span className="switch-knob" />
    </button>
  );
}

export function Segmented<T extends string | number>(props: {
  value: T;
  options: readonly { value: T; label: ReactNode; title?: string; disabled?: boolean }[];
  onChange: (v: T) => void;
  label: string;
  size?: 'sm' | 'md';
  stretch?: boolean;
}) {
  return (
    <div
      className={`segmented ${props.size ?? 'md'} ${props.stretch ? 'stretch' : ''}`}
      role="radiogroup"
      aria-label={props.label}
    >
      {props.options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          disabled={o.disabled}
          title={o.title}
          className={o.value === props.value ? 'active' : ''}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A form row: label above the control, optional hint, help and error lines below. */
export function Row(props: {
  label: string;
  required?: boolean;
  help?: string | undefined;
  hint?: string | undefined;
  error?: string | undefined;
  aside?: ReactNode;
  children: (id: string) => ReactNode;
  inline?: boolean;
}) {
  const id = useId();
  return (
    <div className={`row ${props.inline ? 'inline' : ''}`}>
      <div className="row-head">
        <label className="row-label" htmlFor={id}>
          {props.label}
          {props.required ? (
            <span className="req" aria-label="required">
              *
            </span>
          ) : null}
        </label>
        {props.aside}
      </div>
      <div className="row-control">
        {props.children(id)}
        {props.hint ? <div className="row-hint">{props.hint}</div> : null}
        {props.help ? <div className="row-help">{props.help}</div> : null}
        {props.error ? <div className="row-error">{props.error}</div> : null}
      </div>
    </div>
  );
}

export function TextInput(props: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  'aria-label'?: string;
}) {
  return (
    <input
      id={props.id}
      className={`input ${props.mono ? 'mono' : ''}`}
      type="text"
      spellCheck={false}
      autoComplete="off"
      value={props.value}
      placeholder={props.placeholder}
      aria-label={props['aria-label']}
      onChange={(e) => props.onChange(e.target.value)}
    />
  );
}

/** Number input with a text draft, so "-" and "1." can be typed on the way to a number. */
export function NumberInput(props: {
  id?: string;
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  'aria-label'?: string;
}) {
  const [draft, setDraft] = useState(props.value === undefined ? '' : String(props.value));
  useEffect(() => {
    setDraft((d) =>
      Number(d) === props.value && d !== ''
        ? d
        : props.value === undefined
          ? ''
          : String(props.value),
    );
  }, [props.value]);
  return (
    <input
      id={props.id}
      className="input mono"
      type="number"
      inputMode="decimal"
      value={draft}
      min={props.min}
      max={props.max}
      step={props.step ?? 'any'}
      aria-label={props['aria-label']}
      onChange={(e) => {
        setDraft(e.target.value);
        const t = e.target.value.trim();
        if (t === '') return props.onChange(undefined);
        const n = Number(t);
        if (Number.isFinite(n)) props.onChange(props.integer ? Math.round(n) : n);
      }}
    />
  );
}

/** A slider with its value in a small pill on the right. */
export function Slider(props: {
  id?: string;
  value: number;
  min: number;
  max: number;
  step?: number | 'any';
  onChange: (v: number) => void;
  unit?: string;
  disabled?: boolean;
  'aria-label'?: string;
}) {
  const fill = ((props.value - props.min) / (props.max - props.min || 1)) * 100;
  return (
    <div className="slider">
      <input
        id={props.id}
        type="range"
        min={props.min}
        max={props.max}
        step={props.step ?? 'any'}
        value={props.value}
        disabled={props.disabled}
        aria-label={props['aria-label']}
        style={{ ['--fill' as string]: `${fill}%` }}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      <span className="pill mono">
        {Number.isInteger(props.value) ? props.value : props.value.toFixed(1)}
        {props.unit ?? ''}
      </span>
    </div>
  );
}

/** A labelled value with minus and plus buttons, like the size rows of a builder. */
export function Stepper(props: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  canDec: boolean;
  canInc: boolean;
}) {
  return (
    <div className="stepper">
      <span>{props.label}</span>
      <button
        className="step-btn"
        onClick={() => props.onChange(props.value - 1)}
        disabled={!props.canDec}
        aria-label={`Less ${props.label.toLowerCase()}`}
      >
        <Minus size={14} />
      </button>
      <span className="mono step-val">{props.value}</span>
      <button
        className="step-btn"
        onClick={() => props.onChange(props.value + 1)}
        disabled={!props.canInc}
        aria-label={`More ${props.label.toLowerCase()}`}
      >
        <Plus size={14} />
      </button>
    </div>
  );
}

export function Select(props: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly { value: string; label: string; group?: string }[];
  placeholder?: string;
  mono?: boolean;
  'aria-label'?: string;
}) {
  const groups = new Map<string, { value: string; label: string }[]>();
  for (const o of props.options) {
    const g = o.group ?? '';
    groups.set(g, [...(groups.get(g) ?? []), o]);
  }
  return (
    <div className="select">
      <select
        id={props.id}
        className={props.mono ? 'mono' : ''}
        value={props.value}
        aria-label={props['aria-label']}
        onChange={(e) => props.onChange(e.target.value)}
      >
        {props.placeholder !== undefined ? <option value="">{props.placeholder}</option> : null}
        {[...groups.entries()].map(([g, opts]) =>
          g === '' ? (
            opts.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))
          ) : (
            <optgroup key={g} label={g}>
              {opts.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ),
        )}
      </select>
      <ChevronDown size={16} className="select-caret" aria-hidden="true" />
    </div>
  );
}

/** A titled group inside the inspector. */
export function Section(props: {
  title?: string;
  aside?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="section" data-testid={props.testId}>
      {props.title || props.aside ? (
        <header className="section-head">
          {props.title ? <h3>{props.title}</h3> : <span />}
          {props.aside}
        </header>
      ) : null}
      <div className="section-body">{props.children}</div>
    </section>
  );
}
