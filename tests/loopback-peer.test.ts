/**
 * Which operating-system user holds the other end of a loopback connection (apps/web/src/loopback-peer.ts):
 * the tables Linux writes in /proc/net, what lsof prints on macOS, Windows (not asked), and the
 * lookup done once per connection.
 */
import { describe, expect, test } from 'vitest';
import {
  addressKey, lookUpLoopbackPeer, lsofConnection, parseLsofFields, parseProcNetTcp, peerFromLsof, peerFromProcTables, peerOfConnection,
  procAddressKey, type PeerSocket, type PeerSystem, type PeerVerdict,
} from '../apps/web/src/loopback-peer';

const OWN = 1000;
const OTHER = 1001;
const CLIENT_PORT = 54_321; // D431
const SERVER_PORT = 3000; // 0BB8

const v4: PeerSocket = { remoteAddress: '127.0.0.1', remotePort: CLIENT_PORT, localAddress: '127.0.0.1', localPort: SERVER_PORT };
const mapped: PeerSocket = { remoteAddress: '::ffff:127.0.0.1', remotePort: CLIENT_PORT, localAddress: '::ffff:127.0.0.1', localPort: SERVER_PORT };
const v6: PeerSocket = { remoteAddress: '::1', remotePort: CLIENT_PORT, localAddress: '::1', localPort: SERVER_PORT };

const HEADING = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const HEADING6 = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
/** One line of /proc/net/tcp or tcp6. */
const row = (n: number, local: string, remote: string, state: string, uid: number) =>
  `${String(n).padStart(4)}: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${23_456 + n} 1 0000000000000000 20 4 30 10 -1`;

// 127.0.0.1 as a little-endian computer writes it, ::1, and ::ffff:127.0.0.1.
const LO4 = '0100007F';
const LO6 = '00000000000000000000000001000000';
const MAPPED6 = '0000000000000000FFFF00000100007F';

/** The tables with the server's end (Soldeck, OWN) and the client's end (held by `clientUid`). */
function tcp4(clientUid: number): string {
  return [
    HEADING,
    row(0, `${LO4}:0BB8`, '00000000:0000', '0A', OWN), // Soldeck listening
    row(1, `${LO4}:0BB8`, `${LO4}:D431`, '01', OWN), // Soldeck's end of the connection
    row(2, `${LO4}:D431`, `${LO4}:0BB8`, '01', clientUid), // the client's end
  ].join('\n');
}

