'use client';

/**
 * The plain environment variables of a Service: one editor and one set of checks, shared by Edit
 * configuration (`resource-form.tsx`) and both Deploy forms that create a new Service
 * (`container-image-deploy.tsx`, `github-deploy-form.tsx`). The server checks the same rules
 * again (`parseWorkloadEnv`, and the names bound Secrets are injected under).
 */
import { parseWorkloadEnv, WORKLOAD_ENV_LIMITS, type WorkloadEnvVar } from '../../../../../packages/core/src/managed-resources';
import { secretEnvClash } from '../../../../../packages/core/src/managed-extras';
import { errorMessage } from '@/lib/api';
import { KeyValueRows, type KeyValueRow } from './job-bucket-fields';

/** The variables the rows describe, in order. Rows left completely empty are ignored. */
export function serviceEnvFromRows(rows: readonly KeyValueRow[]): WorkloadEnvVar[] {
  return rows.filter(row => row.key.trim() !== '' || row.value !== '').map(row => ({ name: row.key.trim(), value: row.value }));
}

/**
 * The first problem with the rows, or null: the server's rule for names and values, and a name a
 * bound Secret is injected under (`secretEnvNames`: variable name to the Secret's name).
 */
export function serviceEnvProblem(rows: readonly KeyValueRow[], secretEnvNames?: ReadonlyMap<string, string>): string | null {
  const env = serviceEnvFromRows(rows);
  try {
    parseWorkloadEnv(env);
  } catch (error) {
    return errorMessage(error, 'Enter valid environment variables.');
  }
  const clash = env.find(variable => secretEnvNames?.has(variable.name));
  return clash ? secretEnvClash.variable(clash.name, secretEnvNames!.get(clash.name)!) : null;
}

export function ServiceEnvFields({ rows, onChange, disabled, ownUrlEnv = [], topicEnv = [] }: {
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
  disabled: boolean;
  /** Variables Soldeck sets to the service's own address (`ownUrlEnv`): shown, not editable. */
  ownUrlEnv?: readonly string[];
  /** Variables Soldeck sets from Pub/Sub topics: shown, not editable. */
  topicEnv?: readonly string[];
}) {
  return (
    <>
    <KeyValueRows
      legend="Environment variables"
      hint={<>
        Plain values, not secrets: anyone who can read this Service&apos;s configuration in Soldeck or Google Cloud sees them.
        For passwords and keys, bind a Secret instead; it is injected under its own name.
        Soldeck changes only the variables listed here. Variables set outside Soldeck (Cloud Console, gcloud) are kept,
        and the change preview names every variable a change adds, changes or removes.
      </>}
      rows={rows}
      onChange={onChange}
      keyLabel="Variable name"
      valueLabel="Variable value"
      keyPlaceholder="LOG_LEVEL"
      valuePlaceholder="info"
      addLabel="Add variable"
      max={WORKLOAD_ENV_LIMITS.maxEnvVars}
      disabled={disabled}
    />
    {ownUrlEnv.length > 0 && (
      <p className="text-xs leading-relaxed text-muted-foreground" data-testid="own-url-env">
        Set by Soldeck to this service&apos;s address (https://{'<name>-<project number>.<region>'}.run.app), not editable here:{' '}
        <span className="break-all font-mono text-foreground">{ownUrlEnv.join(', ')}</span>.
      </p>
    )}
    {topicEnv.length > 0 && (
      <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" data-testid="service-topic-env">
        Set by Soldeck from Pub/Sub topics, not editable here:{' '}
        <span className="break-all font-mono text-foreground">{topicEnv.join(', ')}</span>.
      </p>
    )}
    </>
  );
}
