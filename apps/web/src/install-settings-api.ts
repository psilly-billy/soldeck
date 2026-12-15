/**
 * GET   /api/install/settings  settings of this whole install: `{ costConfirmationUsd }`.
 * PATCH /api/install/settings  `{ costConfirmationUsd }`: Soldeck asks "Are you sure?" (warning
 *                              `high_cost`) before a change whose estimated fixed charges rise by more
 *                              than this many US dollars a month. Soldeck's records only.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import { InvalidCostConfirmationSetting } from '../../../packages/core/src/cost-confirmation';
import { readInstallSettings, updateInstallSettings, type InstallSettings } from '../../../packages/db/src/install-settings';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { readJsonBody } from './json-body';
import { getRuntime } from './runtime';

export interface InstallSettingsService {
  read(): Promise<InstallSettings>;
  update(input: unknown): Promise<InstallSettings>;
}

export type GetInstallSettingsService = (actor: ActorContext) => Promise<InstallSettingsService>;

export async function getInstallSettingsService(actor: ActorContext): Promise<InstallSettingsService> {
  const { pool } = await getRuntime();
  return {
    read: () => readInstallSettings(pool),
    update: input => updateInstallSettings(pool, actor, input),
  };
}

/** For the Settings page (already signed in): a plain read, never a write. */
export async function readSettingsOfInstall(): Promise<InstallSettings> {
  return readInstallSettings((await getRuntime()).pool);
}

const answer = (run: () => Promise<unknown>) => respond(run, {
  failure: 'Settings request failed. Try again.', code: 'internal_error',
  errors: error => error instanceof InvalidCostConfirmationSetting
    ? jsonNoStore({ error: error.message, code: 'invalid_setting' }, { status: error.status }) : null,
});

export function installSettingsRoute(get: GetInstallSettingsService = getInstallSettingsService) {
  return {
    detail(request: Request) {
      return answer(async () => (await get(await authorizeRequest(request))).read());
    },
    update(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).update(await readJsonBody(request));
      });
    },
  };
}
