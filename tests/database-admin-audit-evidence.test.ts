import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { GcpDatabaseAdminAdapter } from '../apps/worker/src/gcp-database-admin';
import type { AdminMutationKind } from '../packages/core/src/database-admin';
import { DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';

const projectId = 'soldeck-audit-test';
const signedInUser = 'you@example.com';
const startedAt = new Date('2026-11-27T12:00:00Z');
const target = {
  organizationId: org,
  id: randomUUID(),
  cloudTargetId: randomUUID(),
  projectId,
  name: 'main-db',
  region: 'europe-west1',
  applicationId: null,
  environmentId: randomUUID(),
  environmentName: 'prod',
  protectionTier: 'protected' as const,
};

function makeWireAuditStartEntry(overrides: Record<string, unknown> = {}) {
  const base = {
    insertId: 'audit-entry-1',
    logName: `projects/${projectId}/logs/cloudaudit.googleapis.com%2Fdata_access`,
    timestamp: '2026-11-27T12:00:05Z',
    resource: {
      type: 'cloudsql_database',
      labels: { project_id: projectId, database_id: `${projectId}:main-db`, region: 'europe-west1' },
    },
    operation: { first: true, id: 'op-rot-1', producer: 'cloudsql.googleapis.com' },
    protoPayload: {
      '@type': 'type.googleapis.com/google.cloud.audit.AuditLog',
      serviceName: 'cloudsql.googleapis.com',
      methodName: 'cloudsql.users.update',
      resourceName: `projects/${projectId}/instances/main-db`,
      authenticationInfo: { principalEmail: signedInUser },
      request: {
        '@type': 'type.googleapis.com/google.cloud.sql.v1.SqlUsersUpdateRequest',
        instance: 'main-db',
        project: projectId,
        name: 'app_user',
        host: '%',
        body: { name: 'app_user', host: '%' },
      },
      response: {
        '@type': 'type.googleapis.com/google.cloud.sql.v1.Operation',
        name: 'op-rot-1',
        targetId: 'main-db',
        operationType: 'UPDATE_USER',
      },
    },
  };
  return { ...base, ...overrides };
}

function makeAdapter(options: {
  operation?: Record<string, unknown>;
  instanceOps?: Record<string, unknown>[];
  logPages?: Array<{ entries?: unknown[]; nextPageToken?: string }>;
  loggingStatus?: number;
  databases?: Array<{ name: string }>;
  users?: Array<{ name: string; type?: string; host?: string }>;
  assertFilter?: (filter: string) => void;
}) {
  const op = options.operation ?? {
    name: 'op-rot-1',
    targetId: 'main-db',
    operationType: 'UPDATE_USER',
    status: 'DONE',
    insertTime: '2026-11-27T12:00:05Z',
    user: signedInUser,
  };
  const ops = options.instanceOps ?? [op];
  const pages = options.logPages ?? [{ entries: [makeWireAuditStartEntry()] }];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'logging.googleapis.com') {
      if (options.loggingStatus && options.loggingStatus >= 400) {
        return Response.json({ error: { message: 'logging denied RAW_AUDIT_PAYLOAD_SECRET' } }, { status: options.loggingStatus });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { pageToken?: string; resourceNames?: string[]; filter?: string };
      expect(body.resourceNames).toEqual([`projects/${projectId}`]);
      if (options.assertFilter) options.assertFilter(body.filter ?? '');
      const idx = body.pageToken ? Number(body.pageToken) : 0;
      return Response.json(pages[idx] ?? { entries: [] });
    }
    if (url.pathname.endsWith(`/operations/${String(op.name)}`)) return Response.json(op);
    if (url.pathname.endsWith('/operations')) return Response.json({ items: ops });
    if (url.pathname.endsWith('/databases')) return Response.json({ items: options.databases ?? [] });
    if (url.pathname.endsWith('/users')) return Response.json({ items: options.users ?? [] });
    return Response.json({ items: [] });
  };

  return new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', account: 'you@example.com' });
}

const handle = { projectId, operationName: 'op-rot-1' };
const validContext = {
  objectName: 'app_user',
  userHost: '%',
  startedAt,
  endedAt: new Date('2026-11-27T12:05:00Z'),
  auditEvidence: { logEntryId: 'audit-entry-1', summary: 'Verified UPDATE_USER' },
};

