/**
 * The second layer of "an account sees only the projects it can reach" (docs/adr/0006): the stores
 * themselves. The request check in front of every route does not look at a filter at all, and it
 * can only refuse an id it was told about, so every store function that is given an id on behalf
 * of an account has to leave out what that account cannot reach, by itself.
 *
 * This walks every exported function of packages/db/src (and of every folder below it, such as
 * internal/) that takes an actor: each store and each of its methods, and each function called
 * directly. Every parameter that carries an id is given
 * - the id of a row in a project the account cannot reach (one row of every kind is tried),
 * - an id that names nothing, and
 * - the id of a row in a project it does reach,
 * and the first two must end exactly alike: the same error or the same empty answer, showing
 * nothing of the hidden project. The third is the control: when it ends like the id of nothing
 * too, the walk has learned nothing about that function (it refuses its input before it looks
 * anything up, or it does not use the id), and the function must be listed below by name with the
 * reason it needs no check here, or the test that checks it. So a new store, or a new method with
 * an id, cannot be forgotten: it is either walked and found sound, or it fails here until someone
 * decides.
 *
 * Ids are found where a request puts them: a parameter named `id`, `…Id` or `…Ids`; a parameter
 * listed in IDS_UNDER_OTHER_NAMES (such as the `backup` of a restore); and a field named so inside
 * an object the function is given (`input.environmentId`). Every other parameter must be listed in
 * NOT_AN_ID (by name) or NOT_AN_ID_IN (for one function), so a new parameter that carries an id under
 * a new name fails here until someone looks.
 * A function with two ids or more is also called with every id naming a row of the hidden project
 * at once, which must end like a call whose ids all name nothing: a check on one id that the query
 * of the other covers is only seen that way. A request repeated with the same request ID is tried
 * in tests/scope-store-replay.test.ts.
 *
 * Every call runs inside a transaction that is rolled back, so nothing a call changes is kept and
 * the walk can call functions that delete. No call reaches Google: a store that gets as far as
 * asking the cloud about a hidden row fails the comparison.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { marksOf, seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

const modules = import.meta.glob<Record<string, unknown>>('../packages/db/src/**/*.ts');

const WRITES_AN_ENTRY = 'Writes an Activity entry for a row its caller has found already. Its `actor` is the name the entry carries, not an account, and no request reaches it directly.';
const REFUSES_THE_SPEC_FIRST = 'Refuses the input of the walk first (it is no complete spec). `assertReachable` runs before the Environment is read, as in upsertSecret and listForEnvironment, which the walk decides. tests/scope-store-unchanged-edit.test.ts sends a complete spec of a stored Bucket.';
const NO_ROW_ID = 'No id of a row: the key that makes a repeated request the same request.';
const CHECKED_BY_THE_ADOPTION_TEST = 'The walk has no resource of the kind this needs, so every id ends "not found". tests/scope-resource-adoption.test.ts adopts, claims and releases with a hidden project and with an id of nothing.';
const NARROWS_A_CHECKED_LIST = 'Only narrows a list of the Environment named by environmentId, which the walk decides: a row of a project the account cannot reach is never in that list, so nothing of it is shown.';
const ONLY_AMONG_ITS_OWN = 'Only looked for among the rows of the resource named by the other id of the call, which the walk decides: a row of another project never matches, and an id that names nothing ends the same way.';
const ONLY_A_DELETED_PROJECT = 'Finds only a project deleted in Google, and the projects of the walk are not. tests/scope-project-deletion.test.ts ("the store itself refuses a project the account cannot reach") deletes one and checks this.';

/**
 * Functions the walk learned nothing about, by `function.method parameter`, each with why it needs
 * no check here or which test checks it. An entry the walk no longer needs, or one that names no
 * function, fails the test.
 */
