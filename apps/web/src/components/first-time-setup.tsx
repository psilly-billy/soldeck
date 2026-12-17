'use client';

/**
 * "Set up Google Cloud for me": a first Google Cloud project for an account that has none, with as
 * few clicks as Google allows.
 *
 * 1. Billing: one open billing account is chosen for the user; several are offered; none sends the
 *    user to Google's free trial page (the only place a billing account can be made) and Soldeck
 *    looks again by itself until one appears. "Skip for now" creates the project without billing.
 *    The free trial often makes a project by itself ("My First Project"): when the account sees a
 *    project, the setup offers to use it instead of creating another.
 * 2. Project: "Soldeck project" with a generated ID, the place "Create project" would choose and
 *    the remembered region, shown in a summary; "Edit details" opens the "Create project" form.
 * 3. One click creates it through the same API and worker job as "Create project" (billing is
 *    linked in the same job). When Google wants its Terms of Service accepted first, the user opens
 *    the Cloud console from a link and the creation is tried again when they come back. A refused
 *    creation leaves nothing behind, so trying again starts one new creation; one already running
 *    (here, in another tab or under "Create project") is followed, never doubled; and when Soldeck
 *    does not know whether Google created the project, it sends the user to the list of projects
 *    instead of offering a new one.
 * 4. The new project opens in Soldeck.
 *
 * Decisions live in lib/first-time-setup.ts.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, ExternalLink, LoaderCircle, Sparkles } from 'lucide-react';
import {
  GOOGLE_CLOUD_BILLING_CREATE_URL, GOOGLE_CLOUD_CONSOLE_URL, GOOGLE_CLOUD_FREE_TRIAL_URL, randomProjectIdSuffix, suggestProjectId,
} from '../../../../packages/core/src/project-creation';
import {
  BILLING_WARNING, billingId, cancelCreationRequest, CreationRunningNote, lostTrack, rememberDismissed, StepLine, stepStates,
  type BillingOption, type CreateProjectPreset, type Creation, type CreationOptions,
} from '@/components/create-project-dialog';
import { Sensitive } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ApiError, errorMessage, fetchJson, sendJson } from '@/lib/api';
import {
  billingRecheckDelay, billingSituation, creationOutcome, retryOnReturn, RETURN_RETRY_MAX, setupProject, stepAfterOptions,
  usableBillingAccounts, type SetupProject, type SetupStep,
} from '@/lib/first-time-setup';
import { workspaceHref } from '@/lib/workspace-urls';
import { GCP_REGIONS, rememberedRegion, rememberRegion } from '../app/gcp-regions';

const ENDPOINT = '/api/account/project-creation';
const POLL_MS = 1500;
/** The steps that move on by themselves when the billing accounts are read. */
const WAITING_STEPS: readonly SetupStep[] = ['loading', 'options_failed', 'billing_none', 'billing_unknown'];
/** The steps from which opening the setup again starts over. */
const RESTART_STEPS: readonly SetupStep[] = ['done', 'failed', 'unknown', 'id_owned', 'loading', 'options_failed'];

export const SETUP_BUTTON = 'Set up Google Cloud for me';
export const SETUP_SENTENCE =
  'Soldeck helps you get a billing account, creates your first project and opens it. You only do the parts Google keeps on its own pages.';
export const NO_BILLING_TEXT =
  'Deploying anything to Google Cloud needs a billing account, and Google only lets you make one on its own page. New accounts get free credit with the free trial; Google asks for a card.';
export const TERMS_TEXT =
  'Google asks everyone to accept the Google Cloud Terms of Service once, on its own page, before they can create a project. Soldeck cannot do this for you.';
export const TERMS_AGAIN = 'Google still says the terms are not accepted. Accept them in the Google Cloud console, then continue.';
export const TERMS_RETURN_AUTO = 'Come back to this page: Soldeck tries again by itself.';
export const TERMS_RETURN_MANUAL = 'Come back to this page and press "I\'ve accepted them, continue".';
export const ID_TAKEN_NOTE = 'The project ID Soldeck picked was taken, so it picked another one.';
export const UNKNOWN_TITLE = 'Soldeck does not know whether the project was created';
export const UNKNOWN_TEXT =
  'Check your list of projects before you try again: if Google created it, it appears there. Creating it again could make a second project.';
export const OWNED_TITLE = 'Your Google account already has a project with this ID';
export const FOUND_PROJECTS_TEXT =
  'Your Google account already has a project. Google\'s free trial often makes one by itself, called "My First Project". You can use it instead of creating a new one.';
