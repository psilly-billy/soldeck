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

function Harness({ initial = '', onResolved }: { initial?: string; onResolved?: (value: ResolvedImage | null) => void }) {
  const [value, setValue] = useState(initial);
  return <ImagePicker value={value} onChange={setValue} projectId="t-1" debounceMs={0} onResolved={onResolved} />;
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
    type('ghcr.io/acme/app:1');
    expect(screen.getByTestId('image-problem').textContent).toMatch(/^Images from ghcr\.io are not supported yet\. Use an Artifact Registry image/);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls).toEqual([]);
  });
});
