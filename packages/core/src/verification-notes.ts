/**
 * The connection check's notes (`diagnostics`) split into information and problems, for the
 * project card and the Connection panel. The check's first note says what the account can do in
 * the project (projectAccessSummary in packages/gcp/src/gcp-verification.ts): it is information,
 * often good news ("Your Google account has full control in …"), never a problem. Every other note
 * (an API that is off, a project that cannot be seen) is a problem. Pure: it reads the text only,
 * so notes stored before this split are read the same way.
 */
const ACCESS_SUMMARY = /^Your Google account (?:has full control in |can only look in |can change )/;

export function isVerificationInfo(note: string): boolean {
  return ACCESS_SUMMARY.test(note);
}

export function splitVerificationNotes(notes: readonly string[]): { info: string[]; problems: string[] } {
  return {
    info: notes.filter(isVerificationInfo),
    problems: notes.filter(note => !isVerificationInfo(note)),
  };
}

/** What each API Soldeck needs is for, as the connection check's note when it is off. */
export const API_OFF_NOTES = {
  'serviceusage.googleapis.com': 'Service Usage API is off: needed to see and turn on APIs.',
  'cloudresourcemanager.googleapis.com': 'Cloud Resource Manager API is off: needed to read the project and who can access it.',
  'run.googleapis.com': 'Cloud Run API is off: needed to deploy services and jobs.',
  'sqladmin.googleapis.com': 'Cloud SQL Admin API is off: needed for databases.',
  'secretmanager.googleapis.com': 'Secret Manager API is off: needed for secrets.',
  'storage.googleapis.com': 'Cloud Storage API is off: needed for buckets and for the private bucket where Soldeck keeps its records.',
} as const;

/**
 * The check could not read the list of APIs. Followed by Google's reason; stored notes of every
 * version start with it. Since the Service Usage API being off got its own note
 * (`API_OFF_NOTES['serviceusage.googleapis.com']`), it means Google did not answer (429, 5xx, no
 * network) or refused for another reason.
 */
export const APIS_UNREADABLE_NOTE = 'Soldeck could not see which Google Cloud APIs are on in this project.';
/** The same, because the account may not read the list: turning APIs on is not offered for that. */
const APIS_UNREADABLE_PERMISSION = /serviceusage\.services\.list/;
/**
 * Google's own words for an API that is off (reason SERVICE_DISABLED), as notes stored before the
 * Service Usage note existed carry them after APIS_UNREADABLE_NOTE.
 */
const SERVICE_DISABLED_TEXT = /\bSERVICE_DISABLED\b|\bhas not been used in project \S+ before or it is disabled\b|\(serviceusage\.googleapis\.com\) is turned off\b/i;
const SERVICE_USAGE = 'serviceusage.googleapis.com';

export interface NeededApis {
  /** The APIs the check reported off (Service Usage among them when it is off). */
  off: string[];
  /** The Service Usage API is off: which of the others are off cannot be known until it is on. */
  unknown: boolean;
  /** Google did not say which APIs are on, for another reason than Service Usage being off: check again. */
  unreadable: boolean;
}

/**
 * What the connection check's notes say about the APIs Soldeck needs: `off`, the APIs it reported
 * off; `unknown`, the Service Usage API is off, so nothing else can be known; `unreadable`, the
 * list could not be read for another reason (Google did not answer). Null when the notes report
 * none of these. A list the account may not read is not reported: someone who may not list APIs
 * is not offered to turn them on. Notes stored before the Service Usage note existed (Google's
 * SERVICE_DISABLED words after APIS_UNREADABLE_NOTE) are read as Service Usage being off.
 */
export function neededApisOff(notes: readonly string[]): NeededApis | null {
  const off = Object.entries(API_OFF_NOTES).filter(([, note]) => notes.includes(note)).map(([serviceName]) => serviceName);
  const failures = notes.filter(note => note.startsWith(APIS_UNREADABLE_NOTE) && !APIS_UNREADABLE_PERMISSION.test(note));
  const disabled = failures.some(note => SERVICE_DISABLED_TEXT.test(note.slice(APIS_UNREADABLE_NOTE.length)));
  if (disabled && !off.includes(SERVICE_USAGE)) off.unshift(SERVICE_USAGE);
  const unknown = off.includes(SERVICE_USAGE);
  const unreadable = !unknown && failures.length > 0;
  return off.length || unreadable ? { off, unknown, unreadable } : null;
}
