# Disconnect, delete or restore a project

Decide between disconnecting a project from Soldeck and deleting it in Google Cloud, see what each one asks and lists, restore a deleted project, and stop seeing projects you can no longer reach.

> **In short**
> - **Disconnect project** changes nothing in Google Cloud: resources keep running and billing.
> - **Delete project** asks Google to delete the whole project, everything in it, as your account. Google keeps it 30 days.
> - **Delete project** is allowed only when nothing Soldeck manages is left and no work runs or waits there, and you type the project ID.
> - A deleted project shows under **Deleted projects**, where **Restore** brings it back within 30 days.
> - A project your account can no longer reach disappears within 15 minutes; **Soldeck settings → Projects you can no longer reach** disconnects it.

## Disconnect versus delete project

Both are in **Project settings → Danger zone**, and they do very different things.

| | **Disconnect project** | **Delete project** (**Delete project from Google Cloud**) |
|---|---|---|
| Google Cloud | Nothing changes. Resources keep running and billing. | Google deletes the whole project, as your account. Everything in it stops at once, whoever made it, including every bucket holding Soldeck's records. Billing stops; the ID can never be used again; it counts against your project quota for 30 days. |
| Soldeck | Stops syncing, deploying and changing there. Environments and history stay. | The project moves to **Deleted projects**. |
| Permission | None. | `resourcemanager.projects.delete`. |
| Undo | **Reconnect** on the Projects page or in the banner of a disconnected workspace. | **Restore** within 30 days. |

### What Disconnect project asks

The dialog shows what Soldeck still manages in every environment of the project, and how many changes are running or waiting. When there is anything, type the project ID to disconnect anyway; when there is nothing, one click disconnects. Waiting changes do not run while the project is disconnected. Activity records what was left running.

### What Delete project lists

When you open the dialog, Soldeck reads the project from Google Cloud again, as you, and lists:

- resources another Soldeck install made (that install stops working for them);
- every bucket holding Soldeck's records, whoever's records they are;
- Soldeck's other resources, such as the GitHub source bucket;
- resources this install made;
- resources made outside Soldeck.

How the list is made:

- It looks for services, jobs, databases, secrets, buckets and Cloud Scheduler jobs. Anything else (virtual machines, networks, other data) is deleted too, and the dialog says so.
- When Google shows only part of a kind, or a region is closed by a location policy, or a bucket cannot be looked into, it says there may be more and shows what the latest sync found.
- When Google cannot be read at all, it shows the latest sync's findings with its time and says why (and asks you to sign in again if your sign-in expired).
- It says it found nothing only when Google answered every listing. You cannot confirm before the list or the reason is shown.
- A Cloud Scheduler job another install made is listed under that install.
- Activity records the records buckets, other installs' resources and resources made outside Soldeck that went with the project.

**Delete project** is allowed only when:

1. your account holds `resourcemanager.projects.delete`;
2. nothing Soldeck manages is left in any environment, and no change, deployment, operation, teardown or application deletion is running, queued or waiting (this protects Soldeck's records and cannot be overridden). A teardown that shows **Finishing teardown** still counts until its network is gone, at most about 3 hours;
3. you type the exact project ID.

### Deleted projects

Google keeps a deleted project for 30 days. It shows under **Deleted projects** as **Deleted, restorable until** `<date and time>` (times in UTC).

- **Restore** (needs `resourcemanager.projects.undelete`) undeletes it and manages it again. Some data (Cloud Storage buckets, Pub/Sub) may be gone, services can take up to 36 hours to recover, and you must link billing again yourself.
- **Add back to Soldeck** appears when someone restored it outside Soldeck.
- **Deleted, not visible to your Google account**: Google gives the same answer for a project deleted for good and one where you lost your role, so **Restore** is disabled for you. An account that still has a role sees it as restorable.
- **Permanently deleted** after 30 days: **Remove from list** hides it and keeps its history.
- **Deleted over 30 days ago, no answer from Google Cloud yet**: reload the page to ask again.

The 30 days count from the latest deletion. Soldeck's worker checks deleted projects every hour while someone is signed in and stores a later deletion time it finds, with an Activity entry.

## Projects you can no longer reach

Soldeck shows a project only while your Google account can reach it. When your access is removed, the project disappears from your lists within 15 minutes, with everything Soldeck stores about it. Nothing is deleted; when access comes back, it shows again.

To stop seeing such a project:

1. Open **Soldeck settings**. The section **Projects you can no longer reach (N)** appears when there is at least one.
2. Type the project ID and choose **Disconnect**.

The section lists IDs of projects your account could reach before. It also counts records no account ever reached (projects an older Soldeck added without asking Google); their IDs are hidden, but you can type one you know. A project only another account reaches is not counted.

After **Disconnect**, Soldeck asks Google again, as you, right then. If Google cannot be asked, nothing changes; try later. If Google shows you the project again, it stays. If another account of this Soldeck still reached it at its last check, it is only removed from **your** list. Otherwise Soldeck disconnects it for everyone and records it in Activity. Nothing changes in Google Cloud either way: resources keep running and Google keeps billing for them.

## Related pages

- [Work with projects and environments](projects.md): adding projects, environments, tearing down.
- [Security: what Soldeck changes](security-changes.md#deleting-a-project): what deleting a project does in Google Cloud.
- [ADR 0010](adr/0010-show-what-goes-and-what-stays.md): why Soldeck shows what goes and what stays.
