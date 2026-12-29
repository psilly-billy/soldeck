/**
 * Pub/Sub topics of an Environment: one Google Cloud Pub/Sub topic, the services and jobs of the
 * same Environment that may publish to it, and where its messages go (a push subscription per
 * service that gets each message as an HTTPS request, a pull subscription per workload that fetches
 * messages itself). Every subscription has the same fixed settings (`TOPIC_SUBSCRIPTION_SETTINGS`).
 */
import { InvalidManagedResource } from './managed-resources';

/** One service that gets each message of a topic as an HTTPS request (a push subscription). */
export interface TopicPushTarget {
  service: string;
  /** Where on the service the request goes: starts with `/`. Missing means `/`. */
  path?: string;
}

export interface TopicSpec {
  /** Same naming rule as the other kinds, at least three characters; unique among topics of the environment. */
  name: string;
  /** Services or jobs of this environment that may publish, by name, sorted. Missing means none. */
  publishers?: string[];
  /** Services of this environment that get each message as an HTTPS request (push), sorted by service. At most 5; a service at most once. */
  push?: TopicPushTarget[];
  /** Services or jobs of this environment that fetch messages themselves (pull), by name, sorted. At most 5. */
  pullers?: string[];
}

export const TOPIC_LIMITS = {
  /** Topics in one environment. */
  maxTopicsPerEnvironment: 20,
  maxPublishers: 20,
  maxPush: 5,
  maxPullers: 5,
  /** Characters of a push path, the leading `/` included. */
  maxPathLength: 200,
} as const;

/**
 * The settings every subscription Soldeck makes has, not configurable: Pub/Sub waits 60 seconds for
 * an acknowledgement (for push, also the request timeout), keeps unacknowledged messages 7 days,
 * never deletes an idle subscription, and tries a message again after 10 seconds, doubling up to 10
 * minutes. There is no dead-letter topic. The module (infra/opentofu/serverless-core/pubsub.tf) sets the same.
 */
export const TOPIC_SUBSCRIPTION_SETTINGS = {
  ackDeadlineSeconds: 60,
  messageRetentionDays: 7,
  retryMinimumBackoffSeconds: 10,
  retryMaximumBackoffSeconds: 600,
} as const;

/**
 * How the change preview names what a topic makes in Google Cloud, before the names of the topic and
 * the workload: "+ Create Permission to publish (Pub/Sub publisher) to Topic orders for Service web".
 * The real preview (apps/worker/src/plan-names.ts) and the fake cloud's use the same words.
 */
export const TOPIC_PLAN_LABELS = {
  topic: 'Topic',
  publisher: 'Permission to publish (Pub/Sub publisher) to Topic',
  push: 'Push subscription (sends each message) of Topic',
  pull: 'Pull subscription (fetches messages) of Topic',
  puller: 'Permission to fetch messages (Pub/Sub subscriber) from Topic',
  pushAccount: 'Service Account that delivers topic messages',
  pushInvoker: 'Permission to deliver topic messages (Cloud Run invoker) to Service',
  tokenCreator: 'Permission for Pub/Sub to sign in as the account that delivers topic messages',
} as const;

/** How the preview names a variable a topic gives a workload: "SOLDECK_TOPIC_ORDERS (the topic orders)". */
export function topicVariableWords(variable: string, about: { topic: string; kind: 'topic' | 'subscription' }): string {
  return about.kind === 'topic' ? `${variable} (the topic ${about.topic})` : `${variable} (its subscription of the topic ${about.topic})`;
}

const workloadName = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** The variable in which a publisher gets the topic's full path, for example `SOLDECK_TOPIC_ORDERS`. */
export function topicEnvVarName(topicName: string): string {
  return 'SOLDECK_TOPIC_' + topicName.replace(/-/g, '_').toUpperCase();
}

/** The variable in which a puller gets its subscription's full path, for example `SOLDECK_SUBSCRIPTION_ORDERS`. */
export function subscriptionEnvVarName(topicName: string): string {
  return 'SOLDECK_SUBSCRIPTION_' + topicName.replace(/-/g, '_').toUpperCase();
}

/** The full path of a topic, as a publisher gets it: `projects/<project>/topics/<name>`. */
export function topicPath(projectId: string, topicName: string): string {
  return `projects/${projectId}/topics/${topicName}`;
}

const names = (spec: unknown, field: 'publishers' | 'pullers'): string[] => {
  const list = spec && typeof spec === 'object' ? (spec as Record<string, unknown>)[field] : undefined;
  return Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : [];
};

/** The workloads that may publish to a Topic spec (its `publishers`), or none. */
export function topicPublishers(spec: unknown): string[] {
  return names(spec, 'publishers');
}

/** The workloads that pull from a Topic spec (its `pullers`), or none. */
export function topicPullers(spec: unknown): string[] {
  return names(spec, 'pullers');
}

/** The services a Topic spec pushes to (its `push`), each with its path (`/` when not set), or none. */
export function topicPushTargets(spec: unknown): { service: string; path: string }[] {
  const list = spec && typeof spec === 'object' ? (spec as { push?: unknown }).push : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const { service, path } = item as { service?: unknown; path?: unknown };
    return typeof service === 'string' ? [{ service, path: typeof path === 'string' && path ? path : '/' }] : [];
  });
}

