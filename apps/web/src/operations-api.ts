import { JsonBodyTooLarge, readJsonBody } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import type { ActorContext } from '../../../packages/core/src/actor';
import { isUuid } from '../../../packages/core/src/applications';
import { isGoogleRefusal } from '../../../packages/core/src/gcp-permissions';
import { JobError } from '../../../packages/core/src/jobs';
import {
  InvalidOperationError,
  OperationConfirmationError,
  OperationNotFound,
  parseOperationType,
  type Day2OperationsPort,
  type LiveDatabaseBackup,
  type LiveDatabaseBackupSelector,
} from '../../../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../../../packages/core/src/fakes/operations';
import { migrateOperations } from '../../../packages/db/src/migrations/007-day2-operations';
import { migrateDatabaseOperationTypes } from '../../../packages/db/src/migrations/009-database-operation-types';
import { migrateDatabaseBackupProvenance } from '../../../packages/db/src/migrations/010-database-backup-provenance';
import { migrateOperationProviderHandles } from '../../../packages/db/src/migrations/011-operation-provider-handles';
import { migrateDatabaseReplicaOperations } from '../../../packages/db/src/migrations/014-database-replica-operations';
import { migrateServiceTrafficControl } from '../../../packages/db/src/migrations/019-service-traffic-control';
import { migrateDatabaseAdminMutations } from '../../../packages/db/src/migrations/012-database-admin-mutations';
import { migrateOperationTransferGrants } from '../../../packages/db/src/migrations/013-operation-transfer-grants';
import { day2Operations } from '../../../packages/db/src/operations';
import { GcpDay2OperationsAdapter } from '@soldeck/gcp/gcp-day2-operations-adapter';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { googleErrorResponse } from './gcp-refusal-response';
import { getRuntime } from './runtime';

export type OperationsService = ReturnType<typeof day2Operations>;
/** `confirmOverrides`: the "Are you sure?" warnings the request accepted (packages/core/src/overrides.ts). */
export type GetOperationsService = (actor: ActorContext, confirmOverrides?: ReadonlySet<string>) => Promise<OperationsService>;
export type GetOperationsPort = () => Day2OperationsPort;

const defaultOpsPort: Day2OperationsPort =
  process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
    ? new FakeDay2OperationsAdapter()
    : new GcpDay2OperationsAdapter();

let migratedPool: WeakSet<object> | undefined;

export async function getOperationsService(actor: ActorContext, confirmOverrides?: ReadonlySet<string>): Promise<OperationsService> {
  const { pool, boss } = await getRuntime();
  migratedPool ??= new WeakSet();
  if (!migratedPool.has(pool)) {
    await migrateOperations(pool);
    await migrateDatabaseOperationTypes(pool);
    await migrateDatabaseBackupProvenance(pool);
    await migrateOperationProviderHandles(pool);
    await migrateDatabaseAdminMutations(pool);
    await migrateOperationTransferGrants(pool);
    await migrateDatabaseReplicaOperations(pool);
    await migrateServiceTrafficControl(pool);
    migratedPool.add(pool);
  }
  return day2Operations(pool, boss, actor, getOperationsPort(), confirmOverrides);
}

export function getOperationsPort(): Day2OperationsPort {
  return defaultOpsPort;
}

function isJsonRequest(request: Request): boolean {
  return request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

function requireObjectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidOperationError('Provide a JSON object body.');
  }
  return body as Record<string, unknown>;
}

function validateFields(body: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) {
    throw new InvalidOperationError('Request body contains an unknown field.');
  }
}

/**
 * The body limit of a new Operation: a 64 KiB secret can expand up to six times when JSON-escaped.
 * The route that creates Operations passes this to `apiRoute`; every other route keeps the default.
 */
export const OPERATION_BODY_LIMIT_BYTES = 512 * 1024;

/** The body without `confirmOverrides`, and the warnings it accepted. */
async function parseJsonBody(request: Request): Promise<{ body: Record<string, unknown>; confirmed: ReadonlySet<string> }> {
  let raw: unknown;
  try { raw = await readJsonBody(request, OPERATION_BODY_LIMIT_BYTES); }
  catch (error) {
    if (error instanceof JsonBodyTooLarge) throw error;
    throw new InvalidOperationError('Invalid JSON body.');
  }
  const { body, confirmed } = splitConfirmOverrides(requireObjectBody(raw));
  return { body, confirmed };
}

