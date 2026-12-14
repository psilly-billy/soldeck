'use client';

import { useEffect, useRef, useState } from 'react';
import { GITHUB_CONNECTION_REQUIRED_MESSAGE, type GitHubConnectionOwner } from '@soldeck/core';
import type { GitHubRepository } from '@soldeck/core/github-app';
import { maskGitHubRepository, maskValue, useSensitivePreferences } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, fetchJson } from '@/lib/api';
import { GitHubAppNotSetUp } from './github-app-not-set-up';

const endpoint = '/api/github/app';

const setupMessages: Record<string, string> = {
  connected: 'GitHub account connected. Choose a repository and branch below.',
  requested: 'GitHub received the installation request. After a GitHub organization owner approves it, return here to connect the account.',
  cancelled: 'GitHub authorization was cancelled. Connect the account again to retry.',
  denied: 'GitHub could not verify access. Sign in as the installation account owner or organization owner and try again.',
  'already-connected': 'This GitHub App installation is already connected.',
  failed: 'Could not connect the GitHub App. Try connecting the account again.',
};

export function githubSetupMessage(status?: string) {
  return status && Object.hasOwn(setupMessages, status) ? setupMessages[status] : undefined;
}

/**
 * Why the signed-in Google account cannot change a Git source, or null when it can: the source
 * uses a GitHub connection this account did not make. The server refuses with the same sentence.
 */
export function githubConnectionReason(connection: GitHubConnectionOwner | null | undefined): string | null {
  return connection === 'other' ? GITHUB_CONNECTION_REQUIRED_MESSAGE : null;
}

/**
 * The notice shown next to a Git source whose GitHub connection the signed-in Google account did
 * not make, with the way out: connecting GitHub with this account. Renders nothing otherwise.
 */
export function GitHubConnectionNotice({ connection, canConnect, className, ...scope }: GitHubScope & {
  connection: GitHubConnectionOwner | null | undefined;
  /** False when GitHub App setup is not configured on this install: the notice comes without the link. */
  canConnect?: boolean;
  className?: string;
}) {
  const reason = githubConnectionReason(connection);
  if (!reason) return null;
  const { name, value } = scopeField(scope);
  return (
    <InlineAlert tone="warning" title="GitHub connection of another Google account" className={className}>
      <p data-testid="github-connection-notice">{reason}</p>
      {canConnect && <a className={buttonVariants({ size: 'sm', variant: 'outline', className: 'mt-2 w-fit' })}
        href={`${endpoint}/start?${name}=${encodeURIComponent(value)}`} target="_blank" rel="noopener noreferrer">
        Connect GitHub<span className="sr-only"> (opens in a new tab)</span>
      </a>}
    </InlineAlert>
  );
}

export type GitHubSelection = {
  installationId: string;
  repositoryId: string;
  repository: string;
  branch: string;
};

type GitHubScope = { resourceId: string; environmentId?: never } | { environmentId: string; resourceId?: never };

function scopeField({ resourceId, environmentId }: GitHubScope) {
  return resourceId !== undefined ? { name: 'serviceId', value: resourceId } : { name: 'environmentId', value: environmentId };
}

type Page<T> = { items: T[]; nextPage?: number };
type PageState<T> = { url: string; items: T[]; nextPage?: number };

