/**
 * A one-time link works only for the request that deleted its ticket file
 * (packages/core/src/local-access-key.ts). Making a file undeletable needs file modes, which
 * Windows does not have, so this file stands in for the delete call instead: it runs everywhere.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const deleting = vi.hoisted(() => ({ refused: false, tried: 0 }));

vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>();
  const unlinkSync = (file: import('node:fs').PathLike) => {
    deleting.tried += 1;
    if (deleting.refused) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
    real.unlinkSync(file);
  };
  return { ...real, unlinkSync, default: { ...real, unlinkSync } };
});

import {
  accessLinkOutstanding, createAccessLinkTicket, forgetCachedAccessKey, redeemAccessLinkTicket,
} from '../packages/core/src/local-access-key';

let folder: string;

beforeEach(() => {
  folder = path.join(mkdtempSync(path.join(tmpdir(), 'soldeck-access-undeletable-')), 'settings');
  forgetCachedAccessKey();
  deleting.refused = false;
  deleting.tried = 0;
});

afterEach(() => {
  deleting.refused = false;
  rmSync(path.dirname(folder), { recursive: true, force: true });
  forgetCachedAccessKey();
});

test('a ticket whose file cannot be deleted does not link a browser, however often it is tried', () => {
  const { ticket, hash } = createAccessLinkTicket(folder);
  deleting.refused = true;
  deleting.tried = 0;
  for (let attempt = 0; attempt < 3; attempt++) expect(redeemAccessLinkTicket(ticket, folder)).toBe(false);
  expect(deleting.tried).toBe(3);
  // The ticket is still there and still good: it works for the first request whose delete succeeds, once.
  expect(accessLinkOutstanding(hash, folder)).toBe(true);
  deleting.refused = false;
  expect(redeemAccessLinkTicket(ticket, folder)).toBe(true);
  expect(redeemAccessLinkTicket(ticket, folder)).toBe(false);
});
