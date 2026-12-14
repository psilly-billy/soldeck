// An artifact store in memory for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import type {
  ArtifactObject,
  ArtifactStat,
  Conflict,
  Found,
  Missing,
  StorageError,
  StructuralArtifactStore,
} from '../structural-artifact-store';

export class InMemoryStructuralArtifactStore implements StructuralArtifactStore {
  private readonly objects = new Map<string, ArtifactObject>();
  private nextGeneration = 1;

  constructor(
    private readonly failure?: (operation: 'get' | 'put' | 'exists' | 'list' | 'remove', key: string, bytes?: Buffer) => Error | undefined,
    /** The clock for each object's `updated` time, as Cloud Storage keeps it. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  async stat(key: string): Promise<Found<ArtifactStat> | Missing | StorageError> {
    const error = this.failure?.('get', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    return object ? { kind: 'ok', value: { generation: object.generation, updated: object.updated } } : { kind: 'not_found' };
  }

  async get(key: string): ReturnType<StructuralArtifactStore['get']> {
    const error = this.failure?.('get', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    return object
      ? { kind: 'ok', value: { ...object, bytes: Buffer.from(object.bytes) } }
      : { kind: 'not_found' };
  }

  putImmutable(key: string, bytes: Buffer) {
    return this.put(key, bytes, '0');
  }

  async put(key: string, bytes: Buffer, ifGenerationMatch: string): ReturnType<StructuralArtifactStore['put']> {
    const error = this.failure?.('put', key, bytes);
    if (error) return { kind: 'storage_error', error };
    if ((this.objects.get(key)?.generation ?? '0') !== ifGenerationMatch) return { kind: 'conflict' };
    const generation = String(this.nextGeneration++);
    this.objects.set(key, { generation, bytes: Buffer.from(bytes), updated: this.now().toISOString() });
    return { kind: 'ok', value: generation };
  }

  async exists(key: string): ReturnType<StructuralArtifactStore['exists']> {
    const error = this.failure?.('exists', key);
    return error ? { kind: 'storage_error', error } : { kind: 'ok', value: this.objects.has(key) };
  }

  async remove(key: string, ifGenerationMatch: string): Promise<Found<true> | Missing | Conflict | StorageError> {
    const error = this.failure?.('remove', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    if (!object) return { kind: 'not_found' };
    if (object.generation !== ifGenerationMatch) return { kind: 'conflict' };
    this.objects.delete(key);
    return { kind: 'ok', value: true };
  }

  async list(prefix: string): ReturnType<StructuralArtifactStore['list']> {
    const error = this.failure?.('list', prefix);
    return error ? { kind: 'storage_error', error }
      : { kind: 'ok', value: [...this.objects.keys()].filter(key => key.startsWith(prefix)).sort() };
  }
}
