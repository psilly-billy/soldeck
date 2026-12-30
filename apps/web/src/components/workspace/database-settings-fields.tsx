'use client';

import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { MAX_CONNECTIONS_RANGE, databaseEngineLabel } from '../../../../../packages/core/src/database-engines';
import { databaseAvailabilityTypes } from '../../../../../packages/core/src/managed-extras';
import { POINT_IN_TIME_RECOVERY_COST } from '../../../../../packages/core/src/gcp-prices';
import { generateNextReplicaName } from './database-manage-model';
import { replicaTiers } from './model';
import { Field } from './primitives';
import { type PresetOption, PresetSelectField, ToggleRow, MONO_INPUT } from './resource-form-controls';
import {
  type FormValues, wholeNumber, defaultGrowthLimit, pick, type ReadReplicaFormRow, TIER_DETAIL,
} from './resource-form-model';

const STORAGE_LIMIT_PRESETS: readonly PresetOption[] = [
  { value: '0', label: 'No limit' },
  { value: '25', label: '25 GB' },
  { value: '50', label: '50 GB' },
  { value: '100', label: '100 GB' },
  { value: '250', label: '250 GB' },
  { value: '500', label: '500 GB' },
  { value: '1024', label: '1 TB (1024 GB)' },
];

const MAX_CONNECTIONS_PRESETS: readonly PresetOption[] = [
  { value: '', label: 'Cloud SQL default' },
  { value: '25', label: '25 connections' },
  { value: '50', label: '50 connections' },
  { value: '100', label: '100 connections' },
  { value: '200', label: '200 connections' },
  { value: '500', label: '500 connections' },
  { value: '1000', label: '1,000 connections' },
];

const SLOW_QUERY_PRESETS: readonly PresetOption[] = [
  { value: '', label: 'Disabled (default)' },
  { value: '250', label: 'Slower than 250 ms' },
  { value: '500', label: 'Slower than 500 ms' },
  { value: '1000', label: 'Slower than 1 second' },
  { value: '5000', label: 'Slower than 5 seconds' },
  { value: '0', label: 'Every query (0 ms)' },
];

const BACKUP_RETENTION_PRESETS: readonly PresetOption[] = [
  { value: '7', label: '7 backups (default)' },
  { value: '14', label: '14 backups' },
  { value: '30', label: '30 backups' },
];

