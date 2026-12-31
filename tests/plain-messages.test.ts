import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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

  // Stored by the worker, the database and the Google adapters before their wording was made plain;
  // rows are never rewritten, so each still has to read plainly.
  it.each([
    ['OpenTofu apply timed out: it ran longer than 90 minutes and was stopped, together with the programs it started. Check the resource in the Google Cloud console, then try again.',
      'Soldeck stopped making the change after 90 minutes: it took too long. The programs it started were stopped too. Check the resource in the Google Cloud console, then try again.'],
    ['OpenTofu state rm timed out: it ran longer than 5 minutes and was stopped, together with the programs it started.',
      'Soldeck stopped updating its records after 5 minutes: it took too long. The programs it started were stopped too.'],
    ['OpenTofu init was stopped before it finished.', 'Soldeck stopped getting ready for the change before it finished.'],
    ['OpenTofu verification found resources remaining: the teardown has not deleted 2 resources yet. Choose "Prepare teardown again" to make a new teardown preview of what is left.',
      'The check after the teardown found resources remaining: the teardown has not deleted 2 resources yet. Choose "Prepare teardown again" to make a new teardown preview of what is left.'],
    ['OpenTofu verification found resources remaining.', 'After the teardown, some resources were still in Google Cloud.'],
    ['Another executor acquired this saved plan.', 'Another run took over this change.'],
    ['This Environment already has an active structural change.', 'This environment already has a change in progress. Finish or discard it first.'],
    ['Cloud Run changed after submission. The rollout must be reconciled before it can continue.',
      'Cloud Run changed after Soldeck sent this rollout. Choose "Recheck rollout" to check the service before the rollout continues.'],
  ])('reads %s plainly', (stored, plain) => {
    expect(plainMessage(stored)).toBe(plain);
    expect(plainMessage(stored)).not.toMatch(ENGINE);
    expect(plainMessage(stored)).not.toMatch(/structural change|executor/i);
    // Idempotent: the plain text is never mapped again.
    expect(plainMessage(plain)).toBe(plain);
  });

  it('the worker and the Google adapters now write those messages plainly themselves', () => {
    const sources = [
      'apps/worker/src/tofu-command.ts', 'apps/worker/src/opentofu-destroy-runner.ts', 'apps/worker/src/opentofu-runner.ts',
      'packages/gcp/src/gcp-deployment-adapter.ts',
    ].map(file => readFileSync(join(process.cwd(), file), 'utf8')).join('\n');
    for (const leaked of ['timed out: it ran longer', 'OpenTofu verification found resources remaining', 'Another executor acquired',
      'must be reconciled']) {
      expect(sources).not.toContain(leaked);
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

  it('maps legacy recovery sentences cleanly without broken grammar', () => {
    const unknown = plainMessage('The OpenTofu state of this environment holds resources this records copy does not know: Cloud Storage bucket uploads.');
    expect(unknown).toBe("Soldeck's records of this environment hold resources this records copy does not know: Cloud Storage bucket uploads.");
    expect(unknown).not.toContain("The Soldeck's");
    expect(plainMessage(unknown)).toBe(unknown);

    const bucketMismatch = plainMessage("This environment's OpenTofu state is in gs://old-bucket, but this install keeps this project's records in gs://new-bucket. Soldeck never moves state during a rebuild, so it rebuilt nothing.");
    expect(bucketMismatch).toBe("Soldeck's records of this environment are in gs://old-bucket, but this install keeps this project's records in gs://new-bucket. Soldeck never moves its records during a rebuild, so it rebuilt nothing.");
    expect(plainMessage(bucketMismatch)).toBe(bucketMismatch);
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
    expect(shown).toContain('"Release the lock and check again"');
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

describe('internal words never reach the person using Soldeck', () => {
  /**
   * Words for Soldeck's own machinery. A message with one of them must be mapped by plainMessage
   * before it is shown, or be on the short list below with the reason it may keep the word.
   */
  const INTERNAL = /\blineage\b|\bexecutor\b|\blease\b|checkpoint|backend state|\bmutation\b|cutover|\bTicket \d+|reconcil|\bdigest\b/i;

  /** Messages that may keep an internal word, and why. */
  const ALLOWED: ReadonlyArray<readonly [RegExp, string]> = [
    // Answers to a script that sent a wrong request body: they name the field it must send.
    [/^Provide a valid preview digest/, 'request field for scripts'],
    [/^Provide exact mutationConfirmation/, 'request field for scripts'],
    [/^Provide a valid 64-character hex planDigest/, 'request field for scripts'],
    [/^Provide a verificationNote .* cutover\.$/, 'request field for scripts'],
    [/^Choose cutoverStrategy /, 'request field for scripts'],
    [/^Managed maintenance cutover requires/, 'names the cutoverStrategy value a script sent'],
    [/^Background job queue is unavailable for managed maintenance cutover\.$/, 'names the cutoverStrategy value a script sent'],
    // An image digest is what Google and Docker call the image's fingerprint.
    [/^An image digest is sha256:/, "Google's word"],
    [/^The candidate requires an immutable image digest\.$/, "Google's word"],
    // Deploying an image by tag: the page shows "nginx:1.27 → digest sha256:…" and the docs call it
    // the digest, as Docker and Google do. The messages use the same word so they match the field.
    [/^An image reference has at most one @ before its digest\.$/, "Docker's and Google's word, shown in the image field"],
    [/^A sha256 digest has exactly 64 lowercase hex characters/, "Docker's and Google's word, shown in the image field"],
    [/^Enter the image name before the tag or digest, /, "Docker's and Google's word, shown in the image field"],
    [/^Enter the image without a digest to list its tags\.$/, "Docker's and Google's word, shown in the image field"],
    [/^Enter an image pinned by digest: /, "Docker's and Google's word, shown in the image field"],
    [/^The registry did not return a usable digest for /, "Docker's and Google's word, shown in the image field"],
    [/^The registry answered another digest for /, "Docker's and Google's word, shown in the image field"],
    [/^Soldeck cannot look up images here\. Enter an Artifact Registry image by its sha256 digest\.$/, "Docker's and Google's word, shown in the image field"],
    [/^(Docker Hub|Artifact Registry|\$\{this\.profile\.label\}) did not say which digest /, "Docker's and Google's word, shown in the image field"],
    [/^The tag now points to another image: /, "Docker's and Google's word, shown in the image field"],
    [/^Send expectedDigest \(the digest the page showed\) as /, 'request field for scripts'],
    // Setup errors for whoever starts the worker, not shown in the app.
    [/^Configure a positive executor heartbeat interval/, 'worker setup'],
    // Never reached: guards in code and in the fake cloud used by tests.
    [/^Unreachable: /, 'never reached'],
    [/^Fake interrupted mutation\.$/, 'fake cloud for tests'],
    [/^Invalid submission verification window for this mutation\.$/, 'guard in code; never reached from the app'],
  ];

  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) sourceFiles(path, out);
      else if (/\.tsx?$/.test(name) && !/\.test\./.test(name)) out.push(path);
    }
    return out;
  }

  /**
   * Every error text in apps/ and packages/: thrown (`new …Error('…')`), answered or stored as a field
   * (`{ error: '…' }`, `reason: '…'`, `message: '…'`, `errorMessage: '…'`), and every recovery reason
   * returned as text.
   */
  function errorTexts(): Array<{ file: string; text: string }> {
    const found: Array<{ file: string; text: string }> = [];
    const thrown = /(?:Error|Exception)\(\s*(['"`])((?:(?!\1).)*)\1/g;
    const field = /\b(?:error|reason|message|errorMessage)\s*:\s*(['"`])((?:(?!\1).)*)\1/g;
    const returned = /return\s+(['"`])((?:(?!\1).)*)\1;/g;
    for (const file of [...sourceFiles('apps'), ...sourceFiles('packages')]) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(thrown)) found.push({ file, text: match[2] });
      for (const match of source.matchAll(field)) found.push({ file, text: match[2] });
      if (/structural-apply-recovery|recovery/.test(file)) {
        for (const match of source.matchAll(returned)) found.push({ file, text: match[2] });
      }
    }
    return found;
  }

  it('maps every error text that names Soldeck\'s machinery, or lists why it may keep the word', () => {
    const texts = errorTexts();
    // The scan sees the sources (a broken pattern would pass silently).
    expect(texts.some(({ text }) => text.includes('has not advanced on the recorded lineage'))).toBe(true);
    // ... and the texts answered or stored as a field.
    expect(texts.some(({ text }) => text === 'The prepared change no longer matches this database change.')).toBe(true);
    const leaks = texts
      .filter(({ text }) => INTERNAL.test(text) && INTERNAL.test(plainMessage(text)))
      .filter(({ text }) => !ALLOWED.some(([pattern]) => pattern.test(text)))
      .map(({ file, text }) => `${file}: ${text} -> ${plainMessage(text)}`);
    expect(leaks).toEqual([]);
  });

  it('says the recovery check in plain words', () => {
    const shown = plainMessage('Backend state has not advanced on the recorded lineage. The previous executor may still be starting.');
    expect(shown).not.toMatch(INTERNAL);
    expect(shown).toContain('Try again in a minute.');
    expect(plainMessage(shown)).toBe(shown);
    expect(plainMessage('Could not reconcile roles/cloudsql.client on project "p" after etag retries.'))
      .toBe('Could not update who has roles/cloudsql.client on project "p": its access policy kept changing while Soldeck tried.');
  });

  it('never says "grant" for a failed removal of access', () => {
    // The same check grants and removes; the command after the sentence says which.
    const removal = 'Could not reconcile roles/cloudsql.instanceUser on project "p" (HTTP 403). Retry or run:\n' +
      'gcloud projects remove-iam-policy-binding p --member=serviceAccount:a@p.iam.gserviceaccount.com --role=roles/cloudsql.instanceUser';
    const shown = plainMessage(removal);
    expect(shown).toMatch(/^Could not update who has roles\/cloudsql\.instanceUser on project "p" \(HTTP 403\)\./);
    expect(shown).not.toMatch(/grant/i);
    expect(shown).toContain('remove-iam-policy-binding');
    expect(plainMessage('Could not inspect project IAM policy for "p" to reconcile roles/run.invoker (HTTP 403).'))
      .toBe('Could not inspect project IAM policy for "p" to update who has roles/run.invoker (HTTP 403).');
    expect(plainMessage(shown)).toBe(shown);
  });

  it('names no internal ticket in any message', () => {
    expect(errorTexts().filter(({ text }) => /\bTicket \d+/.test(text))).toEqual([]);
  });
});
