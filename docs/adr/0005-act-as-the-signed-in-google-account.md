# Act as the Signed-in Google Account

Soldeck uses your own Google login and nothing more (decided 2026-12-06; supersedes [ADR 0003](0003-keyless-sa-impersonation.md)).

Every call to Google Cloud, from the web app, the worker and OpenTofu, uses the Application Default Credentials of the machine Soldeck runs on: the person's own sign-in (`gcloud auth application-default login`, started from Soldeck's "Sign in with Google"), a file named by `GOOGLE_APPLICATION_CREDENTIALS`, or a VM's attached service account. Google Cloud IAM is the only permission system. Soldeck has no roles; it reads the account's permissions per project (`projects.testIamPermissions`) only to turn off controls Google would refuse. Safety checks that are not GCP permissions and not data-integrity guards are confirmations the user can override. Connecting a project changes nothing in it; the project's records bucket is created, as the user, at the first change that needs it, and after the user approves it when that change waits for approval (see [ADR 0009](0009-nothing-changes-before-approval.md)).

## Why

Soldeck is a self-hosted tool that one person runs against their own projects. The operator service account added a second permission system on top of IAM: a setup step that needed Owner, 15 role grants per project, a Token Creator grant, a principal-email setting, and Soldeck roles on top. Users could do less in Soldeck than in the Console, and the failures were about Soldeck's setup, not about their access. Acting as the user makes Soldeck exactly as capable as the account, with Google's own errors and Cloud Audit Logs naming the real person.

## Considered Options

- **Keep the operator service account (ADR 0003):** Rejected. It needs project setup with high privilege, hides the real actor in audit logs, and duplicates IAM.
- **Uploaded service account keys:** Still rejected, for the reasons in ADR 0003. A key file pointed to by `GOOGLE_APPLICATION_CREDENTIALS` works, but is not the recommended path.
- **The user's ADC (chosen).** ADR 0003 rejected user tokens because they "cannot reliably power background work". For a tool that runs on the user's own machine this holds only partly: gcloud's refresh token keeps background work going while the machine and Soldeck run, and a VM uses its own service account.

## Consequences

- Background work (scheduled discovery, GitHub polling, approved changes) stops with "sign in again" when the sign-in expires, is revoked, or the organisation requires re-authentication. The user signs in again from the start page.
- Soldeck stores no token or password. Tokens are held in memory and refreshed from gcloud's credential file.
- A Soldeck reachable over a network acts as one identity for everyone who passes its door (operator tokens or Google sign-in). Those doors carry no roles. Activity records the Google identity, not the person who opened the page. A later version removed these modes: Google sign-in on the computer Soldeck runs on is the only way in.
- OpenTofu never looks for credentials on the machine by itself. With a sign-in file, its records backend is named that file; without one (a VM's identity), it gets the access token and a credentials value it cannot use, so a plan made earlier with a file (which tells the backend to skip the token) stops with a plain sentence instead of using another account found on the computer.
- A user token is issued to Google's shared sign-in client, so project-scoped calls name the target project as quota project and retry without it when the account may not use that project's quota (`USER_PROJECT_DENIED`).
- Existing `soldeck-operator` service accounts are left in place and never removed automatically; the user can remove them from the app or with gcloud.
