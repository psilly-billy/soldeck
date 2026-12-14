// Chooses where the retired operator account's describe and remove calls go: the fake cloud or Google.
import { FakeLegacyOperatorTokens } from './fakes/gcp-legacy-operator';
import {
  describeLegacyOperator, removeLegacyOperator, type LegacyOperatorDescription, type LegacyOperatorRemoval,
} from './gcp-legacy-operator';

/** The describe and remove calls Soldeck makes: through the fake cloud when `SOLDECK_USE_FAKE_CLOUD=true`, else as the signed-in account. */
export function legacyOperatorGoogle(env: Record<string, string | undefined> = process.env): {
  describe: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorDescription>;
  remove: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorRemoval>;
} {
  const tokens = env.SOLDECK_USE_FAKE_CLOUD === 'true' ? new FakeLegacyOperatorTokens() : undefined;
  return {
    describe: (projectId, buckets) => describeLegacyOperator(projectId, tokens, buckets),
    remove: (projectId, buckets) => removeLegacyOperator(projectId, tokens, buckets),
  };
}
