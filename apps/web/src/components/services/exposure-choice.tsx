'use client';

/**
 * "Who can reach it": step 3 of the Deploy flow and the access setting of a service, the same
 * control everywhere. Public needs the Google account's run.services.setIamPolicy permission;
 * without it the option stays visible, disabled, with the reason. Choosing Public on a service that is
 * not Public yet shows the confirmation the server requires.
 */
import { useId } from 'react';
import { cn } from 'cn';
import { CHOICE_CARD_TITLE, CHOICE_CARDS_CONTAINER, CHOICE_CARDS_GRID_3 } from '@/components/choice-cards';
import { EXPOSURE_HELP, EXPOSURE_OPTIONS, PUBLIC_ACCESS_STATEMENT, type ServiceExposure } from './service-exposure';

export function ExposureChoice({
  value, onChange, disabled = false, publicReason = null, confirmPublic, onConfirmPublicChange, help = EXPOSURE_HELP, publicWarning,
}: {
  value: ServiceExposure;
  onChange: (value: ServiceExposure) => void;
  disabled?: boolean;
  /** Why Public cannot be chosen by this user (`publicExposureGate`), or null. */
  publicReason?: string | null;
  /** The confirmation checkbox state. Shown while Public is chosen and `onConfirmPublicChange` is set. */
  confirmPublic?: boolean;
  onConfirmPublicChange?: (confirmed: boolean) => void;
  help?: string;
  /** What is at risk for this particular app while it is Public (a blueprint's `publicExposureWarning`). */
  publicWarning?: string;
}) {
  const name = useId();
  const helpId = useId();
  const confirmId = useId();
  return (
    <fieldset className={cn(CHOICE_CARDS_CONTAINER, 'grid min-w-0 gap-2 text-sm')} disabled={disabled} aria-describedby={helpId} data-testid="exposure-choice">
      <legend className="mb-1 font-medium">Who can reach it</legend>
      <p id={helpId} className="text-xs text-muted-foreground">{help}</p>
      <div className={cn(CHOICE_CARDS_GRID_3, 'gap-2')} data-testid="exposure-options">
        {EXPOSURE_OPTIONS.map(option => {
          // A user who may not choose Public still sees a service that already is Public as chosen.
          const gated = option.id === 'public' && Boolean(publicReason) && value !== 'public';
          const hintId = `${name}-${option.id}`;
          return (
            <label
              key={option.id}
              title={gated ? publicReason ?? undefined : undefined}
              data-gated={gated ? 'true' : undefined}
              className={cn(
                'flex items-start gap-2.5 rounded-xl border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                gated ? 'cursor-not-allowed border-dashed border-border text-muted-foreground'
                  : value === option.id ? 'cursor-pointer border-primary ring-1 ring-primary' : 'cursor-pointer border-border hover:border-foreground/30',
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.id}
                checked={value === option.id}
                disabled={gated}
                onChange={() => onChange(option.id)}
                aria-describedby={hintId}
                className="mt-0.5 size-4 accent-primary"
              />
              <span className="min-w-0">
                <span className={CHOICE_CARD_TITLE}>{option.label}</span>
                <span id={hintId} className="mt-0.5 block text-xs text-muted-foreground">
                  {option.description}
                  {gated && <span className="mt-1 block">{publicReason}</span>}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {value === 'public' && onConfirmPublicChange && (
        <label className="mt-1 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/5 px-3 py-2.5" data-testid="public-confirmation">
          <input
            id={confirmId}
            type="checkbox"
            checked={confirmPublic === true}
            onChange={event => onConfirmPublicChange(event.target.checked)}
            className="mt-0.5 size-4 accent-primary"
          />
          <span>
            <span className="block font-medium">{PUBLIC_ACCESS_STATEMENT}</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Soldeck lets everyone call this service (Google Cloud &quot;allUsers&quot;). Only choose this for something meant to be public, like a website.
            </span>
            {publicWarning && (
              <span className="mt-1.5 block text-xs font-medium text-foreground" data-testid="public-app-warning">{publicWarning}</span>
            )}
          </span>
        </label>
      )}
    </fieldset>
  );
}
