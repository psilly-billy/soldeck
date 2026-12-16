# Fix a deploy or build

Find out why a deploy, a GitHub build, a migration or a rollout failed or waits, and what to do next.

> **In short**
> - If a step fails, traffic stays on the revision that worked.
> - An image refused under the field: check the name, the tag, that it is public, and that it is built for linux/amd64.
> - A failed build or migration: open the deploy on the **Deployments** tab and load its output.
> - A revision that does not start: open the service's **Logs & Metrics** tab and choose **Errors**. Check that **Port** matches the port the app listens on.
> - Most deploys fail while the project has no billing account or billing is turned off: Overview and the Deploy page say so first.
> - A rollout that does not move: check **System health** first, then use the recovery buttons on the deploy.

A deploy puts a new image on a service or job. Soldeck checks the image first, builds it with Cloud Build when it comes from GitHub, runs a pre-deploy migration job if you set one, then starts a new revision (one deployed version of a service) with no traffic and moves traffic to it only once Cloud Run says it is ready. If a step fails, the traffic stays where it was.

The diagram shows where to look, depending on the step that stopped. For a rollout that waits, check the worker first: nothing moves while it is stopped.

```mermaid
flowchart TD
  start["Deploy failed or stuck"] --> where{"Where did it stop?"}
  where -->|"Under the image field"| image["Check the image:<br/>name, tag, public, linux/amd64"]
  where -->|"Setup of a new service"| setup["Open Activity,<br/>fix the cause, try again"]
  where -->|"Cloud Build"| build["Deployments tab:<br/>Load Cloud Build output"]
  where -->|"Pre-deploy migration"| migration["Deployments tab:<br/>Load Migration Job output"]
  where -->|"New revision did not start"| revision["Service page:<br/>Logs & Metrics, Errors"]
  where -->|"Waiting or stuck"| health{"System health:<br/>worker running?"}
  health -->|"No"| worker["Start Soldeck again"]
  health -->|"Yes"| rollout["Deployments tab:<br/>Recheck rollout"]
```

The environment's **Deployments** tab lists every deploy with its build, migration and rollout, and the recovery buttons named below. See [Service operations](service-operations.md#cloud-run-service-operations) for the permissions each read needs.

## Billing is off

