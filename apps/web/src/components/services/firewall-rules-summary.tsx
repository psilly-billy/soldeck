'use client';

/**
 * Read-only summary of a service's domain firewall rules, shown alongside its load balancer domains
 * on the service detail page.
 */
import { Shield } from 'lucide-react';
import { InlineAlert } from '@/components/workspace/primitives';
import type { ServiceFirewall } from '../../../../../packages/core/src/service-firewall';
import {
  FIREWALL_RUN_APP_NOTE,
  formatFirewallOtherwise,
  formatFirewallRateLimit,
  formatFirewallRuleInWords,
} from './firewall-rules-model';

export function ServiceFirewallSummary({
  firewall,
  domainsOnly,
  pendingNote,
}: {
  firewall: ServiceFirewall;
  domainsOnly: boolean;
  /** Shown when saved firewall changes are waiting to be applied. */
  pendingNote?: string | null;
}) {
  return (
    <div className="grid gap-2.5 border-t border-border pt-3.5" data-testid="service-firewall-summary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />
          Firewall rules
        </h4>
      </div>

      {pendingNote && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-firewall-pending">
          {pendingNote}
        </p>
      )}

      {firewall.rules.length > 0 && (
        <ol className="grid list-decimal gap-1 pl-5 text-xs leading-relaxed text-foreground" data-testid="service-firewall-rules">
          {firewall.rules.map((rule, index) => (
            <li key={index} className="break-words">
              {formatFirewallRuleInWords(rule)}
            </li>
          ))}
        </ol>
      )}

      <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-firewall-otherwise">
        {formatFirewallOtherwise(firewall.otherwise)}.
      </p>

      {firewall.rateLimit !== undefined && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-firewall-rate-limit">
          Request limit: {formatFirewallRateLimit(firewall.rateLimit)}.
        </p>
      )}

      {!domainsOnly && (
        <InlineAlert tone="warning" title="Your run.app address skips these rules">
          <span data-testid="service-firewall-run-app-warning">{FIREWALL_RUN_APP_NOTE}</span>
        </InlineAlert>
      )}
    </div>
  );
}
