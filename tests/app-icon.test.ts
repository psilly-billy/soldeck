import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Next serves app/icon.svg as the page icon; without it every page logged a /favicon.ico 404 (round 14).
describe('app icon', () => {
  it('ships an SVG icon in the App Router root', () => {
    const svg = readFileSync(fileURLToPath(new URL('../apps/web/src/app/icon.svg', import.meta.url)), 'utf8');
    expect(svg).toMatch(/^<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  });
});