const INSERTS_A_DEPLOYMENT = 'Inserts a deployment for an environment and resource its caller has found already. The deployments store, which the walk decides, calls it. It is in packages/db/src/internal, which only packages/db may import.';
const CARRIES_THE_LAUNCH_IMAGE = 'Adds the pinned first image to a Blueprint launch change its caller has just inserted, in the same transaction. managedResources.launchBlueprint, which the walk decides, calls it. It is in packages/db/src/internal, which only packages/db may import.';
const NOT_DECIDED_BY_THE_WALK: Record<string, string> = {
  'appendCloudAuditLog organizationId': WRITES_AN_ENTRY,
  'appendCloudAuditLog cloudTargetId': WRITES_AN_ENTRY,
  'readCloneTargets targetEnvironmentId': 'Reads the clone targets of a request its caller is handling. day2Operations.requestDatabaseClone, which the walk decides, reaches it. It is in packages/db/src/internal, which only packages/db may import.',
  'findMigrationJob environmentId': 'Finds a migration Job in an environment its caller has found already. The deployments store, which the walk decides, reaches it. It is in packages/db/src/internal, which only packages/db may import.',
  'insertDeployment organizationId': INSERTS_A_DEPLOYMENT,
  'carryBlueprintImage organizationId': CARRIES_THE_LAUNCH_IMAGE,
  'carryBlueprintImage changeId': CARRIES_THE_LAUNCH_IMAGE,
  'insertDeployment resourceId': INSERTS_A_DEPLOYMENT,
  'insertDeployment branchPollId': INSERTS_A_DEPLOYMENT,
  'resolveResource resourceId': 'The finder every Day-2 operation request uses. The day2Operations requests, which the walk decides, reach it. It is in packages/db/src/internal, which only packages/db may import.',
  'auditAdminMutation mutationId': WRITES_AN_ENTRY,
  'appendDiscoveryAudit organizationId': WRITES_AN_ENTRY,
  'appendDiscoveryAudit cloudTargetId': WRITES_AN_ENTRY,
  'databaseAdministration.rotatePassword id':
    'Refuses the input of the walk first (it names no maintenance choice). It reads its database through `mutate`, like createUser and deleteUser, which the walk decides.',
  'managedExtras.upsertDatabase environmentId': REFUSES_THE_SPEC_FIRST,
  'managedExtras.upsertBucket environmentId': REFUSES_THE_SPEC_FIRST,
  'managedExtras.upsertJob environmentId': REFUSES_THE_SPEC_FIRST,
  'secretValueWrites.needsNoChange environmentId':
    'Only says whether a new value of a Secret needs a change, and answers false for a Secret it cannot find, hidden or not. upsertSecret, which the walk decides, asks it after `assertReachable`; the write itself (writeWithoutChange) finds its Environment with findEnvironment, which refuses a hidden project.',
  'jobs.schedule id': 'Refuses the input of the walk first (it names no scheduler). It finds its job through `findJob`, like run and cancel, which the walk decides.',
  'resourceAdoption.adopt requestId': NO_ROW_ID,
  'resourceAdoption.claim requestId': NO_ROW_ID,
  'resourceAdoption.release requestId': NO_ROW_ID,
  'resourceAdoption.adopt environmentId': CHECKED_BY_THE_ADOPTION_TEST,
  'resourceAdoption.claim id': CHECKED_BY_THE_ADOPTION_TEST,
  'resourceAdoption.claim environmentId': CHECKED_BY_THE_ADOPTION_TEST,
  'cloudTargets.disconnectUnreachable projectId':
    "Takes a typed project ID, not a row id, and acts only on a project hidden from the account on purpose. tests/unreachable-projects-api.test.ts checks that another account's project and a project ID never stored end alike.",
  'cancelProjectCreation id':
    'The id of a project creation, which belongs to the Google account that asked, not to a stored project: the query is limited to that account, and a creation whose project the account cannot reach is answered like one that does not exist. tests/project-creation-worker.test.ts checks that another account gets nothing.',
  'projectDeletions.deleteFromGoogle confirmProjectId':
    'No id of a row: the project ID typed to confirm. It is compared with the project found through `targetId`, which the walk decides.',
  'projectDeletions.findDeleted targetId': ONLY_A_DELETED_PROJECT,
  'projectDeletions.removeFromList targetId': ONLY_A_DELETED_PROJECT,
  'deployments.recoverBuild buildId':
    'No id of a row: the Cloud Build ID shown in Google Cloud. It is stored on the deployment found through deploymentId, which the walk decides.',
  'deployments.listProtectionNames managedResourceId': NARROWS_A_CHECKED_LIST,
  'deployments.listSources managedResourceId': NARROWS_A_CHECKED_LIST,
  'deployments.listDeployments beforeId': NARROWS_A_CHECKED_LIST,
  'githubAppInstallations.requireInstallation installationId':
    'No id of a row of a project: a GitHub App installation belongs to the Google accounts that connected it (docs/adr/0007), and requireGitHubConnection answers one the account has no connection to like one that does not exist.',
  'managedResources.releasePreparedCutoverChange adminMutationId': ONLY_AMONG_ITS_OWN,
  'day2Operations.requestCandidateHealthTag deploymentId': ONLY_AMONG_ITS_OWN,
  'day2Operations.triggerJobRun _resourceId':
    'Refuses every call before it reads anything: a Job run starts through jobs.run, which the walk decides.',
  'recordsRebuild.readJob jobId':
    'No id of a row: the id of a pg-boss job. Its answer is given only when the data of the job names the project of cloudTargetId (which the walk decides) and this organisation; tests/records-rebuild.test.ts asks for a job of one project through another and through an account that cannot reach it, and gets the same 404 as for a job that does not exist.',
  'retainedDatabaseBackups.delete backupId':
    'No id of a row: the Cloud SQL backup ID, asked of Google in the project named by cloudTargetId, which the walk decides first.',
};

/**
 * Parameters that carry the id of a stored row under a name the rule above does not catch, by
 * `function.method parameter`, with the tables the id may name a row of.
 */
const IDS_UNDER_OTHER_NAMES: Record<string, string[]> = {
  // The id of a recorded backup (or a selector of a live one, an object: not tried here).
  'day2Operations.requestDatabaseRestore backup': ['database_backups'],
};

const SPEC = 'A request body or part of one: no id itself. Id fields inside it are walked one by one (see `fieldWalks`).';
const A_NAME = 'A name, a choice or a value typed by the user, not the id of a stored row.';
const AN_ORIGIN = 'Whether a resource is the own one of Soldeck or one found in Google: the walk tries both.';
const CONFIRMATION = 'What the user typed or was shown to confirm, compared with the row the call names.';
const A_CALLBACK = 'A function the caller passes (it asks Google or GitHub, or builds a value); the walk gives one that refuses.';
/**
 * Parameters that are no id of a stored row, by name, with what they are. A walked function with a
 * parameter that is in none of the lists fails the walk: it may carry an id under a new name.
 */
const NOT_AN_ID: Record<string, string> = {
  input: SPEC, raw: SPEC, body: SPEC, request: SPEC, parameterInput: SPEC, resolution: SPEC, baseline: SPEC, query: SPEC,
  value: A_NAME, name: A_NAME, email: A_NAME, rawDomain: A_NAME, executionName: A_NAME, revisionNameInput: A_NAME,
  secretValueInput: A_NAME, targetInstanceNameInput: A_NAME, enabled: A_NAME, google: A_NAME, operationType: A_NAME,
  displayName: A_NAME, windowInput: A_NAME, imageInput: A_NAME, pointInTimeInput: A_NAME, portOverride: A_NAME, status: A_NAME,
  kind: A_NAME, outcome: A_NAME, action: A_NAME, mutationType: A_NAME, resourceType: A_NAME, computeDriver: A_NAME, command: A_NAME,
  promote: A_NAME, recoveryAction: A_NAME, approvedBy: A_NAME, _argsInput: A_NAME, storageGrowthLimitInput: A_NAME,
  origin: AN_ORIGIN, ownership: AN_ORIGIN, ownershipInput: AN_ORIGIN, sourceOwnershipInput: AN_ORIGIN, _ownershipInput: AN_ORIGIN,
  confirmOverrides: 'The codes of the warnings the user accepted.',
  confirmationText: CONFIRMATION, confirmation: CONFIRMATION, confirmationName: CONFIRMATION, expectedPlanDigest: CONFIRMATION,
  expectedDigest: 'The image digest the page showed, compared with what the tag points to now; no id.',
  approval: 'The step and the preview token the page was shown, compared with the change the call names.',
  resolveBranch: A_CALLBACK, probe: A_CALLBACK, verifyGitHubSource: A_CALLBACK, prepareSpec: A_CALLBACK, onQueued: A_CALLBACK,
  accepts: A_CALLBACK, databaseDeleteFor: A_CALLBACK,
  within: 'The transaction of a caller that has found and checked its rows already.',
  target: 'The database a caller has found already (auditAdminMutation, which only writes an entry).',
  details: 'What a caller writes into an Activity entry.',
  extraDetails: 'What a caller writes into an Activity entry.',
  hidden: 'The stored projects the account cannot reach, which the function leaves out. It narrows what is found and names no row to act on.',
};

