/**
 * The inspector URL contract (`?inspect=kind:id`, legacy `?operationId=`): parsing, id validation
 * before any fetch, serialising, and keeping every other query parameter.
 */
import { describe, expect, it } from 'vitest';
import {
  inspectHref, isValidInspectId, parseInspectParam, parseInspectValue, readableInspectQuery, serializeInspectTarget,
  withInspectParam,
} from '../apps/web/src/lib/inspect-url';

const OP = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const DEP = '0e9d8c7b-6a59-4483-b271-605f4e3d2c1b';

describe('parseInspectValue / parseInspectParam', () => {
  it.each([
    [`operation:${OP}`, { kind: 'operation', id: OP, valid: true }],
    [`deployment:${DEP}`, { kind: 'deployment', id: DEP, valid: true }],
    ['activity:12345', { kind: 'activity', id: '12345', valid: true }],
    [`OPERATION:${OP}`, { kind: 'operation', id: OP, valid: true }],
    ['operation:op-1', { kind: 'operation', id: 'op-1', valid: false }],
    ['deployment:12345', { kind: 'deployment', id: '12345', valid: false }],
    ['activity:0', { kind: 'activity', id: '0', valid: false }],
    ['activity:-5', { kind: 'activity', id: '-5', valid: false }],
    ['activity:12345678901234567890', { kind: 'activity', id: '12345678901234567890', valid: false }],
    ['activity:abc', { kind: 'activity', id: 'abc', valid: false }],
    ['operation:', { kind: 'operation', id: '', valid: false }],
    ['operation', { kind: 'operation', id: '', valid: false }],
    ['change:abc', { kind: null, id: 'abc', valid: false }],
    ['<script>:1', { kind: null, id: '1', valid: false }],
    [`operation:${OP}/../../x`, { kind: 'operation', id: `${OP}/../../x`, valid: false }],
  ])('%s', (raw, expected) => {
    expect(parseInspectValue(raw)).toEqual(expected);
  });

  it('returns null when nothing is asked, and rejects oversized values without echoing them', () => {
    expect(parseInspectValue('')).toBeNull();
    expect(parseInspectValue('   ')).toBeNull();
    expect(parseInspectValue(null)).toBeNull();
    expect(parseInspectValue(`operation:${'a'.repeat(500)}`)).toEqual({ kind: null, id: '', valid: false });
  });

  it('reads inspect first, then the legacy operationId, from any query shape', () => {
    expect(parseInspectParam(`?tab=activity&inspect=deployment:${DEP}&operationId=${OP}`))
      .toEqual({ kind: 'deployment', id: DEP, valid: true });
    expect(parseInspectParam(new URLSearchParams(`operationId=${OP}`)))
      .toEqual({ kind: 'operation', id: OP, valid: true, legacy: true });
    expect(parseInspectParam({ operationId: ['op-9'] })).toEqual({ kind: 'operation', id: 'op-9', valid: false, legacy: true });
    expect(parseInspectParam('tab=activity')).toBeNull();
    expect(parseInspectParam(undefined)).toBeNull();
  });

  it('validates ids by kind', () => {
    expect(isValidInspectId('operation', OP)).toBe(true);
    expect(isValidInspectId('deployment', OP)).toBe(true);
    expect(isValidInspectId('activity', OP)).toBe(false);
    expect(isValidInspectId('activity', '9223372036854775807')).toBe(true);
  });
});

describe('serialise', () => {
  it('writes kind:id and keeps every other parameter in order, dropping the legacy operationId', () => {
    expect(serializeInspectTarget({ kind: 'operation', id: OP })).toBe(`operation:${OP}`);
    expect(withInspectParam(`tab=activity&category=operations&operationId=${OP}`, { kind: 'operation', id: OP }))
      .toBe(`tab=activity&category=operations&inspect=operation:${OP}`);
    expect(withInspectParam(`tab=deployments&inspect=operation:${OP}&env=e1`, { kind: 'deployment', id: DEP }))
      .toBe(`tab=deployments&inspect=deployment:${DEP}&env=e1`);
    expect(withInspectParam(`tab=activity&inspect=operation:${OP}&operationId=${OP}&raw=1`, null)).toBe('tab=activity&raw=1');
    expect(withInspectParam('', null)).toBe('');
  });

  it('round-trips through the parser', () => {
    for (const target of [
      { kind: 'operation', id: OP }, { kind: 'deployment', id: DEP }, { kind: 'activity', id: '42' },
    ] as const) {
      expect(parseInspectParam(withInspectParam('tab=activity', target))).toEqual({ ...target, valid: true });
    }
  });

  it('adds the parameter to an href, keeping its path, query and hash', () => {
    expect(inspectHref('/projects/p/environments/e?tab=activity#top', { kind: 'activity', id: '7' }))
      .toBe('/projects/p/environments/e?tab=activity&inspect=activity:7#top');
    expect(inspectHref('/activity', { kind: 'operation', id: OP })).toBe(`/activity?inspect=operation:${OP}`);
    expect(inspectHref(`/activity?inspect=operation:${OP}`, null)).toBe('/activity');
  });

  it('only unescapes the separator of the inspect parameter', () => {
    expect(readableInspectQuery('q=a%3Ab&inspect=activity%3A5')).toBe('q=a%3Ab&inspect=activity:5');
  });
});