function requireStringField(body: Record<string, unknown>, field: string, label: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidOperationError(`Provide a valid ${label}.`);
  }
  return value.trim();
}

function requireReviewedServiceEtag(body: Record<string, unknown>): string {
  const etag = body.expectedEtag;
  if (typeof etag !== 'string' || !etag.trim()) {
    throw new InvalidOperationError('Provide the reviewed Service etag in expectedEtag.');
  }
  return etag;
}

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: 'Operation request failed. Try again.',
  errors: error => {
    if (error instanceof JobError) {
      return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof InvalidOperationError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (error instanceof OperationConfirmationError) {
      const status = error.reason === 'invalid_state' ? 409 : 400;
      return jsonNoStore({ error: error.message }, { status });
    }
    if (error instanceof OperationNotFound) {
      return jsonNoStore({ error: error.message }, { status: 404 });
    }
    // Google refused a read the request made (confirming a backup before a restore): its reason.
    return googleErrorResponse(error);
  },
});

export function listOperationsHandler(
  request: Request,
  get: GetOperationsService = getOperationsService,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const url = new URL(request.url, 'http://localhost');
    const service = await get(actor);
    const operations = await service.listOperations(url.searchParams);
    return jsonNoStore({ operations }, { status: 200 });
  });
}

const decimalBackupIdPattern = /^[1-9][0-9]*$/;

function parseLiveBackupSelector(raw: unknown): LiveDatabaseBackupSelector {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidOperationError('Provide a valid liveBackup selector object.');
  }
  const fields = raw as Record<string, unknown>;
  validateFields(fields, ['sourceOwnership', 'sourceDatabaseId', 'externalBackupId']);
  const { sourceOwnership, sourceDatabaseId, externalBackupId } = fields;
  if (sourceOwnership !== 'managed' && sourceOwnership !== 'external') {
    throw new InvalidOperationError('Provide a valid liveBackup sourceOwnership ("managed" or "external").');
  }
  if (typeof sourceDatabaseId !== 'string' || !isUuid(sourceDatabaseId.trim())) {
    throw new InvalidOperationError('Provide a valid liveBackup sourceDatabaseId.');
  }
  if (typeof externalBackupId !== 'string' || !decimalBackupIdPattern.test(externalBackupId.trim())) {
    throw new InvalidOperationError('Provide a valid liveBackup externalBackupId.');
  }
  return {
    sourceOwnership,
    sourceDatabaseId: sourceDatabaseId.trim(),
    externalBackupId: externalBackupId.trim(),
  };
}

