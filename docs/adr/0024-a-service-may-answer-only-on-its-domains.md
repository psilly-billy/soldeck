# A Service May Answer Only on Its Domains

**Status:** Accepted (2026-12-29).
Later changed by [ADR 0029](0029-callers-reach-an-internal-service-through-the-private-network.md), [ADR 0031](0031-firewall-rules-are-a-setting-of-a-service-with-domains.md) and [ADR 0032](0032-caching-is-a-setting-of-a-public-service-with-domains.md).

A service with domains on the environment's load balancer ([ADR 0023](0023-domains-on-an-environment-load-balancer.md)) can be set to answer only through them (`ServiceSpec.domainsOnly`). Its `run.app` address then refuses requests from the internet.

ADR 0023 left the `run.app` address open: the load balancer was another way in, not the only one. Anything put in front of the domains later (a firewall rule, a CDN) could be walked around through that address, and a person who gives out a domain usually means it to be the only address.

## Decision

- **A tick on the domains, not a fourth reach.** The reach of a service stays Internal, Authenticated or Public, and `ingress` in the spec stays `public` or `private`. `domainsOnly` only chooses which Cloud Run ingress a `public` service gets: internal and load balancer traffic instead of all traffic. Who may call the service is unchanged: an Authenticated service still asks for an identity token on its domain.
- **It needs a domain.** Without one the service would answer nowhere from the internet, which is what Internal is for. Removing the last domain turns it off.
- **It excludes services that may call it.** A caller is given the `run.app` address, and a call from another Cloud Run service does not count as internal traffic unless it goes through a private network, which Soldeck does not set up for callers. The save is refused with the reason, in both directions.
- **It excludes a service told its own address.** A Blueprint's service that gets its `run.app` address in a variable (n8n, for webhooks) hands that address to the outside world. The save is refused.
- **Kept with the domains.** A save that does not send the domains keeps this setting with them; a save that sends them takes it from the same request. An AI agent cannot propose it.
- **Soldeck does not call a closed address.** The staged revision check reads the service's ingress first and reports that it cannot test from this computer, for an Internal service too, where it used to call and report the refusal.
- **Not a change made outside Soldeck.** The comparison of a service with what Google reports expects the load balancer ingress when the setting is on.

## Consequences

- A staged revision of such a service cannot be tested by Soldeck before it takes traffic, and its tagged revision addresses do not answer from the internet either.
- `gcloud run services proxy` and other tools that call the `run.app` address from a person's computer stop working for the service.
- Google's own callers in the same project (Pub/Sub, Cloud Scheduler, Cloud Tasks, Eventarc, Workflows) still reach the `run.app` address, as Cloud Run counts them as internal.
- The records copy gains a field, so its format goes from 4 to 5.
- Turning the setting on or off is one in-place change of the service; the load balancer is not touched.
