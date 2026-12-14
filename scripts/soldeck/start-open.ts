// What `pnpm start` decides and says about opening a browser when Soldeck is ready, and how it waits for that
// moment. Pure, so it can be tested
// without starting anything (tests/access-open-browser.test.ts).

/** What the command line asked for: `--open` always opens, `--no-open` never does, neither leaves it to Soldeck. */
export type OpenChoice = 'always' | 'never' | 'auto';

export function openChoiceFromArgs(args: readonly string[]): OpenChoice {
  // The later one wins, as with any pair of opposite options.
  const last = [...args].reverse().find(arg => arg === '--open' || arg === '--no-open');
  return last === '--open' ? 'always' : last === '--no-open' ? 'never' : 'auto';
}

export interface OpenDecision {
  choice: OpenChoice;
  /** Why a browser cannot be opened from here (the setting is off, or there is no desktop), or null. */
  unavailable: 'off' | 'no_desktop' | null;
  /** True when a browser has already shown this user's key to a Soldeck. */
  linked: boolean;
}

/**
 * True when `pnpm start` opens the one-time link in the default browser.
 *
 * By itself it does so only while no browser has been linked with the key in use: the first start of an
 * install, and the first start after `pnpm access-link --reset`. After that a restart opens no new tab; the
 * user's own tab or bookmark works. `--open` asks for a tab anyway. Nothing opens without a desktop, and
 * `SOLDECK_OPEN_BROWSER=0` and `--no-open` turn it off, `--open` included for the setting.
 */
export function shouldOpenBrowser(decision: OpenDecision): boolean {
  if (decision.choice === 'never' || decision.unavailable !== null) return false;
  return decision.choice === 'always' || !decision.linked;
}

/**
 * Runs `step` again and again until it answers true: first `everyMs` from now, then `everyMs` after
 * the run before it ended. So two runs never overlap, however long one takes, and after the run
 * that answered true there is no other. (`pnpm start` once looked at the server on a fixed beat; a
 * look that took longer than the beat overlapped the next, both found the server ready, and both
 * announced it and opened a tab.) A run that throws counts as "not yet". Returns what stops it.
 */
export function repeatUntilDone(everyMs: number, step: () => Promise<boolean>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    let done: boolean;
    try {
      done = await step();
    } catch {
      done = false;
    }
    if (!stopped && !done) timer = setTimeout(() => void run(), everyMs);
  };
  timer = setTimeout(() => void run(), everyMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** The lines after "Soldeck is ready: ". The link is always printed, opened or not. */
export function readyLines(state: { link: string; url: string; opened: boolean }): string {
  const once = `That link works once, for 10 minutes: it links your browser to this Soldeck. After that, ${state.url} is enough.`;
  return state.opened
    ? `it is opening in your browser.\nIf no tab appears, open ${state.link}\n${once}`
    : `open ${state.link}\n${once}`;
}
