'use client';

import { useState } from 'react';
import type { LogicalDatabase } from '@soldeck/core';
import type { DatabaseEngine } from '../../../../../packages/core/src/database-engines';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import type { WorkspaceResource } from './model';
import { Field, InlineAlert } from './primitives';
import { type InstanceDetails, type QueueOperation, Section, CopyValue } from './database-panel-parts';

export function Transfer({ details, engine = 'postgres', queue, busy, databases, buckets }: {
  details: InstanceDetails | null; engine?: DatabaseEngine; queue: QueueOperation; busy: boolean; databases: LogicalDatabase[]; buckets: WorkspaceResource[];
}) {
  const [direction, setDirection] = useState<'db_import' | 'db_export'>('db_export');
  const [fileType, setFileType] = useState<'SQL' | 'CSV'>('SQL');
  const [gsUri, setGsUri] = useState('');
  const [databaseNameInput, setDatabaseNameInput] = useState<string | null>(null);
  const [tableName, setTableName] = useState('');
  const databaseName = databaseNameInput ?? (engine === 'mysql' ? '' : 'postgres');
  const importing = direction === 'db_import';
  return <Section title="Import or export">
    <form className="grid gap-3" onSubmit={event => {
      event.preventDefault();
      void queue(direction, {
        gsUri: gsUri.trim(), databaseName: databaseName.trim(), fileType,
        ...(fileType === 'CSV' ? { tableName: tableName.trim() } : {}),
      });
    }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Direction">
          <NativeSelect value={direction} onChange={event => setDirection(event.target.value === 'db_import' ? 'db_import' : 'db_export')}>
            <NativeSelectOption value="db_export">Export to Cloud Storage</NativeSelectOption>
            <NativeSelectOption value="db_import">Import from Cloud Storage</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field label="File format">
          <NativeSelect value={fileType} onChange={event => setFileType(event.target.value === 'CSV' ? 'CSV' : 'SQL')}>
            <NativeSelectOption value="SQL">SQL</NativeSelectOption>
            <NativeSelectOption value="CSV">CSV</NativeSelectOption>
          </NativeSelect>
        </Field>
      </div>
      <Field label="Cloud Storage object">
        <Input value={gsUri} onChange={event => setGsUri(event.target.value)} list="database-transfer-buckets" required placeholder="gs://bucket/path/data.sql" />
      </Field>
      <datalist id="database-transfer-buckets">
        {buckets.map(bucket => <option key={bucket.key} value={`gs://${bucket.name}/`} />)}
      </datalist>
      <Field label="Database name">
        <Input
          value={databaseName}
          onChange={event => setDatabaseNameInput(event.target.value)}
          list="database-transfer-names"
          placeholder={engine === 'mysql' ? 'e.g. app_db' : 'postgres'}
          required
        />
      </Field>
      <datalist id="database-transfer-names">
        {databases.map(database => <option key={database.name} value={database.name} />)}
      </datalist>
      {fileType === 'CSV' && <Field label="Table name" hint="Use schema.table when the table is outside the default schema.">
        <Input value={tableName} onChange={event => setTableName(event.target.value)} required />
      </Field>}
      {details?.serviceAccountEmailAddress && <CopyValue label="Cloud SQL service account" value={details.serviceAccountEmailAddress} serviceAccount />}
      <p className="text-xs text-muted-foreground">Soldeck grants the Cloud SQL service account a temporary conditional bucket binding (requiring uniform bucket-level access) and revokes it automatically once the transfer finishes.</p>
      {importing && <InlineAlert tone="warning">Import writes to the selected database. Check the file and destination before continuing.</InlineAlert>}
      <Button type="submit" size="sm" className="justify-self-start" disabled={busy}>{importing ? 'Start import' : 'Start export'}</Button>
    </form>
  </Section>;
}
