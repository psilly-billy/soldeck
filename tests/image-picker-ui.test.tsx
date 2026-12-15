// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImagePicker } from '../apps/web/src/components/services/image-picker';
import type { ResolvedImage } from '../apps/web/src/lib/image-api';

const DIGEST = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
const AR_DIGEST = `europe-docker.pkg.dev/my-project/app/web@${DIGEST}`;

/**
 * Answers in the shape of Soldeck's image read API. The tag list follows what Docker Hub's
 * `/v2/repositories/<ns>/<name>/tags` reports (`last_updated`, the index digest), passed on by the
 * server as `{ tag, digest, updatedAt }`; errors are the server's `{ error, message }`.
 */
function stubImages(answers: { tags?: () => Response | Promise<Response>; resolve?: () => Response | Promise<Response> }) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('/api/images/tags?')) return answers.tags ? answers.tags() : Response.json({ registry: 'docker-hub', repository: '', tags: [] });
    if (url.startsWith('/api/images/resolve?')) {
      return answers.resolve ? answers.resolve() : Response.json({ error: 'not_found', message: 'No such image.' }, { status: 404 });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const NGINX_TAGS = {
  registry: 'docker-hub', repository: 'docker.io/library/nginx', tags: [
    { tag: '1.26', digest: `sha256:${'1'.repeat(64)}`, updatedAt: '2026-05-01T10:00:00Z' },
    { tag: '1.27', digest: DIGEST, updatedAt: '2026-12-02T23:34:08.287169Z' },
  ],
};

function resolvedNginx(tag: string, platforms = ['linux/amd64', 'linux/arm64']) {
  return Response.json({
    canonical: `docker.io/library/nginx@${DIGEST}`, registry: 'docker-hub', repository: 'docker.io/library/nginx',
    tag, digest: DIGEST, platforms,
  });
}

function Harness({ initial = '', onResolved, region }: {
  initial?: string; onResolved?: (value: ResolvedImage | null) => void; region?: string;
}) {
  const [value, setValue] = useState(initial);
  return <ImagePicker value={value} onChange={setValue} projectId="t-1" region={region} debounceMs={0} onResolved={onResolved} />;
}

function type(value: string) {
  fireEvent.change(screen.getByLabelText('Image to deploy'), { target: { value } });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('image picker', () => {
  it('lists the tags newest first with their date, and picking one shows what will run', async () => {
    const onResolved = vi.fn();
    const calls = stubImages({ tags: () => Response.json(NGINX_TAGS), resolve: () => resolvedNginx('latest') });
    render(<Harness onResolved={onResolved} />);
    type('nginx');
    expect(screen.getByText(/No tag given, so Soldeck uses the tag latest/)).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'Tags, newest first' });
    const rows = within(list).getAllByRole('button');
    expect(rows.map(row => row.textContent)).toEqual(['1.27updated 2026-12-02', '1.26updated 2026-05-01']);
    expect(calls).toContain('/api/images/tags?ref=docker.io%2Flibrary%2Fnginx&projectId=t-1');

    fireEvent.click(rows[0]);
    expect(screen.getByLabelText<HTMLInputElement>('Image to deploy').value).toBe('nginx:1.27');
    expect(await screen.findByText('nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)')).toBeTruthy();
    expect(calls).toContain('/api/images/resolve?ref=nginx%3A1.27&projectId=t-1');
    await waitFor(() => expect(onResolved).toHaveBeenLastCalledWith(expect.objectContaining({ digest: DIGEST })));
    // The repository's tags are read once, not again for each tag.
    expect(calls.filter(url => url.startsWith('/api/images/tags?'))).toHaveLength(1);
  });

  it('shows that tags are loading', async () => {
    let release: (response: Response) => void = () => undefined;
    stubImages({ tags: () => new Promise<Response>(resolve => { release = resolve; }), resolve: () => resolvedNginx('latest') });
    render(<Harness />);
    type('nginx');
    expect(await screen.findByTestId('tag-list-loading')).toBeTruthy();
    release(Response.json(NGINX_TAGS));
    expect(await screen.findByTestId('tag-list')).toBeTruthy();
  });

  it('says when the repository has no tags', async () => {
    stubImages({ tags: () => Response.json({ registry: 'artifact-registry', repository: 'europe-docker.pkg.dev/p/r/app', tags: [] }) });
    render(<Harness />);
    type('europe-docker.pkg.dev/p/r/app');
    expect((await screen.findByTestId('tag-list-empty')).textContent).toBe('This repository has no tags. Type a digest instead.');
  });

  it('shows the server message as it is when a read fails, and lets the user try again', async () => {
    let fail = true;
    stubImages({
      tags: () => (fail
        ? Response.json({ error: 'private', message: 'This Docker Hub repository is private or does not exist. Soldeck deploys public Docker Hub images only.' }, { status: 403 })
        : Response.json(NGINX_TAGS)),
      resolve: () => Response.json({ error: 'private', message: 'This Docker Hub repository is private or does not exist.' }, { status: 403 }),
    });
    render(<Harness />);
    type('acme/secret:1');
    const error = await screen.findByTestId('tag-list-error');
    expect(error.textContent).toContain('This Docker Hub repository is private or does not exist. Soldeck deploys public Docker Hub images only.');
    expect(await screen.findByText(/^This Docker Hub repository is private or does not exist\.$/, { exact: false })).toBeTruthy();
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('tag-list')).toBeTruthy();
  });

  it('says plainly when the registry limits requests, and the user can still type a tag', async () => {
    stubImages({
      tags: () => Response.json({ error: 'rate_limited', message: 'Docker Hub is limiting requests from this computer. Wait a few minutes and try again.' }, { status: 429 }),
      resolve: () => resolvedNginx('1.27'),
    });
    render(<Harness />);
    type('nginx:1.27');
    const error = await screen.findByTestId('tag-list-error');
    expect(error.textContent).toMatch(/^Tags are not available right now: Docker Hub is limiting requests from this computer\. Wait a few minutes and try again\. You can still type a tag\./);
    expect(await screen.findByText('nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)')).toBeTruthy();
  });

  it('warns when the image has no linux/amd64 version', async () => {
    stubImages({ tags: () => Response.json(NGINX_TAGS), resolve: () => resolvedNginx('arm', ['linux/arm64']) });
    render(<Harness />);
    type('nginx:arm');
    expect(await screen.findByText(/This image has no linux\/amd64 version, which Cloud Run needs\./)).toBeTruthy();
  });

  it('looks nothing up for a digest or an unsupported registry', async () => {
    const calls = stubImages({});
    render(<Harness />);
    type(AR_DIGEST);
    expect(screen.getByTestId('image-preview').textContent).toBe(
      'europe-docker.pkg.dev/my-project/app/web at digest sha256:ab12cd34ef56…. It runs exactly as given.');
    type('registry.gitlab.com/acme/app:1');
    expect(screen.getByTestId('image-problem').textContent).toMatch(/^Images from registry\.gitlab\.com are not supported yet\./);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toEqual([]);
  });
});

