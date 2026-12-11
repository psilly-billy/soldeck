import type { Pool } from 'pg';
import {
  INSTALL_MARKER_FILE, decideClaimLiveCheck, ownInstallIds, parseInstallMarker,
  type ClaimBucketFindings, type ClaimLiveCheck, type OwnershipChange, type ResourceClaimRecord,
} from '@soldeck/core';
import { installOwnershipContext } from '@soldeck/db';
import type { StructuralArtifactStore } from './structural-artifact-store';
import { RecordsBucketMissingError, type StateLocationResolver } from './state-location';

/*
 * The live-install check behind "This is mine". The web app has no GCS access, so the worker does
 * it, right before planning a claim and again right before importing.
 *
 * It looks for `soldeck/<any org>/<soldeck-env label>/install.json` (and that environment's
 * `default.tfstate`) in this project's state bucket and, when this install has one, its legacy
 * shared bucket. A marker naming an install other than this one means that install is known and
 * live: the claim is refused. A storage error refuses the claim too: Soldeck never claims blind.
 */

export interface ClaimLiveCheckPort {
  check(change: OwnershipChange, claim: ResourceClaimRecord): Promise<ClaimLiveCheck>;
}

interface Bucket {
  bucket: string;
  store: StructuralArtifactStore;
}

const ENVIRONMENT_ID = /^[a-z0-9_-]+$/;

/** Reads one bucket for one environment's marker(s) and state object. Throws on any storage error. */
export async function readClaimBucket(location: Bucket, environmentId: string): Promise<Omit<ClaimBucketFindings, 'bucketsChecked'>> {
  if (!ENVIRONMENT_ID.test(environmentId)) throw new Error('The soldeck-env label is not a valid environment id.');
  const listed = await location.store.list('soldeck/');
  if (listed.kind === 'storage_error') throw listed.error;
  const findings: Omit<ClaimBucketFindings, 'bucketsChecked'> = { markers: [], unreadableMarker: false, stateObjectFound: false };
  for (const key of listed.value) {
    const parts = key.split('/');
    // soldeck/<org>/<env>/<file>: only the environment's own top-level objects.
    if (parts.length !== 4 || parts[0] !== 'soldeck' || parts[2].toLowerCase() !== environmentId) continue;
    if (parts[3] === 'default.tfstate') findings.stateObjectFound = true;
    if (parts[3] !== INSTALL_MARKER_FILE) continue;
    const object = await location.store.get(key);
    if (object.kind === 'storage_error') throw object.error;
    if (object.kind === 'not_found') continue;
    const marker = parseInstallMarker(object.value.bytes);
    if (marker) findings.markers.push({ installId: marker.installId, lastAppliedAt: marker.lastAppliedAt });
    else findings.unreadableMarker = true;
  }
  return findings;
}

export class StateBucketClaimCheck implements ClaimLiveCheckPort {
  /**
   * `stateLocation`: the worker's resolver (the project's recorded bucket). `legacy`: this
   * install's shared `SOLDECK_STATE_BUCKET`, when it has one.
   */
  constructor(
    private readonly pool: Pool,
    private readonly stateLocation: StateLocationResolver,
    private readonly legacy?: Bucket | null,
    /**
     * Opens `<projectId>-soldeck-state`, the bucket any other install would use for this project.
     * It matters when this install keeps the project's state in its legacy bucket: the other
     * install's marker is then in a bucket the resolver never returns. A bucket that does not
     * exist holds no marker.
     */
    private readonly projectBucket?: (projectId: string) => Bucket,
  ) {}

  async check(change: OwnershipChange, claim: ResourceClaimRecord): Promise<ClaimLiveCheck> {
    const own = ownInstallIds(await installOwnershipContext(this.pool));
    const bucketsChecked: string[] = [];
    try {
      // A check only reads: a project without a records bucket keeps none (it is never created here).
      const located = await this.stateLocation({
        organizationId: change.organizationId, projectId: change.identity.projectId, cloudTargetId: change.cloudTargetId,
      }, { create: false }).catch(error => {
        if (error instanceof RecordsBucketMissingError) return null;
        throw error;
      });
      const buckets: Bucket[] = located ? [located] : [];
      if (this.legacy && this.legacy.bucket !== located?.bucket) buckets.push(this.legacy);
      const findings: ClaimBucketFindings = { bucketsChecked, markers: [], unreadableMarker: false, stateObjectFound: false };
      const conventional = this.projectBucket?.(change.identity.projectId);
      if (conventional && !buckets.some(bucket => bucket.bucket === conventional.bucket)) {
        const listed = await conventional.store.list('soldeck/');
        const missing = listed.kind === 'storage_error' && /HTTP 404\b/.test(`${listed.error.message} ${String((listed.error as { cause?: unknown }).cause ?? '')}`);
        if (!missing) buckets.push(conventional);
      }
      for (const bucket of buckets) {
        const read = await readClaimBucket(bucket, claim.labelEnvironmentId);
        bucketsChecked.push(bucket.bucket);
        findings.markers.push(...read.markers);
        findings.unreadableMarker ||= read.unreadableMarker;
        findings.stateObjectFound ||= read.stateObjectFound;
      }
      return decideClaimLiveCheck(claim, findings, own);
    } catch {
      return decideClaimLiveCheck(claim, { error: true, bucketsChecked }, own);
    }
  }
}
