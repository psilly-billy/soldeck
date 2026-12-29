'use client';

import { useState, type FormEvent } from 'react';
import { databaseEngineLabel, type DatabaseEngine } from '../../../../../packages/core/src/database-engines';
import {
  MYSQL_USER_NAME_MAX,
  databaseUserToCreate,
  defaultAdminUser,
  iamUserGrantSql,
  isSystemDatabaseObjectName,
  type AdminMutationRecord,
  type AdminMutationResult,
  type DatabaseUserType,
  type SecretRollout,
} from '../../../../../packages/core/src/database-admin';
import { Sensitive, SensitiveServiceAccount } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { errorMessage, sendWithOverrides } from '@/lib/api';
import { describeSecretRollout, userRequiresConfirmation } from './database-manage-model';
import type { WorkspaceResource } from './model';
import { Field, InlineAlert } from './primitives';
import { type Mutate, type ReportAdminResult, Section, CopyValue, DeletePrompt } from './database-panel-parts';

export interface DatabaseUser { name: string; type: string; host?: string }
const userTypes = [
  ['BUILT_IN', 'Built-in'],
  ['CLOUD_IAM_USER', 'IAM user'],
  ['CLOUD_IAM_SERVICE_ACCOUNT', 'IAM service account'],
] as const;

