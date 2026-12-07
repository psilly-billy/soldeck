# Connect a GitHub App for Service deployments

In the project workspace, select **Deploy**, then choose **GitHub repository** as the source. The older `/projects/{id}/environments/{envId}/github-deploy` link opens the same flow with GitHub selected. You can connect a GitHub account before the first Service exists. On GitHub, choose the repositories Soldeck may access and finish authorization. Back in Soldeck, choose a repository and branch, review the proposed Service name, and deploy. Connecting the account and browsing repositories only use GitHub and Soldeck. Deploy starts provisioning and can incur Cloud Run, build and storage charges.

Soldeck prepares the build APIs, regional Docker repository, private source storage and build access before applying the first Service. Later builds check their dependencies again so a removed resource can be recreated. If Google refuses a step, Soldeck names the step and shows Google's reason (usually a permission your Google account lacks). The first build runs from the selected branch when provisioning succeeds. In a Protected Environment, Soldeck asks you to confirm the source and to approve the change preview first. For an existing Service, open the Service, go to **Settings**, and choose **Set up Git source** or **Configure Git source**. A Job's Git source is still set from the workspace's **Deployments** tab.

## Detect branch changes

Turn on **Deploy on push** when deploying a repository to a new Service. By default, the worker on your computer checks the selected branch every five minutes. It deploys the latest commit when it detects a change. Checks resume when the worker comes back online.

For an existing Service, **Configure Git source** lets you choose whether branch changes promote automatically or stage a candidate at 0% traffic. The workspace's **Deployments** tab shows each source read-only and links to the Service's settings; for a Job, it still lets you connect or configure the source. Existing sources without a detection setting use the shared webhook. If you choose **Manual deploys only**, changes require a deployment request after any initial deployment from the repo-first form.

**Deployment detection** offers two modes. On the repo-first form, open **Advanced deployment settings** to change it.

- **Poll branch every 5 minutes** uses outbound GitHub API requests. Several commits between checks can result in a single deployment. This mode works without a public endpoint or a dedicated cloud receiver.
- **GitHub App webhook** delivers signed pushes to a public HTTPS endpoint. Choose this for an installation with a configured receiver. The Cloud Run receiver, Pub/Sub queue, and signing secret can incur charges in the project that hosts them. See the [receiver setup](../infra/github-webhook/README.md).

Cloud Build, image and source storage, and the deployed Cloud Run Service can incur charges in the target project with either detection mode.

## Pushes while you are signed out

Soldeck starts no background work while nobody is signed in (see [signing in](signing-in.md)). What happens to a push made in that time depends on the detection mode.

