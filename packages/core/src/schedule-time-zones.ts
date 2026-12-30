/**
 * The time zone a Job's schedule runs in. Cloud Scheduler takes a name from the tz database
 * (https://docs.cloud.google.com/scheduler/docs/reference/rest/v1/projects.locations.jobs, `timeZone`)
 * and reads the cron fields as wall-clock time there, so daylight saving moves the run with the clock.
 * A Job without one runs in Etc/UTC, as every Job did before it could be chosen.
 */
export const DEFAULT_SCHEDULE_TIME_ZONE = 'Etc/UTC';

/** Names that mean the default. Stored as nothing, so equal settings compare equal. */
const DEFAULT_NAMES = new Set([DEFAULT_SCHEDULE_TIME_ZONE, 'UTC']);

/**
 * The shape of a tz database name: one to three parts, each starting with a capital letter
 * (Europe/Berlin, America/Argentina/Buenos_Aires, Etc/GMT+5, EST5EDT). It refuses what the
 * JavaScript time zone check would take but Cloud Scheduler would not: UTC offsets such as +01:00,
 * and names in the wrong case such as europe/berlin.
 */
const TZ_NAME = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*){0,2}$/;

let cachedZones: readonly string[] | undefined;

/**
 * Every time zone a schedule may be set to, sorted: the names this Node.js knows plus Etc/UTC.
 * For pickers; the check (`scheduleTimeZoneProblem`) does not depend on this list, because the list
 * leaves out older alias names that Cloud Scheduler still takes, and differs a little between
 * Node.js versions.
 */
export function scheduleTimeZones(): readonly string[] {
  cachedZones ??= [...new Set([...Intl.supportedValuesOf('timeZone'), DEFAULT_SCHEDULE_TIME_ZONE])]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return cachedZones;
}

/** True when the JavaScript time zone data knows the name. */
function knownZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * Why Cloud Scheduler would refuse this schedule time zone, in a sentence, or null. Checked by
 * building a date formatter in the zone rather than by looking it up in `scheduleTimeZones()`, so
 * an alias such as US/Eastern is accepted on every Node.js version and operating system.
 */
export function scheduleTimeZoneProblem(value: unknown): string | null {
  const example = 'for example Europe/Berlin or America/New_York';
  if (typeof value !== 'string' || value.trim() === '') return `Enter a time zone name, ${example}.`;
  const name = value.trim();
  if (name.length > 64 || !TZ_NAME.test(name) || !knownZone(name)) {
    return `${name.length > 64 ? 'That' : `"${name}"`} is not a time zone name Cloud Scheduler knows. Enter one, ${example}.`;
  }
  return null;
}

/**
 * The time zone a Job stores: undefined for the default (missing, Etc/UTC or UTC), otherwise the
 * name, spelt as in `scheduleTimeZones()` when only its case differs. Throws nothing: call
 * `scheduleTimeZoneProblem` first.
 */
export function storedScheduleTimeZone(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (DEFAULT_NAMES.has(name)) return undefined;
  const lower = name.toLowerCase();
  return scheduleTimeZones().find(zone => zone.toLowerCase() === lower) ?? name;
}

/** The time zone a Job's schedule runs in: its own, or Etc/UTC. */
export function jobScheduleTimeZone(spec: { timeZone?: unknown }): string {
  return typeof spec.timeZone === 'string' && spec.timeZone ? spec.timeZone : DEFAULT_SCHEDULE_TIME_ZONE;
}
