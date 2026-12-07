// @vitest-environment jsdom
/**
 * L14: CPU, memory and disk tiles turn amber when usage is high and red when it is very high,
 * with a text cue ("High", "Very high") so colour is not the only signal.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseMetricSeries, DatabaseMetricsResponse } from '../packages/core/src/database-metrics';
import {
  DATABASE_METRIC_THRESHOLDS, databaseMetricLevel,
} from '../apps/web/src/components/workspace/database-manage-model';
import { DatabaseMetricsPanel } from '../apps/web/src/components/workspace/database-metrics-panel';

const series = (key: DatabaseMetricSeries['key'], current: number | null, extra: Partial<DatabaseMetricSeries> = {}): DatabaseMetricSeries => ({
  key, unit: key === 'connections' ? 'count' : key === 'replicationLag' ? 'seconds' : 'ratio', status: 'ok',
  points: current === null ? [] : [{ timestamp: '2026-12-05T10:00:00.000Z', value: current }],
  current, currentAt: '2026-12-05T10:00:00.000Z', min: current, avg: current, max: current, ...extra,
});

describe('databaseMetricLevel', () => {
  it('uses the named thresholds, inclusive at each limit', () => {
    for (const key of ['cpu', 'memory', 'disk'] as const) {
      const { warning, critical } = DATABASE_METRIC_THRESHOLDS[key];
      expect(warning).toBeLessThan(critical);
      expect(databaseMetricLevel(series(key, warning - 0.01)).level).toBe('normal');
      expect(databaseMetricLevel(series(key, warning))).toMatchObject({ level: 'warning', tone: 'warning', label: 'High' });
      expect(databaseMetricLevel(series(key, critical))).toMatchObject({ level: 'critical', tone: 'danger', label: 'Very high' });
    }
  });

  it('gives disk its own advice', () => {
    expect(databaseMetricLevel(series('disk', 0.97)).hint).toBe('97.0% in use. Add storage before the disk fills up.');
    expect(databaseMetricLevel(series('cpu', 0.97)).hint).toBe('97.0% in use. Consider a larger instance size.');
  });

  it('never flags other metrics or missing data', () => {
    expect(databaseMetricLevel(series('connections', 5000)).level).toBe('normal');
    expect(databaseMetricLevel(series('replicationLag', 999)).level).toBe('normal');
    expect(databaseMetricLevel(series('cpu', null)).level).toBe('normal');
    expect(databaseMetricLevel(series('cpu', 0.99, { status: 'error' })).level).toBe('normal');
  });
});

describe('metric tiles', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('shows High and Very high on the tiles that need it', async () => {
    const response: DatabaseMetricsResponse = {
      databaseId: 'db-1', window: '1h', startTime: '2026-12-05T09:00:00.000Z', endTime: '2026-12-05T10:00:00.000Z',
      alignmentPeriodSeconds: 60, fetchedAt: '2026-12-05T10:00:00.000Z',
      series: [series('cpu', 0.4), series('memory', 0.9), series('disk', 0.93), series('connections', 12)],
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
    render(<DatabaseMetricsPanel databaseId="db-1" />);
    await waitFor(() => expect(document.querySelector('[data-metric="disk"]')).toBeTruthy());
    const tile = (key: string) => document.querySelector(`[data-metric="${key}"]`) as HTMLElement;
    expect(tile('cpu').dataset.metricLevel).toBe('normal');
    expect(tile('memory').dataset.metricLevel).toBe('warning');
    expect(tile('disk').dataset.metricLevel).toBe('critical');
    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.getByText('Very high')).toBeTruthy();
    expect(tile('cpu').textContent).not.toMatch(/High/);
  });
});
