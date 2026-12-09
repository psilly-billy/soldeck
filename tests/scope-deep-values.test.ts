/**
 * A request body can nest a value thousands of levels deep and still be small. An id or a project
 * name at the bottom of it must be found like one at the top, or a hidden project could be named
 * past the guard.
 */
import { describe, expect, test } from 'vitest';
import { collectRequestNames, collectStrings, collectUuids, type AddressedId } from '../packages/db/src/project-reach';

const id = '3f2b8c1e-9d4a-4e6b-8a1c-2b7d5e9f0a11';

describe('an id or a name nested deep in a value', () => {
  test.each([1, 9, 2_000, 20_000])('is found under %i levels of arrays', levels => {
    const text = `${'['.repeat(levels)}{"project":"${id}","name":"example-hidden-0001"}${']'.repeat(levels)}`;
    expect(text.length).toBeLessThan(64 * 1024);
    const parsed: unknown = JSON.parse(text);
    expect([...collectUuids(parsed)]).toEqual([id]);
    expect(collectStrings(parsed).has('example-hidden-0001')).toBe(true);
    expect(collectStrings(parsed).has('project')).toBe(true);
  });

  test('is found under deep objects, and array positions are not taken for names', () => {
    let value: unknown = { project: id };
    for (let level = 0; level < 5_000; level += 1) value = level % 2 ? { next: value } : [value];
    expect([...collectUuids(value)]).toEqual([id]);
    expect(collectStrings(value).has('0')).toBe(false);
  });

  test('a value that contains itself is read once and the walk ends', () => {
    const loop: Record<string, unknown> = { project: id };
    loop.self = loop;
    expect([...collectUuids(loop)]).toEqual([id]);
  });
});

describe('everything the account check needs from a parsed body', () => {
  const other = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const collect = (value: unknown) => {
    const names = { strings: new Set<string>(), ids: new Set<string>(), addressed: [] as AddressedId[], setAside: new Set<string>() };
    collectRequestNames(value, names, key => {
      if (key === 'environmentId' || key === 'resourceIds') return { address: ['environments'] };
      return key === 'requestId' || key === 'installIds' ? { setAside: true } : null;
    });
    return names;
  };

  test('the value of a key that is set aside is not read for ids, whether one text or a list of texts; anything deeper is', () => {
    const third = '11111111-2222-4333-8444-555555555555';
    const names = collect({ requestId: id, installIds: [other, `see ${third.toUpperCase()}`], note: 'plain' });
    expect([...names.ids]).toEqual([]);
    expect([...names.setAside].sort()).toEqual([id, other, third].sort());
    // The texts themselves are still kept, to look for the Google Cloud project ID of a hidden project.
    expect(names.strings.has(`see ${third.toUpperCase()}`)).toBe(true);
    // The same id elsewhere is read as usual.
    expect([...collect({ requestId: id, note: id }).ids]).toEqual([id]);
    // An object or a list of lists under such a key is not the value of the key.
    expect([...collect({ requestId: { environmentId: id } }).ids]).toEqual([id]);
    expect(collect({ requestId: { environmentId: id } }).addressed).toEqual([{ id, tables: ['environments'] }]);
    expect([...collect({ installIds: [[id]] }).ids]).toEqual([id]);
    expect([...collect({ installIds: [id, 7] }).ids]).toEqual([id]);
    // An address is read for ids like everything else, and noted as an address too.
    const addressed = collect({ environmentId: id });
    expect([...addressed.ids]).toEqual([id]);
    expect(addressed.addressed).toEqual([{ id, tables: ['environments'] }]);
  });

  test('is collected in one walk: every object and list in it is gone through once', () => {
    const walks = new Map<object, number>();
    const counted = <T extends object>(target: T): T => new Proxy(target, {
      ownKeys(inner) {
        walks.set(inner, (walks.get(inner) ?? 0) + 1);
        return Reflect.ownKeys(inner);
      },
    });
    const body = counted({
      items: counted([counted({ environmentId: id, note: `see ${other}` }), counted({ resourceIds: counted([other, 'not-an-id']) })]),
      name: 'example-hidden-0001',
    });
    const names = collect(body);
    expect(walks.size).toBe(5);
    expect([...walks.values()]).toEqual([1, 1, 1, 1, 1]);
    // One walk found the ids, the strings (keys and values) and the ids that address a row.
    expect([...names.ids].sort()).toEqual([id, other].sort());
    for (const text of ['items', 'environmentId', 'note', 'resourceIds', 'name', 'example-hidden-0001', 'not-an-id']) expect(names.strings.has(text), text).toBe(true);
    expect(names.addressed).toEqual(expect.arrayContaining([{ id, tables: ['environments'] }, { id: other, tables: ['environments'] }]));
    expect(names.addressed).toHaveLength(2);
  });

  test('finds what the separate walks find, at any depth', () => {
    let value: unknown = { environmentId: id.toUpperCase(), name: 'example-hidden-0001' };
    for (let level = 0; level < 5_000; level += 1) value = level % 2 ? { next: value } : [value];
    const names = collect(value);
    expect([...names.ids]).toEqual([...collectUuids(value)]);
    expect([...names.strings].sort()).toEqual([...collectStrings(value)].sort());
    expect(names.addressed).toEqual([{ id, tables: ['environments'] }]);
  });

  test('an id field that holds something other than an id, or an id under a name that is not an id field, addresses nothing', () => {
    expect(collect({ environmentId: 'production', resourceIds: [7, null, { environmentIdx: id }], title: id }).addressed).toEqual([]);
    expect(collect([id, { 0: id }]).addressed).toEqual([]);
  });
});
