import {
  applications,
  billing,
  buckets,
  cloudTargets,
  createDatabase,
  driftReview,
  externalResources,
  jobs,
  iam,
  projectApis,
  databaseUrlFromEnv,
  DATABASE_SCHEMA_VERSION,
  migrate,
  resourceAdoption,
  startQueue,
} from '@soldeck/db';
import { getExternalResourceDeletion, getStateLocations } from '../../../packages/db/src/operations';
import { GcpBucketsAdapter } from '@soldeck/gcp/gcp-buckets';
import { FakeBucketsAdapter } from '@soldeck/gcp/fakes/gcp-buckets';
import { GcpBillingAdapter } from '@soldeck/gcp/gcp-billing';
import { FakeBillingAdapter } from '@soldeck/gcp/fakes/gcp-billing';
import { GcpIamAdapter } from '@soldeck/gcp/gcp-iam';
import { FakeIamAdapter } from '@soldeck/gcp/fakes/gcp-iam';
import { GcpJobsAdapter } from '@soldeck/gcp/gcp-jobs';
import { FakeJobsAdapter } from '@soldeck/gcp/fakes/gcp-jobs';
import { GcpServiceUsageAdapter } from '@soldeck/gcp/gcp-service-usage';
import { FakeServiceUsageAdapter } from '@soldeck/gcp/fakes/gcp-service-usage';
import { GcpRetainedDatabaseBackupAdapter } from '@soldeck/gcp/gcp-retained-backups';
import { RegistryImageResolver } from '@soldeck/gcp/image-resolver';
import { fakeCloudImageResolver } from '@soldeck/gcp/fakes/image-registry';
import type { ImageResolverPort } from '../../../packages/core/src/image-reference';
import { FakeRetainedDatabaseBackupAdapter } from '../../../packages/core/src/fakes/database-deletion';
import { retainedDatabaseBackups } from '../../../packages/db/src/retained-backups';
import type { ActorContext } from '../../../packages/core/src/actor';
import { type AccountAccessPort } from '../../../packages/core/src/gcp-permissions';
import { FakeAccountAccessAdapter } from '../../../packages/core/src/fakes/gcp-permissions';
import { GcpAccountAccessAdapter } from '@soldeck/gcp/gcp-account-access';
import { type ProjectCreationPort } from '../../../packages/core/src/project-creation';
import { FakeProjectCreationAdapter } from '../../../packages/core/src/fakes/project-creation';
import { GcpProjectCreationAdapter } from '@soldeck/gcp/gcp-project-creation';
import { type ProjectLifecyclePort } from '../../../packages/core/src/project-deletion';
import { FakeProjectLifecycleAdapter } from '../../../packages/core/src/fakes/project-deletion';
import { GcpProjectLifecycleAdapter } from '@soldeck/gcp/gcp-project-lifecycle';
import { projectDeletions } from '../../../packages/db/src/project-deletion';
import { deleteProjectAccess } from '../../../packages/db/src/account-access';
import { expireProjectReach } from '../../../packages/db/src/project-reach';
import { clearSoldeckSession, readSoldeckSession, saveSoldeckSession } from '../../../packages/db/src/soldeck-session';
import { countWaitingBackgroundWork } from '../../../packages/db/src/background-work';
import { applicationDeletions } from '../../../packages/db/src/application-deletion';
import type { GoogleSessionDependencies } from './google-session';
import { backupBeforeWebMigration } from './migration-backup';

const bucketPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeBucketsAdapter()
  : new GcpBucketsAdapter();

const jobsPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeJobsAdapter()
  : new GcpJobsAdapter();

const billingPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeBillingAdapter()
  : new GcpBillingAdapter();

const iamPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeIamAdapter()
  : new GcpIamAdapter();

/**
 * APIs. In the fake cloud, SOLDECK_FAKE_NEW_ACCOUNT=true plays a brand-new Google Cloud user
 * (fakes/gcp-service-usage.ts): a project has billing when its creation in Soldeck linked a billing account.
 */
