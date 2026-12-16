# Connect a GitHub App for deploys from GitHub

Set up, once, the GitHub App that lets Soldeck build and deploy a branch of your repository, and choose how pushes are picked up.

> **In short**
> - Connect your GitHub account from **Deploy** → **GitHub repository**, choose a repository and branch, and deploy.
> - By default, Soldeck checks the branch every five minutes while you are signed in; you can also use a GitHub App webhook (a web address GitHub notifies on each push).
> - Background checks pause while you are signed out, and resume when you sign back in.
> - Soldeck builds and deploys using your Google account's permissions.
> - Register and connect the GitHub App from a browser on the same computer where Soldeck runs.
> - A GitHub connection belongs to the Google account that made it. Another Google account on the same install connects GitHub itself.

## Before you deploy from GitHub

To deploy a service from GitHub, open your project workspace, select **Deploy**, and choose **GitHub repository** as the source. The older `/projects/{id}/environments/{envId}/github-deploy` link opens the same form with GitHub already selected.

GitHub deploys need a GitHub App that you register yourself, once, as described in [Register the GitHub App for your installation](#register-the-github-app-for-your-installation). There is no setting for it inside Soldeck: its values go in the `.env` file, and Soldeck reads them when it starts. Until then, the Deploy page opens with **Container image** chosen, and the **GitHub repository** option says "GitHub deploys are not set up on this Soldeck install" with a link to this guide. A container image needs nothing set up.

You can connect a GitHub account before you create your first service. On GitHub, pick the repositories Soldeck may read and finish authorisation. Back in Soldeck, pick a repository and branch, review the suggested service name, and deploy. Connecting your account and browsing repositories use only GitHub and Soldeck. Deploying starts creating resources and can incur Cloud Run, build and storage charges.

Before applying your first service, Soldeck sets up the build APIs, regional Docker repository, private source storage and build access. Later builds check those dependencies again so any deleted resource can be recreated. If Google refuses a step, Soldeck names the step and shows Google's reason, which is usually a permission your Google account lacks.

Once setup succeeds, the first build runs from your chosen branch. In a Protected environment, Soldeck asks you to confirm the source and approve the change preview first.

To connect or change Git on an existing service, open the service, go to **Settings**, and choose **Set up Git source** or **Configure Git source**. For a job, you still set its Git source from the workspace's **Deployments** tab.

## Detect branch changes

Turn on **Deploy on push** when deploying a repository to a new service. By default, the worker on your computer checks the chosen branch every five minutes and deploys the latest commit when it sees a change. Checks resume automatically when the worker comes back online.

For an existing service, **Configure Git source** lets you choose whether branch changes go live automatically or stage a candidate revision at 0% traffic. The workspace's **Deployments** tab lists each source read-only and links to the service's settings. For a job, that tab still lets you connect or configure the source.

Existing sources that have no detection setting keep using the shared webhook. If you choose **Manual deploys only**, later changes require a manual deployment request after any initial deploy from the repository-first form.

**Deployment detection** offers two modes. On the repository-first form, open **Advanced deployment settings** to switch between them:

- **Poll branch every 5 minutes** sends outbound requests to the GitHub API. Several commits pushed between checks can result in one deployment. This mode needs no public web address or cloud webhook receiver.
- **GitHub App webhook** sends signed push events to a public HTTPS address. Choose this when you have set up a webhook receiver. The Cloud Run receiver, Pub/Sub queue (Google Cloud's message queue) and signing secret can incur charges in the project that hosts them. See the [receiver setup](../infra/github-webhook/README.md).

With either detection mode, Cloud Build, image and source storage, and the deployed Cloud Run service can incur charges in the target project.

## Pushes while you are signed out

Soldeck starts no background work while nobody is signed in (see [signing in](signing-in.md)). What happens to a GitHub push during that time depends on your detection mode:

- **Poll branch every 5 minutes:** nothing is lost. The worker stops checking while you are signed out. When you sign back in, the next check sees that the branch moved and deploys its latest commit. Intermediate commits are not deployed one by one, the same as when several commits arrive between two checks.
- **GitHub App webhook** (and the repository webhook): the receiver in Google Cloud keeps accepting pushes and places them in its Pub/Sub subscription. Soldeck does not read from the subscription while you are signed out, so pushes wait there. When you sign back in, the worker reads them, checks the branch's latest commit and deploys it.
  - **They wait only as long as the subscription keeps messages.** Soldeck does not create the subscription. You create it when setting up the receiver ([receiver setup](../infra/github-webhook/README.md)), and that guide sets message retention to **7 days**. Seven days is also Pub/Sub's default if you set nothing. The maximum retention is 31 days.
  - **After that the pushes are lost.** Pub/Sub drops any message not read within the retention window. Soldeck never sees it, records nothing about it, and does not deploy it. The sign-in screen warns you about this while background work is paused.
  - **A subscription can also expire.** Unless you set its expiration to `never` (as the receiver guide recommends), Pub/Sub deletes a subscription that nobody reads from for 31 days, along with all waiting messages. The worker then reports that the subscription does not exist.
  - **To recover:** deploy the service from Soldeck (which pulls the branch's latest commit), or push again. You can also resend a push from GitHub's webhook **Recent deliveries** page while it is still listed there.
  - To inspect or update these settings, run `gcloud pubsub subscriptions describe SUBSCRIPTION --format="value(messageRetentionDuration,expirationPolicy.ttl)"` and `gcloud pubsub subscriptions update SUBSCRIPTION --message-retention-duration=31d --expiration-period=never`.

## Target project access

Soldeck builds and deploys using your Google account. Browsing repositories needs only read access. Deploying also needs your account to:

- submit builds (`cloudbuild.builds.create`);
- enable missing APIs (`serviceusage.services.enable`);
- create missing resources;
- read and create the image repository (`artifactregistry.repositories.get`, and `artifactregistry.repositories.create` if missing), plus edit repository IAM (Google Cloud permissions) if the build account lacks write access.

Your account and the project's Cloud Build account also need access to upload and read private source archives, as described in the [source storage setup](../infra/github-webhook/README.md). The Owner role covers all of these permissions. Otherwise, ask whoever manages access in that project to grant them.

One GitHub App installation connects to one Soldeck install. GitHub repository permissions apply when loading choices, saving the source and resolving commits. New deployments can be blocked if a repository is removed from the installation, the installation is suspended, or the branch no longer exists. If access changes, review the installation's repository selection on GitHub.

## A GitHub connection belongs to your Google account

When you finish **Connect a GitHub account**, GitHub confirms that you may use the installation, and Soldeck records the connection for the Google account you are signed in as. Only that account sees the installation in the repository picker, lists its repositories and branches, and chooses or changes a Git source that uses it.

If you sign in to Soldeck with another Google account:

- The picker does not list the other account's GitHub connections. Choose **Connect a GitHub account** and finish the steps on GitHub. If GitHub confirms that you may use the same installation, this Google account gets its own connection to it. The first account keeps its own.
- Services that are already set up keep deploying: pushes are picked up, and you can deploy the configured branch and roll back, as long as your account can reach the project in Google Cloud. The account that made the connection decided that this repository deploys to this project, and what is deployed is visible to every account that can reach the project.
- You cannot change the Git source of such a service (repository, branch, deployment behavior or detection). The service page shows "This GitHub connection was made by another Google account, or before Soldeck signed in with Google. Connect GitHub with this account to change the source. Deployments from it keep working." and **Configure Git source** is disabled. Choose **Connect GitHub** in the notice; after that you can change the source.

A connection made before Soldeck signed in with Google belongs to no account, because Soldeck cannot know whose it was. Its deployments keep working. To choose repositories from it again, or to change a source that uses it, connect GitHub once with your Google account.

This rule decides what Soldeck shows and lets an account do. It is not protection against somebody with access to the computer: the GitHub App's private key is a setting of the whole install, and the database holds every connection. See [ADR 0007](adr/0007-github-connections-belong-to-a-google-account.md).

## Register the GitHub App for your installation

Register a GitHub App with these URLs, using the address where you open Soldeck on your computer (`http://127.0.0.1:3000` by default):

- Setup URL: ending in `/api/github/app/setup`
- User authorisation callback URL: ending in `/api/github/app/callback`

Leave **Request user authorization during installation** turned off, because Soldeck starts authorisation after installation. Turn on **Redirect on update** so GitHub returns you to Soldeck after repository access changes. GitHub documents both the [setup redirect](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url) and the [user authorisation callback](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url).

If you use polling, leave the App webhook inactive. To register with the local helper script, run `node scripts/register-github-app.mjs YOUR_APP_NAME http://127.0.0.1:3000`, then point `SOLDECK_GITHUB_APP_CREDENTIALS_FILE` for both the web server and worker to the saved file. Passing the optional webhook URL argument turns on signed push delivery.

Give the App read access to repository **Contents** and **Metadata**. For organisation installations, also give it read access to organisation **Members** so Soldeck can verify that the installer is an active organisation owner. For personal installations, Soldeck verifies that the installer owns the account.

Configure these server-side values:

- Set `SOLDECK_GITHUB_APP_BASE_URL` to the address where you open Soldeck on your computer (`http://127.0.0.1:3000` by default). Soldeck only answers this computer, so any other address cannot finish setup.
- Set `SOLDECK_GITHUB_APP_CLIENT_ID`, `SOLDECK_GITHUB_APP_CLIENT_SECRET`, `SOLDECK_GITHUB_APP_SLUG` and `SOLDECK_GITHUB_APP_PRIVATE_KEY` on the web server. The worker needs the Client ID and private key.
- To load the registration output from `scripts/register-github-app.mjs`, set `SOLDECK_GITHUB_APP_CREDENTIALS_FILE` to its local JSON file path. Store this file outside the Soldeck folder, readable by you only. Explicit environment variables override matching fields in the file.

Put these values in the `.env` file in the Soldeck folder and restart Soldeck. The **GitHub repository** option of the Deploy page then lists **Connect a GitHub account** instead of the "not set up" notice.

## Turn on the App webhook

You need this only for the **GitHub App webhook** detection mode. Polling needs nothing beyond the settings above.

First set up the App receiver, its Pub/Sub topic and pull subscription, and a Secret Manager secret for the signing key, as described in [the webhook receiver](../infra/github-webhook/README.md). Then register the App once with the receiver's address as the third argument. From the Soldeck folder, run:

```
node scripts/register-github-app.mjs YOUR_APP_NAME http://127.0.0.1:3000 https://YOUR_RECEIVER_ADDRESS/github/webhook
```

Open the local link printed by the script and finish registration on GitHub. That link expires after one hour. The helper saves the registration file to `%LOCALAPPDATA%\Soldeck\github-app\<App ID>.json` on Windows, and to `~/.config/Soldeck/github-app/<App ID>.json` on macOS and Linux.

Next, give the receiver the App's signing key and tell Soldeck where to read pushes. `scripts/activate-github-app.ps1` does both, as your `gcloud auth login` account. It adds a version to the receiver's secret, points the receiver's Cloud Run service at that version, and writes `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`, `SOLDECK_GITHUB_APP_BASE_URL`, `SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION` and `SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION` into the root `.env`. It needs PowerShell (on macOS and Linux, PowerShell 7, `pwsh`):

```powershell
./scripts/activate-github-app.ps1 -Project PROJECT_ID -CredentialsFile "PATH_TO_REGISTRATION_FILE"
```

The script assumes the names `soldeck-github-app` (Cloud Run service), `soldeck-github-app-hook` (secret) and `soldeck-github-app-local` (subscription) in region `us-central1`. If yours differ, pass `-Service`, `-Secret`, `-Subscription` or `-Region`. If you open Soldeck on another address, pass `-BaseUrl`.

Restart Soldeck. Then choose **Connect a GitHub account** on the Deploy page, or in a service's **Settings** under **Set up Git source** or **Configure Git source**. On GitHub, choose **Only select repositories** and pick the repositories Soldeck may read. Finish GitHub authorisation, then use the repository and branch pickers back in Soldeck. Existing repository webhooks can keep using their own receiver.

## Connect the GitHub account on this computer

Soldeck only responds to the computer it runs on. Connect your GitHub account in a browser on that computer, using the address set in `SOLDECK_GITHUB_APP_BASE_URL`. Stay on that address in the browser until GitHub sends you back to Soldeck.

## Related pages

- [Deploy from GitHub](github-deploys.md): deploying a branch and what a build creates in your project.
- [Webhook receiver](../infra/github-webhook/README.md): picking up pushes at once instead of every five minutes.
- [Settings](settings.md#github): the `.env` settings for the GitHub App.
