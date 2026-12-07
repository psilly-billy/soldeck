'use client';

import { ShieldAlert } from 'lucide-react';
import type { JobDetail, JobMutationConfirmation } from '@soldeck/core';
import { Input } from '@/components/ui/input';

export function buildJobConfirmation(
  detail: JobDetail,
  externalWriteConfirmed: boolean,
  protectedInputs: Record<string, string>,
): JobMutationConfirmation {
  return {
    ...(detail.capability.requiresExternalWriteConfirmation ? { externalWriteConfirmed } : {}),
    protectedEnvironmentConfirmations: detail.protectedEnvironments.map(env => ({
      environmentId: env.id,
      confirmationText: protectedInputs[env.id] ?? '',
    })),
  };
}

export function isJobConfirmationComplete(
  detail: JobDetail,
  externalWriteConfirmed: boolean,
  protectedInputs: Record<string, string>,
): boolean {
  if (detail.capability.requiresExternalWriteConfirmation && !externalWriteConfirmed) return false;
  return detail.protectedEnvironments.every(env => (protectedInputs[env.id] ?? '') === env.name);
}

export function JobConfirmationFields({
  detail,
  actionLabel,
  externalWriteConfirmed,
  onExternalWriteChange,
  protectedInputs,
  onProtectedInputChange,
  disabled,
}: {
  detail: JobDetail;
  actionLabel: string;
  externalWriteConfirmed: boolean;
  onExternalWriteChange: (checked: boolean) => void;
  protectedInputs: Record<string, string>;
  onProtectedInputChange: (environmentId: string, value: string) => void;
  disabled?: boolean;
}) {
  if (!detail.capability.requiresExternalWriteConfirmation && detail.protectedEnvironments.length === 0) {
    return null;
  }

  return (
    <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
      {detail.capability.requiresExternalWriteConfirmation && (
        <label className="flex items-start gap-2 text-foreground">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={externalWriteConfirmed}
            disabled={disabled}
            onChange={event => onExternalWriteChange(event.target.checked)}
          />
          <span>I authorize Soldeck to {actionLabel} on this external Cloud Run Job in GCP.</span>
        </label>
      )}

      {detail.protectedEnvironments.length > 0 && (
        <p className="leading-relaxed text-muted-foreground">
          {detail.protectedEnvironments.length === 1
            ? <>This project also hosts the protected environment <code className="font-mono text-foreground">{detail.protectedEnvironments[0].name}</code>. Type its name to confirm a change that affects the whole project.</>
            : <>This project also hosts the protected environments {detail.protectedEnvironments.map((env, index) => (
              <span key={env.id}>{index > 0 && ', '}<code className="font-mono text-foreground">{env.name}</code></span>
            ))}. Type each name to confirm a change that affects the whole project.</>}
        </p>
      )}
      {detail.protectedEnvironments.map(env => (
        <label key={env.id} className="grid gap-1 font-medium text-foreground">
          <span className="flex items-center gap-1.5">
            <ShieldAlert className="size-3.5 text-warning" aria-hidden="true" />
            Type <code className="font-mono">{env.name}</code> to confirm Protected Environment
          </span>
          <Input
            aria-label={`Type ${env.name} to confirm Protected Environment`}
            value={protectedInputs[env.id] ?? ''}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
            onChange={event => onProtectedInputChange(env.id, event.target.value)}
          />
        </label>
      ))}
    </div>
  );
}
