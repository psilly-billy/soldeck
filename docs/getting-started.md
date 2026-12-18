# Get started: install Soldeck and deploy your first service

This page takes you from nothing to a running service: install and start Soldeck, sign in with Google, choose or create a project, and deploy a container image.

> **In short**
> - Install the tools, clone the repository and run the installer script. It changes nothing in Google Cloud.
> - Run `pnpm start`, open the link it prints, and click **Sign in with Google**.
> - Choosing an existing project only reads it.
> - Deploy a public image such as Google's sample `us-docker.pkg.dev/cloudrun/container/hello`, or your own image. The container must listen on the port you set (8080 by default). The first change in a project creates a private records bucket and turns on the APIs it needs.
> - New environments wait for you: nothing changes in Google Cloud until you click **Apply change**.

The diagram shows the whole path. Only the last steps change anything in Google Cloud, and only after you approve.

```mermaid
flowchart TD
  A["Clone the repository"] --> B["Run the installer"]
  B --> C["pnpm start: the first build takes 1 to 3 minutes"]
  C --> D["Open the one-time link"]
  D --> E["Sign in with Google"]
  E --> F["Choose a project, or create one"]
  F --> G["Deploy an image"]
  G --> H{"Does the environment review changes?"}
  H -->|"Yes, the default"| I["Approve the records bucket, then Apply change"]
  H -->|No| J["Soldeck applies at once"]
  I --> K["The service runs"]
  J --> K
```

## Before you start

