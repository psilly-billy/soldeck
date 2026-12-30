'use client';

import { serviceInvokers, serviceOwnUrlEnv, serviceUrlEnvVarName } from '@soldeck/core';
import { serviceCallsArePrivate } from '../../../../../packages/core/src/private-service-calls';
import { topicEnvFor, topicVariableWords } from '../../../../../packages/core/src/topics';
import { Panel, StatusPill } from '@/components/workspace/primitives';
import { EXPOSURE_REACH, exposureFromSpec } from './service-exposure';
import {
  type ServiceDetailProps,
  type ServiceObservation,
  formatIngressLabel,
  accessPresentation,
  EXPOSURE_OPTION_LABEL,
} from './service-detail-model';

/** Overview panel: who can reach the Service and how callers must sign in. */
export function ServiceAccessPanel({ origin, isAdopted, managedSpec, appliedSpec, overview, serviceName, topicSpecs = [] }: {
  origin: ServiceDetailProps['origin'];
  isAdopted: boolean;
  managedSpec: ServiceDetailProps['managedSpec'];
  appliedSpec: ServiceDetailProps['appliedSpec'];
  overview: ServiceObservation['serviceOverview'];
  serviceName: string;
  topicSpecs?: readonly { name: string; publishers?: unknown; pullers?: unknown }[];
}) {
  const ingress = formatIngressLabel(overview?.ingress);
  // Soldeck's own setting; an adopted Service keeps its access configuration in GCP.
  const configuredExposure = origin === 'managed' && !isAdopted ? exposureFromSpec(managedSpec) : null;
  const domainsOnly = configuredExposure !== null && managedSpec?.domainsOnly === true;
  // Services of the same environment allowed to call this one (Soldeck setting).
  // A caller may call the service once its grant is applied; one only in the saved settings is pending.
  const chosenCallers = configuredExposure ? serviceInvokers(managedSpec) : [];
  const appliedCallers = configuredExposure ? serviceInvokers(appliedSpec) : [];
  const callers = appliedCallers.filter(name => chosenCallers.includes(name));
  const pendingCallers = chosenCallers.filter(name => !appliedCallers.includes(name));
  const leavingCallers = appliedCallers.filter(name => !chosenCallers.includes(name));
  // Variables in which Soldeck gives the service its own address (set by a Blueprint, such as n8n's).
  const ownUrlEnv = configuredExposure ? serviceOwnUrlEnv(managedSpec) : [];
  // Variables Soldeck sets on this service from Pub/Sub topics in this environment.
  const topicVariables = configuredExposure ? [...topicEnvFor(serviceName, topicSpecs)] : [];
  const authInfo = overview?.authentication;
  const authStyle = accessPresentation(authInfo?.state ?? 'unknown', authInfo?.evidence);
  const AuthIcon = authStyle.Icon;
  return (
    <Panel className="grid content-start gap-4 p-5">
      <h2 className="text-sm font-semibold tracking-tight text-foreground">Access &amp; networking</h2>
      <div className="grid gap-3.5">
        {configuredExposure && (
          <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="configured-exposure">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Who can reach it (Soldeck setting)</p>
            <p className="mt-1 text-sm font-medium text-foreground">{EXPOSURE_OPTION_LABEL[configuredExposure]}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {EXPOSURE_REACH[configuredExposure][0].toUpperCase() + EXPOSURE_REACH[configuredExposure].slice(1)}.
              {domainsOnly ? ' Answers only on its domains; its run.app address does not answer from the internet.' : ''}{' '}
              Change it in Settings.
            </p>
          </div>
        )}
        {configuredExposure && (
          <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="service-callers">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Services that may call it (Soldeck setting)</p>
            {callers.length > 0 && (
              <>
                <p className="mt-1 break-all font-mono text-sm font-medium text-foreground">{callers.join(', ')}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  Each one&apos;s service account has the Cloud Run invoker role on this service only. They find its address in{' '}
                  <span className="font-mono">{serviceUrlEnvVarName(serviceName)}</span> and send a Google ID token for that address.
                  {serviceCallsArePrivate(appliedSpec) ? ' Calls travel over the environment\'s private network.' : ''} Change it in Settings.
                </p>
              </>
            )}
            {pendingCallers.length > 0 && (
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-testid="service-callers-pending">
                Pending: <span className="break-all font-mono text-foreground">{pendingCallers.join(', ')}</span>{' '}
                {pendingCallers.length === 1 ? 'is' : 'are'} chosen but may not call it yet. The permission is granted when the change is applied.
              </p>
            )}
            {leavingCallers.length > 0 && (
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-testid="service-callers-leaving">
                Pending removal: <span className="break-all font-mono text-foreground">{leavingCallers.join(', ')}</span>{' '}
                may still call it until the change is applied.
              </p>
            )}
            {!chosenCallers.length && !appliedCallers.length && (
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                None. Choose services of this environment that may call it in Settings.
              </p>
            )}
          </div>
        )}
        {ownUrlEnv.length > 0 && (
          <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="service-own-url-env">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Its own address (Soldeck setting)</p>
            <p className="mt-1 break-all font-mono text-sm font-medium text-foreground">{ownUrlEnv.join(', ')}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Soldeck sets {ownUrlEnv.length === 1 ? 'this variable' : 'these variables'} to the service&apos;s run.app address,{' '}
              <span className="font-mono">https://{serviceName}-&lt;project number&gt;.&lt;region&gt;.run.app</span>. A custom domain is not used.
              {domainsOnly ? ' Because this service answers only on its domains, that run.app address does not answer from the internet.' : ''}
            </p>
          </div>
        )}
        {topicVariables.length > 0 && (
          <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="service-topic-variables">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Pub/Sub topic variables (Soldeck setting)</p>
            <ul className="mt-1 grid gap-1 font-mono text-xs text-foreground">
              {topicVariables.map(([variable, about]) => (
                <li key={variable} className="break-all">{topicVariableWords(variable, about)}</li>
              ))}
            </ul>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Soldeck sets these variables from this environment&apos;s topics. Change them on each topic&apos;s page.
            </p>
          </div>
        )}
        <div className="rounded-xl border border-border bg-muted/30 p-3.5">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Network ingress</p>
          <p className="mt-1 text-sm font-medium text-foreground">{ingress.label}</p>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{ingress.description}</p>
        </div>
        <div className="rounded-xl border border-border bg-muted/30 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Invocation authentication</p>
            <StatusPill tone={authStyle.tone}>
              <AuthIcon size={11} aria-hidden="true" />
              {authStyle.label}
            </StatusPill>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {authStyle.plain ?? authInfo?.detail ?? 'Cloud Run did not return who may call this Service.'}
          </p>
          {authStyle.plain && authInfo?.detail && (
            <details className="mt-1.5 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none">Technical details</summary>
              <p className="mt-1 leading-relaxed">{authInfo.detail}</p>
            </details>
          )}
        </div>
      </div>
    </Panel>
  );
}
