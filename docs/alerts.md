# Alerts and uptime checks

Create Google Cloud Monitoring alerts in an environment so Google emails you when a service, job or database has a problem. Each alert watches one service, job or database Soldeck created in the same environment and sends email through Google Cloud Monitoring when its condition fires.

> **In short**
> - Choose **New resource → Alert** (or **Add alert** on a service, job or database page) to create an alert (needs `monitoring.alertPolicies.create`).
> - Pick one service, job or database in the environment, choose a condition, optionally change its threshold or uptime path, and enter 1 to 5 email addresses.
> - Google Cloud Monitoring does the watching and sends the emails directly, even while Soldeck is not running.
> - Alerts are created, edited and deleted through Soldeck's usual change preview and approval.
> - Deleting a watched service, job or database deletes the alerts watching it in the same change.

## Create an alert

1. Open an environment, go to **Resources** and choose **New resource → Alert** (or **New Alert** in the Alerts section, or **Add alert** on a service, job or database's **Overview** tab).
2. Enter a **Name** (1 to 48 lowercase letters, numbers or hyphens, starting with a letter and ending with a letter or number). The name cannot be changed after creation.
3. Under **What to watch**, choose a service, job or database Soldeck created in this environment. The watched resource cannot be changed after creation.
4. Choose a **Condition** from the options for that kind of resource (see the table below).
5. If the condition takes a **Threshold**, keep the default (leave the field blank) or enter a whole number within its allowed range. For **Not answering** (`uptime`) on a service, optionally enter a **Path** (defaults to `/`).
6. Under **Email addresses**, enter 1 to 5 email addresses, one per line.
7. Choose **Create Alert**. Soldeck previews the change and applies it (or waits for your approval in a Protected environment or one that reviews changes).

Only services, jobs and databases Soldeck created in the same environment that already exist in Google Cloud can be chosen: if a new resource's change has not been applied yet, apply it first and then add the alert. Deleting a service, job or database removes every alert watching it automatically in the same change, and the preview says so.

## Conditions and defaults

Each condition watches one metric or check in Google Cloud Monitoring:

| Resource kind | Condition | What Google checks | Allowed values | Default |
|---|---|---|---|---|
| **Service** | **Not answering** (`uptime`) | Google opens the service every minute from three places and fires when it does not answer with success from more than one of them for 5 minutes. | Optional **Path** starting with `/` (up to 200 characters, no `?`, `#` or spaces). | `/` |
| **Service** | **Server errors** (`error_rate`) | Share of requests answered with a 5xx server error over 5 minutes. When traffic is low, even a single failed request can cross the threshold and fire the alert. | Whole number `1` to `100` `%`. | `5%` |
| **Service** | **Slow responses** (`latency`) | Slowest 5% of requests (95th percentile response time) over 5 minutes. | Whole number `100` to `60000` `ms`. | `2000 ms` |
| **Job** | **Failed run** (`failed_run`) | Fires when a run of the Cloud Run job ends in failure. | None. | No threshold |
| **Database** | **High CPU** (`cpu`) | Cloud SQL CPU utilisation of the primary instance over 5 minutes (read replicas are not watched). | Whole number `1` to `100` `%`. | `80%` |
| **Database** | **High memory** (`memory`) | Cloud SQL memory utilisation of the primary instance over 5 minutes (read replicas are not watched). | Whole number `1` to `100` `%`. | `90%` |
| **Database** | **Disk filling up** (`disk`) | Cloud SQL disk utilisation of the primary instance over 5 minutes (read replicas are not watched). | Whole number `1` to `100` `%`. | `85%` |

Uptime checks run from Google's checkers on the internet (Oregon, Virginia and Europe):

- **Which address the check opens.** By default, **Not answering** opens the service's `run.app` address (signing in as Google's monitoring agent when the service is **Authenticated**). It opens a custom domain only when **Only answer on these domains** is turned on, and then it opens only the service's alphabetically first domain over HTTPS. Unless **Only answer on these domains** is on, a custom domain (or its DNS or certificate) can be down without this alert firing; with **Only answer on these domains** on, other domains beyond the alphabetically first one are not checked.
- **Firewall rules on a service that answers only on its domains.** When **Only answer on these domains** is on, the uptime check goes through the load balancer, so **Firewall rules** can block Google's checkers (for example, rules that block by IP range or block countries that include Oregon, Virginia or Europe) and make **Not answering** fire even while the service is healthy. If that happens, allow Google's checkers through the rules, turn off **Only answer on these domains** so the check uses the `run.app` address instead, or watch **Server errors** instead.
- **An Internal service cannot have an uptime check** because Google's internet checkers cannot reach it. Soldeck disables **Not answering** and explains why.
- **An Authenticated service set to Only answer on these domains cannot have an uptime check** because the check can sign in only on the `run.app` address. Make it **Public**, let it answer on its `run.app` address too, or watch **Server errors** instead.
- **Service changes that would break a watching uptime alert are refused.** While a **Not answering** alert watches a service, Soldeck refuses to change that service to **Internal** or to turn on **Only answer on these domains** while it is **Authenticated**. Delete the uptime alert first, then change the service.