export function createOperationHandler(
  request: Request,
  get: GetOperationsService = getOperationsService,
  getPort: GetOperationsPort = getOperationsPort,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isJsonRequest(request)) {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = await parseJsonBody(request);
    const operationType = parseOperationType(body.operationType);
    if (operationType === 'job_run') {
      throw new JobError('legacy_job_run_disabled', 'Use the Job run endpoint to start an execution.', 409);
    }
    const service = await get(actor, confirmed);

    switch (operationType) {
      case 'bucket_delete':
      case 'bucket_empty_and_delete':
        throw new InvalidOperationError('Use the external bucket delete endpoint for bucket operations.');
      case 'state_bucket_move':
        throw new InvalidOperationError('Move Soldeck records from project Settings, under Connection.');
      case 'external_resource_delete':
        throw new InvalidOperationError('Delete a resource Soldeck did not create from its row on the Resources tab.');
      case 'db_backup': {
        validateFields(body, ['operationType', 'resourceId', 'ownership']);
        const resourceId = requireStringField(body, 'resourceId', 'resourceId');
        const op = await service.triggerDatabaseBackup(body.ownership, resourceId);
        return jsonNoStore(op, { status: 202 });
      }
      case 'db_backup_delete': {
        validateFields(body, ['operationType', 'resourceId', 'ownership', 'environmentId', 'externalBackupId', 'confirmation']);
        const resourceId = requireStringField(body, 'resourceId', 'resourceId');
        const externalBackupId = requireStringField(body, 'externalBackupId', 'externalBackupId');
        if (!decimalBackupIdPattern.test(externalBackupId)) {
          throw new InvalidOperationError('Provide a valid Cloud SQL backup ID.');
        }
        if (typeof body.confirmation !== 'string') {
          throw new InvalidOperationError(`Type the backup ID "${externalBackupId}" to confirm deleting it.`);
        }
        const op = await service.requestDatabaseBackupDelete(body.ownership, resourceId, {
          externalBackupId,
          confirmation: body.confirmation.trim(),
          ...(body.environmentId !== undefined ? { environmentId: body.environmentId } : {}),
        });
        return jsonNoStore(op, { status: 202 });
      }
      case 'db_restore': {
        validateFields(body, [
          'operationType',
          'resourceId',
          'ownership',
          'targetEnvironmentId',
          'targetDatabaseId',
          'backupId',
          'liveBackup',
        ]);
        const targetEnvironmentId = requireStringField(body, 'targetEnvironmentId', 'targetEnvironmentId');
        const targetDatabaseId = requireStringField(body, 'targetDatabaseId', 'targetDatabaseId');
        const hasBackupId = body.backupId !== undefined;
        const hasLiveBackup = body.liveBackup !== undefined;
        if (hasBackupId === hasLiveBackup) {
          throw new InvalidOperationError('Provide exactly one of backupId or liveBackup to restore a database.');
        }
        const selection = hasBackupId
          ? requireStringField(body, 'backupId', 'backupId')
          : parseLiveBackupSelector(body.liveBackup);
        const op = await service.requestDatabaseRestore(targetEnvironmentId, targetDatabaseId, selection);
        return jsonNoStore(op, { status: 202 });
      }
      case 'db_start':
      case 'db_stop':
      case 'db_restart':
      case 'db_failover':
      case 'db_promote_replica':
      case 'db_export':
      case 'db_import': {
        validateFields(body, ['operationType', 'resourceId', 'ownership', ...(operationType === 'db_import' || operationType === 'db_export'
          ? ['gsUri', 'databaseName', 'fileType', 'tableName'] : [])]);
        const resourceId = requireStringField(body, 'resourceId', 'resourceId');
        const op = await service.requestDatabaseOperation(operationType, body.ownership, resourceId, body);
        return jsonNoStore(op, { status: 202 });
      }
      case 'db_clone': {
        validateFields(body, ['operationType', 'resourceId', 'ownership', 'sourceOwnership', 'sourceDatabaseId', 'targetEnvironmentId', 'targetInstanceName', 'pointInTime', 'storageGrowthLimitGb']);
        const sourceDatabaseId = requireStringField(body, 'sourceDatabaseId', 'sourceDatabaseId');
        const targetEnvironmentId = requireStringField(body, 'targetEnvironmentId', 'targetEnvironmentId');
        const targetInstanceName = requireStringField(body, 'targetInstanceName', 'Cloud SQL instance name');
        const op = await service.requestDatabaseClone(
          body.sourceOwnership,
          sourceDatabaseId,
          targetEnvironmentId,
          targetInstanceName,
          body.pointInTime,
          body.storageGrowthLimitGb,
        );
        return jsonNoStore(op, { status: 202 });
      }
      case 'external_revision_rollback': {
        validateFields(body, ['operationType', 'externalResourceId', 'revisionName', 'expectedTraffic', 'expectedDesiredTraffic', 'expectedEtag']);
        const externalResourceId = requireStringField(body, 'externalResourceId', 'externalResourceId');
        const op = await service.triggerExternalRevisionRollback(externalResourceId, body.revisionName, {
          expectedTraffic: body.expectedTraffic,
          expectedDesiredTraffic: body.expectedDesiredTraffic,
          expectedEtag: requireReviewedServiceEtag(body),
        });
        return jsonNoStore(op, { status: 202 });
      }
      case 'service_traffic_update': {
        validateFields(body, ['operationType', 'ownership', 'resourceId', 'desiredTraffic', 'expectedTraffic', 'expectedDesiredTraffic', 'expectedEtag']);
        const resourceId = requireStringField(body, 'resourceId', 'resourceId');
        if (body.ownership !== 'managed' && body.ownership !== 'external') {
          throw new InvalidOperationError('Provide a valid ownership ("managed" or "external").');
        }
        const op = await service.requestServiceTrafficUpdate(body.ownership, resourceId, {
          desiredTraffic: body.desiredTraffic,
          expectedTraffic: body.expectedTraffic,
          expectedDesiredTraffic: body.expectedDesiredTraffic,
          expectedEtag: requireReviewedServiceEtag(body),
        });
        return jsonNoStore(op, { status: 202 });
      }
      case 'service_rollback': {
        validateFields(body, ['operationType', 'ownership', 'resourceId', 'mode', 'revisionName', 'deploymentId', 'expectedTraffic', 'expectedDesiredTraffic', 'expectedEtag', 'expectedPreviousTraffic']);
        const resourceId = requireStringField(body, 'resourceId', 'resourceId');
        if (body.ownership !== 'managed' && body.ownership !== 'external') {
          throw new InvalidOperationError('Provide a valid ownership ("managed" or "external").');
        }
        if (body.mode !== 'restore_previous' && body.mode !== 'single_revision' && body.mode !== 'restore_deployment_baseline') {
          throw new InvalidOperationError('Choose a Service rollback mode.');
        }
        const op = await service.requestServiceRollback(body.ownership, resourceId, {
          mode: body.mode,
          deploymentId: body.deploymentId,
          revisionName: body.revisionName,
          expectedTraffic: body.expectedTraffic,
          expectedDesiredTraffic: body.expectedDesiredTraffic,
          expectedEtag: requireReviewedServiceEtag(body),
          expectedPreviousTraffic: body.expectedPreviousTraffic,
        });
        return jsonNoStore(op, { status: 202 });
      }
      case 'external_secret_rotate': {
        validateFields(body, ['operationType', 'externalResourceId', 'secretValue']);
        const externalResourceId = requireStringField(body, 'externalResourceId', 'externalResourceId');
        const op = await service.rotateExternalSecret(externalResourceId, body.secretValue, getPort());
        return jsonNoStore(op, { status: 201 });
      }
    }
  });
}