const serviceUsagePort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeServiceUsageAdapter(undefined, {
    newAccount: process.env.SOLDECK_FAKE_NEW_ACCOUNT === 'true' && {
      hasBilling: async projectId => {
        const { rows } = await (await getRuntime()).pool.query<{ billing: string }>(
          `SELECT billing FROM project_creations WHERE project_id = $1 AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1`, [projectId]);
        return rows[0]?.billing === 'linked';
      },
    },
  })
  : new GcpServiceUsageAdapter();

const retainedBackupPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeRetainedDatabaseBackupAdapter()
  : new GcpRetainedDatabaseBackupAdapter();

/**
 * Image tags and digests: Artifact Registry as the signed-in account, Docker Hub anonymously. The
 * fake cloud resolves every public-looking image over a fake registry (fakes/image-registry.ts).
 */
const imageResolverPort: ImageResolverPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? fakeCloudImageResolver()
  : new RegistryImageResolver();

export function getImageResolver(): ImageResolverPort {
  return imageResolverPort;
}

/** The signed-in Google account (gcloud Application Default Credentials) and its per-project access. */
const accountAccessPort: AccountAccessPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeAccountAccessAdapter()
  : new GcpAccountAccessAdapter();

/**
 * "Create project": Resource Manager and Cloud Billing, as the signed-in Google account. In the fake
 * cloud, SOLDECK_FAKE_NEW_ACCOUNT=true plays a brand-new Google Cloud user (fakes/project-creation.ts).
 */
const projectCreationPort: ProjectCreationPort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeProjectCreationAdapter({ newAccount: process.env.SOLDECK_FAKE_NEW_ACCOUNT === 'true' })
  : new GcpProjectCreationAdapter();

export function getProjectCreationPort(): ProjectCreationPort {
  return projectCreationPort;
}

/** "Delete project" and "Restore project": Resource Manager, as the signed-in Google account. */
const projectLifecyclePort: ProjectLifecyclePort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeProjectLifecycleAdapter()
  : new GcpProjectLifecycleAdapter();

export function getProjectLifecyclePort(): ProjectLifecyclePort {
  return projectLifecyclePort;
}

/** Where the signed-in account is read from (see google-session.ts): the database and gcloud ADC. */
export function getGoogleSessionDependencies(): GoogleSessionDependencies {
  return {
    accounts: accountAccessPort,
    store: {
      read: async () => readSoldeckSession((await getRuntime()).pool),
      save: async account => saveSoldeckSession((await getRuntime()).pool, account),
      clear: async () => clearSoldeckSession((await getRuntime()).pool),
      forgetAccount: async account => {
        const { pool } = await getRuntime();
        await deleteProjectAccess(pool, account);
        // Google is asked again which projects the account can reach at its next sign-in.
        await expireProjectReach(pool, account);
      },
      countWaitingWork: async hidden => countWaitingBackgroundWork((await getRuntime()).pool, hidden),
    },
  };
}

export async function getProjectApisRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return projectApis(pool, actor, serviceUsagePort);
}

/** Backups that outlive their deleted Cloud SQL instance ("Backups of deleted databases"). */
export async function getRetainedBackupsRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return retainedDatabaseBackups(pool, actor, retainedBackupPort);
}

export async function getIamRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return iam(pool, actor, iamPort);
}

export async function getBillingRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return billing(pool, actor, billingPort);
}

export async function getJobsRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return jobs(pool, actor, jobsPort);
}

/** Cloud Storage as the signed-in account (fake in the fake cloud mode): a managed bucket's removal reads it first. */
export function getBucketsPort() {
  return bucketPort;
}

export async function getBucketsRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return buckets(pool, actor, bucketPort);
}

/** Deleting a resource Soldeck did not create: the preview the dialog shows and the tracked deletion. */
export async function getExternalResourceDeletionRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return getExternalResourceDeletion(pool, boss, actor, bucketPort);
}

