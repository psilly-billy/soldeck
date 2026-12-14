'use client';

import { useState, type FormEvent } from 'react';
import type { LogicalDatabase } from '@soldeck/core';
import { LOGICAL_DATABASE_CHARSETS, type AdminMutationResult } from '../../../../../packages/core/src/database-admin';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { sendWithOverrides } from '@/lib/api';
import { Field } from './primitives';
import { type Mutate, type ReportAdminResult, Section, DeletePrompt } from './database-panel-parts';

export function LogicalDatabases({ url, data, environmentName, busy, mutate, reportAdminResult }: {
  url: string; data: LogicalDatabase[]; environmentName?: string; busy: boolean; mutate: Mutate; reportAdminResult: ReportAdminResult;
}) {
  const [name, setName] = useState('');
  const [charset, setCharset] = useState('');
  const [collation, setCollation] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  async function add(event: FormEvent) {
    event.preventDefault();
    const payload: Record<string, string> = { name: name.trim() };
    if (charset) payload.charset = charset;
    if (collation.trim()) payload.collation = collation.trim();
    if (await mutate(async () => {
      const result = await sendWithOverrides<AdminMutationResult>(url, payload);
      if (result?.mutation) reportAdminResult(result);
    })) {
      setName('');
      setCharset('');
      setCollation('');
    }
  }
  return <Section title="Logical databases">
    {data.length === 0 && <p className="text-muted-foreground">This instance has no databases.</p>}
    <ul className="divide-y divide-border">
      {data.map(database => <li key={database.name} className="flex items-center justify-between gap-2 py-2">
        <div className="min-w-0">
          <p className="break-all font-mono">{database.name}</p>
          <p className="text-xs text-muted-foreground">{[database.charset, database.collation].filter(Boolean).join(' · ')}</p>
        </div>
        {!['postgres', 'template0', 'template1'].includes(database.name.toLowerCase()) && !/^(cloudsql|pg_)/i.test(database.name) &&
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(database.name)}>Delete</Button>}
      </li>)}
    </ul>
    {deleting && <DeletePrompt key={deleting} label={deleting} environmentName={environmentName} busy={busy} cancel={() => setDeleting(null)}
      remove={confirmation => void mutate(async () => {
        const result = await sendWithOverrides<AdminMutationResult>(url, { name: deleting, confirmation }, { method: 'DELETE' });
        if (result?.mutation) reportAdminResult(result);
        setDeleting(null);
      })} />}
    <form className="grid gap-3 border-t border-border pt-3 sm:grid-cols-3 sm:items-end" onSubmit={event => void add(event)}>
      <Field label="New database name">
        <Input required value={name} onChange={event => setName(event.target.value)} autoComplete="off" />
      </Field>
      <Field label="Charset" optional>
        <NativeSelect value={charset} onChange={event => setCharset(event.target.value)}>
          <NativeSelectOption value="">Cloud SQL default</NativeSelectOption>
          {LOGICAL_DATABASE_CHARSETS.map(item => (
            <NativeSelectOption key={item} value={item}>{item}</NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Collation" optional hint="Must match Cloud SQL template1 (typically en_US.UTF8).">
        <Input
          value={collation}
          onChange={event => setCollation(event.target.value)}
          placeholder="en_US.UTF8"
          maxLength={64}
          autoComplete="off"
          className="font-mono text-xs"
        />
      </Field>
      <div className="sm:col-span-3">
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>Create database</Button>
      </div>
    </form>
  </Section>;
}
