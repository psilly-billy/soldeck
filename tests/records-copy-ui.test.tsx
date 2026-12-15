// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecordsCopyStatus } from '../packages/db/src/environment-records';
import { RecordsCopyLineView } from '../apps/web/src/components/records-copy/records-copy-line';
import { noRecordsBucketMessage } from '../packages/core/src/project-records';

afterEach(cleanup);

const location = 'gs://example-records/soldeck/org/env/records.json';

function line() {
  return screen.getByRole('region', { name: 'Records copy' });
}

describe('the Records copy line', () => {
  it('shows when the copy was saved and where', () => {
    const status: RecordsCopyStatus = { state: 'saved', location, writtenAt: '2026-12-01T10:00:00.000Z', problem: null, failures: 0 };
    render(<RecordsCopyLineView status={status} />);
    expect(line().textContent).toContain('Records copy:');
    expect(line().textContent).toContain('Saved');
    expect(line().textContent).toContain('saved ');
    expect(line().textContent).toContain(location);
    expect(line().querySelector('time')?.getAttribute('datetime')).toBe('2026-12-01T10:00:00.000Z');
  });

  it('shows a failure with its real reason, the fix and the attempts so far', () => {
    const message = 'The signed-in Google account may not write to gs://example-records (Cloud Storage answered 403). Give it storage.objects.get and storage.objects.create on that bucket (for example the Storage Object Admin role). Soldeck tries again.';
    render(<RecordsCopyLineView status={{
      state: 'problem', location, writtenAt: '2026-12-01T10:00:00.000Z', failures: 3,
      problem: { code: 'storage', message, at: '2026-12-01T11:00:00.000Z' },
    }} />);
    expect(line().textContent).toContain('Not saved');
    expect(line().textContent).toContain('last saved ');
    expect(line().textContent).toContain(`${message} (3 attempts so far)`);
  });

  it('says plainly when there is nothing to save yet', () => {
    render(<RecordsCopyLineView status={{
      state: 'problem', location: null, writtenAt: null, failures: 0,
      problem: { code: 'no_bucket', message: noRecordsBucketMessage(), at: '2026-12-01T11:00:00.000Z' },
    }} />);
    // "Not yet", not "None": Soldeck has not used a bucket yet; one may already exist.
    expect(line().textContent).toContain('Not yet');
    expect(line().textContent).not.toContain('None');
    expect(line().textContent).toContain('Soldeck has not used a records bucket in this project yet.');
  });

  it('says "None" in fake cloud mode, which never keeps a records bucket', () => {
    render(<RecordsCopyLineView status={{
      state: 'problem', location: null, writtenAt: null, failures: 0,
      problem: { code: 'fake_cloud', message: noRecordsBucketMessage({ fake: true }), at: '2026-12-01T11:00:00.000Z' },
    }} />);
    expect(line().textContent).toContain('None');
    expect(line().textContent).not.toContain('Not yet');
    expect(line().textContent).toContain('Fake cloud mode keeps no records bucket');
  });

  it('says when the worker has not looked yet', () => {
    render(<RecordsCopyLineView status={{ state: 'not_yet', location: null, writtenAt: null, problem: null, failures: 0 }} />);
    expect(line().textContent).toContain('Not saved yet');
  });
});
