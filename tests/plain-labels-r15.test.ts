import { describe, expect, it } from 'vitest';
import { locationTypeLabel, publicAccessPreventionLabel, storageClassLabel } from '../apps/web/src/lib/bucket-labels';

// N8/L7: the bucket Overview shows plain words instead of raw Cloud Storage enums.
describe('bucket overview labels', () => {
  it('turns raw enums into plain words', () => {
    expect(storageClassLabel('STANDARD')).toBe('Standard');
    expect(storageClassLabel('NEARLINE')).toMatch(/^Nearline/);
    expect(storageClassLabel(null)).toBe('Unknown');
    expect(storageClassLabel('SOMETHING_NEW')).toBe('Something new');
    expect(publicAccessPreventionLabel('enforced')).toBe('On: nothing in this bucket can be public');
    expect(publicAccessPreventionLabel('inherited')).toBe('Follows the project setting');
    expect(publicAccessPreventionLabel(undefined)).toBe('Follows the project setting');
    expect(locationTypeLabel('multi-region')).toBe('multiple regions');
    expect(locationTypeLabel(null)).toBeNull();
  });
});
