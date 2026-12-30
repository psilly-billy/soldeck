// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DatabaseMetricsResponse } from '../packages/core/src/database-metrics';
import type { ManagedResource } from '../packages/core/src/index';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ENV_ID, PROJECT, makeDbResource, makeWorkspace, stubBrowserApis } from './detail-workspace-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };
const routerPush = vi.fn();

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ResourceSection } from '../apps/web/src/components/workspace/resource-list';
import { DatabaseDetailView } from '../apps/web/src/components/databases/database-detail';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';

function formWorkspace(overrides: Partial<WorkspaceValue> = {}): WorkspaceValue {
  return makeWorkspace({
    protectedEnvironment: false,
    environment: {
      id: ENV_ID,
      organizationId: 'org-1',
      applicationId: 'app-1',
      cloudTargetId: PROJECT.id,
      name: 'prod',
      protectionTier: 'standard',
    },
    form: { kind: 'database' },
    ...overrides,
  });
}

function makeMysqlResource(id: string, name: string, origin: 'managed' | 'external' = 'managed', version = 'MYSQL_8_4'): WorkspaceResource {
  if (origin === 'external') {
    return makeDbResource(id, name, 'external', {
      external: {
        id,
        organizationId: 'org-1',
        cloudTargetId: PROJECT.id,
        projectId: PROJECT.projectId,
        cloudTargetDisplayName: 'Test Project',
        ownership: 'external',
        resourceType: 'database',
        nativeName: name,
        region: 'us-central1',
        status: 'RUNNABLE',
        metadata: { databaseVersion: version },
        consoleUrl: 'https://console.cloud.google.com/sql/instances/' + name,
        lastSyncedAt: '2026-11-27T00:00:00.000Z',
      },
    });
  }
  const managed: ManagedResource = {
    id,
    organizationId: 'org-1',
    environmentId: ENV_ID,
    resourceType: 'database',
    name,
    computeDriver: null,
    consoleUrl: null,
    status: 'healthy',
    spec: {
      name,
      mysqlVersion: version,
      tierPreset: 'small',
      storageGb: 20,
      privateNetworking: true,
      backupEnabled: true,
      pointInTimeRecovery: true,
      iamAuthEnabled: true,
      boundWorkloads: [],
    },
    appliedSpec: {
      name,
      mysqlVersion: version,
      tierPreset: 'small',
      storageGb: 20,
      privateNetworking: true,
    },
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T01:00:00.000Z',
  };
  return makeDbResource(id, name, 'managed', { managed });
}

function mysqlDetailsBody(overrides: Record<string, unknown> = {}) {
  return {
    projectId: PROJECT.projectId,
    environmentName: 'prod',
    protectionTier: 'standard',
    engine: 'mysql',
    state: 'RUNNABLE',
    activationPolicy: 'ALWAYS',
    databaseVersion: 'MYSQL_8_4',
    availabilityType: 'ZONAL',
    gceZone: 'us-central1-a',
    tier: 'db-custom-1-3840',
    diskSizeGb: 20,
    diskAutoresize: true,
    diskAutoresizeLimitGb: 100,
    privateIp: '10.8.0.9',
    publicIp: null,
    backupEnabled: true,
    backupRetentionCount: 7,
    pointInTimeRecovery: true,
    iamAuthEnabled: true,
    connectionName: `${PROJECT.projectId}:us-central1:shop-mysql`,
    cloudSqlProxyCommand: `cloud-sql-proxy ${PROJECT.projectId}:us-central1:shop-mysql --private-ip`,
    connectionUrlTemplate: 'mysql://<USER>:<PASSWORD>@127.0.0.1:3306/<DATABASE>',
    directPrivateConnectionUrlTemplate: 'mysql://<USER>:<PASSWORD>@10.8.0.9:3306/<DATABASE>?ssl-mode=REQUIRED',
    readOnly: false,
    instanceType: 'CLOUD_SQL_INSTANCE',
    ...overrides,
  };
}

function mysqlMetrics(databaseId: string): DatabaseMetricsResponse {
  const empty = { current: null, currentAt: null, min: null, avg: null, max: null, points: [] };
  return {
    databaseId,
    window: '1h',
    startTime: '2026-11-27T11:00:00.000Z',
    endTime: '2026-11-27T12:00:00.000Z',
    alignmentPeriodSeconds: 60,
    fetchedAt: '2026-11-27T12:00:05.000Z',
    series: [
      { key: 'cpu', unit: 'ratio', status: 'ok', current: 0.2, currentAt: '2026-11-27T11:59:00.000Z', min: 0.1, avg: 0.15, max: 0.2, points: [{ timestamp: '2026-11-27T11:59:00.000Z', value: 0.2 }] },
      { key: 'memory', unit: 'ratio', status: 'empty', ...empty },
      { key: 'disk', unit: 'ratio', status: 'empty', ...empty },
      { key: 'connections', unit: 'count', status: 'ok', current: 6, currentAt: '2026-11-27T11:59:00.000Z', min: 2, avg: 4, max: 6, points: [{ timestamp: '2026-11-27T11:59:00.000Z', value: 6 }] },
      { key: 'replicationLag', unit: 'seconds', status: 'not_applicable', ...empty },
    ],
  };
}

