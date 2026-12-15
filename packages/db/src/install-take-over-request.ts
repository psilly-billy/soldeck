/**
 * A take-over request (`takeOverInstall` in install-identity.ts): how it is written, and the
 * warning it asks to confirm first. Pure: no database.
 */
import { LIVE_INSTALL_WINDOW_HOURS, type InstallIdentitySummary } from '../../core/src/install-identity';

/** The `copied_database` warning for a one-click take-over while another install was seen recently. */
export function liveInstallWarning(live: NonNullable<InstallIdentitySummary['liveInstall']>): string {
  const environments = live.environmentCount === 1 ? 'one of these environments' : `${live.environmentCount} of these environments`;
  return `Another Soldeck install was seen running on ${environments} at ${live.lastSeenAt} (within the last ${live.windowHours} hours), so it may still be running. ` +
    'If it is, both installs may change the same resources. Continue only if it has stopped for good.';
}

/** The same warning when the other install was seen only on Environments the account cannot be told about. */
export const LIVE_INSTALL_ELSEWHERE_WARNING =
  `Another Soldeck install was seen running with this previous install id in the last ${LIVE_INSTALL_WINDOW_HOURS} hours, ` +
  "so it may still be running, and taking it over also covers environments in projects this account cannot reach " +
  "(ending any 'No, this is a copy' answer recorded for them). " +
  'If the original install is still running, both installs may change the same resources. Continue only if it has stopped for good.';

/** Warning when a take-over covers Environments in projects the acting account cannot reach. */
export const HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING =
  'Taking over this previous install id also covers environments in projects this account cannot reach, ' +
  "and ends any 'No, this is a copy' answer recorded for them. " +
  'Continue only if the original install has stopped for good.';

const HIDDEN_ENVIRONMENTS_TAKE_OVER_NOTE =
  "This also covers environments in projects this account cannot reach, and ends any 'No, this is a copy' answer recorded for them.";

/**
 * How to take over:
 * - `{ all: true, expectedInstallIds? }`: the one-click answer "Yes, this install replaces the
 *   original". Takes over every previous install id at once. While another install was seen
 *   recently on one of those environments it asks first (warning `copied_database`, HTTP 409
 *   `confirmation_required`; `confirmOverrides: ["copied_database"]` proceeds). `expectedInstallIds`,
 *   when given, must be exactly the candidates the user was shown.
 * - a string, or `{ previousInstallId }`: the typed confirmation, for one previous install id, in
 *   full or by the 8-character short form shown on screen. Allowed even when another install was
 *   seen recently: typing the id is the explicit confirmation.
 */
export type InstallTakeOverRequest =
  | string
  | { all: true; expectedInstallIds?: readonly string[] }
  | { previousInstallId: string };

export function parseTakeOverRequest(input: unknown):
  { mode: 'all'; expected: string[] | null } | { mode: 'typed'; typed: string } {
  if (typeof input === 'string') return { mode: 'typed', typed: input.trim().toLowerCase() };
  const body = (input && typeof input === 'object' ? input : {}) as { all?: unknown; expectedInstallIds?: unknown; previousInstallId?: unknown };
  if (body.all === true) {
    const expected = Array.isArray(body.expectedInstallIds)
      ? body.expectedInstallIds.filter((id): id is string => typeof id === 'string').map(id => id.trim().toLowerCase())
      : null;
    return { mode: 'all', expected };
  }
  return { mode: 'typed', typed: typeof body.previousInstallId === 'string' ? body.previousInstallId.trim().toLowerCase() : '' };
}

export function takeOverWarning(
  mode: 'all' | 'typed',
  liveVisible: InstallIdentitySummary['liveInstall'],
  hasHiddenLive: boolean,
  hasHiddenEnvs: boolean,
): string | null {
  if (mode === 'all') {
    if (liveVisible) {
      return hasHiddenEnvs ? `${liveInstallWarning(liveVisible)} ${HIDDEN_ENVIRONMENTS_TAKE_OVER_NOTE}` : liveInstallWarning(liveVisible);
    }
    if (hasHiddenLive) return LIVE_INSTALL_ELSEWHERE_WARNING;
    if (hasHiddenEnvs) return HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING;
    return null;
  }
  // Typed mode: typing the id confirms visible live evidence shown on screen, but does not confirm
  // live evidence or environments out of reach that the caller was never shown.
  if (!liveVisible && hasHiddenLive) return LIVE_INSTALL_ELSEWHERE_WARNING;
  if (hasHiddenEnvs) return HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING;
  return null;
}