const LOCK = 'How the row is locked while it is read.';
const INSERTED = 'A value written into the new deployment row. insertDeployment is a helper of the deployments store, in packages/db/src/internal, which only that package may import (eslint.config.mjs).';
/**
 * The same for one parameter of one function, by `function.method parameter`: a name that may well
 * carry an id in another function (`environment`, `source`, `mode`) is cleared only where it was
 * looked at. An entry that names no parameter of a walked function fails the test.
 */
const NOT_AN_ID_IN: Record<string, string> = {
  'findEnvironment lock': LOCK, 'findChange lock': LOCK, 'resolveResource lock': LOCK, 'resolveTargetEnvironment lock': LOCK,
  'findDeployment includeLogs': A_NAME,
  'managedResources.removeResource bucketWarnings': 'The warnings about a bucket\'s files that its caller counted in Google Cloud; no id.',
  'managedResources.removeResource bucketCounted': 'The bucket name and file count its caller counted in Google Cloud, written into the audit entry; the bucket is found by resourceId.',
  'resolveResource expectedType': A_NAME, 'resolveResource allowForeignInstall': A_NAME,
  'lockTrafficService allowDisconnected': A_NAME,
  'serviceLoadBalancer provider': 'The reader of the load balancer in Google Cloud, which is asked only after the service is found; no id.',
  'serviceLoadBalancer now': 'The clock that stamps the answer; no id.',
  'clearServiceCache port': 'The cache clearer in Google Cloud, which is asked only after the service is found; no id.',
  'clearServiceCache now': 'The clock that stamps the answer; no id.',
  'readCloneTargets sourceOwnership': AN_ORIGIN, 'readCloneTargets targetInstanceName': A_NAME,
  'carryBlueprintImage environment': 'The environment row launchBlueprint has found and checked already, read for its name and protection: carryBlueprintImage is a helper of the managed resources store, in packages/db/src/internal, which only that package may import (eslint.config.mjs).',
  'carryBlueprintImage deploy': 'The pinned image Soldeck looked up for the Blueprint, written into the change; no id.',
  'insertDeployment environment': 'A row its caller has found and checked already: insertDeployment is a helper of the deployments store, in packages/db/src/internal, which only that package may import (eslint.config.mjs).',
  'insertDeployment source': INSERTED, 'insertDeployment commitSha': INSERTED, 'insertDeployment delivery': INSERTED,
  'insertDeployment mode': INSERTED, 'insertDeployment promotionGeneration': INSERTED, 'insertDeployment protectedGitAuthorized': INSERTED,
  'insertDeployment startedBy': 'Who started the work, written into the new deployment row.',
  'insertDeployment acceptedOverrides': 'The codes of the warnings the user accepted, written into the new deployment row.',
  'secretValueWrites.needsNoChange spec': SPEC, 'secretValueWrites.writeWithoutChange spec': SPEC,
};

/**
 * Fields inside a request body named like an id that are no id of a stored row. Every other such
 * field the walk finds in a body it sends is walked.
 */
const NOT_A_ROW_ID_FIELD: Record<string, string> = {
  requestId: 'The key that makes a repeated request the same request; a repeat is tried in tests/scope-store-replay.test.ts.',
  installationId: 'The id of a GitHub App installation, which belongs to the Google accounts that connected it (docs/adr/0007).',
  repositoryId: 'The id of a GitHub repository.',
  externalBackupId: 'The Cloud SQL backup ID, asked of Google in the project of the database the call names.',
  expectedUniqueId: 'The unique ID Google gives a service account, compared with what Google answers.',
  blueprintId: 'The name of a Blueprint built into Soldeck.',
  projectId: 'A Google Cloud project ID, compared with the project of the row the call names.',
  accountId: 'The name of a new service account, typed by the user.',
};

/** Values for parameters that are no ids, by name: enough for a function to get as far as reading its row. */
const otherValues = (): Record<string, unknown> => ({
  input: { name: 'walked-name', protectionTier: 'standard', cloudTargetId: visible.rows.cloud_targets },
  value: 'protected',
  body: { name: 'walked' },
  raw: {},
  query: new URLSearchParams(),
  executionName: 'walked-execution',
  google: 'NOT_VISIBLE',
});

/** A request id the walk sends where one is needed: every call is rolled back, so one id serves all. */
const WALK_REQUEST_ID = '00000000-0000-4000-8000-00000000aa11';
const WALK_SERVICE_ACCOUNT = 'walked@example-walk-seen-0001.iam.gserviceaccount.com';
const WALK_TRAFFIC = { expectedTraffic: [{ type: 'latest', percent: 100 }], expectedDesiredTraffic: [{ type: 'latest', percent: 100 }], expectedEtag: 'walked-etag' };

/**
 * The same for one function, where its input has a shape of its own: a complete request, so the
 * function gets past its checks of the input to where it looks up the id (else the walk would learn
 * nothing about it). A function, as some values are rows of the seeded projects.
 */
