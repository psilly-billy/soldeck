import { expect, test, vi } from 'vitest';
import { loadBlueprintTargetOptions, selectDefaultEnvironment } from '../apps/web/src/blueprint-targets';

const runtime = vi.hoisted(() => ({ getCloudTargets: vi.fn(), getApplicationsRuntime: vi.fn() }));
vi.mock('../apps/web/src/runtime', () => runtime);

const actor = { actor: 'you@example.com', organizationId: 'org' };
const apps = ['other', 'project-one'].map(name => ({ id: name, name, organizationId: 'org' }));
function env(applicationId: string, cloudTargetId: string, name: string) {
  return { id: [applicationId, cloudTargetId, name].join('/'), organizationId: 'org', applicationId, cloudTargetId,
    name, protectionTier: 'protected' as const };
}
const otherOne = env('other', 'one', 'default');
const otherTwo = env('other', 'two', 'preview');
const first = env('project-one', 'one', 'preview');
const preferred = env('project-one', 'one', 'default');

test('prefers the project app default, then its first match, then an alias app default before its first match', () => {
  const otherTwoDefault = env('other', 'two', 'default');
  const environments = new Map([['other', [otherOne, otherTwo, otherTwoDefault]], ['project-one', [first, preferred]]]);
  expect(selectDefaultEnvironment('project-one', apps, environments, 'one')).toBe(preferred.id);
  environments.set('project-one', [first]);
  expect(selectDefaultEnvironment('project-one', apps, environments, 'one')).toBe(first.id);
  expect(selectDefaultEnvironment('project-one', apps, environments, 'two')).toBe(otherTwoDefault.id);
  environments.set('other', [otherOne, otherTwo]);
  expect(selectDefaultEnvironment('project-one', apps, environments, 'two')).toBe(otherTwo.id);
  expect(selectDefaultEnvironment('project-one', apps, environments, 'three')).toBeNull();
});

test('loads each app once, read-only, and only returns environments for connected targets', async () => {
  const list = vi.fn(async () => ['one', 'two', 'three', 'four'].map(id => ({
    id, projectId: `project-${id}`, displayName: id, status: id === 'four' ? 'disconnected' : 'healthy',
  })));
  const listEnvironments = vi.fn(async (id: string) => id === 'other'
    ? [otherOne, otherTwo, env('other', 'four', 'default')] : [first, preferred]);
  const createApplication = vi.fn();
  const createEnvironment = vi.fn();
  runtime.getCloudTargets.mockResolvedValue({ list });
  runtime.getApplicationsRuntime.mockResolvedValue({
    listApplications: vi.fn(async () => apps), listEnvironments, createApplication, createEnvironment,
  });
  const result = await loadBlueprintTargetOptions(actor);
  expect(result.targets.map(target => [target.id, target.defaultEnvironmentId, target.environments.map(item => item.id)])).toEqual([
    ['one', preferred.id, [otherOne.id, first.id, preferred.id]],
    ['two', otherTwo.id, [otherTwo.id]],
    ['three', null, []],
  ]);
  expect(result.targets[0].environments[0]).toMatchObject({ applicationName: 'other', protectionTier: 'protected' });
  expect(listEnvironments.mock.calls).toEqual([['other'], ['project-one']]);
  expect(list).toHaveBeenCalledWith({ readOnly: true });
  expect(runtime.getCloudTargets).toHaveBeenCalledWith(actor);
  expect(runtime.getApplicationsRuntime).toHaveBeenCalledWith(actor);
  expect(createApplication).not.toHaveBeenCalled();
  expect(createEnvironment).not.toHaveBeenCalled();
});
