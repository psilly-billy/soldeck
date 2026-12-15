/**
 * A five-field cron schedule as Cloud Scheduler accepts it, checked before anything is planned, so
 * a schedule Google would refuse is refused when it is saved instead of failing part-way through an
 * apply ("The provided schedule or timezone are invalid").
 *
 * The rules are the answers Cloud Scheduler gave on a real project:
 * - Fields: minute 0-59, hour 0-23, day of month 1-31, month 1-12, day of week 0-7 (0 and 7 are Sunday).
 * - Each field is a list (`1,2,3`) of `*`, a number, a range `a-b` (a <= b), each optionally with a
 *   step `/n`. `5/10` (from 5, every 10) is accepted.
 * - A step is 1 or more and at most the field's highest value: `*\/59` is a valid minute step,
 *   `*\/60` and `0-59/61` are not, nor `*\/24` for hours; `*\/12` is a valid month step and `*\/13`
 *   is not, `*\/31` a valid day of month step and `*\/32` is not, `*\/7` a valid day of week step and
 *   `*\/8` is not.
 * - A date that never exists is refused: `31 4` (31 April), `30 2`, also together with a day of
 *   week (`0 3 31 4 1`, `0 3 30 2 1`), although unix cron would run those on that day of week.
 *   `29 2` is accepted, and so is `31 4,5` (31 May exists).
 * Names (`MON`, `JAN`) are not accepted here: Soldeck takes numbers only.
 */

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
] as const;

/** Days in each month, counting 29 February (Cloud Scheduler accepts it). */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The values a field matches, or null when Cloud Scheduler would refuse it. */
function fieldValues(text: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) return null;
    const [, first, last, stepText] = match;
    if (first === '*' && last !== undefined) return null;
    const start = first === '*' ? min : Number(first);
    const end = last !== undefined ? Number(last) : first === '*' || stepText !== undefined ? max : start;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (start < min || end > max || start > end || step < 1 || step > max) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/** Why Cloud Scheduler would refuse `schedule`, in a sentence, or null when it accepts it. */
export function cronScheduleProblem(schedule: string): string | null {
  const example = 'for example 0 2 * * * (every day at 02:00)';
  const parts = schedule.trim().split(/\s+/);
  if (schedule.length > 128 || parts.length !== FIELDS.length) return `Enter a five-field cron schedule, ${example}.`;
  const values: Set<number>[] = [];
  for (const [index, field] of FIELDS.entries()) {
    const matched = fieldValues(parts[index]!, field.min, field.max);
    if (!matched && /[a-z]/i.test(parts[index]!)) {
      return `The ${field.name} "${parts[index]}" uses a name. Soldeck takes numbers only: use ${field.min} to ${field.max}` +
        `${field.name === 'day of week' ? ' (0 and 7 are Sunday)' : ''}; ${example}.`;
    }
    if (!matched) {
      return `The ${field.name} "${parts[index]}" is not valid in a cron schedule. Use numbers from ${field.min} to ${field.max}, ` +
        `ranges such as 1-5, lists such as 1,15 and steps such as */${field.name === 'minute' ? 15 : 2}; ${example}.`;
    }
    values.push(matched);
  }
  const [, , days, months] = values;
  if (![...months!].some(month => [...days!].some(day => day <= MONTH_DAYS[month - 1]!))) {
    return `The day of month "${parts[2]}" never falls in the month "${parts[3]}". Cloud Scheduler refuses such a date, also together with a day of week. Choose a date that exists.`;
  }
  return null;
}
