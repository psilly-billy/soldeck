/**
 * The access key (packages/core/src/local-access-key.ts): the secret that makes a request to
 * Soldeck's local port a request from this operating-system user.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  ACCESS_COOKIE_MAX_AGE_SECONDS, ACCESS_COOKIE_NAME, ACCESS_KEY_FAILURE_MEMORY_MS, ACCESS_LINK_TTL_MS, accessCookieHeader, accessCookieName,
  accessCookieValues, accessDirectory, AccessKeyError, accessLinkOutstanding, accessLinkUrl, accessSetCookie, cookieCarriesKey, createAccessLinkTicket,
  forgetCachedAccessKey, readOrCreateAccessKey, resetAccessKey, safeLocalPath, secretsEqual, redeemAccessLinkTicket,
} from '../packages/core/src/local-access-key';

let folder: string;

beforeEach(() => {
  folder = path.join(mkdtempSync(path.join(tmpdir(), 'soldeck-access-test-')), 'settings');
  forgetCachedAccessKey();
});

afterEach(() => {
  rmSync(path.dirname(folder), { recursive: true, force: true });
  forgetCachedAccessKey();
});

describe('where the key is kept', () => {
  test('SOLDECK_ACCESS_DIR wins; otherwise the user\'s own settings folder of each system', () => {
    expect(accessDirectory({ SOLDECK_ACCESS_DIR: ' /somewhere/else ' }, 'linux', '/home/me')).toBe('/somewhere/else');
    expect(accessDirectory({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local\\Soldeck');
    expect(accessDirectory({}, 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local\\Soldeck');
    expect(accessDirectory({}, 'darwin', '/Users/me')).toBe('/Users/me/Library/Application Support/Soldeck');
    expect(accessDirectory({ XDG_CONFIG_HOME: '/home/me/.cfg' }, 'linux', '/home/me')).toBe('/home/me/.cfg/soldeck');
    expect(accessDirectory({}, 'linux', '/home/me')).toBe('/home/me/.config/soldeck');
  });

  test('tests never use the developer\'s real key: the folder is under .scratch', () => {
    expect(process.env.SOLDECK_ACCESS_DIR).toMatch(/[\\/]\.scratch[\\/]/);
    expect(accessDirectory()).toBe(process.env.SOLDECK_ACCESS_DIR);
  });
});

describe('the key', () => {
  test('is created on first need: 32 random bytes as base64url, and the same on every later read', () => {
    expect(existsSync(folder)).toBe(false);
    const key = readOrCreateAccessKey(folder);
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(key, 'base64url')).toHaveLength(32);
    expect(readFileSync(path.join(folder, 'access-key'), 'utf8').trim()).toBe(key);
    forgetCachedAccessKey();
    expect(readOrCreateAccessKey(folder)).toBe(key);
    // Nothing else is left in the folder (no temporary file).
    expect(readdirSync(folder)).toEqual(['access-key']);
    // Another folder has another key.
    expect(readOrCreateAccessKey(path.join(folder, 'other'))).not.toBe(key);
  });

  test.skipIf(process.platform === 'win32')('only this user can read it: folder 0700, file 0600, also when they were made wider', () => {
    readOrCreateAccessKey(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(folder, 'access-key')).mode & 0o777).toBe(0o600);
    // Someone widened them: the next read narrows them again.
    chmodSync(folder, 0o755);
    chmodSync(path.join(folder, 'access-key'), 0o644);
    forgetCachedAccessKey();
    readOrCreateAccessKey(folder);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(folder, 'access-key')).mode & 0o777).toBe(0o600);
  });

  test('several processes that start at once end up with one key', async () => {
    const moduleUrl = pathToFileURL(path.resolve('packages/core/src/local-access-key.ts')).href;
    const script = `import(${JSON.stringify(moduleUrl)}).then(m => process.stdout.write(m.readOrCreateAccessKey(${JSON.stringify(folder)})))`;
    const run = promisify(execFile);
    const keys = await Promise.all(Array.from({ length: 6 }, () =>
      run(process.execPath, ['--import', 'tsx', '-e', script], { windowsHide: true }).then(result => result.stdout.trim())));
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readOrCreateAccessKey(folder)).toBe(keys[0]);
    expect(readdirSync(folder)).toEqual(['access-key']);
  }, 60_000);

  test('a key file that holds no key is not used', () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'access-key'), 'short\n');
    expect(() => readOrCreateAccessKey(folder)).toThrow(AccessKeyError);
  });

  test('it cannot be created where the folder cannot be made: an AccessKeyError, never a made-up key', () => {
    // The parent is a file, so the folder cannot exist on any system.
    writeFileSync(path.join(path.dirname(folder), 'a-file'), 'x');
    const impossible = path.join(path.dirname(folder), 'a-file', 'settings');
    expect(() => readOrCreateAccessKey(impossible)).toThrow(AccessKeyError);
    expect(() => createAccessLinkTicket(impossible)).toThrow(AccessKeyError);
    expect(() => resetAccessKey(impossible)).toThrow(AccessKeyError);
  });

  test('reset replaces it and forgets every link not yet used', () => {
    const before = readOrCreateAccessKey(folder);
    const link = createAccessLinkTicket(folder);
    resetAccessKey(folder);
    const after = readOrCreateAccessKey(folder);
    expect(after).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(after).not.toBe(before);
    expect(cookieCarriesKey(accessCookieHeader(before), after)).toBe(false);
    expect(redeemAccessLinkTicket(link.ticket, folder)).toBe(false);
    expect(readdirSync(folder).sort()).toEqual(['access-key', 'links']);
  });

  test('a running process sees a replaced key on its next read', () => {
    const before = readOrCreateAccessKey(folder);
    // Another process replaces the file, as `pnpm access-link --reset` does (no cache to forget in this one).
    writeFileSync(path.join(folder, 'next'), `${'A'.repeat(42)}B\n`);
    renameSync(path.join(folder, 'next'), path.join(folder, 'access-key'));
    expect(readOrCreateAccessKey(folder)).toBe(`${'A'.repeat(42)}B`);
    expect(readOrCreateAccessKey(folder)).not.toBe(before);
  });
});

describe('comparing and carrying the key', () => {
  test('secrets are compared whole, whatever their lengths', () => {
    const key = readOrCreateAccessKey(folder);
    expect(secretsEqual(key, key)).toBe(true);
    expect(secretsEqual(key, `${key}x`)).toBe(false);
    expect(secretsEqual(key, key.slice(0, -1))).toBe(false);
    expect(secretsEqual(key, '')).toBe(false);
    expect(secretsEqual('', '')).toBe(true);
    expect(secretsEqual(key, key.replace(/.$/, last => (last === 'A' ? 'B' : 'A')))).toBe(false);
  });

  test('the cookie is found among several cookies, and only under its exact name', () => {
    const key = readOrCreateAccessKey(folder);
    expect(accessCookieHeader(key)).toBe(`soldeck_access=${key}`);
    expect(accessCookieValues(`theme=dark; soldeck_access=${key}; other=1`)).toEqual([key]);
    expect(cookieCarriesKey(`theme=dark; soldeck_access=${key}; other=1`, key)).toBe(true);
    expect(cookieCarriesKey(`soldeck_access="${key}"`, key)).toBe(true);
    // Two cookies of the name (an old one beside the current one): the right one counts.
    expect(cookieCarriesKey(`soldeck_access=old; soldeck_access=${key}`, key)).toBe(true);
    expect(cookieCarriesKey(`soldeck_access=${key}; soldeck_access=old`, key)).toBe(true);
    // The name of any port is the cookie too: Soldecks that share the key need one link between them.
    expect(cookieCarriesKey(`soldeck_access_3001=${key}`, key)).toBe(true);
    expect(cookieCarriesKey(`soldeck_access_3000=other; soldeck_access_3001=${key}`, key)).toBe(true);
    for (const header of [null, undefined, '', 'theme=dark', `xsoldeck_access=${key}`, `soldeck_access_0=${key}`,
      `soldeck_access_123456=${key}`, `soldeck_access_x=${key}`, `soldeck_access_=${key}`, `soldeck_access_3000x=${key}`,
      `soldeck_access=${key}x`, `soldeck_access=`, `soldeck_access`, `other=soldeck_access=${key}`, `SOLDECK_ACCESS=${key}`]) {
      expect(cookieCarriesKey(header, key), String(header)).toBe(false);
    }
  });

  test('the cookie a browser gets: scripts cannot read it, other sites cannot send it, and it lasts 400 days', () => {
    const key = readOrCreateAccessKey(folder);
    const attributes = accessSetCookie(key, '3000').split('; ');
    expect(attributes).toEqual([`soldeck_access_3000=${key}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${400 * 24 * 60 * 60}`]);
    expect(ACCESS_COOKIE_MAX_AGE_SECONDS).toBe(34_560_000);
    // Plain http on this computer: a Secure cookie would never be sent.
    expect(accessSetCookie(key, '3000')).not.toMatch(/secure/i);
    expect(() => accessCookieName('0')).toThrow();
    expect(() => accessCookieName('3000; Path=/x')).toThrow();
  });

  test('two Soldecks on one computer with different keys keep their own cookie in one cookie jar', () => {
    // A browser keeps cookies per host name and ignores the port: one jar for 127.0.0.1:3000 and :3001.
    const jar = new Map<string, string>();
    const store = (setCookie: string) => {
      const [pair] = setCookie.split(';');
      const separator = pair!.indexOf('=');
      jar.set(pair!.slice(0, separator), pair!.slice(separator + 1));
    };
    const header = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const first = readOrCreateAccessKey(folder);
    const second = 'B'.repeat(43);
    // Each Soldeck links the browser; the second one does not overwrite the first one's cookie.
    store(accessSetCookie(first, '3000'));
    store(accessSetCookie(second, '3001'));
    expect(cookieCarriesKey(header(), first)).toBe(true);
    expect(cookieCarriesKey(header(), second)).toBe(true);
    // A browser linked before the cookie had a port in its name is still let in by the Soldeck that holds that key.
    jar.clear();
    jar.set(ACCESS_COOKIE_NAME, first);
    expect(cookieCarriesKey(header(), first)).toBe(true);
    expect(cookieCarriesKey(header(), second)).toBe(false);
    // Linking the second one now leaves the old cookie, and so the first Soldeck, as they were.
    store(accessSetCookie(second, '3001'));
    expect(cookieCarriesKey(header(), first)).toBe(true);
    expect(cookieCarriesKey(header(), second)).toBe(true);
  });
});

describe('one-time links', () => {
  test('a ticket works once', () => {
    const { ticket, hash, expiresAt } = createAccessLinkTicket(folder, 1_000_000);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(1_000_000 + ACCESS_LINK_TTL_MS);
    expect(ACCESS_LINK_TTL_MS).toBe(10 * 60 * 1000);
    expect(accessLinkOutstanding(hash, folder, 1_000_001)).toBe(true);
    expect(redeemAccessLinkTicket(ticket, folder, 1_000_001)).toBe(true);
    expect(redeemAccessLinkTicket(ticket, folder, 1_000_002)).toBe(false);
    expect(accessLinkOutstanding(hash, folder, 1_000_002)).toBe(false);
    expect(readdirSync(path.join(folder, 'links'))).toEqual([]);
  });

  test('only the SHA-256 of a ticket is stored', () => {
    const { ticket, hash } = createAccessLinkTicket(folder);
    expect(hash).toBe(createHash('sha256').update(ticket, 'utf8').digest('hex'));
    const links = path.join(folder, 'links');
    expect(readdirSync(links)).toEqual([hash]);
    const stored = readFileSync(path.join(links, hash), 'utf8');
    expect(stored).not.toContain(ticket);
    expect(Object.keys(JSON.parse(stored))).toEqual(['expiresAt']);
    // The key is not in the links folder either.
    expect(stored).not.toContain(readOrCreateAccessKey(folder));
  });

  test('a ticket that ran out does not work, and is gone after the try', () => {
    const { ticket, hash } = createAccessLinkTicket(folder, 1_000_000);
    expect(accessLinkOutstanding(hash, folder, 1_000_000 + ACCESS_LINK_TTL_MS)).toBe(false);
    expect(redeemAccessLinkTicket(ticket, folder, 1_000_000 + ACCESS_LINK_TTL_MS)).toBe(false);
    expect(redeemAccessLinkTicket(ticket, folder, 1_000_001)).toBe(false);
  });

  test('a wrong or malformed ticket does not work and uses up nothing', () => {
    const { ticket, hash } = createAccessLinkTicket(folder);
    for (const wrong of ['', 'x', '../access-key', `${ticket}x`, ticket.slice(1), 'A'.repeat(43), `${hash.slice(0, 43)}`]) {
      expect(redeemAccessLinkTicket(wrong, folder), wrong).toBe(false);
    }
    // Knowing the stored name (the hash) is not knowing the ticket.
    expect(redeemAccessLinkTicket(hash, folder)).toBe(false);
    expect(accessLinkOutstanding(hash, folder)).toBe(true);
    expect(redeemAccessLinkTicket(ticket, folder)).toBe(true);
  });

  test('making a link tidies up the ones that ran out, and keeps the others', () => {
    const old = createAccessLinkTicket(folder, 1_000_000);
    const current = createAccessLinkTicket(folder, 1_000_000 + ACCESS_LINK_TTL_MS - 1);
    const fresh = createAccessLinkTicket(folder, 1_000_000 + ACCESS_LINK_TTL_MS);
    expect(readdirSync(path.join(folder, 'links')).sort()).toEqual([current.hash, fresh.hash].sort());
    expect(old.hash).not.toBe(current.hash);
  });

  test('the link is the access address with the ticket', () => {
    expect(accessLinkUrl('http://127.0.0.1:3000/', 'TICKET')).toBe('http://127.0.0.1:3000/api/access?link=TICKET');
  });
});

describe('a key file that cannot be used', () => {
  test('is waited for once, not for every request: the failure is remembered for a few seconds', () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'access-key'), 'short\n');
    const first = Date.now();
    expect(() => readOrCreateAccessKey(folder)).toThrow(AccessKeyError);
    const waited = Date.now() - first;
    // The first read waits for another process to finish writing the key (about a second).
    expect(waited).toBeGreaterThan(500);
    const again = Date.now();
    let error: unknown;
    for (let index = 0; index < 50; index++) {
      try {
        readOrCreateAccessKey(folder);
      } catch (caught) {
        error = caught;
      }
    }
    expect(error).toBeInstanceOf(AccessKeyError);
    // Fifty more requests take next to nothing, where each used to take as long as the first.
    expect(Date.now() - again).toBeLessThan(Math.max(250, waited / 2));
    expect(ACCESS_KEY_FAILURE_MEMORY_MS).toBeGreaterThanOrEqual(1_000);
    expect(ACCESS_KEY_FAILURE_MEMORY_MS).toBeLessThanOrEqual(30_000);
  }, 30_000);

  test('a repaired file is read at once', () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'access-key'), 'short\n');
    expect(() => readOrCreateAccessKey(folder)).toThrow(AccessKeyError);
    // `pnpm access-link --reset` in another process: a new file under the same name. Nothing else
    // is read in between, so only the changed file can end the remembered failure.
    const good = 'k'.repeat(43);
    writeFileSync(path.join(folder, 'access-key.new'), `${good}\n`);
    renameSync(path.join(folder, 'access-key.new'), path.join(folder, 'access-key'));
    expect(readOrCreateAccessKey(folder)).toBe(good);
  }, 30_000);

  test('a failure in one folder is not taken for another folder', () => {
    // Neither folder has a key file yet, so the two look alike but for their place.
    writeFileSync(path.join(path.dirname(folder), 'a-file'), 'x');
    const impossible = path.join(path.dirname(folder), 'a-file', 'settings');
    expect(() => readOrCreateAccessKey(impossible)).toThrow(AccessKeyError);
    expect(readOrCreateAccessKey(folder)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // And the failure is still remembered for the folder it belongs to.
    expect(() => readOrCreateAccessKey(impossible)).toThrow(AccessKeyError);
  }, 30_000);

  test('reset in this process forgets the remembered failure', () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'access-key'), 'short\n');
    expect(() => readOrCreateAccessKey(folder)).toThrow(AccessKeyError);
    resetAccessKey(folder);
    expect(readOrCreateAccessKey(folder)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  }, 30_000);
});

describe('what a change could break without another test noticing', () => {
  test('the key and every ticket are 32 random bytes, never repeated', () => {
    const keys = new Set<string>();
    for (let index = 0; index < 8; index++) {
      const one = path.join(path.dirname(folder), `fresh-${index}`);
      const key = readOrCreateAccessKey(one);
      expect(Buffer.from(key, 'base64url')).toHaveLength(32);
      // Not a run of one character, as a broken generator would give.
      expect(new Set(key).size).toBeGreaterThan(8);
      keys.add(key);
    }
    expect(keys.size).toBe(8);
    const tickets = new Set([0, 1, 2, 3].map(() => createAccessLinkTicket(folder).ticket));
    expect(tickets.size).toBe(4);
    for (const ticket of tickets) {
      expect(Buffer.from(ticket, 'base64url')).toHaveLength(32);
      expect(new Set(ticket).size).toBeGreaterThan(8);
    }
  });

  test('a ticket file that cannot be deleted does not link a browser', () => {
    const { ticket, hash } = createAccessLinkTicket(folder);
    const file = path.join(folder, 'links', hash);
    // A folder in the ticket's place: it reads as a ticket that cannot be read, and cannot be deleted as a file.
    rmSync(file);
    mkdirSync(file);
    writeFileSync(path.join(file, 'keep'), 'x');
    expect(redeemAccessLinkTicket(ticket, folder)).toBe(false);
    expect(accessLinkOutstanding(hash, folder)).toBe(false);
  });

  test('a ticket file whose time is damaged counts as run out, and is not used', () => {
    for (const content of ['', 'not json', '{}', '{"expiresAt":"soon"}', '{"expiresAt":null}', '[]', '{"expiresAt":"Infinity"}']) {
      const { ticket, hash } = createAccessLinkTicket(folder);
      writeFileSync(path.join(folder, 'links', hash), content);
      expect(accessLinkOutstanding(hash, folder), content).toBe(false);
      expect(redeemAccessLinkTicket(ticket, folder), content).toBe(false);
    }
  });

  test('only a ticket of the right shape is looked up at all', () => {
    const { ticket, hash } = createAccessLinkTicket(folder);
    for (const wrong of ['', 'x', `${ticket}x`, ticket.slice(1), `../${hash}`, `${ticket} `, ticket.replace(/.$/, '!')]) {
      expect(redeemAccessLinkTicket(wrong, folder), wrong).toBe(false);
    }
    expect(accessLinkOutstanding(hash, folder)).toBe(true);
    for (const wrong of ['', 'x', hash.toUpperCase(), `${hash}0`, hash.slice(1), `../${hash}`]) {
      expect(accessLinkOutstanding(wrong, folder), wrong).toBe(false);
    }
    expect(redeemAccessLinkTicket(ticket, folder)).toBe(true);
  });
});

describe('a ticket whose file cannot be deleted', () => {
  // Only where taking away the right to change a folder stops its owner too (not Windows, not root).
  const cannotRun = process.platform === 'win32' || process.getuid?.() === 0;

  test.skipIf(cannotRun)('does not link a browser: only the request whose delete succeeded goes on', () => {
    const { ticket } = createAccessLinkTicket(folder);
    const links = path.join(folder, 'links');
    chmodSync(links, 0o500);
    try {
      expect(redeemAccessLinkTicket(ticket, folder)).toBe(false);
    } finally {
      chmodSync(links, 0o700);
    }
    // Still there, and still good once it can be deleted.
    expect(redeemAccessLinkTicket(ticket, folder)).toBe(true);
  });
});

describe('the place a browser is sent to after it is linked', () => {
  /** Where a browser really ends up when it is told to go to `location` from a page of Soldeck. */
  const landsOn = (location: string) => new URL(location, 'http://127.0.0.1:3000/api/access').href;

  test('a path inside Soldeck is kept as it is', () => {
    for (const [given, kept] of [
      ['/', '/'], ['/settings', '/settings'], ['/projects/p1?tab=map&x=1', '/projects/p1?tab=map&x=1'], ['/a/../../b', '/b'], ['/a/./b', '/a/b'],
      ['/projects/p%20one', '/projects/p%20one'], ['/x?next=https://evil.example/', '/x?next=https://evil.example/'], ['/api/health', '/api/health'],
      ['/x#part', '/x'], ['/x?a=//evil.example', '/x?a=//evil.example'], ['/@evil.example', '/@evil.example'], ['/x:y@evil.example', '/x:y@evil.example'],
    ]) {
      expect(safeLocalPath(given), given).toBe(kept);
    }
  });

  test('anything that could lead to another site, or back to the link itself, becomes the start page', () => {
    const elsewhere = [
      // another site, written every way a browser reads as one
      'https://evil.example/', 'http://evil.example', '//evil.example', '//evil.example/x', '///evil.example', '////evil.example/',
      '/\\evil.example', '\\\\evil.example', '/\\/evil.example', '\\/evil.example', '/\\\\evil.example', 'http:evil.example', 'http:/evil.example',
      // a path that only becomes `//host` once its dots are followed
      '/..//evil.example', '/.//evil.example', '/x/..//evil.example', '/x/../..//evil.example/y', '/././/evil.example', '/%2e%2e//evil.example',
      '/%2E//evil.example', '/x/%2e%2e//evil.example',
      // a name and password in front of a host
      'https://user:pass@evil.example/', '//user@evil.example', '//127.0.0.1:3000@evil.example/', 'http://127.0.0.1:3000@evil.example/',
      'http://127.0.0.1:3000.evil.example/', '//127.0.0.1:3000/settings',
      // other schemes, and no path at all
      'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'settings', '', ' ', '?x=1', '#x',
      ' /settings', 'evil.example',
      // tabs, line ends and other control characters, which some parsers drop
      '/\tevil.example', '/\t/evil.example', '\t//evil.example', '/x\r\nSet-Cookie: a=b', '/x\nLocation: //evil.example', '/x\u0000y', '/\u0000/evil.example',
      '/x\u007f', '/\u000b/evil.example', '/\u001f',
      // the address that links a browser, which would loop
      '/api/access', '/api/access?link=x', '/api/access?notice=used', '/api/../api/access', '/./api/access',
      // too long to be an address of Soldeck
      `/${'a'.repeat(2_000)}`, `/x?y=${'a'.repeat(3_000)}`,
    ];
    for (const given of elsewhere) expect(safeLocalPath(given), JSON.stringify(given)).toBe('/');
    for (const given of [null, undefined, 5 as unknown as string, {} as unknown as string]) expect(safeLocalPath(given)).toBe('/');
  });

  test('whatever it answers, a browser sent there stays on this server', () => {
    const tried = [
      '/..//evil.example', '/.//evil.example', '/x/..//evil.example', '/%2e%2e//evil.example', '/%2f%2fevil.example', '/%2F/evil.example', '/%5cevil.example',
      '/%5C%5Cevil.example', '/%09/evil.example', '/%0a//evil.example', '/x/..%2f..%2f/evil.example', '/;//evil.example', '/?//evil.example', '/a//evil.example',
      '/a/..///evil.example', '/@evil.example', '/x:y@evil.example', '/.evil.example', '/..evil.example', '/...//evil.example', `/${'a/'.repeat(900)}`,
      '/settings', '/projects/p1?tab=map',
    ];
    for (const given of tried) {
      const answer = safeLocalPath(given);
      expect(answer.startsWith('/'), given).toBe(true);
      expect(answer.startsWith('//'), given).toBe(false);
      expect(answer, given).not.toMatch(/[\\\u0000-\u001f\u007f]/);
      expect(landsOn(answer).startsWith('http://127.0.0.1:3000/'), `${given} -> ${answer} -> ${landsOn(answer)}`).toBe(true);
      // Given its own answer again, it answers the same.
      expect(safeLocalPath(answer), given).toBe(answer);
    }
  });

  test('a link carries the place only when it is one inside Soldeck', () => {
    const ticket = 'T'.repeat(43);
    expect(accessLinkUrl('http://127.0.0.1:3000', ticket, '/..//evil.example')).toBe(`http://127.0.0.1:3000/api/access?link=${ticket}`);
    expect(accessLinkUrl('http://127.0.0.1:3000', ticket, '/settings?x=1')).toBe(`http://127.0.0.1:3000/api/access?link=${ticket}&next=%2Fsettings%3Fx%3D1`);
  });
});
