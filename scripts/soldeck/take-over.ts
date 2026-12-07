// `pnpm doctor --take-over [--yes]`: the terminal form of "Yes, this install replaces the original".
// Uses the same database function as the web app (takeOverInstall), so the rules and the Activity
// entry are the same. Database only: nothing in Google Cloud changes.
import type { Pool } from 'pg';
import type { InstallTakeOverCandidate } from '../../packages/core/src/install-identity';
import {
  installIdentitySummary, InstallTakeOverError, liveInstallWarning, takeOverInstall,
} from '../../packages/db/src/install-identity';

export interface TakeOverIo {
  print(line: string): void;
  /** Reads one line, or null at end of input. */
  ask(question: string): Promise<string | null>;
  /** Whether a person can answer (stdin is a terminal). */
  interactive: boolean;
}

export interface TakeOverOptions {
  organizationId: string;
  /** Who is recorded in Activity, e.g. "pnpm doctor (alice)". */
  actorName: string;
  /** `--yes`: confirm without a prompt (needed when stdin is not a terminal). Never replaces typing the id. */
  yes: boolean;
}

/** Runs the take-over flow; returns the process exit code (0 taken over or nothing to do, 1 not taken over). */
export async function runDoctorTakeOver(pool: Pool, io: TakeOverIo, options: TakeOverOptions): Promise<number> {
  const actor = { organizationId: options.organizationId, actor: options.actorName };
  const summary = await installIdentitySummary(pool, options.organizationId);
  io.print(`This install: ${summary.installId}`);
  if (!summary.takeOverCandidates.length) {
    io.print('No environment here came from another install\'s database. There is nothing to take over.');
    return 0;
  }
  for (const line of formatInstallCandidates(summary.takeOverCandidates)) io.print(line);
  const total = summary.takeOverCandidates.reduce((sum, candidate) => sum + candidate.environmentCount, 0);
  if (summary.copyAnswer) io.print(`An administrator answered "No, this is a copy" (${summary.copyAnswer.actor}). You can still take over.`);

  if (summary.liveInstall) {
    io.print('');
    io.print(`Warning: ${liveInstallWarning(summary.liveInstall)}`);
    if (!io.interactive) {
      io.print('Not taken over. Because another install was seen recently, run this in a terminal and type the previous install id.');
      return 1;
    }
    const shortIds = summary.takeOverCandidates.map(candidate => candidate.shortId).join(', ');
    const typed = (await io.ask(`Type the previous install id (${shortIds}) to take over its environments, or press Enter to cancel: `))?.trim() ?? '';
    if (!typed) {
      io.print('Cancelled. Nothing changed.');
      return 1;
    }
    return finish(() => takeOverInstall(pool, actor, { previousInstallId: typed }), io);
  }

  io.print('');
  io.print(`This install will manage ${total === 1 ? 'this environment' : `these ${total} environments`} again. Only do this if the original install is no longer running: two installs managing the same cloud resources will undo each other's changes.`);
  if (!options.yes) {
    if (!io.interactive) {
      io.print('Not taken over: stdin is not a terminal, so nobody can answer the question. Re-run with --yes to confirm.');
      return 1;
    }
    const answer = (await io.ask(`Take over ${total === 1 ? 'this environment' : `all ${total} environments`}? [y/N] `))?.trim().toLowerCase() ?? '';
    if (answer !== 'y' && answer !== 'yes') {
      io.print('Cancelled. Nothing changed.');
      return 1;
    }
  }
  return finish(() => takeOverInstall(pool, actor, {
    all: true, expectedInstallIds: summary.takeOverCandidates.map(candidate => candidate.installId),
  }), io);
}

async function finish(run: () => ReturnType<typeof takeOverInstall>, io: TakeOverIo): Promise<number> {
  try {
    const after = await run();
    io.print(`Taken over. This install's id is now ${after.installId}. Recorded in Activity.`);
    if (after.takeOverCandidates.length) {
      io.print(`${after.takeOverCandidates.length} other earlier install(s) still have environments here; run pnpm doctor --take-over again to take them over too.`);
    }
    return 0;
  } catch (error) {
    if (error instanceof InstallTakeOverError) {
      io.print(`Not taken over: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** One line per earlier install, naming its environments (at most five each). Pure. */
export function formatInstallCandidates(candidates: readonly InstallTakeOverCandidate[]): string[] {
  const total = candidates.reduce((sum, candidate) => sum + candidate.environmentCount, 0);
  const lines = [`This database was restored or copied. ${total === 1 ? 'One environment was' : `${total} environments were`} created by an earlier install and ${total === 1 ? 'is' : 'are'} locked:`];
  for (const candidate of candidates) {
    const names = candidate.environments.slice(0, 5).map(env => `${env.environmentName} (${env.projectId})`).join(', ');
    const more = candidate.environments.length > 5 ? ` and ${candidate.environments.length - 5} more` : '';
    lines.push(`  install ${candidate.shortId}: ${candidate.environmentCount === 1 ? '1 environment' : `${candidate.environmentCount} environments`}: ${names}${more}`);
  }
  return lines;
}
