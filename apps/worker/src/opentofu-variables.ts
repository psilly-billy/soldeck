// The OpenTofu variables of an environment, built from its planned resources.
import {
  alertThreshold, cdnVariable, databasePort, databaseVersion, engineOfDatabaseVersion, iamServiceAccountUserName, storedSecretVariables,
  type OpenTofuEnvironment, type PlannedResource, type ServiceFirewall,
} from '@soldeck/core';
import { keptEnvVariables } from './service-env';
import { keptDatabaseFlagVariables, keptJobEnvVariables, keptLifecycleRuleVariables } from './outside-settings';
import { type RuntimeSqlBinding, workloadRuntimeServiceAccountEmail } from '@soldeck/gcp/runtime-iam-reconciler';
import type { Target } from './opentofu-runner-base';

export function preserveDatabaseDiskGrowth(
  resources: readonly PlannedResource[],
  sizes: ReadonlyMap<string, number>,
  replicaSizes?: ReadonlyMap<string, number>,
): PlannedResource[] {
  return resources.map(resource => {
    if (resource.resourceType !== 'database') return resource;
    const live = sizes.get(resource.id);
    const requested = Number(resource.spec.storageGb);
    const effectiveSize = live === undefined ? requested : Math.max(requested, live);
    const autoresize = resource.spec.diskAutoresize !== false;
    const limit = autoresize ? Number(resource.spec.diskAutoresizeLimitGb ?? 0) : 0;
    if (autoresize && limit > 0 && limit < effectiveSize) {
      if (live !== undefined && limit < live) {
        throw new Error(`Storage auto-increase limit for "${resource.spec.name}" must be at least its current ${live} GB disk size.`);
      }
      throw new Error(`Storage auto-increase limit for "${resource.spec.name}" must be at least the requested ${requested} GB disk size.`);
    }

    let replicaChanged = false;
    const updatedReplicas = Array.isArray(resource.spec.readReplicas) && resource.spec.readReplicas.length > 0
      ? resource.spec.readReplicas.map(replica => {
          const replicaKey = `${resource.id}/${replica.name}`;
          const liveReplica = replicaSizes?.get(replicaKey) ?? sizes.get(replicaKey);
          const requestedReplica = Number(replica.storageGb);
          const effectiveReplicaSize = Math.max(requestedReplica, liveReplica ?? 0, effectiveSize);
          if (effectiveReplicaSize !== requestedReplica) {
            replicaChanged = true;
            return { ...replica, storageGb: effectiveReplicaSize };
          }
          return replica;
        })
      : undefined;

    if (live === undefined && autoresize && !replicaChanged) return resource;
    return {
      ...resource,
      spec: {
        ...resource.spec,
        storageGb: effectiveSize,
        ...(!autoresize ? { diskAutoresizeLimitGb: 0 } : {}),
        ...(updatedReplicas ? { readReplicas: updatedReplicas } : {}),
      },
    };
  });
}

/** A service's firewall as the module's `firewall` takes it: rules in order, each with its addresses or countries. */
function firewallVariable(firewall: ServiceFirewall) {
  return {
    rules: firewall.rules.map(rule => (rule.match === 'ip'
      ? { action: rule.action, match: 'ip', ranges: [...rule.ranges] }
      : { action: rule.action, match: 'country', countries: [...rule.countries] })),
    otherwise: firewall.otherwise,
    ...(firewall.rateLimit === undefined ? {} : { rate_limit: firewall.rateLimit }),
  };
}