export const CHARGES_LINE = 'Google charges what runs in the project to this account.';

/** A project the account sees and Soldeck does not manage yet: offered instead of creating a new one. */
export interface SetupExistingProject {
  projectId: string;
  displayName: string;
}

function regionLabel(region: string) {
  for (const group of GCP_REGIONS) {
    const found = group.regions.find(entry => entry.id === region);
    if (found) return found.label;
  }
  return region;
}

/** A link styled as a button, opening one of Google's pages in a new tab. */
function GoogleLink({ href, onOpen, primary = false, children }: { href: string; onOpen?: () => void; primary?: boolean; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={onOpen}
      className={buttonVariants({ variant: primary ? 'default' : 'outline', size: 'sm', className: primary ? 'primary' : undefined })}>
      {children}<ExternalLink size={13} aria-hidden="true" />
    </a>
  );
}

export function FirstTimeSetup({
  prominent = false, triggerContainer = null, projects = [], onEditDetails, onCreated, onLookForProjects, onUseProject,
}: {
  /** The start page of an account with no project: a panel with a sentence. Otherwise a small button. */
  prominent?: boolean;
  /**
   * Where the small button goes when not `prominent` (rendered there through a portal, so the setup
   * stays one component, and keeps its window and state, when the account's first project appears).
   * Null: in place.
   */
  triggerContainer?: Element | null;
  /** Projects the account sees that Soldeck does not manage (only when it manages none): offered for use. */
  projects?: readonly SetupExistingProject[];
  /** "Edit details": open the "Create project" form with these values. */
  onEditDetails: (preset: Omit<CreateProjectPreset, 'key'>) => void;
  /** A project was created: the list of projects should be read again. Called as soon as it exists. */
  onCreated?: () => void;
  /** Read the account's projects from Google again (the free trial may have made one). */
  onLookForProjects?: () => void;
  /** "Use <project>": add it to Soldeck with this region, as choosing it from the list does. */
  onUseProject?: (projectId: string, defaultRegion: string) => Promise<void> | void;
}) {
  const router = useRouter();
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [step, setStepState] = useState<SetupStep>('loading');
  const [options, setOptions] = useState<CreationOptions | null>(null);
  const [optionsError, setOptionsError] = useState('');
  /** A check the user asked for ("Check now", "Try again"): only then the button waits. */
  const [manualCheck, setManualCheck] = useState(false);
  const [checksStopped, setChecksStopped] = useState(false);
  /** The billing account the project is linked to: one object, read by the summary and sent by the request. */
  const [billing, setBilling] = useState<BillingOption | null>(null);
  const [skipped, setSkipped] = useState(false);
  /** The billing account appeared while the setup waited for it. */
  const [found, setFound] = useState(false);
  const [project, setProject] = useState<SetupProject | null>(null);
  const [note, setNote] = useState('');
  /** The creation this setup follows (started here, or one already running when it was opened). */
  const [creation, setCreation] = useState<Creation | null>(null);
  /** The creation whose result was shown in the open window (until then, a line on the page shows it). */
  const [shownId, setShownId] = useState('');
  const [failure, setFailure] = useState('');
  const [termsRefusals, setTermsRefusals] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [using, setUsing] = useState('');
  /** A creation request is on its way: nothing else is sent. */
  const busy = useRef(false);
  /** Coming back from the console after a Terms of Service refusal (lib: retryOnReturn). */
  const returnRetry = useRef<{ openedConsole: boolean; tries: number; lastTryAt: number | null }>({ openedConsole: false, tries: 0, lastTryAt: null });
  const [autoTries, setAutoTries] = useState(0);
  const choice = useRef({ billing, skipped });
  choice.current = { billing, skipped };
  const stepNow = useRef(step);
  const openNow = useRef(open);
  openNow.current = open;
  const handled = useRef('');
  /** The options read that counts: an answer to an older read is dropped. */
  const readSeq = useRef(0);
  const reading = useRef(false);
  const lookForProjects = useRef(onLookForProjects);
  lookForProjects.current = onLookForProjects;
  /** The account sees no project yet: the list is read again when the setup opens and when billing appears. */
  const noProjects = useRef(prominent);
  noProjects.current = prominent;

  const setStep = useCallback((next: SetupStep) => {
    stepNow.current = next;
    setStepState(next);
  }, []);

  const changeOpen = useCallback((next: boolean) => { setOpen(next); }, []);

  /**
   * Reads where a project can go and the billing accounts, and moves on from what it finds. One read
   * counts at a time: an automatic one is skipped while another is on its way, and the answer to a
   * read that a newer one replaced is dropped. The options and the step change together, and only
   * while the setup is at a waiting step, so a late answer never changes what the user already sees.
   */
  const readOptions = useCallback(async (how: 'first' | 'auto' | 'manual') => {
    if (how === 'auto' && reading.current) return;
    const seq = ++readSeq.current;
    reading.current = true;
    setManualCheck(how === 'manual');
    try {
      const body = await fetchJson<CreationOptions>(`${ENDPOINT}/options`);
      if (seq !== readSeq.current || !WAITING_STEPS.includes(stepNow.current)) return;
      const current = choice.current;
      const next = stepAfterOptions(billingSituation(body), { billing: current.billing?.name ?? null, skipped: current.skipped });
      const account = next.billing ? body.billingAccounts.find(entry => entry.name === next.billing) ?? null : null;
      const appeared = how !== 'first' && next.step === 'summary' && account !== null;
      setOptions(body);
      setOptionsError('');
      setProject(previous => previous ?? setupProject(body, randomProjectIdSuffix(), rememberedRegion()));
      setFound(appeared);
      setBilling(account);
      setStep(next.step);
      // The free trial may also have made a project: the list is read again.
      if (appeared && noProjects.current) lookForProjects.current?.();
    } catch (error) {
      if (seq !== readSeq.current) return;
      setOptionsError(errorMessage(error, 'Soldeck could not ask Google Cloud about your account. Try again in a minute.'));
      if (stepNow.current === 'loading') setStep('options_failed');
    } finally {
      if (seq === readSeq.current) {
        reading.current = false;
        setManualCheck(false);
      }
    }
  }, [setStep]);

  /** The account's creation that is running now (started here, in another tab or under "Create project"), or null. */
  const runningCreation = useCallback(async (): Promise<Creation | null> => {
    try {
      const body = await fetchJson<{ creation: Creation | null }>(ENDPOINT);
      return body.creation?.status === 'running' ? body.creation : null;
    } catch {
      return null;
    }
  }, []);

  const follow = useCallback((running: Creation) => {
    handled.current = '';
    setCreation(running);
    setStep('creating');
  }, [setStep]);

  async function openSetup() {
    setOpen(true);
    // A result not shown yet (the window was closed while it ran): shown as it is.
    if (creation && creation.status !== 'running' && shownId !== creation.id) return;
    if (creation?.status === 'running') {
      setStep('creating');
      return;
    }
    if (noProjects.current) lookForProjects.current?.();
    if (!RESTART_STEPS.includes(stepNow.current)) return;
    if (stepNow.current === 'done') setProject(null);
    setStep('loading');
    setFailure('');
    setNote('');
    setFound(false);
    setCancelError('');
    // Asked each time: a creation started since the page opened is followed, never doubled.
    const running = await runningCreation();
    if (running) {
      follow(running);
      return;
    }
    if (stepNow.current === 'loading') void readOptions('first');
  }

  // Waiting for a billing account: look again every few seconds while the page shows, and at once
  // when the user comes back to it from Google's page.
  const waiting = open && (step === 'billing_none' || step === 'billing_unknown');
  useEffect(() => {
    if (!waiting) return;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    setChecksStopped(false);
    const schedule = () => {
      const delay = billingRecheckDelay(attempt);
      if (delay === null) {
        setChecksStopped(true);
        return;
      }
      timer = setTimeout(() => {
        if (stopped) return;
        if (document.visibilityState === 'visible') {
          attempt += 1;
          void readOptions('auto');
        }
        schedule();
      }, delay);
    };
    const back = () => {
      if (!stopped && document.visibilityState === 'visible') void readOptions('auto');
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [waiting, readOptions]);

  const create = useCallback(async () => {
    if (busy.current || !project) return;
    busy.current = true;
    setFailure('');
    setNote('');
    setFound(false);
    setCancelError('');
    setStep('creating');
    rememberRegion(project.defaultRegion);
    const linked = choice.current.skipped ? null : choice.current.billing;
    try {
      // One started meanwhile (another tab, "Create project"): followed instead of a second one.
      const running = await runningCreation();
      if (running) {
        follow(running);
        return;
      }
      const body = await sendJson<{ creation: Creation }>(ENDPOINT, {
        displayName: project.displayName, projectId: project.projectId, parent: project.parent,
        billingAccount: linked?.name ?? null, defaultRegion: project.defaultRegion,
      });
      handled.current = '';
      setCreation(body.creation);
    } catch (error) {
      const refusal = error instanceof ApiError && error.status < 500 ? error : null;
      const answered = refusal?.body && typeof refusal.body === 'object' ? refusal.body as { field?: unknown; creation?: Creation } : null;
      if (answered?.creation) {
        // Google refused at once: the creation's own result says what it came to.
        handled.current = '';
        setCreation(answered.creation);
        return;
      }
      if (!refusal) {
        // The answer was lost: Soldeck may have started the creation. It is looked for, never sent again blindly.
        const latest = await fetchJson<{ creation: Creation | null }>(ENDPOINT).then(body => body.creation, () => null);
        if (latest && latest.projectId === project.projectId) {
          handled.current = '';
          setCreation(latest);
          return;
        }
        setFailure(errorMessage(error, 'Soldeck could not tell whether it started creating the project.'));
        setStep('unknown');
        return;
      }
      setFailure(errorMessage(error, 'Soldeck could not start creating the project. Try again.'));
      setStep(answered?.field === 'projectId' ? 'summary' : 'failed');
    } finally {
      busy.current = false;
    }
  }, [project, runningCreation, follow, setStep]);

  // Following the creation to its end.
  const running = creation?.status === 'running';
  const creationId = creation?.id ?? '';
  useEffect(() => {
    if (!running || !creationId) return;
    let stopped = false;
    const timer = setInterval(() => {
      fetchJson<{ creation: Creation }>(`${ENDPOINT}?id=${encodeURIComponent(creationId)}`)
        .then(body => { if (!stopped && body.creation) setCreation(body.creation); })
        .catch(failure => {
          if (stopped || !(failure instanceof ApiError) || failure.status !== 404) return;
          // No longer shown to this account: Soldeck does not know what Google did.
          setCreation(current => (current && current.id === creationId ? lostTrack(current) : current));
        });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [running, creationId]);

  useEffect(() => {
    if (!creation || creation.status === 'running' || handled.current === creation.id) return;
    handled.current = creation.id;
    const outcome = creationOutcome(creation);
    if (outcome === 'done') {
      setStep('done');
      // The project exists: the list is read again now, whether or not the window is open.
      onCreated?.();
      if (openNow.current && creation.cloudTargetId && creation.billing !== 'not_linked' && !creation.note) {
        router.push(workspaceHref(creation.cloudTargetId));
      }
    } else if (outcome === 'terms') {
      setTermsRefusals(count => count + 1);
      setStep('terms');
    } else if (outcome === 'id_taken') {
      setProject(previous => previous && { ...previous, projectId: suggestProjectId(previous.displayName, randomProjectIdSuffix()) });
      setNote(ID_TAKEN_NOTE);
      setStep('summary');
    } else if (outcome === 'cancelled') {
      setNote(creation.error?.message ?? 'The creation was cancelled. Nothing was created.');
      if (project) {
        setStep('summary');
      } else {
        // Followed without a summary (it was started elsewhere): the setup starts from the billing accounts.
        setStep('loading');
        void readOptions('first');
      }
    } else if (outcome === 'unknown' || outcome === 'id_owned') {
      setFailure(creation.error?.message ?? '');
      setStep(outcome);
    } else {
      setFailure(creation.error?.message ?? 'Google Cloud refused to create the project.');
      setStep('failed');
    }
  }, [creation, project, onCreated, router, setStep, readOptions]);

  // A result counts as seen once it showed in the open window: then "Create project" does not show it
  // again under its button. Until then (the window was closed while it ran) a line on the page shows it.
  useEffect(() => {
    if (!open || !creation || creation.status === 'running' || handled.current !== creation.id) return;
    rememberDismissed(creation.id);
    setShownId(creation.id);
  }, [open, creation, step]);

  // After "Accept the terms": try again when the user comes back from Google's console.
  useEffect(() => {
    if (!open || step !== 'terms') return;
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      const state = returnRetry.current;
      const now = Date.now();
      if (!retryOnReturn({ ...state, busy: busy.current, now })) return;
      returnRetry.current = { ...state, tries: state.tries + 1, lastTryAt: now };
      setAutoTries(state.tries + 1);
      void create();
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [open, step, create]);

  function openedConsole() {
    // A new visit to the console: the next return tries at once (within the cap).
    returnRetry.current = { ...returnRetry.current, openedConsole: true, lastTryAt: null };
  }

  function chooseBilling(account: BillingOption | null) {
    setBilling(account);
    setSkipped(account === null);
    setProject(previous => previous ?? setupProject(options, randomProjectIdSuffix(), rememberedRegion()));
    setStep('summary');
  }

  function editDetails() {
    if (!project) return;
    changeOpen(false);
    onEditDetails({ ...project, billingAccount: skipped ? null : billing?.name ?? null });
  }

  async function cancel() {
    if (!creation || cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      setCreation(await cancelCreationRequest(creation.id));
    } catch (error) {
      setCancelError(errorMessage(error, 'Soldeck could not cancel the creation. Try again.'));
    } finally {
      setCancelling(false);
    }
  }

  async function addExisting(projectId: string) {
    if (using || !onUseProject) return;
    setUsing(projectId);
    try {
      await onUseProject(projectId, project?.defaultRegion ?? rememberedRegion());
      changeOpen(false);
    } finally {
      setUsing('');
    }
  }

  /** "Check my projects": the window closes on the list of projects, read again from Google. */
  function checkProjects() {
    changeOpen(false);
    lookForProjects.current?.();
  }

  const usable = options ? usableBillingAccounts(options) : [];
  const situation = options ? billingSituation(options) : null;
  const linked = skipped ? null : billing;
  const parentOption = options?.parents.find(option => option.name === project?.parent) ?? null;
  const autoRetryLeft = autoTries < RETURN_RETRY_MAX;
  const offered = projects.slice(0, 3);
  const offerProjects = Boolean(onUseProject) && offered.length > 0
    && ['options_failed', 'billing_none', 'billing_unknown', 'billing_choose', 'summary'].includes(step);
  const unseen = !open && creation !== null && (creation.status === 'running' || shownId !== creation.id);

  const statusLine = unseen && creation ? <SetupStatusLine creation={creation} onShow={() => void openSetup()} /> : null;
  const trigger = prominent ? (
    <section aria-labelledby={`${ids}-title`} data-testid="first-time-setup"
      className="grid gap-2 rounded-2xl border border-primary/30 bg-primary/[0.05] p-4">
      <h2 id={`${ids}-title`} className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <Sparkles size={15} className="text-primary" aria-hidden="true" />New to Google Cloud?
      </h2>
      <p className="text-[13px] text-foreground">{SETUP_SENTENCE}</p>
      <div><Button type="button" className="primary" onClick={() => void openSetup()}>{SETUP_BUTTON}</Button></div>
      {statusLine}
    </section>
  ) : (
    <>
      <Button type="button" variant="ghost" size="sm" className="h-8" onClick={() => void openSetup()}>
        <Sparkles size={14} aria-hidden="true" />Guided setup
      </Button>
      {statusLine}
    </>
  );

  return (
    <>
      {!prominent && triggerContainer ? createPortal(trigger, triggerContainer) : trigger}
      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent className="max-w-lg" data-testid="setup-dialog">
          {step === 'loading' && (
            <>
              <Header title="Set up Google Cloud" description="Checking what your Google account already has." />
              <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />Asking Google about your account…
              </p>
            </>
          )}

          {step === 'options_failed' && (
            <>
              <Header title="Set up Google Cloud" description="Soldeck could not ask Google about your account." />
              <p role="alert" className="text-[13px] text-destructive">{optionsError}</p>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => chooseBilling(null)}>Continue without billing</Button>
                <Button type="button" disabled={manualCheck} onClick={() => { setStep('loading'); void readOptions('manual'); }}>Try again</Button>
              </DialogFooter>
            </>
          )}

          {(step === 'billing_none' || step === 'billing_unknown') && (
            <>
              <Header title="Set up billing first"
                description={step === 'billing_unknown' ? 'Soldeck could not check your billing accounts.' : 'Your Google account has no billing account yet.'} />
              {step === 'billing_unknown' && situation?.kind === 'unknown' && (
                <p role="alert" className="text-[13px] text-foreground">{situation.note}</p>
              )}
              <p className="text-[13px] text-foreground" data-testid="no-billing-text">{NO_BILLING_TEXT}</p>
              {situation?.kind === 'none' && situation.unusable > 0 && (
                <p className="text-xs text-muted-foreground">Your Google account has billing accounts, but they are closed or it may not link them to projects.</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <GoogleLink href={GOOGLE_CLOUD_FREE_TRIAL_URL} primary>Open Google&apos;s free trial page</GoogleLink>
                <a href={GOOGLE_CLOUD_BILLING_CREATE_URL} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-primary underline">
                  Used the free trial before? Make a billing account instead
                </a>
              </div>
              <p className="flex items-start gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs text-foreground" role="status"
                data-testid="billing-wait">
                {checksStopped
                  ? 'Soldeck stopped looking by itself. Press Check now when you are done on Google\'s page.'
                  : <><LoaderCircle size={13} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" />Soldeck looks for your new billing account by itself and moves on when it appears.</>}
              </p>
              {note && <p role="status" className="text-[13px] text-foreground">{note}</p>}
              {optionsError && <p role="alert" className="text-[13px] text-destructive" data-testid="billing-check-error">{optionsError}</p>}
              {offerProjects && <ExistingProjects projects={offered} using={using} onUse={projectId => void addExisting(projectId)} />}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => chooseBilling(null)}>Skip for now: create the project without billing</Button>
                <Button type="button" variant="outline" disabled={manualCheck} aria-busy={manualCheck || undefined} onClick={() => void readOptions('manual')}>
                  {manualCheck ? 'Checking…' : 'Check now'}
                </Button>
              </DialogFooter>
            </>
          )}

          {step === 'billing_choose' && (
            <>
              <Header title="Choose a billing account" description={`The new project is linked to it. ${CHARGES_LINE}`} />
              <fieldset className="grid gap-1.5">
                <legend className="sr-only">Billing account</legend>
                {usable.map(account => (
                  <label key={account.name} className="flex items-start gap-2 rounded-xl px-1.5 py-1 text-[13px] text-foreground has-[input:checked]:bg-muted/60">
                    <input type="radio" name={`${ids}-billing`} className="mt-0.5 size-4 shrink-0" checked={billing?.name === account.name}
                      onChange={() => setBilling(account)} />
                    <span className="grid min-w-0">
                      <Sensitive value={account.displayName} what="billing account name" className="break-words" />
                      <Sensitive value={billingId(account.name)} what="billing account ID" className="break-all font-mono text-[11px] text-muted-foreground" />
                    </span>
                  </label>
                ))}
              </fieldset>
              {offerProjects && <ExistingProjects projects={offered} using={using} onUse={projectId => void addExisting(projectId)} />}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => chooseBilling(null)}>Skip for now: create the project without billing</Button>
                <Button type="button" className="primary" disabled={!billing} onClick={() => chooseBilling(billing)}>Continue</Button>
              </DialogFooter>
            </>
          )}

          {step === 'summary' && project && (
            <>
              <Header title="Ready to create your project"
                description="Soldeck will ask Google Cloud to do this, as your Google account. There is nothing to type." />
              {found && linked && (
                <p role="status" className="flex items-start gap-2 text-[13px] text-foreground">
                  <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
                  <span>Soldeck found your billing account <Sensitive value={linked.displayName} what="billing account name" />.</span>
                </p>
              )}
              {note && <p role="status" className="text-[13px] text-foreground">{note}</p>}
              {failure && <p role="alert" className="text-[13px] text-destructive">{failure}</p>}
              {offerProjects && <ExistingProjects projects={offered} using={using} onUse={projectId => void addExisting(projectId)} />}
              <dl className="grid gap-3 rounded-2xl border border-border bg-muted/30 p-3 text-[13px]" data-testid="setup-summary">
                <Row label="Project">
                  <span className="break-words font-medium text-foreground">{project.displayName}</span>
                  <Sensitive value={project.projectId} what="project ID" kind="project-id" className="break-all font-mono text-xs text-muted-foreground" />
                </Row>
                <Row label="Where it goes">
                  <span className="break-words text-foreground">
                    {parentOption
                      ? <Sensitive value={parentOption.displayName} what={parentOption.kind === 'organization' ? 'organisation name' : 'folder name'} />
                      : 'No organisation. The project belongs to your Google account directly.'}
                  </span>
                </Row>
                <Row label="Billing">
                  {linked ? (
                    <>
                      <span className="break-words text-foreground">Linked to <Sensitive value={linked.displayName} what="billing account name" /></span>
                      <Sensitive value={billingId(linked.name)} what="billing account ID" className="break-all font-mono text-xs text-muted-foreground" />
                      <span className="text-xs text-muted-foreground">{CHARGES_LINE}</span>
                    </>
                  ) : (
                    <>
                      <span className="text-foreground">No billing account for now.</span>
                      <span className="text-xs text-muted-foreground">{BILLING_WARNING}</span>
                    </>
                  )}
                  <span className="flex flex-wrap gap-1.5">
                    {(usable.length > 1 || (skipped && usable.length > 0)) && (
                      <Button type="button" size="xs" variant="outline" onClick={() => setStep('billing_choose')}>Change</Button>
                    )}
                    {linked && (
                      <Button type="button" size="xs" variant="outline" onClick={() => setSkipped(true)}>Create it without billing</Button>
                    )}
                    {skipped && usable.length === 0 && (
                      <Button type="button" size="xs" variant="outline" onClick={() => { setSkipped(false); setStep('billing_none'); }}>Set up billing</Button>
                    )}
                  </span>
                </Row>
                <Row label="New services go to">
                  <span className="text-foreground">{regionLabel(project.defaultRegion)}</span>
                </Row>
                {options?.account && (
                  <Row label="Created as">
                    <Sensitive value={options.account} what="email address" className="break-all text-foreground" />
                  </Row>
                )}
              </dl>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={editDetails}>Edit details</Button>
                <Button type="button" className="primary" onClick={() => void create()}>Create my project</Button>
              </DialogFooter>
            </>
          )}

          {step === 'creating' && (
            <>
              <Header title="Creating your project" description={creation ? creation.displayName : project?.displayName ?? ''} />
              {creation ? (
                <>
                  <Progress creation={creation} />
                  <CreationRunningNote creation={creation} />
                </>
              ) : (
                <>
                  <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
                    <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />Asking Google to create it…
                  </p>
                  <p className="text-xs text-muted-foreground">This usually takes under a minute. You can close this window: Soldeck carries on.</p>
                </>
              )}
              {cancelError && <p role="alert" className="text-[13px] text-destructive">{cancelError}</p>}
              <DialogFooter>
                {creation?.status === 'running' && creation.cancellable && (
                  <Button type="button" variant="outline" disabled={cancelling} aria-busy={cancelling || undefined} onClick={() => void cancel()}>
                    {cancelling ? 'Cancelling…' : 'Cancel creation'}
                  </Button>
                )}
                <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Close</Button>
              </DialogFooter>
            </>
          )}

          {step === 'terms' && (
            <>
              <Header title="Accept Google Cloud's terms" description="One more thing only you can do, on Google's page." />
              {termsRefusals > 1 && <p role="alert" className="text-[13px] text-destructive">{TERMS_AGAIN}</p>}
              <p className="text-[13px] text-foreground" data-testid="terms-text">{TERMS_TEXT}</p>
              <ol className="grid list-decimal gap-1 pl-5 text-[13px] text-foreground">
                <li>Open the Google Cloud console with the link below and accept the terms there.</li>
                <li data-testid="terms-return">{autoRetryLeft ? TERMS_RETURN_AUTO : TERMS_RETURN_MANUAL}</li>
              </ol>
              <div>
                <GoogleLink href={GOOGLE_CLOUD_CONSOLE_URL} onOpen={openedConsole}>
                  Open the Google Cloud console
                </GoogleLink>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Close</Button>
                <Button type="button" className="primary" onClick={() => void create()}>I&apos;ve accepted them, continue</Button>
              </DialogFooter>
            </>
          )}

          {(step === 'unknown' || step === 'id_owned') && (
            <>
              <Header title={step === 'unknown' ? UNKNOWN_TITLE : OWNED_TITLE} description={creation?.displayName ?? project?.displayName ?? ''} />
              {failure && (
                <p role="alert" className="rounded-xl border border-border bg-muted/30 px-3 py-2 text-[13px] text-foreground">{failure}</p>
              )}
              <p className="text-[13px] text-foreground" data-testid="setup-check-projects">{UNKNOWN_TEXT}</p>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={editDetails}>Edit details</Button>
                <Button type="button" className="primary" onClick={checkProjects}>Check my projects</Button>
              </DialogFooter>
            </>
          )}

          {step === 'failed' && (
            <>
              <Header title="The project was not created" description={project?.displayName ?? ''} />
              <p role="alert" className="rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
                {failure || 'Google Cloud refused to create the project.'}
              </p>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={editDetails}>Edit details</Button>
                <Button type="button" onClick={() => void create()}>Try again</Button>
              </DialogFooter>
            </>
          )}

          {step === 'done' && creation && (
            <>
              <Header title="Your project is ready" description={creation.displayName} />
              <Progress creation={creation} />
              {creation.billing === 'not_linked' && (
                <p role="alert" className="text-[13px] text-foreground">
                  Google created the project, but did not link the billing account. {creation.billingReason} {BILLING_WARNING}
                </p>
              )}
              {creation.note && <p role="alert" className="text-[13px] text-foreground">{creation.note}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => changeOpen(false)}>Close</Button>
                {creation.cloudTargetId && (
                  <Link href={workspaceHref(creation.cloudTargetId)} className={buttonVariants({ variant: 'default', size: 'sm', className: 'primary' })}>
                    Open project
                  </Link>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function Header({ title, description }: { title: string; description: string }) {
  return (
    <DialogHeader>
      <DialogTitle>{title}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
    </DialogHeader>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[8.5rem_1fr] sm:gap-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="grid min-w-0 justify-items-start gap-0.5">{children}</dd>
    </div>
  );
}

/** Projects the account already sees (often the free trial's "My First Project"): used instead of a new one. */
function ExistingProjects({ projects, using, onUse }: { projects: readonly SetupExistingProject[]; using: string; onUse: (projectId: string) => void }) {
  return (
    <div className="grid gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2 text-[13px] text-foreground" data-testid="setup-existing-projects">
      <p>{FOUND_PROJECTS_TEXT}</p>
      <ul className="grid gap-1.5">
        {projects.map(entry => (
          <li key={entry.projectId} className="flex flex-wrap items-center gap-2">
            <span className="grid min-w-0 flex-1">
              <span className="break-words font-medium">{entry.displayName}</span>
              <Sensitive value={entry.projectId} what="project ID" kind="project-id" className="break-all font-mono text-xs text-muted-foreground" />
            </span>
            <Button type="button" size="xs" variant="outline" disabled={Boolean(using)} aria-busy={using === entry.projectId || undefined}
              onClick={() => onUse(entry.projectId)}>
              {using === entry.projectId ? 'Adding…' : `Use ${entry.displayName}`}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Progress({ creation }: { creation: Creation }) {
  const steps = stepStates(creation);
  return (
    <ol className="grid gap-2" role="status" aria-live="polite" data-testid="setup-steps">
      <StepLine state={steps.creating}>{steps.creating === 'done' ? 'Google created the project' : 'Creating the project in Google Cloud'}</StepLine>
      {creation.billing !== 'none' && (
        <StepLine state={steps.billing}>
          {creation.billing === 'linked' ? 'Billing account linked'
            : creation.billing === 'not_linked' ? 'Billing account not linked' : 'Linking the billing account'}
        </StepLine>
      )}
      <StepLine state={steps.adding}>{steps.adding === 'done' ? 'Added to Soldeck' : 'Adding it to Soldeck'}</StepLine>
    </ol>
  );
}

/** One line on the page while the setup's window is closed: its creation running, or a result not seen yet. */
function SetupStatusLine({ creation, onShow }: { creation: Creation; onShow: () => void }) {
  const outcome = creationOutcome(creation);
  const alert = outcome !== 'creating' && outcome !== 'done';
  const text = outcome === 'creating' ? <>Creating project {creation.displayName}…{creation.waiting && <> {creation.waiting}</>}</>
    : outcome === 'done' ? <>Project {creation.displayName} was created.</>
      : outcome === 'terms' ? <>Google wants its Terms of Service accepted before it creates project {creation.displayName}.</>
        : outcome === 'unknown' ? <>Soldeck does not know whether project {creation.displayName} was created.</>
          : outcome === 'id_owned' ? <>Your Google account already has a project with the ID of {creation.displayName}.</>
            : outcome === 'cancelled' ? <>The creation of project {creation.displayName} was cancelled.</>
              : <>Project {creation.displayName} was not created.</>;
  return (
    <div role={alert ? 'alert' : 'status'} data-testid="setup-status"
      className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
      {outcome === 'creating' && <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />}
      {outcome === 'done' && <CheckCircle2 size={13} className="shrink-0 text-success" aria-hidden="true" />}
      <span className="min-w-0 flex-1 break-words">{text}</span>
      <Button type="button" size="xs" variant="outline" onClick={onShow}>{outcome === 'creating' ? 'Show progress' : 'Show'}</Button>
    </div>
  );
}
