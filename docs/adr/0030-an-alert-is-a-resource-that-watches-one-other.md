# An Alert Is a Resource That Watches One Other Resource

**Status:** Accepted (2026-12-30).

An environment can hold alerts as a seventh kind of resource (`AlertSpec`). One alert watches one service, job or database of the same environment for one condition and emails up to five people when it fires. Google Cloud Monitoring does the watching and sends the email; Soldeck creates the alert policy, the uptime check and the email channels through the usual preview and approval ([ADR 0009](0009-nothing-changes-before-approval.md)).

## Decision

- **A kind of its own, not a field on the watched resource.** An alert has its own life: it is added after the thing it watches, changed without touching it, and read as a list ("what tells me when something breaks"). As a resource it gets the preview, the teardown list and the records copy without new machinery. The watched resource's page lists its alerts and offers to add one.
- **A short list of conditions, each with at most one number.** A service: not answering, server errors, slow responses. A job: a failed run. A database: CPU, memory, disk. These are the questions a person on call asks first. Each looks at five minutes of Google's own metrics, with a default threshold that can be changed. Free-form metric queries would need a query editor and could not be checked before apply.
- **"Not answering" is a real request from outside.** It creates an uptime check that opens the service every minute from three regions, and fires when more than one fails for five minutes. A service on its `run.app` address is checked there, and Google signs in when the service is not Public. A Public service that answers only on its domains is checked on its first domain. An Internal service, and a signed-in service that answers only on its domains, cannot be checked from outside and are refused; changing a watched service into one of those is refused too.
- **The error rate is a ratio written without Google's query language.** That language is deprecated, so the condition is a filter with a denominator. Google's console cannot edit a condition of that form, which is acceptable for a policy Soldeck owns.
- **One email channel per address per environment.** Alerts share it, and it goes when the last alert naming the address goes. Email channels need no verification. Other channels (SMS, chat, webhooks, paging services) each need their own setup page and are left out.
- **Only what Soldeck created in the same environment can be watched, and only once it exists in Google Cloud.** Deleting a watched resource deletes its alerts in the same change, and the preview says so.
- **At most 20 alerts in an environment.** Google allows 100 uptime checks in a project; the cap leaves room for several environments and for checks made elsewhere.
- **The alert says where it came from.** A policy's name and text name the resource, the environment and the application, and say it was set up in Soldeck, so the email makes sense to someone who has never opened Soldeck.
- **Only alerts Soldeck created.** Policies made elsewhere are not listed or adopted. An AI agent can see an environment's alerts without their addresses and cannot propose one.
- **One permission gates the form**, `monitoring.alertPolicies.create`, standing for the set an alert needs. The Cloud Monitoring API is turned on with the first alert.

## Consequences

- No fixed charge today. Google has announced a charge per alert condition from September 2027 at the earliest, with uptime alerts exempt; uptime checks are free up to a million runs a month in a project, which is about seven checks. The form says so, and the price table will need the charge when it starts.
- An uptime check on a domain can fire while the domain's certificate is still being issued.
- A policy edited or switched off in Google's console is set back by the next change to the environment, and the preview names it.
- Renaming an environment or application changes the text of its alerts on the next change.
- The database gets one migration (the allowed resource kinds gain `alert`), and the records copy goes from format 8 to 9.
- Not offered: alerts on secrets, buckets and topics, alerts on resources Soldeck did not create, quiet hours, escalation, and dashboards.
