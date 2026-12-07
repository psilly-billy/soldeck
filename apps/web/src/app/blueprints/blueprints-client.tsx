'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Layers, Rocket } from 'lucide-react';
import { BLUEPRINT_CATALOG, type BlueprintCategory, type BlueprintDefinition } from '@soldeck/core';
import type { BlueprintTargetOptions } from '@/blueprint-targets';
import { PageHeading } from '@/components/page-heading';
import { Sensitive } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import { BlueprintLaunchSheet } from '@/components/workspace/blueprint-launch-sheet';
import { BLUEPRINT_CATEGORY_LABELS, blueprintDescription } from '@/components/workspace/blueprints-model';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { fetchJson } from '@/lib/api';
import { deployHref, legacyEnvironmentHref, workspaceHref } from '@/lib/workspace-urls';

const CATEGORIES: readonly ('all' | BlueprintCategory)[] = [
  'all', 'applications', 'automation', 'content', 'analytics', 'ai',
];

export function BlueprintsClient({
  options,
  initialTargetId = null,
  initialEnvironmentId = null,
  from = null,
  onNavigate,
}: {
  options: BlueprintTargetOptions;
  initialTargetId?: string | null;
  /** Environment of `initialTargetId` to preselect, for example when coming from Deploy → From a template. */
  initialEnvironmentId?: string | null;
  /** Surface the visitor arrived from (`deploy` links back to Deploy instead of the workspace). */
  from?: 'deploy' | null;
  onNavigate: (href: string) => void;
}) {
  const [catalog, setCatalog] = useState<readonly BlueprintDefinition[]>(BLUEPRINT_CATALOG);
  const [category, setCategory] = useState<'all' | BlueprintCategory>('all');
  const [selected, setSelected] = useState<BlueprintDefinition | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<{ blueprints: BlueprintDefinition[] }>('/api/blueprints', { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted && Array.isArray(data.blueprints) && data.blueprints.length > 0) {
          setCatalog(data.blueprints);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const visible = useMemo(
    () => (category === 'all' ? catalog : catalog.filter(item => item.category === category)),
    [catalog, category],
  );

  const scopedTarget = useMemo(
    () => (initialTargetId ? options.targets.find(target => target.id === initialTargetId) ?? null : null),
    [initialTargetId, options.targets],
  );
  const scopedEnvironment = useMemo(() => {
    if (!scopedTarget) return null;
    if (initialEnvironmentId) {
      const matched = scopedTarget.environments.find(env => env.id === initialEnvironmentId);
      if (matched) return matched;
    }
    if (scopedTarget.defaultEnvironmentId) {
      return scopedTarget.environments.find(env => env.id === scopedTarget.defaultEnvironmentId) ?? null;
    }
    return scopedTarget.environments[0] ?? null;
  }, [initialEnvironmentId, scopedTarget]);

  const backHref = scopedTarget
    ? (from === 'deploy' && scopedEnvironment
      ? deployHref(scopedTarget.id, scopedEnvironment.id)
      : workspaceHref(scopedTarget.id, scopedEnvironment?.id))
    : null;
  const backLabel = from === 'deploy' && scopedEnvironment ? 'Back to Deploy' : 'Back to workspace';

  return (
    <div className="mx-auto grid max-w-6xl gap-6">
      <PageHeading
        title="Blueprints"
        description="Ready-to-use GCP infrastructure starters. Pick a blueprint, then choose the GCP project and environment where you want to launch it."
      >
        <StatusPill tone="neutral">
          {options.targets.length} connected {options.targets.length === 1 ? 'project' : 'projects'}
        </StatusPill>
      </PageHeading>

      {scopedTarget && backHref && (
        <Panel
          role="region"
          aria-label="Launch context"
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
        >
          <p className="text-muted-foreground">
            Launching into{' '}
            <span className="font-mono font-medium text-foreground">
              <Sensitive value={scopedTarget.projectId} what="project ID" kind="project-id" />
              {scopedEnvironment ? ` / ${scopedEnvironment.name}` : ''}
            </span>
          </p>
          <Link href={backHref} className={buttonVariants({ variant: 'outline', size: 'xs' })}>
            <ArrowLeft className="size-3" aria-hidden="true" />
            {backLabel}
          </Link>
        </Panel>
      )}

      <InlineAlert tone="info">
        Blueprints provision infrastructure only. Application software is not installed automatically.
      </InlineAlert>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Blueprint categories">
        {CATEGORIES.map(cat => (
          <Button
            key={cat}
            type="button"
            size="xs"
            variant={category === cat ? 'default' : 'outline'}
            aria-pressed={category === cat}
            onClick={() => setCategory(cat)}
          >
            {BLUEPRINT_CATEGORY_LABELS[cat]}
          </Button>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {visible.map(blueprint => (
          <Panel key={blueprint.id} className="flex flex-col justify-between gap-4 p-5">
            <div className="grid gap-2.5">
              <div className="grid gap-1">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Layers className="size-4 text-muted-foreground" aria-hidden="true" />
                  {blueprint.name}
                </h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusPill tone="neutral">{BLUEPRINT_CATEGORY_LABELS[blueprint.category]}</StatusPill>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-muted-foreground">
                {blueprintDescription(blueprint)}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {blueprint.costEstimate.notes}
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" onClick={() => setSelected(blueprint)}>
                <Rocket className="size-3.5" aria-hidden="true" />
                Configure &amp; launch
              </Button>
            </div>
          </Panel>
        ))}
      </div>

      <BlueprintLaunchSheet
        blueprint={selected}
        targets={options.targets}
        initialTargetId={initialTargetId}
        initialEnvironmentId={initialEnvironmentId}
        onOpenChange={open => { if (!open) setSelected(null); }}
        onLaunched={(environmentId, _response, targetId) => {
          const resolvedTargetId = targetId
            || options.targets.find(target => target.environments.some(env => env.id === environmentId))?.id;
          onNavigate(
            resolvedTargetId
              ? workspaceHref(resolvedTargetId, environmentId, { tab: 'activity' })
              : legacyEnvironmentHref(environmentId, { tab: 'activity' }),
          );
        }}
      />
    </div>
  );
}

export function BlueprintsPageClient({
  options,
  initialTargetId = null,
  initialEnvironmentId = null,
  from = null,
}: {
  options: BlueprintTargetOptions;
  initialTargetId?: string | null;
  initialEnvironmentId?: string | null;
  from?: 'deploy' | null;
}) {
  const router = useRouter();
  return (
    <BlueprintsClient
      options={options}
      initialTargetId={initialTargetId}
      initialEnvironmentId={initialEnvironmentId}
      from={from}
      onNavigate={href => router.push(href)}
    />
  );
}
