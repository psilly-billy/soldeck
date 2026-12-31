# Caching Is a Setting of a Public Service That Has Domains

**Status:** Accepted (2026-12-31).

A Public service with domains on the environment's load balancer can turn on caching (`ServiceSpec.cdn`): Google Cloud CDN keeps copies of its answers close to visitors and serves them without asking the service. This builds on [ADR 0023](0023-domains-on-an-environment-load-balancer.md), which left a CDN out, and sits next to firewall rules ([ADR 0031](0031-firewall-rules-are-a-setting-of-a-service-with-domains.md)) on the same backend.

## Decision

- **A setting of the service, not a new kind of resource.** Caching is two fields on the service's backend of the load balancer. It is saved, previewed, approved, applied, recorded and copied with the service, like its domains.
- **Two modes, named by what they cache.** "Files, and what the service marks" caches the usual static kinds and anything the service marks as cacheable; pages are not cached unless the service says so. "Only what the service marks" caches nothing without a `Cache-Control` header that allows it. Google's third mode, which caches every answer whatever the service says, is not offered: it serves one person's page to the next.
- **One number: how long a copy is kept** when the service does not say, from one minute to one day, one hour by default. It applies only to the first mode. The cache key stays Google's default.
- **Only a Public service.** Google answers a cached copy to anyone who asks, without the service or Google checking who they are. On a service that needs sign-in that would hand signed-in answers to people who never signed in, so caching is refused there, and a service with caching cannot be made to need sign-in without turning caching off in the same save.
- **Not together with firewall rules.** Google checks the kind of policy that firewall rules create only when the cache has no copy. A visitor the rules block would still be served cached files. Rather than explain that in a warning, Soldeck refuses the two on one service, in both directions. A person who needs both can put them on two services.
- **Only with a domain.** Caching lives on the load balancer; the `run.app` address is never cached. Removing the last domain asks for caching to be turned off in the same save.
- **A save that does not send the setting keeps it**, as with domains and firewall rules. An AI agent cannot propose caching.
- **Clearing the cache is an operation, not a change.** It alters nothing Soldeck stores, so it has no preview: a button on the service page asks Google to drop every cached copy for the service's domains, after a confirmation, and is recorded in the activity log. It needs `compute.urlMaps.invalidateCache`, which gates the button. Turning caching on needs nothing beyond what a domain already needs.
- **No fixed cost line.** Google charges caching by use only. The estimate says so in words and names what is charged.

## Consequences

- A change to a cached file shows to visitors only after its copy runs out or the cache is cleared. The form says so wherever caching is on.
- A service that marks a per-person answer as cacheable leaks it. Soldeck cannot see what the service sends; the form and the docs warn about it.
- Clearing is for everything of the service at once, and Google limits how often it may be asked.
- No cache rules per path, no signed addresses, no serving of old copies while the service is down, no choice of what makes two requests the same. Each would be a setting of something Soldeck gives no page to.
