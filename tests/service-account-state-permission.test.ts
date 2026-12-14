/**
 * Disable and Enable on a service account need `iam.serviceAccounts.disable` / `.enable`. Both are
 * asked about in advance like the other single-control permissions: they belong to no capability,
 * and an answer cached before they were asked about never reads as "permission missing".
 */
import { describe, expect, test } from 'vitest';
import {
  ALL_CHECKED_PERMISSIONS, EXTRA_CHECKED_PERMISSIONS, GCP_CAPABILITIES, GCP_CAPABILITY_IDS,
  SERVICE_ACCOUNT_DISABLE_PERMISSION, SERVICE_ACCOUNT_ENABLE_PERMISSION, TEST_IAM_PERMISSIONS_BATCH,
  permissionGateReason, summarizeProjectAccess,
} from '../packages/core/src/gcp-permissions';
import { serviceAccountStatePermission } from '../apps/web/src/components/workspace/iam-model';

const STATE_PERMISSIONS = [SERVICE_ACCOUNT_DISABLE_PERMISSION, SERVICE_ACCOUNT_ENABLE_PERMISSION];

describe('service account Disable / Enable permissions', () => {
  test('are the real Google permission names and are asked about once, in one request', () => {
    expect(STATE_PERMISSIONS).toEqual(['iam.serviceAccounts.disable', 'iam.serviceAccounts.enable']);
    for (const permission of STATE_PERMISSIONS) {
      expect(EXTRA_CHECKED_PERMISSIONS).toContain(permission);
      expect(ALL_CHECKED_PERMISSIONS.filter(entry => entry === permission)).toHaveLength(1);
    }
    expect(ALL_CHECKED_PERMISSIONS.length).toBeLessThanOrEqual(TEST_IAM_PERMISSIONS_BATCH);
  });

  test('belong to no capability, so no level changes with or without them', () => {
    for (const id of GCP_CAPABILITY_IDS) {
      for (const permission of STATE_PERMISSIONS) {
        expect(GCP_CAPABILITIES[id].view).not.toContain(permission);
        expect(GCP_CAPABILITIES[id].manage).not.toContain(permission);
      }
    }
    const all = summarizeProjectAccess('shop', ALL_CHECKED_PERMISSIONS, null);
    const without = summarizeProjectAccess('shop', ALL_CHECKED_PERMISSIONS.filter(p => !STATE_PERMISSIONS.includes(p)), null);
    expect(without.level).toBe('full');
    expect(without.capabilities).toEqual(all.capabilities);
  });

  test('the button asks for the permission of the action it performs', () => {
    expect(serviceAccountStatePermission(false)).toBe('iam.serviceAccounts.disable');
    expect(serviceAccountStatePermission(true)).toBe('iam.serviceAccounts.enable');
  });

  test('an answer stored before the permissions were asked about does not block the button', () => {
    const reason = permissionGateReason({
      access: { granted: [], unknown: [...STATE_PERMISSIONS] },
      permission: SERVICE_ACCOUNT_DISABLE_PERMISSION,
      project: 'Shop',
    });
    expect(reason).toBeNull();
  });
});
