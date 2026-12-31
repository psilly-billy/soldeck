/**
 * Addresses and ranges of a firewall rule (service-firewall.ts): an IPv4 or IPv6 address, or a range
 * in CIDR form. Read strictly and written back in one form, so the same range always compares equal
 * and Cloud Armor never gets a range it would read differently: lowercase IPv6 with the longest run
 * of zero groups shortened (RFC 5952), the host part of a range cleared, and a range of one address
 * (`/32`, `/128`) written as the address.
 */

interface ParsedRange {
  version: 4 | 6;
  bytes: number[];
  prefix: number;
}

function ipv4Bytes(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = parts.map(part => (/^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN));
  return bytes.every(byte => byte >= 0 && byte <= 255) ? bytes : null;
}

function ipv6Bytes(text: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(text)) return null;
  let head = text;
  let tail: number[] = [];
  // An IPv4 address in the last 32 bits (`::ffff:192.0.2.1`).
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const v4 = ipv4Bytes(text.slice(lastColon + 1));
    if (!v4 || lastColon < 0) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    head = text.slice(0, lastColon + 1);
    if (head.endsWith(':') && !head.endsWith('::')) head = head.slice(0, -1);
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const left = groups(halves[0]!);
  const right = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...left, ...right].some(group => !/^[0-9a-fA-F]{1,4}$/.test(group))) return null;
  const known = left.length + right.length + tail.length;
  const words = halves.length === 2
    ? (known > 7 ? null : [...left, ...Array<string>(8 - known).fill('0'), ...right])
    : (known === 8 ? left : null);
  if (!words) return null;
  const values = [...words.map(word => parseInt(word, 16)), ...tail];
  return values.flatMap(value => [value >> 8, value & 0xff]);
}

function parseRange(text: string): ParsedRange | null {
  const [address, prefixText, extra] = text.split('/');
  if (extra !== undefined || !address) return null;
  const v4 = ipv4Bytes(address);
  const bytes = v4 ?? ipv6Bytes(address);
  if (!bytes) return null;
  const version = v4 ? 4 : 6;
  const bits = version === 4 ? 32 : 128;
  if (prefixText !== undefined && !/^(0|[1-9]\d{0,2})$/.test(prefixText)) return null;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (prefix > bits) return null;
  // The host part of the range is cleared: 198.51.100.7/24 is 198.51.100.0/24.
  const cleared = bytes.map((byte, index) => {
    const keep = Math.max(0, Math.min(8, prefix - index * 8));
    return byte & (0xff << (8 - keep)) & 0xff;
  });
  return { version, bytes: cleared, prefix };
}

function formatRange({ version, bytes, prefix }: ParsedRange): string {
  let address: string;
  if (version === 4) address = bytes.join('.');
  else {
    const words = Array.from({ length: 8 }, (_, index) => (bytes[index * 2]! << 8) | bytes[index * 2 + 1]!);
    // The longest run of two or more zero groups is written as `::` (the first such run on a tie).
    let best = { start: -1, length: 0 };
    for (let start = 0; start < 8; start++) {
      let length = 0;
      while (start + length < 8 && words[start + length] === 0) length++;
      if (length > best.length) best = { start, length };
    }
    const hex = words.map(word => word.toString(16));
    address = best.length >= 2
      ? `${hex.slice(0, best.start).join(':')}::${hex.slice(best.start + best.length).join(':')}`
      : hex.join(':');
  }
  return prefix === (version === 4 ? 32 : 128) ? address : `${address}/${prefix}`;
}

/** The range in its one written form, or null when it is not an IPv4 or IPv6 address or CIDR range. */
export function normalizeFirewallRange(text: string): string | null {
  const parsed = parseRange(text.trim());
  return parsed ? formatRange(parsed) : null;
}

/** Sorted as addresses: IPv4 before IPv6, then by address, then the wider range first. */
export function compareFirewallRanges(a: string, b: string): number {
  const x = parseRange(a);
  const y = parseRange(b);
  if (!x || !y) return a.localeCompare(b);
  if (x.version !== y.version) return x.version - y.version;
  for (let index = 0; index < x.bytes.length; index++) {
    if (x.bytes[index] !== y.bytes[index]) return x.bytes[index]! - y.bytes[index]!;
  }
  return x.prefix - y.prefix;
}