export function Users({ url, data, engine = 'postgres', environmentName, protectionTier, isManaged, busy, mutate, reportAdminResult, secrets, iamAuthEnabled }: {
  url: string;
  data: DatabaseUser[];
  engine?: DatabaseEngine;
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  isManaged: boolean;
  busy: boolean;
  mutate: Mutate;
  reportAdminResult: ReportAdminResult;
  secrets: WorkspaceResource[];
  iamAuthEnabled?: boolean;
}) {
  const [name, setName] = useState('');
  const [type, setType] = useState('BUILT_IN');
  const [password, setPassword] = useState('');
  const [secretId, setSecretId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [formError, setFormError] = useState('');
  const [cutoverStrategy, setCutoverStrategy] = useState<'managed_maintenance' | 'manual_maintenance'>('managed_maintenance');
  const [maintenanceAcknowledged, setMaintenanceAcknowledged] = useState(false);
  const [savedSecret, setSavedSecret] = useState<{
    secretId: string;
    version?: string;
    rollout: SecretRollout;
    rolloutChangeId?: string;
    rolloutChangeStatus?: AdminMutationRecord['rolloutChangeStatus'];
    rolloutAppliedAt?: string;
    pending: boolean;
  } | null>(null);
  const [grantRole, setGrantRole] = useState('');
  const [grantMode, setGrantMode] = useState<'app' | 'migrations'>('app');
  const [editing, setEditing] = useState<DatabaseUser | null>(null);
  const [deleting, setDeleting] = useState<DatabaseUser | null>(null);
  const builtIn = type === 'BUILT_IN';
  const isMysql = engine === 'mysql';
  const adminUser = defaultAdminUser(engine);
  const authenticationAvailable = builtIn || iamAuthEnabled !== false;
  const effectiveSecretId = isManaged ? secretId : '';
  const needsConfirmation = userRequiresConfirmation({
    protectionTier,
    editing: Boolean(editing),
    builtIn,
    secretId: effectiveSecretId,
  });
  const deleteConfirmationEnvironment = protectionTier === 'protected' ? environmentName : undefined;
  const readyCredentials = !builtIn || !!password || (isManaged && !!effectiveSecretId.trim());
  const effectiveCutoverStrategy = isManaged && effectiveSecretId.trim() ? cutoverStrategy : 'manual_maintenance';
  const readyCutover = !editing || maintenanceAcknowledged;

  function clearCredentials() {
    setPassword('');
    setSecretId('');
    setConfirmation('');
    setMaintenanceAcknowledged(false);
    setCutoverStrategy('managed_maintenance');
    setSavedSecret(null);
  }

  function resetUser(user: DatabaseUser | null) {
    setEditing(user);
    setName(user?.name ?? '');
    setType(user?.type ?? 'BUILT_IN');
    setFormError('');
    clearCredentials();
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!readyCredentials || !readyCutover || !authenticationAvailable || (needsConfirmation && (!environmentName || confirmation !== environmentName))) return;
    if (!editing) {
      try {
        databaseUserToCreate(name.trim(), type as DatabaseUserType, engine);
      } catch (failure) {
        setFormError(errorMessage(failure, 'Enter a valid database user name.'));
        return;
      }
    }
    setFormError('');
    const body = {
      name: name.trim(), type,
      ...(editing?.host ? { host: editing.host } : {}),
      ...(builtIn && password ? { password } : {}),
      ...(builtIn && isManaged && effectiveSecretId.trim() ? { secretId: effectiveSecretId.trim() } : {}),
      ...(editing ? { cutoverStrategy: effectiveCutoverStrategy, maintenanceAcknowledged: true } : {}),
      ...(needsConfirmation ? { confirmation } : {}),
    };
    setPassword('');
    setSavedSecret(null);
    await mutate(async () => {
      const result = await sendWithOverrides<AdminMutationResult>(url, body, { method: editing ? 'PATCH' : 'POST' });
      resetUser(null);
      if (result?.mutation) {
        reportAdminResult(result);
      }
      if (result?.secretId) {
        setSavedSecret({
          secretId: result.secretId,
          version: result.secretVersion,
          rollout: result.secretRollout,
          rolloutChangeId: result.mutation?.rolloutChangeId,
          rolloutChangeStatus: result.mutation?.rolloutChangeStatus,
          rolloutAppliedAt: result.mutation?.rolloutAppliedAt,
          pending: result.mutation?.status === 'running',
        });
      }
      if (!editing && result?.name && result.type && result.type !== 'BUILT_IN') {
        setGrantRole(result.name);
        setGrantMode('app');
      }
    });
  }

  return <>
    <Section title="Database users">
      {data.length === 0 && <p className="text-muted-foreground">This instance has no users.</p>}
      <ul className="divide-y divide-border">
        {data.map(user => <li key={`${user.name}/${user.type}/${user.host ?? ''}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <div className="min-w-0">
            <p className="break-all font-mono">
              {user.type === 'CLOUD_IAM_SERVICE_ACCOUNT'
                ? <SensitiveServiceAccount email={user.name} className="break-all" />
                : <Sensitive value={user.name} what="database user" className="break-all" />}
            </p>
            <p className="text-xs text-muted-foreground">{userTypes.find(([value]) => value === user.type)?.[1] ?? user.type}</p>
          </div>
          <div className="flex flex-wrap gap-1">
            {user.type === 'BUILT_IN' && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => resetUser(user)}>Rotate password</Button>}
            {(user.type === 'CLOUD_IAM_USER' || user.type === 'CLOUD_IAM_SERVICE_ACCOUNT') && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setGrantRole(current => current === user.name ? '' : user.name)}>
                {grantRole === user.name ? 'Hide SQL GRANTs' : 'SQL GRANTs'}
              </Button>
            )}
            {!isSystemDatabaseObjectName(user.name, engine) &&
              !['CLOUD_IAM_GROUP_USER', 'CLOUD_IAM_GROUP_SERVICE_ACCOUNT'].includes(user.type) &&
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(user)}>Delete</Button>}
          </div>
        </li>)}
      </ul>
      {grantRole && (
        <div className="grid gap-2.5 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              {databaseEngineLabel(engine)} permissions for{' '}
              <code className="font-mono">
                {grantRole.includes('gserviceaccount.com')
                  ? <SensitiveServiceAccount email={grantRole} />
                  : <Sensitive value={grantRole} what="database user" />}
              </code>
            </p>
            <div className="flex items-center gap-1">
              <Button type="button" size="xs" variant={grantMode === 'app' ? 'secondary' : 'ghost'} onClick={() => setGrantMode('app')}>
                App runtime
              </Button>
              <Button type="button" size="xs" variant={grantMode === 'migrations' ? 'secondary' : 'ghost'} onClick={() => setGrantMode('migrations')}>
                Migrations / DDL
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setGrantRole('')}>Dismiss</Button>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {isManaged
              ? <>When a Soldeck Service or Job is bound to this Managed Database with IAM auth enabled, Soldeck grants <code className="font-mono">roles/cloudsql.instanceUser</code> only to that bound workload&apos;s dedicated runtime Service Account. External workloads or human IAM users need <code className="font-mono">roles/cloudsql.instanceUser</code> granted separately in GCP IAM.</>
              : <>This is an External Database. Ensure <code className="font-mono">{grantRole.includes('gserviceaccount.com') ? <SensitiveServiceAccount email={grantRole} /> : <Sensitive value={grantRole} what="database user" />}</code> has <code className="font-mono">roles/cloudsql.instanceUser</code> in GCP IAM before connecting.</>}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {isMysql ? (
              <>Run this statement once as a Built-in user of this database (a new MySQL database has no <code className="font-mono">{adminUser}</code> user, and a Built-in user created here may grant permissions), replacing <code className="font-mono">&lt;DATABASE&gt;</code> with your target database name.</>
            ) : (
              <>Run these statements once in your target database as <code className="font-mono">{adminUser}</code>. Note: <code className="font-mono">ALTER DEFAULT PRIVILEGES FOR ROLE</code> only applies to future tables created by that owner role, so replace <code className="font-mono">&quot;{adminUser}&quot;</code> if a separate migration role creates your tables.</>
            )}
          </p>
          <CopyValue
            label={grantMode === 'migrations'
              ? (isMysql ? 'SQL GRANT snippet (with table changes)' : 'SQL GRANT snippet (with schema CREATE)')
              : 'SQL GRANT snippet (least-privilege runtime)'}
            value={iamUserGrantSql(grantRole, grantMode, adminUser, engine)}
            sensitive="SQL GRANT snippet"
          />
        </div>
      )}
      {deleting && <DeletePrompt key={`${deleting.name}/${deleting.type}/${deleting.host ?? ''}`} label={deleting.name} environmentName={deleteConfirmationEnvironment} busy={busy} cancel={() => setDeleting(null)}
        remove={confirmationText => void mutate(async () => {
          const result = await sendWithOverrides<AdminMutationResult>(url, { name: deleting.name, type: deleting.type, ...(deleting.host ? { host: deleting.host } : {}), confirmation: confirmationText }, { method: 'DELETE' });
          if (result?.mutation) reportAdminResult(result);
          setDeleting(null);
        })} />}
    </Section>
    {savedSecret && (
      <InlineAlert
        tone={savedSecret.pending ? 'info' : 'success'}
        title={savedSecret.pending ? 'Password update in progress' : 'Password stored in Secret Manager'}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {savedSecret.pending ? (
              <>
                Waiting for Cloud SQL to finish before publishing to <code className="font-mono">{savedSecret.secretId}</code>.
                Destination secret remains unchanged until Cloud SQL succeeds.
              </>
            ) : (
              <>
                Saved as {savedSecret.version ? (
                  <>version <code className="font-mono">{savedSecret.version.includes('projects/') ? <Sensitive value={savedSecret.version} what="secret version path" className="break-all" /> : savedSecret.version}</code> of </>
                ) : <>a new version of </>}
                <code className="font-mono">{savedSecret.secretId}</code> (never echoed in API responses).{' '}
                {describeSecretRollout(savedSecret.rollout, savedSecret.rolloutChangeId, savedSecret.rolloutAppliedAt, savedSecret.rolloutChangeStatus) ?? ''}
              </>
            )}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={() => setSavedSecret(null)}>Dismiss</Button>
        </div>
      </InlineAlert>
    )}
    <Section title={editing ? `Rotate password for ${editing.name}` : 'Create user'}>
      <form className="grid gap-3" onSubmit={event => void save(event)}>
        {!editing && <>
          <Field label="Authentication">
            <NativeSelect value={type} onChange={event => { setType(event.target.value); setFormError(''); clearCredentials(); }}>
              {userTypes.map(([value, label]) => <NativeSelectOption key={value} value={value}>{label}</NativeSelectOption>)}
            </NativeSelect>
          </Field>
          <Field
            label={builtIn ? 'Username' : 'IAM principal'}
            hint={builtIn
              ? (isMysql ? `Up to ${MYSQL_USER_NAME_MAX} characters.` : undefined)
              : (isMysql
                ? `Enter the full email address. MySQL signs IAM users in by the part before @ (up to ${MYSQL_USER_NAME_MAX} characters).`
                : 'Use the principal’s email address.')}
          >
            <Input
              value={name}
              maxLength={builtIn && isMysql ? MYSQL_USER_NAME_MAX : undefined}
              onChange={event => { setName(event.target.value); setFormError(''); }}
              required
              autoComplete="off"
            />
          </Field>
        </>}
        {formError && <InlineAlert>{formError}</InlineAlert>}
        {!authenticationAvailable && <InlineAlert tone="warning">Enable IAM database authentication in the instance settings before adding IAM users.</InlineAlert>}
        {builtIn && <>
          <Field
            label="Password"
            optional={isManaged}
            hint={isManaged
              ? 'Enter a password (8–1024 characters), or leave blank and provide a Secret Manager secret ID below to generate and store one. Passwords are never echoed back.'
              : 'Enter a password (8–1024 characters). Passwords are never echoed back. Secret Manager storage is only available for Soldeck Managed Databases.'}
          >
            <Input type="password" autoComplete="new-password" minLength={8} maxLength={1024} required={!isManaged} value={password} onChange={event => setPassword(event.target.value)} />
          </Field>
          {isManaged && <>
            <Field
              label="Secret Manager secret ID"
              optional={!!password}
              hint={password
                ? 'Optional: also store this password in Secret Manager after Cloud SQL succeeds. Existing secrets must belong to this Environment.'
                : 'Required when leaving Password blank so the generated password is staged and published after Cloud SQL succeeds.'}
            >
              <Input list="database-secret-ids" value={secretId} onChange={event => setSecretId(event.target.value)} required={!password} autoComplete="off" />
            </Field>
            <datalist id="database-secret-ids">
              {secrets.map(secret => <option key={secret.key} value={secret.name} />)}
            </datalist>
          </>}
        </>}
        {editing && (
          <div className="grid gap-2.5 rounded-md border border-border bg-muted/20 p-3">
            <Field
              label="How apps switch to the new password"
              hint={isManaged && effectiveSecretId.trim()
                ? 'Soldeck prepares the update for the apps that use this secret before it changes the password in Cloud SQL, then applies it once you approve.'
                : 'You confirm in Soldeck once every app that connects to this database uses the new password.'}
            >
              <NativeSelect
                value={effectiveCutoverStrategy}
                disabled={!isManaged || !effectiveSecretId.trim()}
                onChange={event => setCutoverStrategy(event.target.value === 'manual_maintenance' ? 'manual_maintenance' : 'managed_maintenance')}
              >
                <NativeSelectOption value="managed_maintenance">Soldeck updates the apps (prepared switch-over)</NativeSelectOption>
                <NativeSelectOption value="manual_maintenance">I update the apps myself (manual switch-over)</NativeSelectOption>
              </NativeSelect>
            </Field>
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={maintenanceAcknowledged}
                onChange={event => setMaintenanceAcknowledged(event.target.checked)}
                className="mt-0.5"
              />
              <span>I acknowledge that rotating a built-in database password can interrupt new application connections until every app uses the new password.</span>
            </label>
          </div>
        )}
        {needsConfirmation && environmentName && <Field label={`Type ${environmentName} to confirm`}>
          <Input value={confirmation} onChange={event => setConfirmation(event.target.value)} required autoComplete="off" />
        </Field>}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={busy || !name.trim() || !readyCredentials || !readyCutover || !authenticationAvailable || (needsConfirmation && (!environmentName || confirmation !== environmentName))}>
            {editing ? 'Prepare password rotation' : 'Create user'}
          </Button>
          {editing && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => resetUser(null)}>Cancel</Button>}
        </div>
      </form>
    </Section>
  </>;
}
