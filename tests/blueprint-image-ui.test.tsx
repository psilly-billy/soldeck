// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BLUEPRINT_CATALOG } from '../packages/core/src/blueprints';
import { BlueprintImageNote } from '../apps/web/src/components/workspace/blueprint-image';

const DIGEST = `sha256:${'c2539249dee5'.padEnd(64, '0')}`;
const n8n = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'n8n-automation')!.image!;
const umami = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'self-hosted-analytics')!.image!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Blueprint launch: application image', () => {
  it('shows the tag, what it resolves to now, and that the launch pins and deploys it', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      canonical: `docker.io/n8nio/n8n@${DIGEST}`, registry: 'docker-hub', repository: 'docker.io/n8nio/n8n', tag: '3.6.4',
      digest: DIGEST, platforms: ['linux/amd64', 'linux/arm64'],
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<BlueprintImageNote image={n8n} projectId="target-1" serviceName="demo-n8n" />);
    expect(await screen.findByText('Now: docker.io/n8nio/n8n:3.6.4 → digest sha256:c2539249dee5… (linux/amd64)')).toBeTruthy();
    expect(screen.getByText(/pins this tag to its digest when you launch, and deploys it to demo-n8n once the service is set up/)).toBeTruthy();
    expect(String((fetchMock.mock.calls[0] as unknown[])[0]))
      .toBe('/api/images/resolve?ref=docker.io%2Fn8nio%2Fn8n%3A3.6.4&projectId=target-1');
  });

  it('says the launch does not deploy an image that needs your settings first, and shows a failed check as the server says it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: 'rate_limited', message: 'Docker Hub is limiting requests from this computer. Wait a few minutes and try again.' }, { status: 429 })));
    render(<BlueprintImageNote image={{ ...umami, deployOnLaunch: false }} projectId="target-1" />);
    expect(await screen.findByText('Docker Hub is limiting requests from this computer. Wait a few minutes and try again.')).toBeTruthy();
    expect(screen.getByText(/The launch does not deploy it/)).toBeTruthy();
  });

  it('reads nothing before a project is chosen', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<BlueprintImageNote image={n8n} projectId={null} />);
    expect(screen.getByText('docker.io/n8nio/n8n:3.6.4')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says a launch cannot deploy a ghcr.io image (the server refuses it), and shows no such line for Docker Hub', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      canonical: `ghcr.io/acme/app@${DIGEST}`, registry: 'ghcr', repository: 'ghcr.io/acme/app', tag: 'v1', digest: DIGEST,
      platforms: ['linux/amd64'],
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<BlueprintImageNote image={{ ...n8n, reference: 'ghcr.io/acme/app:v1' }} projectId="target-1" />);
    expect(await screen.findByText('Now: ghcr.io/acme/app:v1 → digest sha256:c2539249dee5… (linux/amd64)')).toBeTruthy();
    expect(screen.getByTestId('image-pull-through').textContent).toBe(
      'A Blueprint launch cannot deploy an image from ghcr.io: it would need a repository in your project that the launch does not create.');
    // No question about a repository the launch would never create.
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('/api/images/resolve?ref=ghcr.io%2Facme%2Fapp%3Av1&projectId=target-1');
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ canonical: `docker.io/n8nio/n8n@${DIGEST}`, registry: 'docker-hub',
      repository: 'docker.io/n8nio/n8n', tag: '3.6.4', digest: DIGEST, platforms: [] })));
    render(<BlueprintImageNote image={n8n} projectId="target-1" />);
    await screen.findByText(/^Now:/);
    expect(screen.queryByTestId('image-pull-through')).toBeNull();
  });
});
