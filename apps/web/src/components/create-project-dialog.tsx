'use client';

/**
 * "Create project": a new Google Cloud project, created as the signed-in Google account.
 *
 * `CreateProject` is the button, the dialog and a short status line. The dialog asks for a name,
 * a project ID (suggested from the name), where the project goes and an optional billing account,
 * shows a summary of exactly what will be created, then shows progress.
 *
 * Soldeck's worker carries the creation and saves each step (`/api/account/project-creation`), so
 * this component only starts it and reads it: a reload, a second tab or a browser opened again later
 * picks the creation up as it really is, and never starts a second one.
 * An option is disabled only when Google would refuse it, with the reason next to it.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Building2, CheckCircle2, Circle, ExternalLink, Folder, LoaderCircle, Plus, TriangleAlert, XCircle } from 'lucide-react';
import {
  GOOGLE_CLOUD_TERMS_URL, newProjectIdProblem, newProjectNameProblem, PROJECT_ID_MAX, PROJECT_NAME_MAX, randomProjectIdSuffix,
  suggestProjectId,
} from '../../../../packages/core/src/project-creation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { GoogleAccountNote, useConsoleHref } from '@/components/google-account';
import { Sensitive } from '@/components/sensitive';
import { ApiError, errorMessage, fetchJson, sendJson } from '@/lib/api';
import { defaultParent } from '@/lib/first-time-setup';
import { workspaceHref } from '@/lib/workspace-urls';
import { GCP_REGIONS, rememberedRegion, rememberRegion } from '../app/gcp-regions';

export interface ParentOption {
  name: string;
  displayName: string;
  kind: 'organization' | 'folder';
  depth: number;
  selectable: boolean;
  reason: string | null;
}

export interface BillingOption {
  name: string;
  displayName: string;
  open: boolean;
  selectable: boolean;
  reason: string | null;
}

export interface CreationOptions {
  account: string;
  parents: ParentOption[];
  noOrganization: boolean;
  billingAccounts: BillingOption[];
  notes: string[];
  /** The sentence about billing accounts that could not be listed (null: they were listed). */
  billingNote?: string | null;
}

/** Values to open the form with (the guided setup's "Edit details"). */
export interface CreateProjectPreset {
  /** A new key opens the dialog again with these values. */
  key: number;
  displayName: string;
  projectId: string;
  parent: string | null;
  billingAccount: string | null;
  defaultRegion: string;
}

type Field = 'displayName' | 'projectId' | 'parent' | 'billingAccount' | 'defaultRegion';

export interface Creation {
  id: string;
  projectId: string;
  displayName: string;
  parent: string | null;
  parentName: string;
  billingAccount: string | null;
  billingAccountName: string | null;
  status: 'running' | 'succeeded' | 'failed';
  step: 'queued' | 'creating' | 'linking_billing' | 'adding';
  billing: 'none' | 'pending' | 'linked' | 'not_linked';
  billingReason: string | null;
  error: { message: string; kind: string; field: Field | null } | null;
  cloudTargetId: string | null;
  note: string | null;
  /** What exists in Google Cloud. */
  project?: 'created' | 'not_created' | 'unknown';
  /** Why a running creation is waiting, in a plain sentence. */
  waiting?: string | null;
  /** True while Soldeck has not asked Google yet: it can still be cancelled. */
  cancellable?: boolean;
  startedAt: string;
  finishedAt: string | null;
}

const ENDPOINT = '/api/account/project-creation';
const POLL_MS = 1500;
const DISMISSED_KEY = 'soldeck-project-creation-dismissed';
export const BILLING_WARNING =
  'Most resources need billing. Without a billing account you can create the project, but most things you deploy into it will fail until you link one.';
const LINK_LATER = 'You can link a billing account to this project later.';
export const LOST_TRACK = 'Soldeck no longer shows this creation to your account. Check your list of projects before you try again.';

/**
 * A creation Soldeck no longer shows to the account (404 while following it, for example after it
 * lost access to the project): over, and Soldeck does not know whether Google created the project.
 */
export function lostTrack(creation: Creation): Creation {
  return { ...creation, status: 'failed', project: 'unknown', error: { message: LOST_TRACK, kind: 'unknown', field: null } };
}

