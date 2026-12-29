import { describe, expect, it, test } from 'vitest';
import {
  parseTopicSpec, subscriptionEnvVarName, topicEnvFor, topicEnvVarName, topicNameProblem, topicPath, topicPushPathProblem,
  topicVariableWords,
} from '../packages/core/src/topics';
import { InvalidManagedResource, parseServiceSpec, type OpenTofuEnvironment, type PlannedResource, type ServiceSpec } from '../packages/core/src/managed-resources';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import { describePlanCosts, estimateResourceCost, TOPIC_BY_USE } from '../packages/core/src/cost-estimate';
import { environmentRecordsFieldPaths } from '../packages/core/src/project-records';
import { requiredApisForResources } from '../apps/worker/src/opentofu-google-apis';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { describeServiceChanges, keepOutsideServiceEnv } from '../apps/worker/src/service-env';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src';
import { managedExtras } from '../packages/db/src/managed-extras';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

// A topic: Soldeck makes it, lets the named services and jobs publish to it (each gets the topic's
// path in SOLDECK_TOPIC_<NAME>), pushes each message to the named services, and gives each named
// puller its own subscription (its path in SOLDECK_SUBSCRIPTION_<NAME>).

const service = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'public' } as const;
const job = { command: ['node'], args: ['run.js'], cpuPreset: '1', memoryPreset: '512Mi' } as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'orders',
};
const web: PlannedResource = { id: 'web', resourceType: 'service', spec: parseServiceSpec({ ...service, name: 'shop-web' }) };
const nightly: PlannedResource = { id: 'nightly', resourceType: 'job', spec: parseJobSpec({ ...job, name: 'nightly' }) };
const orders = (spec: Record<string, unknown>): PlannedResource => ({ id: 'orders', resourceType: 'topic', spec: parseTopicSpec({ name: 'orders', ...spec }) });