| Tool | Version | What it is for |
|---|---|---|
| [Git](https://git-scm.com/downloads) | any current version | Clones the repository and checks out a release tag. Soldeck's in-app updater uses it too. |
| [Node.js](https://nodejs.org/en/download) | 24 (recommended), 26, or 22.13 or later in the Node 22 line | Runs the web app and the worker. Soldeck refuses any other major version, Node 23 and 25 included. |
| [pnpm](https://pnpm.io/installation) | 11 | Installs packages and runs Soldeck's commands. Another major version shows a warning instead of failing. Run `corepack enable` to get the right version (on Linux with a system-wide Node.js, `sudo corepack enable`). |
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | any current version | Runs the local PostgreSQL database. Docker must be running. On Linux, your user must be in the `docker` group. Not needed if you set `DATABASE_URL` to your own PostgreSQL (see [Settings](settings.md)). |
| [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`gcloud`) | any current version | Signs you in with Google. You do not need to sign in before you start. |
| [OpenTofu](https://opentofu.org/docs/intro/install/) (`tofu`) | 1.10 or later in the 1.x line | Creates and changes your Google Cloud resources. Needed only when you deploy. |
| A Google account | | Any Google account works. You do not need a Google Cloud project before you start: Soldeck can set up your first one (see [If you have never used Google Cloud](#if-you-have-never-used-google-cloud)). To deploy, the project needs a billing account. If you join an existing project instead, your account needs the right permissions: Owner covers everything; Editor covers most actions, except changing access. |

You do not need to create a service account (a Google Cloud identity for apps or tools), grant roles or fill in any setting before the first start.

## Install

1. Clone the repository and check out the newest release tag (see the [releases page](https://github.com/psilly-billy/soldeck/releases)):

   ```sh
   git clone https://github.com/psilly-billy/soldeck.git soldeck
   cd soldeck
   git checkout v0.1.0-alpha.3
   ```

   Replace `v0.1.0-alpha.3` with the newest release tag so you do not run unreleased code from `main`. Checking out a tag leaves you on a "detached HEAD", which Soldeck handles. To check the tag's signature first, run `git -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag v0.1.0-alpha.3` (see [Upgrade Soldeck](upgrading.md#3-get-the-new-version)).

2. Run the installer:

   ```sh
   # Windows
   powershell -ExecutionPolicy Bypass -File install.ps1

   # macOS and Linux
   ./install.sh
   ```

The installer works in three steps:

| Step | What it does |
|---|---|
| **Tools** | Checks for Node.js, pnpm, Docker, the Google Cloud CLI and OpenTofu. On Windows it installs missing tools with winget, on macOS with Homebrew; when Node.js is missing it installs Node.js 24. On Linux it installs pnpm and prints the official install page for anything else. It stops if Node.js is the wrong version or still missing. |
| **Dependencies** | Runs `pnpm install --frozen-lockfile`: the exact package versions in `pnpm-lock.yaml`. |
| **Local setup** | Runs `pnpm setup:local`, which creates `.env` from `.env.example` when none exists and starts PostgreSQL in Docker. |

- It installs pnpm without asking. On Windows and macOS it asks before installing each other tool, for example "Docker is missing. Install it now? [y/N]". Add `-Yes` on Windows, or `--yes` on macOS, to skip the questions.
- It never changes anything in Google Cloud, and you can run it again at any time.
- On Windows, a tool installed a moment ago may not appear in the same terminal. The installer then asks you to open a new terminal and run it again.

If you already have the tools, run the setup steps yourself: `pnpm install --frozen-lockfile`, then `pnpm setup:local`.

## Start

1. Run:

   ```sh
   pnpm start
   ```

   This starts the web app and the worker in one terminal. The worker creates the database tables when it starts.

2. Wait. The first start builds the web app, which takes one to three minutes. The terminal says `Building Soldeck for its first start` and prints a line every 30 seconds. Later starts take a few seconds. After an update, or after you change a file in the folder, Soldeck builds once more and says `Soldeck's files changed since it was last built`. Files your system or editor leave in the folder (`.DS_Store`, `Thumbs.db`, backup and swap files) do not count.

3. Wait for this line:

   ```text
   Soldeck is ready: it is opening in your browser.
   If no tab appears, open http://127.0.0.1:3000/api/access?link=…
   That link works once, for 10 minutes: it links your browser to this Soldeck. After that, http://127.0.0.1:3000 is enough.
   ```

4. The first time, Soldeck opens in your default browser by itself. The link links that browser to your Soldeck, so that other users and programs on the computer cannot use it as you. You do this once per browser; from then on http://127.0.0.1:3000 is enough, and a restart opens no new tab.

If no tab appears (over SSH, or on a computer without a desktop), open the printed link in a browser on the same computer. In any other browser you see "Link this browser to Soldeck": press **Link this browser**, or paste a link from `pnpm access-link` (see [Link your browser once](signing-in.md#link-your-browser-once)).

Press Ctrl-C to stop both processes. If a change in Google Cloud is still running, Soldeck warns you first. On macOS and Linux it waits for the change to be done; on Windows it can only let an apply stop at a safe point, and a teardown stops at once and carries on at the next start (see [Settings](settings.md#what-pnpm-start-does)). Press Ctrl-C again to stop at once. To use another port, or to stop Soldeck from opening a browser (`SOLDECK_OPEN_BROWSER=0`), see [Settings](settings.md).

## Sign in

![The sign-in screen when gcloud is already signed in: Continue as, Use a different account, and Sign in from a terminal instead](images/sign-in.png)

1. Click **Sign in with Google**. gcloud's sign-in flow opens Google's sign-in page in your browser.
2. Sign in and allow access.

- If gcloud on this computer is already signed in, you see **Continue as** with your email address, and **Use a different account**.
- If your browser does not open, the screen shows a link to Google's sign-in page. Click **Sign in from a terminal instead** to see the command to run yourself.

From then on, Soldeck acts as that Google account. See [Signing in](signing-in.md).

## Your first project

After you sign in, you see **Choose your projects**. Choose an existing project or create a new one.

### If you have never used Google Cloud

If your Google account has no Google Cloud projects yet, the start page shows a **New to Google Cloud?** panel with **Set up Google Cloud for me**. Clicking it walks you through creating your first project with nothing to type: Soldeck picks a name (**Soldeck project**), a project ID and a default region, links a billing account, creates the project as your Google account, turns on the Google Cloud APIs it needs (Service Usage, Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager) and opens it. Click **Edit details** on the summary if you want to change any of those first.

![The start page when your Google account has no projects yet, showing the New to Google Cloud panel and the Set up Google Cloud for me button](images/first-time-setup.png)

Google keeps two steps on its own pages, so Soldeck cannot do them for you. Each link opens Google as the account Soldeck uses, and notes underneath: "Make sure Google shows you signed in as `<email>` on that page."

1. **Create a billing account.** Deploying services or databases to Google Cloud needs a billing account. If your account does not have one yet, click **Open Google's free trial page** (Google's free trial gives new accounts free credit and asks for a card). The free trial ends after 90 days or when the $300 credit is used, whichever comes first: resources then stop, and are permanently deleted unless you upgrade to a paid account within 30 days (see [Google's free trial](billing-and-cost.md#googles-free-trial)). Soldeck checks by itself until the new billing account appears and moves on to the summary. You can click **Skip for now: create the project without billing** to look around first, though Google usually refuses Cloud Run and Secret Manager until billing is linked; Soldeck shows which.

   ![The Set up billing first step: link to Google's free trial page, automatic check status, Skip for now, and Check now](images/first-time-setup-billing.png)

   ![The Ready to create your project summary after Soldeck found a billing account, showing the generated project name, ID, region, APIs Soldeck will turn on, Edit details, and Create my project](images/first-time-setup-summary.png)

2. **Accept Google Cloud's terms.** Google asks every new account to accept the Google Cloud Terms of Service once, on its own page, before APIs can be turned on in a project. After Soldeck creates the project and starts **Turning on Google Cloud APIs**, if Google asks for its terms, click **Open Google's terms page**, accept the terms and come back: Soldeck tries again by itself, a few times, when you return to the tab, and carries on from the API Google refused. If it has stopped trying, click **I've accepted them, continue**. If Google's page says the terms are already accepted while Soldeck is still refused, your browser was on a different Google account: open the link from Soldeck (which asks Google for the account Soldeck uses), or sign in to Google in your browser as that account, and accept the terms there.

   ![The Accept Google Cloud's terms step: project created notice, Open Google's terms page link, Open project, and the I've accepted them, continue button](images/first-time-setup-terms.png)

If Google's free trial already made a project for you (often called **My First Project**), the setup offers to use it instead of creating another: using it changes nothing in Google Cloud, and Soldeck then lists any missing APIs and turns them on only if you press **Turn them on**. If you created the project without billing, **Your project is ready** lists the APIs waiting for billing with **Open Cost & Billing** and **Turn them on now**. See [First time on Google Cloud](projects.md#first-time-on-google-cloud) for details.

### Choose an existing project

The list shows every Google Cloud project your account can see, grouped by organisation and folder, with your access level: **Full control**, **Partial control**, **Read-only** or **No access**. A line above sums it up, for example "You can see 12 projects: full control in 3, partial in 2, read-only in 7."

1. Tick the projects you want. Use **Search** and **Show** to narrow the list.
2. Choose the **Default region for new services**. Soldeck suggests `europe-west1` the first time.
3. Click **Manage with Soldeck**.

If a project is not in the list, add it under **Add a project by its ID** and choose its region there. Soldeck first asks Google whether your account can see the project, and says what to check when it cannot. You can also choose a project where you can only look: Soldeck turns off the controls your account cannot use.

**Choosing a project changes nothing in Google Cloud.** Soldeck saves the choice in its own database and reads what is in the project. Click **Check my access again** to ask Google again what your account can do.

### Create a new project

1. Click **Create project** and fill in the fields below.
2. Click **Continue** to see a summary of what Soldeck will ask Google to do.
3. Click **Create project**. Soldeck creates the project as you and, if you chose a billing account, links it. No bucket is created and no APIs are turned on.

| Field | Notes |
|---|---|
| **Project name** | 4 to 30 characters. |
| **Project ID** | 6 to 30 lower-case letters, digits and hyphens. Soldeck suggests one from the name. You cannot change it later. |
| **Where it goes** | An organisation or folder where your account can create projects, or **No organisation**. |
| **Billing account (optional)** | A billing account, or **None for now**. |
| **Default region for new services** | Saved by Soldeck. Nothing is created in that region yet. |

The background worker does the creation, so you can close the window at any time; the project chooser shows how it went when you come back, and you can cancel until Soldeck asks Google. Soldeck then opens the new project. If there is something to read first, such as billing that could not be linked, the dialog stays open and offers **Open project**.

Your account needs `resourcemanager.projects.create` where the project goes, and `billing.resourceAssociate` on the billing account. Without billing, most things you deploy fail until you link one. See [Creating a project](projects.md#creating-a-project).

## Deploy your first service

![The Deploy page with Container image chosen as the source](images/deploy.png)

Opening a project takes you to its one environment, named `default`. Click **Deploy**. The Deploy page has four numbered steps. Until a GitHub App is set up, it opens with **Container image** chosen, because that source needs nothing else.

1. **Source.** Keep **Container image**. (**GitHub repository** needs a GitHub App that you register yourself; see [Connect a GitHub App](github-app.md#register-the-github-app-for-your-installation) and [Deploys from GitHub](github-deploys.md).)
2. **Image.** Type an image under **Image to deploy**, for example Google's sample `us-docker.pkg.dev/cloudrun/container/hello`, which listens on port 8080. Soldeck takes an Artifact Registry image, or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest. Once you type a repository, it lists its tags, newest first, and shows what will run: "Will run: us-docker.pkg.dev/cloudrun/container/hello:latest → digest sha256:… (linux/amd64)". Soldeck pins the tag to that digest (a fixed identifier for one exact image) when you deploy, so a later move of the tag changes nothing. See [Choose an image to deploy](images-and-registries.md). Under the image, **Port** is the port your container listens on (8080 by default). Cloud Run starts the container and waits for it to answer on that port, so a container that listens on another port fails to start. For example, the official `nginx` image listens on port 80: set **Port** to 80 for it.
3. **Service.** Under **Deploy to**, keep **New service**. Soldeck suggests a **Service name** from the image. Under **Who can reach it**, choose **Internal**, **Authenticated** or **Public**. Authenticated is the default: the service gets a URL, and callers need Google Cloud permission to call it. Public asks you to confirm that anyone on the internet can call it. Open **Advanced** to change the sizing; the defaults are 1 vCPU, 512Mi of memory and 0 to 3 instances.
4. **Review.** One sentence says what will happen, for example "Creates a new authenticated service storefront: reachable from the internet, but only by callers with Google Cloud permission to call it. Scales 0–3 instances and sends 100% of traffic to the new revision." (A revision is one deployed version of a service.) Tick **Deploy without traffic (promote later from the service page)** to check the new revision first. Then click **Deploy**.

If your account lacks `run.services.create` or `run.services.update` in the project, the **Deploy** button is off and says why. If you have no image yet, click **New resource** → **Service** in the environment instead: that creates a service running a placeholder until you deploy to it. See [Services](services.md).

### Approve the setup

After you click **Deploy**, the page tracks these steps:

1. **Create the service.** Soldeck saves the service and queues a change.
2. **Set it up in Google Cloud.** The worker prepares a change preview and applies it. This usually takes a minute or two.
3. **Start the deploy of the image.** For a new service Soldeck does this by itself as soon as setup finishes.
4. **Start the new revision and send traffic to it** (or **Start the new revision**, when you deploy without traffic).

In a new environment, setup stops at its preview with **Awaiting approval**:

1. **The records bucket.** The first change in a project needs one private bucket, `<project-id>-soldeck-state`, where Soldeck keeps its record of what it creates. Click **Create records bucket and preview** to approve creating only this bucket. Your account needs `storage.buckets.create`.
2. **The change.** Read the preview. It names each Google Cloud API the change needs that is off, and ends with the image: "Applying this change also deploys the image … to storefront and sends it all traffic". Click **Apply change** in the workspace. Approving the setup also approves the deploy.

The Deploy page links to the workspace and continues once the change is applied. In a Protected environment you type its name to deploy, and the new revision starts without traffic. How review works is in [Reviewing and approving changes](safety-and-permissions.md#reviewing-and-approving-changes).

You can leave the page at any step: "You can leave this page. Soldeck deploys the image as soon as the service is set up, and the service page shows how it went." From step 4 the page offers **Track in Deployments**, which opens the environment's **Deployments** tab; **Activity** keeps the history. When the deploy finishes, click **Open storefront** (or **Open storefront revisions** after a deploy without traffic).

The page reminds you that Google Cloud charges may apply.

## What can go wrong

If setup ends without the deploy, the Deploy page says how it ended. Most often it is **Setup failed**: nothing was created, so open **Activity**, fix the cause and try the setup again; Soldeck still deploys the same image once setup succeeds. Every ending and what to do: [Setup of a new service did not finish](fix-deploys.md#setup-of-a-new-service-did-not-finish).

Other problems:

- **The image field shows an error instead of "Will run"**: check the name and tag, and that the image is public or in Artifact Registry. See [Choose an image to deploy](images-and-registries.md).
- **The first build fails**: Soldeck stops and prints the end of the build output, and where the whole of it is (`.local/logs/web-build.log`).
- **A deploy, build or rollout fails later**: see [Fix a deploy or build](fix-deploys.md).
- **Sign-in, a port in use or Docker not running**: run `pnpm doctor` and see [Fix problems starting Soldeck](fix-starting.md) or [Fix sign-in and refused requests](fix-signing-in.md).

## Related pages

- [How Soldeck works](how-it-works.md): the parts of Soldeck and how a change travels to Google Cloud.
- [Services](services.md), [Databases](databases.md), [Buckets](buckets.md), [Secrets](secrets.md), [Jobs and schedules](jobs-and-schedules.md): what you can manage.
- [Safety and permissions](safety-and-permissions.md): what Soldeck asks before it acts.
- [Settings, commands and environment variables](settings.md) and [Fix a problem](troubleshooting.md).
- [Backup and restore](backup-and-restore.md): Soldeck backs itself up daily; take a backup before every upgrade.
