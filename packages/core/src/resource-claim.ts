import { shortInstallId } from './install-identity';

/*
 * "This is mine": the user claims an orphaned resource that discovery keeps read-only because its
 * `soldeck-env` is not one of this install's environments (another install's, or this install's
 * own label for an environment it has no record of).
 *
 * A claim is ordinary adoption (an import into an isolated OpenTofu state) with one recorded
 * override: adoption's refusal of Soldeck-labelled resources. Two OpenTofu states must never own
 * one resource, so the worker reads the environment's install marker from the state bucket right
 * before planning and again right before importing, and refuses when another install still names
 * it. Claiming changes nothing in GCP that adoption does not (adoption imports state only and never
 * relabels).
 */

/** Button and Activity wording. */
export const CLAIM_LABEL = 'This is mine';

/** Audit actions (one per step). */
export const CLAIM_AUDIT_ACTIONS = {
  requested: 'resource_claim_requested',
  refused: 'resource_claim_refused',
  succeeded: 'resource_claim_completed',
  failed: 'resource_claim_failed',
} as const;

/** Resource types a claim can adopt: those the adoption path supports. */
export const CLAIMABLE_RESOURCE_TYPES = ['service'] as const;

/** Where "Rebuild this environment here" is, in words (see records-rebuild.ts). */
export const REBUILD_LOCATION_TEXT =
  '"Rebuild this environment here" under Records from another install, in this project\'s Settings → Connection';

/**
 * For a database, bucket, secret or job: it can be managed again only with its whole environment,
 * rebuilt from the copy of that environment's records in the records bucket.
 */
export const CLAIM_UNSUPPORTED_TYPE_REFUSAL =
  '"This is mine" works only for Cloud Run services. Soldeck can manage this resource again only by rebuilding its whole environment ' +
  `from the copy of its records in the project's records bucket: use ${REBUILD_LOCATION_TEXT}. ` +
  'If that bucket has no copy of its environment, manage it in the Google Cloud console.';

/** The live check found a records copy of the label's environment: rebuild it instead. */
export const CLAIM_RECORDS_COPY_REFUSAL =
  'Soldeck\'s records bucket has a copy of this resource\'s environment, so rebuild that whole environment instead of claiming one resource: ' +
  `use ${REBUILD_LOCATION_TEXT}. Claiming one resource would leave it tracked in two sets of Soldeck records. It was not claimed.`;
export const CLAIM_NOT_ORPHAN_REFUSAL =
  'Only a resource marked "Managed by another Soldeck install" can be claimed. Use Adopt for other resources.';
export const CLAIM_NAME_MISMATCH_REFUSAL = 'Type the resource\'s exact name to claim it.';
export const CLAIM_NO_ENV_LABEL_REFUSAL =
  'This resource does not say which Soldeck environment it belongs to, so Soldeck cannot check whether another install still manages it. It was not claimed.';
export const CLAIM_CHECK_FAILED_REFUSAL =
  'Soldeck could not read its records bucket in this project to check whether another Soldeck install still manages this resource, so it did not claim it. Try again when the bucket can be read.';
export const CLAIM_NO_CHECKER_REFUSAL =
  'This worker cannot read Soldeck\'s records bucket, so it cannot check whether another Soldeck install still manages this resource. It did not claim it.';
export const CLAIM_LABELS_CHANGED_REFUSAL =
  'The resource\'s Soldeck labels changed since the claim was requested. Request the claim again.';

/** One sentence for the risk, shown in the dialog and the docs. */
export const CLAIM_RISK_EXPLANATION =
  'If another Soldeck install still manages this resource, both installs will try to control it and one can destroy what the other runs. Claim it only when that install is gone for good.';

export type ClaimOwner = 'other_install' | 'this_install_unrecorded';

/** What the server records on the ownership change (execution metadata) and in Activity. */
export interface ResourceClaimRecord {
  claimedBy: string;
  claimedAt: string;
  /** The typed resource name matched the resource's exact name on the server. */
  confirmationVerified: true;
  resourceType: string;
  resourceName: string;
  region: string;
  targetEnvironmentId: string;
  targetEnvironmentName: string;
  /** The resource's `soldeck-env` label (lowercased). */
  labelEnvironmentId: string;
  /** The resource's `soldeck-install` label (lowercased), or null when it has none. */
  labelInstallId: string | null;
  owner: ClaimOwner;
}

export type ClaimLiveCheckOutcome =
  /** A marker names another install: it is known and live. Refused. */
  | 'live_install'
  /** A marker exists but is not one Soldeck can read. Refused. */
  | 'unreadable_marker'
  /** The bucket could not be read. Refused. */
  | 'check_failed'
  /** A records copy of the environment is in the bucket: rebuild it instead. Refused. */
  | 'records_copy'
  /** The marker names this install. */
  | 'own_install'
  /** Another install's label, no marker: no live install detected. */
  | 'no_live_install'
  /** No install label and no marker (made before install ids): Soldeck cannot tell. */
  | 'cannot_tell';

export interface ClaimLiveCheck {
  outcome: ClaimLiveCheckOutcome;
  allowed: boolean;
  /** One plain sentence (the refusal, when refused). */
  message: string;
  markerInstallId: string | null;
  markerLastAppliedAt: string | null;
  /** The other environment's OpenTofu state object is still in a checked bucket. */
  stateObjectFound: boolean;
  bucketsChecked: string[];
  checkedAt: string;
}