function usePages<T>(url: string) {
  const [data, setData] = useState<PageState<T>>();
  const [request, setRequest] = useState({ page: 1, attempt: 0 });
  const [failure, setFailure] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    setLoading(true);
    setFailure('');
    void fetchJson<Page<T>>(`${url}&page=${request.page}`, { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        setData(previous => ({ url, items: request.page > 1 && previous?.url === url
          ? previous.items.concat(page.items) : page.items, nextPage: page.nextPage }));
      })
      .catch(error => { if (!controller.signal.aborted) setFailure(errorMessage(error, 'Could not load GitHub choices.')); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [url, request]);

  const current = data?.url === url ? data : undefined;
  return {
    items: current?.items ?? [],
    nextPage: current?.nextPage,
    loading,
    failure,
    more: () => { if (current?.nextPage) setRequest({ page: current.nextPage, attempt: 0 }); },
    retry: () => setRequest(value => ({ ...value, attempt: value.attempt + 1 })),
  };
}

function PageControls({ loading, failure, nextPage, more, retry, label }: ReturnType<typeof usePages<unknown>> & { label: string }) {
  if (loading) return <p role="status" className="text-muted-foreground">Loading {label}…</p>;
  if (failure) return <div className="grid gap-2"><InlineAlert>{failure}</InlineAlert>
    <Button type="button" size="sm" variant="outline" onClick={retry}>Retry {label}</Button></div>;
  if (nextPage) return <Button type="button" size="sm" variant="outline" onClick={more}>Load more {label}</Button>;
  return null;
}

type Installation = { id: string; accountLogin: string };

export function GitHubSourcePicker({ selection, onChange, canInstall, ...scope }: GitHubScope & {
  canInstall?: boolean;
  selection: GitHubSelection;
  onChange(selection: GitHubSelection): void;
}) {
  const { hideSensitive } = useSensitivePreferences();
  const { name, value } = scopeField(scope);
  const url = `${endpoint}/picker?${name}=${encodeURIComponent(value)}`;
  const [setupOrigin, setSetupOrigin] = useState<string>();
  const [installations, setInstallations] = useState<Installation[]>();
  const [failure, setFailure] = useState('');
  const [notSetUp, setNotSetUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const openedSetup = useRef(false);
  useEffect(() => {
    function refreshAfterSetup() {
      if (openedSetup.current && document.visibilityState !== 'hidden') {
        openedSetup.current = false;
        setAttempt(value => value + 1);
      }
    }
    window.addEventListener('focus', refreshAfterSetup);
    document.addEventListener('visibilitychange', refreshAfterSetup);
    return () => {
      window.removeEventListener('focus', refreshAfterSetup);
      document.removeEventListener('visibilitychange', refreshAfterSetup);
    };
  }, []);


  useEffect(() => {
    const controller = new AbortController();
    setFailure('');
    void fetchJson<{ available: boolean; setupOrigin?: string; installations: Installation[] }>(url, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setNotSetUp(!data.available);
        if (data.available) {
          setSetupOrigin(data.setupOrigin);
          setInstallations(data.installations);
        }
      })
      .catch(error => { if (!controller.signal.aborted) setFailure(errorMessage(error, 'Could not load GitHub accounts.')); });
    return () => controller.abort();
  }, [url, attempt]);

  // Retrying cannot help here: the GitHub App is set up in .env, outside Soldeck.
  if (notSetUp) return <GitHubAppNotSetUp />;
  if (failure) return <div className="grid gap-2"><InlineAlert>{failure}</InlineAlert>
    <Button type="button" size="sm" variant="outline" onClick={() => setAttempt(value => value + 1)}>Retry GitHub accounts</Button></div>;
  if (!installations) return <p role="status" className="text-muted-foreground">Loading GitHub accounts…</p>;
  const startPath = `${endpoint}/start?${name}=${encodeURIComponent(value)}`;
  const label = installations.length ? 'Connect another GitHub account' : 'Connect a GitHub account';
  const remoteLoopback = setupOrigin && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(setupOrigin).hostname)
    && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  const connect = canInstall && (remoteLoopback ? (
    <details className="text-sm">
      <summary className="w-fit cursor-pointer font-medium">{label}</summary>
      <p className="mt-2">GitHub account setup is configured for the computer running Soldeck. Open Soldeck at <code>{setupOrigin}</code> on that computer to add an account.</p>
      {installations.length > 0 && <p className="mt-1">You can select repositories from your connected account here.</p>}
    </details>
  ) : (
    <a className={buttonVariants({ size: 'sm', variant: 'outline', className: 'w-fit' })}
      href={setupOrigin ? new URL(startPath, setupOrigin).href : startPath} target="_blank" rel="noopener noreferrer" onClick={() => { openedSetup.current = true; }}>
      {label}<span className="sr-only"> (opens in a new tab)</span>
    </a>
  ));
  if (installations.length === 0) return connect || <p className="text-muted-foreground">Connect a GitHub account first.</p>;

  const installationId = selection.installationId || (installations.length === 1 ? installations[0].id : '');
  return (
    <div className="grid gap-3">
      <label className="grid gap-1 font-medium">GitHub account
        <NativeSelect value={installationId} onChange={event => onChange({
          installationId: event.target.value, repositoryId: '', repository: '', branch: '',
        })}>
          {installations.length > 1 && <NativeSelectOption value="">Choose an account</NativeSelectOption>}
          {installations.map(installation => <NativeSelectOption key={installation.id} value={installation.id}>
            {hideSensitive ? maskValue(installation.accountLogin) : installation.accountLogin}
          </NativeSelectOption>)}
        </NativeSelect>
      </label>
      {connect}
      {installations.some(installation => installation.id === installationId) && <RepositoryPicker
        key={installationId} url={`${url}&installationId=${installationId}`} selection={selection}
        onChange={next => onChange({ ...next, installationId })} />}
    </div>
  );
}

