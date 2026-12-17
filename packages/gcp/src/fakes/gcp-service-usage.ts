// The service usage (APIs) adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
//
// A brand-new Google Cloud user (`SOLDECK_FAKE_NEW_ACCOUNT=true` next to `SOLDECK_USE_FAKE_CLOUD=true`,
// or `newAccount` in tests) meets what a real new account met when it turned on APIs, answered
// through the real adapter's reading of Google's payloads (providerError in ../gcp-service-usage.ts):
// - The Terms of Service not accepted: the first `termsRefusals` (default 1) requests to turn an API
//   on are refused with Google's exact answer (HTTP 400, ErrorInfo UREQ_TOS_NOT_ACCEPTED, NEW_ACCOUNT_TERMS_ERROR);
//   after that the terms count as accepted.
// - No billing: Cloud Run, Cloud SQL Admin and Secret Manager (NEEDS_BILLING below) are refused
//   with a billing refusal (billingRequiredError, an ASSUMED payload: not captured from a real
//   account yet) while `hasBilling(projectId)` is false. Which APIs Google really refuses without
//   billing is Google's answer; the setup asks for every one and shows what Google said. The fake cloud asks whether the project's creation linked a
//   billing account (apps/web/src/runtime.ts).
// - A new project has no API on yet.
// So in the fake cloud, "Set up Google Cloud for me" goes: create → "Accept Google Cloud's terms" on
// the first API → continue → the APIs turned on, those needing billing waiting for billing when the
// project was created without it. Restart Soldeck to start over as a new account.
import type { ProjectApiError, ServiceUsagePort } from '../../../core/src/apis';
import { providerError } from '../gcp-service-usage';

/** What a real brand-new account got for `services/<service>:enable` (HTTP 400), with the service named. */
export function newAccountTermsError(serviceName: string) {
  return {
    code: 400,
    message: `The terms of service 'cloud' for service(s) '${serviceName}' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/cloud).\nHelp Token: AfXC-fake`,
    status: 'FAILED_PRECONDITION',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
        violations: [{ type: 'googleapis.com', subject: `?error_code=390003&tos_id=cloud&services=${serviceName}` }],
      },
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'UREQ_TOS_NOT_ACCEPTED',
        domain: 'serviceusage.googleapis.com',
        metadata: { tos_id: 'cloud', services: serviceName },
      },
    ],
  };
}

/**
 * A billing refusal for turning on an API in a project without billing (HTTP 400), shaped like the
 * answer captured from a real new account (tests/fixtures/google-billing-required.json): the
 * sentence, a PreconditionFailure of type googleapis.com/billing-enabled and ErrorInfo reason
 * UREQ_PROJECT_BILLING_NOT_FOUND.
 */
export function billingRequiredError(projectId: string, serviceName: string) {
  return {
    code: 400,
    message: `Billing account for project '000000000000' is not found. Billing must be enabled for activation of service(s) '${serviceName}' to proceed.`,
    status: 'FAILED_PRECONDITION',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
        violations: [{ type: 'googleapis.com/billing-enabled', subject: `?error_code=390001&project=000000000000&services=${serviceName}` }],
      },
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'UREQ_PROJECT_BILLING_NOT_FOUND',
        domain: 'serviceusage.googleapis.com/billing-enabled',
        metadata: { project: '000000000000', services: serviceName, consumer: `projects/${projectId}` },
      },
    ],
  };
}

export interface FakeNewAccountApis {
  /** How many API turn-ons are refused for the terms before they count as accepted (default 1). */
  termsRefusals?: number;
  /** Whether the project has a billing account (default: never). */
  hasBilling?: (projectId: string) => boolean | Promise<boolean>;
}

/** The APIs this fake refuses without billing: an expectation of what Google does, not a list Soldeck relies on. */
// Seen with a real new account without billing (2026-12-17): Cloud Run and Secret Manager were refused,
// Cloud SQL Admin, Storage, Resource Manager and Service Usage turned on.
const NEEDS_BILLING = new Set(['run.googleapis.com', 'secretmanager.googleapis.com']);

export class FakeServiceUsageAdapter implements ServiceUsagePort {
  private readonly projects = new Map<string, Set<string>>();
  /** API turn-ons still refused because the terms are not accepted (a new account). */
  termsRefusalsLeft = 0;
  private readonly newAccount: { hasBilling: (projectId: string) => boolean | Promise<boolean> } | null;

  constructor(private readonly failure?: ProjectApiError, options: { newAccount?: FakeNewAccountApis | boolean } = {}) {
    const newAccount = options.newAccount === true ? {} : options.newAccount || null;
    this.newAccount = newAccount && { hasBilling: newAccount.hasBilling ?? (() => false) };
    this.termsRefusalsLeft = newAccount ? newAccount.termsRefusals ?? 1 : 0;
  }

  private services(projectId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    // A new account's projects are new: nothing is on yet.
    const services = this.projects.get(projectId) ?? new Set(this.newAccount ? [] : [
      'serviceusage.googleapis.com', 'iam.googleapis.com', 'cloudresourcemanager.googleapis.com',
      'compute.googleapis.com', 'storage.googleapis.com', 'run.googleapis.com',
    ]);
    this.projects.set(projectId, services);
    return services;
  }

  async listEnabledServices(projectId: string, signal?: AbortSignal) {
    return {
      services: [...this.services(projectId, signal)].sort().map(serviceName =>
        ({ serviceName, title: serviceName, state: 'ENABLED' as const })),
      complete: true,
    };
  }

  async enableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['enableService']> {
    const services = this.services(projectId, signal);
    if (this.newAccount && !services.has(serviceName)) {
      if (this.termsRefusalsLeft > 0) {
        this.termsRefusalsLeft -= 1;
        throw providerError(projectId, 'enable', serviceName, 400, newAccountTermsError(serviceName));
      }
      if (NEEDS_BILLING.has(serviceName) && !await this.newAccount.hasBilling(projectId)) {
        throw providerError(projectId, 'enable', serviceName, 400, billingRequiredError(projectId, serviceName));
      }
    }
    services.add(serviceName);
    return { status: 'succeeded' as const };
  }

  async disableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['disableService']> {
    this.services(projectId, signal).delete(serviceName);
    return { status: 'succeeded' as const };
  }
}
