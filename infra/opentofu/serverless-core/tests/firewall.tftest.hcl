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

run "no_firewall_makes_nothing" {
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
      }
    }
  }

  assert {
    condition     = length(google_compute_security_policy.firewall) == 0 && google_compute_backend_service.lb["web"].security_policy == null
    error_message = "A service without firewall rules must get no Cloud Armor policy, and its backend none attached."
  }
}

run "address_rule_blocks_with_403" {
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
        firewall = {
          rules     = [{ action = "block", match = "ip", ranges = ["198.51.100.0/24", "2001:db8::/32"] }]
          otherwise = "allow"
        }
      }
    }
  }

  assert {
    condition = (
      keys(google_compute_security_policy.firewall) == ["web"] &&
      google_compute_security_policy.firewall["web"].type == "CLOUD_ARMOR" &&
      startswith(google_compute_security_policy.firewall["web"].name, "sdf-") &&
      endswith(google_compute_security_policy.firewall["web"].description, ", service=web") &&
      length(google_compute_security_policy.firewall["web"].rule) == 2
    )
    error_message = "One address rule must make one policy with that rule and the default rule, named by the service."
  }

  assert {
    condition = alltrue([
      for rule in google_compute_security_policy.firewall["web"].rule : rule.priority != 1000 || (
        rule.action == "deny(403)" &&
        rule.match[0].versioned_expr == "SRC_IPS_V1" &&
        toset(rule.match[0].config[0].src_ip_ranges) == toset(["198.51.100.0/24", "2001:db8::/32"]) &&
        length(rule.rate_limit_options) == 0
      )
    ])
    error_message = "A blocking address rule must deny with 403 the ranges it lists."
  }

  assert {
    condition = alltrue([
      for rule in google_compute_security_policy.firewall["web"].rule : rule.priority != 2147483647 || (
        rule.action == "allow" && toset(rule.match[0].config[0].src_ip_ranges) == toset(["*"])
      )
    ])
    error_message = "Everything else allowed must be the default rule's action."
  }
}

run "country_rule_and_default_block" {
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
        firewall = {
          rules = [
            { action = "allow", match = "country", countries = ["DE", "RO"] },
            { action = "block", match = "ip", ranges = ["203.0.113.7"] },
          ]
          otherwise = "block"
        }
      }
    }
  }

  assert {
    condition = alltrue([
      for rule in google_compute_security_policy.firewall["web"].rule : (
        rule.priority == 1000 ? rule.action == "allow" && rule.match[0].expr[0].expression == "origin.region_code == 'DE' || origin.region_code == 'RO'" && length(rule.match[0].config) == 0
        : rule.priority == 1002 ? rule.action == "deny(403)" && toset(rule.match[0].config[0].src_ip_ranges) == toset(["203.0.113.7"])
        : rule.priority == 2147483647 && rule.action == "deny(403)"
      )
    ]) && length(google_compute_security_policy.firewall["web"].rule) == 3
    error_message = "Rules must keep their order, a country rule must match the region codes, and everything else blocked must be the default rule."
  }

  assert {
    condition     = toset([for rule in google_compute_security_policy.firewall["web"].rule : rule.priority]) == toset([1000, 1002, 2147483647])
    error_message = "Rules that do not throttle must get even priorities two apart, in their order."
  }
}

run "rate_limit_throttles_what_is_allowed" {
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
        firewall = {
          rules = [
            { action = "allow", match = "ip", ranges = ["198.51.100.0/24"] },
            { action = "block", match = "country", countries = ["RU"] },
          ]
          otherwise  = "allow"
          rate_limit = 600
        }
      }
    }
  }

  assert {
    condition = length(google_compute_security_policy.firewall["web"].rule) == 4 && alltrue([
      for rule in google_compute_security_policy.firewall["web"].rule : (
        contains([1001, 2147483646], rule.priority) ? (
          rule.action == "throttle" &&
          rule.rate_limit_options[0].conform_action == "allow" &&
          rule.rate_limit_options[0].exceed_action == "deny(429)" &&
          rule.rate_limit_options[0].enforce_on_key == "IP" &&
          rule.rate_limit_options[0].rate_limit_threshold[0].count == 600 &&
          rule.rate_limit_options[0].rate_limit_threshold[0].interval_sec == 60
        )
        : rule.priority == 1002 ? rule.action == "deny(403)" && length(rule.rate_limit_options) == 0
        : rule.priority == 2147483647 && rule.action == "allow"
      )
    ])
    error_message = "A rate limit must make every allowing rule, and a catch-all before the default rule, throttle at the limit per address a minute."
  }

  # Google refuses to turn a throttle rule into another kind in place: the kind is part of the priority,
  # so the first rule (throttle) is odd and the second (block) even, still in their order.
  assert {
    condition     = toset([for rule in google_compute_security_policy.firewall["web"].rule : rule.priority]) == toset([1001, 1002, 2147483646, 2147483647])
    error_message = "A throttle rule must get an odd priority and any other rule an even one, in their order."
  }
}

run "rate_limit_with_default_block_has_no_catch_all" {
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
        firewall = {
          rules      = [{ action = "allow", match = "country", countries = ["RO"] }]
          otherwise  = "block"
          rate_limit = 100
        }
      }
    }
  }

  assert {
    condition = length(google_compute_security_policy.firewall["web"].rule) == 2 && alltrue([
      for rule in google_compute_security_policy.firewall["web"].rule : rule.priority == 1001 ? rule.action == "throttle" : rule.action == "deny(403)"
    ])
    error_message = "With everything else blocked there is nothing left to count: no catch-all rule."
  }
}

run "policy_attached_to_its_own_backend" {
  command = apply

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
        firewall = {
          rules     = []
          otherwise = "allow"
          # A rate limit alone is a firewall.
          rate_limit = 60
        }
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
      }
    }
  }

  assert {
    condition = (
      keys(google_compute_security_policy.firewall) == ["web"] &&
      google_compute_backend_service.lb["web"].security_policy == google_compute_security_policy.firewall["web"].self_link &&
      google_compute_backend_service.lb["api"].security_policy == null
    )
    error_message = "The policy must be attached to its own service's backend only."
  }
}

run "reject_firewall_without_domain" {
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
        firewall = {
          rules     = [{ action = "block", match = "ip", ranges = ["198.51.100.0/24"] }]
          otherwise = "allow"
        }
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_blocking_everyone" {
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
        firewall = {
          rules     = [{ action = "block", match = "ip", ranges = ["198.51.100.0/24"] }]
          otherwise = "block"
        }
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_bad_rules" {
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
        firewall = {
          rules = [
            { action = "block", match = "country", countries = ["RO", "DE", "FR", "IT", "ES", "PT"] },
            { action = "block", match = "ip", ranges = ["not-an-address"] },
          ]
          otherwise  = "allow"
          rate_limit = 5
        }
      }
    }
  }

  expect_failures = [var.services]
}
