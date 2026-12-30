/**
 * Removing an environment's private service connection after its last database is deleted.
 *
 * A database gets a private address through a "private service connection": a VPC peering named
 * `servicenetworking-googleapis-com` between the environment's own network and Google's services
 * network. When the last database of an environment goes, that connection and its address range go
 * too; the network and its subnet stay until the environment is torn down (keep_private_network in
 * infra/opentofu/serverless-core), because workloads may still hold addresses in the subnet.
 *
 * Found live: for some time after a Cloud SQL instance is deleted (hours, sometimes days), Google's
 * Service Networking API refuses to delete the connection ("Failed to delete connection; Producer
 * services (e.g. CloudSQL, Cloud Memstore, etc.) are still using this connection"), which is the call
 * the Google provider makes. Every teardown and every application delete that included a database
 * therefore stopped half way, with the network left behind. Removing the peering on our side of it
 * (Compute Engine `networks.removePeering`) is accepted at once and has the same end result. The
 * re-plan that follows refreshes, finds the connection gone, and deletes the range (and, in a
 * teardown, the network).
 *
 * This runs only for a network whose connection the approved change deletes, as the signed-in
 * account (`compute.networks.removePeering`). It is best effort: when Google refuses it, the change
 * goes on and OpenTofu reports whatever is still in the way.
 */
import type { CloudSqlHttp } from './cloud-sql-instance-deletion';
import { CloudSqlHttpError } from './cloud-sql-instance-deletion';
import { sleepWithSignal } from './structural-transient-retry';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';

const CONNECTION = 'google_service_networking_connection';
const API = 'https://compute.googleapis.com/compute/v1/projects/';

/** The name Google gives the peering of a private service connection. */
export const SERVICE_NETWORKING_PEERING = 'servicenetworking-googleapis-com';

/** `projects/p/global/networks/name`, a full URL, or a bare name: the network's name. */
function networkName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.split('/').pop() ?? '';
  return /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/.test(name) ? name : null;
}

const unique = (names: (string | null)[]) => [...new Set(names.filter((name): name is string => Boolean(name)))];

/** Networks whose private service connection the plan deletes. */
export function plannedConnectionDeletions(plan: TofuPlanView): string[] {
  return unique((plan.resource_changes ?? []).map(change =>
    change.mode === 'managed' && change.type === CONNECTION && change.change.actions.join(',') === 'delete' && !change.deposed
      ? networkName(change.change.before?.network) : null));
}

/** Networks that have a private service connection in the state (a whole environment is being destroyed). */
export function stateConnectionNetworks(state: {
  values?: { root_module?: { resources?: { mode: string; type: string; values?: Record<string, unknown> }[] } };
}): string[] {
  return unique((state.values?.root_module?.resources ?? []).map(resource =>
    resource.mode === 'managed' && resource.type === CONNECTION ? networkName(resource.values?.network) : null));
}

export interface RemoveServiceNetworkingPeeringsInput {
  projectId: string;
  /** Network names, from `plannedConnectionDeletions` or `stateConnectionNetworks`. */
  networks: readonly string[];
  http: CloudSqlHttp;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

interface ComputeNetwork { peerings?: { name?: string }[] }
interface ComputeOperation { name?: string; status?: string; error?: { errors?: { message?: string; code?: string }[] } }

const status = (error: unknown) => error instanceof CloudSqlHttpError ? error.status : null;

/**
 * Removes the private service connection's peering from each network that still has it. Returns
 * one log line per network it changed. Never throws for a refusal by Google: the line says what
 * Google answered and the caller goes on. Only an aborted signal is passed on.
 */
export async function removeServiceNetworkingPeerings(input: RemoveServiceNetworkingPeeringsInput): Promise<string[]> {
  const logs: string[] = [];
  const sleep = input.sleep ?? sleepWithSignal;
  for (const network of input.networks) {
    input.signal?.throwIfAborted();
    const url = `${API}${encodeURIComponent(input.projectId)}/global/networks/${encodeURIComponent(network)}`;
    try {
      const found = await input.http.json<ComputeNetwork | undefined>(url, { signal: input.signal });
      if (!found?.peerings?.some(peering => peering.name === SERVICE_NETWORKING_PEERING)) continue;
      let operation = await input.http.json<ComputeOperation | undefined>(`${url}/removePeering`,
        { method: 'POST', body: { name: SERVICE_NETWORKING_PEERING }, signal: input.signal }) ?? {};
      const deadline = Date.now() + (input.timeoutMs ?? 5 * 60_000);
      while (operation.status !== 'DONE' && operation.name && Date.now() < deadline) {
        await sleep(input.pollIntervalMs ?? 3_000, input.signal);
        operation = await input.http.json<ComputeOperation | undefined>(
          `${API}${encodeURIComponent(input.projectId)}/global/operations/${encodeURIComponent(operation.name)}`,
          { signal: input.signal }) ?? {};
      }
      const failed = (operation.error?.errors ?? []).map(error => error.message || error.code).filter(Boolean).join('; ');
      logs.push(failed
        ? `Google did not remove the private service connection of the network ${network}. Google said: ${failed}`
        : `Removed the private service connection of the network ${network}.`);
    } catch (error) {
      input.signal?.throwIfAborted();
      // The network is already gone, or the peering went between the read and the call.
      if (status(error) === 404) continue;
      logs.push(`Google did not remove the private service connection of the network ${network}. Google said: ${
        error instanceof Error && error.message ? error.message : 'unknown error'}`);
    }
  }
  return logs;
}
