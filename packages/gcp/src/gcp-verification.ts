import {
  API_OFF_NOTES, APIS_UNREADABLE_NOTE, GCP_CAPABILITIES, requiredGcpApis,
  type AccountAccessPort, type CloudExecutionPort, type CloudTarget, type GcpProjectAccess, type ProjectLifecyclePort,
  type VerificationResult,
} from '@soldeck/core';
import { GcpAccountAccessAdapter } from './gcp-account-access';
import { GcpProjectLifecycleAdapter } from './gcp-project-lifecycle';
import { GcpApiError } from './gcp-api-error';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { GcpCredentialsError } from './gcp-user-credentials';

/** What each API Soldeck uses is for, as the note shown when it is off. */
const API_PURPOSE: Readonly<Record<(typeof requiredGcpApis)[number], string>> = API_OFF_NOTES;

type Tokens = Pick<GcpUserTokenProvider, 'requestJson'>;

export interface GcpVerificationAdapterOptions {
  access?: AccountAccessPort;
  tokens?: Tokens;
  /** Reads whether Google reports the project as deleted. Default: asked through `tokens`. */
  lifecycle?: Pick<ProjectLifecyclePort, 'readProject'>;
}

/** One plain sentence about what the account can do in the project (also printed by `pnpm doctor --project`). */
export function projectAccessSummary(projectId: string, access: GcpProjectAccess): string {
  const labels = (ids: string[]) => ids.map(id => GCP_CAPABILITIES[id as keyof typeof GCP_CAPABILITIES].label).join(', ');
  const full = access.capabilities.filter(entry => entry.level === 'full').map(entry => entry.id);
  const limited = access.capabilities.filter(entry => entry.level === 'partial' || entry.level === 'view').map(entry => entry.id);
  switch (access.level) {
    case 'full': return `Your Google account has full control in ${projectId}.`;
    case 'read_only': return `Your Google account can only look in ${projectId}. Soldeck shows everything, and controls that need more access are turned off.`;
    default: return `Your Google account can change ${full.length ? labels(full) : 'some things'} in ${projectId}` +
      `${limited.length ? `, and only look at ${labels(limited)}` : ''}.`;
  }
}

/**
 * The connection check: read-only. It answers two questions, as the signed-in Google
 * account: can the account reach the project, and what can it do there. It never changes the
 * project: no service account, no role, no API, no bucket. A project the account can only read is
 * still connected (healthy). APIs that are off are reported as notes, not fixed.
 */
export class GcpVerificationAdapter implements CloudExecutionPort {
  private readonly access: AccountAccessPort;
  private readonly tokens: Tokens;
  private readonly lifecycle: Pick<ProjectLifecyclePort, 'readProject'>;

  constructor(options: GcpVerificationAdapterOptions = {}) {
    this.tokens = options.tokens ?? new GcpUserTokenProvider();
    this.access = options.access ?? new GcpAccountAccessAdapter();
    this.lifecycle = options.lifecycle ?? new GcpProjectLifecycleAdapter({ tokens: this.tokens });
  }

  async verifyCloudTarget(target: CloudTarget): Promise<VerificationResult> {
    const { projectId } = target;
    // A project deleted in Google Cloud (outside Soldeck) is reported as such, not as a failed check.
    const lifecycle = await this.lifecycle.readProject(projectId);
    if (lifecycle.state === 'DELETE_REQUESTED') {
      return {
        status: 'failed', projectDeleted: { deleteTime: lifecycle.deleteTime },
        diagnostics: [`The project ${projectId} was deleted in Google Cloud.`],
      };
    }
    const access = await this.access.checkProject(projectId);
    if (access.error) return { status: 'failed', diagnostics: [access.error], access };
    if (!access.granted.includes('resourcemanager.projects.get')) {
      return {
        status: 'failed', access,
        diagnostics: [`Your Google account cannot see the project ${projectId} (it doesn't have resourcemanager.projects.get there). ` +
          'Check the project ID, or sign in with a Google account that has access to it.'],
      };
    }

    const notes = [projectAccessSummary(projectId, access)];
    notes.push(...await this.apiNotes(projectId, access));
    return { status: 'healthy', diagnostics: notes, access };
  }

  /** Which of the APIs Soldeck uses are off, as plain notes. Never turns anything on. */
  private async apiNotes(projectId: string, access: GcpProjectAccess): Promise<string[]> {
    if (!access.granted.includes('serviceusage.services.list')) {
      return ["Soldeck could not see which Google Cloud APIs are on in this project (your Google account doesn't have serviceusage.services.list)."];
    }
    const names = requiredGcpApis.map(api => `names=${encodeURIComponent(`projects/${projectId}/services/${api}`)}`).join('&');
    try {
      const listed = await this.tokens.requestJson<{ services?: { name?: string; config?: { name?: string }; state?: string }[] }>(
        projectId, `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services:batchGet?${names}`);
      const states = new Map((listed.services ?? []).map(service =>
        [service.config?.name ?? service.name?.split('/').pop() ?? '', service.state]));
      return requiredGcpApis.filter(api => states.get(api) !== 'ENABLED').map(api => API_PURPOSE[api]);
    } catch (error) {
      if (error instanceof GcpCredentialsError) return [error.message];
      // The Service Usage API itself is off: its own note, so the card offers to turn it on. Any
      // other failure (429, 5xx, no network) is only "could not see", with Google's reason.
      if (isServiceUsageOff(error)) return [API_OFF_NOTES['serviceusage.googleapis.com']];
      const detail = error instanceof GcpApiError ? ` ${error.message}` : '';
      return [`${APIS_UNREADABLE_NOTE}${detail}`];
    }
  }
}

/** Google's answer when the Service Usage API is off: 403 with reason SERVICE_DISABLED (or, with no reason, its sentence). */
function isServiceUsageOff(error: unknown): boolean {
  if (!(error instanceof GcpApiError) || error.status !== 403) return false;
  if (error.service && error.service !== 'serviceusage.googleapis.com') return false;
  if (error.reason !== undefined) return error.reason === 'SERVICE_DISABLED';
  return /\bhas not been used in project \S+ before or it is disabled\b/i.test(error.message);
}