export function DatabaseSettingsFields({ values, set, region, protectedEnvironment }: {
  values: FormValues;
  set: <K extends keyof FormValues>(field: K, value: FormValues[K]) => void;
  region: string;
  protectedEnvironment: boolean;
}) {
  const zonePresets: readonly PresetOption[] = [
    { value: '', label: 'Automatic (Google chooses)' },
    { value: `${region}-a`, label: `${region}-a` },
    { value: `${region}-b`, label: `${region}-b` },
    { value: `${region}-c`, label: `${region}-c` },
  ];
  const requestedStorage = wholeNumber(values.storageGb);
  const defaultLimit = defaultGrowthLimit(values.storageGb);
  const isMysql = values.databaseEngine === 'mysql';
  const engineName = databaseEngineLabel(values.databaseEngine);
  const connectionsRange = MAX_CONNECTIONS_RANGE[values.databaseEngine];
  const postgresOnlyHint = 'PostgreSQL setting. MySQL databases do not have it.';
  const storageLimitPresets: readonly PresetOption[] = [
    { value: '', label: defaultLimit === undefined ? 'Default (twice the size, at least 100 GB)' : `Default: ${defaultLimit} GB (twice the size, at least 100 GB)` },
    ...STORAGE_LIMIT_PRESETS.map(option => {
      const gb = Number(option.value);
      return gb > 0 && Number.isFinite(requestedStorage) && gb < requestedStorage
        ? { ...option, disabled: true }
        : option;
    }),
  ];

  return (
    <div className="space-y-4 sm:col-span-2">
      {/* Availability & zone */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Availability & zone</h4>
        </div>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field label="Deployment" hint="Regional HA keeps a standby in a second zone, lets you recover to a point in time, and costs about twice as much.">
            <NativeSelect value={values.availabilityType} onChange={event => {
              const availability = pick(event.target.value, databaseAvailabilityTypes, 'ZONAL');
              set('availabilityType', availability);
              if (availability === 'REGIONAL') {
                if (values.tierPreset === 'micro') set('tierPreset', 'small');
                set('backupEnabled', true);
                set('pointInTimeRecovery', true);
              }
            }}>
              <NativeSelectOption value="ZONAL">Zonal (single zone)</NativeSelectOption>
              <NativeSelectOption value="REGIONAL">Regional HA (multi-zone)</NativeSelectOption>
            </NativeSelect>
          </Field>
          <PresetSelectField
            label="Preferred zone"
            hint="Pin to a specific zone or let Google choose."
            value={values.preferredZone}
            options={zonePresets}
            onChange={next => set('preferredZone', next)}
            customInputProps={{ type: 'text', placeholder: `${region}-d` }}
          />
        </div>
      </section>

      {/* Backup & recovery */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Backups & recovery</h4>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <ToggleRow
            label="Automated daily backups"
            description={values.readReplicas.length > 0
              ? 'Scheduled Cloud SQL snapshots for recovery. Required while Managed Read Replicas are configured.'
              : 'Scheduled Cloud SQL snapshots for recovery.'}
            checked={values.backupEnabled}
            disabled={values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0}
            onChange={checked => {
              if (!checked && (values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0)) return;
              set('backupEnabled', checked);
              if (!checked) set('pointInTimeRecovery', false);
            }}
          />
          <ToggleRow
            label="Point-in-time recovery"
            description={`Lets you restore or clone the database as it was at any moment in the last few days, not only at a daily backup. No extra monthly charge: ${POINT_IN_TIME_RECOVERY_COST.note} Required for read replicas and for cloning to a point in time. On a database that already runs, turning it on or off restarts the database.`}
            checked={values.pointInTimeRecovery}
            disabled={!values.backupEnabled || values.availabilityType === 'REGIONAL' || values.readReplicas.length > 0}
            onChange={checked => set('pointInTimeRecovery', checked)}
          />
        </div>
        {values.backupEnabled && (
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Backup window (UTC)">
              <Input
                type="time"
                required
                value={values.backupStartTime}
                onChange={event => set('backupStartTime', event.target.value)}
              />
            </Field>
            <PresetSelectField
              label="Backups retained"
              hint="Number of automated backup snapshots retained."
              value={values.backupRetention}
              options={BACKUP_RETENTION_PRESETS}
              onChange={next => set('backupRetention', next)}
              customInputProps={{ type: 'number', min: 1, max: 365, required: true, placeholder: 'Backup count (1–365)' }}
            />
          </div>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Soldeck configures transaction-log retention to the smaller of the backup count and 7 days. Snapshot retention is a count, not a duration.
        </p>
      </section>

      {/* Storage & database flags */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Storage & database flags</h4>
        </div>
        <div className="grid gap-2">
          <ToggleRow
            label="Automatic storage increases"
            description="Automatically expand disk capacity before running out of space."
            checked={values.diskAutoresize}
            onChange={checked => set('diskAutoresize', checked)}
          />
          {values.diskAutoresize && (
            <div className="sm:max-w-xs">
              <PresetSelectField
                label="Storage growth limit"
                hint="How large automatic increases may make the disk. Cloud SQL storage can never be made smaller. 0 means no limit."
                value={values.diskAutoresizeLimitGb}
                options={storageLimitPresets}
                onChange={next => set('diskAutoresizeLimitGb', next)}
                customInputProps={{ type: 'number', min: 0, max: 65536, required: true, placeholder: 'GB (0 = unlimited)' }}
              />
            </div>
          )}
          <ToggleRow
            label="IAM database authentication"
            description="Allow Cloud Run services and GCP identities to connect without passwords."
            checked={values.iamAuthEnabled}
            onChange={checked => set('iamAuthEnabled', checked)}
          />
          <ToggleRow
            label="Deletion protection"
            description={protectedEnvironment
              ? 'Always enabled while this Environment is Protected. Switch the Environment to Standard to manage deletion protection per database.'
              : 'Google Cloud refuses to delete this database and its read replicas, from Soldeck, the Cloud Console or gcloud, until this is turned off. It guards against deleting it by mistake. To delete the database, turn this off and apply that change first.'}
            checked={protectedEnvironment || values.deletionProtection}
            disabled={protectedEnvironment}
            onChange={checked => {
              if (!protectedEnvironment) set('deletionProtection', checked);
            }}
          />
        </div>
        <div className="grid items-start gap-3 border-t border-border/70 pt-3 sm:grid-cols-2">
          <PresetSelectField
            label="Maximum connections"
            hint={`Override ${engineName} max_connections (${connectionsRange.min} to ${connectionsRange.max}).`}
            value={values.maxConnections}
            options={MAX_CONNECTIONS_PRESETS}
            onChange={next => set('maxConnections', next)}
            customInputProps={{ type: 'number', min: connectionsRange.min, max: connectionsRange.max, placeholder: 'e.g. 150' }}
          />
          <PresetSelectField
            label="Slow query logging"
            hint={isMysql ? postgresOnlyHint : 'Record slow queries to Cloud Logging.'}
            value={values.logMinDurationMs}
            options={SLOW_QUERY_PRESETS}
            disabled={isMysql}
            onChange={next => set('logMinDurationMs', next)}
            customInputProps={{ type: 'number', min: -1, max: 2147483647, placeholder: 'Milliseconds (-1 disables)' }}
          />
          <Field label="Work memory (work_mem, KB)" optional hint={isMysql ? postgresOnlyHint : 'Per-operation sort/hash memory (64–2147483647 KB).'}>
            <Input
              type="number"
              inputMode="numeric"
              min={64}
              max={2147483647}
              step={1}
              disabled={isMysql}
              value={values.flagWorkMem}
              onChange={event => set('flagWorkMem', event.target.value)}
              placeholder="Cloud SQL default"
              className={MONO_INPUT}
            />
          </Field>
          <Field label="Maintenance work memory (maintenance_work_mem, KB)" optional hint={isMysql ? postgresOnlyHint : 'VACUUM/index memory (1024–2147483647 KB).'}>
            <Input
              type="number"
              inputMode="numeric"
              min={1024}
              max={2147483647}
              step={1}
              disabled={isMysql}
              value={values.flagMaintenanceWorkMem}
              onChange={event => set('flagMaintenanceWorkMem', event.target.value)}
              placeholder="Cloud SQL default"
              className={MONO_INPUT}
            />
          </Field>
          <div className="sm:col-span-2 sm:max-w-xs">
            <Field label="Query statistics (pg_stat_statements)" hint={isMysql ? postgresOnlyHint : 'Track execution stats across queries.'}>
              <NativeSelect value={values.pgStatStatements} disabled={isMysql} onChange={event => set('pgStatStatements', event.target.value)}>
                <NativeSelectOption value="">Cloud SQL default</NativeSelectOption>
                <NativeSelectOption value="true">Top-level statements</NativeSelectOption>
                <NativeSelectOption value="false">Disabled</NativeSelectOption>
              </NativeSelect>
            </Field>
          </div>
        </div>
      </section>

      {/* Managed read replicas */}
      <section className="grid gap-3 rounded-lg border border-border bg-card/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Read replicas</h4>
            <p className="text-xs text-muted-foreground">
              Created by Soldeck on the private network with encrypted connections only. Requires automated backups and point-in-time recovery.
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              if (!values.backupEnabled) set('backupEnabled', true);
              if (!values.pointInTimeRecovery) set('pointInTimeRecovery', true);
              const defaultName = generateNextReplicaName(
                values.name,
                values.readReplicas.map(item => item.name),
              );
              set('readReplicas', [
                ...values.readReplicas,
                {
                  name: defaultName,
                  region: '',
                  tierPreset: 'small',
                  storageGb: String(Number.isFinite(requestedStorage) && requestedStorage >= 10 ? requestedStorage : 10),
                  availabilityType: 'ZONAL',
                },
              ]);
            }}
          >
            Add read replica
          </Button>
        </div>

        {values.readReplicas.length === 0 ? (
          <p className="text-xs text-muted-foreground">No read replicas configured.</p>
        ) : (
          <div className="grid gap-3">
            {values.readReplicas.map((replica, index) => {
              const updateReplica = (patch: Partial<ReadReplicaFormRow>) => {
                set(
                  'readReplicas',
                  values.readReplicas.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
                );
              };
              const minReplicaStorage = Math.max(
                Number.isFinite(requestedStorage) ? requestedStorage : 10,
                replica.appliedStorageGb ?? 10,
              );
              const isApplied = replica.appliedStorageGb !== undefined;
              return (
                <div key={`${index}-${replica.appliedRegion ?? 'new'}`} className="grid gap-2.5 rounded-md border border-border bg-background p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Replica #{index + 1}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => set('readReplicas', values.readReplicas.filter((_, idx) => idx !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <Field label="Replica instance name">
                      <Input
                        value={replica.name}
                        onChange={event => updateReplica({ name: event.target.value })}
                        required
                        maxLength={48}
                        className={MONO_INPUT}
                      />
                    </Field>
                    <Field
                      label="Region"
                      optional
                      hint={isApplied ? 'Region cannot be changed in place on an applied replica.' : `Defaults to ${region}.`}
                    >
                      <Input
                        value={replica.region}
                        onChange={event => updateReplica({ region: event.target.value })}
                        placeholder={region}
                        readOnly={isApplied}
                        className={cn(MONO_INPUT, isApplied && 'cursor-default text-muted-foreground')}
                      />
                    </Field>
                    <Field label="Dedicated machine size">
                      <NativeSelect
                        value={replica.tierPreset}
                        onChange={event => updateReplica({ tierPreset: pick(event.target.value, replicaTiers, 'small') })}
                      >
                        {replicaTiers.map(tier => (
                          <NativeSelectOption key={tier} value={tier}>{tier} · {TIER_DETAIL[tier]}</NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </Field>
                    <Field label="Storage (GB)" hint={`At least ${minReplicaStorage} GB.`}>
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={minReplicaStorage}
                        max={65536}
                        step={1}
                        required
                        value={replica.storageGb}
                        onChange={event => updateReplica({ storageGb: event.target.value })}
                        className={MONO_INPUT}
                      />
                    </Field>
                    <Field label="Availability" className="sm:col-span-2">
                      <NativeSelect
                        value={replica.availabilityType}
                        onChange={event => updateReplica({ availabilityType: event.target.value === 'REGIONAL' ? 'REGIONAL' : 'ZONAL' })}
                      >
                        <NativeSelectOption value="ZONAL">Zonal (default)</NativeSelectOption>
                        <NativeSelectOption value="REGIONAL">Regional HA</NativeSelectOption>
                      </NativeSelect>
                    </Field>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
