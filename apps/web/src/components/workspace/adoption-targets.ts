/**
 * Which Environments an "Adopt" can target. Adopting starts from a resource found in the GCP
 * project, which belongs to no Environment yet, so every Environment of the project is offered,
 * whether the sheet was opened from the project area or from one Environment's workspace.
 * The preselected one is the Environment in context (`?env=` on project pages), else the current one.
 */
import type { Environment } from '@soldeck/core';
import type { AdoptionEnvironmentOption } from '@/components/services/ownership-change-sheet';

type EnvironmentLike = Pick<Environment, 'id' | 'name' | 'protectionTier'>;

export function adoptionEnvironmentOptions(
  environments: readonly EnvironmentLike[] | null | undefined,
  current: EnvironmentLike,
  contextEnvironmentId?: string | null,
): { options: AdoptionEnvironmentOption[]; defaultEnvironmentId: string } {
  const options = environments?.length
    ? environments.map(env => ({ id: env.id, name: env.name, protectionTier: env.protectionTier }))
    : [{ id: current.id, name: current.name, protectionTier: current.protectionTier }];
  const defaultEnvironmentId = contextEnvironmentId && options.some(env => env.id === contextEnvironmentId)
    ? contextEnvironmentId
    : current.id;
  return { options, defaultEnvironmentId };
}
