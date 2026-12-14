/**
 * `pnpm doctor` in a folder that was updated but not reinstalled: a part of Soldeck it loads (the Google Cloud
 * code in packages/gcp) cannot find a package that only `pnpm install` links. Doctor must say "run pnpm
 * install", as `pnpm start` does, not end with Node's error and a stack trace.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { checkGoogleSignIn, checkProjectAccess, inspectGoogleSignIn, missingModule, type GoogleSignInState } from '../scripts/soldeck/checks';

// A module that imports a package of Soldeck by name from a folder where pnpm never linked it: the state of
// packages/gcp after an update that added the package, before `pnpm install`.
const folder = mkdtempSync(join(tmpdir(), 'soldeck-not-installed-'));
mkdirSync(join(folder, 'src'));
writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
writeFileSync(join(folder, 'src', 'needs-core.mjs'), "import { requiredGcpApis } from '@soldeck/core';\nexport const apis = requiredGcpApis;\n");
const notInstalled = () => import(/* @vite-ignore */ pathToFileURL(join(folder, 'src', 'needs-core.mjs')).href) as Promise<never>;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const signedIn: GoogleSignInState = { source: 'gcloud_file', path: '/h/adc.json', account: 'you@example.com', error: null };

describe('doctor in a folder where pnpm install has not run since an update', () => {
  test('the load really fails with a missing module, and missingModule names it', async () => {
    const error = await notInstalled().then(() => null, (failure: unknown) => failure);
    expect(missingModule(error)).toBe('@soldeck/core');
    expect(missingModule(new Error('Network down'))).toBeNull();
  });

  test('the project access check says to run pnpm install', async () => {
    const result = await checkProjectAccess(signedIn, 'example-project', { accountAccess: notInstalled, verification: notInstalled });
    expect(result).toMatchObject({ title: 'Access in example-project', status: 'fail', need: 'now', fix: ['pnpm install'] });
    expect(result.detail).toContain('@soldeck/core is missing');
  });

  test('the Google sign-in check says so too, and the access check after it does not ask for a sign-in', async () => {
    const state = await inspectGoogleSignIn({ credentials: notInstalled });
    expect(state.missingModule).toBe('@soldeck/core');
    expect(checkGoogleSignIn(state)).toMatchObject({ title: 'Google account', status: 'fail', fix: ['pnpm install'] });
    const access = await checkProjectAccess(state, 'example-project', { accountAccess: notInstalled, verification: notInstalled });
    expect(access).toMatchObject({ status: 'fail', fix: ['pnpm install'] });
  });

  test('any other failure while loading is not hidden as a missing install', async () => {
    const broken = () => Promise.reject(new SyntaxError('Unexpected token')) as Promise<never>;
    await expect(checkProjectAccess(signedIn, 'example-project', { accountAccess: broken, verification: broken })).rejects.toThrow('Unexpected token');
    await expect(inspectGoogleSignIn({ credentials: broken })).rejects.toThrow('Unexpected token');
  });
});