test('H4: accepts authentic wire-shaped Cloud Audit Log start entries across all five Cloud SQL methods, both authentic logNames, and both operation correlation fields', async () => {
  const methodCases: Array<{
    kind: AdminMutationKind;
    opType: string;
    methodName: string;
    request: Record<string, unknown>;
    context: { objectName: string; userType?: 'BUILT_IN' | 'CLOUD_IAM_USER' | 'CLOUD_IAM_SERVICE_ACCOUNT'; userHost?: string };
    databases?: Array<{ name: string }>;
    users?: Array<{ name: string; type?: string; host?: string }>;
  }> = [
    {
      kind: 'create_database',
      opType: 'CREATE_DATABASE',
      methodName: 'cloudsql.databases.create',
      request: { instance: 'main-db', project: projectId, body: { name: 'analytics' } },
      context: { objectName: 'analytics' },
      databases: [{ name: 'analytics' }],
    },
    {
      kind: 'delete_database',
      opType: 'DELETE_DATABASE',
      methodName: 'cloudsql.databases.delete',
      request: { instance: 'main-db', project: projectId, database: 'analytics' },
      context: { objectName: 'analytics' },
      databases: [],
    },
    {
      kind: 'create_user',
      opType: 'CREATE_USER',
      methodName: 'cloudsql.users.create',
      request: { instance: 'main-db', project: projectId, body: { name: 'app_user', type: 'BUILT_IN', host: '%' } },
      context: { objectName: 'app_user', userType: 'BUILT_IN', userHost: '%' },
      users: [{ name: 'app_user', type: 'BUILT_IN', host: '%' }],
    },
    {
      kind: 'delete_user',
      opType: 'DELETE_USER',
      methodName: 'cloudsql.users.delete',
      request: { instance: 'main-db', project: projectId, name: 'app_user', host: '%' },
      context: { objectName: 'app_user', userHost: '%' },
      users: [],
    },
    {
      kind: 'rotate_password',
      opType: 'UPDATE_USER',
      methodName: 'cloudsql.users.update',
      request: { instance: 'main-db', project: projectId, name: 'app_user', host: '%', body: { name: 'app_user', host: '%' } },
      context: { objectName: 'app_user', userHost: '%' },
    },
  ];

  for (const mc of methodCases) {
    let seenFilter = '';
    const op = {
      name: 'op-rot-1',
      targetId: 'main-db',
      operationType: mc.opType,
      status: 'PENDING',
      insertTime: '2026-11-27T12:00:05Z',
      user: signedInUser,
    };
    const base = makeWireAuditStartEntry();
    const adapter = makeAdapter({
      operation: op,
      databases: mc.databases,
      users: mc.users,
      assertFilter: f => { seenFilter = f; },
      logPages: [
        {
          entries: [
            makeWireAuditStartEntry({
              protoPayload: {
                ...base.protoPayload,
                methodName: mc.methodName,
                request: mc.request,
                response: { name: `projects/${projectId}/operations/op-rot-1`, targetId: 'main-db', operationType: mc.opType },
              },
            }),
          ],
        },
      ],
    });
    await expect(
      adapter.verifyMutationOperation(target, mc.kind, handle, startedAt, {
        ...mc.context,
        startedAt,
        endedAt: new Date('2026-11-27T12:05:00Z'),
        auditEvidence: { logEntryId: 'audit-entry-1', summary: `Verified ${mc.methodName}` },
      }),
      mc.kind,
    ).resolves.toBeUndefined();
    expect(seenFilter).toContain('protoPayload.serviceName="cloudsql.googleapis.com"');
    expect(seenFilter).not.toContain('sqladmin.googleapis.com');
  }

  // Accepts cloudaudit.googleapis.com%2Factivity, operation.id-only, response.name-only, and pagination.
  const base = makeWireAuditStartEntry();
  const activityAndRespOnly = makeAdapter({
    logPages: [
      { entries: [makeWireAuditStartEntry({ insertId: 'wrong-id' })], nextPageToken: '1' },
      {
        entries: [
          makeWireAuditStartEntry({
            logName: `projects/${projectId}/logs/cloudaudit.googleapis.com%2Factivity`,
            operation: undefined,
            protoPayload: { ...base.protoPayload, response: { name: `projects/${projectId}/operations/op-rot-1`, targetId: 'main-db' } },
          }),
        ],
      },
    ],
  });
  await expect(activityAndRespOnly.verifyMutationOperation(target, 'rotate_password', handle, startedAt, validContext)).resolves.toBeUndefined();

  const opIdOnly = makeAdapter({
    logPages: [
      {
        entries: [
          makeWireAuditStartEntry({
            operation: { first: true, id: `projects/${projectId}/operations/op-rot-1`, producer: 'cloudsql.googleapis.com' },
            protoPayload: { ...base.protoPayload, response: undefined },
          }),
        ],
      },
    ],
  });
  await expect(opIdOnly.verifyMutationOperation(target, 'rotate_password', handle, startedAt, validContext)).resolves.toBeUndefined();
});

