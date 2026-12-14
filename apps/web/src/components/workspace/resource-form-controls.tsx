'use client';

import { useId, useState } from 'react';
import { cn } from 'cn';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';

/** Identifiers are typed in mono. Placeholders stay faint so an example never reads as a filled-in value. */
export const MONO_INPUT = 'font-mono text-[13px] placeholder:text-muted-foreground/55 md:text-[13px]';

/* ------------------------------------------------------------------ */
/* Form controls                                                       */
/* ------------------------------------------------------------------ */

const CUSTOM_SENTINEL = '__custom__';

export interface PresetOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function PresetSelectField({
  label,
  hint,
  value,
  options,
  onChange,
  disabled,
  customInputProps,
}: {
  label: string;
  hint?: string;
  value: string;
  options: readonly PresetOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  customInputProps?: {
    type?: 'text' | 'number';
    min?: number;
    max?: number;
    placeholder?: string;
    required?: boolean;
  };
}) {
  const selectId = useId();
  const isPreset = options.some(option => option.value === value);
  const [customMode, setCustomMode] = useState(!isPreset);
  const showCustom = customMode || !isPreset;
  const selectValue = showCustom ? CUSTOM_SENTINEL : value;
  const inputType = customInputProps?.type ?? 'number';

  return (
    <div className="grid min-w-0 gap-1.5 text-[13px] font-medium text-foreground">
      <label htmlFor={selectId}>{label}</label>
      <div className="grid gap-2">
        <NativeSelect
          id={selectId}
          value={selectValue}
          disabled={disabled}
          onChange={event => {
            const next = event.target.value;
            if (next === CUSTOM_SENTINEL) {
              setCustomMode(true);
            } else {
              setCustomMode(false);
              onChange(next);
            }
          }}
        >
          {options.map(option => (
            <NativeSelectOption key={option.value} value={option.value} disabled={option.disabled && option.value !== value}>
              {option.label}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value={CUSTOM_SENTINEL}>Custom…</NativeSelectOption>
        </NativeSelect>
        {showCustom && (
          <Input
            type={inputType}
            inputMode={inputType === 'number' && (customInputProps?.min === undefined || customInputProps.min >= 0) ? 'numeric' : undefined}
            step={inputType === 'number' ? 1 : undefined}
            min={customInputProps?.min}
            max={customInputProps?.max}
            required={customInputProps?.required}
            disabled={disabled}
            aria-label={`${label} (custom)`}
            placeholder={customInputProps?.placeholder}
            autoComplete={inputType === 'text' ? 'off' : undefined}
            autoCapitalize={inputType === 'text' ? 'none' : undefined}
            spellCheck={inputType === 'text' ? false : undefined}
            className={MONO_INPUT}
            value={value}
            onChange={event => onChange(event.target.value)}
          />
        )}
      </div>
      {hint && <span className="text-xs font-normal leading-relaxed text-muted-foreground">{hint}</span>}
    </div>
  );
}

export function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={cn(
      'flex items-start gap-2.5 rounded-md border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors',
      disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/40',
    )}>
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={event => onChange(event.target.checked)}
      />
      <span className="grid gap-0.5">
        <span className="font-medium leading-snug text-foreground">{label}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}
