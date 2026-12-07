import { expect, test } from 'vitest';
import {
  bucketConsoleUrls, OPERATION_TYPES, parseExternalBucketDeleteRequest, parseManagedBucketDeleteRequest,
} from '../packages/core/src';
import { bucketDeleteRequest } from './bucket-fixtures';

test('bucket deletes are filterable operation types, with canonical confirmation contracts', () => {
  expect(OPERATION_TYPES).toEqual(expect.arrayContaining(['bucket_delete', 'bucket_empty_and_delete']));
  const input = bucketDeleteRequest();
  expect(parseExternalBucketDeleteRequest({ ...input, requestId: input.requestId.toUpperCase() })).toEqual(input);
  expect(parseManagedBucketDeleteRequest({ bucketNameConfirmation: input.bucketNameConfirmation }, input.bucketNameConfirmation))
    .toEqual({ bucketNameConfirmation: input.bucketNameConfirmation });
  expect(bucketConsoleUrls('example-project', 'team.bucket')).toEqual({
    browser: 'https://console.cloud.google.com/storage/browser/team.bucket?project=example-project',
    permissions: 'https://console.cloud.google.com/storage/browser/team.bucket?project=example-project&tab=permissions',
    lifecycle: 'https://console.cloud.google.com/storage/browser/team.bucket?project=example-project&tab=lifecycle',
  });
});

test('rejects unknown fields, implicit booleans and malformed identity and preconditions', () => {
  const input = bucketDeleteRequest();
  for (const patch of [
    { unexpected: true }, { requestId: 'not-uuid' }, { externalWriteConfirmed: 'true' },
    { emptyBeforeDelete: 'false' }, { expectedMetageneration: 1 }, { expectedMetageneration: '1e3' },
    { protectedEnvironmentConfirmations: {} },
    { expectedIdentity: { ...input.expectedIdentity, projectNumber: 123 } },
    { expectedIdentity: { ...input.expectedIdentity, timeCreated: '2025' } },
  ]) {
    expect(() => parseExternalBucketDeleteRequest({ ...input, ...patch })).toThrowError(expect.objectContaining({ code: 'invalid_request' }));
  }
  expect(() => parseExternalBucketDeleteRequest({ ...input, externalWriteConfirmed: false }))
    .toThrowError(expect.objectContaining({ code: 'external_write_confirmation_required', status: 403 }));
  expect(() => parseManagedBucketDeleteRequest({ bucketNameConfirmation: 'test ' }, 'test'))
    .toThrowError(expect.objectContaining({ code: 'bucket_name_confirmation_required' }));
});