const inputs = (): Record<string, Record<string, unknown>> => ({
  'applications.createEnvironment': { input: { name: 'walked-name', protectionTier: 'standard', cloudTargetId: visible.rows.cloud_targets } },
  'projectApis.enable': { input: { serviceName: 'run.googleapis.com' } },
  'projectApis.disable': { input: { serviceName: 'run.googleapis.com', serviceNameConfirmation: 'run.googleapis.com' } },
  'cloudAuditsAndTeardown.reconcileEnvironmentTeardown': { input: { action: 'replan' } },
  admitExternalBucketDelete: { raw: {
    bucketNameConfirmation: 'walked-bucket', requestId: WALK_REQUEST_ID, expectedMetageneration: '1', externalWriteConfirmed: true,
    emptyBeforeDelete: false, protectedEnvironmentConfirmations: [],
    expectedIdentity: { projectId: 'example-walk-seen-0001', projectNumber: '1', bucketName: 'walked-bucket', timeCreated: '2026-01-01T00:00:00Z' },
  } },
  'deployments.configureGitSource': { input: { sourceType: 'git_cloud_build', repo: 'example/walked', branch: 'main', buildStrategy: 'dockerfile' } },
  'deployments.recoverRollout': { resolution: 'recheck' },
  'deployments.recoverServiceRollout': { resolution: 'recheck' },
  'deployments.recoverBuild': { resolution: 'resume' },
  'deployments.recoverMigration': { input: { resolution: 'recheck' } },
  'iam.mutateBinding': { raw: {
    requestId: WALK_REQUEST_ID, action: 'grant', member: 'user:walked@example.com', role: 'roles/viewer', expectedEtag: 'walked-etag',
    confirmation: { member: 'user:walked@example.com', role: 'roles/viewer' },
  } },
  'iam.mutateMemberAccess': { raw: {
    requestId: WALK_REQUEST_ID, action: 'remove', member: 'user:walked@example.com', expectedEtag: 'walked-etag',
    confirmation: { member: 'user:walked@example.com', grant: [], revoke: [] },
  } },
  'iam.createServiceAccount': { raw: { requestId: WALK_REQUEST_ID, accountId: 'walked-account', displayName: 'Walked', confirmation: { accountId: 'walked-account' } } },
  'iam.setServiceAccountState': {
    email: WALK_SERVICE_ACCOUNT,
    raw: { requestId: WALK_REQUEST_ID, action: 'enable', expectedUniqueId: '1', confirmation: { email: WALK_SERVICE_ACCOUNT } },
  },
  'managedResources.previewBlueprint': { input: { blueprintId: 'scheduled-etl', params: { stackPrefix: 'walked' } } },
  'managedResources.launchBlueprint': { input: { blueprintId: 'scheduled-etl', params: { stackPrefix: 'walked' }, requestId: WALK_REQUEST_ID } },
  'managedResources.createServiceFromGitHub': { raw: {
    requestId: WALK_REQUEST_ID, name: 'walked-service', repository: 'example/walked', branch: 'main', installationId: '1', repositoryId: '1',
    buildStrategy: 'dockerfile', automaticDeploy: false,
  } },
  'managedResources.upsertService': { input: {
    name: 'walked-service', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
  } },
  'managedResources.reconcileChange': { input: { action: 'reverify_and_resume' } },
  'getStateLocations.requestMove': { body: { requestId: WALK_REQUEST_ID } },
  'stateLocations.requestMove': { body: { requestId: WALK_REQUEST_ID } },
  'getExternalResourceDeletion.request': { input: {} },
  'day2Operations.requestDatabaseBackupDelete': {
    resourceId: visible.rows['managed_resources: database'],
    input: { externalBackupId: '1', confirmation: '1', environmentId: visible.rows.environments },
  },
  'day2Operations.requestDatabaseOperation': { operationType: 'db_backup', parameterInput: {} },
  'day2Operations.requestDatabaseRestore': { backup: visible.rows.database_backups },
  'day2Operations.requestDatabaseClone': { targetInstanceNameInput: 'walked-clone' },
  // A complete choice, so that a reachable Environment gets as far as saving it.
  'imageCleanupStore.save': { input: { keepCount: 12, keepDays: 45, dryRun: false } },
  'day2Operations.resolveUnknownTrafficOperation': { resolution: { mode: 'recheck' } },
  // The Service the walk's traffic Operation belongs to.
  'day2Operations.cancelPendingTrafficOperation': { resourceId: visible.rows['managed_resources: failed service'] },
  'day2Operations.requestCandidateHealthTag': { resourceId: visible.rows['managed_resources: failed service'], enabled: true, input: WALK_TRAFFIC },
  // A Service to copy onto, so that the Service to copy is what decides how the call ends.
  serviceCopyPlan: { targetServiceId: visible.rows.managed_resources },
  'day2Operations.requestServiceTrafficUpdate': { input: { ...WALK_TRAFFIC, desiredTraffic: [{ type: 'latest', percent: 100 }] } },
  'day2Operations.requestServiceRollback': { input: { ...WALK_TRAFFIC, mode: 'single_revision', revisionName: 'walked-00001-abc' } },
  'day2Operations.triggerExternalRevisionRollback': { revisionNameInput: 'walked-00001-abc', baseline: WALK_TRAFFIC },
  'day2Operations.rotateExternalSecret': { secretValueInput: 'walked-secret-value' },
  'serviceDomains.create': { request: { domain: 'walked.example.com', confirmed: true } },
  'serviceDomains.delete': { rawDomain: 'walked.example.com', request: { expectedUid: 'walked-uid', domainConfirmation: 'walked.example.com' } },
  'managedExtras.upsertBucket': { input: { name: 'walked-bucket' } },
  'managedExtras.upsertJob': { input: { name: 'walked-job', image: 'europe-west1-docker.pkg.dev/example/walked/job:1' } },
  'managedExtras.upsertDatabase': { input: { name: 'walked-database' } },
  'managedExtras.upsertSecret': { input: { name: 'walked-secret' } },
  'managedExtras.upsertTopic': { input: { name: 'walked-topic' } },
  'managedExtras.upsertAlert': { input: { name: 'walked-alert', target: { type: 'job', name: 'walked-job' }, condition: 'failed_run', emails: ['ann@example.com'] } },
  'databaseAdministration.reconcileMutation': { body: {} },
  'databaseAdministration.createUser': { body: { name: 'walked', password: 'A-walked-password-of-some-length-1!' } },
  'databaseAdministration.rotatePassword': { body: { name: 'walked', password: 'A-walked-password-of-some-length-1!' } },
  'jobs.cancel': { raw: { expectedExecutionUid: 'walked-uid' } },
  // A complete choice from the list, so that a reachable project gets as far as queuing the rebuild.
  'recordsRebuild.requestRebuild': { body: {
    bucket: 'example-walk-seen-0001-soldeck-state', key: `soldeck/${organizationId}/00000000-0000-4000-8000-00000000bb22/records.json`, generation: '1',
  } },
  'jobs.schedule': { raw: { action: 'pause' } },
});

/** The check itself, and what it is built from: they answer whether a row is hidden, which is the point. */
const THE_CHECK_ITSELF = new Set(['isHiddenFrom', 'hiddenTargetsOf', 'refuseHidden']);