For databases, alerts watch the primary Cloud SQL instance only, not its read replicas.

## Who gets the email

- Enter 1 to 5 email addresses per alert. Soldeck normalises addresses to lowercase, removes duplicates and creates one shared Google Cloud Monitoring email notification channel per address in the environment.
- **Google Cloud Monitoring sends the emails directly.** Soldeck does not send emails itself, and alerts keep watching and emailing even while Soldeck is stopped on your computer.
- Emails come from Google Cloud Monitoring when an incident opens and when it closes.

## Cost

Alerts are free today. An uptime check runs about 130,000 times a month: a project gets 1 million runs a month free, about 7 checks, then $0.30 per 1,000 runs. From September 2027 at the earliest, Google plans to charge $0.35 a month for each alert that is not an uptime alert. See [Google Cloud Monitoring pricing](https://cloud.google.com/stackdriver/pricing) and [Check what your project costs](billing-and-cost.md).

## Permissions and APIs

- Creating, editing or deleting an alert in Soldeck checks `monitoring.alertPolicies.create` (`roles/monitoring.editor`, `roles/monitoring.admin`, Editor or Owner). Without it, the controls stay visible and disabled with the missing permission sentence.
- When you add an alert, Soldeck turns on the Cloud Monitoring API (`monitoring.googleapis.com`) if it is off. See [Turn Google Cloud APIs on and off](apis.md).

## Edit or delete an alert

Alerts are listed in the **Alerts** section on the environment's **Resources** tab with a one-line summary, and on the **Overview** tab of the service, job or database they watch. Alerts are not drawn as nodes on the resource map.

- **Edit:** Choose **Edit** in the alert's row menu on **Resources**, or next to the alert on the watched resource's **Overview** tab. You can change the condition, threshold, uptime path and email addresses. The alert's name and watched resource cannot be changed.
- **Delete:** Choose **Delete alert…** in the alert's row menu on **Resources**. Deleting removes the Cloud Monitoring alert policy, any uptime check, and any email notification channel no longer used by another alert. It cannot be undone.

## What is not supported

- **Email only.** No SMS, Slack, PagerDuty, mobile push or webhook notification channels.
- **Fixed conditions only.** No custom metric queries, MQL, PromQL or log-based alert policies.
- **Services, jobs and databases only.** No alerts on secrets, buckets, topics, external resources or adopted services.
- **Existing alerts are not listed or adoptable.** Soldeck manages only alerts it creates.
- **No AI agent proposals.** An AI agent cannot propose creating, editing or deleting an alert.

## Reference

| Limit | Maximum |
|---|---|
| Alerts per environment | 20 |
| Email addresses per alert | 5 |
| Watched resources per alert | 1 (service, job or database in the same environment) |
| Uptime path length (including leading `/`) | 200 characters (no `?`, `#` or spaces) |

## What can go wrong

| Symptom | Fix |
|---|---|
| **Create Alert** or **Add alert** is disabled with a permission message | Your Google account lacks `monitoring.alertPolicies.create` in the project. Grant Monitoring Editor or Admin on the **Access** tab. |
| **Not answering** is disabled for a service | Uptime checks require a service reachable from the internet (and **Public** if **Only answer on these domains** is on). Read the reason under the Condition picker, or choose **Server errors** or **Slow responses** instead. |
| A service, job or database is not in **What to watch** or saving the alert is refused because the resource is not set up yet | Only services, jobs and databases Soldeck created in this environment that already exist in Google Cloud can be watched. Apply the resource's change first, then add the alert. External resources and adopted services are not supported. |
| Saving a service change is refused because an uptime alert watches it | Changing a service to **Internal**, or turning on **Only answer on these domains** while it is **Authenticated**, would break its **Not answering** check. Delete the uptime alert first, then save the service change. |
| **Not answering** fires while a service with **Firewall rules** and **Only answer on these domains** is healthy | Google's uptime checkers run from Oregon, Virginia and Europe through the load balancer and may be blocked by the firewall rules. Allow Google's checkers, let the service answer on its `run.app` address too, or watch **Server errors** instead. |
| An email address is refused | Enter 1 to 5 valid email addresses, one per line. |

More: [Fix a change that waits or failed](fix-changes.md).

## Related pages

- [Deploy and run services](services.md): service metrics, logs and watched alerts on the service page.
- [Run jobs and schedules](jobs-and-schedules.md): job run history and failed-run alerts.
- [Create and run databases](databases.md): database metrics and CPU, memory and disk alerts.
- [Turn Google Cloud APIs on and off](apis.md): APIs Soldeck turns on automatically.
- [Check what your project costs](billing-and-cost.md): how Soldeck reports costs and where Google's billing lives.
- [Known limits](known-limits.md): what Soldeck does not do.