test('H3: pending and running non-rotation operations require verified audit evidence, reject unknown status, and enforce endedAt', async () => {
  for (const status of ['PENDING', 'RUNNING'] as const) {
    const adapter = makeAdapter({
      operation: {
        name: 'op-rot-1',
        targetId: 'main-db',
        operationType: 'CREATE_DATABASE',
        status,
        insertTime: '2026-11-27T12:00:05Z',
        user: signedInUser,
      },
    });
    // Without auditEvidence -> MUST reject even when unique candidate!
    await expect(
      adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, {
        objectName: 'analytics',
        startedAt,
        endedAt: new Date('2026-11-27T12:05:00Z'),
      }),
    ).rejects.toThrow('Verified Cloud Audit Log evidence');
  }

  // Unknown operation status rejects.
  const unknownStatus = makeAdapter({
    operation: {
      name: 'op-rot-1',
      targetId: 'main-db',
      operationType: 'CREATE_DATABASE',
      status: 'SQL_OPERATION_STATUS_UNSPECIFIED',
      insertTime: '2026-11-27T12:00:05Z',
      user: signedInUser,
    },
  });
  await expect(
    unknownStatus.verifyMutationOperation(target, 'create_database', handle, startedAt, {
      objectName: 'analytics',
      startedAt,
      endedAt: new Date('2026-11-27T12:05:00Z'),
    }),
  ).rejects.toThrow('unknown status');

  // Operation inserted AFTER endedAt rejects.
  const afterWindow = makeAdapter({
    operation: {
      name: 'op-rot-1',
      targetId: 'main-db',
      operationType: 'CREATE_DATABASE',
      status: 'DONE',
      insertTime: '2026-11-27T12:06:00Z',
      user: signedInUser,
    },
    databases: [{ name: 'analytics' }],
  });
  await expect(
    afterWindow.verifyMutationOperation(target, 'create_database', handle, startedAt, {
      objectName: 'analytics',
      startedAt,
      endedAt: new Date('2026-11-27T12:05:00Z'),
    }),
  ).rejects.toThrow('does not match this mutation');
});

test('rejects operation with missing operation.user even on non-rotation single-candidate operation', async () => {
  const adapter = makeAdapter({
    operation: {
      name: 'op-rot-1',
      targetId: 'main-db',
      operationType: 'CREATE_DATABASE',
      status: 'DONE',
      insertTime: '2026-11-27T12:00:05Z',
      // user intentionally omitted!
    },
  });
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, { objectName: 'analytics', startedAt }),
  ).rejects.toThrow('principal is missing');
});