const CHANGE_QUEUE = 'Its `scope` is not an account: it is the project or Environment a change waits for, with the hidden projects of whoever asked. tests/waiting-for-change.test.ts and tests/scope-project-deletion.test.ts check that a change of a hidden project is not told.';
const INSTALL_ANSWER = 'Takes no id of a row: it acts on every Environment of the projects the account reaches. tests/scope-install-notice-and-activity.test.ts and tests/multiple-installs-take-over.test.ts check what it leaves alone.';

const SPLIT_HELPER = 'A helper shared between the parts of one store, in packages/db/src/internal, which only packages/db may import (eslint.config.mjs): no route reaches it directly. The store that calls it is walked.';

const CREATION = 'A project creation belongs to the Google account that asked, not to a stored project: every query is limited to that account (and leaves out a creation whose project the account cannot reach), so the hidden projects do not decide it. tests/project-creation-worker.test.ts checks that another account does not see it.';

/** Exported functions that take an actor but no id of a stored row, with what they are. */
const TAKE_NO_ID: Record<string, string> = {
  appendAudit: SPLIT_HELPER,
  appendOperationAudit: SPLIT_HELPER,
  appendTeardownAuditLog: SPLIT_HELPER,
  organizationOf: SPLIT_HELPER,
  publicDeployment: SPLIT_HELPER,
  readOperationCloneTargets: SPLIT_HELPER,
  recoveryAuditDetails: SPLIT_HELPER,
  findRunningChange: CHANGE_QUEUE,
  waitingForChange: CHANGE_QUEUE,
  queuedBehindChanges: CHANGE_QUEUE,
  requestTransaction: CHANGE_QUEUE,
  requestedDiscoveryTransaction: CHANGE_QUEUE,
  driftIdentityKey: 'No account and no stored row: it writes the identity of a resource as one text.',
  githubConnectionAccount: 'Reads the Google account out of the actor. It is given no id.',
  takeOverInstall: INSTALL_ANSWER,
  closeTakeOverNotice: INSTALL_ANSWER,
  answerInstallCopy: INSTALL_ANSWER,
  updateInstallSettings: 'Takes no id of a row: it changes the one settings row of this install (the amount above which a change asks first). tests/cost-confirmation.test.ts checks it.',
  requestProjectCreation: CREATION,
  readProjectCreation: CREATION,
  recentCreations: CREATION,
  answerOtherCopyStopped: 'Takes no id of a row: "the other copy is stopped" is about the other database, so it holds for the whole install. It refuses when the account reaches no environment held by another running copy; tests/records-copy-holds.test.ts checks it.',
};

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;
let visible: SeededProject;
let hidden: SeededProject;
let restricted: ActorContext;

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-walk-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-walk-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
  // The fixture has one Service of each origin. The stores of buckets, jobs, databases and secrets
  // find only their own kind, so each project gets one of each, provisioned.
  for (const project of [visible, hidden]) {
    for (const kind of ['bucket', 'job', 'database', 'secret']) {
      const name = `${project.rows.cloud_targets!.slice(0, 8)}-${kind}`;
      const { rows: [managed] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
          (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`, [organizationId, project.rows.environments, kind, `m-${name}`]);
      project.rows[`managed_resources: ${kind}`] = managed!.id;
      if (kind === 'database') {
        // A change of this database, so that one can be found through its database.
        await pool.query(`UPDATE database_admin_mutations SET database_id = $2 WHERE organization_id = $1 AND id = $3`,
          [organizationId, managed!.id, project.rows.database_admin_mutations]);
      }
      const { rows: [external] } = await pool.query<{ id: string }>(`INSERT INTO external_resources
          (organization_id, cloud_target_id, resource_type, native_name, region)
        VALUES ($1, $2, $3, $4, 'europe-west1') RETURNING id`, [organizationId, project.rows.cloud_targets, kind, `x-${name}`]);
      project.rows[`external_resources: ${kind}`] = external!.id;
    }
    // A Service whose first apply failed: the one kind of Service `removeService` takes away by itself.
    const { rows: [failed] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'service', $3, '{}'::jsonb, 'failed') RETURNING id`,
    [organizationId, project.rows.environments, `m-${project.rows.cloud_targets!.slice(0, 8)}-failed`]);
    project.rows['managed_resources: failed service'] = failed!.id;
    // A traffic change of that Service, finished (so it locks nothing): the Operations of a Service's traffic are found through it.
    const { rows: [traffic] } = await pool.query<{ id: string }>(`INSERT INTO operations
        (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status, parameters)
      VALUES ($1, 'service_traffic_update', 'managed', $2, $3, $4, $5, 'failed', $6) RETURNING id`,
    [organizationId, failed!.id, `m-${project.rows.cloud_targets!.slice(0, 8)}-failed`, project.rows.cloud_targets, project.rows.environments,
      { projectId: project.projectId, region: 'europe-west1' }]);
    project.rows['operations: traffic'] = traffic!.id;
  }
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

/** The names of a function's parameters, read from its source. A destructured one is `{...}`. */
function parametersOf(fn: (...args: never[]) => unknown): string[] {
  const source = fn.toString();
  const open = source.indexOf('(');
  let depth = 0;
  let end = open;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(' || character === '{' || character === '[') depth += 1;
    if (character === ')' || character === '}' || character === ']') depth -= 1;
    if (depth === 0) { end = index; break; }
  }
  const names: string[] = [];
  let current = '';
  depth = 0;
  for (const character of source.slice(open + 1, end)) {
    if (character === '(' || character === '{' || character === '[') depth += 1;
    if (character === ')' || character === '}' || character === ']') depth -= 1;
    if (character === ',' && depth === 0) { names.push(current); current = ''; } else current += character;
  }
  if (current.trim()) names.push(current);
  return names.map(name => name.trim()).map(name => (name.startsWith('{') ? '{...}' : name.replace(/=[\s\S]*$/, '').replace(/^\.\.\./, '').trim()));
}

class ReachedTheCloud extends Error {
  constructor() { super('The walk reaches no cloud.'); }
}

/** A port, a queue, or a bag of dependencies: whatever is called on it fails, so no call leaves the database. */
const noCloud: unknown = new Proxy(function noCloud() {}, {
  get: (_target, property) => (property === 'then' ? undefined : noCloud),
  apply: () => {
    const refused = Promise.reject(new ReachedTheCloud());
    // A store may race this with a timer and never look at it again.
    refused.catch(() => {});
    return refused;
  },
});

const ACTOR_NAMES = new Set(['actor', 'scope', '{...}']);
const takesActor = (names: readonly string[]) => names.some(name => ACTOR_NAMES.has(name));
/** What a function is handed besides the values of a request: the database, the queue, the actor, its ports. */
const isPlumbing = (name: string) => ['pool', 'db', 'client', 'boss', 'enqueue', 'deps', 'dependencies', 'options', 'configured', 'signal'].includes(name)
  || ACTOR_NAMES.has(name) || /port$/i.test(name);

/** The queue: nothing is queued (a store that needs its job queued fails there, after it has read its rows). */
const noQueue: unknown = new Proxy(function noQueue() {}, {
  get: (_target, property) => (property === 'then' ? undefined : noQueue),
  apply: () => Promise.resolve(null),
});

function plumbing(name: string, db: Pool): unknown {
  if (['pool', 'db', 'client'].includes(name)) return db;
  if (name === 'boss' || name === 'enqueue') return noQueue;
  if (ACTOR_NAMES.has(name)) return restricted;
  if (name === 'options' || name === 'configured' || name === 'signal') return undefined;
  return noCloud;
}

/** The tables a parameter's id may name a row of, by the parameter's name. Any other id-like name: every table. */
const TABLES_OF: Record<string, string[]> = {
  environmentId: ['environments'], envId: ['environments'], targetEnvironmentId: ['environments'],
  cloudTargetId: ['cloud_targets'], targetId: ['cloud_targets'],
  applicationId: ['applications'],
  managedResourceId: ['managed_resources'], serviceId: ['managed_resources'],
  externalResourceId: ['external_resources'], externalId: ['external_resources'],
  resourceId: ['managed_resources', 'external_resources'], databaseId: ['managed_resources: database', 'external_resources: database'],
  sourceDatabaseId: ['managed_resources: database', 'external_resources: database'],
  targetDatabaseId: ['managed_resources: database', 'external_resources: database'],
  operationId: ['operations'], deploymentId: ['deployments'], changeId: ['structural_changes'], discoveryId: ['discovery_runs'],
  mutationId: ['database_admin_mutations'], teardownId: ['environment_teardowns'], auditId: ['cloud_audits'],
  deletionId: ['application_deletions'], itemId: ['drift_review_items'],
};
const isIdName = (name: string) => /(?:^id|Id)s?$/.test(name);
/** The rows to try for a parameter: one of each kind of the tables its name stands for. */
const tablesOf = (name: string) => {
  const tables = TABLES_OF[name.replace(/s$/, '')];
  return Object.keys(visible.rows).filter(row => !tables || tables.includes(row) || tables.includes(row.split(':')[0]!));
};

/** The ids of every row the walk seeded, in both projects. */
const seededIds = () => new Set([...Object.values(visible.rows), ...Object.values(hidden.rows), organizationId].filter(Boolean).map(id => id!.toLowerCase()));

/** How a call ended, as text that can be compared: what it returned, or the error it threw. */
function ending(value: unknown, sent: string): string {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'function') return '[function]';
    if (typeof entry === 'bigint') return String(entry);
    if (entry instanceof Date) return '<time>';
    if (entry && typeof entry === 'object') {
      if (seen.has(entry)) return '[seen]';
      seen.add(entry);
    }
    return entry;
  }) ?? 'undefined';
  return text.replaceAll(sent, '<the id>')
    // An id of a row the call made itself is new on every call; an id of a seeded row stays, so a hidden one is seen.
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, id => (seededIds().has(id.toLowerCase()) ? id : '<new id>'))
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g, '<time>');
}

