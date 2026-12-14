# Deploys from GitHub

Soldeck can build a branch of a GitHub repository and deploy it to a service. This page explains what you need, how to deploy, what is created in your project, and how pushes are picked up. Registering and connecting the GitHub App is a one-time setup described in [Connect a GitHub App](github-app.md).

## In short

- Soldeck builds a branch from a GitHub repository using a Dockerfile or Buildpacks and deploys it to a Cloud Run service.
- The first GitHub deploy in a project turns on the needed APIs and sets up a Docker repository and a private source bucket.
- New pushes can be picked up by polling on a schedule or through the optional GitHub App webhook receiver, while Soldeck is running and you are signed in.
- In a Protected environment, deploys from Git always arrive as candidates with no traffic until you promote them.

## Before you start

- A GitHub App registered for your install and connected to a GitHub account (see [Connect a GitHub App](github-app.md)). The person who installs the app must be the owner of the GitHub account or organisation. Without one, the Deploy page opens with **Container image** chosen, and the **GitHub repository** option says what is missing and where the guide is in the Soldeck folder (`docs/github-app.md`).
- A project you chose in Soldeck, and an environment in it.
- A repository that builds into a container listening on port 8080. Soldeck uses a `Dockerfile` in the repository root if there is one, and otherwise uses Google's Buildpacks builder.
- A Google account that can create services and start builds in the project (`run.services.create` and `cloudbuild.builds.create`). Point at a disabled button, or focus it, to see what is missing.

A GitHub connection belongs to the Google account that made it. If you sign in to Soldeck with another Google account, that account does not see the connection or its repositories until it connects GitHub itself. Services that are already set up keep deploying. See [A GitHub connection belongs to your Google account](github-app.md#a-github-connection-belongs-to-your-google-account).

## Deploy a repository as a new service

1. Open an environment and choose **Deploy**.
2. Pick **GitHub repository** ("Build a branch and deploy it."). The other choice, **Container image**, deploys an image you already built.
3. **Repository**: choose the GitHub account, the repository and the branch. Use **Connect a GitHub account** to start the connection if you have none.
4. **Service**: enter a **Service name** (1 to 48 lower-case characters) and choose **Who can reach it**.
5. Under **Build options**, leave **Build method** on **Automatic**, or choose **Dockerfile** or **Buildpacks**.
6. Tick **Deploy on push** if later pushes to the branch should deploy as well.
7. Open **Review**, then deploy.

The form tells you what is about to happen: "Deploy creates a Cloud Run service that listens on port 8080, builds the repository with Cloud Build and stores the image in this project." The new service gets 1 CPU, 512Mi of memory, a minimum of 0 and a maximum of 3 instances. You can change these later on the service page.

When the request is accepted, you see **Deployment requested**, with **View Service** and **Track deployment** (**Review change in workspace** in a Protected environment). In a Protected environment, you first type the environment name to approve the Git source. The change then waits for your approval in **Activity**.

## Connect a repository to an existing service

On the service page, open the **Settings** tab and choose **Set up Git source** (or **Configure Git source** when one exists). Choose the repository and branch, then choose a **Deployment behavior**:

| Choice | What a push does |
|---|---|
| **Stage at 0% for manual promotion** | Builds and deploys a candidate revision that takes no traffic. You promote it. |
| **Promote automatically** | Builds, deploys and moves traffic to the new version. |
| **Manual deploys only** | Nothing. You start each deploy yourself. |

In a Protected environment, the second choice reads **Preauthorize deploys (without traffic)**. A push is built and deployed without asking, and it still takes no traffic until you promote it. Deploys from Git to a Protected environment always arrive as candidates.

If the Git source was set up through a GitHub connection that another Google account made, **Configure Git source** is disabled and a notice says why. Deploying and rolling back still work. To change the source, choose **Connect GitHub** in the notice and connect GitHub with the account you are signed in as.

## What a build creates in your project

The first GitHub deploy in a project sets up what the build needs. Each item is created as your signed-in Google account.

| What | Details |
|---|---|
| APIs turned on | Artifact Registry, Cloud Build, Cloud Resource Manager, IAM, Cloud Run, Cloud Storage |
| A Docker repository in Artifact Registry | Named `soldeck`, in the project's region, created if it is missing, with the image cleanup rules of the environments there (see [Services](services.md#image-cleanup)) |
| A role for Cloud Build | `roles/artifactregistry.writer` on that repository for the project's default Cloud Build service account, if it cannot push yet |
| A source bucket | `<project-id>-github-app-source`, private, with public access prevention. Objects are deleted after 3 days. |
| A build in Cloud Build | Runs `docker build`, or `pack build` with Google's Buildpacks builder |
| An image | `REGION-docker.pkg.dev/PROJECT/soldeck/SERVICE:DEPLOYMENT_ID` |

How the source travels: Soldeck downloads an archive of the commit from GitHub (at most 100 MiB) and uploads it to the source bucket. Cloud Build reads it from there.

## How pushes are picked up

**Deployment detection** has two choices. In the Deploy flow, it is under **Advanced deployment settings**, which appears once you tick **Deploy on push**. For an existing service, it is in the **Configure Git source** form.

- **Poll branch every 5 minutes**: needs no extra setup. The Soldeck worker checks GitHub every five minutes and deploys the latest commit of the branch when it has changed.
- **GitHub App webhook**: GitHub sends signed pushes to a webhook receiver, which needs a public HTTPS address. Because Soldeck runs on your computer and is not reachable from the internet, this needs the optional receiver. See [the webhook receiver](../infra/github-webhook/README.md).

Either way, a push is deployed only while Soldeck is running and you are signed in. See [Pushes while you are signed out](github-app.md#pushes-while-you-are-signed-out).

## Following and undoing a deploy

- The environment's **Deployments** tab lists the deployments.
- A succeeded deployment of a service can be rolled back from that list. Your account needs `run.services.update`.
- Promoting a candidate, splitting traffic and other day-to-day actions are described in [Services and Jobs: day-to-day operations](service-operations.md#cloud-run-service-operations).

## Limits

- GitHub only. Other Git hosts are not supported.
- Only the Google account that connected GitHub can choose repositories from that connection or change a Git source that uses it.
- One branch per service.
- The container must listen on port 8080 when the service is created this way.
- The repository archive must be 100 MiB or smaller.
- Build settings are limited to choosing Dockerfile or Buildpacks. There are no build arguments and no custom build steps.
- A service has no plain environment variables. Configuration reaches a service through secrets. See [Known limits](known-limits.md).

## Related pages

- [Connect a GitHub App](github-app.md): registration and connection.
- [Services](services.md): the service page.
- [APIs](apis.md): which APIs Soldeck turns on.
