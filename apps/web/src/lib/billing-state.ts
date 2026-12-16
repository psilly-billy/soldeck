/**
 * Whether a project can be charged, read from the billing connection the Cost & Billing tab shows.
 * Without an enabled billing account most Google Cloud APIs refuse to create anything, so the
 * Overview and the Deploy page say so before the user meets the failure.
 */
import type { CloudTargetBilling } from '@soldeck/core';

/** `disabled`: linked to a billing account that is closed or turned off. `unlinked`: no billing account. */
export type ProjectBillingOff = 'disabled' | 'unlinked';

/** How billing is off for the project, or null when it is on or Soldeck does not know. */
export function projectBillingOff(billing: Pick<CloudTargetBilling, 'connection'> | null | undefined): ProjectBillingOff | null {
  const connection = billing?.connection;
  if (!connection) return null;
  if (connection.status === 'unlinked') return 'unlinked';
  if (connection.status === 'available' && connection.data && !connection.data.billingEnabled) return 'disabled';
  return null;
}

/** A short title for the state. */
export function billingOffTitle(state: ProjectBillingOff): string {
  return state === 'unlinked' ? 'This project has no billing account' : 'Billing is turned off for this project';
}

/** What it means and what to do. */
export function billingOffDetail(state: ProjectBillingOff): string {
  return state === 'unlinked'
    ? 'Most deploys and new resources fail until you link a billing account. Cost & Billing links to the Google Cloud billing page where you do that.'
    : 'Its billing account is closed or turned off, so most deploys and new resources fail. Cost & Billing links to the Google Cloud billing page where you turn it on.';
}