/**
 * Runs `call` with a pool whose every statement goes through one connection inside a transaction
 * that is rolled back afterwards. A transaction the code opens itself becomes a savepoint, and a
 * statement outside one gets a savepoint of its own, so a failed statement ends the way it would
 * outside a transaction.
 */
async function rolledBack(call: (db: Pool) => unknown, sent: string): Promise<string> {
  const client = await pool.connect();
  let depth = 0;
  let statement = 0;
  // One statement at a time: a store may send several at once, and a savepoint of one must not end another's.
  let last: Promise<unknown> = Promise.resolve();
  // A store may leave statements running after its call ended (a `Promise.all` that failed early):
  // they finish inside this transaction, and none may start after it, on the next call's connection.
  let ended = false;
  const run = (text: unknown, values?: unknown): Promise<unknown> => {
    if (ended) return Promise.reject(new Error('The walked call has ended.'));
    const next = last.then(() => one(text, values));
    last = next.catch(() => {});
    return next;
  };
  const one = async (text: unknown, values?: unknown): Promise<unknown> => {
    const sql = typeof text === 'string' ? text : (text as { text?: string })?.text ?? '';
    const word = sql.trim().replace(/;\s*$/, '').toUpperCase();
    if (/^(BEGIN|START TRANSACTION)\b/.test(word)) { depth += 1; return client.query(`SAVEPOINT walk_${depth}`); }
    if (/^(COMMIT|END)\b/.test(word)) {
      if (depth === 0) return { rows: [], rowCount: 0 };
      depth -= 1;
      return client.query(`RELEASE SAVEPOINT walk_${depth + 1}`);
    }
    if (/^ROLLBACK\b(?!\s+TO\b)/.test(word)) {
      if (depth === 0) return { rows: [], rowCount: 0 };
      depth -= 1;
      await client.query(`ROLLBACK TO SAVEPOINT walk_${depth + 1}`);
      return client.query(`RELEASE SAVEPOINT walk_${depth + 1}`);
    }
    if (depth > 0) return client.query(text as string, values as unknown[]);
    statement += 1;
    const name = `one_${statement}`;
    await client.query(`SAVEPOINT ${name}`);
    try {
      const result = await client.query(text as string, values as unknown[]);
      await client.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
      throw error;
    }
  };
  const inside = { query: run, release() {}, on() { return inside; }, off() { return inside; }, once() { return inside; }, removeListener() { return inside; } };
  const db = { query: run, connect: async () => inside as unknown as PoolClient, on() { return db; }, end: async () => {} } as unknown as Pool;
  await client.query('BEGIN');
  try {
    const timeout = new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('The call did not end within ten seconds.')), 10_000).unref(); });
    try {
      return `returned ${ending(await Promise.race([Promise.resolve().then(() => call(db)), timeout]), sent)}`;
    } catch (error) {
      const failure = error as Error & { status?: unknown; code?: unknown };
      return `threw ${failure?.constructor?.name ?? 'Error'} ${String(failure?.status ?? '')} ${String(failure?.code ?? '')} ${ending(failure?.message ?? String(error), sent)}`;
    }
  } finally {
    ended = true;
    await last.catch(() => {});
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

interface Walked {
  /** `store.method parameter`, `store.method parameter.field`, or `function parameter` for one called directly. */
  name: string;
  /**
   * Calls the function with `id` for the parameter (or field), and for every other id the row of
   * the same kind in `others`: the rows of the project the account reaches, or those of the hidden one.
   */
  call: (db: Pool, id: string, origin: string, others?: Record<string, string | undefined>) => unknown;
  tables: string[];
  origins: string[];
  /** The function takes two ids or more: it is also called with all of them in the hidden project. */
  together: boolean;
}

/** Whether a parameter of `label` carries the id of a row, and the tables it may name a row of. */
function idParameter(label: string, name: string): string[] | null {
  const other = IDS_UNDER_OTHER_NAMES[`${label} ${name}`];
  if (other) return Object.keys(visible.rows).filter(row => other.includes(row) || other.includes(row.split(':')[0]!));
  return isIdName(name) ? tablesOf(name) : null;
}

/** `value` when it is no row of the project the account reaches; else the row of the same kind in `rows`. */
function sameRowIn(value: unknown, rows: Record<string, string | undefined>): unknown {
  if (typeof value !== 'string') return value;
  const kind = Object.keys(visible.rows).find(key => visible.rows[key] === value);
  return kind ? rows[kind] : value;
}

/** A value for a parameter that is not the one being tried; an id names a row of `rows`. */
function otherValue(name: string, label: string, rows: Record<string, string | undefined> = visible.rows): unknown {
  const given = (inputs()[label] ?? {})[name];
  if (given !== undefined) return sameRowIn(given, rows);
  const tables = idParameter(label, name);
  if (tables) return isList(label, name) ? [rows[tables[0]!]] : rows[tables[0]!];
  return otherValues()[name];
}

/** A parameter that takes a list of ids (`…Ids`). */
const isList = (label: string, name: string) => /s$/.test(name) && !IDS_UNDER_OTHER_NAMES[`${label} ${name}`];

/** Parameters that say whether a resource is Soldeck's own or one found in Google: the walk tries both. */
const ORIGIN_NAMES = new Set(['origin', 'ownership', 'ownershipInput', 'sourceOwnershipInput']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/** The paths of every field named like an id inside `value` (at any depth), but those that are no row ids. */
function idFieldsOf(value: unknown, path: string[] = []): string[][] {
  if (Array.isArray(value)) return value.flatMap((entry, index) => idFieldsOf(entry, [...path, String(index)]));
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, entry]) => [
    ...(isIdName(key) && !Object.hasOwn(NOT_A_ROW_ID_FIELD, key) && typeof entry === 'string' ? [[...path, key]] : []),
    ...idFieldsOf(entry, [...path, key]),
  ]);
}

