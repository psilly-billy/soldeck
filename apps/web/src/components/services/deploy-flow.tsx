'use client';

/**
 * The one Deploy flow of an environment, in four numbered steps:
 *
 * 1. Source: a GitHub repository or a container image. Blueprints (ready-made apps, or
 *    infrastructure for your own code) are a quiet footer link; `?source=template` still opens that panel.
 * 2. Repository or Image: what to deploy.
 * 3. Service: where to deploy it, a new service or a Soldeck-managed service of this environment,
 *    and for a new service who can reach it (`service-exposure.ts`, the same default for both sources).
 * 4. Review: a plain summary, the traffic choice and the confirmation.
 *
 * Source, target service and traffic choice are written to the URL (`?source=`, `?service=`,
 * `?traffic=none`) so the page can be shared and reloaded. Switching the environment reloads the
 * flow for that environment, so its Protected checks apply, and drops the service.
 */
import { useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Container, GitBranch, LayoutTemplate } from 'lucide-react';
import { cn } from 'cn';
import { CHOICE_CARD_TITLE, CHOICE_CARDS_CONTAINER, CHOICE_CARDS_GRID_2 } from '@/components/choice-cards';
import { buttonVariants } from '@/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { billingOffDetail, billingOffTitle, type ProjectBillingOff } from '@/lib/billing-state';
import { blueprintsHref, deployHref, projectHref, resourceDetailHref, type DeploySource } from '@/lib/workspace-urls';
import { ContainerImageDeploy } from './container-image-deploy';
import { DeployStep } from './deploy-step';
import { NEW_SERVICE_TARGET, NO_TRAFFIC_PARAM, type DeployTargetId, type DeployTargetService } from './deploy-target';
import { GitHubAppNotSetUp } from './github-app-not-set-up';
import { GitHubDeployForm } from './github-deploy-form';
import { keptExposureSentence } from './service-exposure';

export interface DeployEnvironmentOption {
  id: string;
  name: string;
  protectionTier: 'standard' | 'protected';
}

const SOURCES: { id: DeploySource; title: string; description: string; icon: typeof GitBranch }[] = [
  { id: 'github', title: 'GitHub repository', description: 'Build a branch and deploy it.', icon: GitBranch },
  { id: 'image', title: 'Container image', description: 'An image from Artifact Registry, or a public one from Docker Hub, ghcr.io or quay.io, by tag or digest.', icon: Container },
];

