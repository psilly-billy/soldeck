# A Pub/Sub Topic Is a Resource That Names Who Publishes and Who Receives

**Status:** Accepted (2026-12-29).

An environment can hold Pub/Sub topics as a sixth kind of resource (`TopicSpec`), next to services, jobs, databases, secrets and buckets. A topic's settings are three lists of the environment's own services and jobs: who may publish, which services get each message, and who fetches messages themselves. It goes through the usual preview and approval ([ADR 0009](0009-nothing-changes-before-approval.md)).

## Decision

- **Subscriptions are settings of the topic, not resources of their own.** A person thinks "this service gets these messages", not "a subscription object". Each push target and each puller gets one subscription, created and deleted with the entry in the list, with a name known before it exists.
- **The lists live on the topic, not on the service.** A service's form does not grow a field per kind of resource it talks to. The service's page shows the variables it gets, and the topic's page is where they change. This is the reverse of **Services that may call it**, which lives on the called service, because there the called service is what opens up.
- **Grants are as narrow as Pub/Sub allows.** A publisher gets the publisher role on that topic only; a puller gets the subscriber role on its own subscription only. Nothing is granted on the project.
- **Pushes sign in as one delivery account per environment.** It exists only while a topic pushes, and may call only the services topics push to. One account per push target would be narrower still, but a service only ever learns "Pub/Sub delivered this", and Google limits service accounts per project. Pub/Sub's own service agent gets permission to sign in as that account, which projects created before April 2021 need and newer ones already have.
- **A push target may have any reach.** Cloud Run counts Pub/Sub in the same project as internal traffic, so a push reaches an Internal service and one that answers only on its domains ([ADR 0024](0024-a-service-may-answer-only-on-its-domains.md)). The delivery account is not one of the **Services that may call it**, so that exclusion does not apply.
- **Workloads learn paths through variables Soldeck owns.** A publisher gets `SOLDECK_TOPIC_<NAME>`, a puller `SOLDECK_SUBSCRIPTION_<NAME>`, set by the same change that saves the topic. A plain variable may not take one of these names, and a value changed outside Soldeck is set back.
- **Delivery settings are fixed.** 60 seconds to acknowledge, 7 days kept, never expiring, retry from 10 seconds to 10 minutes, no dead-letter topic. Each would be a field most people never need, and a wrong value loses messages quietly. They can become settings when someone needs one.
- **Only names of the same environment.** A list entry must be a service or job Soldeck created there. Deleting a workload takes its name off every topic, so the next change removes its grant and subscription.
- **Only topics Soldeck created.** Topics made elsewhere are not listed, adopted or scanned for cost, and an AI agent cannot propose one.
- **One permission gates the form**, `pubsub.topics.create`, standing for the set a topic needs.

## Consequences

- A topic whose name is taken by a topic made outside Soldeck fails when the change is applied, not when it is saved.
- A message nobody acknowledges is retried for 7 days and then dropped; there is nowhere to look at it afterwards.
- Changing a topic's lists changes variables on the named services and jobs, so the same change rolls out a new revision of each.
- Queues (Cloud Tasks) are a different product and are not part of this.
- The database gets one migration (the allowed resource kinds gain `topic`), and the records copy goes from format 5 to 6.
