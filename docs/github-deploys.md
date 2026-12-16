# Deploy from GitHub

This page helps you build a branch of a GitHub repository and deploy it to a service or job, and have later pushes deploy too.

> **In short**
> - Choose **Deploy**, then **GitHub repository**: Soldeck builds the branch with a Dockerfile or Buildpacks in Cloud Build and deploys it.
> - The first build in a project turns on the APIs it needs and creates a Docker repository and a private source bucket.
> - Tick **Deploy on push** to deploy later pushes, found by polling every 5 minutes or by a webhook, while Soldeck runs and you are signed in.
> - In a Protected environment, deploys from Git always arrive with no traffic until you promote them.
> - Registering the GitHub App is a one-time setup: [Connect a GitHub App](github-app.md).

## Before you start

- A GitHub App registered for your install and connected to a GitHub account (see [Connect a GitHub App](github-app.md)). The person who installs the app must own the GitHub account or organisation. Without one, the Deploy page opens with **Container image** chosen, and the **GitHub repository** option says what is missing and where the guide is (`docs/github-app.md`).
- A connected project with an environment.
- A repository that builds into a container listening on port 8080. Soldeck uses a `Dockerfile` in the repository root if there is one, and otherwise Google's Buildpacks builder.
- A Google account that may create services and start builds (`run.services.create` and `cloudbuild.builds.create`). Point at a disabled button, or focus it, to see what is missing.

A GitHub connection belongs to the Google account that made it. Another Google account does not see it or its repositories until it connects GitHub itself; services already set up keep deploying. See [A GitHub connection belongs to your Google account](github-app.md#a-github-connection-belongs-to-your-google-account).

## Deploy a repository as a new service

1. Open an environment and choose **Deploy**.
2. Pick **GitHub repository** ("Build a branch and deploy it.").
3. **Repository**: choose the GitHub account, repository and branch. Use **Connect a GitHub account** if you have none.
4. **Service**: enter a **Service name** (1 to 48 lower-case characters) and choose **Who can reach it**. Add plain **Environment variables** if your app needs them (same rules as in [Services](services.md#service-settings-and-allowed-values)).
5. Under **Build options**, leave **Build method** on **Automatic** (root `Dockerfile` if present, otherwise Buildpacks), or choose **Dockerfile** or **Buildpacks**.
6. Tick **Deploy on push** if later pushes should deploy as well. **Advanced deployment settings** then lets you choose how pushes are found.
7. Open **Review** and deploy. In a Protected environment, first type the environment name to approve the Git source.

The form says what will happen: "Deploy creates a Cloud Run service that listens on port 8080, builds the repository with Cloud Build and stores the image in this project." The service gets 1 CPU, 512Mi, and 0 to 3 instances; change these later on the service page.

Once accepted, you see **Deployment requested** with **View Service** and **Track deployment** (**Review change in workspace** where the change waits for your approval in **Activity**).

## Connect a repository to an existing service

1. On the service page, open **Settings** and choose **Set up Git source** (or **Configure Git source** when one exists).
2. Choose the repository and branch.
3. Choose a **Deployment behavior**:

| Choice | What a push does |
|---|---|
| **Stage at 0% for manual promotion** | Builds and deploys a revision with no traffic. You promote it. |
| **Promote automatically** | Builds, deploys and moves traffic to it. |
| **Manual deploys only** | Nothing. You start each deploy. |

In a Protected environment the second choice reads **Preauthorize deploys (without traffic)**: a push is built and deployed without asking, and still takes no traffic until you promote it.

If another Google account made the GitHub connection behind the Git source, **Configure Git source** is disabled and a notice says why. Deploying and rolling back still work. To change the source, choose **Connect GitHub** in the notice and connect with your own account.

## Connect a repository to a job

A job's page has no Git source control. Open the environment's **Deployments** tab, find the job under **Sources** and choose **Connect repository** (or **Configure**).

## Follow or undo a deploy

- The environment's **Deployments** tab lists every deployment, with build logs and recovery actions.
- A succeeded deployment of a service can be rolled back from that list (needs `run.services.update`).
- Promoting a candidate and splitting traffic: [Deploy history, traffic and rollback](services.md#deploy-history-traffic-and-rollback).

## Reference

### What a build creates in your project

The first GitHub deploy in a project sets up what builds need, as your signed-in Google account.

| What | Details |
|---|---|
| APIs turned on | Artifact Registry, Cloud Build, Cloud Resource Manager, IAM, Cloud Run, Cloud Storage |
| A Docker repository | `soldeck` in Artifact Registry, in the project's region, created if missing, with the [image cleanup](image-cleanup.md) rules of the environments there |
| A role for Cloud Build | `roles/artifactregistry.writer` on that repository for the project's default Cloud Build service account (`<number>@cloudbuild.gserviceaccount.com` or `<number>-compute@developer.gserviceaccount.com`), if it cannot push yet. That default account may already hold broad roles such as Editor, so builds run with those permissions; check and narrow its roles in IAM if you do not want builds to have them. |
| A source bucket | `<project-id>-github-app-source`, private, with public access prevention. Files are deleted after 3 days. |
| A build | Runs `docker build`, or `pack build` with Google's Buildpacks builder |
| An image | `REGION-docker.pkg.dev/PROJECT/soldeck/SERVICE:DEPLOYMENT_ID` |

Soldeck downloads an archive of the commit from GitHub (at most 100 MiB) and uploads it to the source bucket; Cloud Build reads it from there.

### How pushes are found

**Deployment detection** has two choices: under **Advanced deployment settings** in the Deploy flow, or in the **Configure Git source** form.

| Choice | How it works |
|---|---|
| **Poll branch every 5 minutes** | No extra setup. The worker checks GitHub every five minutes and deploys the newest commit when it changed. |
| **GitHub App webhook** | GitHub sends signed pushes to a receiver with a public HTTPS address. Soldeck runs on your computer and cannot be reached from the internet, so this needs the optional [webhook receiver](../infra/github-webhook/README.md). |

Either way, a push is deployed only while Soldeck runs and you are signed in. See [Pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out).

### Limits

- GitHub only.
- Only the Google account that connected GitHub can pick repositories from that connection or change a Git source using it.
- One branch per service.
- The container must listen on port 8080 when the service is created this way.
- The repository archive must be 100 MiB or smaller.
- Build settings are Dockerfile or Buildpacks only: no build arguments and no custom build steps.

See [Known limits](known-limits.md#github).

## What can go wrong

| Symptom | Fix |
|---|---|
| **GitHub repository** cannot be chosen | No GitHub App is set up yet. Follow [Connect a GitHub App](github-app.md). |
| You do not see a connection or its repositories | Another Google account made it. Connect GitHub with the account you are signed in as. |
| The build fails | Open the deployment on **Deployments** and read the build logs. Check the Dockerfile or Buildpacks and that the app listens on port 8080. See [Fix a deploy or build](fix-deploys.md). |
| A push did not deploy | Soldeck was not running or nobody was signed in. Polling deploys the branch's newest commit once you sign in again; webhook pushes wait only as long as the receiver's subscription keeps them. Deploy from Soldeck or push again. See [Pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out). |
| A build or rollout was interrupted | Recover it from the deployment in **Deployments**; see [Services and jobs: identities, recovery and traffic](service-operations.md). |

## Related pages

- [Connect a GitHub App](github-app.md): registration and connection.
- [Services](services.md): the service page and traffic.
- [Image cleanup](image-cleanup.md): what happens to old build images.
- [APIs](apis.md): which APIs Soldeck turns on.
