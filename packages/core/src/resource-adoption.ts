import type { ServiceSpec } from './managed-resources';
import type { ClaimLiveCheck, ResourceClaimRecord } from './resource-claim';

export type OwnershipAction = 'adopt' | 'release';
export type OwnershipChangeStatus =
  | 'planning' | 'awaiting_confirmation' | 'executing' | 'recovery_required'
  | 'succeeded' | 'failed' | 'cancelled' | 'expired';

export interface ServiceNativeIdentity {
  projectId: string;
  region: string;
  nativeName: string;
}

export interface AdoptionDependency {
  resourceType: 'database' | 'secret';
  nativeName: string;
  resolution: 'resolved' | 'unread' | 'missing';
  externalResourceId?: string;
  consoleUrl: string;
}

export interface AdoptionLimitation {
  field: string;
  severity: 'blocking' | 'preserved';
  explanation: string;
}

export interface OwnershipPreview {
  identity: ServiceNativeIdentity;
  stateAddress: 'google_cloud_run_v2_service.adopted';
  spec?: ServiceSpec;
  dependencies: AdoptionDependency[];
  limitations: AdoptionLimitation[];
  canConfirm: boolean;
  imports: number;
  forgets: number;
  diff: { toCreate: number; toUpdate: number; toDestroy: number; toReplace: number };
  /** Set when this adoption is a claim ("This is mine"): what was claimed and the live-install check. */
  claim?: { record: ResourceClaimRecord; liveCheck: ClaimLiveCheck };
  /**
   * What confirming will set up first, in plain words, when the preview could not be made without
   * changing Google Cloud (the project has no records bucket yet). Nothing was changed for the preview.
   */
  setupOnConfirm?: string;
}

export interface OwnershipChange {
  id: string;
  organizationId: string;
  environmentId: string | null;
  cloudTargetId: string;
  action: OwnershipAction;
  status: OwnershipChangeStatus;
  identity: ServiceNativeIdentity;
  managedResourceId: string;
  externalResourceId: string | null;
  preview: OwnershipPreview | null;
  previewDigest: string | null;
  expiresAt: string | null;
  createdAt: string;
  completedAt: string | null;
  errorMessage: string | null;
  /**
   * Worker-side only: the recorded claim override, read from the change's execution metadata.
   * Never accepted from a request and not part of API responses.
   */
  claim?: ResourceClaimRecord;
}

export interface RequestServiceAdoption {
  environmentId: string;
  requestId: string;
}

export interface RequestServiceRelease {
  requestId: string;
}

export interface RequestResourceClaim {
  environmentId: string;
  requestId: string;
  /** The resource's exact name, typed to confirm. */
  confirmationName: string;
}

export interface ConfirmOwnershipChange {
  previewDigest: string;
  confirmationText?: string;
  /** Accepted "Are you sure?" warnings (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
}

export interface ServiceManagementCapabilities {
  canEdit: boolean;
  canDeploy: boolean;
  canDestroy: boolean;
  canAttachDependencies: boolean;
  canRelease: boolean;
}

export interface ServiceAdoptionSummary {
  identity: ServiceNativeIdentity;
  adoptedAt: string;
  dependencies: AdoptionDependency[];
  limitations: AdoptionLimitation[];
}
