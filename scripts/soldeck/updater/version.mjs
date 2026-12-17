// Release versions for the supervisor, in plain JavaScript: the same order as compareReleaseVersions in
// packages/core/src/release-version.ts (tests/updater-state.test.ts checks that the two agree), and a check of
// the Node.js versions a release asks for in its package.json "engines".
import { isReleaseVersion } from '../release-version.mjs';

export { isReleaseVersion };

function parts(version) {
  const [core, pre] = version.split(/-(.*)/s);
  const [major, minor, patch] = core.split('.').map(Number);
  const prerelease = pre ? pre.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  return { numbers: [major, minor, patch], prerelease };
}

const sign = difference => (difference < 0 ? -1 : difference > 0 ? 1 : 0);

/** -1, 0 or 1, by semantic-versioning precedence. Throws for a text that is not a release version. */
export function compareVersions(a, b) {
  if (!isReleaseVersion(a) || !isReleaseVersion(b)) throw new Error(`Not a release version: ${JSON.stringify(isReleaseVersion(a) ? b : a)}`);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index++) {
    const difference = sign(left.numbers[index] - right.numbers[index]);
    if (difference) return difference;
  }
  if (!left.prerelease.length || !right.prerelease.length) return sign(right.prerelease.length - left.prerelease.length);
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return sign(x - y);
    } else if (typeof x === 'number') {
      return -1;
    } else if (typeof y === 'number') {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

const NODE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)/;

/**
 * Whether `nodeVersion` (process.version) is in `range`, for the forms package.json "engines" uses here:
 * alternatives joined by `||`, each `^x.y.z`, `~x.y.z`, `>=x.y.z` or `x.y.z`. Null for a range in another form:
 * the caller does not guess.
 */
export function nodeSatisfies(range, nodeVersion) {
  const have = NODE_VERSION.exec(nodeVersion)?.slice(1, 4).map(Number);
  if (!have || typeof range !== 'string') return null;
  let any = false;
  for (const alternative of range.split('||').map(part => part.trim())) {
    const match = /^(\^|~|>=)?\s*(\d+)\.(\d+)\.(\d+)$/.exec(alternative);
    if (!match) return null;
    const want = match.slice(2, 5).map(Number);
    const atLeast = sign(have[0] - want[0]) || sign(have[1] - want[1]) || sign(have[2] - want[2]);
    let ok;
    if (match[1] === '^') ok = atLeast >= 0 && have[0] === want[0] && (want[0] !== 0 || have[1] === want[1]);
    else if (match[1] === '~') ok = atLeast >= 0 && have[0] === want[0] && have[1] === want[1];
    else if (match[1] === '>=') ok = atLeast >= 0;
    else ok = atLeast === 0;
    any ||= ok;
  }
  return any;
}
