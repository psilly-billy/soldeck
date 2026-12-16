// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { blueprintSetup, expandBlueprint } from '../packages/core/src/blueprints';
import { BlueprintSetupNote } from '../apps/web/src/components/workspace/blueprint-setup';
import { BlueprintImageNote } from '../apps/web/src/components/workspace/blueprint-image';
import { blueprintResourceSummary } from '../apps/web/src/components/workspace/blueprints-model';
import { BLUEPRINT_CATALOG } from '../packages/core/src/blueprints';

afterEach(cleanup);

describe('Blueprint launch form: database setup', () => {
  const resources = expandBlueprint('n8n-automation', { stackPrefix: 'flow' }, randomUUID());
  const setup = blueprintSetup('n8n-automation', resources)!;

  it('lists each secret with the variable the service reads it as, each plain variable, and the Secret Manager cost', () => {
    render(<BlueprintSetupNote setup={setup} />);
    expect(screen.getByText('flow-encryption-key')).toBeTruthy();
    expect(screen.getByText('N8N_ENCRYPTION_KEY')).toBeTruthy();
    expect(screen.getByText('DB_POSTGRESDB_PASSWORD')).toBeTruthy();
    expect(screen.getByText('DB_POSTGRESDB_HOST')).toBeTruthy();
    expect(screen.getByText(/the database's private IP address, read once the database exists/)).toBeTruthy();
    expect(screen.getByText(/Approving the launch approves that change too/)).toBeTruthy();
    expect(screen.getByText(/first 6 active secret versions in a billing account are free/)).toBeTruthy();
  });

  it('says which secrets the launch fills and the variable each binding uses', () => {
    const secret = resources.find(resource => resource.key === 'db-password')!;
    expect(blueprintResourceSummary(secret, new Set(setup.secrets.map(entry => entry.name))).detail)
      .toBe('Filled by the launch once the database exists · bound to flow-n8n as DB_POSTGRESDB_PASSWORD');
  });

  it('says the image deploys once the service is connected to the database', () => {
    const image = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'n8n-automation')!.image!;
    render(<BlueprintImageNote image={image} projectId={null} serviceName="flow-n8n" afterDatabase />);
    expect(screen.getByText(/deploys it to flow-n8n once the service is connected to the database/)).toBeTruthy();
  });

  it('a Blueprint without a database has no setup', () => {
    expect(blueprintSetup('static-site-spa', expandBlueprint('static-site-spa', { stackPrefix: 'p' }, randomUUID()))).toBeNull();
  });
});
