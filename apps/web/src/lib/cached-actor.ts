import { cache } from 'react';
import type { ActorContext } from '@soldeck/core';

/**
 * Serializes an `ActorContext` (including its `hiddenCloudTargetIds`) into a canonical string
 * suitable as a React `cache()` key, and rebuilds the `ActorContext` from that key without
 * dropping any field.
 *
 * React's `cache()` compares arguments with `Object.is`, so passing an `ActorContext` object
 * directly would miss the cache across `generateMetadata` and the page component when each calls
 * `resolvePageAuth()`. Keying on this serialized string keeps the per-request cache hit while
 * guaranteeing that `hiddenCloudTargetIds` is part of both the cache key and the rebuilt actor.
 */
export function serializeActorKey(actor: ActorContext): string {
  const hidden = actor.hiddenCloudTargetIds?.length
    ? [...new Set(actor.hiddenCloudTargetIds)].sort()
    : [];
  return JSON.stringify([
    actor.organizationId,
    actor.actor,
    actor.googleEmail ?? '',
    hidden,
  ]);
}

export function deserializeActorKey(key: string): ActorContext {
  const [organizationId, actor, googleEmail, hidden] = JSON.parse(key) as [
    string,
    string,
    string,
    string[],
  ];
  return {
    organizationId,
    actor,
    ...(googleEmail ? { googleEmail } : {}),
    ...(hidden.length ? { hiddenCloudTargetIds: hidden } : {}),
  };
}

/**
 * Wraps a per-request page loader in React `cache()` keyed on the full `ActorContext`
 * (including `hiddenCloudTargetIds`) plus primitive arguments.
 */
export function cacheForActor<Args extends readonly (string | number | boolean)[], Result>(
  loader: (actor: ActorContext, ...args: Args) => Result,
): (actor: ActorContext, ...args: Args) => Result {
  const memoized = typeof cache === 'function'
    ? cache((actorKey: string, ...args: Args): Result => loader(deserializeActorKey(actorKey), ...args))
    : (actorKey: string, ...args: Args): Result => loader(deserializeActorKey(actorKey), ...args);
  return (actor: ActorContext, ...args: Args) => memoized(serializeActorKey(actor), ...args);
}