describe('the Topic spec', () => {
  it('keeps each list sorted and each name once, and leaves out what is empty or the default path', () => {
    expect(parseTopicSpec({ name: 'orders', publishers: ['b', 'a', 'b'], pullers: [], push: [{ service: 'z', path: '/' }, { service: 'y', path: '/in' }] }))
      .toEqual({ name: 'orders', publishers: ['a', 'b'], push: [{ service: 'y', path: '/in' }, { service: 'z' }] });
    expect(parseTopicSpec({ name: 'orders' })).toEqual({ name: 'orders' });
    expect(parseTopicSpec({ name: 'orders', push: [{ service: 'a', path: '' }] })).toEqual({ name: 'orders', push: [{ service: 'a' }] });
  });

  it('refuses bad names, unknown fields, too many names and bad paths, in plain words', () => {
    expect(topicNameProblem('goog-orders')).toBe('Google Cloud does not accept topic names that start with "goog". Choose another name.');
    expect(topicNameProblem('ab')).toBe('Use at least three characters for the topic name.');
    expect(topicNameProblem('Orders')).toMatch(/lowercase letters, numbers or hyphens/);
    expect(topicNameProblem('orders')).toBeNull();
    expect(() => parseTopicSpec(null)).toThrow('Provide a topic configuration.');
    expect(() => parseTopicSpec({ name: 'orders', ordering: true })).toThrow('Topic settings contain an unknown field.');
    expect(() => parseTopicSpec({ name: 'orders', publishers: Array.from({ length: 21 }, (_, index) => `s${index}`) }))
      .toThrow('Choose up to 20 services or jobs, by name, that may publish to this topic.');
    expect(() => parseTopicSpec({ name: 'orders', pullers: Array.from({ length: 6 }, (_, index) => `s${index}`) }))
      .toThrow('Choose up to 5 services or jobs, by name, that fetch messages from this topic.');
    expect(() => parseTopicSpec({ name: 'orders', push: Array.from({ length: 6 }, (_, index) => ({ service: `s${index}` })) }))
      .toThrow('Choose up to 5 services, by name, that get each message.');
    expect(() => parseTopicSpec({ name: 'orders', push: [{ service: 'a' }, { service: 'a', path: '/x' }] }))
      .toThrow('The service a is listed twice to get each message. List it once.');
    for (const path of ['in', '/a?b', '/a#b', '/a b', '/' + 'a'.repeat(200), '/a\u0001']) {
      expect(topicPushPathProblem(path)).toBe('Enter a path that starts with / and has at most 200 characters, without ? or # or spaces.');
      expect(() => parseTopicSpec({ name: 'orders', push: [{ service: 'a', path }] })).toThrow(InvalidManagedResource);
    }
    expect(topicPushPathProblem('/events/orders')).toBeNull();
  });

  it('names the variables after the topic, and gives each workload the ones of the topics that name it', () => {
    expect(topicEnvVarName('shop-orders')).toBe('SOLDECK_TOPIC_SHOP_ORDERS');
    expect(subscriptionEnvVarName('shop-orders')).toBe('SOLDECK_SUBSCRIPTION_SHOP_ORDERS');
    expect(topicPath('example-project', 'orders')).toBe('projects/example-project/topics/orders');
    const specs = [parseTopicSpec({ name: 'orders', publishers: ['shop-web'], pullers: ['nightly', 'shop-web'] })];
    expect([...topicEnvFor('shop-web', specs)]).toEqual([
      ['SOLDECK_TOPIC_ORDERS', { topic: 'orders', kind: 'topic' }],
      ['SOLDECK_SUBSCRIPTION_ORDERS', { topic: 'orders', kind: 'subscription' }],
    ]);
    expect([...topicEnvFor('nightly', specs).keys()]).toEqual(['SOLDECK_SUBSCRIPTION_ORDERS']);
    expect(topicVariableWords('SOLDECK_TOPIC_ORDERS', { topic: 'orders', kind: 'topic' })).toBe('SOLDECK_TOPIC_ORDERS (the topic orders)');
    expect(topicVariableWords('SOLDECK_SUBSCRIPTION_ORDERS', { topic: 'orders', kind: 'subscription' }))
      .toBe('SOLDECK_SUBSCRIPTION_ORDERS (its subscription of the topic orders)');
  });
});