| What you see | Cause and fix |
|---|---|
| "Billing is turned off for this Google Cloud project, or it has no billing account." in the inspector, "This project has no billing account" or "Billing is turned off for this project" on Overview or the Deploy page, or Google's "Billing account for project … is not found", "billing account … is disabled", "This API method requires billing to be enabled" | Google Cloud refuses to create most things in a project without an open billing account. Open **Cost & Billing**: its **GCP Billing** link opens the project's billing page in the Google Cloud console, where you link an open billing account or turn billing back on. Then deploy again. Linking needs `billing.resourceAssociate` on the billing account. See [Creating a project](projects.md#creating-a-project). |

## The image is refused

| What you see | Cause and fix |
|---|---|
| "Images from `<host>` are not supported yet. …" or "A registry address with a port (…) is not supported. …" | Soldeck deploys from Artifact Registry, Docker Hub, ghcr.io and quay.io only. Copy the image into Artifact Registry, then deploy it from there. See [Choose an image to deploy](images-and-registries.md). |
| "Container Registry (gcr.io) is not supported. Its images now live in Artifact Registry: use the REGION-docker.pkg.dev address. …" | Type the image's Artifact Registry address instead. |
| "Docker Hub has no public image …, or it is private. …" or "… has no public image …, or it is private. Soldeck deploys public images from ghcr.io and quay.io only." | Check the spelling. Soldeck reads these registries without signing in, so private images cannot be deployed from them. Copy a private image into Artifact Registry. |
| "… has no `<image>`. Check the name and the tag." or "Artifact Registry has no …, or the repository … does not exist in …" | The name, tag, region or project is wrong. Choose a tag from the list under the field. |
| "Your Google account cannot read … It needs the Artifact Registry Reader role on that repository or its project." | Ask for that role, or use an image in a project you can read. |
| "… has no linux/amd64 image (it offers …). Cloud Run runs linux/amd64 images only: choose a tag built for linux/amd64." (under the field: "This image has no linux/amd64 version, which Cloud Run needs.") | Cloud Run runs only linux/amd64 images. Choose another tag, or build the image for linux/amd64 (for example `docker buildx build --platform linux/amd64`). |
| "… uses an old image format (…) that Cloud Run cannot run. Choose a newer tag of this image." or "… uses an image format (…) that Cloud Run cannot run." | The image is stored in a format Cloud Run does not accept. Choose a newer tag, or push the image again with a current Docker. |
| "The tag now points to another image: … Check it and deploy again." | The tag moved between showing the digest and deploying it, so nothing was deployed. Check the new digest under the field, then choose **Deploy** again. |
| "Docker Hub is limiting requests from this computer right now …", or "… is limiting requests from this computer right now. Wait a while and try again." | The registry allows a set number of requests per hour without an account. Wait, then try again. You can also type the tag yourself, or copy the image into Artifact Registry. |
| A message under the field that the Artifact Registry API is turned off | Turn it on in the project's **APIs** tab, then try again. |
| "A repository named soldeck-ghcr (or soldeck-quay) already exists in … but it is not a remote repository of …" | Soldeck pulls ghcr.io and quay.io images through a repository with that name and never changes one it did not make. Rename or delete that repository in the Google Cloud console, then deploy again. See [Images from ghcr.io and quay.io](images-and-registries.md#images-from-ghcrio-and-quayio). |

## Setup of a new service did not finish

When you deploy to a **New service**, Soldeck first sets the service up with a change, then deploys the image. The deploy page says how setup ended:

| The page says | What happened | What to do |
|---|---|---|
| **Setup failed** | Nothing was created in Google Cloud. | Open **Activity**, fix the cause and try the setup again. Soldeck still deploys the same image once setup succeeds. |
| **Setup did not finish** | Google Cloud created the service, but a later step failed. The service counts as set up, so Soldeck does not deploy the image, and no later change of it does either. | Deploy the image to the service from **Deploy**. |
| **Change discarded** | Someone clicked **Discard this change** while setup waited. Nothing was created. | Start again from **Deploy**. |
| **A newer change took over** | This setup failed, and a newer change of the service took its place. | Open the service to see where it is now. |
| **Setup needs your attention** | Soldeck cannot tell whether Google Cloud finished. | Recover the change in the workspace (see [A change that stopped in the middle](fix-changes.md#a-change-that-stopped-in-the-middle)). If setup turns out finished, Soldeck then deploys the image. |
| The deploy is listed as failed: the environment became Protected | The environment was made Protected (or a Protected environment was renamed) while setup waited, so its current name was never typed. | Deploy the image again from **Deploy**. |

## A GitHub build or a migration failed

| What you see | Cause and fix |
|---|---|
| "Cloud Build `<id>` ended with status `<status>` …" | The build itself failed. On the environment's **Deployments** tab, open the deploy and choose **Load Cloud Build output**. Common causes: the Dockerfile fails, Buildpacks cannot detect the language, or the app does not listen on port 8080. Fix the repository, push or deploy again. See [GitHub deploys](github-deploys.md). |
| "Cloud Logging returned no build output. Cloud Build may store its logs in Cloud Storage." | Open the build in the Google Cloud console's Cloud Build page instead. |
| "Cloud Build submission is unconfirmed. Look for `<tag>` in Google Cloud Build before recovering this Deployment." or "Cloud Build did not return a build ID. …" | Soldeck sent the build but did not get its ID back. In Cloud Build, find the build with the tag `soldeck-deploy-<id>`, paste its ID into **Cloud Build ID** and choose **Attach build and resume**. Soldeck checks the commit, build method and image before it goes on. If there is no such build, choose **Mark build failed** and type the name to confirm. |
| "Pre-deploy migration … failed in execution …" | The migration job you set for this deploy failed, so the new code was not deployed. Choose **Load Migration Job output** on the deploy, fix the migration, then deploy again. A migration that ran stays applied. |
| A migration whose run Soldeck lost track of | Paste the full Cloud Run operation name to attach it, or mark it failed after checking the job in Google Cloud. See [Service operations](service-operations.md#cloud-run-service-operations). |

## The new revision did not start

| What you see | Cause and fix |
|---|---|
| "The container did not start: it stopped on its own, or it listens on a different port than the service's Port setting." (Cloud Run: "The user-provided container failed to start and listen on the port defined provided by the PORT=8080 environment variable within the allocated timeout") | Trying again without a change does not help. Open the service's **Logs & Metrics** tab and choose **Errors**. Usual causes: the app listens on another port than the service's **Port** (8080 unless you changed it when you deployed; the official `nginx` image, for example, listens on 80), or it exits at start because a variable or secret is missing. Fix the image or the service's settings, then deploy again. |
| "The container used more memory than the service allows, so Cloud Run stopped it." (Cloud Run: "Memory limit of 512 MiB exceeded …") | Open **Logs & Metrics** to see what used the memory. Give the service more **Memory** in its settings, or make the app use less, then deploy again. |
| The deploy ended as failed with another reason from Cloud Run, and traffic stayed on the earlier revision | The container started but did not become ready. Open the service's **Logs & Metrics** tab and choose **Errors**. Fix the image or the service's settings, then deploy again. |
| A settings change ended as failed with a message that names the revision and where traffic is | The new settings made a revision that did not start, so no traffic moved. Correct the settings and apply again, or deploy again. See [Settings changes and traffic](service-operations.md#settings-changes-and-traffic). |
| You want the earlier version back | On the service's **Deployments** tab choose **Send 100% here** on a revision that worked, or **Restore deployment baseline**. This pauses automatic promotion until you choose **Resume auto-promotion**, and does not undo database migrations. See [Deploy history, traffic and rollback](services.md#deploy-history-traffic-and-rollback). |

## A rollout is waiting or stuck

| What you see | Cause and fix |
|---|---|
| "This deploy stopped on a problem Soldeck expects to clear, and Soldeck tries it again on its own. Recheck it now, or mark it failed to end it." | A step before Cloud Run hit a problem that usually clears, for example Google did not answer or asked Soldeck to slow down while it created the ghcr.io or quay.io repository. Nothing was sent to Cloud Run yet. Choose **Recheck rollout** to try now, or **Mark rollout failed** to end it. For that repository the tries run out after about an hour; the deploy then ends as failed and the environment is free again. |
| "This rollout was sent to Cloud Run and Cloud Run has not finished it yet. Check the live Service again before marking it failed." | Check the service in Google Cloud, then choose **Recheck rollout**. Only if it cannot finish, choose **Mark rollout failed**, type the name and choose **Confirm failure**. Use **Review recorded traffic baseline** to restore the traffic saved before the deploy. |
| A rollback stays in progress after Soldeck stopped | The worker checks every minute and marks it failed, with "Verify active Cloud Run traffic in GCP before retrying". Check the traffic in Google Cloud, then try again. |
| Nothing moves at all | The worker is not running. See [The worker and waiting](fix-changes.md#the-worker-and-waiting). |

## Blueprints

A blueprint with a database sets up a database user and secrets for its app after launch. While that setup is not done, the environment's **Resources** tab says what it waits for.

| What you see | Cause and fix |
|---|---|
| Activity says "Made: … Missing: …" | A step failed. Soldeck tries again by itself after 1, 2, 4… minutes (at most an hour apart). A stopped database is not set up: start it, and the next try finishes. |
| Soldeck stopped trying after 8 failed tries (about two hours) | Fix the cause, then choose **Try setup again** on the **Resources** tab. |
| The change that connects the service failed, was discarded, or waits for approval | Choose **Try setup again**, or review and apply the waiting change. |
| "The secret … does not exist in Google Cloud" | A secret was deleted outside Soldeck. Apply the environment's changes again so Soldeck makes it. |

See [What can go wrong](blueprints.md#what-can-go-wrong) on the blueprints page for every case.

## Cloud SQL databases you manage

Problems with a Cloud SQL database (a stuck operation, a restore, a replica, a deletion that keeps a backup) are covered where those tasks are: [Databases](databases.md), [Database recovery](database-recovery.md) and [Database replicas](database-replicas.md).

## Related pages

- [Fix a problem](troubleshooting.md): find your message, and `pnpm doctor`.
- [Choose an image to deploy](images-and-registries.md): image names, registries and tags.
- [Deploy from GitHub](github-deploys.md): builds, migrations and pushes.
- [Services and jobs: identities, recovery and traffic](service-operations.md): deploy recovery and the permissions behind it.
- [Launch a blueprint](blueprints.md#what-can-go-wrong): every case of a blueprint's database setup.
