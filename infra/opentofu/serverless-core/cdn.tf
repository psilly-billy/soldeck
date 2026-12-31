# ---------------------------------------------------------------------------------------------------
# Caching on a service's domains (packages/core/src/service-cdn.ts): Cloud CDN on the service's load
# balancer backend (main.tf). Only requests through the load balancer are cached; the run.app address
# never is. A stale copy is never served (`serve_while_stale = 0`): not while the service is down or
# slow to answer, and not while a copy is checked again. Error answers are not cached either
# (`negative_caching = false`), so a moment the service failed is not kept. Both are set in each
# mode, so Google's defaults for them never apply. Request coalescing keeps Google's default. The
# cache key is written out as Google's default (host, protocol and query string) because the
# provider wants a cdn_policy to hold a cache key policy or a signed URL lifetime, and Soldeck makes
# no signed URLs.
#
# CACHE_ALL_STATIC: static files and what the service marks cacheable. `default_ttl` is the person's
# lifetime, for an answer that says nothing about how long to keep it; browsers are told the same
# (`client_ttl`), and a copy is never kept longer than a day (`max_ttl`), whatever the service says.
# Google needs default_ttl and client_ttl at most max_ttl, which the 1 day limit of the lifetime keeps.
#
# USE_ORIGIN_HEADERS: only what the service marks, for as long as it says. Google refuses a default
# TTL in this mode. The TTLs are Optional and Computed in the provider, so leaving them out would keep
# the CACHE_ALL_STATIC values in the plan and send them again on a switch between the modes: they are
# set to 0, which is what the provider reads back when Google gives none, so the switch is one in-place
# update and the next plan shows no change.
#
# Turning caching off sets enable_cdn to false and drops the block. `cdn_policy` is Computed too, so
# the backend keeps the last policy as Google has it, unused while caching is off; nothing is sent
# empty, and turning caching on again sets every value above.
# ---------------------------------------------------------------------------------------------------

locals {
  # Per service with domains: one cdn_policy when it has caching, none otherwise.
  cdn_policies = {
    for id, service in local.lb_services : id => service.cdn == null ? [] : [
      service.cdn.cache_mode == "CACHE_ALL_STATIC"
      ? { cache_mode = "CACHE_ALL_STATIC", default_ttl = service.cdn.default_ttl, client_ttl = service.cdn.default_ttl, max_ttl = 86400 }
      : { cache_mode = "USE_ORIGIN_HEADERS", default_ttl = 0, client_ttl = 0, max_ttl = 0 }
    ]
  }
}