describe('the runner', () => {
  it('passes topics to OpenTofu only when there are any, and turns on Pub/Sub for them', () => {
    expect(buildOpenTofuVariables(environment, [web])).not.toHaveProperty('topics');
    const variables = buildOpenTofuVariables(environment, [web, nightly, orders({ publishers: ['shop-web'], push: [{ service: 'shop-web', path: '/in' }], pullers: ['nightly'] })]);
    expect(variables.topics).toEqual({ orders: { name: 'orders', publishers: ['shop-web'], push: [{ service: 'shop-web', path: '/in' }], pullers: ['nightly'] } });
    expect(requiredApisForResources([orders({})])).toEqual(['pubsub.googleapis.com']);
    expect(requiredApisForResources([orders({ push: [{ service: 'shop-web' }] })])).toEqual(['iam.googleapis.com', 'pubsub.googleapis.com']);
  });

  it('names each grant and subscription in the preview, by topic and workload', () => {
    const change = (type: string, name: string, key: string | number) => JSON.stringify({ type: 'planned_change', change: { action: 'create', resource: {
      addr: `${type}.${name}[${JSON.stringify(key)}]`, resource_type: type, resource_key: key, resource_name: name } } });
    const output = parseOpenTofuPlan([
      change('google_pubsub_topic', 'topics', 'orders'),
      change('google_pubsub_topic_iam_member', 'publisher', 'orders/service/web'),
      change('google_pubsub_subscription', 'push', 'orders/service/web'),
      change('google_pubsub_subscription', 'pull', 'orders/job/nightly'),
      change('google_pubsub_subscription_iam_member', 'puller', 'orders/job/nightly'),
      change('google_service_account', 'pubsub_push', 0),
      change('google_cloud_run_v2_service_iam_member', 'pubsub_push', 'web'),
      change('google_service_account_iam_member', 'pubsub_token_creator', 0),
      JSON.stringify({ type: 'change_summary', changes: { add: 8, change: 0, remove: 0 } }),
    ].join('\n'), [web, nightly, orders({ publishers: ['shop-web'], push: [{ service: 'shop-web' }], pullers: ['nightly'] })]).planOutput;
    expect(output.split('\n')).toEqual([
      '+ Create Topic orders',
      '+ Create Permission to publish (Pub/Sub publisher) to Topic orders for Service shop-web',
      '+ Create Push subscription (sends each message) of Topic orders for Service shop-web',
      '+ Create Pull subscription (fetches messages) of Topic orders for Job nightly',
      '+ Create Permission to fetch messages (Pub/Sub subscriber) from Topic orders for Job nightly',
      '+ Create Service Account that delivers topic messages',
      '+ Create Permission to deliver topic messages (Cloud Run invoker) to Service shop-web',
      '+ Create Permission for Pub/Sub to sign in as the account that delivers topic messages',
      'Plan: 8 to add, 0 to change, 0 to destroy.',
    ]);
  });

  it('treats the topic variables as its own: never kept as set outside Soldeck, and named in the preview', () => {
    const topic = orders({ publishers: ['shop-web'] });
    const live = new Map([['web', [{ name: 'SOLDECK_TOPIC_ORDERS', value: 'projects/example-project/topics/orders' }, { name: 'MINE', value: 'x' }]]]);
    const kept = (resource: PlannedResource) => (resource.spec as ServiceSpec & { keptEnv?: { name: string }[] }).keptEnv?.map(item => item.name);
    expect(kept(keepOutsideServiceEnv([web, topic], [], live)[0])).toEqual(['MINE']);
    // Also while it is being taken off the topic: it was Soldeck's at the last apply.
    expect(kept(keepOutsideServiceEnv([web, orders({})], [web, topic], live)[0])).toEqual(['MINE']);

    const container = (env: unknown[]) => ({
      template: [{ labels: {}, scaling: [{ min_instance_count: 0, max_instance_count: 3 }], containers: [{ env }], volumes: [] }],
    });
    const view = (before: unknown[], after: unknown[]): TofuPlanView => ({
      format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [{
        address: 'google_cloud_run_v2_service.services["web"]', type: 'google_cloud_run_v2_service', mode: 'managed',
        name: 'services', index: 'web', change: { actions: ['update'], before: container(before), after: container(after) },
      } as never],
    });
    const variable = { name: 'SOLDECK_TOPIC_ORDERS', value: 'projects/example-project/topics/orders', value_source: [] };
    const added = describeServiceChanges(view([], [variable]), [web, topic], [web]);
    expect(added).toMatchObject({ lines: ['Service shop-web, environment variables: adds SOLDECK_TOPIC_ORDERS (the topic orders).'], outsideChanges: [] });
    const removed = describeServiceChanges(view([variable], []), [web, orders({})], [web, topic]);
    expect(removed).toMatchObject({ lines: ['Service shop-web, environment variables: removes SOLDECK_TOPIC_ORDERS (the topic orders).'], outsideChanges: [] });
    const changed = describeServiceChanges(view([{ ...variable, value: 'elsewhere' }], [variable]), [web, topic], [web, topic]);
    expect(changed.outsideChanges).toEqual(['Service shop-web: the variable SOLDECK_TOPIC_ORDERS was changed outside Soldeck. This change sets it back to the path of the topic orders.']);
  });

  it('shows a topic as having no fixed charge, and says how messages are charged', () => {
    expect(estimateResourceCost({ resourceType: 'topic', spec: { name: 'orders' } }, 'us-central1'))
      .toMatchObject({ monthlyUsd: 0, byUse: TOPIC_BY_USE });
    const lines = describePlanCosts([], [orders({})], 'us-central1').join('\n');
    expect(lines).toContain('orders');
    expect(lines).toContain(TOPIC_BY_USE);
  });

  it('keeps every topic field in the records copy', () => {
    expect(environmentRecordsFieldPaths().filter(path => path.startsWith('topic.'))).toEqual([
      'topic.spec', 'topic.spec.name', 'topic.spec.publishers', 'topic.spec.pullers', 'topic.spec.push', 'topic.spec.push[]',
      'topic.spec.push[].path', 'topic.spec.push[].service',
    ]);
  });
});

