# Getting started

This page takes you from nothing to a running service. You install and start Soldeck, sign in with Google, choose or create a project, and deploy your first service.

## In short

- Install the required tools and run the installer script to set up Soldeck on your computer.
- Start Soldeck, open it in your browser, and sign in with your Google account.
- Choosing an existing project only reads it and changes nothing in Google Cloud.
- Deploying your first service creates a private records bucket, turns on the needed Google Cloud APIs, and starts your container image. Each of these waits for your approval in the workspace first, unless you turned reviewing off for the environment.

## What you need

| Tool | Version | What it is for |
|---|---|---|
| [Node.js](https://nodejs.org/en/download) | 24, or 22.13 or later in the Node 22 line | Runs the web app and the worker. Soldeck refuses any other major version, Node 23 and 25 included. |
| [pnpm](https://pnpm.io/installation) | 11 | Installs packages and runs Soldeck's commands. Another major version shows a warning instead of failing. Run `corepack enable` to get the right version. On Linux with a system-wide Node.js install, run `sudo corepack enable`. |
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | any current version | Runs the local PostgreSQL database. Docker must be running. On Linux, your user must be in the `docker` group. You do not need Docker if you set `DATABASE_URL` to your own PostgreSQL (see [Settings](settings.md)). |
| [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`gcloud`) | any current version | Soldeck uses it to sign you in with Google. You do not need to sign in before you start. |
| [OpenTofu](https://opentofu.org/docs/intro/install/) (`tofu`) | 1.10 or later in the 1.x line | Creates and changes your Google Cloud resources. You only need it when you deploy. |
| A Google account | | Needs access to at least one Google Cloud project, or permission to create one. To deploy, the project needs billing and your account needs the right permissions. Owner covers everything. Editor covers most actions, except changing access. |

You do not need to create a service account (a Google Cloud identity for apps or tools), grant roles or fill in any setting before you start Soldeck for the first time.

## Install

Clone the repository:

```sh
git clone https://github.com/psilly-billy/soldeck.git soldeck
cd soldeck
```

Then run the installer:

```sh
# Windows
powershell -ExecutionPolicy Bypass -File install.ps1

# macOS and Linux
./install.sh
```

The installer works in three steps:

1. **Tools.** It checks for Node.js (24, or 22.13 or later), pnpm, Docker, the Google Cloud CLI and OpenTofu. On Windows, it installs missing tools with winget. On macOS, it uses Homebrew. On Linux, it installs pnpm and prints the official install page for anything else that is missing. When Node.js is missing it installs Node.js 24. It stops if Node.js is the wrong version or is still missing after this step.
2. **Dependencies.** It runs `pnpm install --frozen-lockfile` to download the packages Soldeck needs, exactly the versions listed in `pnpm-lock.yaml`, as they are not part of the repository.
3. **Local setup.** It runs `pnpm setup:local`. That command creates `.env` from `.env.example` when none exists and starts PostgreSQL in Docker.

A few things to expect while the installer runs:

- It installs pnpm without asking.
- On Windows and macOS, it asks before installing each other tool, for example "Docker is missing. Install it now? [y/N]". Add `-Yes` on Windows, or `--yes` on macOS, to skip the questions.
- It never changes anything in Google Cloud, and you can run it again at any time.
- On Windows, a tool installed a moment ago may not appear in the same terminal. If that happens, the installer asks you to open a new terminal and run it again.

If you already have the tools, you can run the setup steps yourself:

```sh
pnpm install --frozen-lockfile
pnpm setup:local
```

## Start

```sh
pnpm start
```

This starts the web app and the worker in one terminal.

The first start builds the web app first, which takes one to three minutes (41 seconds on a fast laptop). The terminal says `Building Soldeck for its first start` and prints a line every 30 seconds. Later starts skip this and are ready in a few seconds; after an update, or after you change a file in the folder, Soldeck builds once more and says `Soldeck's files changed since it was last built`. Files your system or editor leave in the folder (`.DS_Store`, `Thumbs.db`, backup and swap files) do not count. If the build fails, Soldeck stops and prints the end of the build output and where the whole of it is (`.local/logs/web-build.log`).

Wait for this line:

```text
Soldeck is ready: it is opening in your browser.
If no tab appears, open http://127.0.0.1:3000/api/access?link=…
That link works once, for 10 minutes: it links your browser to this Soldeck. After that, http://127.0.0.1:3000 is enough.
```

The first time, Soldeck opens in your default browser by itself. The link it uses links that browser to your Soldeck, so that other users and programs on the computer cannot use it as you, and takes you to the start page. You do this once per browser; from then on http://127.0.0.1:3000 is enough, and a restart opens no new tab.

If no tab appears (over SSH, or on a computer without a desktop), open the printed link in a browser on the same computer. In any other browser you see a page titled "Link this browser to Soldeck": press **Link this browser**, or paste a link from `pnpm access-link` into the field on that page (see [Link your browser once](signing-in.md#link-your-browser-once)). To stop Soldeck from opening a browser, set `SOLDECK_OPEN_BROWSER=0` in `.env`.

The worker creates the database tables when it starts. Press Ctrl-C to stop both processes. To use another port, see [Settings](settings.md).

## Sign in

![The first screen: one button, Sign in with Google](images/sign-in.png)

The first screen shows **Sign in with Google**. Click it to start gcloud's sign-in flow, which opens Google's sign-in page in your browser. Sign in and allow access.

- If gcloud on this computer is already signed in, you see **Continue as** with your email address, and **Use a different account**.
- If your browser does not open, the screen shows a link to Google's sign-in page. Click **Sign in from a terminal instead** to see the command to run yourself.

From then on, Soldeck acts as that Google account. See [Signing in](signing-in.md) for the details.

## Your first project

After you sign in, you see **Choose your projects**. You can choose an existing project or create a new one.

### Choose an existing project

The list shows every Google Cloud project your account can see, grouped by organisation and folder. Each row shows the project's name, its ID, your access level and what your account can do there. The access levels are **Full control**, **Partial control**, **Read-only** and **No access**. A line above the list sums it up, for example "You can see 12 projects: full control in 3, partial in 2, read-only in 7."

1. Tick the projects you want. Use **Search** and **Show** to narrow the list.
2. Choose the **Default region for new services**. Soldeck suggests `europe-west1` the first time.
3. Click **Manage with Soldeck**.

If a project is not in the list, add it under **Add a project by its ID** and choose its region there; that box suggests none. Soldeck first asks Google whether your account can see the project, and says what to check when it cannot. You can also choose a project where you can only look. Soldeck shows what is there and turns off the controls your account cannot use.

**Choosing a project changes nothing in Google Cloud.** Soldeck saves the choice in its own database and reads what is in the project. Click **Check my access again** to ask Google again what your account can do.

### Create a new project

Click **Create project** and fill in:

| Field | Notes |
|---|---|
| **Project name** | 4 to 30 characters. |
| **Project ID** | 6 to 30 lower-case letters, digits and hyphens. Soldeck suggests one from the name. You cannot change it later. |
| **Where it goes** | An organisation or folder where your account can create projects, or **No organisation**. |
| **Billing account (optional)** | A billing account, or **None for now**. |
| **Default region for new services** | Saved by Soldeck. Nothing is created in that region yet. |

Click **Continue** to see a summary of what Soldeck will ask Google to do. Click **Create project** to create the project as you and, if you chose a billing account, link it. Nothing else happens: no bucket is created and no APIs are turned on.

Soldeck's background worker does this, so you can close the window or the browser at any time. When you come back, the project chooser shows how the creation went. Until Soldeck asks Google, you can cancel it. See [Creating a project](projects.md#creating-a-project).

Soldeck then starts managing the new project and opens it. If there is something to read first, such as billing that could not be linked, the dialog stays open and offers **Open project**.

Your account needs `resourcemanager.projects.create` where the project goes, and `billing.resourceAssociate` on the billing account. Most resources need billing. Without a billing account, most things you deploy fail until you link one. See [Projects](projects.md) for more.

## Your first service

![The Deploy page with Container image chosen as the source](images/deploy.png)

Opening a project takes you straight to its one environment, named `default`. Click **Deploy**. The Deploy page has four numbered steps. Until a GitHub App is set up, it opens with **Container image** chosen, because that source needs nothing else.

**1. Source.** Choose where your code comes from:

| Source | What it needs |
|---|---|
| **Container image** | An image already in Artifact Registry, pinned by its digest (a fixed identifier for one exact image): `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE@sha256:…`. Nothing else has to be set up in Soldeck. |
| **GitHub repository** | A GitHub App that you register yourself, with its settings in `.env`. Without it, the step says "GitHub deploys are not set up on this Soldeck install" and names the guide in the Soldeck folder, `docs/github-app.md` (see [Connect a GitHub App](github-app.md#register-the-github-app-for-your-installation)). See also [GitHub deploys](github-deploys.md). |

If you have neither an image nor a GitHub App yet, click **New resource** → **Service** in the environment instead. That creates an empty service running a placeholder until you deploy to it. See [Services](services.md).

The rest of this section uses the **Container image** source.

**2. Image.** Paste the image digest.

**3. Service.** Under **Deploy to**, keep **New service**. Soldeck suggests a **Service name** from the image. Under **Who can reach it**, choose **Internal**, **Authenticated** or **Public**. Authenticated is the default: the service gets a URL, and callers need Google Cloud permission to call it. Public asks you to confirm that anyone on the internet can call the service. Open **Advanced** to change the port and sizing. The defaults are port 8080, 1 vCPU, 512Mi of memory and 0 to 3 instances.

**4. Review.** One sentence explains what will happen, for example "Creates a new authenticated service storefront: reachable from the internet, but only by callers with Google Cloud permission to call it. Scales 0–3 instances and sends 100% of traffic to the new revision." A revision is one deployed version of a service. Tick **Deploy without traffic (promote later from the service page)** if you want to check the new revision first. Then click **Deploy**. If your account lacks `run.services.create` or `run.services.update` in the project, Soldeck turns off the button and shows the reason.

After you click **Deploy**, the page tracks these steps as they happen:

1. **Create the service.** Soldeck saves the service and queues a change.
2. **Set it up in Google Cloud.** The worker prepares a change preview and applies it. This usually takes a minute or two.
3. **Start the deploy of the image.** Soldeck requests a revision that runs your image. For a new service it does this by itself as soon as setup finishes.
4. **Start the new revision and send traffic to it.** When you deploy without traffic, this step is called **Start the new revision**.

Things to know about your first deploy:

- **Review.** New environments review changes to resources. Setup stops at its preview with the status **Awaiting approval**, and nothing changes in Google Cloud until you click **Apply change** in the workspace. The preview ends with the image: "Applying this change also deploys the image … to storefront and sends it all traffic" (or "without traffic"), so approving the setup also approves the deploy. The Deploy page links there and continues once the change is applied.
- **The records bucket.** The first change in a project needs one private bucket, `<project-id>-soldeck-state`, where Soldeck keeps its record of what it creates. When the change waits for review, Soldeck first asks you to approve creating only this bucket (**Create records bucket and preview**), then shows the preview of the change. Your account needs `storage.buckets.create` for this.
- **APIs.** The change preview names each Google Cloud API the change needs that is off. Soldeck turns them on when you apply it.
- **Cost.** The page reminds you that Google Cloud charges may apply.
- **Protected environments.** In a Protected environment, you type its name to deploy. Setup waits for your approval in the workspace, and the new revision starts without traffic. See [How it works](how-it-works.md#approval).

You can leave the page at any step. Soldeck keeps the image with the new service and deploys it as soon as setup finishes, whether the page is open or not. The page says so: "You can leave this page. Soldeck deploys the image as soon as the service is set up, and the service page shows how it went." The service page and the environment's **Deployments** tab show the deploy once it starts.

How setup can end without the deploy, and what the page says:

- **Setup failed** before anything was created in Google Cloud. The page says what went wrong and links **Activity**. Fix the cause and try the setup again: Soldeck still deploys the same image once setup succeeds.
- **Setup did not finish**: Google Cloud created the service, but a later step failed. The service counts as set up, so Soldeck does not deploy the image, and no later change of the service does either. Deploy the image to the service from **Deploy**.
- **Change discarded**: someone clicked **Discard this change** while setup waited. Nothing was created in Google Cloud and the image is not deployed. Start again from **Deploy**.
- **Setup needs your attention**: Soldeck cannot tell whether Google Cloud finished. Recover the change in the workspace; if setup turns out finished, Soldeck then deploys the image.
- **Protected in between.** If the environment was made Protected (or a Protected environment was renamed) while setup waited, the image is not deployed, because a Protected environment needs its current name typed. The deploy is listed as failed with that reason; deploy the image again from **Deploy**.

From step 4, the page offers **Track in Deployments**. That opens the environment's **Deployments** tab, while the **Activity** tab keeps the history. When the deploy finishes, click **Open storefront** to go to the service page. After a deploy without traffic, the link is **Open storefront revisions**.

## What to read next

- [How it works](how-it-works.md): the parts of Soldeck and how a change travels to Google Cloud.
- [Services](services.md), [Databases](databases.md), [Buckets](buckets.md), [Secrets](secrets.md), [Jobs and schedules](jobs-and-schedules.md): what you can manage.
- [Safety and permissions](safety-and-permissions.md): what Soldeck asks before it acts.
- [Settings, commands and environment variables](settings.md) and [Troubleshooting](troubleshooting.md).
- [Backup and restore](backup-and-restore.md): take a backup before every upgrade.
