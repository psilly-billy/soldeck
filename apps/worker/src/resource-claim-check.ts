import type { Pool } from 'pg';
import {
  INSTALL_MARKER_FILE, decideClaimLiveCheck, ownInstallIds, parseInstallMarker,
  type ClaimBucketFindings, type ClaimLiveCheck, type OwnershipChange, type ResourceClaimRecord,
} from '@soldeck/core';
import { installOwnershipContext } from '@soldeck/db';
import {
  ENVIRONMENT_RECORDS_FILE, EnvironmentRecordsError, parseEnvironmentRecords, type EnvironmentRecords,
} from '../../../packages/core/src/project-records';
import { rebuildRefusal } from '../../../packages/core/src/records-rebuild';
import { findRecordsTarget, rebuildContext } from '../../../packages/db/src/records-rebuild';
import { DATABASE_SCHEMA_VERSION } from '../../../packages/db/src/schema-version';
import type { StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';
import { RecordsBucketMissingError, type StateLocationResolver } from './state-location';
import { leftBehindByMove } from './records-rebuild-worker';
import { recordsCopyMovedRefusal } from '../../../packages/core/src/state-location';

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

/** Why a records copy cannot be rebuilt here, or null when it can (the same refusal "Rebuild this environment here" gives). */
export type RecordsCopyJudge = (records: EnvironmentRecords, bucket: string) => Promise<string | null>;

/**
 * Reads one bucket for one environment's marker(s), state object and records copy. Throws on any
 * storage error. `judge`: whether a records copy found can be rebuilt here; without it every
 * readable copy counts as one that can.
 */
export async function readClaimBucket(
  location: Bucket, environmentId: string, judge?: RecordsCopyJudge,
): Promise<Omit<ClaimBucketFindings, 'bucketsChecked'>> {
  if (!ENVIRONMENT_ID.test(environmentId)) throw new Error('The soldeck-env label is not a valid environment id.');
  const listed = await location.store.list('soldeck/');
  if (listed.kind === 'storage_error') throw listed.error;
  const findings: Omit<ClaimBucketFindings, 'bucketsChecked'> = {
    markers: [], unreadableMarker: false, stateObjectFound: false, recordsCopyFound: false,
  };
  for (const key of listed.value) {
    const parts = key.split('/');
    // soldeck/<org>/<env>/<file>: only the environment's own top-level objects.
    if (parts.length !== 4 || parts[0] !== 'soldeck' || parts[2].toLowerCase() !== environmentId) continue;
    if (parts[3] === 'default.tfstate') findings.stateObjectFound = true;
    if (parts[3] === ENVIRONMENT_RECORDS_FILE) {
      const copy = await location.store.get(key);
      if (copy.kind === 'storage_error') throw copy.error;
      if (copy.kind === 'not_found') continue;
      // A copy a state move left behind is not kept up to date and cannot be rebuilt: it does not block the claim.
      const left = await leftBehindByMove(location.store, parts.slice(0, 3).join('/'), copy.value.generation,
        new Set(listed.value.filter(other => other.startsWith(`${parts.slice(0, 3).join('/')}/`)).map(other => other.split('/')[3])));
      const refusal = left ? recordsCopyMovedRefusal(left) : await recordsCopyRefusal(copy.value.bytes, location.bucket, judge);
      // One copy that can be rebuilt is enough to send the user to the rebuild.
      findings.recordsCopyRefusal = findings.recordsCopyFound && !findings.recordsCopyRefusal ? null : refusal;
      findings.recordsCopyFound = true;
    }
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

async function recordsCopyRefusal(bytes: Buffer, bucket: string, judge?: RecordsCopyJudge): Promise<string | null> {
  let records: EnvironmentRecords;
  try {
    records = parseEnvironmentRecords(bytes, { currentSchemaVersion: DATABASE_SCHEMA_VERSION });
  } catch (error) {
    if (error instanceof EnvironmentRecordsError) return error.message;
    throw error;
  }
  return judge ? judge(records, bucket) : null;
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
    const judge: RecordsCopyJudge = async (records, bucket) => {
      const target = await findRecordsTarget(this.pool, change.organizationId, change.cloudTargetId);
      if (!target) return 'This project is not connected here.';
      return rebuildRefusal(records, await rebuildContext(this.pool, change.organizationId, target, records, bucket));
    };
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
      const findings: ClaimBucketFindings = {
        bucketsChecked, markers: [], unreadableMarker: false, stateObjectFound: false, recordsCopyFound: false,
      };
      const conventional = this.projectBucket?.(change.identity.projectId);
      if (conventional && !buckets.some(bucket => bucket.bucket === conventional.bucket)) {
        const listed = await conventional.store.list('soldeck/');
        const missing = listed.kind === 'storage_error' && /HTTP 404\b/.test(`${listed.error.message} ${String((listed.error as { cause?: unknown }).cause ?? '')}`);
        if (!missing) buckets.push(conventional);
      }
      for (const bucket of buckets) {
        const read = await readClaimBucket(bucket, claim.labelEnvironmentId, judge);
        bucketsChecked.push(bucket.bucket);
        findings.markers.push(...read.markers);
        findings.unreadableMarker ||= read.unreadableMarker;
        findings.stateObjectFound ||= read.stateObjectFound;
        if (read.recordsCopyFound) {
          findings.recordsCopyRefusal = findings.recordsCopyFound && !findings.recordsCopyRefusal ? null : read.recordsCopyRefusal ?? null;
          findings.recordsCopyFound = true;
        }
      }
      return decideClaimLiveCheck(claim, findings, own);
    } catch {
      return decideClaimLiveCheck(claim, { error: true, bucketsChecked }, own);
    }
  }
}
