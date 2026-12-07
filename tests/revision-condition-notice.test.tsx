// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ObservedCondition } from '../packages/core/src/external-resources';
import {
  RevisionConditionNotice, revisionConditionView,
} from '../apps/web/src/components/services/service-traffic-controls';

afterEach(cleanup);

const retired: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', reason: 'Retired', message: 'Revision retired.' };
const retiredMessageOnly: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', message: 'Revision retired.' };
const ready: ObservedCondition = { type: 'Ready', state: 'CONDITION_SUCCEEDED' };

describe('revision condition notice', () => {
  test('shows a retired revision at 0% traffic as neutral, not as a failed condition', () => {
    for (const condition of [retired, retiredMessageOnly]) {
      expect(revisionConditionView([ready, condition], 0)).toEqual({ failures: [], notServing: true });
    }
    render(<RevisionConditionNotice conditions={[ready, retired]} trafficPercent={0} />);
    expect(screen.getByText('Not serving traffic')).toBeTruthy();
    expect(screen.queryByText('Revision condition failed')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('keeps real failures as failures', () => {
    const notReady: ObservedCondition = { type: 'Ready', state: 'CONDITION_FAILED', reason: 'HealthCheckContainerError', message: 'Container failed.' };
    const unhealthy: ObservedCondition = { type: 'ContainerHealthy', state: 'False', message: 'Probe failed.' };
    expect(revisionConditionView([notReady, unhealthy, retired], 0)).toEqual({ failures: [notReady, unhealthy], notServing: true });
    render(<RevisionConditionNotice conditions={[notReady, retired]} trafficPercent={0} />);
    expect(screen.getByRole('alert').textContent).toContain('Ready (HealthCheckContainerError): Container failed.');
    expect(screen.getByRole('alert').textContent).not.toContain('Revision retired');
    expect(screen.queryByText('Not serving traffic')).toBeNull();
  });

  test('a retired revision that still receives traffic, or another Active failure, stays a failure', () => {
    expect(revisionConditionView([retired], 25).failures).toEqual([retired]);
    const otherActive: ObservedCondition = { type: 'Active', state: 'CONDITION_FAILED', reason: 'ContainerMissing', message: 'Image not found.' };
    expect(revisionConditionView([otherActive], 0)).toEqual({ failures: [otherActive], notServing: false });
  });

  test('renders nothing for a healthy revision', () => {
    const { container } = render(<RevisionConditionNotice conditions={[ready]} trafficPercent={100} />);
    expect(container.textContent).toBe('');
  });
});
