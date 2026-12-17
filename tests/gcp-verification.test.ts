import { describe, expect, it } from 'vitest';
import {
  ALL_CHECKED_PERMISSIONS, isVerificationInfo, requiredGcpApis, splitVerificationNotes, summarizeProjectAccess, type CloudTarget,
} from '../packages/core/src/index';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpVerificationAdapter, projectAccessSummary } from '../packages/gcp/src/gcp-verification';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';

const projectId = 'example-dev';
const target: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111', organizationId: '00000000-0000-4000-8000-000000000001',
  projectId, displayName: 'Dev', defaultRegion: 'europe-west1', status: 'verifying', diagnostics: [],
};

interface Call { projectId: string | null; url: string; method: string }

/** Answers the one Service Usage read the check makes. Any other call fails the test. */
function serviceUsage(states: Record<string, string> | Error) {
  const calls: Call[] = [];
  const tokens = {
    async requestJson<T>(project: string | null, url: string, init: RequestInit = {}): Promise<T> {
      calls.push({ projectId: project, url, method: init.method ?? 'GET' });
      if (!url.startsWith(`https://serviceusage.googleapis.com/v1/projects/${projectId}/services:batchGet?`)) {
        throw new Error(`unexpected ${url}`);
      }
      if (states instanceof Error) throw states;
      return { services: Object.entries(states).map(([name, state]) => ({ config: { name }, state })) } as T;
    },
  };
  return { tokens, calls };
}

const allOn = () => Object.fromEntries(requiredGcpApis.map(api => [api, 'ENABLED']));

describe('connection check (read-only)', () => {
  it('a project with full access and every API on is healthy, with a plain access summary', async () => {
    const access = new FakeAccountAccessAdapter();
    const { tokens, calls } = serviceUsage(allOn());
    const result = await new GcpVerificationAdapter({ access, tokens }).verifyCloudTarget(target);
    expect(result.status).toBe('healthy');
    expect(result.diagnostics).toEqual([`Your Google account has full control in ${projectId}.`]);
    expect(result.access).toMatchObject({ projectId, level: 'full', account: 'you@example.com' });
    expect(access.checks).toEqual([projectId]);
    // Only reads: the project's state, and one Service Usage GET. Nothing else.
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    expect(calls.filter(call => call.url.includes('serviceusage'))).toEqual([expect.objectContaining({ projectId, method: 'GET' })]);
    expect(calls.some(call => call.url.includes('iamcredentials'))).toBe(false);
  });

  it('a read-only project is still connected (healthy) and says so', async () => {
    const access = new FakeAccountAccessAdapter();
    access.grantedByProject.set(projectId, ['resourcemanager.projects.get', 'run.services.list', 'serviceusage.services.list']);
    const result = await new GcpVerificationAdapter({ access, tokens: serviceUsage(allOn()).tokens }).verifyCloudTarget(target);
    expect(result.status).toBe('healthy');
    expect(result.diagnostics[0]).toBe(`Your Google account can only look in ${projectId}. Soldeck shows everything, and controls that need more access are turned off.`);
    expect(result.access?.level).toBe('read_only');
  });

  it('APIs that are off become notes; nothing is turned on', async () => {
    const { tokens, calls } = serviceUsage({ ...allOn(), 'run.googleapis.com': 'DISABLED', 'sqladmin.googleapis.com': 'DISABLED' });
    const result = await new GcpVerificationAdapter({ access: new FakeAccountAccessAdapter(), tokens }).verifyCloudTarget(target);
    expect(result.status).toBe('healthy');
    expect(result.diagnostics.slice(1)).toEqual([
      'Cloud Run API is off: needed to deploy services and jobs.',
      'Cloud SQL Admin API is off: needed for databases.',
    ]);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    expect(requiredGcpApis).not.toContain('iamcredentials.googleapis.com');
  });

  it('without serviceusage.services.list it says it could not see the APIs, and asks nothing', async () => {
    const access = new FakeAccountAccessAdapter();
    access.grantedByProject.set(projectId, ['resourcemanager.projects.get']);
    const { tokens, calls } = serviceUsage(allOn());
    const result = await new GcpVerificationAdapter({ access, tokens }).verifyCloudTarget(target);
    expect(result.status).toBe('healthy');
    expect(result.diagnostics[1]).toContain("doesn't have serviceusage.services.list");
    expect(calls.filter(call => call.url.includes('serviceusage'))).toHaveLength(0);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('a project the account cannot see fails with the permission it lacks', async () => {
    const access = new FakeAccountAccessAdapter();
    access.grantedByProject.set(projectId, []);
    const result = await new GcpVerificationAdapter({ access, tokens: serviceUsage(allOn()).tokens }).verifyCloudTarget(target);
    expect(result.status).toBe('failed');
    expect(result.diagnostics[0]).toBe(`Your Google account cannot see the project ${projectId} (it doesn't have resourcemanager.projects.get there). ` +
      'Check the project ID, or sign in with a Google account that has access to it.');
  });

  it('when Google cannot be asked (signed out, network) the check fails with that sentence', async () => {
    const access = new FakeAccountAccessAdapter();
    access.errorsByProject.set(projectId, 'Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".');
    const result = await new GcpVerificationAdapter({ access, tokens: serviceUsage(allOn()).tokens }).verifyCloudTarget(target);
    expect(result).toMatchObject({ status: 'failed', diagnostics: ['Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".'] });
  });

  it('an unreadable Service Usage answer is a note, not a failure', async () => {
    for (const error of [new GcpApiError("Your Google account doesn't have serviceusage.services.get.", 403, 'x'), new SignInRequiredError()]) {
      const result = await new GcpVerificationAdapter({ access: new FakeAccountAccessAdapter(), tokens: serviceUsage(error).tokens })
        .verifyCloudTarget(target);
      expect(result.status).toBe('healthy');
      expect(result.diagnostics[1]).toContain(error.message);
    }
  });

  it('never mentions a service account, a role grant or a gcloud login', async () => {
    const access = new FakeAccountAccessAdapter();
    access.grantedByProject.set(projectId, ['resourcemanager.projects.get', 'run.services.list']);
    const result = await new GcpVerificationAdapter({ access, tokens: serviceUsage({}).tokens }).verifyCloudTarget(target);
    expect(JSON.stringify(result.diagnostics)).not.toMatch(/soldeck-operator|impersonat|Token Creator|gcloud auth|roles\//i);
  });
});

describe('the notes as the project card shows them', () => {
  it('what the account can do is information (never in the problem list); everything else is a problem; wording unchanged', () => {
    const summary = (permissions: readonly string[]) => projectAccessSummary(projectId, summarizeProjectAccess(projectId, permissions, 'you@example.com'));
    const full = summary(ALL_CHECKED_PERMISSIONS);
    expect(full).toBe(`Your Google account has full control in ${projectId}.`);
    const notes = [
      full,
      'Cloud Run API is off: needed to deploy services and jobs.',
      `Your Google account cannot see the project ${projectId} (it doesn't have resourcemanager.projects.get there). Check the project ID.`,
    ];
    expect(splitVerificationNotes(notes)).toEqual({ info: [notes[0]], problems: [notes[1], notes[2]] });
    // Every level of the access sentence is information.
    expect(isVerificationInfo(summary(['resourcemanager.projects.get', 'run.services.list']))).toBe(true);
    expect(isVerificationInfo(summary(['resourcemanager.projects.get', 'run.services.list', 'run.services.update']))).toBe(true);
  });
});