export function getOperationHandler(
  operationId: string,
  get: GetOperationsService = getOperationsService,
  request?: Request,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const service = await get(actor);
    const operation = await service.getOperation(operationId);
    return jsonNoStore(operation, { status: 200 });
  });
}

export function confirmOperationHandler(
  operationId: string,
  request: Request,
  get: GetOperationsService = getOperationsService,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isJsonRequest(request)) {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = await parseJsonBody(request);
    validateFields(body, ['confirmationText']);
    if (typeof body.confirmationText !== 'string') throw new InvalidOperationError('Confirmation must be text.');
    const service = await get(actor, confirmed);
    const operation = await service.confirmOperation(operationId, body.confirmationText);
    return jsonNoStore(operation, { status: 202 });
  });
}

export function listDatabaseBackupsHandler(
  databaseId: string,
  request: Request,
  get: GetOperationsService = getOperationsService,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const url = new URL(request.url, 'http://localhost');
    const ownership = url.searchParams.get('ownership') ?? 'managed';
    const service = await get(actor);
    // Validates ownership and database existence/scoping first; genuine 400/404 errors propagate.
    const backups = await service.listDatabaseBackups(ownership, databaseId);
    let liveBackups: LiveDatabaseBackup[] = [];
    let liveBackupsError: string | undefined;
    try {
      liveBackups = await service.listLiveDatabaseBackups(ownership, databaseId);
    } catch (error) {
      if (error instanceof OperationNotFound) {
        throw error;
      }
      // Google's reason when Google refused (a permission, an API that is off, a quota, the sign-in); other
      // errors may carry anything, so they are not quoted.
      const reason = isGoogleRefusal(error) ? ` Google said: ${(error as Error).message}` : '';
      liveBackupsError =
        `Live Cloud SQL backups could not be loaded right now, so this list may be out of date.${reason} Recorded Soldeck backup history is shown without restore until Cloud SQL can be read.`;
    }
    return jsonNoStore(
      { backups, liveBackups, ...(liveBackupsError ? { liveBackupsError } : {}) },
      { status: 200 },
    );
  });
}

export function triggerDatabaseBackupHandler(
  databaseId: string,
  request: Request,
  get: GetOperationsService = getOperationsService,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isJsonRequest(request)) {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = await parseJsonBody(request);
    validateFields(body, ['ownership']);
    const ownership = body.ownership === undefined ? 'managed' : body.ownership;
    const service = await get(actor, confirmed);
    const operation = await service.triggerDatabaseBackup(ownership, databaseId);
    return jsonNoStore(operation, { status: 202 });
  });
}
