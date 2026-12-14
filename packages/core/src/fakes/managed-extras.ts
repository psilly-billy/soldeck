/** The fake adapters of ../managed-extras.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { SecretValuePort, SecretValueTarget } from '../managed-extras';

export class FakeSecretValueAdapter implements SecretValuePort {
  readonly versions: Array<{ target: SecretValueTarget; value: string; version: string }> = [];

  async writeVersion(target: SecretValueTarget, value: string) {
    const version = String(this.versions.length + 1);
    this.versions.push({ target: { ...target }, value, version });
    return { version };
  }
}
