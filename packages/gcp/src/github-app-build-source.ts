import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { parseCommitSha, type DeploymentExecution, type StagedBuildSource } from '@soldeck/core';
import type { GcpUserTokenProvider } from './gcp-token-provider';

const maxArchiveBytes = 100 * 1024 * 1024;
const maxHeaderBytes = 64 * 1024;

export async function stageGitHubAppSource(
  execution: DeploymentExecution,
  repositoryId: string,
  repositoryToken: string,
  bucket: string,
  tokens: Pick<GcpUserTokenProvider, 'requestJson'>,
  request = fetch,
): Promise<StagedBuildSource> {
  const sha = parseCommitSha(execution.commitSha);
  const archive = await downloadArchive(repositoryId, sha, repositoryToken, request);
  const directory = await archiveDirectory(archive);
  const object = `soldeck-github-app/${execution.projectId}/${execution.organizationId}/${execution.deploymentId}/${sha}-${randomUUID()}.tar.gz`;
  const upload = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o`);
  upload.search = new URLSearchParams({ uploadType: 'media', name: object, ifGenerationMatch: '0' }).toString();
  const stored = await tokens.requestJson<{ generation?: string }>(execution.projectId, upload.toString(), {
    method: 'POST', headers: { 'content-type': 'application/gzip' },
    body: archive, redirect: 'error',
  }, [], 120_000);
  if (typeof stored.generation !== 'string' || !/^[1-9]\d*$/.test(stored.generation)) {
    throw new Error('Cloud Storage did not return a source generation.');
  }
  return { bucket, object, generation: stored.generation, directory };
}

async function downloadArchive(repositoryId: string, sha: string, token: string, request: typeof fetch) {
  const signal = AbortSignal.timeout(120_000);
  let response: Response;
  try {
    response = await request(`https://api.github.com/repositories/${encodeURIComponent(repositoryId)}/tarball/${sha}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      cache: 'no-store', redirect: 'manual', signal,
    });
  } catch {
    throw new Error('Could not request the GitHub archive.');
  }
  await response.body?.cancel();
  if (response.status !== 302) throw new Error(`GitHub did not authorize the commit archive (HTTP ${response.status}).`);
  const location = response.headers.get('location');
  let download: URL;
  try {
    download = new URL(location ?? '');
  } catch {
    throw new Error('GitHub returned an invalid archive URL.');
  }
  if (download.origin !== 'https://codeload.github.com' || download.username || download.password || download.hash) {
    throw new Error('GitHub returned an unexpected archive host.');
  }
  // The codeload link is short-lived and carries its own authorization. Keep it out of errors and logs.
  try {
    response = await request(download, { cache: 'no-store', redirect: 'error', signal });
  } catch {
    throw new Error('Could not download the GitHub archive.');
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`GitHub archive download failed (HTTP ${response.status}).`);
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxArchiveBytes) {
        await reader.cancel();
        throw new Error('The archive exceeds 100 MiB.');
      }
      chunks.push(value);
    }
  } catch {
    const details = bytes > maxArchiveBytes ? 'The archive exceeds 100 MiB.' : 'Could not read the GitHub archive.';
    throw new Error(details);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

async function archiveDirectory(archive: Buffer) {
  const gzip = createGunzip();
  const input = Readable.from(archive);
  let headers = Buffer.alloc(0);
  try {
    input.pipe(gzip);
    for await (const chunk of gzip) {
      headers = Buffer.concat([headers, chunk]);
      if (headers.length >= maxHeaderBytes) break;
    }
  } catch {
    throw new Error('GitHub returned an invalid gzip archive.');
  } finally {
    input.destroy();
    gzip.destroy();
  }
  let extendedPath: string | undefined;
  for (let offset = 0; offset + 512 <= Math.min(headers.length, maxHeaderBytes);) {
    const header = headers.subarray(offset, offset + 512);
    if (header.toString('ascii', 257, 262) !== 'ustar') break;
    const type = header.toString('ascii', 156, 157);
    const name = extendedPath ?? header.toString('utf8', 0, 100).split('\0')[0];
    if (type === '5' && /^[a-z\d_.-]+\/$/i.test(name) && name !== './' && name !== '../') return name.slice(0, -1);
    if (type !== 'g' && type !== 'x') break;
    const size = header.toString('ascii', 124, 136).split('\0')[0].trim();
    if (!/^[0-7]+$/.test(size)) break;
    const bytes = Number.parseInt(size, 8);
    if (type === 'x') {
      const record = headers.toString('utf8', offset + 512, offset + 512 + bytes);
      extendedPath = record.match(/^\d+ path=([a-z\d_.-]+\/)$/im)?.[1];
    }
    offset += 512 + Math.ceil(bytes / 512) * 512;
  }
  throw new Error('GitHub archive is missing its source directory.');
}
