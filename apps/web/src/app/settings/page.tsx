import type { Metadata } from 'next';
import { ArrowDownToLine, Bot, CircleDollarSign, EyeOff, Fingerprint, UserCheck } from 'lucide-react';
import { AuthGate } from '@/components/auth-gate';
import { PageHeading } from '@/components/page-heading';
import { UnreachableProjects } from '@/components/unreachable-projects';
import { InstallPanel } from '@/components/workspace/install-panel';
import { SectionHeader } from '@/components/workspace/primitives';
import { describeCredentials, type CredentialsDescription } from '@soldeck/gcp/gcp-user-credentials';
import { readGoogleSessionState } from '../../google-session';
import { getCloudTargets } from '../../runtime';
import { readSettingsOfInstall } from '../../install-settings-api';
import { resolvePageAuth } from '../../server-auth';
import { AccountSettings } from './account-settings';
import { AgentSettings } from './agent-settings';
import { CostConfirmationSettings } from './cost-confirmation-settings';
import { PrivacySettings } from './privacy-settings';
import { UpdateSettings } from './update-settings';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Settings',
};

async function credentialsLocation(): Promise<CredentialsDescription | null> {
  try {
    return await describeCredentials();
  } catch {
    return null;
  }
}

/** `/settings`: the signed-in Google account, and settings for this whole Soldeck install. */
export default async function SettingsPage() {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }
  const [session, credentials, unreachable, installSettings] = await Promise.all([
    readGoogleSessionState(), credentialsLocation(),
    // Read-only: the stored projects this account can no longer reach (IDs only of those it reached before).
    getCloudTargets(auth.actor).then(targets => targets.unreachable()),
    // Read-only: the install's settings, with the defaults for what was never saved.
    readSettingsOfInstall(),
  ]);
  return (
    <main id="main-content" className="page-content">
      <PageHeading title="Settings" description="Your Google account and this Soldeck install. Project settings are on each project's Settings tab." />
      <div className="grid max-w-3xl gap-8">
        <section id="account" className="grid gap-3 scroll-mt-6" aria-label="Google account">
          <SectionHeader
            title="Google account"
            icon={<UserCheck size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="Soldeck works as this account. It can do exactly what the account can do in Google Cloud."
          />
          <AccountSettings
            account={auth.actor.googleEmail}
            signedInAt={session.signedInAt}
            credentialsPath={credentials?.path ?? null}
            credentialsSource={credentials?.source ?? null}
          />
        </section>
        <UnreachableProjects projectIds={unreachable.projectIds} neverReached={unreachable.neverReached} />
        <section id="privacy" className="grid gap-3 scroll-mt-6" aria-label="Privacy on screen">
          <SectionHeader
            title="Privacy on screen"
            icon={<EyeOff size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="Blur personal and account details for screenshots and people looking at your screen. This is not a security feature."
          />
          <PrivacySettings />
        </section>
        <section id="cost" className="grid gap-3 scroll-mt-6" aria-label="Expensive changes">
          <SectionHeader
            title="Expensive changes"
            icon={<CircleDollarSign size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="When Soldeck asks before a change that adds to your Google Cloud bill. One setting for this whole install."
          />
          <CostConfirmationSettings initialUsd={installSettings.costConfirmationUsd} />
        </section>
        <section id="ai-agents" className="grid gap-3 scroll-mt-6" aria-label="AI agents">
          <SectionHeader
            title="AI agents"
            icon={<Bot size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="Connect an AI agent on this computer to read one project and leave service change proposals for you to review."
          />
          <AgentSettings />
        </section>
        <section id="install" className="grid gap-3 scroll-mt-6" aria-label="Install">
          <SectionHeader
            title="Install"
            icon={<Fingerprint size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="Which Soldeck install this is, and what to do after its database was restored or copied."
          />
          <InstallPanel />
        </section>
        <section id="updates" className="grid gap-3 scroll-mt-6" aria-label="Updates">
          <SectionHeader
            title="Updates"
            icon={<ArrowDownToLine size={15} className="text-muted-foreground" aria-hidden="true" />}
            description="Check for newer Soldeck releases, read release notes, and see how to update."
          />
          <UpdateSettings />
        </section>
      </div>
    </main>
  );
}
