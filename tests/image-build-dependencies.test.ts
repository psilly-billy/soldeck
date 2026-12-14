import { afterEach, describe, expect, test, vi } from 'vitest';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { ensureImageBuildDependencies } from '../apps/worker/src/image-build-dependencies';
import type { ImageCleanupSettings } from '../packages/core/src/image-cleanup';
import { checkRequiredGcpApis } from '../apps/worker/src/opentofu-google-apis';

vi.mock('../apps/worker/src/opentofu-google-apis', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/worker/src/opentofu-google-apis')>(),
  checkRequiredGcpApis: vi.fn(async () => []),
}));

const projectId = 'target-project';
const region = 'europe-west1';
const projectUrl = `https://cloudresourcemanager.googleapis.com/v1/projects/${projectId}`;
const cloudBuildUrl = `https://cloudbuild.googleapis.com/v1/projects/${projectId}/locations/global/defaultServiceAccount`;
const locationUrl = `https://artifactregistry.googleapis.com/v1/projects/${projectId}/locations/${region}`;
const repositoryUrl = `${locationUrl}/repositories/soldeck`;
const getPolicyUrl = `${repositoryUrl}:getIamPolicy?options.requestedPolicyVersion=3`;
const setPolicyUrl = `${repositoryUrl}:setIamPolicy`;
const member = 'serviceAccount:123456789-compute@developer.gserviceaccount.com';
const role = 'roles/artifactregistry.writer';
const otherMember = 'user:maintainer@example.com';
const docker = { format: 'DOCKER', mode: 'STANDARD_REPOSITORY' };
const denied = new GcpApiError('Permission denied.', 403, setPolicyUrl);
const missing = new GcpApiError('Repository not found.', 404, repositoryUrl);

