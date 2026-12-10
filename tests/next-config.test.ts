/**
 * What `apps/web/next.config.ts` adds to the request pipeline: the fixed security headers for the
 * answers neither the proxy nor `apiRoute` makes, and how much of a request body Next.js keeps in
 * memory before the proxy runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import config from '../apps/web/next.config';
import { MAX_BODY_LIMIT_BYTES } from '../apps/web/src/json-body';
import {
  API_ADDRESSES_WITH_OWN_PAGE, API_CONTENT_SECURITY_POLICY, API_REFERRER_POLICY, BASELINE_PAGE_CONTENT_SECURITY_POLICY, PAGE_REFERRER_POLICY,
} from '../apps/web/src/security-headers';

/** The largest piece a body arrives in: Next.js drops the whole piece that crosses its limit. */
const LARGEST_CHUNK_BYTES = 64 * 1024;

async function headersFor(pathname: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const rule of await config.headers!()) {
    // The three sources the config uses: every path, every path outside `/api/`, and every API
    // address but the one that answers with a page of its own.
    const matches = rule.source === '/:path*' ? true
      : rule.source === '/((?!api/).*)' ? !pathname.startsWith('/api/')
      : rule.source === '/api/((?!github/app/start).*)' ? pathname.startsWith('/api/') && !pathname.startsWith('/api/github/app/start')
        : (() => { throw new Error(`Add ${rule.source} to this test.`); })();
    if (matches) for (const header of rule.headers) found[header.key.toLowerCase()] = header.value;
  }
  return found;
}

describe('the fixed headers for what Next.js answers by itself', () => {
  test('every path cannot be framed and cannot be read as another type', async () => {
    for (const pathname of ['/', '/projects', '/_next/static/chunk.js', '/api/health', '/__nextjs_original-stack-frames']) {
      const headers = await headersFor(pathname);
      expect(headers['x-frame-options'], pathname).toBe('DENY');
      expect(headers['x-content-type-options'], pathname).toBe('nosniff');
    }
  });

  test('outside /api/ there is a policy with frame-ancestors none and a referrer policy', async () => {
    for (const pathname of ['/', '/projects', '/_next/static/chunk.js', '/__nextjs_original-stack-frames']) {
      const headers = await headersFor(pathname);
      expect(headers['content-security-policy'], pathname).toContain("frame-ancestors 'none'");
      expect(headers['referrer-policy'], pathname).toBe('same-origin');
    }
  });

  test('the API address that answers with its own page gets no policy here: it would replace the one its handler chose', async () => {
    expect(API_ADDRESSES_WITH_OWN_PAGE).toEqual(['/api/github/app/start']);
    const headers = await headersFor('/api/github/app/start');
    expect(headers['content-security-policy']).toBeUndefined();
    expect(headers['referrer-policy']).toBeUndefined();
  });

  test('every other API address gets the policy of an API answer, also for what Next.js answers by itself there', async () => {
    for (const pathname of ['/api/health', '/api/health/', '/api/github/app/setup', '/api/no-such-address']) {
      const headers = await headersFor(pathname);
      expect(headers['content-security-policy'], pathname).toBe(API_CONTENT_SECURITY_POLICY);
      expect(headers['referrer-policy'], pathname).toBe(API_REFERRER_POLICY);
    }
  });
});

describe('the config file loads by itself', () => {
  // Next.js restarts itself when next.config.ts changes and stops for good when the file does not
  // load. An import of another file of the app took a running Soldeck down while the files were
  // being updated: the config arrived a moment before the file it imported.
  test('it imports nothing but Node.js itself and the types of Next.js', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'apps', 'web', 'next.config.ts'), 'utf8');
    const imports = [...source.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/gm)]
      .map(match => ({ typeOnly: Boolean(match[1]), from: match[2] }));
    expect(imports.length).toBeGreaterThan(0);
    for (const one of imports) {
      expect(one.from.startsWith('node:') || (one.typeOnly && one.from === 'next'), one.from).toBe(true);
    }
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(|^\s*import\s+['"]/m);
  });

  test('its copies of the fixed header values are the ones the rest of the app uses', async () => {
    const pageRule = (await config.headers!()).find(rule => rule.source === '/((?!api/).*)')!.headers;
    expect(pageRule.find(header => header.key === 'Content-Security-Policy')?.value).toBe(BASELINE_PAGE_CONTENT_SECURITY_POLICY);
    expect(pageRule.find(header => header.key === 'Referrer-Policy')?.value).toBe(PAGE_REFERRER_POLICY);
  });
});

describe('the request body Next.js keeps before the proxy runs', () => {
  test('is limited, and a body cut off there is still longer than any route accepts (so the route answers 413)', () => {
    const kept = config.experimental?.proxyClientMaxBodySize;
    expect(typeof kept).toBe('number');
    // Far below the 10 MB Next.js keeps when nothing is set.
    expect(kept as number).toBeLessThanOrEqual(4 * 1024 * 1024);
    // What is left of a cut-off body is more than every route's limit.
    expect((kept as number) - LARGEST_CHUNK_BYTES).toBeGreaterThan(MAX_BODY_LIMIT_BYTES);
  });
});

describe('how pnpm start builds and serves the web app', () => {
  test('no standalone copy: pnpm start serves the build from this folder with next start', () => {
    expect(config.output).toBeUndefined();
  });

  test('no setting lets other origins use the development server', () => {
    expect(config.allowedDevOrigins).toBeUndefined();
    const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'apps', 'web', 'next.config.ts'), 'utf8');
    expect(source).not.toContain('SOLDECK_ALLOWED_DEV_ORIGINS');
  });

  test('the type check is left out only when pnpm start asks for it (pnpm build and CI keep it)', async () => {
    expect(config.typescript?.ignoreBuildErrors).toBe(false);
    const previous = process.env.SOLDECK_BUILD_SKIP_TYPE_CHECK;
    process.env.SOLDECK_BUILD_SKIP_TYPE_CHECK = '1';
    try {
      vi.resetModules();
      const fresh = (await import('../apps/web/next.config')).default;
      expect(fresh.typescript?.ignoreBuildErrors).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SOLDECK_BUILD_SKIP_TYPE_CHECK;
      else process.env.SOLDECK_BUILD_SKIP_TYPE_CHECK = previous;
    }
  });
});
