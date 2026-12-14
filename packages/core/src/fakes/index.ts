/** The fake adapters of ../index.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { CloudExecutionPort, CloudTarget, VerificationResult } from '../index';

export class FakeCloudExecutionAdapter implements CloudExecutionPort {
  private readonly targets = new Map<string, VerificationResult>();
  readonly verifications: string[] = [];

  setVerification(target: Pick<CloudTarget, 'organizationId' | 'id'>, result: VerificationResult) {
    this.targets.set(this.key(target), structuredClone(result));
  }

  async verifyCloudTarget(target: CloudTarget): Promise<VerificationResult> {
    const key = this.key(target);
    this.verifications.push(key);
    return structuredClone(this.targets.get(key) ?? {
      status: 'failed',
      diagnostics: ['Soldeck could not reach this project with your Google account.'],
    });
  }

  private key(target: Pick<CloudTarget, 'organizationId' | 'id'>) {
    return target.organizationId + '/' + target.id;
  }
}