export function DeployFlow({
  cloudTargetId, region, environmentId, environments, initialSource = 'github', protectedName, reviewChanges = false, canInstall, githubSetup, githubUnavailable,
  services = [], initialTarget = NEW_SERVICE_TARGET, initialPromote = true, targetNotice, billingOff = null,
}: {
  cloudTargetId: string;
  /** The project's region: where a new service goes, and the prices its cost estimate uses. */
  region?: string;
  environmentId: string;
  /** Environments of the project, for the environment picker. Must include the current one. */
  environments: DeployEnvironmentOption[];
  initialSource?: DeploySource;
  /** Environment name when it is Protected. */
  protectedName?: string;
  /** The environment reviews changes to resources, so creating a new service waits for approval in the workspace. */
  reviewChanges?: boolean;
  /** May connect another GitHub account (the GitHub App is set up). */
  canInstall: boolean;
  /** `?githubSetup=` from the GitHub App setup return. */
  githubSetup?: string;
  /** Why the GitHub source cannot be used here (no GitHub App on this install), or undefined. */
  githubUnavailable?: string;
  /** Services of this environment, from `deployTargetServices`. */
  services?: DeployTargetService[];
  /** `?service=`, already checked to be a service Soldeck can deploy to. */
  initialTarget?: DeployTargetId;
  /** False for `?traffic=none`. */
  initialPromote?: boolean;
  /** Why the service in the link was not preselected. */
  targetNotice?: string;
  /** The project's billing account is missing or turned off, as Cost & Billing last read it. */
  billingOff?: ProjectBillingOff | null;
}) {
  const [source, setSource] = useState<DeploySource>(initialSource);
  const [target, setTarget] = useState<DeployTargetId>(initialTarget);
  const [promote, setPromote] = useState(initialPromote);
  const options = environments.some(item => item.id === environmentId)
    ? environments
    : [{ id: environmentId, name: protectedName ?? 'Current environment', protectionTier: protectedName ? 'protected' as const : 'standard' as const }, ...environments];
  const existing = target === NEW_SERVICE_TARGET ? undefined
    : services.find(service => service.id === target && service.origin === 'managed' && !service.disabledReason);

  function writeUrl(next: { source?: DeploySource; target?: DeployTargetId; promote?: boolean }) {
    const service = next.target ?? target;
    const href = deployHref(cloudTargetId, environmentId, {
      source: next.source ?? source,
      query: {
        service: service === NEW_SERVICE_TARGET ? undefined : service,
        traffic: (next.promote ?? promote) ? undefined : NO_TRAFFIC_PARAM,
      },
    });
    window.history.replaceState(null, '', href);
  }

  function chooseSource(value: DeploySource) {
    setSource(value);
    writeUrl({ source: value });
  }

  function chooseTarget(value: DeployTargetId) {
    setTarget(value);
    writeUrl({ target: value });
  }

  function choosePromote(value: boolean) {
    setPromote(value);
    writeUrl({ promote: value });
  }

  const servicePicker = <DeployTargetPicker services={services} value={existing ? existing.id : NEW_SERVICE_TARGET} onChange={chooseTarget} />;

  return (
    <div className="grid gap-6">
      <label className="grid gap-1 text-sm font-medium sm:max-w-xs">Environment
        <NativeSelect value={environmentId}
          onChange={event => window.location.assign(deployHref(cloudTargetId, event.target.value, { source }))}>
          {options.map(item => (
            <NativeSelectOption key={item.id} value={item.id}>
              {item.name}{item.protectionTier === 'protected' ? ' (Protected)' : ''}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>

      {targetNotice && <InlineAlert tone="warning">{targetNotice}</InlineAlert>}
      {billingOff && (
        <InlineAlert tone="warning" title={billingOffTitle(billingOff)}>
          <span data-testid="deploy-billing-off">
            {billingOffDetail(billingOff)}{' '}
            <Link href={projectHref(cloudTargetId, { tab: 'billing', env: environmentId })}
              className="font-medium underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground">
              Open Cost & Billing
            </Link>
          </span>
        </InlineAlert>
      )}

      <fieldset className={cn(CHOICE_CARDS_CONTAINER, 'grid min-w-0 gap-3')}>
        <legend className="mb-3 text-sm font-semibold">1. Source</legend>
        <div className={cn(CHOICE_CARDS_GRID_2, 'gap-3')} data-testid="deploy-source-options">
          {SOURCES.map(({ id, title, description, icon: Icon }) => (
            <label key={id} className={cn(
              'flex cursor-pointer items-start gap-3 rounded-2xl border bg-card p-4 text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
              source === id ? 'border-primary ring-1 ring-primary' : 'border-border hover:border-foreground/30',
            )}>
              <input type="radio" name="deploy-source" value={id} checked={source === id} onChange={() => chooseSource(id)}
                className="sr-only" aria-describedby={`deploy-source-${id}`} />
              <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0">
                <span className={CHOICE_CARD_TITLE}>{title}</span>
                <span id={`deploy-source-${id}`} className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {source === 'github' && (githubUnavailable ? (
        <>
          <DeployStep number={2} title="Repository">
            <GitHubAppNotSetUp message={githubUnavailable}>
              <button type="button" onClick={() => chooseSource('image')}
                className="font-medium underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground">
                Deploy a container image instead
              </button>
            </GitHubAppNotSetUp>
          </DeployStep>
          <DeployStep number={3} title="Service"><Panel className="p-5">{servicePicker}</Panel></DeployStep>
        </>
      ) : existing ? (
        <>
          <DeployStep number={2} title="Repository">
            <Panel className="grid gap-3 p-5 text-sm">
              <p>
                {existing.name} gets its code from the Git source set on its service page. Connect or change the repository
                there; Soldeck then builds it and deploys it to {existing.name}.
              </p>
              <p className="text-xs text-muted-foreground" data-testid="current-exposure">{keptExposureSentence(existing.name, existing.exposure ?? null)}</p>
              <div>
                <Link href={resourceDetailHref({ kind: 'service', origin: 'managed', id: existing.id }, { tab: 'settings' })}
                  className={buttonVariants({ size: 'sm' })}>
                  Open Git source settings of {existing.name} <ArrowUpRight aria-hidden="true" />
                </Link>
              </div>
            </Panel>
          </DeployStep>
          <DeployStep number={3} title="Service"><Panel className="p-5">{servicePicker}</Panel></DeployStep>
        </>
      ) : (
        <GitHubDeployForm environmentId={environmentId} cloudTargetId={cloudTargetId} protectedName={protectedName} reviewChanges={reviewChanges}
          canInstall={canInstall} githubSetup={githubSetup} servicePicker={servicePicker} />
      ))}

      {source === 'image' && (
        <ContainerImageDeploy environmentId={environmentId} cloudTargetId={cloudTargetId} region={region}
          protectedName={protectedName} reviewChanges={reviewChanges} target={existing ? { id: existing.id, name: existing.name, exposure: existing.exposure } : null}
          promote={promote} onPromoteChange={choosePromote} servicePicker={servicePicker} />
      )}

      {source === 'template' && (
        <DeployStep number={2} title="Blueprint">
          <Panel className="grid gap-3 p-5 text-sm">
            <p>
              Blueprints create a set of new resources, for example a service with a database. Some deploy a ready-made
              app; others set up infrastructure for your own code{existing ? `. ${existing.name} is not changed` : ''}.
              The catalog opens with this project and environment selected; you review everything there before it is created.
              To deploy code instead, choose a source above.
            </p>
            <div>
              <Link href={blueprintsHref({ projectId: cloudTargetId, environmentId, from: 'deploy' })} className={buttonVariants({ size: 'sm' })}>
                Browse blueprints <ArrowUpRight aria-hidden="true" />
              </Link>
            </div>
          </Panel>
        </DeployStep>
      )}

      {source !== 'template' && (
        <p className="flex flex-wrap items-center gap-1.5 border-t border-border pt-4 text-xs text-muted-foreground" data-testid="blueprint-footer">
          <LayoutTemplate className="size-3.5" aria-hidden="true" />
          Want a ready-made app, or infrastructure for your own code?
          <Link href={blueprintsHref({ projectId: cloudTargetId, environmentId, from: 'deploy' })}
            className="font-medium text-foreground underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground">
            Start from a blueprint
          </Link>
        </p>
      )}
    </div>
  );
}

/**
 * "Deploy to": a new service, or one of the services of this environment. Services Soldeck
 * cannot deploy to are listed disabled with the reason, never hidden.
 */
export function DeployTargetPicker({ services, value, onChange }: {
  services: DeployTargetService[];
  value: DeployTargetId;
  onChange: (value: DeployTargetId) => void;
}) {
  const choices: (DeployTargetService | { id: typeof NEW_SERVICE_TARGET; name: string; origin: 'new'; disabledReason: null })[] = [
    { id: NEW_SERVICE_TARGET, name: 'New service', origin: 'new', disabledReason: null },
    ...services,
  ];
  return (
    <fieldset className="grid min-w-0 gap-2 text-sm">
      <legend className="mb-2 font-medium">Deploy to</legend>
      {choices.map(choice => {
        const disabled = Boolean(choice.disabledReason);
        const hintId = `deploy-target-${choice.origin}-${choice.id}`;
        return (
          <label key={`${choice.origin}:${choice.id}`} className={cn(
            'flex items-start gap-3 rounded-xl border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
            disabled ? 'cursor-not-allowed border-dashed border-border text-muted-foreground'
              : value === choice.id ? 'cursor-pointer border-primary ring-1 ring-primary' : 'cursor-pointer border-border hover:border-foreground/30',
          )}>
            <input type="radio" name="deploy-target" value={choice.id} checked={!disabled && value === choice.id} disabled={disabled}
              onChange={() => onChange(choice.id)} aria-describedby={hintId} className="mt-0.5 size-4 accent-primary" />
            <span className="min-w-0">
              <span className={cn('block font-medium', choice.origin !== 'new' && 'font-mono text-[13px]')}>{choice.name}</span>
              <span id={hintId} className="mt-0.5 block text-xs text-muted-foreground">
                {choice.origin === 'new' ? 'Create a service in this environment.'
                  : choice.disabledReason ?? 'Managed by Soldeck. Adds a new revision.'}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