/** Cancels a creation while Soldeck has not asked Google yet; answers the creation as it now is. */
export async function cancelCreationRequest(id: string): Promise<Creation> {
  const body = await fetchJson<{ creation: Creation }>(`${ENDPOINT}?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
  return body.creation;
}

/** The creation whose result was last shown (here or in the guided setup), or ''. */
export function dismissedId(): string {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) ?? '';
  } catch {
    return '';
  }
}

/** The status line under "Create project" no longer shows this creation (it was shown elsewhere). */
export function rememberDismissed(id: string) {
  try {
    window.localStorage.setItem(DISMISSED_KEY, id);
  } catch {
    // Not remembered: the status line shows again after a reload.
  }
}

/** `billingAccounts/012345-6789AB-CDEF01` → `012345-6789AB-CDEF01`. */
export function billingId(name: string) {
  return name.replace(/^billingAccounts\//, '');
}

type Stage = 'form' | 'review' | 'progress';

/**
 * Google's terms page, opened in a new tab as the signed-in account, to accept the Terms of
 * Service, with the sentence naming that account.
 */
export function TermsLink({ className = '' }: { className?: string }) {
  const consoleHref = useConsoleHref();
  return (
    <>
      <a href={consoleHref(GOOGLE_CLOUD_TERMS_URL)} target="_blank" rel="noopener noreferrer"
        className={`inline-flex items-center gap-1 font-medium underline ${className}`}>
        Open Google&apos;s terms page<ExternalLink size={12} aria-hidden="true" />
      </a>
      <GoogleAccountNote />
    </>
  );
}

export function CreateProject({ account, onCreated, buttonClassName, preset }: {
  /** The signed-in Google account, shown in the summary. */
  account?: string | null;
  /** Called when a creation finished and the list of projects should be read again. */
  onCreated?: () => void;
  buttonClassName?: string;
  /** Opens the form with these values when its key changes. */
  preset?: CreateProjectPreset | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<Stage>('form');
  const [creation, setCreation] = useState<Creation | null>(null);
  const [dismissed, setDismissed] = useState('');
  /** The creation this tab started: when it succeeds the user is taken to the project. */
  const startedHere = useRef('');
  const announced = useRef('');

  const [options, setOptions] = useState<CreationOptions | null>(null);
  const [optionsError, setOptionsError] = useState('');
  const [loadingOptions, setLoadingOptions] = useState(false);
  const loadedOptions = useRef(false);

  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [suffix, setSuffix] = useState('');
  const [parent, setParent] = useState('');
  const [parentChosen, setParentChosen] = useState(false);
  const [billing, setBilling] = useState('');
  const [region, setRegion] = useState('europe-west1');
  const [showProblems, setShowProblems] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [formError, setFormError] = useState('');
  /** The form error is Google's "accept the Terms of Service first": a link to the console goes with it. */
  const [formErrorTerms, setFormErrorTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');

  const nameRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  // A creation that is running (or just finished) on the server, started here, in another tab or before a reload.
  useEffect(() => {
    let stopped = false;
    setDismissed(dismissedId());
    setRegion(rememberedRegion());
    fetchJson<{ creation: Creation | null }>(ENDPOINT)
      .then(body => {
        if (stopped || !body.creation) return;
        setCreation(current => current ?? body.creation);
      })
      .catch(() => {});
    return () => { stopped = true; };
  }, []);

  const running = creation?.status === 'running';
  const creationId = creation?.id ?? '';
  useEffect(() => {
    if (!running || !creationId) return;
    let stopped = false;
    const timer = setInterval(() => {
      fetchJson<{ creation: Creation }>(`${ENDPOINT}?id=${encodeURIComponent(creationId)}`)
        .then(body => { if (!stopped) setCreation(body.creation); })
        .catch(failure => {
          if (stopped || !(failure instanceof ApiError) || failure.status !== 404) return;
          // The creation is no longer shown to this account (for example, it lost access to the project).
          setCreation(current => (current && current.id === creationId ? lostTrack(current) : current));
        });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [running, creationId]);

  // What happens once a creation is over.
  useEffect(() => {
    if (!creation || creation.status === 'running' || announced.current === creation.id) return;
    announced.current = creation.id;
    onCreated?.();
    const mine = startedHere.current === creation.id;
    if (creation.status === 'failed' && mine) {
      // Back to the form with everything the user entered, and Google's reason where it belongs.
      const failure = creation.error;
      if (failure?.field) setFieldErrors({ [failure.field]: failure.message });
      else setFormError(failure?.message ?? 'Google Cloud refused to create the project.');
      setFormErrorTerms(failure?.kind === 'terms');
      setStage('form');
      rememberDismissed(creation.id);
      setDismissed(creation.id);
      if (failure?.field === 'projectId') setTimeout(() => idRef.current?.focus(), 0);
      return;
    }
    if (creation.status === 'succeeded' && mine && creation.cloudTargetId && creation.billing !== 'not_linked' && !creation.note) {
      rememberDismissed(creation.id);
      setDismissed(creation.id);
      router.push(workspaceHref(creation.cloudTargetId));
    }
  }, [creation, onCreated, router]);

  const loadOptions = useCallback(async () => {
    setLoadingOptions(true);
    setOptionsError('');
    try {
      const body = await fetchJson<CreationOptions>(`${ENDPOINT}/options`);
      loadedOptions.current = true;
      setOptions(body);
    } catch (failure) {
      setOptionsError(errorMessage(failure, 'Soldeck could not ask Google Cloud where a project can be created.'));
    } finally {
      setLoadingOptions(false);
    }
  }, []);

  // The first organisation the account may create projects in, else "No organisation".
  useEffect(() => {
    if (!options || parentChosen) return;
    setParent(defaultParent(options) ?? '');
  }, [options, parentChosen]);

  // The guided setup's "Edit details": the form, filled in with what the setup chose.
  const presetShown = useRef<number | null>(null);
  useEffect(() => {
    const values = preset;
    if (!values || presetShown.current === values.key) return;
    presetShown.current = values.key;
    const digits = /-([0-9]{1,12})$/.exec(values.projectId)?.[1] ?? '';
    const generated = Boolean(digits) && suggestProjectId(values.displayName, digits) === values.projectId;
    setName(values.displayName);
    setProjectId(values.projectId);
    setSuffix(generated ? digits : randomProjectIdSuffix());
    setIdEdited(!generated);
    setParent(values.parent ?? '');
    setParentChosen(true);
    setBilling(values.billingAccount ?? '');
    setRegion(values.defaultRegion);
    setShowProblems(false);
    setFieldErrors({});
    setFormError('');
    setFormErrorTerms(false);
    setStage('form');
    setOpen(true);
    if (!loadedOptions.current) void loadOptions();
  }, [preset, loadOptions]);

  function openDialog() {
    if (running) {
      setStage('progress');
    } else {
      setStage('form');
      if (!suffix) setSuffix(randomProjectIdSuffix());
      if (!options && !loadingOptions) void loadOptions();
    }
    setOpen(true);
  }

  function changeName(value: string) {
    setName(value);
    setFieldErrors(previous => ({ ...previous, displayName: undefined }));
    if (!idEdited) {
      setProjectId(value.trim() ? suggestProjectId(value, suffix || '000000') : '');
      setFieldErrors(previous => ({ ...previous, projectId: undefined }));
    }
  }

  function changeId(value: string) {
    setIdEdited(true);
    setProjectId(value);
    setFieldErrors(previous => ({ ...previous, projectId: undefined }));
  }

  const nameProblem = newProjectNameProblem(name);
  const idProblem = newProjectIdProblem(projectId);
  const nameError = fieldErrors.displayName ?? (showProblems ? nameProblem : null);
  const idError = fieldErrors.projectId ?? (showProblems ? idProblem : null);

  const chosenParent = options?.parents.find(option => option.name === parent) ?? null;
  const chosenBilling = options?.billingAccounts.find(option => option.name === billing) ?? null;

  function review(event: FormEvent) {
    event.preventDefault();
    setFormError('');
    if (nameProblem || idProblem) {
      setShowProblems(true);
      (nameProblem ? nameRef : idRef).current?.focus();
      return;
    }
    setStage('review');
  }

  async function create() {
    if (submitting) return;
    setSubmitting(true);
    setFormError('');
    setFormErrorTerms(false);
    setFieldErrors({});
    rememberRegion(region);
    try {
      const body = await sendJson<{ creation: Creation }>(ENDPOINT, {
        displayName: name.trim(), projectId, parent: parent || null, billingAccount: billing || null, defaultRegion: region,
      });
      startedHere.current = body.creation.id;
      announced.current = '';
      setCreation(body.creation);
      setStage('progress');
    } catch (failure) {
      const body = failure instanceof ApiError && failure.body && typeof failure.body === 'object'
        ? failure.body as { field?: unknown; creation?: Creation }
        : {};
      const message = errorMessage(failure, 'Soldeck could not start creating the project.');
      const field = typeof body.field === 'string' ? body.field as Field : null;
      if (field) setFieldErrors({ [field]: message });
      else setFormError(message);
      if (body.creation) {
        // Google refused at once: the refusal is shown here, not again in the status line.
        rememberDismissed(body.creation.id);
        setDismissed(body.creation.id);
        onCreated?.();
      }
      setStage('form');
      if (field === 'projectId') setTimeout(() => idRef.current?.focus(), 0);
    } finally {
      setSubmitting(false);
    }
  }

  /** Cancels the creation while Soldeck has not asked Google yet. */
  async function cancelCreation() {
    if (!creation || cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      setCreation(await cancelCreationRequest(creation.id));
    } catch (failure) {
      setCancelError(errorMessage(failure, 'Soldeck could not cancel the creation. Try again.'));
    } finally {
      setCancelling(false);
    }
  }

  function dismiss() {
    if (!creation) return;
    rememberDismissed(creation.id);
    setDismissed(creation.id);
  }

  function startAnother() {
    dismiss();
    setCreation(null);
    setName('');
    setProjectId('');
    setIdEdited(false);
    setSuffix(randomProjectIdSuffix());
    setBilling('');
    setShowProblems(false);
    setFieldErrors({});
    setFormError('');
    setFormErrorTerms(false);
    setStage('form');
  }

  const showProgress = stage === 'progress' && creation !== null;
  const showStatusLine = !open && creation !== null && creation.id !== dismissed;

  return (
    <>
      <Button type="button" variant="outline" size="sm" className={buttonClassName} onClick={openDialog}>
        <Plus size={14} aria-hidden="true" />Create project
      </Button>

      {showStatusLine && creation && (
        <CreationStatusLine creation={creation} onShow={() => { setStage('progress'); setOpen(true); }} onDismiss={dismiss} />
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg" initialFocus={stage === 'form' ? nameRef : undefined}>
          {showProgress && creation ? (
            <CreationProgress
              creation={creation}
              onClose={() => setOpen(false)}
              onAnother={startAnother}
              onDismiss={dismiss}
              onCancel={() => void cancelCreation()}
              cancelling={cancelling}
              cancelError={cancelError}
            />
          ) : stage === 'review' ? (
            <>
              <DialogHeader>
                <DialogTitle>Create this project?</DialogTitle>
                <DialogDescription>This is what Soldeck will ask Google Cloud to do, as your Google account.</DialogDescription>
              </DialogHeader>
              <dl className="grid gap-3 rounded-2xl border border-border bg-muted/30 p-3 text-[13px]" data-testid="creation-summary">
                <SummaryRow label="Project">
                  <span className="break-words font-medium text-foreground">{name.trim()}</span>
                  <Sensitive value={projectId} what="project ID" kind="project-id" className="break-all font-mono text-xs text-muted-foreground" />
                  <span className="text-xs text-muted-foreground">The project ID cannot be changed later.</span>
                </SummaryRow>
                <SummaryRow label="Where it goes">
                  <span className="break-words text-foreground">
                    {chosenParent
                      ? <Sensitive value={chosenParent.displayName} what={chosenParent.kind === 'organization' ? 'organisation name' : 'folder name'} />
                      : 'No organisation. The project belongs to your Google account directly.'}
                  </span>
                </SummaryRow>
                <SummaryRow label="Billing">
                  {chosenBilling ? (
                    <>
                      <span className="break-words text-foreground">Linked to <Sensitive value={chosenBilling.displayName} what="billing account name" /></span>
                      <Sensitive value={billingId(chosenBilling.name)} what="billing account ID" className="break-all font-mono text-xs text-muted-foreground" />
                    </>
                  ) : (
                    <>
                      <span className="text-foreground">No billing account for now.</span>
                      <span className="text-xs text-muted-foreground">{BILLING_WARNING}</span>
                    </>
                  )}
                </SummaryRow>
                <SummaryRow label="After that">
                  <span className="text-foreground">Soldeck manages the new project.</span>
                  <span className="text-xs text-muted-foreground">Nothing else is created: no bucket, and no APIs are turned on.</span>
                </SummaryRow>
                {(options?.account ?? account) && (
                  <SummaryRow label="Created as">
                    <Sensitive value={options?.account ?? account ?? ''} what="email address" className="break-all text-foreground" />
                  </SummaryRow>
                )}
              </dl>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={submitting} onClick={() => setStage('form')}>Back</Button>
                <Button type="button" className="primary" disabled={submitting} aria-busy={submitting || undefined} onClick={() => void create()}>
                  {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                  {submitting ? 'Starting…' : 'Create project'}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={review} className="grid gap-4" noValidate>
              <DialogHeader>
                <DialogTitle>Create project</DialogTitle>
                <DialogDescription>
                  A new Google Cloud project, created as your Google account. Soldeck then manages it.
                </DialogDescription>
              </DialogHeader>

              {formError && (
                <div role="alert" className="grid gap-1.5 rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
                  <p>{formError}</p>
                  {formErrorTerms && <p><TermsLink /></p>}
                </div>
              )}

              <div className="grid gap-1">
                <label htmlFor={`${ids}-name`} className="text-xs font-medium text-foreground">Project name</label>
                <Input
                  id={`${ids}-name`} ref={nameRef} value={name} maxLength={PROJECT_NAME_MAX} autoComplete="off"
                  onChange={event => changeName(event.target.value)}
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={`${ids}-name-help`}
                  placeholder="My shop"
                />
                <p id={`${ids}-name-help`} className={nameError ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
                  role={nameError ? 'alert' : undefined}>
                  {nameError ?? '4 to 30 characters: letters, digits, spaces, hyphens, single quotes and exclamation marks.'}
                </p>
              </div>

              <div className="grid gap-1">
                <label htmlFor={`${ids}-id`} className="text-xs font-medium text-foreground">Project ID</label>
                <Input
                  id={`${ids}-id`} ref={idRef} value={projectId} maxLength={PROJECT_ID_MAX} autoComplete="off" spellCheck={false}
                  autoCapitalize="none" className="font-mono"
                  onChange={event => changeId(event.target.value)}
                  aria-invalid={idError ? true : undefined}
                  aria-describedby={`${ids}-id-help`}
                  placeholder="my-shop-123456"
                />
                <p id={`${ids}-id-help`} className={idError ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
                  role={idError ? 'alert' : undefined}>
                  {idError ?? '6 to 30 lower-case letters, digits and hyphens. It cannot be changed later.'}
                </p>
              </div>

              {loadingOptions && (
                <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                  <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                  Asking Google where your account can create a project…
                </p>
              )}
              {optionsError && (
                <div role="alert" className="grid gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
                  <p>{optionsError}</p>
                  <p className="text-muted-foreground">You can still create the project. Google decides whether it is allowed.</p>
                  <div><Button type="button" size="xs" variant="outline" onClick={() => void loadOptions()}>Try again</Button></div>
                </div>
              )}
              {options?.notes.map(note => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}

              <fieldset className="grid gap-1.5" aria-describedby={fieldErrors.parent ? `${ids}-parent-error` : undefined}>
                <legend className="mb-1 text-xs font-medium text-foreground">Where it goes</legend>
                <div className="grid max-h-48 gap-0.5 overflow-y-auto rounded-2xl border border-border p-1.5">
                  {options?.parents.map(option => (
                    <ChoiceRow
                      key={option.name} name={`${ids}-parent`} value={option.name} checked={parent === option.name}
                      disabled={!option.selectable} reason={option.reason} depth={option.depth}
                      onChoose={() => { setParent(option.name); setParentChosen(true); setFieldErrors(previous => ({ ...previous, parent: undefined })); }}
                    >
                      {option.kind === 'organization'
                        ? <Building2 size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                        : <Folder size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
                      <Sensitive value={option.displayName} what={option.kind === 'organization' ? 'organisation name' : 'folder name'} className="break-words" />
                    </ChoiceRow>
                  ))}
                  <ChoiceRow
                    name={`${ids}-parent`} value="" checked={parent === ''} depth={0}
                    hint="The project belongs to your Google account directly."
                    onChoose={() => { setParent(''); setParentChosen(true); setFieldErrors(previous => ({ ...previous, parent: undefined })); }}
                  >
                    <span>No organisation</span>
                  </ChoiceRow>
                </div>
                {fieldErrors.parent && <p id={`${ids}-parent-error`} role="alert" className="text-xs text-destructive">{fieldErrors.parent}</p>}
              </fieldset>

              <fieldset className="grid gap-1.5" aria-describedby={`${ids}-billing-help`}>
                <legend className="mb-1 text-xs font-medium text-foreground">Billing account (optional)</legend>
                <div className="grid max-h-48 gap-0.5 overflow-y-auto rounded-2xl border border-border p-1.5">
                  <ChoiceRow name={`${ids}-billing`} value="" checked={billing === ''} depth={0} onChoose={() => setBilling('')}>
                    <span>None for now</span>
                  </ChoiceRow>
                  {options?.billingAccounts.map(option => (
                    <ChoiceRow
                      key={option.name} name={`${ids}-billing`} value={option.name} checked={billing === option.name}
                      disabled={!option.selectable} reason={option.reason} depth={0}
                      onChoose={() => { setBilling(option.name); setFieldErrors(previous => ({ ...previous, billingAccount: undefined })); }}
                    >
                      <span className="grid min-w-0">
                        <Sensitive value={option.displayName} what="billing account name" className="break-words" />
                        <Sensitive value={billingId(option.name)} what="billing account ID" className="break-all font-mono text-[11px] text-muted-foreground" />
                      </span>
                    </ChoiceRow>
                  ))}
                </div>
                {fieldErrors.billingAccount && <p role="alert" className="text-xs text-destructive">{fieldErrors.billingAccount}</p>}
                <p id={`${ids}-billing-help`} className="text-xs text-muted-foreground">{BILLING_WARNING}</p>
              </fieldset>

              <label className="grid gap-1 text-xs font-medium text-foreground">
                Default region for new services
                <NativeSelect value={region} onChange={event => setRegion(event.target.value)}>
                  {GCP_REGIONS.map(group => (
                    <optgroup key={group.group} label={group.group}>
                      {group.regions.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                    </optgroup>
                  ))}
                </NativeSelect>
                <span className="font-normal text-muted-foreground">Soldeck remembers this. Nothing is created in the region.</span>
              </label>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                <Button type="submit" className="primary">Continue</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[7.5rem_1fr] sm:gap-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="grid min-w-0 gap-0.5">{children}</dd>
    </div>
  );
}

/** One radio choice. A disabled choice says why underneath, and the reason is read with it. */
function ChoiceRow({ name, value, checked, disabled = false, reason = null, hint, depth, onChoose, children }: {
  name: string;
  value: string;
  checked: boolean;
  disabled?: boolean;
  reason?: string | null;
  hint?: string;
  depth: number;
  onChoose: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const note = reason ?? hint;
  return (
    <div className="grid gap-0.5 rounded-xl px-1.5 py-1 has-[input:checked]:bg-muted/60" style={{ paddingLeft: `${0.375 + Math.min(depth, 4) * 0.9}rem` }}>
      <label htmlFor={id} className={`flex min-w-0 items-start gap-2 text-[13px] ${disabled ? 'text-muted-foreground' : 'text-foreground'}`}>
        <input
          id={id} type="radio" name={name} value={value} checked={checked} disabled={disabled} onChange={onChoose}
          className="mt-0.5 size-4 shrink-0" aria-describedby={note ? `${id}-note` : undefined}
        />
        <span className="flex min-w-0 items-start gap-1.5 [&>svg]:mt-0.5">{children}</span>
      </label>
      {note && <p id={`${id}-note`} className="pl-6 text-[11px] leading-snug text-muted-foreground">{note}</p>}
    </div>
  );
}

export type StepState = 'done' | 'running' | 'waiting' | 'failed' | 'skipped';

export function StepLine({ state, children, detail }: { state: StepState; children: ReactNode; detail?: ReactNode }) {
  return (
    <li className="grid gap-0.5">
      <span className="flex items-start gap-2 text-[13px] text-foreground">
        {state === 'done' && <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-success" aria-label="Done" />}
        {state === 'running' && <LoaderCircle size={15} className="mt-0.5 shrink-0 animate-spin text-muted-foreground" aria-label="In progress" />}
        {state === 'waiting' && <Circle size={15} className="mt-0.5 shrink-0 text-muted-foreground/50" aria-label="Not started" />}
        {state === 'failed' && <XCircle size={15} className="mt-0.5 shrink-0 text-destructive" aria-label="Failed" />}
        {state === 'skipped' && <TriangleAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-label="Not done" />}
        <span className="min-w-0 break-words">{children}</span>
      </span>
      {detail && <span className="pl-[23px] text-xs text-muted-foreground">{detail}</span>}
    </li>
  );
}

export function stepStates(creation: Creation): { creating: StepState; billing: StepState; adding: StepState } {
  const order = { queued: 0, creating: 0, linking_billing: 1, adding: 2 } as const;
  const at = order[creation.step];
  if (creation.step === 'queued' && creation.status === 'running') return { creating: 'waiting', billing: 'waiting', adding: 'waiting' };
  if (creation.status === 'succeeded') {
    return {
      creating: 'done',
      billing: creation.billing === 'not_linked' ? 'skipped' : 'done',
      adding: creation.cloudTargetId ? 'done' : 'skipped',
    };
  }
  const state = (index: number): StepState => (index < at ? 'done' : index > at ? 'waiting' : creation.status === 'failed' ? 'failed' : 'running');
  return {
    creating: state(0),
    billing: creation.billing === 'not_linked' ? 'skipped' : state(1),
    adding: state(2),
  };
}

function CreationProgress({ creation, onClose, onAnother, onDismiss, onCancel, cancelling, cancelError }: {
  creation: Creation;
  onClose: () => void;
  onAnother: () => void;
  onDismiss: () => void;
  onCancel: () => void;
  cancelling: boolean;
  cancelError: string;
}) {
  const steps = stepStates(creation);
  const succeeded = creation.status === 'succeeded';
  const failed = creation.status === 'failed';
  const unknown = failed && creation.project === 'unknown';
  const title = succeeded
    ? (creation.billing === 'not_linked' ? 'Project created, billing not linked' : 'Project created')
    : unknown ? 'Soldeck does not know whether the project was created'
      : failed ? 'The project was not created' : 'Creating the project';
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription render={<div />}>
          <span className="break-words font-medium text-foreground">{creation.displayName}</span>{' '}
          <Sensitive value={creation.projectId} what="project ID" kind="project-id" className="break-all font-mono text-xs" />
        </DialogDescription>
      </DialogHeader>
      <ol className="grid gap-2" role="status" aria-live="polite" data-testid="creation-steps">
        <StepLine state={steps.creating} detail={creation.parent ? <>In <Sensitive value={creation.parentName} what="organisation or folder name" />.</> : 'No organisation.'}>
          {steps.creating === 'done' ? 'Google created the project' : 'Creating the project in Google Cloud'}
        </StepLine>
        {creation.billing !== 'none' && (
          <StepLine state={steps.billing} detail={creation.billingAccountName ? <Sensitive value={creation.billingAccountName} what="billing account name" /> : null}>
            {creation.billing === 'linked' ? 'Billing account linked'
              : creation.billing === 'not_linked' ? 'Billing account not linked' : 'Linking the billing account'}
          </StepLine>
        )}
        <StepLine state={steps.adding}>
          {steps.adding === 'done' ? 'Added to Soldeck' : 'Adding it to Soldeck'}
        </StepLine>
      </ol>

      {creation.status === 'running' && <CreationRunningNote creation={creation} />}
      {cancelError && <p role="alert" className="text-[13px] text-destructive">{cancelError}</p>}
      {failed && creation.error && (
        <div role="alert" className="grid gap-1.5 rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
          <p>{creation.error.message}</p>
          {creation.error.kind === 'terms' && <p><TermsLink /></p>}
        </div>
      )}
      {succeeded && creation.billing === 'not_linked' && (
        <div role="alert" className="grid gap-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-[13px] text-foreground">
          <p>Google created the project, but did not link the billing account.</p>
          {creation.billingReason && <p className="break-words">{creation.billingReason}</p>}
          <p className="text-muted-foreground">{LINK_LATER} {BILLING_WARNING}</p>
        </div>
      )}
      {succeeded && creation.note && <p role="alert" className="text-[13px] text-foreground">{creation.note}</p>}
      {succeeded && !creation.note && creation.billing !== 'not_linked' && (
        <p className="text-xs text-muted-foreground">Nothing else was created: no bucket, and no APIs were turned on.</p>
      )}

      <DialogFooter>
        {creation.status === 'running' && creation.cancellable && (
          <Button type="button" variant="outline" disabled={cancelling} aria-busy={cancelling || undefined} onClick={onCancel}>
            {cancelling ? 'Cancelling…' : 'Cancel creation'}
          </Button>
        )}
        {creation.status === 'running' && <Button type="button" variant="outline" onClick={onClose}>Close</Button>}
        {failed && (
          <>
            <Button type="button" variant="outline" onClick={() => { onDismiss(); onClose(); }}>Close</Button>
            <Button type="button" onClick={onAnother}>Start again</Button>
          </>
        )}
        {succeeded && (
          <>
            <Button type="button" variant="outline" onClick={() => { onDismiss(); onClose(); }}>Close</Button>
            {creation.cloudTargetId && (
              <Link href={workspaceHref(creation.cloudTargetId)} onClick={onDismiss}
                className="primary inline-flex h-8 items-center justify-center rounded-2xl bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/80">
                Open project
              </Link>
            )}
          </>
        )}
      </DialogFooter>
    </>
  );
}

/**
 * Under a running creation: why it waits, when it does (Google sign-in ended, the worker is stopped,
 * Google is slow), and what to expect. Also in the guided setup.
 */
/**
 * `after`: what happens once the project exists, in place of "you can close the browser" (the guided
 * setup turns on APIs from this page next, so the page must stay open).
 */
export function CreationRunningNote({ creation, after }: { creation: Creation; after?: string }) {
  return (
    <>
      {creation.waiting && <p role="status" className="text-[13px] text-foreground" data-testid="creation-waiting">{creation.waiting}</p>}
      <p className="text-xs text-muted-foreground" data-testid="creation-running-note">
        This usually takes under a minute.{' '}
        {after ?? 'You can close this window or the browser. Soldeck carries on, and this page shows the result.'}
        {creation.cancellable && ' Until Soldeck asks Google, you can cancel it; if it has not started within 24 hours, Soldeck drops it.'}
      </p>
    </>
  );
}

/** One line under the button while the dialog is closed: a creation that is running or just finished. */
function CreationStatusLine({ creation, onShow, onDismiss }: { creation: Creation; onShow: () => void; onDismiss: () => void }) {
  const failed = creation.status === 'failed';
  return (
    <div
      role={failed ? 'alert' : 'status'} data-testid="creation-status"
      className={`flex basis-full flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-xs ${
        failed ? 'border-destructive/30 bg-destructive/10 text-destructive' : 'border-border bg-muted/30 text-foreground'}`}
    >
      {creation.status === 'running' && (
        <>
          <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            Creating project {creation.displayName}…{creation.waiting && <> {creation.waiting}</>}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={onShow}>Show progress</Button>
        </>
      )}
      {creation.status === 'succeeded' && (
        <>
          <CheckCircle2 size={13} className="shrink-0 text-success" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            Project {creation.displayName} was created.
            {creation.billing === 'not_linked' && <> The billing account was not linked. {creation.billingReason} {LINK_LATER}</>}
            {creation.note && <> {creation.note}</>}
          </span>
          {creation.cloudTargetId && (
            <Link href={workspaceHref(creation.cloudTargetId)} onClick={onDismiss} className="font-medium text-primary underline">Open</Link>
          )}
          <Button type="button" size="xs" variant="outline" onClick={onDismiss}>Dismiss</Button>
        </>
      )}
      {failed && (
        <>
          <span className="min-w-0 flex-1 break-words">
            {creation.project === 'unknown'
              ? <>Soldeck does not know whether project {creation.displayName} was created. </>
              : <>Project {creation.displayName} was not created. </>}
            {creation.error?.message}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={onDismiss}>Dismiss</Button>
        </>
      )}
    </div>
  );
}
