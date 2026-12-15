/**
 * Where the public registry reader (oci-registry.ts) may send a request: only `https:` addresses of
 * hosts on the public internet. Never a loopback, link-local (169.254.169.254, the metadata address of
 * a cloud machine), private, shared (100.64/10) or unique-local (fc00::/7) address, never an address
 * with a user name or password in it. The host's resolved addresses are checked too, not only its name,
 * so a public-looking name that points to this computer or its network is refused as well.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** The addresses a host name resolves to. Injected by tests (no test asks real DNS). */
export type HostLookup = (host: string) => Promise<string[]>;

/** The system resolver, as the request itself would use it. */
export const systemLookup: HostLookup = async host => (await lookup(host, { all: true, verbatim: true })).map(entry => entry.address);

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64],
] as const) blocked.addSubnet(network, prefix, 'ipv6');

/** True for an address that is not on the public internet (an IPv4 address inside IPv6 is checked as IPv4). */
export function isNonPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare) ?? /^(?:64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  if (mapped) return isNonPublicAddress(mapped[1]!);
  const family = isIP(bare);
  if (family === 4) return blocked.check(bare, 'ipv4');
  if (family === 6) {
    // ::ffff:7f00:1 is how URL parsing writes ::ffff:127.0.0.1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
    if (hex) {
      const value = (parseInt(hex[1]!, 16) << 16 >>> 0) + parseInt(hex[2]!, 16);
      return isNonPublicAddress([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.'));
    }
    return blocked.check(bare, 'ipv6');
  }
  return true;
}

/**
 * Why `url` may not be asked, or null when it may. `lookupHost` (when given) resolves the host, and every
 * address it gives must be public; without it only the address as written is checked.
 */
export async function refusedAddress(url: URL, lookupHost?: HostLookup): Promise<string | null> {
  if (url.protocol !== 'https:') return 'it is not an https address';
  if (url.username || url.password) return 'it carries a user name or password';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return 'it names this computer or its local network';
  }
  if (isIP(host)) return isNonPublicAddress(host) ? 'it is not an address on the public internet' : null;
  if (!lookupHost) return null;
  let addresses: string[];
  try {
    addresses = await lookupHost(host);
  } catch {
    return 'its name could not be resolved';
  }
  if (!addresses.length) return 'its name could not be resolved';
  return addresses.some(isNonPublicAddress) ? 'its name points to an address that is not on the public internet' : null;
}
