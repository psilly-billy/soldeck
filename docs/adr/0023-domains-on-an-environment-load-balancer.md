# A Domain Is a Setting of a Service, Served by One Load Balancer per Environment

**Status:** Accepted (2026-12-28).
Later changed by [ADR 0024](0024-a-service-may-answer-only-on-its-domains.md), [ADR 0031](0031-firewall-rules-are-a-setting-of-a-service-with-domains.md) and [ADR 0032](0032-caching-is-a-setting-of-a-public-service-with-domains.md).

A service Soldeck created can list its own domains in its settings (`ServiceSpec.domains`). Any domain in an environment makes the environment's change create one global external Application Load Balancer there, shared by every domain of the environment, with a Google-managed certificate per domain (builds on [ADR 0009](0009-nothing-changes-before-approval.md)).

Before this decision the only custom domain was Cloud Run's direct domain mapping: a preview feature Google offers in 10 regions, created at once from the service page, outside the previewed change. Elsewhere Soldeck pointed at the Google Cloud console.

## Decision

- **A setting, not a new kind of resource.** The domains are part of the service's spec, so they are saved, previewed, approved, applied, recorded and copied like every other setting, and removed with the service. A load balancer has no page, no name and no settings of its own in Soldeck.
- **One load balancer per environment.** OpenTofu state is per environment, and Google charges a project's first 5 forwarding rules together, so sharing costs nothing more and keeps one address per environment. The module creates it when any service has a domain and deletes it with the last one: an address, an endpoint group and a backend per service with a domain, a certificate and a host rule per domain, an HTTPS proxy on port 443, and a second URL map and proxy on port 80 that only redirect to HTTPS.
- **One certificate per domain.** Adding or removing a domain never makes Google issue the others again. Google allows 15 certificates on one HTTPS proxy, so an environment serves at most 15 domains, and a service at most 5.
- **A name that is no domain is redirected**, to the environment's first domain in alphabetical order. No service answers for a name it was not given.
- **The service must be Authenticated or Public.** The load balancer reaches Cloud Run from Google's front end, which an Internal service refuses. Soldeck does not narrow the service to load balancer traffic: the `run.app` address keeps working, and an Authenticated service still asks for an identity token on the domain. Narrowing it would be a third reach setting, with its own consequences for callers and health checks, and is left for later.
- **A domain belongs to one service of a project**, checked when a domain is added: its DNS can point at one address only.
- **A save that does not send the domains keeps them.** Only the service form sends them. A deploy, a Blueprint's setup or an AI agent's proposal can therefore never take a service off its load balancer by leaving a field out. An AI agent cannot propose a domain.
- **DNS is optional and only in Cloud DNS.** Naming a managed zone of the project makes the change create each domain's A record. Soldeck does not ask Google about the zone before the change runs. Without a zone the service page shows the address, and the person creates the records where the DNS is hosted.
- **Ownership of a domain is not checked.** Google issues a certificate only once the domain's DNS points at the load balancer, which only the domain's owner can arrange.
- **What Google has now is read, not stored.** The service page reads the address and each certificate's status from the Compute Engine API as the signed-in account, by the names the module gives them, and only for domains a finished change created.
- **One permission gates the field.** `compute.globalForwardingRules.create` stands for the set a load balancer needs. Without it the field is disabled with the usual sentence, except on a service that has domains, so one can always be removed.
- **The cost is counted once.** The estimate adds the forwarding rules' charge to the first service with a domain and leaves it out of the others.
- **Direct domain mapping stays**, unchanged, for people who use it.

## Consequences

- A domain costs about $18 a month for the project from the first one, which a direct domain mapping does not. The form, the preview and the docs say so before anything is created.
- Removing the last domain of an environment releases its address. A domain added later gets another one, and DNS records the person created must be changed.
- A project with more than 2 environments that have domains goes past the first 5 forwarding rules; each further rule costs about $7 a month more than the estimate says.
- A Cloud DNS zone that does not exist, or does not hold the domain, fails the change when it is applied, after the load balancer is made. Saving again with the right zone, or none, finishes it.
- No CDN, Cloud Armor, path rules, wildcard domains, own certificates or IPv6. Each would be a setting of something Soldeck gives no page to.
