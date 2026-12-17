// Is this text a Soldeck release version? The same rule as parseReleaseVersion in
// packages/core/src/release-version.ts (tests/release-workflow.test.ts checks that the two agree), in plain
// JavaScript with no imports, so the release workflow can run it without installing anything:
//
//   node scripts/soldeck/release-version.mjs <version>
//
// Exits 0 for a release version (1.2.3, 0.1.0-alpha.1), 1 with a sentence for anything else (01.2.3,
// 1.2.3-alpha.01, 1.2, a leading v, build metadata, ...).
import { pathToFileURL } from 'node:url';

const NUMBER = '0|[1-9]\\d*';
const PART = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const RELEASE_VERSION = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${PART}(?:\\.${PART})*))?$`);

/** True for a version a release can be cut from: X.Y.Z or X.Y.Z-prerelease, no build metadata, at most 64 characters. */
export function isReleaseVersion(text) {
  if (typeof text !== 'string' || text.length > 64) return false;
  const match = RELEASE_VERSION.exec(text);
  if (!match) return false;
  const numbers = [match[1], match[2], match[3], ...(match[4]?.split('.').filter(part => /^\d+$/.test(part)) ?? [])];
  return numbers.every(number => Number.isSafeInteger(Number(number)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const version = process.argv[2];
  if (!isReleaseVersion(version)) {
    console.error(`"${String(version)}" is not a release version (X.Y.Z or X.Y.Z-prerelease, numbers without leading zeros).`);
    process.exit(1);
  }
}
