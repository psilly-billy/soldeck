// Soldeck's own release versions (the root package.json "version", and the `vX.Y.Z` tags releases are cut
// from), compared by the full semantic-versioning order (https://semver.org, section 11):
// 0.1.0-alpha.2 < 0.1.0-alpha.10 < 0.1.0-beta.1 < 0.1.0 < 0.1.1. Used by the update check
// (scripts/soldeck/update-check.ts). No I/O. Anything that is not a well-formed version is refused
// (null), never guessed at.

/** A parsed version. `prerelease` holds numbers for numeric identifiers and strings for the others. */
export interface ReleaseVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
  /** Build metadata (`+...`): kept, but it plays no part in the order. */
  build: string[];
}

/** The longest version text looked at. Real ones are far shorter; this keeps a hostile answer cheap. */
const MAX_VERSION_LENGTH = 64;

const NUMBER = '0|[1-9]\\d*';
const PRERELEASE_PART = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})`
  + `(?:-(${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*))?`
  + '(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$',
);

/** The tags a release is cut from: `v` and a version, no build metadata. */
export const RELEASE_TAG_PATTERN = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** `1.2.3`, `0.1.0-alpha.1`, `1.0.0-rc.1+build.5`; null for anything else (a leading `v` included). */
export function parseReleaseVersion(text: unknown): ReleaseVersion | null {
  if (typeof text !== 'string' || text.length > MAX_VERSION_LENGTH) return null;
  const match = SEMVER.exec(text);
  if (!match) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease: (number | string)[] = [];
  for (const part of match[4]?.split('.') ?? []) {
    if (/^\d+$/.test(part)) {
      const value = Number(part);
      if (!Number.isSafeInteger(value)) return null;
      prerelease.push(value);
    } else {
      prerelease.push(part);
    }
  }
  return { major, minor, patch, prerelease, build: match[5]?.split('.') ?? [] };
}

function parsed(version: ReleaseVersion | string): ReleaseVersion {
  if (typeof version !== 'string') return version;
  const result = parseReleaseVersion(version);
  if (!result) throw new Error(`Not a release version: ${JSON.stringify(version.slice(0, MAX_VERSION_LENGTH))}`);
  return result;
}

const sign = (difference: number): -1 | 0 | 1 => (difference < 0 ? -1 : difference > 0 ? 1 : 0);

function compareIdentifiers(a: number | string, b: number | string): -1 | 0 | 1 {
  // Numeric identifiers sort below alphanumeric ones; numbers by value; text by ASCII order.
  if (typeof a === 'number' && typeof b === 'number') return sign(a - b);
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * -1 when `a` comes before `b`, 1 when after, 0 when they have the same precedence (build metadata is
 * ignored). Throws for a text that is not a version: callers parse first when the input is not their own.
 */
export function compareReleaseVersions(a: ReleaseVersion | string, b: ReleaseVersion | string): -1 | 0 | 1 {
  const left = parsed(a);
  const right = parsed(b);
  for (const key of ['major', 'minor', 'patch'] as const) {
    const difference = sign(left[key] - right[key]);
    if (difference) return difference;
  }
  // A version without a prerelease part comes after every prerelease of it.
  if (!left.prerelease.length || !right.prerelease.length) {
    return sign(right.prerelease.length - left.prerelease.length);
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    // A shorter list of identifiers, equal so far, comes first.
    if (index >= left.prerelease.length) return -1;
    if (index >= right.prerelease.length) return 1;
    const difference = compareIdentifiers(left.prerelease[index]!, right.prerelease[index]!);
    if (difference) return difference;
  }
  return 0;
}

/** True for a well-formed version with a prerelease part (`0.1.0-alpha.1`); false otherwise, malformed included. */
export function isPrerelease(version: ReleaseVersion | string): boolean {
  const result = typeof version === 'string' ? parseReleaseVersion(version) : version;
  return !!result && result.prerelease.length > 0;
}

/** `v0.1.0-alpha.1` -> `0.1.0-alpha.1`; null for a tag that is not a release tag. */
export function tagToVersion(tag: unknown): string | null {
  if (typeof tag !== 'string' || tag.length > MAX_VERSION_LENGTH + 1 || !RELEASE_TAG_PATTERN.test(tag)) return null;
  const version = tag.slice(1);
  return parseReleaseVersion(version) ? version : null;
}
