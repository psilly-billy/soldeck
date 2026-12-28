'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, Info, LoaderCircle, Power, PowerOff } from 'lucide-react';
import { GOOGLE_CLOUD_TERMS_URL, type ApiMutationResult } from '@soldeck/core';
import { ApiError, errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { GoogleAccountNote, useConsoleHref } from '@/components/google-account';
import { Sensitive } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { InlineAlert } from './primitives';

interface ApiErrorPayload {
  error?: string;
  code?: string;
  details?: {
    serviceName?: string;
    projectId?: string;
    requiredPermission?: string;
    recommendedRole?: string;
    gcloudCommand?: string;
    dependentServices?: string[];
    /** Google's page for accepting its terms (code `terms_not_accepted`). */
    termsUrl?: string;
  };
}

/** Only Google's own pages are linked from a refusal. */
function googleTermsUrl(url: string | undefined): string | null {
  return url && /^https:\/\/console\.(?:developers|cloud)\.google\.com\//.test(url) ? url : null;
}

/**
 * Turns one Google Cloud API on or off as the signed-in Google account. Nothing is locked: when
 * something still uses the API the server asks "Are you sure?" (`api_in_use`) and Google decides
 * the rest.
 */
export function ApiMutationDialog({
  open,
  onOpenChange,
  action,
  targetId,
  projectId,
  serviceName,
  caution = null,
  intro,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: 'enable' | 'disable';
  targetId: string;
  projectId: string;
  serviceName: string;
  /** What still uses this API (from the API list), shown before disabling it, or null. */
  caution?: string | null;
  /** Shown under the dialog's title (for example whose proposal this is, when an AI agent proposed it). */
  intro?: ReactNode;
  onCompleted: (result: ApiMutationResult) => void;
}) {
  const consoleHref = useConsoleHref();
  const [serviceConfirm, setServiceConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<ApiErrorPayload | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    if (!open) return;
    setServiceConfirm('');
    setError(null);
    setCopiedCmd(false);
  }, [open, action, targetId, serviceName]);

  const disableConfirmComplete = action !== 'disable' || serviceConfirm === serviceName;
  const canSubmit = !submitting && disableConfirmComplete;

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      setCopiedCmd(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);

    const body: Record<string, unknown> = {
      serviceName,
      ...(action === 'disable' ? { serviceNameConfirmation: serviceConfirm } : {}),
    };

    try {
      const result = await sendWithOverrides<ApiMutationResult>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/apis/${action}`,
        body,
      );
      onCompleted(result);
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      const payload = err instanceof ApiError && err.body && typeof err.body === 'object'
        ? err.body as ApiMutationResult & ApiErrorPayload
        : null;
      // Google did not confirm in time: the outcome is reported like a result, to refresh before retrying.
      if (err instanceof ApiError && err.status === 503 && payload?.status === 'unknown') {
        onCompleted(payload);
        onOpenChange(false);
        return;
      }
      setError({ ...(payload ?? {}), error: errorMessage(err, `Could not ${action} ${serviceName}.`) });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {action === 'enable' ? (
                <Power className="size-4 text-primary" aria-hidden="true" />
              ) : (
                <PowerOff className="size-4 text-destructive" aria-hidden="true" />
              )}
              {action === 'enable' ? 'Enable Google Cloud API' : 'Disable Google Cloud API'}
            </DialogTitle>
            <DialogDescription>
              {action === 'enable' ? (
                <>
                  Enable <code className="font-mono text-foreground">{serviceName}</code> on GCP project{' '}
                  <code className="font-mono text-foreground"><Sensitive value={projectId} what="project ID" kind="project-id" /></code> as your Google account.
                </>
              ) : (
                <>
                  Disable <code className="font-mono text-foreground">{serviceName}</code> on GCP project{' '}
                  <code className="font-mono text-foreground"><Sensitive value={projectId} what="project ID" kind="project-id" /></code>. Dependent APIs will not be force-disabled.
                </>
              )}
            </DialogDescription>
          </DialogHeader>

          {intro}

          {action === 'disable' && caution && (
            <InlineAlert tone="warning" title="In use">
              <span className="flex items-start gap-2">
                <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{caution}</span>
              </span>
            </InlineAlert>
          )}

          {action === 'disable' && (
            <label className="grid gap-1 text-xs font-medium text-foreground">
              <span>
                Type <code className="font-mono font-semibold">{serviceName}</code> to confirm disabling this API
              </span>
              <Input
                aria-label="Confirm service name"
                value={serviceConfirm}
                disabled={submitting}
                placeholder={serviceName}
                autoComplete="off"
                className="font-mono text-xs"
                onChange={event => setServiceConfirm(event.target.value)}
              />
            </label>
          )}

          {error && (
            <InlineAlert tone="danger" title={error.error ?? 'Could not change API'}>
              <div className="grid gap-2 text-xs">
                {error.code === 'terms_not_accepted' && (
                  <p>
                    <a href={consoleHref(googleTermsUrl(error.details?.termsUrl) ?? GOOGLE_CLOUD_TERMS_URL)} target="_blank" rel="noopener noreferrer"
                      className={buttonVariants({ variant: 'outline', size: 'xs' })} data-testid="api-terms-link">
                      Open Google&apos;s terms page<ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                    <GoogleAccountNote className="mt-1 text-xs text-muted-foreground" />
                  </p>
                )}
                {error.details?.requiredPermission && (
                  <p>
                    Missing permission: <code className="font-mono">{error.details.requiredPermission}</code>
                    {error.details.recommendedRole && (
                      <> (recommended role: <code className="font-mono">{error.details.recommendedRole}</code>)</>
                    )}
                  </p>
                )}
                {error.details?.dependentServices && error.details.dependentServices.length > 0 && (
                  <p>
                    Dependent APIs still enabled:{' '}
                    <code className="font-mono">{error.details.dependentServices.join(', ')}</code>.
                    Disable dependent APIs first before disabling <code className="font-mono">{serviceName}</code>.
                  </p>
                )}
                {error.details?.gcloudCommand && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background/80 px-2.5 py-1.5 font-mono text-[11px]">
                    <span className="break-all">{error.details.gcloudCommand}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void copyCommand(error.details!.gcloudCommand!)}
                    >
                      {copiedCmd ? <Check className="size-3" /> : <Copy className="size-3" />}
                    </Button>
                  </div>
                )}
              </div>
            </InlineAlert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={action === 'disable' ? 'destructive' : 'default'}
              disabled={!canSubmit}
            >
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              {action === 'enable' ? 'Enable API' : 'Disable API'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
