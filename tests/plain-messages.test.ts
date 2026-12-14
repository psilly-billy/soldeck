import { describe, expect, it } from 'vitest';
import { KNOWN_STORED_MESSAGES, plainMessage } from '../apps/web/src/lib/plain-messages';
import { errorMessage } from '../apps/web/src/lib/api';
import { cleanRecoveryError, recoverySummary } from '../apps/web/src/components/workspace/recovery-summary';
import { liveItemFromTeardown } from '../apps/web/src/components/workspace/model';
import { describeStateLock } from '../packages/gcp/src/tofu-state-lock';

/** Engine words an operator should not see in a mapped message. */
const ENGINE = /OpenTofu|\btofu\b|terraform|state bucket|install marker|saved plan|plan bundle|backend lock|executor lease|reconcil|\bdrift\b|Create a (?:new|fresh) plan|Re-plan/i;

describe('plainMessage', () => {
  it('maps the stored "abandoned plan" message to plain words', () => {
    expect(plainMessage('Saved OpenTofu plan was abandoned. Create a new plan.'))
      .toBe('This change preview was discarded. Start the change again to get a new preview.');
  });

  it('leaves no engine words in any known stored message', () => {
    for (const stored of KNOWN_STORED_MESSAGES) {
      const plain = plainMessage(stored);
      expect(plain, stored).not.toBe(stored);
      // The one deliberate exception: the operator has to install OpenTofu, so it is named.
      if (stored === 'The OpenTofu CLI is unavailable on this worker.') {
        expect(plain).toContain('Install OpenTofu');
        continue;
      }
      expect(plain, `${stored} → ${plain}`).not.toMatch(ENGINE);
    }
  });

  it('replaces a known sentence inside a longer message and keeps the rest', () => {
    expect(plainMessage('The state move stopped: The OpenTofu backend lock is held.. Nothing was changed.'))
      .toBe("The state move stopped: The lock on this environment's records is still held.. Nothing was changed.");
  });

  it('rewrites templates with names and codes', () => {
    expect(plainMessage('OpenTofu destroy completed for Environment "staging".')).toBe('Removed every resource in environment "staging".');
    expect(plainMessage('Could not verify serving revisions before OpenTofu apply (HTTP 503).'))
      .toBe('Could not check the serving revisions before making the change (HTTP 503).');
    expect(plainMessage('OpenTofu apply failed: Error 403: caller lacks permission run.services.create'))
      .toBe('The change could not be made. Details: Error 403: caller lacks permission run.services.create');
  });

  it('softens engine phrases in messages it does not know', () => {
    expect(plainMessage('soldeck-operator is not allowed to create the state bucket.'))
      .toBe('soldeck-operator is not allowed to create the records bucket.');
    expect(plainMessage('Something new happened. Create a fresh plan.')).toBe('Something new happened. Start the change again.');
  });

  it('passes unknown and raw Google errors through unchanged', () => {
    const google = 'googleapi: Error 409: The instance or operation is not in an appropriate state to handle the request., invalidState';
    expect(plainMessage(google)).toBe(google);
    expect(plainMessage('Cloud Build failed at step 2.')).toBe('Cloud Build failed at step 2.');
  });

  it('keeps null, undefined and empty values as they are', () => {
    expect(plainMessage(null)).toBeNull();
    expect(plainMessage(undefined)).toBeUndefined();
    expect(plainMessage('')).toBe('');
  });

  it('is idempotent', () => {
    for (const stored of KNOWN_STORED_MESSAGES) {
      const once = plainMessage(stored);
      expect(plainMessage(once), stored).toBe(once);
    }
  });
});

describe('the records lock message from the worker', () => {
  it('keeps who took the lock, when, its lock ID and how to release it', () => {
    const lock = { bytes: Buffer.from(JSON.stringify({ Operation: 'OperationTypePlan', Who: 'someone@build-host', Created: '2026-12-09T14:01:00Z' })), generation: '1765276860123456' };
    const worker = describeStateLock('records-bucket', 'soldeck/org-1/env-1/default.tflock', lock, 'this-host');
    const shown = plainMessage(`OpenTofu apply outcome is unknown. ${worker}`);
    expect(shown).not.toContain('Another run was still working');
    expect(shown).toContain("The lock on this environment's records is still held. OpenTofu on another computer took it for a plan at 2026-12-09 14:01 UTC; its lock ID is 1765276860123456.");
    expect(shown).toContain('"tofu force-unlock -force 1765276860123456"');
    expect(shown).toContain('gs://records-bucket/soldeck/org-1/env-1/default.tflock if its generation is still 1765276860123456');
    expect(plainMessage(shown)).toBe(shown);
  });
});