function RepositoryPicker({ url, selection, onChange }: {
  url: string;
  selection: GitHubSelection;
  onChange(selection: GitHubSelection): void;
}) {
  const { hideSensitive } = useSensitivePreferences();
  const repositories = usePages<GitHubRepository>(url);
  const selectedOnPage = repositories.items.some(repository => repository.id === selection.repositoryId);
  const options = Array.from(new Map(repositories.items.map(repository => [repository.id, repository])).values());
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid content-start gap-2">
        <label className="grid gap-1 font-medium">GitHub repository
          <NativeSelect required value={selection.repositoryId} onChange={event => {
            const repository = options.find(item => item.id === event.target.value);
            onChange({ ...selection, repositoryId: repository?.id ?? '', repository: repository?.name ?? '',
              branch: repository?.defaultBranch ?? '' });
          }}>
            <NativeSelectOption value="">Choose a repository</NativeSelectOption>
            {selection.repositoryId && !selectedOnPage && (
              <NativeSelectOption value={selection.repositoryId}>
                {hideSensitive ? maskGitHubRepository(selection.repository) : selection.repository}
              </NativeSelectOption>
            )}
            {options.map(repository => <NativeSelectOption key={repository.id} value={repository.id}>
              {hideSensitive ? maskGitHubRepository(repository.name) : repository.name}{repository.private ? ' (private)' : ''}
            </NativeSelectOption>)}
          </NativeSelect>
        </label>
        <PageControls {...repositories} label="repositories" />
        {!repositories.loading && !repositories.failure && !repositories.nextPage && options.length === 0 && (
          <p className="text-muted-foreground">No repositories are available to this installation. Check the repository selection in GitHub.</p>
        )}
      </div>
      {selection.repositoryId && <BranchPicker key={selection.repositoryId}
        url={`${url}&repositoryId=${selection.repositoryId}&repository=${encodeURIComponent(selection.repository)}`}
        branch={selection.branch} onChange={branch => onChange({ ...selection, branch })} />}
    </div>
  );
}

function BranchPicker({ url, branch, onChange }: { url: string; branch: string; onChange(branch: string): void }) {
  const branches = usePages<string>(url);
  return (
    <div className="grid content-start gap-2">
      <label className="grid gap-1 font-medium">Branch
        <NativeSelect required value={branch} onChange={event => onChange(event.target.value)}>
          <NativeSelectOption value="">Choose a branch</NativeSelectOption>
          {branch && !branches.items.includes(branch) && <NativeSelectOption value={branch}>{branch}</NativeSelectOption>}
          {[...new Set(branches.items)].map(name => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
        </NativeSelect>
      </label>
      <PageControls {...branches} label="branches" />
      {!branches.loading && !branches.failure && branches.items.length === 0 && <p className="text-muted-foreground">This repository has no branches.</p>}
    </div>
  );
}
