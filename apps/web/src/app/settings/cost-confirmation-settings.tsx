'use client';

import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/workspace/primitives';
import { errorMessage, sendJson } from '@/lib/api';
import { DEFAULT_COST_CONFIRMATION_USD, MAX_COST_CONFIRMATION_USD } from '../../../../../packages/core/src/cost-confirmation';

/**
 * The amount above which Soldeck asks before a change that costs more (`PATCH /api/install/settings`).
 * One setting for the whole install, kept in its database.
 */
export function CostConfirmationSettings({ initialUsd }: { initialUsd: number }) {
  const inputId = useId();
  const helpId = useId();
  const [saved, setSaved] = useState(initialUsd);
  const [value, setValue] = useState(String(initialUsd));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const amount = Number(value);
  const valid = value.trim() !== '' && Number.isInteger(amount) && amount >= 0 && amount <= MAX_COST_CONFIRMATION_USD;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !valid) return;
    setPending(true);
    setError('');
    setMessage('');
    try {
      const result = await sendJson<{ costConfirmationUsd: number }>('/api/install/settings', { costConfirmationUsd: amount }, { method: 'PATCH' });
      setSaved(result.costConfirmationUsd);
      setValue(String(result.costConfirmationUsd));
      setMessage('Saved.');
    } catch (err) {
      setError(errorMessage(err, 'Could not save the amount. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel className="grid gap-4 p-4 sm:p-5">
      <form onSubmit={submit} className="grid gap-3">
        <label htmlFor={inputId} className="grid gap-1.5 text-sm font-medium text-foreground">
          Ask before a change that adds more than (US dollars a month)
          <Input
            id={inputId}
            type="number"
            inputMode="numeric"
            min={0}
            max={MAX_COST_CONFIRMATION_USD}
            step={1}
            value={value}
            onChange={event => { setValue(event.target.value); setMessage(''); }}
            aria-describedby={helpId}
            aria-invalid={!valid}
            disabled={pending}
            className="max-w-40"
          />
        </label>
        <p id={helpId} className="text-xs leading-relaxed text-muted-foreground">
          Soldeck estimates the fixed monthly charges of every change from Google&apos;s list prices. When a change adds more than
          this amount, or lets a database&apos;s storage grow with no limit, Soldeck asks &quot;Are you sure?&quot; and shows the
          estimate before anything is sent to Google Cloud. It asks in every environment, also one that does not review its
          changes. 0 asks about every change that adds a fixed charge. The default is ${DEFAULT_COST_CONFIRMATION_USD}.
        </p>
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={pending || !valid || amount === saved}>
            {pending ? 'Saving…' : 'Save amount'}
          </Button>
          {message && <span role="status" className="text-xs text-muted-foreground">{message}</span>}
        </div>
        {!valid && <p className="text-xs text-destructive">Enter a whole number from 0 to {MAX_COST_CONFIRMATION_USD.toLocaleString('en-US')}.</p>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </form>
    </Panel>
  );
}