describe('render paths use plainMessage', () => {
  it('API errors shown through errorMessage()', () => {
    expect(errorMessage(new Error('Apply requires a saved plan and completed confirmation.'), 'fallback'))
      .toBe('Approve the change preview before it can be applied.');
    expect(errorMessage(null, 'fallback')).toBe('fallback');
  });

  it('the recovery panel', () => {
    expect(cleanRecoveryError('OpenTofu apply outcome is unknown. Recovery is required. The OpenTofu executor still holds a live lease.'))
      .toBe('Another run is still working on this environment.');
    // Classification still uses the recorded wording.
    const summary = recoverySummary({
      errorMessage: 'OpenTofu apply outcome is unknown. The OpenTofu backend lock is held.',
      subject: 'the Bucket media', verbing: 'creating', lookup: () => undefined,
    });
    expect(summary.headline).toContain("the lock on this environment's records was still held");
    const lease = recoverySummary({
      errorMessage: 'OpenTofu apply outcome is unknown. The OpenTofu executor still holds a live lease.',
      subject: 'the Bucket media', verbing: 'creating', lookup: () => undefined,
    });
    expect(lease.headline).toContain('another run still seemed to be working');
    expect(summary.fullError).toBe("The lock on this environment's records is still held.");
  });

  it('a teardown card with a legacy stored recovery reason', () => {
    const item = liveItemFromTeardown({
      id: 't1', status: 'recovery_required', recoveryReason: 'This teardown predates saved plans. Create a fresh plan to continue.',
      errorMessage: null, destroyPreview: null, postAuditItems: [], createdAt: '2026-12-01T00:00:00Z', completedAt: null,
    } as never, { name: 'staging', protectionTier: 'standard' });
    expect(item.errorMessage).toBe('This teardown was prepared by an older version of Soldeck. Prepare the teardown again.');
  });
});

describe('database change messages', () => {
  /** Words that describe Soldeck's internals rather than what happened to the database. */
  const DATABASE_JARGON = /mutation|cutover|reconcil|digest|\block\b|lease|executor|backend state|checkpoint/i;

  it('maps stored and worker database messages to plain words', () => {
    const cases: Array<[string, string]> = [
      ['Cancelled before cutover approval.', 'Cancelled before the switch-over was approved.'],
      ['Database mutation not found.', 'This database change was not found.'],
      ['Cloud SQL operation does not match this mutation.', 'That Cloud SQL operation does not match this database change.'],
      ['Cloud SQL operation principal is missing or does not match this mutation.',
        'The account that ran that Cloud SQL operation is missing or does not match this database change.'],
      ['This structural change is held for a prepared database password cutover and must be released via database cutover approval.',
        'This change is waiting for a prepared database password switch-over. Approve the switch-over on the database page to continue.'],
      ['Reverification requires an apply checkpoint and persisted backend state.',
        'Soldeck has no saved progress for this change, so it cannot check it again.'],
    ];
    for (const [stored, plain] of cases) {
      expect(plainMessage(stored), stored).toBe(plain);
      expect(plainMessage(plain), stored).toBe(plain);
      expect(plain).not.toMatch(DATABASE_JARGON);
    }
  });

  it('softens "database administration mutation" inside longer lock messages', () => {
    expect(plainMessage('This Environment has an active database administration mutation.'))
      .toBe('This Environment has an active database change.');
    expect(plainMessage('Cannot tear down an Environment while a database administration mutation is active.'))
      .toBe('Cannot tear down an Environment while a database change is active.');
    expect(plainMessage('This Cloud SQL instance name has an active database operation or administration mutation.'))
      .toBe('This Cloud SQL instance name has an active database operation or database change.');
  });

  it('API errors from the database recovery panel go through the mapping', () => {
    expect(errorMessage(new Error('Database mutation not found.'), 'fallback')).toBe('This database change was not found.');
  });
});
