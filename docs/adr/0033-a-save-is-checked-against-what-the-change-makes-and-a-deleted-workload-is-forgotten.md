# A Save Is Checked Against Everything the Change Makes, and a Deleted Workload Is Forgotten Everywhere

**Status:** Accepted (2026-12-31).

Two rules that a review of the whole app, followed by a trial on a real project, found Soldeck applying only in part. Both are about a person getting something they did not ask for: a change that Google refuses half way, or access that a new workload inherits from one that is gone.

## Decision

- **A save is gated on what the change really makes.** A change runs as the signed-in Google account. Saving a service or job also makes its own service account; a schedule makes a second account and a Cloud Scheduler job; the first database or the first call to an Internal service makes the private network and its connection; a caller makes the private DNS zone; attaching a workload to a database changes the project's access policy. `savePermissions` (`packages/core/src/engine-permissions.ts`) returns all of these for one save, and the forms disable Save with the first missing permission, as they do for every other gate. Before, the forms checked the resource's own permission only, so a person could approve a change that Google then refused part way through.
- **Only what can be told in advance is checked.** A permission Soldeck does not ask Google about would always read as missing, so it is left out. What Google decides per resource (a bucket's grants) is left to Google. When the permission state is unknown or the check failed, the control stays enabled, as before: refusing on a guess would lock people out.
- **The Admin preset holds the roles Soldeck uses.** It gains the roles for service accounts, the private network and its connection, schedules, topics, alerts, the private DNS zone, the load balancer with its certificates and firewall rules, and the builds of GitHub deploys. A preset called Admin that cannot do what Soldeck does misleads the person who grants it.
- **Admin still cannot change the project's access policy.** Whoever holds `roles/resourcemanager.projectIamAdmin` can give themselves any role, so it stays out of every preset. The cost is stated on the access page and in the form: an Admin cannot attach a service or job to a database; someone who may change project access does that save.
- **A deleted workload is forgotten everywhere.** The module grants by workload name. Deleting a service or job now removes its name from the secrets, databases and buckets it was attached to (and from per-workload variable names), in the saved and the applied settings alike, as it already did for callers, topics and alerts. The same cleanup runs when a never-applied workload is removed and when its change is discarded. A workload created later under the same name starts with nothing.
- **A delete that reached Google is recorded as deleted.** When the delete was applied but a follow-up step failed, the workload is gone, so the record says so and the cleanup runs; the message names the step that did not finish and says the next change in the environment finishes it. Before, the row stayed as failed, and saving it again would have recreated the workload with its old callers.
- **What a load balancer uses is made before it is deleted.** The certificate, backend and endpoint group of a domain carry `create_before_destroy`, as the firewall policy already did ([ADR 0031](0031-firewall-rules-are-a-setting-of-a-service-with-domains.md)): OpenTofu otherwise deletes them before it takes them off the URL map and the HTTPS proxy, and Google refuses. Their names come from the service's id or the domain and never change, so nothing is ever made twice.

## Consequences

- A member who was given Admin before this version shows as Custom until Admin is granted again: presets are recognised by their exact set of roles.
- A person who lacks one of the newly checked permissions now sees Save disabled where it used to be enabled. The reason names the permission.
- The check assumes the private network exists once the environment has a database or a private call. It can ask for the network permission in a case where the network is already there for another reason; the cost is a disabled Save with a named permission, not a failed change.
- Binding a name before its workload exists is still allowed and unchanged: a secret may list a service that is created afterwards. Only deletion clears names.
- `create_before_destroy` reaches everything a marked resource uses, so the Cloud Run service behind an endpoint group is covered too. A service is never replaced (its name and region cannot change in Soldeck), so this has no effect today; a future setting that forces replacement must account for it.
- Lost-create recovery and the check after a teardown still know only some of the newer kinds (topics were added). Covering load balancer pieces, firewall policies and alert policies there is later work, listed in [Known limits](../known-limits.md).

## Tried on a real project

Removing one of two domains from a service, and all domains and firewall rules from one service while another kept its domain, both applied on the first try. A job deleted and created again under the same name got its own service account and nothing else. Application deletion listed topics and alerts.
