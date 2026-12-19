# Keep old images and revisions from piling up

This page helps you set up image cleanup for an environment, so old deployment images and unused revisions are deleted while every image in use is kept.

> **In short**
> - A deploy from GitHub stores its image in the Artifact Registry repository `soldeck`; Cloud Run keeps every revision. Image cleanup keeps both from growing forever.
> - By default it keeps the newest 10 ready revisions and images of each service, and the newest 10 images of each job, and deletes other images once they are 30 days old.
> - It never deletes an image a Cloud Run revision or job of the project uses, or one a waiting or running Soldeck deploy names.
> - Saving the numbers changes nothing. You review a preview and choose **Apply image cleanup**.
> - Rollback then reaches only the newest ready revisions (10 by default).

## Set up image cleanup

1. Open the environment's **Environment settings** tab and go to **Image cleanup**.
2. Change the numbers if you like: how many revisions and images to keep (1 to 100) and after how many days other images go (1 to 3650).
3. Read the preview below the numbers: the rules the repository has now and will have, other cleanup rules on it (they stay), the old revisions applying deletes, and which images Artifact Registry's next run would delete, with their size.
4. Choose **Apply image cleanup**. A Protected environment also asks you to type its name.
5. Follow it in **Activity**. The apply runs in the background, so you can leave the page.

If the repository, its images or a service's traffic changed since the preview, Soldeck asks you to look at the new preview first. If you change the numbers and do not apply them, the page says the repository still uses the numbers applied before.

## Reference

### What is kept and what is deleted

- It keeps the newest ready revisions and the newest images of each service, and the newest images of each job: 10 of each by default. A revision that never became ready does not count.
- Applying deletes older revisions of the environment's own services that have no traffic and no traffic tag, at most 50 per apply, oldest first. The preview says how many are left for the next apply.
- It keeps every image a Cloud Run revision or job of the project uses, in any region, however old, and every image a waiting or active Soldeck deploy names, in any project that uses this repository. A job that names its image by a tag keeps every image of its package, because the tag may have moved.
- It keeps the images a multi-platform image lists (one per platform) as long as it keeps the multi-platform image.
- It deletes other images once they are older than 30 days by default. Artifact Registry does the deleting, in the background, about once a day.
- Jobs keep their executions: an execution does not hold an image; the job's current template does, and that image is always kept.

### Which revisions are deleted

A revision is deleted only when all of these hold:

- It belongs to a service Soldeck manages in the environment you apply from. Other environments sharing the repository keep their revisions, and so do adopted services and services released from Soldeck.
- It is older than the newest ready revisions of its service, by creation time.
- It is neither the service's latest created nor its latest ready revision.
- No traffic entry names it, whatever the percent or tag, in the traffic you set or in what Cloud Run reports as serving.
- No deploy, rollback, traffic change or change to resources that is waiting, approved or running names it, and it is not a service's active deploy.
- Soldeck read every service, revision and job of the project in full.

### Shared repositories and dry run

| Topic | What happens |
|---|---|
| Several environments in one project and region | They share the repository. It follows the most careful choice among them (the highest number, the most days). Each of them sees an apply in Activity. |
| **Dry run** | Artifact Registry only writes what it would delete to the project's Data Access audit logs (turn those on for Artifact Registry to see them). No revision is deleted; the preview only lists them. It is one switch for the whole repository. |
| Your own cleanup rules on the repository | Applying leaves the dry run as it is, so your rules do not start deleting because of Soldeck; the preview says so. Change it in the Cloud Console if you want to. |
| A repository that existed before image cleanup | Keeps every image and revision until you apply its preview. |
| A repository the first GitHub deploy creates | Gets the image rules right away; they delete nothing in its first 30 days. Revisions are deleted only when you apply a preview. |

### Permissions

Applying needs, on your Google account:

| Permission | For example in |
|---|---|
| `artifactregistry.repositories.update`, `artifactregistry.tags.create`, `artifactregistry.tags.delete` on the repository | `roles/artifactregistry.repoAdmin` |
| List Cloud Run services, revisions and jobs | `roles/run.viewer` |
| `run.revisions.delete`, to delete old revisions | `roles/run.developer` |

## What can go wrong

| Symptom | What it means |
|---|---|
| The preview names regions it skipped | Cloud Run answered "Permission denied on 'locations/REGION' (or it may not exist)" with the reason LOCATION_POLICY_VIOLATED, and no location policy applies, so those regions hold nothing of the project. |
| Nothing is marked, and the apply is **Partial** in Activity | A read was incomplete: a region answered 429, 5xx or not at all, or a location policy applies (or could not be read), so a closed region may still hold an older service. Activity names the problems. |
| A preview takes up to a minute | It reads every Cloud Run region of the project, in parallel; the page shows how long it has been reading. |
| Cloud Run refuses to delete a revision | Soldeck keeps it and says so in Activity. Its images then count as unused and follow the image rules. |
| A deploy stops because a mark cannot be removed | Soldeck does not deploy an image it could not unmark. Check the tag permissions above. |

For other problems, see [Fix a deploy or build](fix-deploys.md).

## How it works

Artifact Registry's rules cannot see Cloud Run. So the delete rule only matches images that carry Soldeck's mark, a tag `soldeck-unused-<digest>`:

- Soldeck sets the mark only after it read every revision and job of the project, found none that uses the image, the image is old enough, and it is not among the newest of its service. If any read fails, it marks nothing.
- Soldeck reads the location policy that applies to the project at most once per preview and once per apply (the apply uses the answer read when you chose Apply).
- Before it deploys an image, Soldeck removes every tag starting with `soldeck-unused-` from it and says so in the deploy log. A repository without Soldeck's delete rule has no marks, so this step then needs no permission on tags.
- After each deploy, also a failed one, and every hour while someone is signed in, it checks again and removes the mark of any image a revision now uses.
- Right before each revision delete, Soldeck reads its own pending work again and keeps a revision that work now names, then reads the service again and stops if its traffic, tags or latest revisions changed. Cloud Run does not check an etag (a version stamp) on a revision delete, so that read and Cloud Run's own refusal to delete the latest or a serving revision are the guard.

Limits: Soldeck cannot see images used by other projects, GKE or Cloud Run worker pools. A revision someone creates outside Soldeck from an image Soldeck already marked can lose that image if Artifact Registry's daily run comes before Soldeck's next check, which is likely when Soldeck is not running. Design: [ADR 0012](adr/0012-image-cleanup-keeps-what-revisions-use.md).

## Related pages

- [Services](services.md): deploys and revisions.
- [Deploys from GitHub](github-deploys.md): what creates the `soldeck` repository.
- [Billing and cost](billing-and-cost.md): what storage costs.
- [Known limits](known-limits.md): what image cleanup cannot see.
