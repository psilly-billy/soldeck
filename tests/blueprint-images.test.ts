import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BLUEPRINT_CATALOG, blueprintLaunchImage, expandBlueprint } from '../packages/core/src/blueprints';
import { parseImageReference } from '../packages/core/src/image-reference';

const params = { stackPrefix: 'demo' };

describe('Blueprint application images', () => {
  it('every image a Blueprint names is a supported public image by tag, which Soldeck pins at deploy time', () => {
    const withImage = BLUEPRINT_CATALOG.filter(blueprint => blueprint.image);
    expect(withImage.map(blueprint => blueprint.id).sort()).toEqual(['n8n-automation', 'self-hosted-analytics']);
    for (const blueprint of withImage) {
      const image = blueprint.image!;
      const reference = parseImageReference(image.reference);
      expect(reference.registry).toBe('docker-hub');
      // Written in canonical form, with a fixed version tag (never `latest`), and no digest: the launch resolves it.
      expect(reference.canonical).toBe(image.reference);
      expect(reference.digest).toBeNull();
      expect(reference.defaultTag).toBe(false);
      expect(reference.tag).toMatch(/^\d+\.\d+\.\d+$/);
      expect(image.documentation).toMatch(/^https:\/\//);
      // The image runs on the main service, which exists in what the launch creates.
      const resources = expandBlueprint(blueprint.id, params, randomUUID());
      expect(resources.find(resource => resource.key === image.resourceKey)?.resourceType).toBe('service');
    }
  });

  it('Blueprints without an image say they install no software, and run no image at launch', () => {
    for (const blueprint of BLUEPRINT_CATALOG.filter(item => !item.image)) {
      expect(blueprint.limitations[0]).toBe('Provisions infrastructure only. Application software is not installed.');
      expect(blueprintLaunchImage(blueprint.id, expandBlueprint(blueprint.id, params, randomUUID()))).toBeNull();
    }
  });

  it('n8n gets the port, health path, memory and single instance its Cloud Run guide asks for, and deploys at launch', () => {
    const resources = expandBlueprint('n8n-automation', { stackPrefix: 'demo' }, randomUUID());
    const service = resources.find(resource => resource.key === 'n8n');
    expect(service?.resourceType).toBe('service');
    if (service?.resourceType !== 'service') return;
    expect(service.spec).toMatchObject({ name: 'demo-n8n', port: 5678, memoryPreset: '2Gi', maxInstances: 1, minInstances: 0 });
    expect(service.spec.env).toEqual([
      { name: 'N8N_PORT', value: '5678' },
      { name: 'N8N_PROTOCOL', value: 'https' },
      // Cloud Run reserves /healthz, so n8n's health check moves to /health.
      { name: 'N8N_ENDPOINT_HEALTH', value: 'health' },
      { name: 'GENERIC_TIMEZONE', value: 'UTC' },
    ]);
    expect(blueprintLaunchImage('n8n-automation', resources)).toEqual({
      resourceKey: 'n8n', serviceName: 'demo-n8n', reference: 'docker.io/n8nio/n8n:3.6.4',
    });
    const definition = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'n8n-automation')!;
    // Its data is in the database the launch connects: no manual steps for the database or the key.
    expect(definition.limitations.join(' ')).toMatch(/keeps workflows and credentials in the PostgreSQL database the launch creates/);
    expect(definition.postDeploySteps.join(' ')).toMatch(/Nothing to do by hand/);
    expect(definition.postDeploySteps.join(' ')).not.toMatch(/create a secret/i);
    expect(definition.setup?.secrets.map(secret => secret.variable)).toEqual(['N8N_ENCRYPTION_KEY', 'DB_POSTGRESDB_PASSWORD']);
  });

  it('Umami listens on 3000 and deploys at launch once the setup gave it DATABASE_URL and APP_SECRET', () => {
    const resources = expandBlueprint('self-hosted-analytics', { stackPrefix: 'demo' }, randomUUID());
    const service = resources.find(resource => resource.key === 'analytics');
    if (service?.resourceType !== 'service') throw new Error('no analytics service');
    expect(service.spec).toMatchObject({ port: 3000, memoryPreset: '1Gi' });
    expect(service.spec.env).toBeUndefined();
    expect(blueprintLaunchImage('self-hosted-analytics', resources)).toEqual({
      resourceKey: 'analytics', serviceName: 'demo-analytics', reference: 'docker.io/umamisoftware/umami:3.5.1',
    });
    const definition = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'self-hosted-analytics')!;
    expect(definition.image?.deployOnLaunch).toBe(true);
    expect(definition.setup?.secrets.map(secret => secret.variable)).toEqual(['DATABASE_URL', 'APP_SECRET']);
    expect(definition.postDeploySteps.join(' ')).toMatch(/admin \/ umami/);
  });

  it('the other services keep the shared defaults', () => {
    const resources = expandBlueprint('web-app-postgres', { stackPrefix: 'demo' }, randomUUID());
    const web = resources.find(resource => resource.key === 'web');
    if (web?.resourceType !== 'service') throw new Error('no web service');
    expect(web.spec).toMatchObject({ port: 8080, memoryPreset: '512Mi', maxInstances: 3 });
  });
});