/** Every workload a Topic spec names (publishers, push services and pullers), each once, sorted. */
export function topicWorkloads(spec: unknown): string[] {
  return [...new Set([...topicPublishers(spec), ...topicPushTargets(spec).map(target => target.service), ...topicPullers(spec)])].sort();
}

/**
 * The variables Soldeck gives one service or job because of the environment's topics, by variable
 * name, with the topic each one is about: `SOLDECK_TOPIC_<NAME>` for a publisher, and
 * `SOLDECK_SUBSCRIPTION_<NAME>` for a puller.
 */
export function topicEnvFor(workload: string, topics: readonly { name: string; publishers?: unknown; pullers?: unknown }[]):
  Map<string, { topic: string; kind: 'topic' | 'subscription' }> {
  const variables = new Map<string, { topic: string; kind: 'topic' | 'subscription' }>();
  for (const topic of topics) {
    if (topicPublishers(topic).includes(workload)) variables.set(topicEnvVarName(topic.name), { topic: topic.name, kind: 'topic' });
    if (topicPullers(topic).includes(workload)) variables.set(subscriptionEnvVarName(topic.name), { topic: topic.name, kind: 'subscription' });
  }
  return variables;
}

/**
 * Why a new topic cannot have this name, or null. Google refuses topic names that start with
 * "goog" and names shorter than three characters
 * (https://cloud.google.com/pubsub/docs/pubsub-basics, "Guidelines to name a topic, subscription,
 * schema, or snapshot").
 */
export function topicNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !workloadName.test(name)) {
    return 'Use a name of up to 48 lowercase letters, numbers or hyphens. Start with a letter and end with a letter or number.';
  }
  if (name.length < 3) return 'Use at least three characters for the topic name.';
  if (name.startsWith('goog')) return 'Google Cloud does not accept topic names that start with "goog". Choose another name.';
  return null;
}

/** Why a push path cannot be used, or null. */
export function topicPushPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > TOPIC_LIMITS.maxPathLength
      || /[?#\s]/.test(path) || [...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
    return `Enter a path that starts with / and has at most ${TOPIC_LIMITS.maxPathLength} characters, without ? or # or spaces.`;
  }
  return null;
}

function nameList(input: unknown, max: number, message: string): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length > max || input.some(item => typeof item !== 'string' || !workloadName.test(item))) {
    throw new InvalidManagedResource(message);
  }
  const list = [...new Set(input as string[])].sort();
  return list.length ? list : undefined;
}

function parsePush(input: unknown): TopicPushTarget[] | undefined {
  if (input === undefined || input === null) return undefined;
  const tooMany = `Choose up to ${TOPIC_LIMITS.maxPush} services, by name, that get each message.`;
  if (!Array.isArray(input) || input.length > TOPIC_LIMITS.maxPush) throw new InvalidManagedResource(tooMany);
  const seen = new Set<string>();
  const targets = input.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some(key => key !== 'service' && key !== 'path')) {
      throw new InvalidManagedResource(tooMany);
    }
    const { service, path } = item as { service?: unknown; path?: unknown };
    if (typeof service !== 'string' || !workloadName.test(service)) throw new InvalidManagedResource(tooMany);
    if (seen.has(service)) throw new InvalidManagedResource(`The service ${service} is listed twice to get each message. List it once.`);
    seen.add(service);
    // Missing, empty or `/` is the default and is stored as left out, so equal settings compare equal.
    if (path === undefined || path === null || path === '' || path === '/') return { service };
    const problem = topicPushPathProblem(path);
    if (problem) throw new InvalidManagedResource(problem);
    return { service, path: path as string };
  });
  targets.sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
  return targets.length ? targets : undefined;
}

/**
 * Validates a Topic spec. Lists are sorted and each name kept once; an empty list is left out, so a
 * topic saved with nothing named compares equal to one saved without the fields. Whether each name
 * is a service or job of the environment is asked when the topic is saved (packages/db).
 */
export function parseTopicSpec(input: unknown): TopicSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Provide a topic configuration.');
  }
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some(key => !['name', 'publishers', 'push', 'pullers'].includes(key))) {
    throw new InvalidManagedResource('Topic settings contain an unknown field.');
  }
  const problem = topicNameProblem(fields.name);
  if (problem) throw new InvalidManagedResource(problem);
  const publishers = nameList(fields.publishers, TOPIC_LIMITS.maxPublishers,
    `Choose up to ${TOPIC_LIMITS.maxPublishers} services or jobs, by name, that may publish to this topic.`);
  const push = parsePush(fields.push);
  const pullers = nameList(fields.pullers, TOPIC_LIMITS.maxPullers,
    `Choose up to ${TOPIC_LIMITS.maxPullers} services or jobs, by name, that fetch messages from this topic.`);
  return {
    name: fields.name as string,
    ...(publishers ? { publishers } : {}),
    ...(push ? { push } : {}),
    ...(pullers ? { pullers } : {}),
  };
}