function setup(replies: Record<string, unknown[]>) {
  const provider = new GcpUserTokenProvider();
  const getAccessToken = vi.spyOn(provider, 'getAccessToken').mockResolvedValue('target-token');
  const queues: Record<string, unknown[]> = {
    [`${projectUrl}:testIamPermissions`]: [{ permissions: ['cloudbuild.builds.create'] }],
    [projectUrl]: [{ projectNumber: '123456789' }],
    [cloudBuildUrl]: [{ serviceAccountEmail: 'projects/123456789/serviceAccounts/123456789-compute@developer.gserviceaccount.com' }],
    [repositoryUrl]: [docker],
    [getPolicyUrl]: [{ etag: 'original', version: 1, bindings: [{ role, members: [member] }] }],
    ...replies,
  };
  const requestJson = vi.spyOn(provider, 'requestJson').mockImplementation(async (project, url) => {
    expect(project).toBe(projectId);
    const queue = queues[url];
    if (!queue?.length) throw new Error(`Unexpected GCP request ${url}`);
    const response = queue.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  return { run: (cleanup?: ImageCleanupSettings) => ensureImageBuildDependencies(projectId, region, provider, cleanup), requestJson, getAccessToken };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('ensureImageBuildDependencies', () => {
  test('checks APIs as the signed-in account (no other token) and reuses a configured repository', async () => {
    const { run, requestJson, getAccessToken } = setup({});
    await expect(run()).resolves.toEqual([]);
    expect(getAccessToken).toHaveBeenCalledWith(projectId);
    expect(checkRequiredGcpApis).toHaveBeenCalledWith(projectId, expect.arrayContaining([
      'cloudbuild.googleapis.com', 'artifactregistry.googleapis.com', 'storage.googleapis.com',
      'iam.googleapis.com', 'run.googleapis.com',
    ]), 'target-token');
    expect(vi.mocked(checkRequiredGcpApis).mock.calls[0]).toHaveLength(3);
    expect(requestJson).toHaveBeenCalledTimes(5);
  });

  test('returns one plain note per API it turned on, for the deploy log', async () => {
    vi.mocked(checkRequiredGcpApis).mockResolvedValueOnce(['cloudbuild.googleapis.com', 'artifactregistry.googleapis.com']);
    const { run } = setup({});
    await expect(run()).resolves.toEqual([
      `Soldeck turned on cloudbuild.googleapis.com in ${projectId} for this change.`,
      `Soldeck turned on artifactregistry.googleapis.com in ${projectId} for this change.`,
    ]);
  });

  test('checks build submission permission before allocating image storage', async () => {
    const { run, requestJson } = setup({ [`${projectUrl}:testIamPermissions`]: [{}] });
    await expect(run()).rejects.toThrow(`Your Google account doesn't have cloudbuild.builds.create in ${projectId}, so Soldeck cannot build the image.`);
    expect(requestJson).toHaveBeenCalledTimes(1);
  });

  test('waits for repository creation before setting the repository policy', async () => {
    vi.useFakeTimers();
    const operation = 'projects/123456789/locations/europe-west1/operations/create-soldeck';
    const operationUrl = `https://artifactregistry.googleapis.com/v1/${operation}`;
    const createUrl = `${locationUrl}/repositories?repositoryId=soldeck`;
    const { run, requestJson } = setup({
      [repositoryUrl]: [missing, docker],
      [createUrl]: [{ name: operation }],
      [operationUrl]: [{ name: operation, done: true }],
      [getPolicyUrl]: [{ etag: 'new' }],
      [setPolicyUrl]: [{}],
    });
    const result = run();
    await vi.runAllTimersAsync();
    await result;
    expect(requestJson).toHaveBeenCalledWith(projectId, createUrl, expect.objectContaining({ method: 'POST' }));
    const urls = requestJson.mock.calls.map(([, url]) => url);
    expect(urls.indexOf(operationUrl)).toBeLessThan(urls.indexOf(getPolicyUrl));
    expect(requestJson).toHaveBeenCalledWith(projectId, setPolicyUrl, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ policy: { etag: 'new', bindings: [{ role, members: [member] }] } }),
    }));
  });

  test('a repository it creates gets the image cleanup rules; an existing one is never changed', async () => {
    vi.useFakeTimers();
    const createUrl = `${locationUrl}/repositories?repositoryId=soldeck`;
    const { run, requestJson } = setup({
      [repositoryUrl]: [missing, docker],
      [createUrl]: [{ name: 'projects/123456789/locations/europe-west1/operations/create', done: true }],
      [getPolicyUrl]: [{ etag: 'new' }],
      [setPolicyUrl]: [{}],
    });
    const result = run({ keepCount: 12, keepDays: 45, dryRun: true });
    await vi.runAllTimersAsync();
    await result;
    const create = requestJson.mock.calls.find(([, url]) => url === createUrl);
    expect(JSON.parse(String(create?.[2]?.body))).toEqual({
      format: 'DOCKER', mode: 'STANDARD_REPOSITORY', description: 'Soldeck deployment images',
      cleanupPolicies: {
        'soldeck-keep-newest': { id: 'soldeck-keep-newest', action: 'KEEP', mostRecentVersions: { keepCount: 12 } },
        'soldeck-delete-unused': {
          id: 'soldeck-delete-unused', action: 'DELETE',
          condition: { tagState: 'TAGGED', tagPrefixes: ['soldeck-unused-'], olderThan: `${45 * 86400}s` },
        },
      },
      cleanupPolicyDryRun: true,
    });
    // The existing repository of a later deploy: read, never patched.
    const again = setup({});
    await again.run({ keepCount: 12, keepDays: 45, dryRun: false });
    expect(again.requestJson.mock.calls.some(([, , init]) => init?.method === 'PATCH')).toBe(false);
  });

  test('waits for a concurrent creator and rejects a virtual Docker repository', async () => {
    vi.useFakeTimers();
    const createUrl = `${locationUrl}/repositories?repositoryId=soldeck`;
    const { run, requestJson } = setup({
      [repositoryUrl]: [missing, missing, { format: 'DOCKER', mode: 'VIRTUAL_REPOSITORY' }],
      [createUrl]: [new GcpApiError('Already exists.', 409, createUrl)],
    });
    const result = expect(run()).rejects.toThrow('a standard Docker repository');
    await vi.runAllTimersAsync();
    await result;
    expect(requestJson.mock.calls.map(([, url]) => url).filter(url => url === createUrl)).toHaveLength(1);
    expect(requestJson.mock.calls.map(([, url]) => url)).not.toContain(setPolicyUrl);
  });

  test('preserves conditional bindings and fetches the latest etag after a conflict', async () => {
    const conditional = { role, members: [member], condition: { title: 'temporary', expression: 'true' } };
    const { run, requestJson } = setup({
      [getPolicyUrl]: [
        { etag: 'original', version: 3, bindings: [conditional] },
        { etag: 'latest', version: 3, bindings: [conditional, { role, members: [otherMember] }] },
      ],
      [setPolicyUrl]: [new GcpApiError('Policy changed.', 412, setPolicyUrl), {}],
    });
    await run();
    const policyWrites = requestJson.mock.calls.filter(([, url]) => url === setPolicyUrl);
    expect(policyWrites).toHaveLength(2);
    expect(JSON.parse(String(policyWrites[1]?.[2]?.body))).toEqual({
      policy: { etag: 'latest', version: 3, bindings: [conditional, { role, members: [otherMember, member] }] },
    });
  });

  test('grants the repository role to the legacy Cloud Build account returned by the API', async () => {
    const legacyEmail = '123456789@cloudbuild.gserviceaccount.com';
    const { run, requestJson } = setup({
      [cloudBuildUrl]: [{ serviceAccountEmail: `projects/${projectId}/serviceAccounts/${legacyEmail}` }],
      [getPolicyUrl]: [{ version: 1, etag: 'current' }],
      [setPolicyUrl]: [{}],
    });
    await run();
    expect(requestJson).toHaveBeenCalledWith(projectId, setPolicyUrl, expect.objectContaining({
      body: JSON.stringify({
        policy: { version: 1, etag: 'current', bindings: [{ role, members: [`serviceAccount:${legacyEmail}`] }] },
      }),
    }));
  });

  test.each([
    [{ role: 'roles/editor', members: [member] }, true],
    [{ role: 'roles/editor', members: [member], condition: { expression: 'false' } }, false],
    [{ role: 'roles/viewer', members: [member] }, false],
  ])('checks inherited permissions when repository IAM writes are denied', async (binding, canPush) => {
    const { run } = setup({
      [getPolicyUrl]: [{ etag: 'unconfigured' }],
      [setPolicyUrl]: [denied],
      [`${projectUrl}:getIamPolicy`]: [{ bindings: [binding] }],
    });
    if (canPush) await expect(run()).resolves.toEqual([]);
    else await expect(run()).rejects.toThrow(/artifactregistry\.repositories\.setIamPolicy.*roles\/artifactregistry\.writer/);
  });
});
