import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BLUEPRINT_CATALOG, blueprintLaunchImage, blueprintPostDeploySteps, expandBlueprint, serviceProxyCommand,
} from '../packages/core/src/blueprints';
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

  it('n8n gets the port, health path, memory, proxy hops and single instance its Cloud Run guide asks for, and deploys at launch', () => {
    const resources = expandBlueprint('n8n-automation', { stackPrefix: 'demo' }, randomUUID());
    const service = resources.find(resource => resource.key === 'n8n');
    expect(service?.resourceType).toBe('service');
    if (service?.resourceType !== 'service') return;
    expect(service.spec).toMatchObject({ name: 'demo-n8n', port: 5678, memoryPreset: '2Gi', maxInstances: 1, minInstances: 1 });
    expect(service.spec.env).toEqual([
      { name: 'N8N_PORT', value: '5678' },
      { name: 'N8N_PROTOCOL', value: 'https' },
      { name: 'N8N_PROXY_HOPS', value: '1' },
      // Cloud Run reserves /healthz, so n8n's health check moves to /health.
      { name: 'N8N_ENDPOINT_HEALTH', value: 'health' },
      { name: 'GENERIC_TIMEZONE', value: 'UTC' },
    ]);
    // Its public address, set at launch: webhook addresses (N8N_WEBHOOK_URL) and the editor's (N8N_EDITOR_BASE_URL).
    expect(service.spec.ownUrlEnv).toEqual(['N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL']);
    const stopWhenIdle = expandBlueprint('n8n-automation', { stackPrefix: 'demo', keepRunning: false }, randomUUID())
      .find(resource => resource.key === 'n8n');
    expect(stopWhenIdle?.resourceType === 'service' && stopWhenIdle.spec.minInstances).toBe(0);
    expect(blueprintLaunchImage('n8n-automation', resources)).toEqual({
      resourceKey: 'n8n', serviceName: 'demo-n8n', reference: 'docker.io/n8nio/n8n:3.6.4',
    });
    const definition = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'n8n-automation')!;
    // Its data is in the database the launch connects: no manual steps for the database or the key.
    expect(definition.limitations.join(' ')).toMatch(/keeps workflows and credentials in the PostgreSQL database the launch creates/);
    expect(definition.postDeploySteps.join(' ')).toMatch(/Nothing to do by hand/);
    // Soldeck sets the webhook address itself: no step asks for it by hand.
    expect(definition.postDeploySteps.join(' ')).toMatch(/Soldeck sets N8N_WEBHOOK_URL and N8N_EDITOR_BASE_URL to the service's address/);
    expect(definition.postDeploySteps.join(' ')).not.toMatch(/Edit configuration|set N8N_WEBHOOK_URL/);
    expect(definition.postDeploySteps.join(' ')).toMatch(/outside webhook senders.*Public|Public.*outside webhook senders/is);
    expect(definition.postDeploySteps.join(' ')).not.toMatch(/create a secret/i);
    expect(definition.setup?.secrets.map(secret => secret.variable)).toEqual(['N8N_ENCRYPTION_KEY', 'DB_POSTGRESDB_PASSWORD']);
    expect(definition.costEstimate.notes).not.toMatch(/charged by use/i);
    expect(definition.costEstimate.notes).toMatch(/Keep it running.*Stop when idle/s);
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

  it('final steps follow who can reach the app: the proxy command when Authenticated, the risk when Public', () => {
    const where = { serviceName: 'demo-n8n', region: 'europe-west1', projectId: 'alpha-prod' };
    const authenticated = blueprintPostDeploySteps('n8n-automation', { ...where, exposure: 'authenticated' });
    const proxy = authenticated.find(step => step.command);
    expect(proxy?.command).toBe('gcloud run services proxy demo-n8n --region=europe-west1 --project=alpha-prod');
    expect(proxy?.text).toMatch(/403 Forbidden/);
    expect(proxy?.text).toMatch(/http:\/\/localhost:8080/);
    // Never "open the service address" while the service is Authenticated: the browser would get a 403.
    const authText = authenticated.map(step => step.text).join(' ');
    expect(authText).not.toMatch(/Open the service address/);
    expect(authText).toMatch(/Through the proxy, open n8n and create its owner account/);

    const publicSteps = blueprintPostDeploySteps('n8n-automation', { ...where, exposure: 'public' });
    expect(publicSteps.some(step => step.command)).toBe(false);
    expect(publicSteps.map(step => step.text).join(' ')).toMatch(/anyone who finds the address can create it/);

    const internal = blueprintPostDeploySteps('self-hosted-analytics', { exposure: 'internal' });
    expect(internal.some(step => step.command)).toBe(false);
    expect(internal.map(step => step.text).join(' ')).toMatch(/change Who can reach it to Authenticated/);

    const umami = blueprintPostDeploySteps('self-hosted-analytics', { ...where, serviceName: 'demo-analytics', exposure: 'authenticated' });
    expect(umami.find(step => step.command)?.command).toBe(serviceProxyCommand('demo-analytics', 'europe-west1', 'alpha-prod'));
    expect(umami.map(step => step.text).join(' ')).toMatch(/Through the proxy, open Umami, sign in with its first account, admin \/ umami/);
    expect(blueprintPostDeploySteps('self-hosted-analytics', { exposure: 'public' }).map(step => step.text).join(' '))
      .toMatch(/anyone can sign in with these published credentials/);
  });

  it('gives every Authenticated service the proxy command, with placeholders until the names are known', () => {
    for (const blueprint of BLUEPRINT_CATALOG) {
      const steps = blueprintPostDeploySteps(blueprint.id);
      const exposure = blueprint.parameters.find(param => param.key === 'exposure');
      if (blueprint.id === 'scheduled-etl') expect(steps.some(step => step.command)).toBe(false);
      else if (!exposure || exposure.default === 'authenticated') {
        expect(steps.find(step => step.command)?.command).toMatch(/^gcloud run services proxy <prefix>-\w+ --region=<region> --project=<project>$/);
      }
      // The catalog's own list reads the same, the command inline.
      expect(blueprint.postDeploySteps).toEqual(steps.map(step => step.command ? `${step.text} ${step.command}` : step.text));
    }
  });

  it('warns about the app itself when n8n or Umami is made Public', () => {
    const warning = (id: string) => BLUEPRINT_CATALOG.find(blueprint => blueprint.id === id)?.publicExposureWarning;
    expect(warning('n8n-automation')).toMatch(/owner account is created by the first person who opens it/);
    expect(warning('self-hosted-analytics')).toMatch(/admin \/ umami/);
    expect(warning('web-app-postgres')).toBeUndefined();
  });

  it('the other services keep the shared defaults', () => {
    const resources = expandBlueprint('web-app-postgres', { stackPrefix: 'demo' }, randomUUID());
    const web = resources.find(resource => resource.key === 'web');
    if (web?.resourceType !== 'service') throw new Error('no web service');
    expect(web.spec).toMatchObject({ port: 8080, memoryPreset: '512Mi', maxInstances: 3 });
  });
});
