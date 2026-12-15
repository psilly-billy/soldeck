import { describe, expect, test } from 'vitest';
import { cronScheduleProblem } from '../packages/core/src/cron-schedule';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import { initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';

// Each schedule below was sent to Cloud Scheduler on a real project (gcloud scheduler jobs update).
// Refused ones were answered "INVALID_ARGUMENT: The provided schedule or timezone are invalid."
// The step limits of month, day of month and day of week, and a date that never exists together with
// a day of week, were sent with gcloud scheduler jobs create http.
const ACCEPTED = [
  '0 3 * * *', '0 3 * * 7', '0 3 * * 0-7', '*/15 0-23/2 1-31 1-12 0-6', '1,2,3 * * * *', '*/59 * * * *',
  '0 3 29 2 *', '0 3 31 4,5 *', '5/10 * * * *', '1-5/2 * * * *',
  '0 0 1 */12 *', '0 0 */31 * *', '0 3 * * */7',
];
const REFUSED = [
  '5-1 * * * *', '*/0 * * * *', '0 3 31 2 *', '60 * * * *', '0 24 * * *', '0 3 0 * *', '0 3 * 0 *', '0-59/61 * * * *',
  '*/60 * * * *', '0 */24 * * *', '0 3 30 2 *', '0 3 31 4 *',
  '0 0 1 */13 *', '0 0 */32 * *', '0 3 * * */8', '0 3 31 4 1', '0 3 30 2 1',
  // Refused when an apply sent it, after the Job and its service accounts were made.
  '99 99 * * *',
];

describe('cron schedules as Cloud Scheduler accepts them', () => {
  test.each(ACCEPTED)('accepts %s', schedule => {
    expect(cronScheduleProblem(schedule)).toBeNull();
  });

  test.each(REFUSED)('refuses %s', schedule => {
    expect(cronScheduleProblem(schedule)).toEqual(expect.any(String));
  });

  test('says which field is wrong, and why a date that never exists is refused', () => {
    expect(cronScheduleProblem('99 99 * * *')).toBe('The minute "99" is not valid in a cron schedule. Use numbers from 0 to 59, ' +
      'ranges such as 1-5, lists such as 1,15 and steps such as */15; for example 0 2 * * * (every day at 02:00).');
    expect(cronScheduleProblem('0 3 31 4 *')).toBe('The day of month "31" never falls in the month "4". Cloud Scheduler refuses such a date, ' +
      'also together with a day of week. Choose a date that exists.');
    expect(cronScheduleProblem('0 3 * * MON')).toBe('The day of week "MON" uses a name. Soldeck takes numbers only: use 0 to 7 (0 and 7 are Sunday); ' +
      'for example 0 2 * * * (every day at 02:00).');
    expect(cronScheduleProblem('0 3 * *')).toBe('Enter a five-field cron schedule, for example 0 2 * * * (every day at 02:00).');
  });

  test('a Job saved with a schedule Cloud Scheduler accepts can still be edited', () => {
    const saved = { name: 'yearly', cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 0 1 */12 *' };
    expect(parseJobSpec({ ...saved, memoryPreset: '1Gi' })).toMatchObject({ schedule: '0 0 1 */12 *', memoryPreset: '1Gi' });
  });

  test('a Job with a schedule Cloud Scheduler refuses is refused when it is saved, in the form and on the server', () => {
    const job = { name: 'nightly', cpuPreset: '1', memoryPreset: '512Mi' };
    expect(() => parseJobSpec({ ...job, schedule: '99 99 * * *' })).toThrow('The minute "99" is not valid');
    expect(parseJobSpec({ ...job, schedule: ' 0 3 * * 7 ' })).toMatchObject({ schedule: '0 3 * * 7' });
    const form = { ...initialValues(), name: 'nightly', schedule: '99 99 * * *' };
    expect(validate('job', form)).toContain('The minute "99" is not valid');
    expect(validate('job', { ...form, schedule: '0 3 * * 7' })).toBeNull();
  });
});
