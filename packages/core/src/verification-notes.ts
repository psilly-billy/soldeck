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
