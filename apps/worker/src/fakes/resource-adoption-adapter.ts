// The resource adoption adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import type { OwnershipChange } from '../../../../packages/core/src/resource-adoption';
import { adoptedServiceProviderId } from '../adoption-plan';
import { describeLiveService } from '../gcp-adoption-reader';
import {
  type AdoptionExecutionPort,
  type OwnershipSnapshot,
  previewOf,
  StaleOwnershipPreview,
  statePrefix,
} from '../resource-adoption-adapter';

export class FakeResourceAdoptionAdapter implements AdoptionExecutionPort {
  readonly bindings = new Map<string, { revision: number; present: boolean }>();
  /** Live Cloud Run labels by service name (none by default). */
  readonly labels = new Map<string, Record<string, string>>();
  readonly drift = new Set<string>();
  readonly unsupported = new Set<string>();
  readonly uncertain = new Set<string>();

  async plan(change: OwnershipChange) {
    const state = this.bindings.get(statePrefix(change));
    if ((state?.present ?? false) !== (change.action === 'release')) throw new StaleOwnershipPreview('The isolated binding has changed.');
    const live = describeLiveService(change.identity, {
      name: adoptedServiceProviderId(change.identity), uid: 'fake-service', etag: 'initial',
      ingress: 'INGRESS_TRAFFIC_ALL', labels: this.labels.get(change.identity.nativeName),
      template: {
        containers: [{ image: 'fake/image', resources: { limits: {
          cpu: this.unsupported.has(change.identity.nativeName) ? '8' : '1', memory: '512Mi',
        } }, ports: [{ containerPort: 8080 }] }],
        scaling: { minInstanceCount: 0, maxInstanceCount: 10 },
        maxInstanceRequestConcurrency: 80, timeout: '300s',
      },
    }, change.claim);
    return { preview: previewOf(change, change.action === 'adopt' ? live : undefined), snapshot: {
      fingerprint: 'initial', stateVersion: String(this.bindings.get(statePrefix(change))?.revision ?? 0),
      bundleDigest: change.action === 'adopt' ? change.id : null,
    } };
  }

  async verify(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    if (this.drift.has(change.identity.nativeName) ||
        String(this.bindings.get(statePrefix(change))?.revision ?? 0) !== snapshot.stateVersion) {
      throw new StaleOwnershipPreview('The service or its isolated state changed. Request a new preview.');
    }
  }

  async mutate(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    await this.verify(change, snapshot);
    this.bindings.set(statePrefix(change), {
      revision: Number(snapshot.stateVersion) + 1,
      present: change.action === 'adopt',
    });
    if (this.uncertain.has(change.identity.nativeName)) throw new Error('Fake interrupted mutation.');
  }

  async inspect(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    const state = this.bindings.get(statePrefix(change));
    if (String(state?.revision ?? 0) === snapshot.stateVersion) return 'unchanged';
    return state?.present === (change.action === 'adopt') ? 'complete' : 'unknown';
  }
}
