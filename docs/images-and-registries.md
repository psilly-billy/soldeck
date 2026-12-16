# Choose an image to deploy

This page helps you type the right image name when you deploy a service or job, and explains how Soldeck pins it and pulls images from ghcr.io and quay.io.

> **In short**
> - Type an Artifact Registry image, or a public image from Docker Hub, ghcr.io or quay.io, by tag or by digest, for example `nginx:1.27`.
> - The field lists the repository's tags and shows the digest a tag points to now, for linux/amd64.
> - Soldeck deploys that digest. A tag that moves later changes nothing that runs until you deploy again.
> - ghcr.io and quay.io images are pulled through a small Artifact Registry repository in your project, which Soldeck asks before creating.
> - Other registries and private images are refused; copy such an image into Artifact Registry first.

The same field is used by **Deploy** (see [Services](services.md#deploy-a-service)), **Stage image** on a service, and **Deploy image** on a job (see [Jobs and schedules](jobs-and-schedules.md#deploy-an-image-to-a-job)).

## Image names Soldeck takes

The **Image to deploy** field takes these forms:

| What you type | What it is |
|---|---|
| `nginx`, `nginx:1.27`, `library/nginx:1.27` | An official Docker Hub image. Without a tag Soldeck uses `latest` and says so under the field. |
| `n8nio/n8n:latest`, `docker.io/n8nio/n8n:3.6.4` | Any other public Docker Hub image. |
| `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE:TAG` | An Artifact Registry image by tag, in any region and any project your Google account can read. |
| `ghcr.io/OWNER/NAME:TAG`, `quay.io/ORG/NAME:TAG` | A public image from GitHub's registry or Quay. See [below](#images-from-ghcrio-and-quayio). |
| `...@sha256:` and 64 hex characters | Any of the above pinned by digest. |

Other registries, such as `gcr.io` or `registry.gitlab.com`, and private images on Docker Hub, ghcr.io or quay.io are refused with a message that says what is supported. To deploy one, copy it into Artifact Registry first.

How the field works:

1. Type a repository. The field lists its tags, newest first, each with the date it was last updated. Choose one, or type a tag yourself.
2. Under the field Soldeck shows what will run, for example "nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)".
3. Cloud Run runs linux/amd64 images only. An image without that platform is flagged here and refused when you deploy. A variant such as `linux/amd64/v2` counts as linux/amd64.
4. When you choose **Deploy**, the page sends the digest it showed. Soldeck looks the tag up again and deploys that digest. If the tag moved to another image in the meantime, nothing is deployed: the page says "The tag now points to another image" and shows the new digest. Check it and deploy again.

The field lists matching tags and shows the exact digest it will pin before you deploy:

![The Image to deploy field resolving nginx:1.27 to its linux/amd64 digest and listing the repository's tags](images/image-tag-digest.png)

What runs is always pinned. Moving the tag later changes nothing that runs; to run the newer image, deploy the tag again. The service page, the **Deployments** tab and Activity show both, for example "nginx:1.27 (sha256:ab12cd34ef56…)". Older deployments made from a digest show the digest.

Soldeck reads Artifact Registry as your signed-in Google account, and Docker Hub, ghcr.io and quay.io without signing in. If a registry is slow, refuses, or limits requests (Docker Hub does this for busy computers), the field says so in plain words and you can still type a tag. The tag list and the preview only read; nothing changes until you deploy.

In the Google Cloud console a revision of a Docker Hub image shows another name, for example `mirror.gcr.io/library/nginx@sha256:fafd5f552965…`. Cloud Run pulls Docker Hub images through Google's mirror and names the linux/amd64 image it picked from a multi-platform image; a multi-platform Artifact Registry image shows its linux/amd64 digest the same way. It is the image you deployed. Soldeck checks this before it counts the revision as deployed. Why tags are pinned: [ADR 0019](adr/0019-deploy-images-by-tag-pinned-to-a-digest.md).

## Images from ghcr.io and quay.io

Cloud Run cannot pull from ghcr.io or quay.io itself. Soldeck pulls those images through a small **remote repository** in Artifact Registry in your project: `soldeck-ghcr` for ghcr.io and `soldeck-quay` for quay.io, one per registry and region. A remote repository fetches an image the first time Cloud Run asks for it and keeps a copy.

The diagram shows what happens the first time you deploy such an image in a region.

```mermaid
sequenceDiagram
  participant You
  participant S as Soldeck
  participant G as ghcr.io or quay.io
  participant AR as soldeck-ghcr in your project
  participant CR as Cloud Run
  You->>S: Type ghcr.io/OWNER/NAME:TAG
  S->>G: Read tags and digest, without signing in
  S-->>You: What will run, and that soldeck-ghcr will be created
  You->>S: Deploy, and approve the repository and its cost
  S->>AR: Create the remote repository, scanning off
  S->>CR: Deploy .../soldeck-ghcr/OWNER/NAME@sha256:...
  CR->>AR: Pull the image
  AR->>G: Fetch it once and keep a copy
```

To deploy one:

1. Type the image, for example `ghcr.io/OWNER/NAME:TAG`, and choose a tag if you like. When the registry gives no dates, the tags are listed without them.
2. Read what the field says: what will run, how the image is pulled, and whether the repository is created or already there.
3. Choose **Deploy**. The first time in a region Soldeck asks before it creates the repository. For an existing service or job it is an "Are you sure?" question with the cost. For a new service the setup's preview names it, and approving the setup approves it.

For a public ghcr.io image, the field explains the pull-through repository and shows the digest it will run:

![The Image to deploy field for a public ghcr.io image, showing the soldeck-ghcr pull-through repository note and resolved digest](images/image-ghcr.png)

Nothing about the repository appears under **Changes**: the deploy creates it, just before the image is deployed.

| Fact | Detail |
|---|---|
| Cost | Artifact Registry storage price for the images you deploy; the first 0.5 GB a month are free. See [Billing and cost](billing-and-cost.md#image-storage). |
| Scanning | Created with vulnerability scanning off, so Google does not charge for scans when the Container Scanning API is on. |
| Cleanup | Copies cached more than 30 days ago are deleted, except the 3 most recent of each image. Soldeck's image cleanup never deletes them. |
| Lifetime | Stays when an environment is deleted, because other environments in the same project and region may use it. |
| Permission | Creating it needs the Artifact Registry Administrator role (or Owner) on the project. |
| How pages name it | As the image you gave, for example "ghcr.io/OWNER/NAME:TAG (sha256:ab12cd34ef56…)". The deployment's technical details also list the path under **Pulled through Artifact Registry as**, because the console shows that name. |
| Removing it | Not on the Map. Delete it in the console or with `gcloud artifacts repositories delete soldeck-ghcr --location REGION --project PROJECT`. The next deploy that needs it asks again. |
| Reserved names | Pages show any image in a repository named `soldeck-ghcr` or `soldeck-quay` as the ghcr.io or quay.io image it came from, so do not give your own repositories these names. An Artifact Registry image you type by its own address is deployed as it is. |

Limits: only public images work; a private one is refused before anything is deployed, with "Soldeck deploys public images from ghcr.io and quay.io only." When ghcr.io or quay.io limits requests, the field says so; try again a minute later. For a ghcr.io repository with more than 3,000 tags the field lists none; type the tag. Soldeck never sends your Google sign-in to ghcr.io or quay.io. Design: [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md).

## What can go wrong

| Symptom | Fix |
|---|---|
| The image is refused (registry, private image, no linux/amd64) | Use a supported registry and a public image with linux/amd64, or copy it into Artifact Registry. |
| "The tag now points to another image" | The tag moved after you looked. Check the new digest and deploy again. |
| The field says a registry is slow, refuses, or limits requests | Wait a minute, or type the tag yourself. |
| The field says the Artifact Registry API is off | Turn it on in **APIs**, then try again. A project that only ran Docker Hub images can have it off. |
| Creating `soldeck-ghcr` or `soldeck-quay` is refused | Google's reason is shown (for example an organization policy or quota); the deploy fails at once. A repository with that name that is not a remote repository of that registry also stops the deploy; Soldeck never changes it. |
| Google is slow or busy while creating that repository | The deploy waits and tries again for about an hour; nothing is sent to Cloud Run yet. Use **Recheck rollout** to try now or **Mark rollout failed** to end it; when the tries run out the deployment ends as failed and the environment is free again. |

More: [Fix a deploy or build](fix-deploys.md).

## Related pages

- [Services](services.md): deploying and traffic.
- [Jobs and schedules](jobs-and-schedules.md): deploying to a job.
- [Deploys from GitHub](github-deploys.md): building your own image.
- [Known limits](known-limits.md): registries Soldeck does not support.