- **Poll branch every 5 minutes:** nothing is lost. The worker does not check while you are signed out. After you sign in, the next check sees that the branch moved and deploys its latest commit. Commits pushed in between are not deployed one by one, the same as when several commits land between two checks.
- **GitHub App webhook** (and the repository webhook): the receiver in Google Cloud keeps accepting pushes and puts them in its Pub/Sub subscription. Soldeck reads nothing from the subscription while you are signed out, so the pushes wait there. After you sign in, the worker reads them, checks the branch's latest commit and deploys it.
  - **They wait only as long as the subscription keeps messages.** Soldeck does not create the subscription; you create it when you set up the receiver ([receiver setup](../infra/github-webhook/README.md)), and that guide sets it to keep messages for **7 days**. Seven days is also what Pub/Sub uses when you set nothing. The most a subscription can keep is 31 days.
  - **After that the pushes are lost.** Pub/Sub drops a message that was not read within that time. Soldeck never sees it, records nothing about it and does not deploy it. The sign-in screen says so while background work is paused.
  - **A subscription can also expire.** Unless its expiration is set to `never` (the receiver setup says to), Pub/Sub deletes a subscription nobody has read from for 31 days, together with everything waiting in it. The worker then reports that the subscription does not exist.
  - **To recover:** deploy the Service from Soldeck (it takes the branch's latest commit), or push again. GitHub can also send a push again from the webhook's **Recent deliveries** page while it still lists it.
  - To see or change the setting: `gcloud pubsub subscriptions describe SUBSCRIPTION --format="value(messageRetentionDuration,expirationPolicy.ttl)"` and `gcloud pubsub subscriptions update SUBSCRIPTION --message-retention-duration=31d --expiration-period=never`.

## Target project access

Soldeck builds and deploys as your Google account. Browsing needs only read access. Deploying also needs your account to submit builds (`cloudbuild.builds.create`), turn on missing APIs (`serviceusage.services.enable`), and create missing resources. For the image repository, it needs `artifactregistry.repositories.get`, `artifactregistry.repositories.create` if missing, and access to configure repository IAM if the build account lacks write access. Your account and the project's Cloud Build account also need access to stage and read private source archives as described in the [source storage setup](../infra/github-webhook/README.md). Owner covers all of it; otherwise ask whoever manages the project's access.

One GitHub App installation is connected to one Soldeck install. GitHub repository access applies when loading choices, saving the source and resolving commits. Repositories removed from an installation, suspended installations and branches that no longer exist can block new deployments. Review the installation's repository selection on GitHub if access changes.


## Register the GitHub App for your installation

Register a GitHub App with a setup URL ending in `/api/github/app/setup` and a user authorization callback URL ending in `/api/github/app/callback`. Use the address you open Soldeck at on your computer for both (`http://127.0.0.1:3000` by default). Leave **Request user authorization during installation** off. Soldeck starts authorization after installation. Enable **Redirect on update** so GitHub can return the user after repository access changes. GitHub documents both the [setup redirect](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url) and the [user authorization callback](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-user-authorization-callback-url).

When you use polling, leave the App webhook inactive. To register from the local helper, run `node scripts/register-github-app.mjs YOUR_APP_NAME http://127.0.0.1:3000` and set `SOLDECK_GITHUB_APP_CREDENTIALS_FILE` for the web server and worker to the saved registration file. The optional webhook URL argument enables signed push delivery.

Give the App read access to repository **Contents** and **Metadata**. For organization installations, also give it read access to organization **Members**. Soldeck uses that permission to verify the installer is an active organization owner. For personal installations, Soldeck verifies the installer owns the account.

Configure these server-side values.

- Set `SOLDECK_GITHUB_APP_BASE_URL` to the address you open Soldeck at on your computer (`http://127.0.0.1:3000` by default). Soldeck only answers this computer, so another address cannot complete the setup.
- Set `SOLDECK_GITHUB_APP_CLIENT_ID`, `SOLDECK_GITHUB_APP_CLIENT_SECRET`, `SOLDECK_GITHUB_APP_SLUG`, and `SOLDECK_GITHUB_APP_PRIVATE_KEY` on the web server. The worker needs the Client ID and private key.
- To load the registration output from `scripts/register-github-app.mjs`, set `SOLDECK_GITHUB_APP_CREDENTIALS_FILE` to its server-local JSON path. Keep the file outside the repository and restrict it to the process operator. Explicit environment values override corresponding file fields.

## Local Soldeck sandbox

The sandbox has a separate App receiver, queue and private build-source bucket. The App is registered once. From the Soldeck checkout, run:

```powershell
node scripts/register-github-app.mjs Soldeck-Sandbox-<PROJECT_NUMBER> http://127.0.0.1:3000 https://soldeck-github-app-<PROJECT_NUMBER>.us-central1.run.app/github/webhook
```

Open the local link it prints and complete registration on GitHub. The link expires after one hour. The helper stores the registration under `%LOCALAPPDATA%/Soldeck/github-app/<App ID>.json` on Windows. Activate that registration with your `gcloud auth login` account (the script calls Secret Manager and Cloud Run in the sandbox project):

```powershell
./scripts/activate-sandbox-github-app.ps1 -Project <PROJECT_ID> -CredentialsFile "$env:LOCALAPPDATA/Soldeck/github-app/<App ID>.json"
```

Restart the web and worker processes. Open a managed Service at `http://127.0.0.1:3000`, select **Set up Git source** or **Configure Git source**, then **Connect a GitHub account**. Choose **Only select repositories** on GitHub and select the test repository. Finish GitHub authorization and use the repository and branch pickers back in Soldeck. Existing repository webhooks can continue using their own receiver.

## Connect the GitHub account on this computer

Soldeck only answers the computer it runs on. Connect the GitHub account in a browser on that computer, at the address in `SOLDECK_GITHUB_APP_BASE_URL`. Keep the browser on that address until GitHub returns you to Soldeck.
