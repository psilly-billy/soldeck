# Firewall Rules Are a Setting of a Service That Has Domains

**Status:** Accepted (2026-12-31).

A service with domains on the environment's load balancer can carry firewall rules (`ServiceSpec.firewall`): allow or block by address range or by country, a default for everything else, and a limit on requests per client address. Google Cloud Armor enforces them on the load balancer. This builds on [ADR 0023](0023-domains-on-an-environment-load-balancer.md), which left Cloud Armor out, and [ADR 0024](0024-a-service-may-answer-only-on-its-domains.md).

## Decision

- **A setting of the service, not a new kind of resource.** Like its domains, the rules are saved, previewed, approved, applied, recorded and copied with the service, and go when it goes. A security policy has no page and no name of its own in Soldeck.
- **One policy per service.** The load balancer has one backend per service with a domain, and a policy attaches to a backend. Two services can therefore have different rules, and changing one service never touches another's traffic. Google charges per policy, so each service with rules adds its own fixed charge; the estimate says so.
- **A short rule language.** A rule allows or blocks either up to 10 addresses or ranges, or up to 5 countries. Rules are tried in order and the first match decides; "everything else" is the policy's default. These are the limits of one Cloud Armor rule, so one rule in Soldeck is one rule in Google and the order shown is the order enforced. Blocking everything is refused: a default of block needs at least one allow rule.
- **The request limit counts what the rules let through.** It is one number, requests a minute per client address. Google's default rule cannot limit, so the module turns every allowing rule into one that limits and, when everything else is allowed, adds a last rule that does the same. A client over the limit gets 429 until the minute ends; a blocked request gets 403.
- **Only with a domain.** The rules live on the load balancer, which exists only for domains. A firewall on a service without one is refused, and removing the last domain asks for the rules to be removed in the same save.
- **The `run.app` address is not covered, and Soldeck says so.** A request to the service's own address does not pass through the load balancer. The rules protect the whole service only when it answers only on its domains (ADR 0024). Soldeck shows a warning wherever rules are set on a service that still answers on `run.app`, and does not force the two settings together: a person may want rules on the public name and an unrestricted address for callers inside the project.
- **A save that does not send the rules keeps them**, as with domains, so a deploy, a Blueprint or an AI agent can never open a service by leaving a field out. An AI agent cannot propose firewall rules.
- **One permission gates the section.** `compute.securityPolicies.create` stands for the set a policy needs. Without it the section is disabled with the usual sentence, except that stored rules can always be removed.
- **Standard Cloud Armor only.** No preset rule sets for attacks on web applications, no bot protection, no rules per path, no preview mode, no adaptive protection. Each is either a paid tier or a setting with consequences Soldeck could not explain in one line.

## Consequences

- A service with rules costs a fixed amount a month for its policy and each rule, plus a charge per million requests that the estimate does not count.
- Country rules depend on Google's view of where an address is, which is sometimes wrong, and a visitor behind a VPN counts as where the VPN is.
- The limit is per client address: many people behind one office address share it.
- A change to the rules takes effect within minutes of the change being applied, not at once.
- Rules made on the policy in Google's console are set back at Soldeck's next change, like any other outside change.
