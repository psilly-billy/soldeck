'use client';

import { AccountMenu } from '@/components/app-shell';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { Panel } from '@/components/workspace/primitives';

const SOURCE_LABEL: Record<string, string> = {
  gcloud_file: "gcloud's application login file",
  environment_file: 'the file named by GOOGLE_APPLICATION_CREDENTIALS',
  metadata_server: "this Google Cloud machine's own account",
};

/** The signed-in Google account, where its sign-in is kept, and Sign out / Switch / Revoke. */
export function AccountSettings({ account, signedInAt, credentialsPath, credentialsSource }: {
  account: string;
  signedInAt: string | null;
  credentialsPath: string | null;
  credentialsSource: string | null;
}) {
  return (
    <Panel className="grid gap-4 p-4 sm:p-5">
      <dl className="grid gap-3 text-sm">
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Signed in as</dt>
          <dd className="break-all font-medium text-foreground">
            <Sensitive value={account} what="email address" className="break-all" />
          </dd>
          {signedInAt && (
            <dd className="text-xs text-muted-foreground">Since <RelativeTime value={signedInAt} /></dd>
          )}
        </div>
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Where your sign-in is kept</dt>
          <dd className="text-xs leading-relaxed text-foreground">
            Soldeck stores no passwords or tokens. It uses the Google sign-in kept by gcloud on this computer
            {credentialsSource && SOURCE_LABEL[credentialsSource] ? <> ({SOURCE_LABEL[credentialsSource]})</> : null}.
          </dd>
          {credentialsPath && (
            <dd className="break-all font-mono text-[11px] text-muted-foreground">
              <Sensitive value={credentialsPath} what="credentials file path" className="break-all" />
            </dd>
          )}
        </div>
      </dl>
      <AccountMenu session={{ actor: account }} variant="buttons" />
    </Panel>
  );
}
