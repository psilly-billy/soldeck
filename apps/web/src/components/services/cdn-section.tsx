'use client';

/**
 * The service form's "Caching" section: optional Cloud CDN caching on the service's domains on the
 * environment's load balancer.
 *
 * Only enabled when the service is Public and has at least one domain: cached answers are served
 * without asking the service, which would defeat sign-in. Always sends an explicit `cdn` value
 * (object or null) on save.
 */
import { useId } from 'react';
import { Layers } from 'lucide-react';
import { cn } from 'cn';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Field, InlineAlert } from '@/components/workspace/primitives';
import {
  CDN_CACHE_MODES,
  CDN_CLEARED_MESSAGES,
  CDN_NOTE,
  CDN_UNIT_OPTIONS,
  cdnDisabledReason,
  cdnLifetimeProblem,
  type CdnCacheMode,
  type CdnClearedReason,
  type CdnFormValues,
  type CdnLifetimeUnit,
} from './cdn-model';

const CACHE_MODES: readonly CdnCacheMode[] = ['static', 'marked'];

export function CdnSection({
  values,
  hasDomains,
  isPublic,
  hasFirewall,
  clearedReason,
  disabled,
  onChange,
}: {
  values: CdnFormValues;
  /** True when the service is not Internal and has at least one domain entered. */
  hasDomains: boolean;
  /** True when "Who can reach it" is Public. */
  isPublic: boolean;
  /** True when firewall rules are set on this service. */
  hasFirewall: boolean;
  /** Why caching was turned off automatically, or null. */
  clearedReason: CdnClearedReason | null;
  disabled?: boolean;
  onChange: (next: CdnFormValues) => void;
}) {
  const modeGroupName = useId();
  const switchLabelId = useId();
  const ineligibleReason = cdnDisabledReason({ hasDomains, isPublic, hasFirewall });
  // Keep the switch clickable when already on so the user can turn caching off to resolve a conflict.
  const switchDisabled = Boolean(disabled) || (ineligibleReason !== null && !values.enabled);
  const controlsDisabled = Boolean(disabled) || ineligibleReason !== null;
  const lifetimeProblem = values.enabled && values.cache === 'static'
    ? cdnLifetimeProblem(values.lifetimeValue, values.lifetimeUnit)
    : null;

  return (
    <section
      aria-label="Caching"
      data-testid="cdn-section"
      className="grid gap-3.5 rounded-xl border border-border/80 bg-muted/15 p-3.5 sm:col-span-2"
    >
      <div className="grid gap-1">
        <h3 className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
          <Layers className="size-3.5 text-muted-foreground" aria-hidden="true" />
          Caching
          <span className="font-normal text-muted-foreground">(optional)</span>
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Google keeps copies of answers close to visitors and serves them without asking the service. Only requests through your
          domains are cached; the <span className="font-mono">run.app</span> address is never cached.
        </p>
      </div>

      {clearedReason && (
        <p className="text-xs leading-relaxed text-muted-foreground" role="status" data-testid="cdn-cleared-notice">
          {CDN_CLEARED_MESSAGES[clearedReason]}
        </p>
      )}

      {ineligibleReason && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="cdn-disabled-reason">
          {ineligibleReason}
        </p>
      )}

      <div
        className={cn(
          'flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-card px-3 py-2.5',
          switchDisabled && 'opacity-65',
        )}
      >
        <span id={switchLabelId} className="text-sm font-medium text-foreground">
          Cache answers on its domains
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={values.enabled}
          aria-labelledby={switchLabelId}
          disabled={switchDisabled}
          data-testid="cdn-enabled-switch"
          onClick={() => onChange({ ...values, enabled: !values.enabled })}
          className={cn(
            'inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            values.enabled ? 'bg-primary' : 'bg-muted-foreground/30',
            switchDisabled ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-5 rounded-full bg-background shadow-sm transition-transform',
              values.enabled && 'translate-x-5',
            )}
          />
        </button>
      </div>

      {values.enabled && (
        <div className={cn('grid gap-3.5', controlsDisabled && 'opacity-65')}>
          <fieldset className="grid min-w-0 gap-2" disabled={controlsDisabled}>
            <legend className="text-[13px] font-medium text-foreground">What to cache</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {CACHE_MODES.map(mode => {
                const option = CDN_CACHE_MODES[mode];
                const selected = values.cache === mode;
                return (
                  <label
                    key={mode}
                    className={cn(
                      'flex items-start gap-2.5 rounded-xl border bg-card px-3 py-2.5 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                      controlsDisabled ? 'cursor-not-allowed' : 'cursor-pointer',
                      selected ? 'border-primary ring-1 ring-primary' : 'border-border hover:border-foreground/30',
                    )}
                  >
                    <input
                      type="radio"
                      name={modeGroupName}
                      value={mode}
                      checked={selected}
                      disabled={controlsDisabled}
                      data-testid={`cdn-mode-${mode}`}
                      onChange={() => onChange({ ...values, cache: mode })}
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                    />
                    <span className="grid min-w-0 gap-0.5">
                      <span className="font-medium leading-snug text-foreground">{option.label}</span>
                      <span className="text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {values.cache === 'static' && (
            <Field
              label="Keep copies for"
              hint={lifetimeProblem
                ? <span className="text-destructive" data-testid="cdn-lifetime-error">{lifetimeProblem}</span>
                : 'How long Google keeps a cached file when the service does not say (1 minute to 24 hours). Default is 1 hour.'}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  value={values.lifetimeValue}
                  disabled={controlsDisabled}
                  aria-label="Keep copies for"
                  aria-invalid={lifetimeProblem !== null || undefined}
                  className="w-28 font-mono text-[13px]"
                  data-testid="cdn-lifetime-value"
                  onChange={event => onChange({ ...values, lifetimeValue: event.target.value })}
                />
                <NativeSelect
                  aria-label="Keep copies for unit"
                  value={values.lifetimeUnit}
                  disabled={controlsDisabled}
                  data-testid="cdn-lifetime-unit"
                  onChange={event => onChange({ ...values, lifetimeUnit: event.target.value as CdnLifetimeUnit })}
                >
                  {CDN_UNIT_OPTIONS.map(option => (
                    <NativeSelectOption key={option.value} value={option.value}>{option.label}</NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </Field>
          )}

          <InlineAlert tone="info" title="Before turning caching on">
            <span data-testid="cdn-note">{CDN_NOTE}</span>
          </InlineAlert>
        </div>
      )}
    </section>
  );
}