/** `value` with the field at `path` set to `id`. */
function withField(value: unknown, path: string[], id: string): unknown {
  const copy = structuredClone(value) as Record<string, unknown>;
  let at = copy;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string, unknown>;
  at[path[path.length - 1]!] = id;
  return copy;
}

/** Every id parameter and every id field of one function, as something that can be called with an id. */
function walksOf(label: string, names: readonly string[], invoke: (db: Pool, args: unknown[]) => unknown): Walked[] {
  const origins = names.some(name => ORIGIN_NAMES.has(name)) ? ['managed', 'external'] : [''];
  const ids = names.filter(name => !isPlumbing(name) && idParameter(label, name));
  const together = ids.length >= 2;
  const argsWith = (db: Pool, origin: string, others: Record<string, string | undefined>, tried: (name: string) => unknown) => names.map(other => {
    if (isPlumbing(other)) return plumbing(other, db);
    const value = tried(other);
    if (value !== undefined) return value;
    if (ORIGIN_NAMES.has(other)) return origin;
    return otherValue(other, label, others);
  });
  const ofParameters: Walked[] = ids.map(name => ({
    name: `${label} ${name}`,
    tables: idParameter(label, name)!,
    origins,
    together,
    call: (db, id, origin, others = visible.rows) => invoke(db, argsWith(db, origin, others,
      other => (other === name ? (isList(label, name) ? [id] : id) : undefined))),
  }));
  // The fields of a body given for this function in `inputs()`; the stand-in bodies of `otherValues()` are not walked.
  const ofFields: Walked[] = names.filter(name => !isPlumbing(name) && !idParameter(label, name) && (inputs()[label] ?? {})[name] !== undefined).flatMap(name => {
    const given = otherValue(name, label);
    return idFieldsOf(given).map(path => ({
      name: `${label} ${name}.${path.join('.')}`,
      tables: tablesOf(path[path.length - 1]!),
      origins,
      together: false,
      call: (db: Pool, id: string, origin: string) => invoke(db, argsWith(db, origin, visible.rows,
        other => (other === name ? withField(given, path, id) : undefined))),
    }));
  });
  return [...ofParameters, ...ofFields];
}

/** Every `function.method parameter` of a walked function, so an entry of NOT_AN_ID_IN that names none fails. */
const walkedParameters = new Set<string>();

/** Parameters of a walked function that are in none of the lists: each may carry an id under a new name. */
function unlisted(label: string, names: readonly string[]): string[] {
  for (const name of names) walkedParameters.add(`${label} ${name}`);
  return names.filter(name => !isPlumbing(name) && !idParameter(label, name) && !Object.hasOwn(NOT_AN_ID, name)
    && !Object.hasOwn(NOT_AN_ID_IN, `${label} ${name}`)).map(name => `${label} ${name}`);
}