/**
 * ghcr.io and quay.io through the server's image read API. The tag list is what the server passes on
 * from the registry's `/v2/<name>/tags/list` (names only, so no dates); the resolve answer names the
 * image as the user gave it and, for the region the page sent, whether the project already has
 * Soldeck's remote repository (`pullThrough`).
 */
describe('image picker for ghcr.io and quay.io', () => {
  const GHCR_TAGS = { registry: 'ghcr', repository: 'ghcr.io/acme/app', tags: [
    { tag: 'v1', digest: DIGEST, updatedAt: null }, { tag: 'v2', digest: `sha256:${'2'.repeat(64)}`, updatedAt: null },
  ] };
  function resolvedGhcr(pullThrough?: unknown) {
    return Response.json({
      canonical: `ghcr.io/acme/app@${DIGEST}`, registry: 'ghcr', repository: 'ghcr.io/acme/app', tag: 'v1', digest: DIGEST,
      platforms: ['linux/amd64'], ...(pullThrough === undefined ? {} : { pullThrough }),
    });
  }

  it('accepts a ghcr.io tag, lists its tags, shows what will run as given, and sends the region', async () => {
    const calls = stubImages({ tags: () => Response.json(GHCR_TAGS),
      resolve: () => resolvedGhcr({ repository: 'soldeck-ghcr', location: 'europe-west1', exists: false }) });
    render(<Harness region="europe-west1" />);
    type('ghcr.io/acme/app:v1');
    expect(screen.queryByTestId('image-problem')).toBeNull();
    expect(await screen.findByText('ghcr.io/acme/app:v1 → digest sha256:ab12cd34ef56… (linux/amd64)')).toBeTruthy();
    expect(screen.getByTestId('tag-list').textContent).toContain('v2');
    expect(screen.getByTestId('image-pull-through').textContent).toBe(
      'Soldeck pulls images from ghcr.io through a small Artifact Registry repository in your project (soldeck-ghcr, region europe-west1). '
      + "Soldeck asks before it creates it. It keeps copies of the images you deploy, at Artifact Registry's storage price (first 0.5 GB a month free), "
      + 'with image scanning off; copies cached more than 30 days ago are deleted, except the 3 most recent of each image.');
    expect(calls.find(url => url.startsWith('/api/images/resolve?'))).toBe(
      '/api/images/resolve?ref=ghcr.io%2Facme%2Fapp%3Av1&projectId=t-1&region=europe-west1');
    expect(screen.getByTestId('image-preview').textContent).not.toContain('docker.pkg.dev');
  });

  it('says nothing new is created when the project already has the repository in that region', async () => {
    stubImages({ tags: () => Response.json(GHCR_TAGS),
      resolve: () => resolvedGhcr({ repository: 'soldeck-ghcr', location: 'europe-west1', exists: true }) });
    render(<Harness region="europe-west1" />);
    type('ghcr.io/acme/app:v1');
    await screen.findByText(/Will run:/);
    await waitFor(() => expect(screen.getByTestId('image-pull-through').textContent).toMatch(/It is already there, so nothing new is created\. It keeps copies of the images you deploy, at Artifact Registry's storage price \(first 0\.5 GB a month free\); if Soldeck created it, copies cached/));
  });

  it('shows the notice before the lookup answers, and does not claim either way when the server does not say', async () => {
    stubImages({ tags: () => Response.json({ registry: 'quay', repository: 'quay.io/acme/app', tags: [] }),
      resolve: () => Response.json({ canonical: `quay.io/acme/app@${DIGEST}`, registry: 'quay', repository: 'quay.io/acme/app',
        tag: 'latest', digest: DIGEST, platforms: [] }) });
    render(<Harness region="us-central1" />);
    type('quay.io/acme/app');
    expect(screen.getByTestId('image-pull-through').textContent).toMatch(
      /^Soldeck pulls images from quay\.io through a small Artifact Registry repository in your project \(soldeck-quay, region us-central1\)\. If it is not there yet, Soldeck asks before it creates it\./);
    await screen.findByText(/Will run:/);
    expect(screen.getByTestId('image-pull-through').textContent).toMatch(/If it is not there yet/);
  });

  it('shows a pinned ghcr.io digest as given, with the notice, and looks nothing up', async () => {
    const calls = stubImages({});
    render(<Harness region="europe-west1" />);
    type(`ghcr.io/acme/app@${DIGEST}`);
    expect(screen.getByTestId('image-preview').textContent).toBe('ghcr.io/acme/app at digest sha256:ab12cd34ef56…. It runs exactly as given.');
    expect(screen.getByTestId('image-pull-through').textContent).toMatch(/soldeck-ghcr, region europe-west1/);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toEqual([]);
  });

  it('shows the private-image refusal and the rate limit as the server sends them', async () => {
    stubImages({
      tags: () => Response.json({ error: 'rate_limited', message: 'ghcr.io is limiting requests right now. Wait a minute and try again.' }, { status: 429 }),
      resolve: () => Response.json({ error: 'private',
        message: 'ghcr.io/acme/secret is private or does not exist. Soldeck deploys public images from ghcr.io and quay.io only.' }, { status: 403 }),
    });
    render(<Harness region="europe-west1" />);
    type('ghcr.io/acme/secret:1');
    expect((await screen.findByTestId('tag-list-error')).textContent).toMatch(
      /^Tags are not available right now: ghcr\.io is limiting requests right now\. Wait a minute and try again\. You can still type a tag\./);
    expect(await screen.findByText(/^ghcr\.io\/acme\/secret is private or does not exist\. Soldeck deploys public images from ghcr\.io and quay\.io only\./))
      .toBeTruthy();
  });

  it('shows no notice for Docker Hub or Artifact Registry, and sends no region for them', async () => {
    const calls = stubImages({ tags: () => Response.json(NGINX_TAGS), resolve: () => resolvedNginx('1.27') });
    render(<Harness region="europe-west1" />);
    type('nginx:1.27');
    await screen.findByText(/Will run:/);
    expect(screen.queryByTestId('image-pull-through')).toBeNull();
    expect(calls.find(url => url.startsWith('/api/images/resolve?'))).toBe('/api/images/resolve?ref=nginx%3A1.27&projectId=t-1');
  });
});
