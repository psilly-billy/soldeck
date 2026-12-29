import type { Pool, PoolClient } from 'pg';
import { InvalidManagedResource } from '../../../core/src/managed-resources';
import { TOPIC_LIMITS, topicPublishers, topicPullers, topicPushTargets, type TopicSpec } from '../../../core/src/topics';

type Db = Pool | PoolClient;

/** A row Soldeck still has for a workload: not deleted from Google Cloud, not released, not adopted. */
const LIVE_WORKLOAD = `released_at IS NULL AND adoption IS NULL AND status <> 'destroyed'
  AND NOT (status = 'healthy' AND applied_spec IS NULL)`;

/**
 * Each workload newly named on a topic must be one Soldeck created in the same Environment: the
 * grants go to its own service account, and the variables are set on it. Push goes to services
 * only (a job has no address). Only names that are new are checked, so a topic whose workload was
 * deleted since can still be edited.
 */
export async function assertTopicWorkloads(db: Db, organizationId: string, environmentId: string,
  spec: TopicSpec, previous: Partial<TopicSpec> | undefined) {
  const before = previous ?? {};
  const added = (now: readonly string[], was: readonly string[]) => now.filter(name => !was.includes(name));
  const publishers = added(topicPublishers(spec), topicPublishers(before));
  const push = added(topicPushTargets(spec).map(target => target.service), topicPushTargets(before).map(target => target.service));
  const pullers = added(topicPullers(spec), topicPullers(before));
  const names = [...new Set([...publishers, ...push, ...pullers])];
  if (!names.length) return;
  const { rows } = await db.query<{ name: string; resourceType: 'service' | 'job' }>(`SELECT name, resource_type AS "resourceType"
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('service', 'job')
      AND name = ANY($3::text[]) AND ${LIVE_WORKLOAD}`, [organizationId, environmentId, names]);
  const services = new Set(rows.filter(row => row.resourceType === 'service').map(row => row.name));
  const workloads = new Set(rows.map(row => row.name));
  const publisher = publishers.find(name => !workloads.has(name));
  if (publisher) {
    throw new InvalidManagedResource(`${publisher} is not a service or job Soldeck created in this environment. `
      + 'Choose services or jobs of this environment that may publish to this topic.');
  }
  const target = push.find(name => !services.has(name));
  if (target) {
    throw new InvalidManagedResource(`${target} is not a service Soldeck created in this environment. `
      + 'Choose services of this environment that get each message.');
  }
  const puller = pullers.find(name => !workloads.has(name));
  if (puller) {
    throw new InvalidManagedResource(`${puller} is not a service or job Soldeck created in this environment. `
      + 'Choose services or jobs of this environment that fetch messages from this topic.');
  }
}

/** A new topic may not make more than `TOPIC_LIMITS.maxTopicsPerEnvironment` in its Environment. */
export async function assertTopicLimit(db: Db, organizationId: string, environmentId: string, name: string) {
  const { rows: [row] } = await db.query<{ others: number; exists: boolean }>(`SELECT
      count(*) FILTER (WHERE name <> $3)::int AS others, bool_or(name = $3) AS exists
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'topic'
      AND released_at IS NULL AND status <> 'destroyed' AND NOT (status = 'healthy' AND applied_spec IS NULL)`,
  [organizationId, environmentId, name]);
  if (!row?.exists && (row?.others ?? 0) >= TOPIC_LIMITS.maxTopicsPerEnvironment) {
    throw new InvalidManagedResource(`An environment can have at most ${TOPIC_LIMITS.maxTopicsPerEnvironment} topics. `
      + 'Delete a topic first, or use another environment.');
  }
}

/**
 * Takes deleted workloads off every topic of the Environment, as `forgetCallers` does for callers:
 * a service or job that later takes the same name gets no grant, subscription or variable. A name
 * that is still a live service or job of the Environment (a job named like a deleted service) stays
 * where that kind may be.
 */
export async function forgetTopicWorkloads(db: Db, organizationId: string, environmentId: string, names: readonly string[]) {
  if (!names.length) return;
  const { rows: topics } = await db.query<{ id: string; spec: Partial<TopicSpec> | null; appliedSpec: Partial<TopicSpec> | null }>(`
    SELECT id, spec, applied_spec AS "appliedSpec" FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'topic' AND released_at IS NULL
      AND (spec::text LIKE ANY($3::text[]) OR applied_spec::text LIKE ANY($3::text[]))`,
  [organizationId, environmentId, names.map(name => `%"${name}"%`)]);
  if (!topics.length) return;
  const { rows: live } = await db.query<{ name: string; resourceType: 'service' | 'job' }>(`SELECT name, resource_type AS "resourceType"
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('service', 'job')
      AND name = ANY($3::text[]) AND ${LIVE_WORKLOAD}`, [organizationId, environmentId, names]);
  const gone = new Set(names.filter(name => !live.some(row => row.name === name)));
  const goneServices = new Set(names.filter(name => !live.some(row => row.name === name && row.resourceType === 'service')));
  const forget = (spec: Partial<TopicSpec> | null) => {
    if (!spec) return spec;
    const { publishers, push, pullers, ...rest } = spec;
    const keptPublishers = (publishers ?? []).filter(name => !gone.has(name));
    const keptPush = (push ?? []).filter(target => !goneServices.has(target.service));
    const keptPullers = (pullers ?? []).filter(name => !gone.has(name));
    return {
      ...rest,
      ...(keptPublishers.length ? { publishers: keptPublishers } : {}),
      ...(keptPush.length ? { push: keptPush } : {}),
      ...(keptPullers.length ? { pullers: keptPullers } : {}),
    };
  };
  for (const topic of topics) {
    const spec = forget(topic.spec);
    const appliedSpec = forget(topic.appliedSpec);
    if (JSON.stringify(spec) === JSON.stringify(topic.spec) && JSON.stringify(appliedSpec) === JSON.stringify(topic.appliedSpec)) continue;
    await db.query(`UPDATE managed_resources SET spec = $4, applied_spec = $5
      WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
    [organizationId, environmentId, topic.id, spec, appliedSpec]);
  }
}
