import {
  parseCandidateHealthPath, type CandidateHealthResult, type CandidateHealthTarget,
} from '../../core/src/candidate-health';
import { GcpApiError, GcpReadUnavailableError } from './gcp-api-error';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';

type TrafficTarget = { tag?: string; revision?: string; percent?: number; uri?: string };
interface CloudRunService {
  name?: string;
  uri?: string;
  urls?: string[];
  etag?: string;
  ingress?: string;
  reconciling?: boolean;
  traffic?: TrafficTarget[];
  trafficStatuses?: TrafficTarget[];
}

function cloudRunUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app\/?$/.test(value) || url.pathname !== '/') return null;
    return url;
  } catch {
    return null;
  }
}

function verifiedEndpoint(service: CloudRunService, target: CandidateHealthTarget) {
  const desired = service.traffic?.filter(allocation => allocation.tag === target.tag);
  const effective = service.trafficStatuses?.filter(allocation => allocation.tag === target.tag);
  const isCandidate = (entry: TrafficTarget) =>
    (entry.revision === target.revision || entry.revision === service.name + '/revisions/' + target.revision) &&
    (entry.percent ?? 0) === 0;
  if (!service.etag || service.reconciling || desired?.length !== 1 || effective?.length !== 1 ||
      !isCandidate(desired[0]) || !isCandidate(effective[0])) return null;
  const endpoint = cloudRunUrl(effective[0].uri);
  const audience = cloudRunUrl(service.uri);
  const baseUrls = [audience, ...(service.urls ?? []).map(cloudRunUrl)];
  if (!audience || !endpoint || !baseUrls.some(base => base && endpoint.hostname === target.tag + '---' + base.hostname)) {
    return null;
  }
  return { endpoint, audience, etag: service.etag, ingress: service.ingress };
}

/** Why a staged revision of a service that does not accept requests from the internet cannot be tested from here. */
export const NOT_FROM_THE_INTERNET = 'This service does not accept requests from the internet at its run.app address '
  + '(it is Internal, or answers only on its domains), so Soldeck cannot test the staged revision from this computer.';

export class GcpCandidateHealthAdapter {
  private readonly tokenProvider: GcpUserTokenProvider;
  constructor(private readonly options: GcpOpsAdapterOptions = {}) {
    this.tokenProvider = new GcpUserTokenProvider(options);
  }

  async check(target: CandidateHealthTarget, requestedPath: unknown): Promise<CandidateHealthResult> {
    const path = parseCandidateHealthPath(requestedPath);
    const result = (status: CandidateHealthResult['status'], detail: string, httpStatus?: number): CandidateHealthResult => ({
      deploymentId: target.deploymentId, revision: target.revision, path, checkedAt: new Date().toISOString(),
      status, detail, ...(httpStatus === undefined ? {} : { httpStatus }),
    });
    const signal = AbortSignal.timeout(12_000);
    const servicePath = ['projects', target.projectId, 'locations', target.region, 'services', target.serviceName];
    const providerUrl = 'https://run.googleapis.com/v2/' + servicePath.map(encodeURIComponent).join('/');
    const read = async () => {
      const service = await this.tokenProvider.requestJson<CloudRunService>(target.projectId, providerUrl, { signal, redirect: 'error' });
      // GCP may return the project number in the resource name. The request URL binds the target project.
      if (!service.name || !service.name.match(/^projects\/[^/]+\/locations\/[^/]+\/services\/[^/]+$/) ||
          (!service.name.startsWith('projects/' + target.projectId + '/') && !/^projects\/\d+\//.test(service.name)) ||
          !service.name.endsWith('/locations/' + target.region + '/services/' + target.serviceName)) return null;
      return verifiedEndpoint(service, target);
    };
    try {
      const verified = await read();
      if (!verified) return result('unavailable', 'Cloud Run has no verified zero-percent testing URL for this revision.');
      // An Internal service, or one that answers only on its domains, refuses requests from the
      // internet at its run.app address, so a request from this computer could only come back 404.
      if (verified.ingress && verified.ingress !== 'INGRESS_TRAFFIC_ALL') return result('unavailable', NOT_FROM_THE_INTERNET);
      const token = await this.tokenProvider.getRunIdentityToken(target.projectId, verified.audience.origin, signal);
      const response = await (this.options.fetchImpl ?? globalThis.fetch)(verified.endpoint.origin + path, {
        method: 'GET', redirect: 'manual', signal,
        headers: { 'X-Serverless-Authorization': 'Bearer ' + token },
      });
      void response.body?.cancel().catch(() => undefined);
      const after = await read();
      if (!after || after.etag !== verified.etag || after.endpoint.origin !== verified.endpoint.origin) {
        return result('unavailable', 'The Cloud Run routing changed during the check.');
      }
      if (response.ok) return result('healthy', 'The verified testing endpoint returned a successful response.', response.status);
      if (response.status === 401 || response.status === 403) {
        return result('denied', 'The testing request was denied. Cloud Run IAM or the application may require additional access.', response.status);
      }
      if (response.status === 404) {
        return result('unavailable', 'The path was unavailable. Check the application path and Cloud Run ingress.', response.status);
      }
      return result('unhealthy', 'The verified testing endpoint returned an unsuccessful response.', response.status);
    } catch (error) {
      if ((error instanceof GcpApiError || error instanceof GcpCredentialsError) &&
          (error.status === 401 || error.status === 403)) {
        return result('denied', 'Soldeck was denied access to verify or invoke this Cloud Run Service.');
      }
      // The Service could not be read (429 or 5xx after its retries): say what and what to do.
      if (error instanceof GcpReadUnavailableError) return result('unavailable', error.message);
      return result('unavailable', 'Soldeck could not verify a response from the candidate testing endpoint.');
    }
  }
}