function externalWorkloadVariables(target: Target, resource: Extract<PlannedResource, { resourceType: 'service' | 'job' }>) {
  const ids = resource.spec.externalDatabaseIds ?? [];
  if (!ids.length) return {};
  const email = workloadRuntimeServiceAccountEmail(target.organizationId, target.environmentId,
    resource.resourceType, resource.id, target.projectId);
  const sockets = new Set<string>();
  let privateTcp = false;
  const metadata = Object.fromEntries([...ids].sort().map(id => {
    const binding = target.externalDatabaseBindings?.find(candidate => candidate.id === id);
    if (!binding) throw new Error(`External database ${id} was not resolved.`);
    if (binding.connectionMode === 'cloudsql_socket') sockets.add(binding.connectionName);
    else privateTcp = true;
    // A binding that does not name its version is PostgreSQL.
    const engine = engineOfDatabaseVersion(binding.databaseVersion) ?? 'postgres';
    return [id, {
      connectionName: binding.connectionName, connectionMode: binding.connectionMode,
      ...(binding.connectionMode === 'cloudsql_socket'
        ? { socketPath: '/cloudsql/' + binding.connectionName } : { privateHost: binding.privateIp }),
      port: databasePort(engine), ...(binding.iamAuthEnabled ? { iamUsername: iamServiceAccountUserName(email, engine) } : {}),
      // Only MySQL is marked, so the variable a PostgreSQL binding gives its workload is unchanged.
      ...(engine === 'mysql' ? { engine } : {}),
    }];
  }));
  return { external_database_json: JSON.stringify(metadata), cloud_sql_instances: [...sockets].sort(), external_private_tcp: privateTcp };
}

export function computeDesiredRuntimeSqlBindings(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): RuntimeSqlBinding[] {
  return resources.flatMap((workload): RuntimeSqlBinding[] => {
    if (workload.resourceType !== 'service' && workload.resourceType !== 'job') return [];
    const managed = resources.filter(resource => resource.resourceType === 'database' &&
      resource.spec.boundWorkloads.includes(workload.spec.name));
    const external = (environment.externalDatabaseBindings ?? []).filter(binding => workload.spec.externalDatabaseIds?.includes(binding.id));
    if (!managed.length && !external.length) return [];
    const member = 'serviceAccount:' + workloadRuntimeServiceAccountEmail(environment.organizationId, environment.environmentId,
      workload.resourceType, workload.id, environment.projectId);
    const bindings: RuntimeSqlBinding[] = [{ role: 'roles/cloudsql.client', member }];
    if (managed.some(resource => resource.resourceType === 'database' && resource.spec.iamAuthEnabled) ||
        external.some(binding => binding.iamAuthEnabled)) bindings.push({ role: 'roles/cloudsql.instanceUser', member });
    return bindings;
  });
}

/** The address of the environment's private network in OpenTofu's state (infra/opentofu/serverless-core/main.tf). */
export const PRIVATE_NETWORK_ADDRESS = 'google_compute_network.private[0]';

/**
 * Whether the environment's stored state already holds its private network: the module then keeps
 * the network and its subnet (`keep_private_network`), so a change that detaches the last workload
 * never also deletes the subnet Cloud Run still holds an address in.
 */
export function privateNetworkInState(stored: ReadonlyMap<string, unknown>): boolean {
  return stored.has(PRIVATE_NETWORK_ADDRESS);
}

/**
 * `buildOpenTofuVariables` for every plan of one change, given the stored state read before them.
 * `keepsNetwork` says the variables written before that read (which leave `keep_private_network`
 * out) must be written again.
 */
export function variablesWithState(target: Target, stored: ReadonlyMap<string, unknown>) {
  const keepPrivateNetwork = privateNetworkInState(stored);
  return Object.assign((resources: readonly PlannedResource[]) => buildOpenTofuVariables(target, resources, { keepPrivateNetwork }),
    { keepsNetwork: keepPrivateNetwork });
}

