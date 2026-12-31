# Caching on a service's domains (cdn.tf, packages/core/src/service-cdn.ts): Cloud CDN on the
# service's load balancer backend, and nothing at all for a service without it.

mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      email  = "mock-sa@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:mock-sa@example-project.iam.gserviceaccount.com"
    }
  }

  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
}

variables {
  project_id      = "example-project"
  region          = "us-central1"
  organization_id = "example-org"
  environment_id  = "example-env"
}

run "no_cdn_leaves_caching_off" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
      }
    }
  }

  assert {
    condition     = google_compute_backend_service.lb["web"].enable_cdn == false && length(local.cdn_policies["web"]) == 0
    error_message = "A service without caching must keep Cloud CDN off and set no cache policy, as before."
  }
}

run "static_with_default_lifetime" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "CACHE_ALL_STATIC", default_ttl = 3600 }
      }
    }
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].enable_cdn == true &&
      length(google_compute_backend_service.lb["web"].cdn_policy) == 1 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].cache_mode == "CACHE_ALL_STATIC" &&
      google_compute_backend_service.lb["web"].cdn_policy[0].default_ttl == 3600 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].client_ttl == 3600 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].max_ttl == 86400
    )
    error_message = "Files and what the service marks must cache static content for the lifetime, tell browsers the same, and keep a copy at most a day."
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].cdn_policy[0].cache_key_policy[0].include_host == true &&
      google_compute_backend_service.lb["web"].cdn_policy[0].cache_key_policy[0].include_protocol == true &&
      google_compute_backend_service.lb["web"].cdn_policy[0].cache_key_policy[0].include_query_string == true &&
      length(google_compute_backend_service.lb["web"].cdn_policy[0].negative_caching_policy) == 0
    )
    error_message = "The cache key must be Google's default (host, protocol, query string), with no error lifetimes of its own."
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].cdn_policy[0].serve_while_stale == 0 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].negative_caching == false
    )
    error_message = "A stale copy must never be served (also not while the service is down), and error answers must not be cached."
  }
}

run "static_with_own_lifetime" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "CACHE_ALL_STATIC", default_ttl = 600 }
      }
    }
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].cdn_policy[0].default_ttl == 600 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].client_ttl == 600 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].max_ttl == 86400
    )
    error_message = "The person's lifetime must be the default and browser lifetime, under the one day limit."
  }
}

run "marked_uses_the_service_headers" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "USE_ORIGIN_HEADERS" }
      }
    }
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].enable_cdn == true &&
      google_compute_backend_service.lb["web"].cdn_policy[0].cache_mode == "USE_ORIGIN_HEADERS" &&
      google_compute_backend_service.lb["web"].cdn_policy[0].default_ttl == 0 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].client_ttl == 0 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].max_ttl == 0
    )
    error_message = "Only what the service marks must use its headers, with every lifetime 0 so none of the static mode's is sent again."
  }

  assert {
    condition = (
      google_compute_backend_service.lb["web"].cdn_policy[0].serve_while_stale == 0 &&
      google_compute_backend_service.lb["web"].cdn_policy[0].negative_caching == false
    )
    error_message = "Also with the service's own headers, a stale copy must never be served and error answers must not be cached."
  }
}

run "firewall_on_another_service_is_unchanged" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "CACHE_ALL_STATIC", default_ttl = 3600 }
      }
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "public"
        domains       = ["api.example.com"]
        firewall = {
          rules     = [{ action = "block", match = "ip", ranges = ["198.51.100.0/24"] }]
          otherwise = "allow"
        }
      }
    }
  }

  assert {
    condition = (
      google_compute_backend_service.lb["api"].enable_cdn == false && length(local.cdn_policies["api"]) == 0 &&
      keys(google_compute_security_policy.firewall) == ["api"] &&
      google_compute_backend_service.lb["web"].enable_cdn == true && google_compute_backend_service.lb["web"].security_policy == null
    )
    error_message = "Caching on one service must leave another service's firewall as it is, and add none to its own backend."
  }
}

run "refuses_caching_on_a_service_that_needs_sign_in" {
  command = plan

  variables {
    services = {
      web = {
        name          = "web"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "public"
        domains       = ["www.example.com"]
        cdn           = { cache_mode = "USE_ORIGIN_HEADERS" }
      }
    }
  }

  expect_failures = [var.services]
}

run "refuses_caching_with_firewall_rules" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "USE_ORIGIN_HEADERS" }
        firewall = {
          rules     = [{ action = "block", match = "ip", ranges = ["198.51.100.0/24"] }]
          otherwise = "allow"
        }
      }
    }
  }

  expect_failures = [var.services]
}

run "refuses_a_lifetime_for_marked" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "USE_ORIGIN_HEADERS", default_ttl = 600 }
      }
    }
  }

  expect_failures = [var.services]
}

run "refuses_a_lifetime_over_a_day" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        domains               = ["www.example.com"]
        cdn                   = { cache_mode = "CACHE_ALL_STATIC", default_ttl = 86401 }
      }
    }
  }

  expect_failures = [var.services]
}

run "refuses_caching_without_a_domain" {
  command = plan

  variables {
    services = {
      web = {
        name                  = "web"
        port                  = 8080
        cpu                   = "1"
        memory                = "512Mi"
        min_instances         = 0
        max_instances         = 3
        ingress               = "public"
        allow_unauthenticated = true
        cdn                   = { cache_mode = "CACHE_ALL_STATIC", default_ttl = 3600 }
      }
    }
  }

  expect_failures = [var.services]
}