test('H4: fails closed on forged custom logName, old sqladmin serviceName, .insert method, conflicting IDs, completion-only entry, and Logging API errors', async () => {
  const base = makeWireAuditStartEntry();
  const cases: Array<[string, Record<string, unknown>]> = [
    ['wrong insertId', makeWireAuditStartEntry({ insertId: 'different-id' })],
    ['forged custom logName with matching resource project_id', makeWireAuditStartEntry({ logName: `projects/${projectId}/logs/custom-forged-log` })],
    ['missing logName even with matching resource project_id', makeWireAuditStartEntry({ logName: undefined })],
    ['wrong project in logName', makeWireAuditStartEntry({ logName: 'projects/other-proj/logs/cloudaudit.googleapis.com%2Fdata_access' })],
    ['contradictory resource.labels.project_id', makeWireAuditStartEntry({ resource: { type: 'cloudsql_database', labels: { project_id: 'other-proj', database_id: `${projectId}:main-db` } } })],
    ['contradictory request.project', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, request: { ...base.protoPayload.request, project: 'other-proj' } } })],
    ['old sqladmin.googleapis.com serviceName', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, serviceName: 'sqladmin.googleapis.com' } })],
    ['wrong methodName', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, methodName: 'cloudsql.users.delete' } })],
    ['wrong principalEmail', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, authenticationInfo: { principalEmail: 'other@evil.iam.gserviceaccount.com' } } })],
    ['contradictory instance in resourceName', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, resourceName: `projects/${projectId}/instances/other-db` } })],
    ['conflicting operation.id vs response.name', makeWireAuditStartEntry({ operation: { id: 'op-rot-1' }, protoPayload: { ...base.protoPayload, response: { name: 'op-other-999', targetId: 'main-db' } } })],
    ['wrong operation correlation', makeWireAuditStartEntry({ operation: { id: 'op-other-999' }, protoPayload: { ...base.protoPayload, response: { ...base.protoPayload.response, name: 'op-other-999' } } })],
    ['timestamp outside window', makeWireAuditStartEntry({ timestamp: '2026-11-27T11:50:00Z' })],
    ['wrong target user name', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, request: { ...base.protoPayload.request, name: 'other_user', body: { name: 'other_user', host: '%' } } } })],
    ['wrong target user host', makeWireAuditStartEntry({ protoPayload: { ...base.protoPayload, request: { ...base.protoPayload.request, host: '10.0.0.1', body: { name: 'app_user', host: '10.0.0.1' } } } })],
    ['completion-only entry missing structured request object', makeWireAuditStartEntry({ operation: { last: true, id: 'op-rot-1' }, protoPayload: { ...base.protoPayload, request: undefined } })],
  ];

  for (const [label, badEntry] of cases) {
    const adapter = makeAdapter({ logPages: [{ entries: [badEntry] }] });
    await expect(
      adapter.verifyMutationOperation(target, 'rotate_password', handle, startedAt, validContext),
      label,
    ).rejects.toThrow('DATA_WRITE Data Access Audit Logs');
  }

  // Rejects legacy .insert methodName on create_database.
  const insertMethodAdapter = makeAdapter({
    operation: { name: 'op-rot-1', targetId: 'main-db', operationType: 'CREATE_DATABASE', status: 'PENDING', insertTime: '2026-11-27T12:00:05Z', user: signedInUser },
    logPages: [{
      entries: [
        makeWireAuditStartEntry({
          protoPayload: {
            ...base.protoPayload,
            methodName: 'cloudsql.databases.insert',
            request: { instance: 'main-db', project: projectId, body: { name: 'analytics' } },
          },
        }),
      ],
    }],
  });
  await expect(
    insertMethodAdapter.verifyMutationOperation(target, 'create_database', handle, startedAt, {
      objectName: 'analytics',
      startedAt,
      endedAt: new Date('2026-11-27T12:05:00Z'),
      auditEvidence: { logEntryId: 'audit-entry-1', summary: 'Legacy insert method' },
    }),
  ).rejects.toThrow('Cloud Audit Log entry could not be verified');

  // Empty entries rejected.
  const emptyAdapter = makeAdapter({ logPages: [{ entries: [] }] });
  await expect(
    emptyAdapter.verifyMutationOperation(target, 'rotate_password', handle, startedAt, validContext),
  ).rejects.toThrow('Cloud Audit Log entry could not be verified');

  // Logging API failure fails closed with actionable guidance and without leaking raw error details.
  const errorAdapter = makeAdapter({ loggingStatus: 403 });
  const err = await errorAdapter.verifyMutationOperation(target, 'rotate_password', handle, startedAt, validContext).catch(e => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.message).toContain('DATA_WRITE Data Access Audit Logs for cloudsql.googleapis.com');
  expect(err.message).not.toContain('RAW_AUDIT_PAYLOAD_SECRET');
});

test('F5: completed single-candidate create_user operation still requires verified Cloud Audit Log evidence', async () => {
  const adapter = makeAdapter({
    operation: {
      name: 'op-rot-1',
      targetId: 'main-db',
      operationType: 'CREATE_USER',
      status: 'DONE',
      insertTime: '2026-11-27T12:00:05Z',
      user: signedInUser,
    },
    users: [{ name: 'app_user', type: 'BUILT_IN', host: '%' }],
  });
  await expect(
    adapter.verifyMutationOperation(target, 'create_user', handle, startedAt, {
      objectName: 'app_user',
      userType: 'BUILT_IN',
      userHost: '%',
      startedAt,
      endedAt: new Date('2026-11-27T12:05:00Z'),
    }),
  ).rejects.toThrow('Verified Cloud Audit Log evidence');
});
