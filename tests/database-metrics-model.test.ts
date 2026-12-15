import { describe, expect, test } from 'vitest';
import { buildCloneRequestPayload, describeRecoveryWindow } from '../apps/web/src/components/workspace/database-manage-model';
import {
  buildSparklineGeometry,
  DATABASE_METRIC_CARD_META,
  formatMetricValue,
} from '../apps/web/src/components/workspace/database-metrics-model';

describe('Metrics presentation, sparklines, and PITR clone UI helpers', () => {
  test('formats ratios as percentages in presentation and labels num_backends as Connections', () => {
    expect(DATABASE_METRIC_CARD_META.connections.label).toBe('Connections');
    expect(DATABASE_METRIC_CARD_META.connections.label.toLowerCase()).not.toContain('active queries');
    // Plain descriptions: no Cloud Monitoring terms.
    for (const meta of Object.values(DATABASE_METRIC_CARD_META)) {
      expect(meta.description).not.toMatch(/aligned|num_backends/i);
    }

    expect(formatMetricValue(0.245, 'ratio')).toBe('24.5%');
    expect(formatMetricValue(1, 'ratio')).toBe('100%');
    expect(formatMetricValue(14, 'count')).toBe('14');
    expect(formatMetricValue(1.25, 'seconds')).toBe('1.25s');
    expect(formatMetricValue(null, 'ratio')).toBe('—');
  });

  test('buildSparklineGeometry handles empty, single-point, flat, and gapped multi-point series without NaN', () => {
    expect(buildSparklineGeometry([]).kind).toBe('empty');

    const single = buildSparklineGeometry([
      { timestamp: '2026-11-27T11:30:00.000Z', value: 0.42 },
    ]);
    expect(single.kind).toBe('single');
    if (single.kind === 'single') {
      expect(Number.isFinite(single.point.x)).toBe(true);
      expect(Number.isFinite(single.point.y)).toBe(true);
    }

    const flat = buildSparklineGeometry([
      { timestamp: '2026-11-27T11:00:00.000Z', value: 5 },
      { timestamp: '2026-11-27T11:30:00.000Z', value: 5 },
      { timestamp: '2026-11-27T12:00:00.000Z', value: 5 },
    ]);
    expect(flat.kind).toBe('flat');
    if (flat.kind === 'flat') {
      expect(flat.polyline).not.toContain('NaN');
      expect(flat.points.every(p => p.y === flat.y)).toBe(true);
    }

    // Gapped series splits into separate segments across missing alignment intervals (including isolated single-point islands).
    const gapped = buildSparklineGeometry(
      [
        { timestamp: '2026-11-27T11:00:00.000Z', value: 0.1 },
        { timestamp: '2026-11-27T11:05:00.000Z', value: 0.5 },
        { timestamp: '2026-11-27T11:30:00.000Z', value: 0.7 },
        { timestamp: '2026-11-27T11:55:00.000Z', value: 0.8 },
        { timestamp: '2026-11-27T12:00:00.000Z', value: 0.9 },
      ],
      220,
      56,
      {
        startTime: '2026-11-27T11:00:00.000Z',
        endTime: '2026-11-27T12:00:00.000Z',
        alignmentPeriodSeconds: 300,
      },
    );
    expect(gapped.kind).toBe('line');
    if (gapped.kind === 'line') {
      expect(gapped.segments).toHaveLength(3);
      expect(gapped.segments[0]).toHaveLength(2);
      expect(gapped.segments[1]).toHaveLength(1); // isolated sample island
      expect(gapped.segments[2]).toHaveLength(2);
      const gap1 = gapped.points[1].x - gapped.points[0].x;
      const gap2 = gapped.points[2].x - gapped.points[1].x;
      expect(gap2).toBeGreaterThan(gap1 * 3);
      expect(gapped.polyline).not.toContain('NaN');
    }
  });

  test('describeRecoveryWindow and buildCloneRequestPayload enforce UTC RFC3339 and omit pointInTime for current clones', () => {
    const unavailable = describeRecoveryWindow({ pointInTimeRecovery: false });
    expect(unavailable.available).toBe(false);
    expect(unavailable.badgeLabel).toBe('Point-in-time recovery off');

    const unknownBounds = describeRecoveryWindow({
      pointInTimeRecovery: true,
      recoveryWindow: {
        enabled: true,
        transactionLogRetentionDays: 7,
        earliestRecoveryTime: null,
        latestRecoveryTime: null,
        boundsSource: 'unknown',
        checkedAt: '2026-11-27T12:00:00.000Z',
      },
    });
    expect(unknownBounds.available).toBe(true);
    expect(unknownBounds.boundsHint).toBeNull();
    expect(unknownBounds.summary).toContain('unknown');

    const providerBounds = describeRecoveryWindow({
      pointInTimeRecovery: true,
      recoveryWindow: {
        enabled: true,
        transactionLogRetentionDays: 7,
        earliestRecoveryTime: '2026-11-20T12:00:00Z',
        latestRecoveryTime: '2026-11-27T11:59:00Z',
        boundsSource: 'provider',
        checkedAt: '2026-11-27T12:00:00.000Z',
      },
    });
    expect(providerBounds.available).toBe(true);
    expect(providerBounds.boundsHint).toContain('2026-11-20T12:00:00Z');

    // Ordinary clone omits pointInTime completely.
    const currentPayload = buildCloneRequestPayload({
      mode: 'current',
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-1',
      targetEnvironmentId: 'env-1',
      targetInstanceName: 'orders-copy',
      pointInTime: '2026-11-26T14:30:00Z',
    });
    expect('pointInTime' in currentPayload).toBe(false);

    // PITR clone preserves exact UTC RFC3339 string including fractional nanoseconds.
    const pitrPayload = buildCloneRequestPayload({
      mode: 'pitr',
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-1',
      targetEnvironmentId: 'env-1',
      targetInstanceName: 'orders-pitr',
      pointInTime: '2026-11-26T14:30:00.123456789Z',
      pitrEnabled: true,
    });
    expect(pitrPayload.pointInTime).toBe('2026-11-26T14:30:00.123456789Z');

    // Rejects timezone-free, local-offset, empty, and disabled-PITR requests.
    for (const badTs of ['', '2026-11-26T14:30:00', '2026-11-26T14:30:00+02:00', 'yesterday']) {
      expect(() =>
        buildCloneRequestPayload({
          mode: 'pitr',
          sourceOwnership: 'managed',
          sourceDatabaseId: 'db-1',
          targetEnvironmentId: 'env-1',
          targetInstanceName: 'orders-pitr',
          pointInTime: badTs,
          pitrEnabled: true,
        }),
      ).toThrow();
    }

    expect(() =>
      buildCloneRequestPayload({
        mode: 'pitr',
        sourceOwnership: 'managed',
        sourceDatabaseId: 'db-1',
        targetEnvironmentId: 'env-1',
        targetInstanceName: 'orders-pitr',
        pointInTime: '2026-11-26T14:30:00Z',
        pitrEnabled: false,
      }),
    ).toThrow(/not enabled/i);
  });
});
