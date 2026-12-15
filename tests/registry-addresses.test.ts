/**
 * Where the public registry reader (packages/gcp/src/oci-registry.ts) may send a request: only https
 * addresses on the public internet, checked by their resolved addresses, before every request and every
 * redirect hop. A redirect is followed only for a settings file, at most a few hops, and never with a
 * credential. Docker Hub, ghcr.io and quay.io all go through this reader.
 */
import { describe, expect, test } from 'vitest';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { isNonPublicAddress, refusedAddress } from '../packages/gcp/src/public-address';
import { GhcrRegistry } from '../packages/gcp/src/public-registries';
import { DockerHubRegistry } from '../packages/gcp/src/docker-hub-registry';
import { MAX_REDIRECTS } from '../packages/gcp/src/oci-registry';

const SUPER_LINTER = { host: 'ghcr.io', path: 'github/super-linter' } as never;

describe('which addresses are public', () => {
  test('loopback, link-local (the metadata address), private, shared, unique-local and special addresses are not', () => {
    for (const address of ['127.0.0.1', '127.8.9.10', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
      '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::5', '::ffff:127.0.0.1',
      '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::10.0.0.1', '[::1]']) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
    for (const address of ['140.82.121.33', '8.8.8.8', '172.32.0.1', '2606:50c0:8000::154', '::ffff:8.8.8.8']) {
      expect(isNonPublicAddress(address), address).toBe(false);
    }
  });

  test('an address is refused for its scheme, credentials, local names, and for what its name resolves to', async () => {
    const lookup = async (host: string) => ({ 'ghcr.io': ['140.82.121.33'], 'rebound.example.com': ['93.184.216.34', '10.0.0.5'],
      'metadata.example.com': ['169.254.169.254'] } as Record<string, string[]>)[host] ?? Promise.reject(new Error('ENOTFOUND'));
    expect(await refusedAddress(new URL('https://ghcr.io/v2/'), lookup)).toBeNull();
    expect(await refusedAddress(new URL('http://ghcr.io/v2/'), lookup)).toBe('it is not an https address');
    expect(await refusedAddress(new URL('https://user:secret@ghcr.io/v2/'), lookup)).toBe('it carries a user name or password');
    expect(await refusedAddress(new URL('https://localhost/x'), lookup)).toBe('it names this computer or its local network');
    expect(await refusedAddress(new URL('https://printer.local/x'), lookup)).toBe('it names this computer or its local network');
    expect(await refusedAddress(new URL('https://169.254.169.254/computeMetadata/v1/'), lookup)).toBe('it is not an address on the public internet');
    expect(await refusedAddress(new URL('https://[::1]:8443/x'), lookup)).toBe('it is not an address on the public internet');
    expect(await refusedAddress(new URL('https://0x7f000001/x'), lookup)).toBe('it is not an address on the public internet');
    expect(await refusedAddress(new URL('https://rebound.example.com/x'), lookup)).toBe('its name points to an address that is not on the public internet');
    expect(await refusedAddress(new URL('https://metadata.example.com/x'), lookup)).toBe('its name points to an address that is not on the public internet');
    expect(await refusedAddress(new URL('https://nowhere.example.com/x'), lookup)).toBe('its name could not be resolved');
  });
});

describe('redirects of the settings file', () => {
  /** The fake registries, with the settings file of ghcr.io/github/super-linter answered by `blob` instead. */
  function reader(blob: ((url: URL) => Response) | null, lookup?: (host: string) => Promise<string[]>) {
    const fake = new FakeImageRegistry().withMeasuredImages();
    const sent: { url: string; authorization: string | null; redirect: RequestRedirect | undefined }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      sent.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
      if (blob && url.host === 'ghcr.io' && url.pathname.includes('/blobs/')) return blob(url);
      return fake.fetch(input, init);
    };
    return { registry: new GhcrRegistry({ fetchImpl, ...(lookup ? { lookup } : {}) }), sent };
  }
  const redirect = (location: string) => () => new Response(null, { status: 307, headers: { location } });

  test('followed to the download service with no credential: the platform is read', async () => {
    const { registry, sent } = reader(null);
    expect((await registry.inspect(SUPER_LINTER, 'slim-v5')).platforms).toEqual(['linux/amd64']);
    const download = sent.find(request => request.url.startsWith('https://pkg-containers.githubusercontent.com/'));
    expect(download).toMatchObject({ authorization: null, redirect: 'manual' });
    // Every other request refuses redirects.
    expect(sent.filter(request => !request.url.includes('/blobs/') && !request.url.startsWith('https://pkg-containers'))
      .every(request => request.redirect === 'error')).toBe(true);
  });

  test('never followed to http, a private or link-local address, a name that resolves to one, or past the hop limit', async () => {
    const lookup = async (host: string) => (host === 'evil.example.com' ? ['192.168.1.1'] : ['140.82.121.33']);
    for (const location of ['http://pkg-containers.githubusercontent.com/x', 'https://192.168.1.1/x', 'https://169.254.169.254/computeMetadata/v1/',
      'https://[fd00::1]/x', 'https://evil.example.com/x', 'https://localhost:3000/api']) {
      const { registry, sent } = reader(redirect(location), lookup);
      // The settings file is a courtesy: not read means the platform is not known, never a failure.
      expect((await registry.inspect(SUPER_LINTER, 'slim-v5')).platforms, location).toEqual([]);
      expect(sent.some(request => !/^https:\/\/ghcr\.io\//.test(request.url)), location).toBe(false);
    }
    let hops = 0;
    const loop = reader(url => { hops += 1; return new Response(null, { status: 302, headers: { location: `${url.origin}${url.pathname}?hop=${hops}` } }); });
    expect((await loop.registry.inspect(SUPER_LINTER, 'slim-v5')).platforms).toEqual([]);
    expect(hops).toBe(MAX_REDIRECTS + 1);
  });

  test('a manifest or token answer that redirects is not followed', async () => {
    const sent: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      sent.push(String(input));
      expect(init?.redirect).toBe('error');
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    };
    const failed = await new DockerHubRegistry({ fetchImpl }).inspect({ namespace: 'library', name: 'nginx' } as never, '1.27').catch(error => error);
    expect(failed.message).toBe('Soldeck could not reach Docker Hub. Check the internet connection of this computer and try again.');
    expect(sent).toHaveLength(1);
  });

  test('a registry host whose name resolves to this computer is not asked at all', async () => {
    const { registry, sent } = reader(null, async () => ['127.0.0.1']);
    const failed = await registry.inspect(SUPER_LINTER, 'slim-v5').catch(error => error);
    expect(failed.message).toBe('Soldeck did not send a request to ghcr.io for ghcr.io, because its name points to an address that is not on the public internet.');
    expect(sent).toEqual([]);
  });
});