test('fake cloud: the preview names the grants, subscriptions and variables of a topic, and their removal', async () => {
  const tofu = new FakeOpenTofuExecutionAdapter();
  const topic = orders({ publishers: ['nightly', 'shop-web', 'gone'], push: [{ service: 'shop-web' }], pullers: ['nightly'] });
  const first = await tofu.planEnvironment(environment, [web, nightly, topic]);
  const lines = first.planOutput.split('\n');
  expect(lines).toEqual(expect.arrayContaining([
    '+ Create Topic orders',
    '+ Create Permission to publish (Pub/Sub publisher) to Topic orders for Service shop-web',
    '+ Create Permission to publish (Pub/Sub publisher) to Topic orders for Job nightly',
    '+ Create Push subscription (sends each message) of Topic orders for Service shop-web',
    '+ Create Pull subscription (fetches messages) of Topic orders for Job nightly',
    '+ Create Permission to fetch messages (Pub/Sub subscriber) from Topic orders for Job nightly',
    'Service shop-web, environment variables: adds SOLDECK_TOPIC_ORDERS (the topic orders).',
    'Job nightly, environment variables: adds SOLDECK_TOPIC_ORDERS (the topic orders), SOLDECK_SUBSCRIPTION_ORDERS (its subscription of the topic orders).',
  ]));
  expect(first.planOutput).not.toContain('gone');
  await tofu.applyEnvironment(environment, first.planRef);
  const second = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [web, nightly, orders({ publishers: ['nightly'] })]);
  expect(second.planOutput.split('\n')).toEqual(expect.arrayContaining([
    '- Delete Permission to publish (Pub/Sub publisher) to Topic orders for Service shop-web',
    '- Delete Push subscription (sends each message) of Topic orders for Service shop-web',
    'Service shop-web, environment variables: removes SOLDECK_TOPIC_ORDERS (the topic orders).',
    'Job nightly, environment variables: removes SOLDECK_SUBSCRIPTION_ORDERS (its subscription of the topic orders).',
  ]));
});