describe('Linux: /proc/net/tcp and /proc/net/tcp6', () => {
  test('addresses as Linux writes them, in either byte order', () => {
    expect(procAddressKey(LO4, 'LE')).toBe(addressKey('127.0.0.1'));
    expect(procAddressKey('7F000001', 'BE')).toBe(addressKey('127.0.0.1'));
    expect(procAddressKey(LO6, 'LE')).toBe(addressKey('::1'));
    expect(procAddressKey('00000000000000000000000000000001', 'BE')).toBe(addressKey('::1'));
    // An IPv4 address written as IPv6 is the IPv4 address.
    expect(procAddressKey(MAPPED6, 'LE')).toBe(addressKey('127.0.0.1'));
    for (const wrong of ['', '0100007', 'ZZ00007F', '0100007F00']) expect(procAddressKey(wrong, 'LE'), wrong).toBeNull();
  });

  test('reads every entry and leaves out the heading and broken lines', () => {
    const entries = parseProcNetTcp([tcp4(OTHER), 'nonsense', '   9: 0100007F:XYZ1 0100007F:0BB8 01 x x x 5'].join('\n'), 'LE');
    expect(entries).toHaveLength(3);
    expect(entries[2]).toEqual({
      local: { address: addressKey('127.0.0.1'), port: CLIENT_PORT }, remote: { address: addressKey('127.0.0.1'), port: SERVER_PORT }, state: 1, uid: OTHER,
    });
  });

  test('IPv4: the same user, another user, uid 0 (WSL2), and a connection that closed before lookup', () => {
    expect(peerFromProcTables([tcp4(OWN)], v4, OWN, 'LE')).toEqual({ status: 'same_user' });
    expect(peerFromProcTables([tcp4(OTHER)], v4, OWN, 'LE')).toEqual({ status: 'other_user', detail: `user id ${OTHER}` });
    // uid 0 (root, or WSL2 localhost forwarding on behalf of the Windows owner) falls back to the key, never locks out.
    expect(peerFromProcTables([tcp4(0)], v4, OWN, 'LE')).toMatchObject({ status: 'unavailable', kind: 'quiet' });
    // Neither client end nor ESTABLISHED server end is listed (e.g. client sent SO_LINGER 0 reset): refuse, never fall back to key-only.
    expect(peerFromProcTables([tcp4(OTHER)], { ...v4, remotePort: CLIENT_PORT + 1 }, OWN, 'LE')).toMatchObject({ status: 'refused', statusCode: 403 });
    expect(peerFromProcTables([HEADING], v4, OWN, 'LE')).toMatchObject({ status: 'refused', statusCode: 403 });
  });

  test('the server end of the connection is never taken for the client end', () => {
    // Only Soldeck's own end is listed (the client end is in another table, or gone): not "same user".
    const onlyServer = [HEADING, row(1, `${LO4}:0BB8`, `${LO4}:D431`, '01', OWN)].join('\n');
    expect(peerFromProcTables([onlyServer], v4, OWN, 'LE')).toMatchObject({ status: 'unavailable' });
  });

  test('an IPv4 address written as IPv6, whichever table holds the client end', () => {
    // A server listening on :: sees ::ffff:127.0.0.1; the client may hold an IPv4 socket ...
    expect(peerFromProcTables([tcp4(OTHER), HEADING6], mapped, OWN, 'LE')).toEqual({ status: 'other_user', detail: `user id ${OTHER}` });
    // ... or an IPv6 one with the mapped address.
    const tcp6 = [HEADING6, row(0, `${MAPPED6}:D431`, `${MAPPED6}:0BB8`, '01', OWN)].join('\n');
    expect(peerFromProcTables([HEADING, tcp6], mapped, OWN, 'LE')).toEqual({ status: 'same_user' });
    expect(peerFromProcTables([HEADING, tcp6], v4, OWN, 'LE')).toEqual({ status: 'same_user' });
  });

  test('IPv6 ::1', () => {
    const tcp6 = (uid: number) => [HEADING6, row(0, `${LO6}:0BB8`, `${LO6}:D431`, '01', OWN), row(1, `${LO6}:D431`, `${LO6}:0BB8`, '01', uid)].join('\n');
    expect(peerFromProcTables([HEADING, tcp6(OWN)], v6, OWN, 'LE')).toEqual({ status: 'same_user' });
    expect(peerFromProcTables([HEADING, tcp6(OTHER)], v6, OWN, 'LE')).toEqual({ status: 'other_user', detail: `user id ${OTHER}` });
    // Big-endian computers write the words the other way round.
    const big = [HEADING6, row(1, '00000000000000000000000000000001:D431', '00000000000000000000000000000001:0BB8', '01', OTHER)].join('\n');
    expect(peerFromProcTables([big], v6, OWN, 'BE')).toMatchObject({ status: 'other_user' });
  });

  test('a closed connection (listed with user id 0 whoever made it) is refused unless Soldeck\'s own end is still ESTABLISHED', () => {
    for (const state of ['06', '07', '0A']) {
      const closed = [HEADING, row(0, `${LO4}:D431`, `${LO4}:0BB8`, state, 0)].join('\n');
      expect(peerFromProcTables([closed], v4, OWN, 'LE'), state).toMatchObject({ status: 'refused', statusCode: 403 });
      const withLiveServer = [HEADING, row(0, `${LO4}:0BB8`, `${LO4}:D431`, '01', OWN), row(1, `${LO4}:D431`, `${LO4}:0BB8`, state, 0)].join('\n');
      expect(peerFromProcTables([withLiveServer], v4, OWN, 'LE'), `${state}-live`).toMatchObject({ status: 'unavailable' });
    }
    // An old closed entry next to the open one does not hide it.
    const both = [tcp4(OWN), row(5, `${LO4}:D431`, `${LO4}:0BB8`, '06', 0)].join('\n');
    expect(peerFromProcTables([both], v4, OWN, 'LE')).toEqual({ status: 'same_user' });
    // A client that has stopped sending (FIN_WAIT2) still holds its end.
    expect(peerFromProcTables([[HEADING, row(0, `${LO4}:D431`, `${LO4}:0BB8`, '05', OTHER)].join('\n')], v4, OWN, 'LE')).toMatchObject({ status: 'other_user' });
  });

  test('orphaned client sockets (uid 0 outside ESTABLISHED) are refused even when Soldeck runs as root', () => {
    for (const clientState of ['04', '05', '08', '09', '0B']) {
      for (const serverState of ['01', '08']) {
        const table = [
          HEADING,
          row(0, `${LO4}:0BB8`, `${LO4}:D431`, serverState, OWN),
          row(1, `${LO4}:D431`, `${LO4}:0BB8`, clientState, 0),
        ].join('\n');
        expect(peerFromProcTables([table], v4, OWN, 'LE'), `${clientState}/${serverState}/non-root`).toMatchObject({ status: 'refused', statusCode: 403 });
        expect(peerFromProcTables([table], v4, 0, 'LE'), `${clientState}/${serverState}/root`).toMatchObject({ status: 'refused', statusCode: 403 });
      }
    }
    // A live ESTABLISHED uid 0 client (root or WSL2 forwarding) still falls back to the key for non-root and matches root.
    expect(peerFromProcTables([tcp4(0)], v4, OWN, 'LE')).toMatchObject({ status: 'unavailable', kind: 'quiet' });
    expect(peerFromProcTables([tcp4(0)], v4, 0, 'LE')).toEqual({ status: 'same_user' });
  });

  test('two owners for one end is not a verdict', () => {
    const twice = [tcp4(OWN), row(7, `${LO4}:D431`, `${LO4}:0BB8`, '01', OTHER)].join('\n');
    expect(peerFromProcTables([twice], v4, OWN, 'LE')).toMatchObject({ status: 'unavailable' });
  });

  test('the lookup reads both tables, starts no program, falls back only on ENOENT/EACCES/EPERM, and refuses on EMFILE/ENFILE', async () => {
    const read: string[] = [];
    const system = (files: Record<string, string | NodeJS.ErrnoException>): PeerSystem => ({
      platform: 'linux', ownUid: OWN, byteOrder: 'LE',
      readFile: path => {
        read.push(path);
        const value = files[path];
        if (typeof value === 'string') return Promise.resolve(value);
        return Promise.reject(value ?? Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      },
      runLsof: () => { throw new Error('No program may be started on Linux.'); },
    });
    expect(await lookUpLoopbackPeer(v4, system({ '/proc/net/tcp': tcp4(OTHER), '/proc/net/tcp6': HEADING6 }))).toMatchObject({ status: 'other_user' });
    expect(read).toEqual(['/proc/net/tcp', '/proc/net/tcp6']);
    // A system without IPv6 has no tcp6.
    expect(await lookUpLoopbackPeer(v4, system({ '/proc/net/tcp': tcp4(OWN) }))).toEqual({ status: 'same_user' });
    // A container or sandbox without /proc/net (ENOENT/EACCES): the key alone decides, and the terminal is told once.
    expect(await lookUpLoopbackPeer(v4, system({}))).toMatchObject({ status: 'unavailable', kind: 'failed' });
    // FD exhaustion (EMFILE / ENFILE) refuses with 503 instead of letting another user bypass via idle sockets.
    const emfile = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    expect(await lookUpLoopbackPeer(v4, system({ '/proc/net/tcp': emfile, '/proc/net/tcp6': emfile }))).toMatchObject({ status: 'refused', statusCode: 503 });
    // Even if only one table hits EMFILE and the other has no match, refuse with 503.
    const onlyServer = [HEADING, row(1, `${LO4}:0BB8`, `${LO4}:D431`, '01', OWN)].join('\n');
    expect(await lookUpLoopbackPeer(v4, system({ '/proc/net/tcp': onlyServer, '/proc/net/tcp6': emfile }))).toMatchObject({ status: 'refused', statusCode: 503 });
    // Captures ends synchronously before awaiting, so clearing remoteAddress mid-read still matches.
    const mutating: PeerSocket = { ...v4 };
    const verdict = await lookUpLoopbackPeer(mutating, {
      platform: 'linux', ownUid: OWN, byteOrder: 'LE',
      readFile: async path => {
        mutating.remoteAddress = undefined;
        mutating.remotePort = undefined;
        return path === '/proc/net/tcp' ? tcp4(OTHER) : HEADING6;
      },
      runLsof: () => { throw new Error('No program may be started on Linux.'); },
    });
    expect(verdict).toMatchObject({ status: 'other_user', detail: `user id ${OTHER}` });
  });

  test('re-reads /proc/net once when only Soldeck\'s ESTABLISHED row appears, catching a timed reset without locking out WSL2', async () => {
    const onlyServer = [HEADING, row(1, `${LO4}:0BB8`, `${LO4}:D431`, '01', OWN)].join('\n');

    // Timed reset: first read saw the server row before the reset reached it; second read sees neither row -> refuse 403.
    let resetReads = 0;
    const resetSystem: PeerSystem = {
      platform: 'linux', ownUid: OWN, byteOrder: 'LE',
      readFile: async path => {
        if (path === '/proc/net/tcp') {
          resetReads += 1;
          return resetReads === 1 ? onlyServer : HEADING;
        }
        return HEADING6;
      },
      runLsof: () => { throw new Error('No program may be started on Linux.'); },
    };
    expect(await lookUpLoopbackPeer(v4, resetSystem)).toMatchObject({ status: 'refused', statusCode: 403 });
    expect(resetReads).toBe(2);

    // WSL2 mirrored link: server stays ESTABLISHED across both reads with no client row -> unavailable (fall back to key).
    let wslReads = 0;
    const wslSystem: PeerSystem = {
      platform: 'linux', ownUid: OWN, byteOrder: 'LE',
      readFile: async path => {
        if (path === '/proc/net/tcp') wslReads += 1;
        return path === '/proc/net/tcp' ? onlyServer : HEADING6;
      },
      runLsof: () => { throw new Error('No program may be started on Linux.'); },
    };
    expect(await lookUpLoopbackPeer(v4, wslSystem)).toMatchObject({ status: 'unavailable', kind: 'quiet' });
    expect(wslReads).toBe(2);
  });
});

describe('macOS: lsof', () => {
  const lsof = (clientUid: number | null) => [
    'p4242', 'u1000', 'f21', `n127.0.0.1:${SERVER_PORT}->127.0.0.1:${CLIENT_PORT}`, // Soldeck's end
    'p777', ...(clientUid === null ? [] : [`u${clientUid}`]), 'f9', `n127.0.0.1:${CLIENT_PORT}->127.0.0.1:${SERVER_PORT}`, // the client's end
    'p12', 'u0', 'f3', `n10.0.0.5:${CLIENT_PORT}->93.184.216.34:443`, // the same port number elsewhere
    '',
  ].join('\n');

  test('reads the fields lsof prints', () => {
    expect(parseLsofFields(lsof(OTHER))).toEqual([
      { pid: 4242, uid: 1000, name: `127.0.0.1:${SERVER_PORT}->127.0.0.1:${CLIENT_PORT}` },
      { pid: 777, uid: OTHER, name: `127.0.0.1:${CLIENT_PORT}->127.0.0.1:${SERVER_PORT}` },
      { pid: 12, uid: 0, name: `10.0.0.5:${CLIENT_PORT}->93.184.216.34:443` },
    ]);
    expect(lsofConnection('[::1]:54321->[::1]:3000 (ESTABLISHED)')).toEqual({
      local: { address: addressKey('::1'), port: 54_321 }, remote: { address: addressKey('::1'), port: 3000 },
    });
    for (const wrong of ['*:3000', '127.0.0.1:3000', 'a->b', '127.0.0.1:1->127.0.0.1:2->127.0.0.1:3']) expect(lsofConnection(wrong), wrong).toBeNull();
  });

  test('the same user, another user, and a client end lsof does not show', () => {
    expect(peerFromLsof(lsof(OWN), v4, OWN)).toEqual({ status: 'same_user' });
    expect(peerFromLsof(lsof(OTHER), v4, OWN)).toEqual({ status: 'other_user', detail: `user id ${OTHER}` });
    // Without administrator rights macOS lists only this user's programs: another user's end is missing, which proves nothing.
    expect(peerFromLsof(lsof(OTHER).split('\n').slice(0, 4).join('\n'), v4, OWN)).toMatchObject({ status: 'unavailable' });
    expect(peerFromLsof(lsof(null), v4, OWN)).toMatchObject({ status: 'unavailable' });
    expect(peerFromLsof('', v4, OWN)).toMatchObject({ status: 'unavailable' });
    // IPv6, and an IPv4 address lsof writes as IPv6.
    expect(peerFromLsof(`p9\nu${OTHER}\nf1\nn[::1]:${CLIENT_PORT}->[::1]:${SERVER_PORT}`, v6, OWN)).toMatchObject({ status: 'other_user' });
    expect(peerFromLsof(`p9\nu${OWN}\nf1\nn[::ffff:127.0.0.1]:${CLIENT_PORT}->[::ffff:127.0.0.1]:${SERVER_PORT}`, v4, OWN)).toEqual({ status: 'same_user' });
  });

  test('skips lsof on macOS unless running as root; as root, runs lsof once without a shell and falls back on failure', async () => {
    const runs: (readonly string[])[] = [];
    const system = (ownUid: number, run: PeerSystem['runLsof']): PeerSystem => ({
      platform: 'darwin', ownUid, byteOrder: 'LE', readFile: () => Promise.reject(new Error('No file is read on macOS.')),
      runLsof: args => { runs.push(args); return run(args); },
    });
    // Non-root macOS skips lsof completely (cannot see other users' sockets).
    expect(lookUpLoopbackPeer(v4, system(OWN, () => { throw new Error('must not run'); }))).toMatchObject({ status: 'unavailable', kind: 'quiet' });
    expect(runs).toEqual([]);
    // Root macOS runs lsof.
    expect(await lookUpLoopbackPeer(v4, system(0, () => Promise.resolve(lsof(OTHER))))).toMatchObject({ status: 'other_user' });
    expect(runs).toEqual([['-nP', '-w', `-iTCP:${CLIENT_PORT}`, '-Fpun']]);
    expect(await lookUpLoopbackPeer(v4, system(0, () => Promise.resolve(lsof(0))))).toEqual({ status: 'same_user' });
    const timedOut = Object.assign(new Error('Command failed: lsof\nkilled'), { killed: true, signal: 'SIGTERM' });
    expect(await lookUpLoopbackPeer(v4, system(0, () => Promise.reject(timedOut)))).toMatchObject({ status: 'unavailable', kind: 'failed', reason: expect.not.stringContaining('\n') });
    expect(await lookUpLoopbackPeer(v4, system(0, () => Promise.reject(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' })))))
      .toMatchObject({ status: 'unavailable', kind: 'failed' });
  });
});

describe('Windows and other systems', () => {
  const never: PeerSystem = {
    platform: 'win32', ownUid: undefined, byteOrder: 'LE',
    readFile: () => { throw new Error('Nothing may be read.'); },
    runLsof: () => { throw new Error('Nothing may be started.'); },
  };

  test('Windows is not asked: the access key alone decides, at once and without starting a program', () => {
    expect(lookUpLoopbackPeer(v4, never)).toEqual({ status: 'unavailable', reason: expect.stringContaining('Windows'), kind: 'quiet' });
    expect(lookUpLoopbackPeer(v6, { ...never, ownUid: 1000 })).toMatchObject({ status: 'unavailable', kind: 'quiet' });
  });

  test('a system Soldeck does not know, or one without user ids, is not asked either', () => {
    expect(lookUpLoopbackPeer(v4, { ...never, platform: 'freebsd', ownUid: OWN })).toMatchObject({ status: 'unavailable', kind: 'quiet' });
    expect(lookUpLoopbackPeer(v4, { ...never, platform: 'linux' })).toMatchObject({ status: 'unavailable', kind: 'quiet' });
  });

  test('a destroyed connection or one missing its ends is refused rather than falling back to the key', () => {
    for (const socket of [
      {},
      { ...v4, destroyed: true },
      { ...v4, remotePort: undefined },
      { ...v4, localAddress: 'not an address' },
      { ...v4, remotePort: 0 },
    ] as PeerSocket[]) {
      expect(lookUpLoopbackPeer(socket, { ...never, platform: 'linux', ownUid: OWN })).toMatchObject({ status: 'refused', statusCode: 403 });
    }
  });
});

describe('addresses', () => {
  test('one key for every spelling of one address', () => {
    expect(addressKey('127.0.0.1')).toBe('7f000001');
    expect(addressKey('::ffff:127.0.0.1')).toBe('7f000001');
    expect(addressKey('::FFFF:7f00:1')).toBe('7f000001');
    expect(addressKey('[::1]')).toBe(`${'00'.repeat(15)}01`);
    expect(addressKey('0:0:0:0:0:0:0:1')).toBe(addressKey('::1'));
    expect(addressKey('fe80::1%lo0')).toBe(addressKey('fe80::1'));
    for (const wrong of [undefined, '', 'localhost', '127.0.0.256', '::g', '1::2::3']) expect(addressKey(wrong), String(wrong)).toBeNull();
  });
});

describe('once per connection', () => {
  test('a connection is looked up once, and every later request on it gets the same verdict at once', async () => {
    let lookups = 0;
    const lookUp = () => {
      lookups += 1;
      return new Promise<PeerVerdict>(resolve => setTimeout(() => resolve({ status: 'same_user' }), 5));
    };
    const socket = { ...v4 };
    const first = peerOfConnection(socket, lookUp);
    const second = peerOfConnection(socket, lookUp);
    expect(first).toBeInstanceOf(Promise);
    expect(second).toBe(first);
    expect(await first).toEqual({ status: 'same_user' });
    // Once known, it is given at once, not as a promise.
    expect(peerOfConnection(socket, lookUp)).toEqual({ status: 'same_user' });
    expect(lookups).toBe(1);
    // Another connection is looked up on its own.
    await peerOfConnection({ ...v4, remotePort: CLIENT_PORT + 1 }, lookUp);
    expect(lookups).toBe(2);
  });

  test('a lookup that throws or rejects is "unavailable", never an error', async () => {
    expect(peerOfConnection({ ...v4 }, () => { throw new Error('boom'); })).toMatchObject({ status: 'unavailable', kind: 'failed' });
    expect(await peerOfConnection({ ...v4 }, () => Promise.reject(new Error('boom')))).toMatchObject({ status: 'unavailable', kind: 'failed' });
    expect(peerOfConnection(undefined)).toMatchObject({ status: 'unavailable', kind: 'quiet' });
  });
});