/** What the worker found in the state bucket(s) for the label's environment. */
export interface ClaimBucketFindings {
  bucketsChecked: string[];
  /** Readable markers found for that environment. */
  markers: { installId: string; lastAppliedAt: string }[];
  /** An object exists where a marker belongs but it is not a readable marker. */
  unreadableMarker: boolean;
  stateObjectFound: boolean;
  /** The environment's records copy (`records.json`) is in a checked bucket: it can be rebuilt whole. */
  recordsCopyFound?: boolean;
  /**
   * Why no copy found can be rebuilt here (unreadable, a newer Soldeck, another region or bucket,
   * ...). Absent or null when one can: then the claim is refused in favour of the rebuild. When set,
   * the claim is the way back for this resource and goes on with a note.
   */
  recordsCopyRefusal?: string | null;
}

/** Said with an allowed claim when the environment's records copy exists but cannot be rebuilt here. */
export function claimRecordsCopyNotRebuildableNote(refusal: string): string {
  return ` Soldeck's records bucket has a copy of this resource's environment, but it cannot be rebuilt here: ${refusal.trim()} ` +
    'Claiming its resources one by one is the way to take them back.';
}

function shortDate(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'unknown' : parsed.toISOString().slice(0, 10);
}

export function claimLiveInstallRefusal(installId: string, lastAppliedAt: string | null): string {
  return `Another Soldeck install (install ${shortInstallId(installId)}, last applied ${lastAppliedAt ? shortDate(lastAppliedAt) : 'unknown'}) ` +
    'still manages this resource\'s environment. Claim it only after that install is shut down for good. An install gives up an environment when it tears that environment down.';
}

export const CLAIM_UNREADABLE_MARKER_REFUSAL =
  'Soldeck\'s records bucket has an install record for this resource\'s environment that Soldeck cannot read, so it cannot tell whether another install still manages it. It did not claim it.';

const STATE_LEFT_NOTE =
  ' Soldeck\'s records for that environment are still in the bucket (a removed install leaves them behind); claiming does not change them.';

/** The decision, from what the worker read. `ownIds`: this install's id and its own earlier ids. */
export function decideClaimLiveCheck(
  claim: Pick<ResourceClaimRecord, 'labelInstallId' | 'owner'>,
  findings: ClaimBucketFindings | { error: true; bucketsChecked?: string[] },
  ownIds: ReadonlySet<string>,
  now: Date = new Date(),
): ClaimLiveCheck {
  const base = { checkedAt: now.toISOString(), markerInstallId: null, markerLastAppliedAt: null };
  if ('error' in findings) {
    return { ...base, outcome: 'check_failed', allowed: false, message: CLAIM_CHECK_FAILED_REFUSAL,
      stateObjectFound: false, bucketsChecked: findings.bucketsChecked ?? [] };
  }
  const { bucketsChecked, stateObjectFound } = findings;
  // A copy that can be rebuilt here wins over a claim; one that cannot leaves the claim as the way back.
  const rebuildable = Boolean(findings.recordsCopyFound) && !findings.recordsCopyRefusal;
  const copyNote = findings.recordsCopyFound && findings.recordsCopyRefusal
    ? claimRecordsCopyNotRebuildableNote(findings.recordsCopyRefusal) : '';
  const note = (stateObjectFound ? STATE_LEFT_NOTE : '') + copyNote;
  const other = findings.markers.find(marker => !ownIds.has(marker.installId.toLowerCase()));
  const rebuildNote = rebuildable
    ? ` If that install is gone, rebuild its environment with ${REBUILD_LOCATION_TEXT}.` : '';
  if (other) {
    return { ...base, outcome: 'live_install', allowed: false, bucketsChecked, stateObjectFound,
      markerInstallId: other.installId, markerLastAppliedAt: other.lastAppliedAt || null,
      message: claimLiveInstallRefusal(other.installId, other.lastAppliedAt || null) + rebuildNote };
  }
  if (rebuildable) {
    return { ...base, outcome: 'records_copy', allowed: false, bucketsChecked, stateObjectFound, message: CLAIM_RECORDS_COPY_REFUSAL };
  }
  if (findings.unreadableMarker) {
    return { ...base, outcome: 'unreadable_marker', allowed: false, bucketsChecked, stateObjectFound,
      message: CLAIM_UNREADABLE_MARKER_REFUSAL };
  }
  const own = findings.markers[0];
  if (own) {
    return { ...base, outcome: 'own_install', allowed: true, bucketsChecked, stateObjectFound,
      markerInstallId: own.installId, markerLastAppliedAt: own.lastAppliedAt || null,
      message: 'Soldeck\'s records show that this install manages this resource\'s environment.' + note };
  }
  const labelOther = claim.labelInstallId !== null && !ownIds.has(claim.labelInstallId);
  if (labelOther) {
    return { ...base, outcome: 'no_live_install', allowed: true, bucketsChecked, stateObjectFound,
      message: `No live Soldeck install was detected: install ${shortInstallId(claim.labelInstallId!)} has no record for this resource's environment.` + note };
  }
  if (claim.labelInstallId !== null || claim.owner === 'this_install_unrecorded') {
    return { ...base, outcome: 'no_live_install', allowed: true, bucketsChecked, stateObjectFound,
      message: 'This resource carries this install\'s label and no other install has a record for its environment.' + note };
  }
  return { ...base, outcome: 'cannot_tell', allowed: true, bucketsChecked, stateObjectFound,
    message: 'This resource has no install label and its environment has no install record, so Soldeck cannot tell whether the install that made it is still running.' + note };
}

