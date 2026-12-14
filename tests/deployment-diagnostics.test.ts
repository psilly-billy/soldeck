import { expect, test, vi } from 'vitest';
import { getDeploymentDiagnostics, readDeploymentDiagnostics } from '../apps/web/src/deployment-diagnostics-api';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';

const deploymentId = 'd31448d8-68eb-4fec-bcd4-52759128a6ac';
const projectId = 'sandbox-project';
const region = 'europe-west1';
const buildId = '34895e82-26e0-4590-be50-75d3340b63d1';
const migrationOperationName = 'projects/12345/locations/europe-west1/operations/migration-op';
const createdAt = new Date('2026-11-28T10:00:00.000Z');
const target = {
  projectId, region, resourceName: 'checkout', disconnected: false, buildId, buildSubmitted: true,
  migrationOperationName, migrationSubmitted: true, migrationJobName: 'schema', repository: 'team/checkout',
  commitSha: '1'.repeat(40), createdAt,
};
const build = {
  id: buildId, projectId, tags: [`soldeck-deploy-${deploymentId}`],
  images: [`${region}-docker.pkg.dev/${projectId}/soldeck/checkout:${deploymentId}`],
  source: { gitSource: { url: 'https://github.com/team/checkout.git', revision: target.commitSha } },
};
const signal = new AbortController().signal;

test('verifies the build identity before fetching bounded build diagnostics', async () => {
  const provider = new GcpUserTokenProvider();
  const read = vi.spyOn(provider, 'requestJson').mockImplementation(async (project, url, init) => {
    expect(project).toBe(projectId);
    expect(init?.signal).toBe(signal);
    if (url.includes('cloudbuild.googleapis.com')) {
      expect(url).toBe(`https://cloudbuild.googleapis.com/v1/projects/${projectId}/builds/${buildId}`);
      return build;
    }
    expect(url).toBe('https://logging.googleapis.com/v2/entries:list');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ resourceNames: [`projects/${projectId}`], pageSize: 50 });
    expect(body.filter).toContain(`resource.labels.build_id="${buildId}"`);
    expect(body.filter).toContain('resource.type="build"');
    if (!body.pageToken) return { nextPageToken: 'older-page' };
    return { entries: [{ textPayload: 'a'.repeat(4200), timestamp: createdAt.toISOString() }] };
  });
  const result = await readDeploymentDiagnostics(target, deploymentId, 'build', signal, provider);
  expect(result).toMatchObject({
    status: 'available', truncated: true, entries: [{ message: 'a'.repeat(4000) }],
    consoleUrl: `https://console.cloud.google.com/cloud-build/builds/${buildId}?project=${projectId}`,
  });
  expect(read).toHaveBeenCalledTimes(3);
});

test('does not read logs for an attached build from another Deployment', async () => {
  const provider = new GcpUserTokenProvider();
  const read = vi.spyOn(provider, 'requestJson').mockResolvedValue({ ...build, images: ['another-image'] });
  expect(await readDeploymentDiagnostics(target, deploymentId, 'build', signal, provider)).toEqual({
    status: 'unavailable', entries: [], consoleUrl: `https://console.cloud.google.com/cloud-build/builds?project=${projectId}`,
  });
  expect(read).toHaveBeenCalledTimes(1);
});

test('binds a migration handle to the Cloud Target before reading its specific execution', async () => {
  const provider = new GcpUserTokenProvider();
  const read = vi.spyOn(provider, 'requestJson').mockImplementation(async (_project, url, init) => {
    if (url.includes('run.googleapis.com')) {
      expect(url).toBe(`https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/operations/migration-op`);
      return { name: migrationOperationName, metadata: { name: `projects/12345/locations/${region}/jobs/schema/executions/schema-j8mtc` } };
    }
    const { filter } = JSON.parse(String(init?.body));
    expect(filter).toContain('resource.type="cloud_run_job"');
    expect(filter).toContain(`resource.labels.location="${region}"`);
    expect(filter).toContain('resource.labels.job_name="schema"');
    expect(filter).toContain('labels."run.googleapis.com/execution_name"="schema-j8mtc"');
    return {};
  });
  expect(await readDeploymentDiagnostics(target, deploymentId, 'migration', signal, provider)).toMatchObject({ status: 'no_data' });
  expect(read).toHaveBeenCalledTimes(2);
});

test('distinguishes pending diagnostics, missing submissions, and permission errors', async () => {
  const provider = new GcpUserTokenProvider();
  const read = vi.spyOn(provider, 'requestJson').mockRejectedValue(new GcpApiError('forbidden', 403, 'provider'));
  expect(await readDeploymentDiagnostics({ ...target, buildId: null }, deploymentId, 'build', signal, provider))
    .toMatchObject({ status: 'awaiting_execution' });
  expect(await readDeploymentDiagnostics({ ...target, migrationSubmitted: false }, deploymentId, 'migration', signal, provider))
    .toMatchObject({ status: 'not_submitted' });
  expect(read).not.toHaveBeenCalled();
  expect(await readDeploymentDiagnostics(target, deploymentId, 'migration', signal, provider)).toMatchObject({ status: 'denied' });
});

test('only reads diagnostics after an organization-scoped deployment lookup', async () => {
  const getTarget = vi.fn().mockResolvedValue(undefined);
  const read = vi.fn();
  const endpoint = 'http://localhost/api/deployments/diagnostics';
  const missing = await getDeploymentDiagnostics(new Request(`${endpoint}?phase=build&projectId=ignored`), deploymentId, getTarget, read);
  expect(missing.status).toBe(404);
  expect(missing.headers.get('Cache-Control')).toBe('no-store');
  expect(getTarget).toHaveBeenCalledWith(expect.any(String), deploymentId);
  expect(read).not.toHaveBeenCalled();
  const invalid = await getDeploymentDiagnostics(new Request(`${endpoint}?phase=unknown`), deploymentId, getTarget, read);
  expect(invalid.status).toBe(400);
  expect(getTarget).toHaveBeenCalledTimes(1);
});
