'use client';

import { CircleDollarSign } from 'lucide-react';
import { cn } from 'cn';
import {
  COST_ESTIMATE_EXCLUDES, describeStorageGrowth, estimateCosts, formatMonthly, GCP_PRICES_AS_OF, isUnpriced,
  PRICING_CALCULATOR_URL, type CostedResource, type ResourceCost, type UnpricedResource,
} from '../../../../../packages/core/src/cost-estimate';

const KIND_LABEL: Record<CostedResource['resourceType'] | 'alert', string> = {
  service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic', alert: 'Alert',
};

function ResourceCostRow({ cost, before, showName }: {
  cost: ResourceCost | UnpricedResource;
  before?: ResourceCost | UnpricedResource;
  showName: boolean;
}) {
  const title = showName ? `${KIND_LABEL[cost.resourceType]} ${cost.name}` : null;
  if (isUnpriced(cost)) {
    return (
      <li className="grid gap-0.5">
        {title && <span className="font-medium text-foreground">{title}</span>}
        <span>Soldeck has no prices for {cost.unpricedRegion}. Check Google&apos;s pricing calculator.</span>
      </li>
    );
  }
  const changed = before && !isUnpriced(before) && Math.round(before.monthlyUsd) !== Math.round(cost.monthlyUsd);
  const growth = cost.resourceType === 'database' ? describeStorageGrowth(cost) : null;
  return (
    <li className="grid gap-1">
      <span className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-foreground">{title ?? 'Estimate'}</span>
        <span className="font-semibold text-foreground" data-testid="cost-amount">
          {changed ? `${formatMonthly(before.monthlyUsd)} now, ${formatMonthly(cost.monthlyUsd)} after this change` : formatMonthly(cost.monthlyUsd)}
        </span>
      </span>
      {cost.lines.length > 0 && (
        <ul className="grid gap-0.5 pl-3">
          {cost.lines.map(line => (
            <li key={line.label} className="flex justify-between gap-3">
              <span>{line.label}</span>
              <span className="shrink-0 tabular-nums">{formatMonthly(line.monthlyUsd)}</span>
            </li>
          ))}
        </ul>
      )}
      {growth && <span className={cn(cost.storageGrowth?.limitGb === null && 'text-warning')}>{growth}</span>}
      <span>{cost.byUse}</span>
    </li>
  );
}

/**
 * "About $X a month" for what a form or launch would create, from Soldeck's bundled price table.
 * `before`: the resources as they are now, for an edit; a change in the fixed charge shows both.
 */
export function CostEstimatePanel({ resources, region, before, className }: {
  resources: readonly CostedResource[];
  region: string;
  before?: readonly CostedResource[];
  className?: string;
}) {
  const estimate = estimateCosts(resources, region);
  const previous = before ? estimateCosts(before, region) : null;
  const showNames = resources.length > 1;
  return (
    <section
      aria-label="Approximate monthly cost"
      className={cn('grid gap-2 rounded-lg border border-border bg-card/50 p-3.5 text-xs leading-relaxed text-muted-foreground', className)}
    >
      <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <CircleDollarSign size={14} aria-hidden="true" /> Approximate monthly cost
      </h4>
      <ul className="grid gap-2.5">
        {estimate.resources.map((cost, index) => (
          <ResourceCostRow key={`${cost.resourceType}-${cost.name}-${index}`} cost={cost} before={previous?.resources[index]} showName={showNames} />
        ))}
      </ul>
      {showNames && (
        <p className="flex justify-between gap-3 border-t border-border/70 pt-2 font-semibold text-foreground">
          <span>Total fixed charges{estimate.incomplete ? ' (without the resources Soldeck has no prices for)' : ''}</span>
          <span data-testid="cost-total">{formatMonthly(estimate.totalMonthlyUsd)}</span>
        </p>
      )}
      <p className="text-[11px]">
        Approximate, from Google&apos;s list prices of {GCP_PRICES_AS_OF} for {region}, in US dollars. Prices differ by region.{' '}
        {COST_ESTIMATE_EXCLUDES}{' '}
        <a href={PRICING_CALCULATOR_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2">
          Google&apos;s pricing calculator
        </a>
      </p>
    </section>
  );
}