test('a topic names only services and jobs of its environment, and forgets one that is deleted', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'topics-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Topics app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Topics', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const other = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Other', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const scope = { actor: 'Admin', organizationId };
    const resources = managedResources(pool, boss, scope);
    const extras = managedExtras(pool, boss, scope);
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = async (changeId: string) => {
      await expect.poll(async () => (await resources.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
      return resources.getChange(changeId);
    };
    const named = async (environmentId: string, name: string) =>
      (await resources.listForEnvironment(environmentId)).find(resource => resource.name === name)!;

    await settled((await resources.upsertService(env.id, { ...service, name: 'shop-web' })).change.id);
    await settled((await extras.upsertJob(env.id, { ...job, name: 'nightly' })).change!.id);

    // Names must be services or jobs Soldeck created in this environment; push goes to services only.
    await expect(extras.upsertTopic(other.id, { name: 'orders', publishers: ['shop-web'] }))
      .rejects.toThrow('shop-web is not a service or job Soldeck created in this environment. Choose services or jobs of this environment that may publish to this topic.');
    await expect(extras.upsertTopic(env.id, { name: 'orders', push: [{ service: 'nightly' }] }))
      .rejects.toThrow('nightly is not a service Soldeck created in this environment. Choose services of this environment that get each message.');
    await expect(extras.upsertTopic(env.id, { name: 'orders', pullers: ['nobody'] }))
      .rejects.toThrow('nobody is not a service or job Soldeck created in this environment. Choose services or jobs of this environment that fetch messages from this topic.');
    expect((await extras.listForEnvironment(env.id, 'topic'))).toEqual([]);

    const created = await extras.upsertTopic(env.id, { name: 'orders', publishers: ['shop-web', 'nightly'], push: [{ service: 'shop-web', path: '/events' }], pullers: ['nightly'] });
    const done = await settled(created.change!.id);
    expect(done.planOutput).toContain('+ Create Topic orders');
    expect(done.planOutput).toContain('Job nightly, environment variables: adds SOLDECK_TOPIC_ORDERS (the topic orders), SOLDECK_SUBSCRIPTION_ORDERS (its subscription of the topic orders).');
    expect(done.planOutput).toContain(TOPIC_BY_USE);
    expect((await named(env.id, 'orders')).spec).toEqual({ name: 'orders', publishers: ['nightly', 'shop-web'], push: [{ service: 'shop-web', path: '/events' }], pullers: ['nightly'] });
    // The same settings again change nothing.
    expect(await extras.upsertTopic(env.id, { name: 'orders', publishers: ['nightly', 'shop-web'], push: [{ service: 'shop-web', path: '/events' }], pullers: ['nightly'] }))
      .toMatchObject({ unchanged: true });
    // A topic name is the project's: another environment cannot take it.
    await settled((await resources.upsertService(other.id, { ...service, name: 'other-web' })).change.id);
    await expect(extras.upsertTopic(other.id, { name: 'orders' })).rejects.toThrow('The name "orders" is already in use for a topic.');

    // A deleted service is taken off the topic, so a new service of its name gets nothing.
    const removal = await resources.removeService(env.id, (await named(env.id, 'shop-web')).id, new Set(['permanent_delete'])) as { change: { id: string } };
    const removed = await settled(removal.change.id);
    expect(removed.planOutput).toContain('- Delete Permission to publish (Pub/Sub publisher) to Topic orders for Service shop-web');
    expect((await named(env.id, 'orders')).spec).toEqual({ name: 'orders', publishers: ['nightly'], pullers: ['nightly'] });

    // Deleting the topic needs the explicit flag, and takes its grants and subscriptions with it.
    const topicId = (await named(env.id, 'orders')).id;
    await expect(extras.removeManagedResource(env.id, topicId, 'topic')).rejects.toThrow(/topic orders/i);
    const deletion = await extras.removeManagedResource(env.id, topicId, 'topic', undefined, new Set(['permanent_delete'])) as { change: { id: string } };
    const deleted = await settled(deletion.change.id);
    expect(deleted.planOutput).toContain('- Delete Topic orders');
    expect(deleted.planOutput).toContain('Job nightly, environment variables: removes SOLDECK_TOPIC_ORDERS (the topic orders), SOLDECK_SUBSCRIPTION_ORDERS (its subscription of the topic orders).');
    expect(await extras.listForEnvironment(env.id, 'topic')).toEqual([]);
  } finally {
    await close();
  }
});

test('an environment has at most 20 topics', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'topics-limit-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Topic limit app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Limit', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    for (let index = 0; index < 20; index++) {
      await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, 'topic', $3, $4, $4, 'healthy')`, [organizationId, env.id, `topic-${index}`, { name: `topic-${index}` }]);
    }
    const extras = managedExtras(pool, boss, { actor: 'Admin', organizationId });
    await expect(extras.upsertTopic(env.id, { name: 'one-more' }))
      .rejects.toThrow('An environment can have at most 20 topics. Delete a topic first, or use another environment.');
  } finally {
    await close();
  }
});