describe('every store function that is given an id on behalf of an account', () => {
  test('ends for a row the account cannot reach exactly as for an id that names nothing', async () => {
    const walked: Walked[] = [];
    const noId: string[] = [];
    const notListed: string[] = [];
    const seenFunctions = new Set<unknown>();
    for (const [file, load] of Object.entries(modules).sort(([a], [b]) => a.localeCompare(b))) {
      const exported = await load();
      for (const [exportName, value] of Object.entries(exported)) {
        if (typeof value !== 'function' || seenFunctions.has(value) || /^class\s/.test(value.toString()) || THE_CHECK_ITSELF.has(exportName)) continue;
        seenFunctions.add(value);
        const fn = value as (...args: unknown[]) => unknown;
        const names = parametersOf(fn);
        if (!takesActor(names)) continue;
        if (names.some(name => !isPlumbing(name) && idParameter(exportName, name))) {
          // Called directly with the ids of a request.
          walked.push(...walksOf(exportName, names, (db, args) => fn(...args)));
          notListed.push(...unlisted(exportName, names));
          continue;
        }
        // A store: every one of its methods. Building one reads nothing, so it is built here with
        // no database at all; a function that is no store fails or answers with a promise.
        const build = (db: unknown) => fn(...names.map(name => (isPlumbing(name) ? plumbing(name, db as Pool) : undefined)));
        let store: Record<string, unknown> | null;
        try { store = build(noCloud) as Record<string, unknown> | null; } catch { store = null; }
        if (store && typeof (store as { then?: unknown }).then === 'function') { (store as unknown as Promise<unknown>).catch(() => {}); store = null; }
        if (!store || typeof store !== 'object') { noId.push(exportName); continue; }
        let methods = 0;
        for (const [methodName, method] of Object.entries(store)) {
          if (typeof method !== 'function') continue;
          const methodNames = parametersOf(method as () => unknown).map(name => (name === '{...}' ? 'input' : name));
          const walks = walksOf(`${exportName}.${methodName}`, methodNames,
            (db, args) => (build(db) as Record<string, (...rest: unknown[]) => unknown>)[methodName]!(...args));
          walked.push(...walks);
          if (walks.length) notListed.push(...unlisted(`${exportName}.${methodName}`, methodNames));
          methods += walks.length;
        }
        if (!methods) noId.push(exportName);
        expect(file).toContain('packages/db/src');
      }
    }
    expect(walked.length).toBeGreaterThan(150);

    const differences: Array<{ name: string; text: string }> = [];
    const learnedNothing: string[] = [];
    const marks = marksOf(hidden);
    for (const walk of walked) {
      let learned = false;
      let lastForNothing = '';
      for (const origin of walk.origins) {
        const nothing = randomUUID();
        const forNothing = await rolledBack(db => walk.call(db, nothing, origin), nothing);
        lastForNothing = forNothing;
        for (const table of walk.tables) {
          const hiddenId = hidden.rows[table];
          if (!hiddenId) continue;
          const forHidden = await rolledBack(db => walk.call(db, hiddenId, origin), hiddenId);
          const what = `${walk.name}${origin ? ` (${origin})` : ''}: a hidden row of ${table}`;
          if (forHidden !== forNothing) differences.push({ name: walk.name, text: `${what} ended "${forHidden.slice(0, 200)}", an id that names nothing "${forNothing.slice(0, 200)}"` });
          const shown = marks.filter(mark => forHidden.includes(mark));
          if (shown.length) differences.push({ name: walk.name, text: `${what} shows ${shown.join(', ')}` });
          if (!learned) {
            const visibleId = visible.rows[table];
            if (visibleId) learned = await rolledBack(db => walk.call(db, visibleId, origin), visibleId) !== forNothing;
          }
          if (walk.together) {
            // Every other id names a row of the hidden project too: a check that the query of another
            // id covers when one id is hidden at a time is only seen this way.
            const allHidden = await rolledBack(db => walk.call(db, hiddenId, origin, hidden.rows), hiddenId);
            const hiddenElse = await rolledBack(db => walk.call(db, nothing, origin, hidden.rows), nothing);
            const whatTogether = `${walk.name}${origin ? ` (${origin})` : ''}: a hidden row of ${table} with every other id in the hidden project`;
            if (allHidden !== hiddenElse) differences.push({ name: walk.name, text: `${whatTogether} ended "${allHidden.slice(0, 200)}", an id that names nothing there "${hiddenElse.slice(0, 200)}"` });
            const shownTogether = marks.filter(mark => allHidden.includes(mark) || hiddenElse.includes(mark));
            if (shownTogether.length) differences.push({ name: walk.name, text: `${whatTogether} shows ${shownTogether.join(', ')}` });
          }
        }
      }
      if (!learned) { learnedNothing.push(walk.name); console.log(`[undecided] ${walk.name}: ${lastForNothing.slice(0, 160)}`); }
    }
    const differing = new Set(differences.map(difference => difference.name));
    console.log(`[walk] ${walked.length} id parameters; differing ${differing.size}; learned nothing about ${learnedNothing.length}`);
    console.log(`[walk] differing: ${JSON.stringify([...differing])}`);
    console.log(`[walk] learned nothing: ${JSON.stringify(learnedNothing)}`);
    console.log(`[walk] take no id: ${JSON.stringify(noId)}`);
    expect(differences.map(difference => difference.text)).toEqual([]);
    expect(learnedNothing.filter(name => !Object.hasOwn(NOT_DECIDED_BY_THE_WALK, name)), 'the walk learned nothing about these: list each in NOT_DECIDED_BY_THE_WALK with the reason it needs no check here, or the test that checks it').toEqual([]);
    expect(Object.keys(NOT_DECIDED_BY_THE_WALK).filter(name => !learnedNothing.includes(name)), 'listed, but the walk decides these now (or there is no such function)').toEqual([]);
    expect(noId.sort()).toEqual(Object.keys(TAKE_NO_ID).sort());
    expect([...new Set(notListed)], 'parameters in no list: each may carry an id under a new name. Add it to IDS_UNDER_OTHER_NAMES (an id), or to NOT_AN_ID or NOT_AN_ID_IN (no id)').toEqual([]);
    expect(Object.keys(NOT_AN_ID_IN).filter(name => !walkedParameters.has(name)), 'listed in NOT_AN_ID_IN, but no walked function has that parameter').toEqual([]);
    expect(Object.keys(IDS_UNDER_OTHER_NAMES).filter(name => !walked.some(walk => walk.name === name)), 'listed in IDS_UNDER_OTHER_NAMES, but there is no such parameter').toEqual([]);
    for (const reason of [...Object.values(NOT_DECIDED_BY_THE_WALK), ...Object.values(TAKE_NO_ID), ...Object.values(NOT_AN_ID), ...Object.values(NOT_AN_ID_IN), ...Object.values(NOT_A_ROW_ID_FIELD)]) {
      expect(reason.length).toBeGreaterThan(15);
    }
  }, 1_800_000);
});
