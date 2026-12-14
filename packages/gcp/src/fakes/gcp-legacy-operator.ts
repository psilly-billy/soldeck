// Google's answers about the retired operator account for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import { GcpApiError } from '../gcp-api-error';
import { type Tokens, CRM, IAM, STORAGE } from '../gcp-legacy-operator';

/**
 * The fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`): Google's answers for a project that never had
 * the old account, as for a project connected after the account was retired. Modelled on what Google
 * answers there: IAM `GET`/`DELETE` of the service account is 404 NOT_FOUND "Unknown service
 * account"; the project's `getIamPolicy` is a version 1 policy with an etag whose bindings do not
 * name the account; a state bucket that was never made is 404 "The specified bucket does not exist.".
 * It never writes; any other request is an error, so a new call cannot reach this fake unnoticed.
 */
export class FakeLegacyOperatorTokens implements Tokens {
  constructor(private readonly owner = 'user:you@example.com') {}

  async requestJson<T>(projectId: string | null, url: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? 'GET').toUpperCase();
    const project = encodeURIComponent(projectId ?? '');
    const accounts = `${IAM}/projects/${project}/serviceAccounts/`;
    if (url.startsWith(accounts) && !url.slice(accounts.length).includes(':') && (method === 'GET' || method === 'DELETE')) {
      throw new GcpApiError('Unknown service account', 404, url);
    }
    if (url === `${CRM}/projects/${project}:getIamPolicy` && method === 'POST') {
      return { version: 1, etag: 'BwYfakeEtag=', bindings: [{ role: 'roles/owner', members: [this.owner] }] } as T;
    }
    if (url.startsWith(`${STORAGE}/b/`) && url.includes('/iam') && method === 'GET') {
      throw new GcpApiError('The specified bucket does not exist.', 404, url);
    }
    throw new Error(`The fake cloud has no answer for ${method} ${url}.`);
  }
}
