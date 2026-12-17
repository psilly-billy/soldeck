import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  PHASE_LABELS,
  PHASE_STEPS,
  isActivePhase,
  isCancellablePhase,
  isFinalPhase,
} from '../scripts/soldeck/updater/phase-labels.mjs';
import { MAINTENANCE_PAGE_HTML } from '../scripts/soldeck/updater/maintenance-page.mjs';

const ROOT = resolve(__dirname, '..');
const PHASE_LABELS_SRC = readFileSync(resolve(ROOT, 'scripts/soldeck/updater/phase-labels.mjs'), 'utf8');
const MAINTENANCE_PAGE_SRC = readFileSync(resolve(ROOT, 'scripts/soldeck/updater/maintenance-page.mjs'), 'utf8');

function extractTagBodies(html: string, tag: 'style' | 'script'): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const matches: string[] = [];
  for (const match of html.matchAll(re)) matches.push(match[1] ?? '');
  return matches;
}

describe('phase-labels.mjs', () => {
  test('has no imports or require calls', () => {
    expect(PHASE_LABELS_SRC).not.toMatch(/^\s*import\b/m);
    expect(PHASE_LABELS_SRC).not.toMatch(/\bimport\s*\(/);
    expect(PHASE_LABELS_SRC).not.toMatch(/\brequire\s*\(/);
  });

  test('classifies every phase cleanly as either active or final', () => {
    const phases = Object.keys(PHASE_LABELS);
    expect(phases.length).toBe(17);
    for (const phase of phases) {
      expect(typeof PHASE_LABELS[phase as keyof typeof PHASE_LABELS]).toBe('string');
      expect(PHASE_LABELS[phase as keyof typeof PHASE_LABELS].trim().length).toBeGreaterThan(0);
      const active = isActivePhase(phase);
      const final = isFinalPhase(phase);
      expect(active !== final).toBe(true);
    }
    expect(isActivePhase('unknown')).toBe(false);
    expect(isFinalPhase('unknown')).toBe(false);
    expect(isActivePhase(null)).toBe(false);
    expect(isFinalPhase(undefined)).toBe(false);
  });

  test('covers all forward active phases in PHASE_STEPS and marks only pre-backup phases cancellable', () => {
    const stepPhases = PHASE_STEPS.flatMap(step => [...step.phases]);
    expect(stepPhases).toEqual([
      'requested',
      'preparing',
      'waiting_for_work',
      'stopping',
      'backing_up',
      'swapping',
      'installing',
      'starting_new',
      'committed',
      'verifying',
    ]);
    for (const phase of Object.keys(PHASE_LABELS)) {
      const expectedCancellable = phase === 'requested' || phase === 'preparing' || phase === 'waiting_for_work';
      expect(isCancellablePhase(phase)).toBe(expectedCancellable);
    }
  });
});

describe('maintenance-page.mjs', () => {
  test('has no imports or require calls', () => {
    expect(MAINTENANCE_PAGE_SRC).not.toMatch(/^\s*import\b/m);
    expect(MAINTENANCE_PAGE_SRC).not.toMatch(/\bimport\s*\(/);
    expect(MAINTENANCE_PAGE_SRC).not.toMatch(/\brequire\s*\(/);
  });

  test('contains the expected title and exactly one <style> and one <script> element', () => {
    expect(MAINTENANCE_PAGE_HTML).toContain('<title>Soldeck is updating</title>');
    expect(MAINTENANCE_PAGE_HTML.match(/<style\b/gi)).toHaveLength(1);
    expect(MAINTENANCE_PAGE_HTML.match(/<\/style>/gi)).toHaveLength(1);
    expect(MAINTENANCE_PAGE_HTML.match(/<script\b/gi)).toHaveLength(1);
    expect(MAINTENANCE_PAGE_HTML.match(/<\/script>/gi)).toHaveLength(1);
  });

  test('has no inline event handlers, no style= attributes, and no external URLs', () => {
    const htmlWithoutStyleAndScript = MAINTENANCE_PAGE_HTML
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

    expect(htmlWithoutStyleAndScript).not.toMatch(/\son[a-z]+\s*=/i);
    expect(htmlWithoutStyleAndScript).not.toMatch(/\sstyle\s*=/i);
    expect(MAINTENANCE_PAGE_HTML).not.toMatch(/https?:\/\//i);
    expect(MAINTENANCE_PAGE_HTML).not.toMatch(/(?:href|src|action)\s*=\s*["']\/\//i);
    expect(MAINTENANCE_PAGE_HTML).not.toMatch(/<link\b/i);

    const [styleBody] = extractTagBodies(MAINTENANCE_PAGE_HTML, 'style');
    expect(styleBody).toContain('prefers-color-scheme: dark');
    expect(styleBody).not.toMatch(/url\s*\(/i);
    expect(styleBody).not.toMatch(/@import\b/i);
  });

  test('uses textContent and never innerHTML or inline style mutations', () => {
    const [scriptBody] = extractTagBodies(MAINTENANCE_PAGE_HTML, 'script');
    expect(scriptBody).toBeTruthy();
    expect(scriptBody).toContain('.textContent');
    expect(scriptBody).not.toMatch(/\binnerHTML\b/);
    expect(scriptBody).not.toMatch(/\bouterHTML\b/);
    expect(scriptBody).not.toMatch(/\binsertAdjacentHTML\b/);
    expect(scriptBody).not.toMatch(/\bdocument\.write\b/);
    expect(scriptBody).not.toMatch(/\.style\./);
    expect(scriptBody).not.toMatch(/setAttribute\s*\(\s*["']style["']/i);
  });

  test('script parses cleanly and inlines PHASE_LABELS and PHASE_STEPS matching phase-labels.mjs', () => {
    const [scriptBody] = extractTagBodies(MAINTENANCE_PAGE_HTML, 'script');
    expect(scriptBody).toBeTruthy();
    // Parse check: throws SyntaxError if the emitted script is malformed.
    expect(() => new Function(scriptBody!)).not.toThrow();

    const labelsMatch = /const PHASE_LABELS = (\{[\s\S]*?\});/.exec(scriptBody!);
    expect(labelsMatch).not.toBeNull();
    const inlineLabels = JSON.parse(labelsMatch![1]!) as Record<string, string>;
    expect(inlineLabels).toEqual(PHASE_LABELS);

    const stepsMatch = /const PHASE_STEPS = (\[[\s\S]*?\]);/.exec(scriptBody!);
    expect(stepsMatch).not.toBeNull();
    const inlineSteps = JSON.parse(stepsMatch![1]!) as unknown[];
    expect(inlineSteps).toEqual(PHASE_STEPS);

    expect(scriptBody).toContain('/api/update/status');
    expect(scriptBody).toContain('/settings#updates');
    expect(scriptBody).toContain('Soldeck is back, on version ');
  });
});
