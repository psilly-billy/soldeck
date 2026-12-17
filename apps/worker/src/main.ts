import { GcpResourceAdoptionAdapter } from './resource-adoption-adapter';
import { FakeResourceAdoptionAdapter } from './fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from './resource-adoption-worker';
import { GcpBucketsAdapter } from '@soldeck/gcp/gcp-buckets';
import { FakeBucketsAdapter } from '@soldeck/gcp/fakes/gcp-buckets';
import { GcpResourceDeletionAdapter } from './gcp-resource-deletion';
import { FakeGoogleResourceDeletionAdapter } from '../../../packages/core/src/fakes/external-resources';
import { discoverGcpProjectArchitecture } from './gcp-project-architecture';
import { SyncReads } from '@soldeck/gcp/gcp-sync-reads';
import { repeatedFailureLog, startHeartbeat } from './heartbeat';
import { startAutomaticBackups } from './automatic-backups';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import {
  GitHubProviderAdapter,
  legacyStateBucketFromEnv,
  UnconfiguredEnvironmentDestroyAdapter,
  UnconfiguredOpenTofuExecutionAdapter,
  type CloudExecutionPort,
  type OpenTofuExecutionPort,
} from '@soldeck/core';
import { FakeAccountAccessAdapter } from '@soldeck/core/fakes/gcp-permissions';
import { FakeProjectLifecycleAdapter } from '@soldeck/core/fakes/project-deletion';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '@soldeck/core/fakes/audit-teardown';
import { FakeDay2OperationsAdapter } from '@soldeck/core/fakes/operations';
import { FakeDeploymentExecutionAdapter } from '@soldeck/core/fakes/deployments';
import { FakeExternalResourceDiscoveryAdapter } from '@soldeck/core/fakes/external-resources';
import { FakeOpenTofuExecutionAdapter } from '@soldeck/core/fakes/managed-resources';
import { githubAppClientFromEnv } from '@soldeck/core/github-app';
import {
  backfillLegacyStateBuckets, backgroundWorkAllowed, cloudTargets, createBackgroundWorkGate, createDatabase, DEFAULT_ORGANIZATION_ID, deployments, dispatchGitHubAppWebhook, findStateRowFor, getInstallIdentity, databaseUrlFromEnv, migrate,
  gateBackgroundWork, pollGitHubBranches, queueChecksForUncheckedProjects, readSoldeckSession, resolveProjectReach, runAuditTeardownWorker, runDeploymentWorker, runDiscoveryWorker,
  runDatabaseAdminWorker, runDiscoverySchedulerTick, runOperationsWorker, runStructuralWorker, runVerificationWorker, startQueue,
} from '@soldeck/db';
import { GcpDatabaseAdminAdapter } from '@soldeck/gcp/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '@soldeck/gcp/fakes/gcp-database-admin';
import { GcpVerificationAdapter } from '@soldeck/gcp/gcp-verification';
import { GcpProjectLifecycleAdapter } from '@soldeck/gcp/gcp-project-lifecycle';
import { GcpAccountAccessAdapter } from '@soldeck/gcp/gcp-account-access';
import { GcpCloudAuditAdapter } from '@soldeck/gcp/gcp-cloud-audit-adapter';
import { GcpDay2OperationsAdapter } from '@soldeck/gcp/gcp-day2-operations-adapter';
import { GcpDeploymentExecutionAdapter } from '@soldeck/gcp/gcp-deployment-adapter';
import { GcpExternalResourceDiscoveryAdapter } from '@soldeck/gcp/gcp-discovery-adapter';
import { GcpUserTokenProvider } from '@soldeck/gcp/gcp-token-provider';
import { ensureImageBuildDependencies } from './image-build-dependencies';
import { applyImageCleanup, checkImageMarks, IMAGE_MARK_CHECK_INTERVAL_MS, ImageCleanupUnavailable, rolloutImageCleanup } from '@soldeck/gcp/image-cleanup';
import {
  imageCleanupForRepository, imageCleanupReferences, imageRepositoriesToCheck, runImageCleanupWorker, withImageRepositoryLock,
} from '../../../packages/db/src/image-cleanup';
import { backgroundHiddenTargets } from '../../../packages/db/src/background-work';
import { GcpOpenTofuStructuralAdapter } from './opentofu-runner';
import { getUserAccessToken } from '@soldeck/gcp/gcp-user-credentials';
import { GcsStructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '@soldeck/gcp/fakes/structural-artifact-store';
import { StateBucketClaimCheck } from './resource-claim-check';
import { GcpStateStorage } from './gcp-state-bucket';
import { createStateLocationResolver, fixedStateLocation } from './state-location';
import { consumeGitHubWebhookSubscription, githubWebhookSubscriptionConfig } from './github-webhook-subscription';
import { logWorkerStartupSummary } from './startup-summary';
import { runApplicationDeletionWorker } from '../../../packages/db/src/application-deletion';
import { runDeletedProjectTimesWorker } from '../../../packages/db/src/project-deletion';
import { runRecordsCopyWriter } from './records-copy-writer';
import { recordsRebuildOptions, runRecordsRebuildWorker } from './records-rebuild-worker';
import { runProjectCreationWorker } from '../../../packages/db/src/project-creation';
import { FakeProjectCreationAdapter } from '../../../packages/core/src/fakes/project-creation';
import { GcpProjectCreationAdapter } from '@soldeck/gcp/gcp-project-creation';

if (process.env.VITEST?.trim()) {
  console.error('Refusing to start the Soldeck worker while VITEST is set in the environment. Unset VITEST and run again.');
  process.exit(2);
}

const connectionString = databaseUrlFromEnv();
logWorkerStartupSummary(process.env, connectionString);
const pool = createDatabase(connectionString);
const useFake = process.env.SOLDECK_USE_FAKE_CLOUD === 'true';
const tokenProvider = new GcpUserTokenProvider();
const githubApp = githubAppClientFromEnv(process.env);

// The connection check is read-only: it never changes the project.
const verificationAdapter: CloudExecutionPort = useFake
  ? {
      async verifyCloudTarget() {
        return { status: 'healthy', diagnostics: [] };
      },
    }
  : new GcpVerificationAdapter({ tokens: tokenProvider });

const projectLifecycle = new GcpProjectLifecycleAdapter({ tokens: tokenProvider });
/** SOLDECK_USE_FAKE_CLOUD: every stored project counts as reachable. */
const fakeProjectLifecycle = new FakeProjectLifecycleAdapter();

// A sync's inventory scan and project map read the listings they share from Google Cloud once.
const syncReads = new SyncReads(tokenProvider);
const discoveryAdapter = useFake
  ? new FakeExternalResourceDiscoveryAdapter()
  : new GcpExternalResourceDiscoveryAdapter({}, tokenProvider, syncReads);
// Legacy shared location. Only targets connected before per-project buckets keep using it (recorded once at startup).
const legacyStateBucket = legacyStateBucketFromEnv();
const stateStorage = new GcpStateStorage(tokenProvider);
// One resolver for every connected project: the recorded bucket, else a bucket created inside the
// project, lazily, by the first change that needs it (never at connect, never by a background job).
const stateLocation = createStateLocationResolver({
  pool,
  ensureBucket: (target, options) => options?.readOnly ? stateStorage.findProjectBucket(target) : stateStorage.ensureProjectBucket(target),
  storeFor: bucket => new GcsStructuralArtifactStore(bucket, refresh => getUserAccessToken({ forceRefresh: refresh })),
});

const auditAdapter = useFake
  ? new FakeCloudAuditAdapter()
  : new GcpCloudAuditAdapter({
      // Teardown cleanup only reads the recorded location; it never creates a bucket.
      stateBucketFor: async target => (await findStateRowFor(pool, target))?.bucket ?? null,
    }, tokenProvider);
// A repository the first deploy creates gets the image cleanup of the environments in its project and region.
const prepareImageBuild = async (projectId: string, region: string) =>
  ensureImageBuildDependencies(projectId, region, tokenProvider, await imageCleanupForRepository(pool, projectId, region));
const deployAdapter = useFake
  ? new FakeDeploymentExecutionAdapter()
  : new GcpDeploymentExecutionAdapter({
      prepareImageBuild, githubApp,
      imageCleanup: rolloutImageCleanup(tokenProvider, (projectId, region, run) => withImageRepositoryLock(pool, projectId, region, run),
        (projectId, region) => imageCleanupReferences(pool, projectId, region)),
      githubAppSourceBucket: process.env.SOLDECK_GITHUB_APP_SOURCE_BUCKET?.trim(),
      githubAppSourceBucketProject: process.env.SOLDECK_GITHUB_APP_SOURCE_BUCKET_PROJECT?.trim(),
    }, tokenProvider);
const opsAdapter = useFake
  ? new FakeDay2OperationsAdapter()
  : new GcpDay2OperationsAdapter({}, tokenProvider);

const openTofuAdapter = !useFake
  ? new GcpOpenTofuStructuralAdapter({
      stateLocation,
      planDirectory: process.env.SOLDECK_PLAN_DIR ?? join(tmpdir(), 'soldeck-plans'),
      workDirectory: process.env.SOLDECK_WORK_DIR ?? join(tmpdir(), 'soldeck-work'),
    })
  : null;

const tofuAdapter: OpenTofuExecutionPort = useFake
  ? new FakeOpenTofuExecutionAdapter()
  : (openTofuAdapter ?? new UnconfiguredOpenTofuExecutionAdapter());
const destroyAdapter = useFake
  ? new FakeEnvironmentDestroyAdapter()
  : (openTofuAdapter ?? new UnconfiguredEnvironmentDestroyAdapter());
const webhookSubscription = githubWebhookSubscriptionConfig(process.env);
const appWebhookSubscription = githubWebhookSubscriptionConfig(process.env, 'app');
if (appWebhookSubscription && !githubApp) throw new Error('Configure GitHub App credentials for the App webhook subscription.');

const shutdown = new AbortController();
const requestShutdown = () => shutdown.abort();
process.once('SIGINT', requestShutdown);
process.once('SIGTERM', requestShutdown);

let dailyBackups: Promise<void> | undefined;
try {
  // Automatic backups of the database: before a schema upgrade, and daily (automatic-backups.ts).
  ({ daily: dailyBackups } = await startAutomaticBackups({ signal: shutdown.signal }));
  await migrate(pool);
  {
    const install = await getInstallIdentity(pool);
    console.log(`Soldeck install ${install.installId}${install.dbFingerprint ? '' : ' (database fingerprint unavailable: copied-database detection is off)'}`);
  }
  // Existing installs with SOLDECK_STATE_BUCKET: targets connected before per-project buckets keep their shared bucket,
  // recorded as their legacy location. Runs once per install; targets connected later get their own bucket.
  if (!useFake && legacyStateBucket) await backfillLegacyStateBuckets(pool, legacyStateBucket);
  const boss = await startQueue(connectionString);
  try {
    // Signing out pauses background work: every worker below, the two sweeps, the sync scheduler,
    // the branch poller and the webhook consumers start work only while somebody is signed in to
    // Soldeck as the Google account on this computer. Jobs already running finish.
    const accountPort = useFake ? new FakeAccountAccessAdapter() : new GcpAccountAccessAdapter();
    const backgroundWork = createBackgroundWorkGate({
      readSessionAccount: async () => (await readSoldeckSession(pool))?.account ?? null,
      readGcloudAccount: () => accountPort.signedInAccount(),
      log: line => console.log(line),
      // The worker leaves alone every stored project the signed-in account cannot reach.
      readHiddenProjects: async account => ({
        organizationId: DEFAULT_ORGANIZATION_ID,
        ...await resolveProjectReach(pool, useFake ? fakeProjectLifecycle : projectLifecycle, DEFAULT_ORGANIZATION_ID, account),
      }),
    });
    gateBackgroundWork(boss, pool, backgroundWork);
    await backgroundWork.check();
    const mayPull = () => backgroundWorkAllowed(boss);
    await runVerificationWorker(pool, boss, verificationAdapter);
    // Projects an older version added but never checked: checked once now, if this account reaches them.
    await queueChecksForUncheckedProjects(pool, boss, backgroundWork).catch(() => {
      console.error('Soldeck could not queue the connection checks of projects not checked yet. Use "Check again" on the project.');
    });
    await runDiscoveryWorker(pool, boss, discoveryAdapter, useFake ? undefined
      : (target, context) => discoverGcpProjectArchitecture(tokenProvider, target.projectId, syncReads, context?.syncId),
    // A project deleted in Google Cloud outside Soldeck joins the deleted projects.
    useFake ? undefined : target => projectLifecycle.readProject(target.projectId));
    // A deleted project restored and deleted again outside Soldeck: its 30 days count from the later deletion.
    await runDeletedProjectTimesWorker(pool, boss, useFake ? fakeProjectLifecycle : projectLifecycle);
    await runStructuralWorker(pool, boss, tofuAdapter, deployAdapter instanceof GcpDeploymentExecutionAdapter
      ? async target => {
          await prepareImageBuild(target.projectId, target.region);
          await deployAdapter.prepareGitHubSourceBucket(target);
        }
      : undefined);
    if (useFake) {
      await runResourceAdoptionWorker(pool, boss, new FakeResourceAdoptionAdapter(),
        new StateBucketClaimCheck(pool, fixedStateLocation('fake-state-bucket', new InMemoryStructuralArtifactStore())));
    } else {
      // "This is mine" claims: the live-install check reads the project's state bucket and, when this
      // install has one, its legacy shared bucket.
      await runResourceAdoptionWorker(pool, boss, new GcpResourceAdoptionAdapter(stateLocation, undefined,
        async () => (await getInstallIdentity(pool)).installId),
        new StateBucketClaimCheck(pool, stateLocation, legacyStateBucket ? {
          bucket: legacyStateBucket,
          store: new GcsStructuralArtifactStore(legacyStateBucket, refresh => getUserAccessToken({ forceRefresh: refresh })),
        } : null, projectId => ({
          bucket: `${projectId}-soldeck-state`,
          store: new GcsStructuralArtifactStore(`${projectId}-soldeck-state`, refresh => getUserAccessToken({ forceRefresh: refresh })),
        })));
    }
    await runAuditTeardownWorker(pool, boss, auditAdapter, destroyAdapter, { stopping: shutdown.signal });
    // Deletes one resource in Google Cloud as the signed-in account.
    const resourceDeletion = useFake ? new FakeGoogleResourceDeletionAdapter() : new GcpResourceDeletionAdapter(tokenProvider);
    // Deleting an Application: watches the teardowns of its Environments, deletes what was added
    // from Google Cloud, then removes Soldeck's records.
    await runApplicationDeletionWorker(pool, boss, auditAdapter, resourceDeletion);
    await runDeploymentWorker(pool, boss, deployAdapter);
    // Image cleanup applies, queued from Settings → Image cleanup, run here in the background.
    await runImageCleanupWorker(pool, boss, useFake
      ? async () => { throw new ImageCleanupUnavailable('There is no image repository in the fake cloud.'); }
      : ({ projectId, region, settings, previewToken, scope, readReferences, onRevisionDeleted, locationPolicy }) =>
        applyImageCleanup(tokenProvider, { projectId, region }, settings, previewToken, new Date(),
          { scope, readReferences, onRevisionDeleted, locationPolicy }),
    () => backgroundHiddenTargets(boss));
    await runOperationsWorker(pool, boss, opsAdapter, useFake ? new FakeBucketsAdapter() : new GcpBucketsAdapter(tokenProvider),
      useFake ? undefined : stateStorage, resourceDeletion);
    await runDatabaseAdminWorker(
      pool,
      boss,
      useFake ? new FakeDatabaseAdminAdapter() : new GcpDatabaseAdminAdapter({}, tokenProvider),
      tofuAdapter.verifyPlanBundle ? { verifyPlanBundle: tofuAdapter.verifyPlanBundle.bind(tofuAdapter) } : {},
    );
    // "Create project": creates the project, links billing and adds it to Soldeck, as the account that asked.
    await runProjectCreationWorker(boss, {
      pool,
      // SOLDECK_FAKE_NEW_ACCOUNT=true: a brand-new account; the fake has no billing account at first (fakes/project-creation.ts).
      creator: useFake
        ? new FakeProjectCreationAdapter({ newAccount: process.env.SOLDECK_FAKE_NEW_ACCOUNT === 'true' })
        : new GcpProjectCreationAdapter({ tokens: tokenProvider }),
      accounts: accountPort,
      // The same registration as choosing an existing project: Google is asked first whether it shows it.
      targets: async actor => {
        const service = cloudTargets(pool, boss, actor);
        const probe = useFake ? fakeProjectLifecycle : projectLifecycle;
        return {
          register: input => service.register(input, { reach: { probe, account: actor.googleEmail ?? actor.actor } }),
          verify: id => service.verify(id),
        };
      },
      signedInAccount: async () => (await readSoldeckSession(pool))?.account ?? null,
    });
    // "Records from another install": reads the records buckets and rebuilds environments (records-rebuild-worker.ts).
    await runRecordsRebuildWorker(pool, boss, recordsRebuildOptions({ useFake, stateLocation, legacyBucket: legacyStateBucket,
      storeFor: bucket => new GcsStructuralArtifactStore(bucket, refresh => getUserAccessToken({ forceRefresh: refresh })) }));

    const stop = new AbortController();
    const failureLog = (failure: string, recovered: string) =>
      repeatedFailureLog({ failure, recovered, connectionString, log: console.error });
    const discoveryFailures = failureLog(
      'Scheduled discovery could not reconcile jobs or enqueue a scan', 'Scheduled discovery works again');
    const branchPollFailures = failureLog(
      'GitHub branch polling could not read or update its schedule', 'GitHub branch polling works again');
    const imageMarkFailures = failureLog(
      'Image cleanup could not list the image repositories to check', 'Image cleanup can list the image repositories again');
    const discoveryScheduler = (async () => {
      while (!stop.signal.aborted) {
        try {
          await runDiscoverySchedulerTick(pool, boss, stop.signal);
          discoveryFailures.succeeded();
        } catch (error) {
          if (!stop.signal.aborted) discoveryFailures.failed(error);
        }
        await delay(30_000, undefined, { signal: stop.signal }).catch(error => {
          if (!stop.signal.aborted) throw error;
        });
      }
    })();
    const branchPoller = githubApp && (async () => {
      const git = new GitHubProviderAdapter('', undefined, githubApp);
      while (!stop.signal.aborted) {
        try {
          await pollGitHubBranches(pool, boss, git, stop.signal);
          branchPollFailures.succeeded();
        } catch (error) {
          if (!stop.signal.aborted) branchPollFailures.failed(error);
        }
        await delay(30_000, undefined, { signal: stop.signal }).catch(error => {
          if (!stop.signal.aborted) throw error;
        });
      }
    })();
    // Image cleanup: the marks of every repository with Soldeck's rules are checked again every hour,
    // so that an image a revision made outside Soldeck uses loses its mark soon (docs/services.md).
    const imageMarkCheck = !useFake && (async () => {
      while (!stop.signal.aborted) {
        await delay(IMAGE_MARK_CHECK_INTERVAL_MS, undefined, { signal: stop.signal }).catch(error => {
          if (!stop.signal.aborted) throw error;
        });
        if (stop.signal.aborted) break;
        try {
          if (!(await backgroundWorkAllowed(boss))) continue;
          const repositories = await imageRepositoriesToCheck(pool, await backgroundHiddenTargets(boss));
          const lines = await checkImageMarks(tokenProvider, repositories,
            (projectId, region, run) => withImageRepositoryLock(pool, projectId, region, run), stop.signal,
            (projectId, region) => imageCleanupReferences(pool, projectId, region));
          for (const line of lines) console.log(line);
          imageMarkFailures.succeeded();
        } catch (error) {
          if (!stop.signal.aborted) imageMarkFailures.failed(error);
        }
      }
    })();
    // The records copy of each environment in its state bucket (records-copy-writer.ts, docs/adr/0016).
    const fakeRecordsBuckets = new Map<string, InMemoryStructuralArtifactStore>();
    const recordsCopyWriter = runRecordsCopyWriter({
      pool, signal: stop.signal, mayRun: mayPull, hiddenCloudTargetIds: () => backgroundHiddenTargets(boss),
      failures: failureLog('The records copy could not be saved', 'The records copy is saved again'),
      storeFor: useFake
        ? bucket => fakeRecordsBuckets.get(bucket) ?? fakeRecordsBuckets.set(bucket, new InMemoryStructuralArtifactStore()).get(bucket)!
        : bucket => new GcsStructuralArtifactStore(bucket, refresh => getUserAccessToken({ forceRefresh: refresh })),
    });
    const webhookStore = deployments(pool, boss, {
      actor: 'github-webhook',
      organizationId: DEFAULT_ORGANIZATION_ID,
    });
    const webhookConsumer = webhookSubscription && consumeGitHubWebhookSubscription(
      webhookSubscription,
      (headers, rawBody, git, receivedAt) => webhookStore.handleGitWebhook(headers, rawBody, git, { durable: true, receivedAt }),
      stop.signal,
      undefined,
      { mayPull },
    );
    const appWebhookConsumer = appWebhookSubscription && consumeGitHubWebhookSubscription(
      appWebhookSubscription,
      (headers, rawBody, git, receivedAt) => dispatchGitHubAppWebhook(pool, boss, headers, rawBody, git, receivedAt),
      stop.signal,
      githubApp,
      { mayPull },
    );
    let stopHeartbeat: Awaited<ReturnType<typeof startHeartbeat>> | undefined;
    try {
      if (!shutdown.signal.aborted) stopHeartbeat = await startHeartbeat(connectionString, true);
      if (!shutdown.signal.aborted) {
        console.log('Soldeck worker listening (verification + discovery + structural + audit/teardown + deployments + operations)');
        await new Promise<void>(resolve => shutdown.signal.addEventListener('abort', () => resolve(), { once: true }));
      }
    } finally {
      try {
        await stopHeartbeat?.();
      } finally {
        stop.abort();
        await Promise.all([webhookConsumer, appWebhookConsumer, branchPoller, discoveryScheduler, imageMarkCheck, recordsCopyWriter]);
      }
    }
  } finally {
    await boss.stop({ close: true });
  }
} finally {
  shutdown.abort();
  await dailyBackups?.catch(() => undefined);
  process.removeListener('SIGINT', requestShutdown);
  process.removeListener('SIGTERM', requestShutdown);
  await pool.end();
}
