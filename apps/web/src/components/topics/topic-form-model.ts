/**
 * Pure form state, validation and spec builder for Pub/Sub topics.
 * Mirrors the server rules in packages/core/src/topics.ts so invalid settings are caught
 * before anything leaves the browser.
 */
import type { ManagedResource } from '@soldeck/core';
import {
  TOPIC_LIMITS,
  TOPIC_SUBSCRIPTION_SETTINGS,
  parseTopicSpec,
  subscriptionEnvVarName,
  topicEnvVarName,
  topicNameProblem,
  topicPublishers,
  topicPullers,
  topicPushPathProblem,
  topicPushTargets,
  type TopicSpec,
} from '../../../../../packages/core/src/topics';
import { GLOBAL_PRICES } from '../../../../../packages/core/src/gcp-prices';
import { errorMessage } from '@/lib/api';
import type { WorkspaceResource } from '@/components/workspace/model';

export interface TopicPushFormRow {
  service: string;
  /** Empty string means default `/`. */
  path: string;
}

export interface TopicFormValues {
  name: string;
  publishers: string[];
  push: TopicPushFormRow[];
  pullers: string[];
}

export const TOPIC_CREATE_DESCRIPTION =
  'A Google Cloud Pub/Sub topic for sending messages between services and jobs in this environment.';

export const TOPIC_COST_LINE =
  `No fixed charge. The first ${GLOBAL_PRICES.pubsubFreeGib} GB of message data a month is free for the billing account, `
  + `then about $${GLOBAL_PRICES.pubsubDeliveryTib} per TB.`;

export const TOPIC_DELIVERY_SETTINGS_LINE =
  `Every subscription waits ${TOPIC_SUBSCRIPTION_SETTINGS.ackDeadlineSeconds} seconds for an acknowledgement, `
  + `keeps unacknowledged messages for ${TOPIC_SUBSCRIPTION_SETTINGS.messageRetentionDays} days, never expires while idle, `
  + `and retries from ${TOPIC_SUBSCRIPTION_SETTINGS.retryMinimumBackoffSeconds} seconds up to `
  + `${Math.round(TOPIC_SUBSCRIPTION_SETTINGS.retryMaximumBackoffSeconds / 60)} minutes. `
  + 'These settings are fixed and cannot be changed here.';

/** Defaults for a new topic, or the current spec when editing. */
export function initialTopicValues(
  resource?: WorkspaceResource,
  initialSpec?: Record<string, unknown>,
): TopicFormValues {
  const spec = resource?.managed?.spec ?? initialSpec ?? {};
  const rawName = resource?.name ?? (typeof spec.name === 'string' ? spec.name : '');
  const push = topicPushTargets(spec).map(target => ({
    service: target.service,
    path: target.path === '/' ? '' : target.path,
  }));
  return {
    name: rawName,
    publishers: [...new Set(topicPublishers(spec))],
    push,
    pullers: [...new Set(topicPullers(spec))],
  };
}

/** Counts live topics in the environment (matching `assertTopicLimit` on the server). */
export function countEnvironmentTopics(managed: readonly ManagedResource[]): number {
  return managed.filter(item =>
    item.resourceType === 'topic'
    && !item.releasedAt
    && !(item.status === 'healthy' && !item.appliedSpec),
  ).length;
}

/** Request payload for POST /api/environments/{id}/topics, matching `parseTopicSpec` stored shape. */
export function buildTopicSpec(values: TopicFormValues): TopicSpec {
  const publishers = [...new Set(values.publishers)].sort();
  const pullers = [...new Set(values.pullers)].sort();
  const seen = new Set<string>();
  const push = values.push
    .filter(item => {
      if (seen.has(item.service)) return false;
      seen.add(item.service);
      return true;
    })
    .map(item => {
      const trimmed = item.path.trim();
      return trimmed === '' || trimmed === '/' ? { service: item.service } : { service: item.service, path: trimmed };
    })
    .sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
  return {
    name: values.name,
    ...(publishers.length ? { publishers } : {}),
    ...(push.length ? { push } : {}),
    ...(pullers.length ? { pullers } : {}),
  };
}

/**
 * Parses the form values through the server's own parser so limits and messages match exactly.
 */
export function parseTopicFormValues(values: TopicFormValues): { spec: TopicSpec } | { problem: string } {
  const nameProblem = topicNameProblem(values.name);
  if (nameProblem) return { problem: nameProblem };
  if (values.publishers.length > TOPIC_LIMITS.maxPublishers) {
    return { problem: `Choose up to ${TOPIC_LIMITS.maxPublishers} services or jobs, by name, that may publish to this topic.` };
  }
  if (values.push.length > TOPIC_LIMITS.maxPush) {
    return { problem: `Choose up to ${TOPIC_LIMITS.maxPush} services, by name, that get each message.` };
  }
  const seenPush = new Set<string>();
  for (const target of values.push) {
    if (seenPush.has(target.service)) {
      return { problem: `The service ${target.service} is listed twice to get each message. List it once.` };
    }
    seenPush.add(target.service);
    const trimmed = target.path.trim();
    if (trimmed !== '' && trimmed !== '/') {
      const pathProblem = topicPushPathProblem(trimmed);
      if (pathProblem) return { problem: pathProblem };
    }
  }
  if (values.pullers.length > TOPIC_LIMITS.maxPullers) {
    return { problem: `Choose up to ${TOPIC_LIMITS.maxPullers} services or jobs, by name, that fetch messages from this topic.` };
  }
  try {
    return { spec: parseTopicSpec(buildTopicSpec(values)) };
  } catch (error) {
    return { problem: errorMessage(error, 'Enter valid topic settings.') };
  }
}

/** Variables each chosen workload gets from this topic, sorted by workload name. */
export function topicWorkloadVariables(values: TopicFormValues): { workload: string; variables: string[] }[] {
  const safeName = values.name.trim() || 'name';
  const topicVar = topicEnvVarName(safeName);
  const subVar = subscriptionEnvVarName(safeName);
  const byWorkload = new Map<string, string[]>();
  const add = (workload: string, variable: string) => {
    const existing = byWorkload.get(workload) ?? [];
    if (!existing.includes(variable)) existing.push(variable);
    byWorkload.set(workload, existing);
  };
  for (const name of values.publishers) add(name, topicVar);
  for (const name of values.pullers) add(name, subVar);
  return [...byWorkload.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([workload, variables]) => ({ workload, variables }));
}