const RUNTIME_SCHEMA_VERSION = DATABASE_SCHEMA_VERSION;

async function initialize() {
  const connectionString = databaseUrlFromEnv();
  const pool = createDatabase(connectionString);
  try {
    // Backs the database up first when the schema will change, unless `pnpm start` did; throws when that fails.
    await backupBeforeWebMigration();
    await migrate(pool);
    const boss = await startQueue(connectionString);
    return {
      pool,
      boss,
      schemaVersion: RUNTIME_SCHEMA_VERSION,
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

type RuntimeState = Awaited<ReturnType<typeof initialize>>;
type CachedDevelopmentRuntime = Omit<RuntimeState, 'schemaVersion'> & {
  schemaVersion?: number;
};

let runtime: Promise<RuntimeState> | undefined;
// Next development reloads replace modules without closing their database pools.
// Keep one runtime per process across those reloads, upgrading stale shapes in-place.
const developmentRuntime = globalThis as typeof globalThis & {
  __soldeckDevelopmentRuntime?: Promise<CachedDevelopmentRuntime>;
  __soldeckDevelopmentUpgrade?: Promise<RuntimeState>;
};

async function ensureDevelopmentRuntimeCurrent(cached: CachedDevelopmentRuntime): Promise<RuntimeState> {
  if (cached.schemaVersion === RUNTIME_SCHEMA_VERSION) {
    return cached as RuntimeState;
  }
  return developmentRuntime.__soldeckDevelopmentUpgrade ??= (async () => {
    await backupBeforeWebMigration();
    await migrate(cached.pool);
    cached.schemaVersion = RUNTIME_SCHEMA_VERSION;
    return cached as RuntimeState;
  })().finally(() => {
    developmentRuntime.__soldeckDevelopmentUpgrade = undefined;
  });
}

export function getRuntime(): Promise<RuntimeState> {
  if (process.env.NODE_ENV === 'development') {
    const existing = developmentRuntime.__soldeckDevelopmentRuntime ??= initialize().catch(error => {
      developmentRuntime.__soldeckDevelopmentRuntime = undefined;
      throw error;
    });
    return existing.then(ensureDevelopmentRuntimeCurrent);
  }
  return runtime ??= initialize().catch(error => {
    runtime = undefined;
    throw error;
  });
}

export async function getCloudTargets(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return cloudTargets(pool, boss, actor);
}

/** Deleting a project in Google Cloud, restoring it, and the list of deleted projects. */
export async function getProjectDeletionsRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return projectDeletions(pool, boss, actor, { lifecycle: projectLifecyclePort });
}

export async function getApplicationsRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return applications(pool, actor);
}

/** Deleting an Application: the preview, the confirmed request and its tracked run. */
export async function getApplicationDeletionsRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return applicationDeletions(pool, boss, actor, {
    // A cheap live look, as the signed-in account: the first page of object versions.
    bucketObjects: async target => {
      try {
        const page = await bucketPort.listObjectVersions(target, { maxResults: 100 });
        return { count: page.items.length, more: page.nextPageToken !== null };
      } catch (error) {
        // The project holds no bucket of this name (a create Google refused because the name is
        // another project's): no file of this project goes with the deletion.
        if (await bucketPort.projectHasBucket(target).then(has => !has, () => false)) return { count: 0, more: false };
        throw error;
      }
    },
  });
}

export async function getExternalResourcesRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return externalResources(pool, boss, actor);
}

export async function getDriftReviewRuntime(actor: ActorContext) {
  const { pool } = await getRuntime();
  return driftReview(pool, actor);
}

/** Per-project OpenTofu state location, read from the database only (no SOLDECK_STATE_BUCKET needed here). */
export async function getStateLocationsRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return getStateLocations(pool, boss, actor);
}

export async function getOwnershipRuntime(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return resourceAdoption(pool, boss, actor);
}