export function buildOpenTofuVariables(target: Target, resources: readonly PlannedResource[],
  options: { keepPrivateNetwork?: boolean } = {}) {
  const services: Record<string, unknown> = Object.create(null);
  const jobs: Record<string, unknown> = Object.create(null);
  const databases: Record<string, unknown> = Object.create(null);
  const secrets: Record<string, unknown> = Object.create(null);
  const buckets: Record<string, unknown> = Object.create(null);
  const topics: Record<string, unknown> = Object.create(null);
  const alerts: Record<string, unknown> = Object.create(null);
  for (const { id, resourceType, spec } of resources) {
    switch (resourceType) {
      case 'service':
        services[id] = {
          ...externalWorkloadVariables(target, { id, resourceType, spec }),
          name: spec.name, port: spec.port, cpu: spec.cpuPreset, memory: spec.memoryPreset,
          ...(spec.maxConcurrency === undefined ? {} : { max_concurrency: spec.maxConcurrency }),
          ...(spec.requestTimeoutSeconds === undefined ? {} : { request_timeout: `${spec.requestTimeoutSeconds}s` }),
          min_instances: spec.minInstances, max_instances: spec.maxInstances, ingress: spec.ingress,
          // Public: OpenTofu grants allUsers the invoker role; false removes only that grant.
          allow_unauthenticated: spec.allowUnauthenticated === true,
          // Left out when empty, so a Service without variables plans exactly as before.
          ...(spec.env?.length ? { env: spec.env.map(({ name, value }) => ({ name, value })) } : {}),
          ...(keptEnvVariables(spec).length ? { kept_env: keptEnvVariables(spec) } : {}),
          // Services that may call this one (each gets the invoker role on it). Left out when none.
          ...(spec.invokers?.length ? { invokers: [...spec.invokers] } : {}),
          // Variables that get the service's own address. Left out when none.
          ...(spec.ownUrlEnv?.length ? { own_url_env: [...spec.ownUrlEnv] } : {}),
          // CPU between requests too. Left out when off, so every other Service plans exactly as before.
          ...(spec.cpuAlwaysAllocated === true ? { cpu_always_allocated: true } : {}),
          // Domains on the environment's load balancer, and the Cloud DNS zone their records go in.
          // Left out when none, so a Service without a domain plans exactly as before.
          ...(spec.domains?.length ? { domains: [...spec.domains] } : {}),
          ...(spec.domains?.length && spec.dnsZone ? { dns_zone: spec.dnsZone } : {}),
          // Only the load balancer reaches it. Left out when off, so every other Service plans exactly as before.
          ...(spec.domains?.length && spec.domainsOnly === true ? { domains_only: true } : {}),
          // Its Cloud Armor policy (firewall.tf). Left out when none, so a Service without one plans exactly as before.
          ...(spec.domains?.length && spec.firewall ? { firewall: firewallVariable(spec.firewall) } : {}),
          // Caching on its domains (cdn.tf). Left out when off, so a Service without it plans exactly as before.
          ...(spec.domains?.length && spec.cdn ? { cdn: cdnVariable(spec.cdn) } : {}),
        };
        break;
      case 'job':
        jobs[id] = {
          ...externalWorkloadVariables(target, { id, resourceType, spec }),
          name: spec.name, cpu: spec.cpuPreset, memory: spec.memoryPreset,
          command: spec.command, args: spec.args, schedule: spec.schedule,
          // Left out at the default (Etc/UTC), so a Job saved before time zones existed plans exactly as before.
          ...(spec.schedule !== undefined && spec.timeZone ? { time_zone: spec.timeZone } : {}),
          // Every new field is left out at its default, so a Job that never set them plans exactly as before.
          ...(spec.env?.length ? { env: spec.env.map(({ name, value }) => ({ name, value })) } : {}),
          // Variables set outside Soldeck, passed back unchanged (outside-settings.ts). Left out when none.
          ...(keptJobEnvVariables(spec).length ? { kept_env: keptJobEnvVariables(spec) } : {}),
          // Left out (null in OpenTofu) keeps the Cloud Run defaults.
          ...(spec.maxRetries === undefined ? {} : { max_retries: spec.maxRetries }),
          ...(spec.taskTimeoutSeconds === undefined ? {} : { task_timeout: `${spec.taskTimeoutSeconds}s` }),
        };
        break;
      case 'database':
        databases[id] = {
          name: spec.name, database_version: databaseVersion(spec), tier: spec.tierPreset,
          database_flags: spec.databaseFlags,
          // Flags set outside Soldeck, passed back unchanged (outside-settings.ts). Left out when none.
          ...keptDatabaseFlagVariables(spec),
          deletion_protection: target.protectionTier === 'protected' || spec.deletionProtection === true,
          read_replicas: (spec.readReplicas ?? []).map(replica => ({
            name: replica.name,
            region: replica.region ?? null,
            tier: replica.tierPreset,
            storage_gb: replica.storageGb,
            availability_type: replica.availabilityType ?? 'ZONAL',
          })),
          storage_gb: spec.storageGb, bound_workloads: spec.boundWorkloads,
          availability_type: spec.availabilityType, preferred_zone: spec.preferredZone,
          backup_enabled: spec.backupEnabled, backup_start_time: spec.backupStartTime,
          backup_retention_count: spec.backupRetentionCount ?? spec.backupRetention,
          point_in_time_recovery: spec.pointInTimeRecovery,
          disk_autoresize: spec.diskAutoresize,
          disk_autoresize_limit_gb: spec.diskAutoresize === false ? 0 : spec.diskAutoresizeLimitGb,
          iam_auth_enabled: spec.iamAuthEnabled, max_connections: spec.maxConnections,
          log_min_duration_ms: spec.logMinDurationMs, pg_stat_statements: spec.pgStatStatements,
        };
        break;
      case 'secret': {
        const version = typeof spec.version === 'string' && spec.version.trim() ? spec.version.trim() : null;
        // Chosen variable names (workload name to variable name), only for bound workloads and only
        // when there are any, so a Secret that keeps the default names plans exactly as before.
        const variables = storedSecretVariables(spec.name, spec.boundWorkloads, spec.variables);
        secrets[id] = {
          name: spec.name,
          bound_workloads: spec.boundWorkloads,
          has_value: spec.hasValue === true || version !== null,
          ...(version ? { version } : {}),
          ...(variables ? { variables } : {}),
        };
        break;
      }
      case 'bucket':
        buckets[id] = {
          name: spec.name, storage_class: spec.storageClass, bound_workloads: spec.boundWorkloads,
          // Every new field is left out at its default (no labels, enforced, unmanaged versioning, no
          // lifecycle rules), so a Bucket that never set them plans exactly as before.
          ...(spec.labels && Object.keys(spec.labels).length ? { labels: { ...spec.labels } } : {}),
          ...(spec.publicAccessPrevention === 'inherited' ? { public_access_prevention: 'inherited' } : {}),
          ...(spec.versioning === undefined ? {} : { versioning: spec.versioning }),
          ...(spec.lifecycle?.deleteAfterDays === undefined ? {} : { lifecycle_delete_after_days: spec.lifecycle.deleteAfterDays }),
          ...(spec.lifecycle?.noncurrentVersionsToKeep === undefined ? {}
            : { lifecycle_noncurrent_versions_to_keep: spec.lifecycle.noncurrentVersionsToKeep }),
          // Lifecycle rules added outside Soldeck, passed back unchanged (outside-settings.ts). Left out when none.
          ...keptLifecycleRuleVariables(spec),
        };
        break;
      case 'topic':
        // Workloads by name, as Soldeck stores them; the module makes nothing for a name that is not a
        // service or job of this environment (pubsub.tf). A push path left out is `/`.
        topics[id] = {
          name: spec.name,
          ...(spec.publishers?.length ? { publishers: [...spec.publishers] } : {}),
          ...(spec.push?.length ? { push: spec.push.map(target => ({ service: target.service, ...(target.path ? { path: target.path } : {}) })) } : {}),
          ...(spec.pullers?.length ? { pullers: [...spec.pullers] } : {}),
        };
        break;
      case 'alert': {
        // The target by name, as Soldeck stores it; the module makes nothing for a name that is not a
        // resource of this environment of that kind (monitoring.tf). The threshold the alert uses is
        // sent, the condition's default included, so the module holds no defaults of its own.
        const threshold = alertThreshold(spec);
        alerts[id] = {
          name: spec.name, target_type: spec.target.type, target_name: spec.target.name, condition: spec.condition,
          ...(threshold === null ? {} : { threshold }),
          ...(spec.path ? { path: spec.path } : {}),
          emails: [...spec.emails],
        };
        break;
      }
    }
  }

  return {
    project_id: target.projectId,
    region: target.region,
    organization_id: target.organizationId,
    environment_id: target.environmentId,
    // Labels new and updated resources `soldeck-install=<id>`; left out, the module omits the label.
    ...(target.installId ? { install_id: target.installId } : {}),
    ...(target.protectionTier === 'protected' ? { database_deletion_protection: true } : {}),
    // Left out when the environment has no private network, so it plans exactly as before.
    ...(options.keepPrivateNetwork ? { keep_private_network: true } : {}),
    services, jobs, databases, secrets, buckets,
    // Left out when there are none, so an environment without topics plans exactly as before.
    ...(Object.keys(topics).length ? { topics } : {}),
    // Likewise for alerts. The names of the environment and its application are only for their text.
    ...(Object.keys(alerts).length ? {
      alerts,
      ...(target.environmentLabel ? { environment_label: { ...target.environmentLabel } } : {}),
    } : {}),
  };
}
