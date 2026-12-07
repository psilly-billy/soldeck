import type { Deployment, RolloutReason } from '@soldeck/core';

export const rolloutReasonLabel: Record<RolloutReason, string> = {
  promotion_paused: 'Automatic promotion is paused.',
  promotion_changed: 'Automatic promotion settings changed during the deployment.',
  traffic_changed: 'Service routing changed during the deployment.',
  tag_limit: 'Promotion would exceed the supported traffic target limit.',
  git_push_superseded: 'A newer Git push superseded this automatic promotion.',
  protected_environment: 'Protected environments deploy without traffic. Promote the new revision from the Deployments tab.',
};

export function deploymentWasStaged(deployment: Pick<Deployment, 'rolloutOutcome' | 'mode'> & {status: string}) {
  return deployment.status === 'succeeded' &&
    (deployment.rolloutOutcome === 'staged' || (!deployment.rolloutOutcome && deployment.mode === 'candidate'));
}
