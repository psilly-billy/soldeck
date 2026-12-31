'use client';

/**
 * Read-only summary of a service's domain caching and the "Clear the cache" operation, shown
 * alongside its load balancer domains on the service detail page.
 */
import { useState } from 'react';
import { Layers, LoaderCircle, RotateCw } from 'lucide-react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import {
  CDN_CACHE_MODES,
  CDN_CLEAR_NOTE,
  cdnClearPartlyMessage,
  cdnLifetime,
  cdnLifetimeWords,
  type CdnCacheClearResponse,
  type ServiceCdn,
} from './cdn-model';

const CLEAR_CACHE_DESCRIPTION = "Google drops every cached copy for this service's domains. The next visitors are served by the service again. Google limits how often you can clear the cache; if it refuses, wait a minute and try again.";

export function ServiceCdnSummary({
  resourceId,
  cdn,
  applied,
  pendingNote,
  clearDisabledReason,
}: {
  resourceId: string;
  cdn: ServiceCdn;
  /** True only when the applied settings have caching on; controls whether "Clear the cache" is shown. */
  applied: boolean;
  /** Shown when saved caching changes are waiting to be applied. */
  pendingNote?: string | null;
  /** Why "Clear the cache" is disabled (missing permission or disconnected), or null. */
  clearDisabledReason?: string | null;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearOutcome, setClearOutcome] = useState<{ partial: boolean; text: string } | null>(null);
  const lifetime = cdnLifetime(cdn);

  async function clearCache() {
    setClearing(true);
    try {
      const response = await sendWithOverrides<CdnCacheClearResponse>(
        `/api/services/managed/${encodeURIComponent(resourceId)}/cache-clear`,
      );
      setConfirmOpen(false);
      if (response?.notCleared?.length) {
        setClearOutcome({
          partial: true,
          text: response.message || cdnClearPartlyMessage(response.hosts ?? [], response.notCleared),
        });
      } else {
        setClearOutcome({ partial: false, text: CDN_CLEAR_NOTE });
      }
    } catch (failure) {
      if (isOverrideCancelled(failure)) {
        setConfirmOpen(false);
        return;
      }
      throw new Error(errorMessage(failure, 'Could not clear the cache. Try again.'), { cause: failure });
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="grid gap-2.5 border-t border-border pt-3.5" data-testid="service-cdn-summary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Layers className="size-3.5 text-muted-foreground" aria-hidden="true" />
          Caching
        </h4>
        {applied && (
          <GatedButton
            type="button"
            size="xs"
            variant="outline"
            reason={clearDisabledReason}
            disabled={clearing}
            aria-busy={clearing || undefined}
            data-testid="cdn-clear-button"
            onClick={() => {
              setClearOutcome(null);
              setConfirmOpen(true);
            }}
          >
            {clearing
              ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              : <RotateCw className="size-3.5" aria-hidden="true" />}
            {clearing ? 'Clearing cache…' : 'Clear the cache'}
          </GatedButton>
        )}
      </div>

      {pendingNote && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-cdn-pending">
          {pendingNote}
        </p>
      )}

      <p className="text-xs leading-relaxed text-foreground" data-testid="service-cdn-mode">
        {CDN_CACHE_MODES[cdn.cache].label}.
      </p>

      {lifetime !== null && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-cdn-lifetime">
          Keep copies for: {cdnLifetimeWords(lifetime)}.
        </p>
      )}

      {clearOutcome && (
        <InlineAlert
          tone={clearOutcome.partial ? 'warning' : 'success'}
          title={clearOutcome.partial ? 'Cache partly cleared' : 'Cache cleared'}
        >
          <span data-testid={clearOutcome.partial ? 'service-cdn-clear-partial' : 'service-cdn-clear-success'}>
            {clearOutcome.text}
          </span>
        </InlineAlert>
      )}

      {applied && (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Clear the cache?"
          description={CLEAR_CACHE_DESCRIPTION}
          confirmLabel="Clear the cache"
          pendingLabel="Clearing cache…"
          onConfirm={clearCache}
        />
      )}
    </div>
  );
}