beforeEach(() => {
  stubBrowserApis();
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

describe('MySQL database form and resource list', () => {
  test('engine picker switches version options and default, disables PostgreSQL-only settings, and submits mysqlVersion without them', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    workspaceState.current = formWorkspace({ saveResource, closeForm });

    render(<ResourceFormSheet />);

    const engineSelect = screen.getByLabelText(/^Engine/i) as HTMLSelectElement;
    expect(engineSelect.value).toBe('postgres');
    expect(engineSelect.disabled).toBe(false);

    const pgVersionSelect = screen.getByLabelText(/^PostgreSQL version/i) as HTMLSelectElement;
    expect(pgVersionSelect.value).toBe('POSTGRES_16');

    // Fill PostgreSQL-only fields before switching to MySQL to prove they are not sent for MySQL.
    fireEvent.change(screen.getByLabelText(/Slow query logging/i), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText(/Work memory \(work_mem/i), { target: { value: '8192' } });
    fireEvent.change(screen.getByLabelText(/Maintenance work memory \(maintenance_work_mem/i), { target: { value: '65536' } });
    fireEvent.change(screen.getByLabelText(/Query statistics \(pg_stat_statements\)/i), { target: { value: 'true' } });

    // Switch to MySQL.
    fireEvent.change(engineSelect, { target: { value: 'mysql' } });

    const mysqlVersionSelect = screen.getByLabelText(/^MySQL version/i) as HTMLSelectElement;
    expect(mysqlVersionSelect.value).toBe('MYSQL_8_4');
    expect(Array.from(mysqlVersionSelect.options).map(option => option.value)).toEqual(['MYSQL_8_4', 'MYSQL_8_0']);
    expect(Array.from(mysqlVersionSelect.options).map(option => option.textContent)).toEqual(['MySQL 8.4', 'MySQL 8.0']);

    // PostgreSQL-only settings are disabled with a plain hint; max_connections names MySQL's range.
    expect((screen.getByLabelText(/Slow query logging/i) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Work memory \(work_mem/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Maintenance work memory \(maintenance_work_mem/i) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Query statistics \(pg_stat_statements\)/i) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getAllByText(/PostgreSQL setting\. MySQL databases do not have it\./i).length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText(/Override MySQL max_connections \(1 to 100000\)/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'shop-mysql' } });
    fireEvent.change(screen.getByLabelText(/Maximum connections/i), { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Database/i }));

    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const submitted = (saveResource.mock.calls as unknown[][])[0][1] as Record<string, unknown>;
    expect(submitted.mysqlVersion).toBe('MYSQL_8_4');
    expect(submitted.maxConnections).toBe(200);
    expect(submitted).not.toHaveProperty('postgresVersion');
    expect(submitted).not.toHaveProperty('logMinDurationMs');
    expect(submitted).not.toHaveProperty('pgStatStatements');
    expect(submitted).not.toHaveProperty('databaseFlags');
    expect(closeForm).toHaveBeenCalledTimes(1);
  });

  test('editing a provisioned MySQL 8.4 database disables Engine and disables downgrading to 8.0', () => {
    const mysqlDb = makeMysqlResource('db-mysql-1', 'shop-mysql', 'managed', 'MYSQL_8_4');
    workspaceState.current = formWorkspace({
      managed: [mysqlDb.managed!],
      resources: [mysqlDb],
      form: { kind: 'database', resource: mysqlDb },
    });

    render(<ResourceFormSheet />);

    const engineSelect = screen.getByLabelText(/^Engine/i) as HTMLSelectElement;
    expect(engineSelect.value).toBe('mysql');
    expect(engineSelect.disabled).toBe(true);
    expect(screen.getByText(/A database keeps the engine it was created with\./i)).toBeTruthy();

    const versionSelect = screen.getByLabelText(/^MySQL version/i) as HTMLSelectElement;
    expect(versionSelect.value).toBe('MYSQL_8_4');
    const opt84 = Array.from(versionSelect.options).find(option => option.value === 'MYSQL_8_4')!;
    const opt80 = Array.from(versionSelect.options).find(option => option.value === 'MYSQL_8_0')!;
    expect(opt84.disabled).toBe(false);
    expect(opt80.disabled).toBe(true);
    expect(screen.getByText(/MySQL versions cannot be downgraded\./i)).toBeTruthy();

    // Validation helper enforces the exact MySQL downgrade refusal message too.
    const downgradeValues = { ...initialValues(mysqlDb), databaseVersion: 'MYSQL_8_0' };
    expect(validate('database', downgradeValues, { region: 'us-central1', minVersionMajor: 8.4, appliedEngine: 'mysql' }))
      .toBe('MySQL version cannot be downgraded.');
  });

  test('resource list shows "MySQL 8.4" for managed and external MySQL databases', () => {
    const managedMysql = makeMysqlResource('db-my-1', 'shop-mysql', 'managed', 'MYSQL_8_4');
    const externalMysql = makeMysqlResource('db-my-ext', 'legacy-mysql', 'external', 'MYSQL_8_0_31');
    workspaceState.current = formWorkspace({
      managed: [managedMysql.managed!],
      external: [externalMysql.external!],
      resources: [managedMysql, externalMysql],
    });

    render(
      <ResourceSection
        kind="database"
        all={[managedMysql, externalMysql]}
        visible={[managedMysql, externalMysql]}
        filtering={false}
        loading={false}
      />,
    );

    expect(screen.getByText('MySQL 8.4')).toBeTruthy();
    expect(screen.getByText('MySQL 8.0.31')).toBeTruthy();
  });
});

describe('MySQL database detail page', () => {
  function stubMysqlFetch(options: { origin?: 'managed' | 'external' } = {}) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/details')) return Response.json(mysqlDetailsBody());
      if (url.includes('/mutations')) return Response.json({ mutations: [] });
      if (url.includes('/observe')) {
        return Response.json({
          ownership: options.origin ?? 'managed',
          resourceType: 'database',
          nativeName: 'shop-mysql',
          region: 'us-central1',
          liveStatus: 'RUNNABLE',
          observedAt: '2026-11-27T12:00:00.000Z',
          consoleUrl: 'https://console.cloud.google.com/sql/instances/shop-mysql',
          revisionsOrExecutions: [],
          logs: [],
          databaseOverview: {
            state: 'RUNNABLE',
            activationPolicy: 'ALWAYS',
            databaseVersion: 'MYSQL_8_4',
            tier: 'db-custom-1-3840',
            diskSizeGb: 20,
            diskAutoresize: true,
            availabilityType: 'ZONAL',
            backupEnabled: true,
            backupStartTime: '03:00',
            pointInTimeRecovery: true,
            iamAuthEnabled: true,
            deletionProtection: true,
            recentOperations: [],
          },
        });
      }
      if (url.includes('/replicas')) return Response.json({ primaryInstanceName: 'shop-mysql', replicas: [] });
      if (url.includes('/backups')) return Response.json({ backups: [], liveBackups: [] });
      if (url.includes('/logical-databases') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return Response.json({
          name: body.name,
          secretRollout: 'not_applicable',
          mutation: { id: 'mut-db-my', databaseId: 'db-my', kind: 'create_database', name: body.name, status: 'succeeded', stage: 'complete', secretRollout: 'not_applicable' },
        }, { status: 201 });
      }
      if (url.includes('/logical-databases')) {
        return Response.json({
          databases: [
            { name: 'mysql', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' },
            { name: 'sys', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' },
            { name: 'performance_schema', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' },
            { name: 'shop', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' },
          ],
        });
      }
      if (url.includes('/users')) {
        return Response.json({
          users: [
            { name: 'root', type: 'BUILT_IN', host: '%' },
            { name: 'mysql.sys', type: 'BUILT_IN', host: 'localhost' },
            { name: 'app_user', type: 'BUILT_IN', host: '%' },
            { name: 'worker', type: 'CLOUD_IAM_SERVICE_ACCOUNT', host: '%' },
          ],
        });
      }
      if (url.includes('/metrics')) return Response.json(mysqlMetrics('db-my'));
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  test('shows root-aware user protection, MySQL GRANT help, MySQL logical database fields, empty transfer default, and MySQL metrics copy', async () => {
    stubMysqlFetch();
    const mysqlDb = makeMysqlResource('db-my', 'shop-mysql', 'managed', 'MYSQL_8_4');
    workspaceState.current = formWorkspace({
      form: null,
      managed: [mysqlDb.managed!],
      resources: [mysqlDb],
    });

    render(
      <DatabaseDetailView
        seed={{ origin: 'managed', id: 'db-my', managed: mysqlDb.managed, external: null }}
        project={PROJECT}
        environment={{ id: ENV_ID, name: 'prod' }}
        initialTab="overview"
      />,
    );

    // Overview shows MySQL 8.4.
    expect(await screen.findByText('MySQL 8.4')).toBeTruthy();

    // Connections tab: Connect, Users, Logical databases.
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    expect(await screen.findByText(/mysql:\/\/<USER>:<PASSWORD>@127\.0\.0\.1:3306\/<DATABASE>/)).toBeTruthy();

    // Users section: root and mysql.sys have no Delete button; app_user and worker do.
    const usersSection = within(document.getElementById('detail-section-users')!);
    const rootRow = (await usersSection.findByText('root')).closest('li')!;
    const mysqlSysRow = usersSection.getByText('mysql.sys').closest('li')!;
    const appUserRow = usersSection.getByText('app_user').closest('li')!;
    expect(within(rootRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(mysqlSysRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(appUserRow).getByRole('button', { name: 'Delete' })).toBeTruthy();

    // MySQL GRANT help for IAM user.
    fireEvent.click(usersSection.getByRole('button', { name: 'SQL GRANTs' }));
    expect(await usersSection.findByText(/MySQL permissions for/i)).toBeTruthy();
    expect(usersSection.getByText(/Run this statement once as a Built-in user/i).textContent).toContain('root');
    expect(usersSection.getByText(/GRANT SELECT, INSERT, UPDATE, DELETE ON `<DATABASE>`\.\* TO 'worker'@'%';/)).toBeTruthy();
    fireEvent.click(usersSection.getByRole('button', { name: 'Migrations / DDL' }));
    expect(usersSection.getByText(/CREATE, ALTER, DROP, INDEX/)).toBeTruthy();

    // Built-in username maxLength and IAM user hint reflect MySQL's 32-character limit.
    const usernameInput = usersSection.getByLabelText(/^Username/i) as HTMLInputElement;
    expect(usernameInput.maxLength).toBe(32);
    fireEvent.change(usersSection.getByLabelText(/^Authentication/i), { target: { value: 'CLOUD_IAM_SERVICE_ACCOUNT' } });
    expect(usersSection.getByText(/MySQL signs IAM users in by the part before @ \(up to 32 characters\)/i)).toBeTruthy();

    // Logical databases section: system databases protected, MySQL charsets and collation placeholder offered.
    const dbSection = within(document.getElementById('detail-section-databases')!);
    const mysqlSysDbRow = (await dbSection.findByText('mysql')).closest('li')!;
    const perfSchemaRow = dbSection.getByText('performance_schema').closest('li')!;
    const shopDbRow = dbSection.getByText('shop').closest('li')!;
    expect(within(mysqlSysDbRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(perfSchemaRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(within(shopDbRow).getByRole('button', { name: 'Delete' })).toBeTruthy();

    const charsetSelect = dbSection.getByLabelText(/^Character set/i) as HTMLSelectElement;
    expect(Array.from(charsetSelect.options).map(option => option.value)).toEqual(['', 'utf8mb4', 'utf8mb3', 'latin1', 'ascii']);
    const collationInput = dbSection.getByLabelText(/^Collation/i) as HTMLInputElement;
    expect(collationInput.placeholder).toBe('utf8mb4_0900_ai_ci');

    // Backups & restore -> Import / Export: database name starts empty for MySQL (not "postgres").
    fireEvent.click(screen.getByRole('tab', { name: 'Backups & restore' }));
    const transferSection = within(document.getElementById('detail-section-transfer')!);
    const transferDbInput = (await transferSection.findByLabelText(/^Database name/i)) as HTMLInputElement;
    expect(transferDbInput.value).toBe('');
    expect(transferDbInput.placeholder).toBe('e.g. app_db');

    // Logs & Metrics: Connections card says MySQL, not PostgreSQL.
    fireEvent.click(screen.getByRole('tab', { name: 'Logs & Metrics' }));
    expect(await screen.findByText('Open MySQL connections, including idle ones.')).toBeTruthy();
    expect(screen.queryByText(/Open PostgreSQL connections/i)).toBeNull();
  });

  test('works the same for an existing (external) MySQL instance', async () => {
    stubMysqlFetch({ origin: 'external' });
    const extMysql = makeMysqlResource('db-ext-my', 'shop-mysql', 'external', 'MYSQL_8_4');
    workspaceState.current = formWorkspace({
      form: null,
      external: [extMysql.external!],
      resources: [extMysql],
    });

    render(
      <DatabaseDetailView
        seed={{ origin: 'external', id: 'db-ext-my', managed: null, external: extMysql.external! }}
        project={PROJECT}
        environment={null}
        contextEnvironmentId={ENV_ID}
        initialTab="users"
      />,
    );

    const usersSection = within(document.getElementById('detail-section-users')!);
    const rootRow = (await usersSection.findByText('root')).closest('li')!;
    expect(within(rootRow).queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.click(usersSection.getByRole('button', { name: 'SQL GRANTs' }));
    expect(await usersSection.findByText(/MySQL permissions for/i)).toBeTruthy();
  });
});
