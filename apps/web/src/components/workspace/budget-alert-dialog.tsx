'use client';

import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Bell, LoaderCircle, Plus, Trash2, X } from 'lucide-react';
import { BUDGET_LIMITS, type BillingBudget } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { errorMessage } from '@/lib/api';
import { BillingClientError, billingRequestJson, type BudgetMutationResponse } from './billing-model';
import {
  budgetAlertsEqual, defaultBudgetName, formatThresholdPreview, initialBudgetAlertDraft,
  nextSuggestedThresholdPercent, parseThresholdPercentDraft, toBudgetAlertInput,
  validateBudgetAlertDraft, type BudgetAlertDraft,
} from './budget-alert-model';
import { InlineAlert } from './primitives';

interface ServerErrorState {
  message: string;
  guidance: string | null;
}

function toServerError(err: unknown, fallback: string): ServerErrorState {
  if (err instanceof BillingClientError) {
    return { message: err.message, guidance: err.guidance?.message ?? null };
  }
  return { message: errorMessage(err, fallback), guidance: null };
}

function BudgetAlertForm({
  targetId,
  projectId,
  budget,
  currency,
  submitting,
  setSubmitting,
  onClose,
  onSaved,
}: {
  targetId: string;
  projectId: string;
  budget: BillingBudget | null;
  currency: string | null;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  onClose: () => void;
  onSaved: (result: BudgetMutationResponse, mode: 'create' | 'edit') => void;
}) {
  const isEdit = budget !== null;
  const initialDraft = useMemo(() => initialBudgetAlertDraft(budget), [budget]);
  const initialParsed = useMemo(
    () => (budget ? validateBudgetAlertDraft(initialDraft, projectId).parsed : null),
    [budget, initialDraft, projectId],
  );

  const [draft, setDraft] = useState<BudgetAlertDraft>(initialDraft);
  const nextRowIdRef = useRef(initialDraft.thresholds.length + 1);
  const [touched, setTouched] = useState({ name: false, amount: false, thresholds: false, submitted: false });
  const [serverError, setServerError] = useState<ServerErrorState | null>(null);

  const nameId = useId();
  const nameErrorId = useId();
  const amountId = useId();
  const amountHintId = useId();
  const amountErrorId = useId();
  const thresholdsErrorId = useId();
  const rowErrorPrefix = useId();

  const validation = useMemo(() => validateBudgetAlertDraft(draft, projectId), [draft, projectId]);
  const isUnchanged = Boolean(
    isEdit && initialParsed && validation.parsed && budgetAlertsEqual(initialParsed, validation.parsed),
  );
  const saveReason = submitting
    ? null
    : (validation.firstError ?? (isUnchanged ? 'Nothing changed' : null));

  const showNameError = Boolean(validation.displayNameError && (touched.name || touched.submitted));
  const showAmountError = Boolean(validation.amountError && (touched.amount || touched.submitted));
  const showThresholdsError = Boolean(
    validation.thresholdsError && (touched.thresholds || touched.submitted || draft.thresholds.length > BUDGET_LIMITS.maxThresholds),
  );
  const addThresholdReason = draft.thresholds.length >= BUDGET_LIMITS.maxThresholds
    ? `A budget can have at most ${BUDGET_LIMITS.maxThresholds} alert levels.`
    : null;

  function addThresholdRow() {
    if (draft.thresholds.length >= BUDGET_LIMITS.maxThresholds) return;
    const id = nextRowIdRef.current++;
    setDraft(current => ({
      ...current,
      thresholds: [
        ...current.thresholds,
        { id, percent: nextSuggestedThresholdPercent(current.thresholds), forecast: false },
      ],
    }));
    setTouched(current => ({ ...current, thresholds: true }));
    setServerError(null);
  }

  function updateThresholdRow(id: number, patch: { percent?: string; forecast?: boolean }) {
    setDraft(current => ({
      ...current,
      thresholds: current.thresholds.map(row => (row.id === id ? { ...row, ...patch } : row)),
    }));
    setTouched(current => ({ ...current, thresholds: true }));
    setServerError(null);
  }

  function removeThresholdRow(id: number) {
    setDraft(current => ({
      ...current,
      thresholds: current.thresholds.filter(row => row.id !== id),
    }));
    setTouched(current => ({ ...current, thresholds: true }));
    setServerError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTouched({ name: true, amount: true, thresholds: true, submitted: true });
    if (submitting || saveReason || !validation.parsed) return;

    setSubmitting(true);
    setServerError(null);
    const input = toBudgetAlertInput(draft, validation.parsed);
    const body = isEdit
      ? { name: budget.name, ...(budget.etag ? { etag: budget.etag } : {}), ...input }
      : input;

    try {
      const result = await billingRequestJson<BudgetMutationResponse>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/billing/budgets`,
        {
          method: isEdit ? 'PATCH' : 'POST',
          body: JSON.stringify(body),
        },
      );
      onSaved(result, isEdit ? 'edit' : 'create');
      onClose();
    } catch (err) {
      setServerError(toServerError(err, 'Could not save this budget alert.'));
    } finally {
      setSubmitting(false);
    }
  }

  const amountDescribedBy = showAmountError ? `${amountHintId} ${amountErrorId}` : amountHintId;

  return (
    <form onSubmit={event => void handleSubmit(event)} noValidate className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Bell className="size-4 text-primary" aria-hidden="true" />
          {isEdit ? 'Edit budget alert' : 'New budget alert'}
        </DialogTitle>
        <DialogDescription>
          Google emails the billing account&apos;s administrators and users when spend reaches each level. An alert
          only tells you; it does not stop or cap spending, and figures in Google&apos;s billing can lag by a day or so.
        </DialogDescription>
      </DialogHeader>

      <div className="grid min-w-0 gap-1.5">
        <label htmlFor={nameId} className="text-[13px] font-medium text-foreground">
          Budget name{' '}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </label>
        <Input
          id={nameId}
          value={draft.displayName}
          placeholder={defaultBudgetName(projectId)}
          disabled={submitting}
          autoComplete="off"
          aria-invalid={showNameError || undefined}
          aria-describedby={showNameError ? nameErrorId : undefined}
          onChange={event => {
            setDraft(current => ({ ...current, displayName: event.target.value }));
            setTouched(current => ({ ...current, name: true }));
            setServerError(null);
          }}
          onBlur={() => setTouched(current => ({ ...current, name: true }))}
        />
        {showNameError && (
          <p id={nameErrorId} role="alert" className="text-xs text-destructive">
            {validation.displayNameError}
          </p>
        )}
      </div>

      <div className="grid min-w-0 gap-1.5">
        <label htmlFor={amountId} className="text-[13px] font-medium text-foreground">
          {currency ? `Monthly amount (${currency})` : 'Monthly amount'}
        </label>
        <Input
          id={amountId}
          type="text"
          inputMode="decimal"
          value={draft.amount}
          placeholder="50"
          disabled={submitting}
          autoComplete="off"
          aria-invalid={showAmountError || undefined}
          aria-describedby={amountDescribedBy}
          onChange={event => {
            setDraft(current => ({ ...current, amount: event.target.value }));
            setTouched(current => ({ ...current, amount: true }));
            setServerError(null);
          }}
          onBlur={() => setTouched(current => ({ ...current, amount: true }))}
        />
        <p id={amountHintId} className="text-xs text-muted-foreground">
          {currency
            ? `Monthly budget for this project only, in ${currency}.`
            : "Monthly budget for this project only, in your billing account's currency."}
        </p>
        {showAmountError && (
          <p id={amountErrorId} role="alert" className="text-xs text-destructive">
            {validation.amountError}
          </p>
        )}
      </div>

      <fieldset className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <legend className="text-[13px] font-medium text-foreground">Alert levels</legend>
          <GatedButton
            type="button"
            size="xs"
            variant="outline"
            reason={addThresholdReason}
            disabled={submitting}
            onClick={addThresholdRow}
          >
            <Plus className="size-3" aria-hidden="true" />
            Add alert level
          </GatedButton>
        </div>

        {showThresholdsError && (
          <p id={thresholdsErrorId} role="alert" className="text-xs text-destructive">
            {validation.thresholdsError}
          </p>
        )}

        <ul className="grid gap-2">
          {draft.thresholds.map((row, index) => {
            const rowError = validation.rowErrors[row.id] ?? null;
            const showRowError = Boolean(rowError && (touched.thresholds || touched.submitted));
            const rowErrorId = `${rowErrorPrefix}-${row.id}`;
            const validPercent = parseThresholdPercentDraft(row.percent);
            const preview = validation.parsedAmount !== null && validPercent !== null
              ? formatThresholdPreview(validation.parsedAmount, validPercent, currency)
              : null;

            return (
              <li key={row.id} className="grid gap-1">
                <div className="flex items-center gap-2">
                  <div className="relative w-24 shrink-0">
                    <Input
                      type="text"
                      inputMode="numeric"
                      value={row.percent}
                      disabled={submitting}
                      autoComplete="off"
                      aria-label={`Alert level ${index + 1} percent`}
                      aria-invalid={showRowError || undefined}
                      aria-describedby={showRowError ? rowErrorId : undefined}
                      className="pr-7 font-mono text-xs md:text-xs"
                      onChange={event => updateThresholdRow(row.id, { percent: event.target.value })}
                      onBlur={() => setTouched(current => ({ ...current, thresholds: true }))}
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-xs text-muted-foreground"
                    >
                      %
                    </span>
                  </div>
                  <NativeSelect
                    value={row.forecast ? 'forecast' : 'actual'}
                    disabled={submitting}
                    aria-label={`Alert level ${index + 1} spend type`}
                    className="flex-1"
                    onChange={event => updateThresholdRow(row.id, { forecast: event.target.value === 'forecast' })}
                  >
                    <NativeSelectOption value="actual">Actual spend</NativeSelectOption>
                    <NativeSelectOption value="forecast">Forecast spend</NativeSelectOption>
                  </NativeSelect>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={submitting}
                    aria-label={`Remove alert level ${index + 1}`}
                    onClick={() => removeThresholdRow(row.id)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                {preview && !showRowError && (
                  <p className="font-mono text-[11px] text-muted-foreground">{preview}</p>
                )}
                {showRowError && (
                  <p id={rowErrorId} role="alert" className="text-xs text-destructive">
                    {rowError}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </fieldset>

      <label className="flex items-start gap-2 text-[13px] leading-relaxed text-foreground">
        <input
          type="checkbox"
          className="mt-1"
          checked={draft.emailProjectOwners}
          // Google keeps this choice from the create and ignores an edit of it.
          disabled={submitting || budget !== null}
          onChange={event => {
            setDraft(current => ({ ...current, emailProjectOwners: event.target.checked }));
            setServerError(null);
          }}
        />
        <span>
          Also email the project&apos;s owners
          {budget !== null && (
            <span className="block text-xs text-muted-foreground">
              Chosen when the budget is created. To change it, delete this budget and create it again.
            </span>
          )}
        </span>
      </label>

      {serverError && (
        <InlineAlert tone="danger" title={serverError.message}>
          {serverError.guidance && <p className="text-xs">{serverError.guidance}</p>}
        </InlineAlert>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <GatedButton
          type="submit"
          reason={saveReason}
          disabled={submitting}
          aria-busy={submitting || undefined}
        >
          {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          {submitting ? 'Saving…' : isEdit ? 'Save changes' : 'Save budget alert'}
        </GatedButton>
      </DialogFooter>
    </form>
  );
}

/** Shared create/edit dialog for a project's monthly budget alert. */
export function BudgetAlertDialog({
  open,
  onOpenChange,
  targetId,
  projectId,
  budget,
  currency,
  finalFocus,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  projectId: string;
  budget: BillingBudget | null;
  currency: string | null;
  finalFocus?: () => HTMLElement | null;
  onSaved: (result: BudgetMutationResponse, mode: 'create' | 'edit') => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [session, setSession] = useState({ open: false, key: '', id: 0 });
  const key = budget ? `edit:${budget.name}:${budget.etag ?? ''}` : 'create';
  if (open !== session.open || (open && key !== session.key)) {
    setSession({ open, key, id: open ? session.id + 1 : session.id });
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg" finalFocus={finalFocus}>
        {open && (
          <BudgetAlertForm
            key={session.id}
            targetId={targetId}
            projectId={projectId}
            budget={budget}
            currency={currency}
            submitting={submitting}
            setSubmitting={setSubmitting}
            onClose={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DeleteBudgetForm({
  budget,
  targetId,
  submitting,
  setSubmitting,
  onClose,
  onDeleted,
}: {
  budget: BillingBudget;
  targetId: string;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  onClose: () => void;
  onDeleted: (result: BudgetMutationResponse, displayName: string) => void;
}) {
  const [serverError, setServerError] = useState<ServerErrorState | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setServerError(null);
    try {
      const result = await billingRequestJson<BudgetMutationResponse>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/billing/budgets`,
        {
          method: 'DELETE',
          body: JSON.stringify({ name: budget.name }),
        },
      );
      onDeleted(result, budget.displayName);
      onClose();
    } catch (err) {
      setServerError(toServerError(err, 'Could not delete this budget alert.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={event => void handleSubmit(event)} className="grid min-w-0 gap-4">
      <DialogHeader className="gap-3">
        <span className="grid size-9 place-items-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive">
          <Trash2 size={16} aria-hidden="true" />
        </span>
        <DialogTitle className="break-words">
          Delete the budget alert {budget.displayName}?
        </DialogTitle>
        <DialogDescription>
          Google stops sending its alerts. Spending is not affected.
        </DialogDescription>
      </DialogHeader>

      {serverError && (
        <InlineAlert tone="danger" title={serverError.message}>
          {serverError.guidance && <p className="text-xs">{serverError.guidance}</p>}
        </InlineAlert>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={submitting} aria-busy={submitting || undefined}>
          {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          {submitting ? 'Deleting…' : 'Delete budget alert'}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Confirmation dialog for deleting one budget alert belonging to this project. */
export function DeleteBudgetAlertDialog({
  budget,
  onClose,
  targetId,
  finalFocus,
  onDeleted,
}: {
  budget: BillingBudget | null;
  onClose: () => void;
  targetId: string;
  finalFocus?: () => HTMLElement | null;
  onDeleted: (result: BudgetMutationResponse, displayName: string) => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [session, setSession] = useState({ name: '' as string | null, id: 0 });
  const name = budget?.name ?? null;
  if (name !== session.name) {
    setSession({ name, id: name ? session.id + 1 : session.id });
  }

  return (
    <Dialog open={budget !== null} onOpenChange={open => { if (!open && !submitting) onClose(); }}>
      <DialogContent finalFocus={finalFocus}>
        {budget && (
          <DeleteBudgetForm
            key={session.id}
            budget={budget}
            targetId={targetId}
            submitting={submitting}
            setSubmitting={setSubmitting}
            onClose={onClose}
            onDeleted={onDeleted}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
