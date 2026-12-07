import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isGitHubId, parseCommitSha, type DeploymentSourceConfig } from './deployments';

export class GitHubAppError extends Error {
  constructor(message: string, readonly status = 502, readonly upstreamStatus?: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

export interface GitHubRepository {
  id: string;
  name: string;
  private: boolean;
  defaultBranch: string;
}

type GitHubInstallation = {
  id: number;
  account: { id: number; login: string; type: string } | null;
  suspended_at: string | null;
};
type GitHubRepo = { id: number; full_name: string; private: boolean; default_branch: string };
type GitHubBranch = { name: string; commit: { sha: string } };
type Page<T> = { items: T[]; nextPage?: number };

export class GitHubAppClient {
  private readonly key: KeyObject;

  constructor(readonly clientId: string, privateKey: string, private readonly request = fetch) {
    try {
      this.key = createPrivateKey(privateKey.replace(/\\n/g, '\n'));
    } catch {
      throw new GitHubAppError('GitHub App private key is invalid.', 503);
    }
    if (this.key.asymmetricKeyType !== 'rsa') throw new GitHubAppError('GitHub App requires an RSA private key.', 503);
  }

  private jwt() {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: this.clientId, iat: now - 60, exp: now + 480 })).toString('base64url');
    const input = `${header}.${payload}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), this.key).toString('base64url')}`;
  }

  private async fetchJson<T>(url: string, options: RequestInit) {
    let response: Response;
    const timeout = AbortSignal.timeout(15_000);
    try {
      response = await this.request(url, {
        ...options, cache: 'no-store', redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch {
      throw new GitHubAppError('Could not reach GitHub. Try again.');
    }
    if (!response.ok) {
      if (response.status === 429 || (response.status === 403 &&
          (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'))) {
        const retryAfter = response.headers.get('retry-after');
        const reset = response.headers.get('x-ratelimit-reset');
        const retryMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - Date.now();
        const resetMs = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 - Date.now() : 0;
        throw new GitHubAppError('GitHub rate limit reached. Try again later.', 429, response.status,
          Math.max(300_000, Number.isFinite(retryMs) ? retryMs : 0, Math.min(resetMs, 86_400_000)));
      }
      if (response.status === 403 || response.status === 404 || response.status === 422) {
        throw new GitHubAppError('GitHub denied access to the selected installation, repository or branch. Check the app access and try again.', 403, response.status);
      }
      throw new GitHubAppError('GitHub request failed. Check the app configuration and try again.');
    }
    return { body: await response.json() as T, link: response.headers.get('link') };
  }

  private api<T>(path: string, token: string, input?: unknown, signal?: AbortSignal) {
    return this.fetchJson<T>(`https://api.github.com${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28', ...(input ? { 'content-type': 'application/json' } : {}) },
      signal,
      ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}),
    });
  }

  async exchangeCode(code: string, clientSecret: string, redirectUri: string, verifier: string) {
    const { body } = await this.fetchJson<{ access_token?: string }>('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: this.clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: verifier }),
    });
    if (!body.access_token) throw new GitHubAppError('GitHub authorization could not be completed. Start setup again.', 403);
    return body.access_token;
  }

  async verifyInstaller(installationId: string, userToken: string) {
    if (!isGitHubId(installationId)) throw new GitHubAppError('Choose a valid GitHub installation.', 400);
    const [{ body: installation }, { body: viewer }] = await Promise.all([
      this.api<GitHubInstallation>(`/app/installations/${installationId}`, this.jwt()),
      this.api<{ id: number; login: string }>('/user', userToken),
    ]);
    const account = installation.account;
    if (String(installation.id) !== installationId || !account || installation.suspended_at !== null) {
      throw new GitHubAppError('This GitHub App installation is unavailable.', 403);
    }
    let allowed = account.type === 'User' && viewer.id === account.id;
    if (account.type === 'Organization') {
      const { body: membership } = await this.api<{ role: string; state: string; organization: { id: number } }>(
        `/user/memberships/orgs/${encodeURIComponent(account.login)}`, userToken);
      allowed = membership.role === 'admin' && membership.state === 'active' && membership.organization.id === account.id;
    }
    if (!allowed) throw new GitHubAppError('Sign in to GitHub as the installation account owner or organization owner.', 403);

    for (let page = 1; ; page++) {
      const { body, link } = await this.api<{ installations: GitHubInstallation[] }>(
        `/user/installations?per_page=100&page=${page}`, userToken);
      if (body.installations.some(item => item.id === installation.id)) {
        return { id: installationId, accountId: String(account.id), accountLogin: account.login, installer: viewer.login };
      }
      if (!hasNextPage(link)) break;
    }
    throw new GitHubAppError('This installation is unavailable to the signed-in GitHub account.', 403);
  }

  async installationToken(installationId: string, repositoryId?: string, signal?: AbortSignal): Promise<string> {
    if (!isGitHubId(installationId) || (repositoryId !== undefined && !isGitHubId(repositoryId))) {
      throw new GitHubAppError('Choose a valid GitHub installation and repository.', 400);
    }
    const { body } = await this.api<{ token: string }>(`/app/installations/${installationId}/access_tokens`, this.jwt(), {
      permissions: { contents: 'read', metadata: 'read' },
      ...(repositoryId ? { repository_ids: [Number(repositoryId)] } : {}),
    }, signal);
    if (!body.token) throw new GitHubAppError('GitHub did not return an installation token.');
    return body.token;
  }

  async repositories(installationId: string, page: number): Promise<Page<GitHubRepository>> {
    const token = await this.installationToken(installationId);
    const { body, link } = await this.api<{ repositories: GitHubRepo[] }>(`/installation/repositories?per_page=100&page=${page}`, token);
    return { items: body.repositories.map(repo => ({
      id: String(repo.id), name: repo.full_name, private: repo.private, defaultBranch: repo.default_branch,
    })), nextPage: hasNextPage(link) ? page + 1 : undefined };
  }

  async repositoryToken(installationId: string, repositoryId: string, repository: string, signal?: AbortSignal): Promise<string> {
    const token = await this.installationToken(installationId, repositoryId, signal);
    const { body } = await this.api<GitHubRepo>(repositoryPath(repository), token, undefined, signal);
    if (String(body.id) !== repositoryId || body.full_name.toLowerCase() !== repository.toLowerCase()) {
      throw new GitHubAppError('The selected repository moved or changed. Select it again.', 403);
    }
    return token;
  }

  async branches(installationId: string, repositoryId: string, repository: string, page: number): Promise<Page<string>> {
    const token = await this.repositoryToken(installationId, repositoryId, repository);
    const path = repositoryPath(repository);
    const { body, link } = await this.api<GitHubBranch[]>(`${path}/branches?per_page=100&page=${page}`, token);
    return { items: body.map(branch => branch.name), nextPage: hasNextPage(link) ? page + 1 : undefined };
  }

  async branch(installationId: string, repositoryId: string, repository: string, branch: string, signal?: AbortSignal) {
    const token = await this.repositoryToken(installationId, repositoryId, repository, signal);
    return this.readBranch(repository, branch, token, signal);
  }

  private async readBranch(repository: string, branch: string, token: string, signal?: AbortSignal) {
    const { body } = await this.api<GitHubBranch>(`${repositoryPath(repository)}/branches/${encodeURIComponent(branch)}`, token, undefined, signal);
    if (body.name !== branch) throw new GitHubAppError('The selected branch changed. Select it again.', 403);
    return { name: body.name, commitSha: parseCommitSha(body.commit.sha) };
  }

  async deploymentBranch(installationId: string, repositoryId: string, repository: string, branch: string,
    buildStrategy: DeploymentSourceConfig['buildStrategy'] | 'auto') {
    const token = await this.repositoryToken(installationId, repositoryId, repository);
    const { commitSha } = await this.readBranch(repository, branch, token);
    if (buildStrategy !== 'auto') return { commitSha, buildStrategy };
    try {
      const { body } = await this.api<{ type: string } | unknown[]>(`${repositoryPath(repository)}/contents/Dockerfile?ref=${commitSha}`, token);
      return { commitSha, buildStrategy: !Array.isArray(body) && body.type === 'file' ? 'dockerfile' as const : 'buildpacks' as const };
    } catch (error) {
      if (!(error instanceof GitHubAppError) || error.upstreamStatus !== 404) throw error;
      return { commitSha, buildStrategy: 'buildpacks' as const };
    }
  }
}

function hasNextPage(link: string | null) {
  return link?.split(',').some(part => /;\s*rel="next"/.test(part)) ?? false;
}

function repositoryPath(repository: string) {
  return `/repos/${repository.split('/').map(segment => encodeURIComponent(segment)).join('/')}`;
}

export function githubAppClientFromEnv(env: NodeJS.ProcessEnv = process.env): GitHubAppClient | undefined {
  const { clientId, privateKey } = githubAppCredentials(env);
  return clientId && privateKey ? new GitHubAppClient(clientId, privateKey) : undefined;
}

export function githubAppCredentials(env: NodeJS.ProcessEnv = process.env) {
  type FileCredentials = { client_id?: unknown; client_secret?: unknown; slug?: unknown; private_key?: unknown; pem?: unknown };
  let file: FileCredentials = {};
  if (env.SOLDECK_GITHUB_APP_CREDENTIALS_FILE) {
    try {
      file = JSON.parse(readFileSync(env.SOLDECK_GITHUB_APP_CREDENTIALS_FILE, 'utf8').replace(/^\uFEFF/, '')) as FileCredentials;
      if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('Expected an object.');
    } catch {
      throw new GitHubAppError('Could not read the configured GitHub App credentials file.', 503);
    }
  }
  const stringValue = (value: unknown) => typeof value === 'string' ? value.trim() : undefined;
  return {
    clientId: env.SOLDECK_GITHUB_APP_CLIENT_ID?.trim() || stringValue(file.client_id),
    clientSecret: env.SOLDECK_GITHUB_APP_CLIENT_SECRET?.trim() || stringValue(file.client_secret),
    slug: env.SOLDECK_GITHUB_APP_SLUG?.trim() || stringValue(file.slug),
    privateKey: env.SOLDECK_GITHUB_APP_PRIVATE_KEY?.trim() || stringValue(file.private_key) || stringValue(file.pem),
  };
}
