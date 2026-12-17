import { describe, expect, test } from 'vitest';
import {
  compareReleaseVersions, isPrerelease, parseReleaseVersion, tagToVersion,
} from '../packages/core/src/release-version';
import * as core from '../packages/core/src';

describe('release versions', () => {
  test('are read with their prerelease and build parts', () => {
    expect(parseReleaseVersion('0.1.0-alpha.1')).toEqual({ major: 0, minor: 1, patch: 0, prerelease: ['alpha', 1], build: [] });
    expect(parseReleaseVersion('1.2.3+build.7')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [], build: ['build', '7'] });
    expect(parseReleaseVersion('1.0.0-0a.1')).toMatchObject({ prerelease: ['0a', 1] });
  });

  test('anything malformed is refused', () => {
    for (const text of [
      '', 'v1.2.3', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.03', '1.2.3-', '1.2.3-alpha..1', '1.2.3-01', '1.2.3+',
      '1.2.3-alpha_1', ' 1.2.3', '1.2.3 ', '99999999999999999999.0.0', `1.2.3-${'a'.repeat(80)}`, 'latest',
    ]) expect(parseReleaseVersion(text), text).toBeNull();
    for (const value of [undefined, null, 1, {}, ['1.2.3']]) expect(parseReleaseVersion(value)).toBeNull();
    expect(() => compareReleaseVersions('1.2', '1.2.3')).toThrow(/Not a release version/);
  });

  test('follow the full semantic-versioning order', () => {
    const ordered = [
      '0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.2', '0.1.0-alpha.10', '0.1.0-alpha.beta', '0.1.0-beta', '0.1.0-beta.2',
      '0.1.0-beta.11', '0.1.0-rc.1', '0.1.0', '0.1.1', '0.2.0', '0.10.0', '1.0.0-alpha.1', '1.0.0', '2.0.0',
    ];
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) {
        expect(compareReleaseVersions(ordered[i]!, ordered[j]!), `${ordered[i]} vs ${ordered[j]}`).toBe(Math.sign(i - j));
      }
    }
    // Numeric identifiers come before alphanumeric ones, and build metadata does not count.
    expect(compareReleaseVersions('1.0.0-1', '1.0.0-a')).toBe(-1);
    expect(compareReleaseVersions('1.0.0+a', '1.0.0+b')).toBe(0);
    expect(compareReleaseVersions(parseReleaseVersion('1.0.0')!, '1.0.0-rc.1')).toBe(1);
  });

  test('a prerelease is one with a prerelease part', () => {
    expect(isPrerelease('0.1.0-alpha.1')).toBe(true);
    expect(isPrerelease('1.0.0')).toBe(false);
    expect(isPrerelease('1.0.0+build')).toBe(false);
    expect(isPrerelease('not-a-version')).toBe(false);
  });

  test('a release tag is v and a version, nothing else', () => {
    expect(tagToVersion('v0.1.0-alpha.1')).toBe('0.1.0-alpha.1');
    expect(tagToVersion('v1.2.3')).toBe('1.2.3');
    for (const tag of ['1.2.3', 'V1.2.3', 'v1.2', 'v1.2.3+build', 'v01.2.3', 'v1.2.3-', 'v1.2.3-a..b', 'release-1', 'v1.2.3\n', undefined]) {
      expect(tagToVersion(tag), String(tag)).toBeNull();
    }
  });

  test('@soldeck/core hands them out', () => {
    expect(core.compareReleaseVersions).toBe(compareReleaseVersions);
    expect(core.tagToVersion).toBe(tagToVersion);
  });
});
