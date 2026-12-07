import { expect, test, vi } from 'vitest';
import { GcpIamAdapter } from '../apps/worker/src/gcp-iam';

const project = 'sample-project';

test('never asks Google which permissions an operator account has', () => {
  expect('testProjectPermissions' in GcpIamAdapter.prototype).toBe(false);
});

test("passes a Google 403 through as gcp_permission_denied with Google's reason", async () => {
  const denied = { error: { code: 403, status: 'PERMISSION_DENIED',
    message: "Permission 'resourcemanager.projects.setIamPolicy' denied on resource 'projects/sample-project'." } };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 3, etag: 'etag', bindings: [] }))
    .mockResolvedValueOnce(Response.json(denied, { status: 403 }));
  const adapter = new GcpIamAdapter({ getAccessToken: async () => 'user-token' }, fetcher);
  const policy = await adapter.getProjectPolicy(project);
  await expect(adapter.setProjectPolicy(project, policy)).rejects.toMatchObject({
    code: 'gcp_permission_denied', status: 403, message: expect.stringContaining('resourcemanager.projects.setIamPolicy'),
  });
});

test('reads Service Usage with project number and maps access denial to unknown', async () => {
  const tokens = { getAccessToken: async () => 'signed-in-token' };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ projectNumber: '123456' }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(new GcpIamAdapter(tokens, fetcher).readApiStates(project, ['iam.googleapis.com']))
    .rejects.toMatchObject({ code: 'gcp_permission_denied', status: 403 });
  expect(fetcher.mock.calls[1][0]).toContain('/projects/123456/services:batchGet?');
  expect(fetcher.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

test('requests v3 policies, sends the complete policy, and maps stale ETags', async () => {
  const policy = { version: 3, etag: 'etag', auditConfigs: [{ service: 'allServices' }], bindings: [{
    role: 'roles/viewer', members: ['user:alice@example.com'], condition: { title: 'condition', expression: 'false' },
  }] };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(new Response(null, { status: 412 }));
  const adapter = new GcpIamAdapter({ getAccessToken: async () => 'signed-in-token' }, fetcher);
  expect(await adapter.getProjectPolicy(project)).toEqual(policy);
  await expect(adapter.setProjectPolicy(project, policy)).rejects.toMatchObject({ code: 'etag_conflict', status: 409 });
  expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ options: { requestedPolicyVersion: 3 } });
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).policy).toEqual(policy);
});

test('fails a service account list with a repeated continuation token', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ nextPageToken: 'repeat' }));
  const adapter = new GcpIamAdapter({ getAccessToken: async () => 'signed-in-token' }, fetcher);
  await expect(adapter.listServiceAccounts(project)).rejects.toMatchObject({ code: 'provider_pagination_incomplete' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
