// Saving a reviewed plan as an immutable bundle in the records bucket, and the module's provider lock file.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenTofuEnvironment, StructuralStateVersion } from '@soldeck/core';
import { artifactDigest, artifactJson, writtenGeneration, type StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';
import {
  approvedVarsFile,
  lockFile,
  moduleFiles,
  planFile,
  planMetadataFile,
  planScope,
  planVersion,
  planViewFile,
  type PlanMetadata,
} from '@soldeck/gcp/structural-plan-bundle';

export async function publishBundle(
  store: StructuralArtifactStore, prefix: string, environment: OpenTofuEnvironment,
  bucket: string, cwd: string, approvedVariables: Buffer, view: string, metadata: PlanMetadata & { plannedState: StructuralStateVersion | null },
) {
  const files = new Map<string, Buffer>();
  // The lock file included: `init` ran with `-lockfile=readonly`, so it is the module's own.
  for (const file of [...moduleFiles, planFile]) files.set(file, await readFile(join(cwd, file)));
  files.set(approvedVarsFile, approvedVariables);
  files.set(planMetadataFile, artifactJson(metadata));
  files.set(planViewFile, Buffer.from(view));
  const digests: Record<string, string> = {};
  for (const [name, bytes] of files) {
    writtenGeneration(await store.putImmutable(`${prefix}/${name}`, bytes));
    digests[name] = artifactDigest(bytes);
  }
  const manifest = artifactJson({
    planVersion, scope: planScope(environment), stateBucket: bucket, prefix, plannedState: metadata.plannedState, files: digests,
  });
  writtenGeneration(await store.putImmutable(prefix + '/manifest.json', manifest));
  return artifactDigest(manifest);
}

/** Refuses to run a module whose provider lock file is missing (an incomplete copy of Soldeck). */
export async function assertModuleLockFile(moduleDirectory: string) {
  try {
    await readFile(join(moduleDirectory, lockFile));
  } catch {
    throw new Error(`The OpenTofu module has no provider lock file (${lockFile}), so Soldeck cannot check the provider it would download. ` +
      'This copy of Soldeck is incomplete: get the file back with git (git checkout -- infra/opentofu), or download Soldeck again.');
  }
}
