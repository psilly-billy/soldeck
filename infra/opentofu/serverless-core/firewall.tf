# ---------------------------------------------------------------------------------------------------
# Firewall rules of a service's domains (packages/core/src/service-firewall.ts): one Cloud Armor
# security policy per service with a firewall, attached to its load balancer backend (main.tf). The
# rules see only requests that come through the load balancer; the run.app address skips them.
#
# Rules keep their order as priorities from 1000, two apart. A blocked request gets 403. A rate limit makes
# every rule that allows a `throttle` rule: allowed up to the limit per client address a minute, then
# 429 until the minute ends. Google's default rule cannot throttle, so when everything else is
# allowed a catch-all throttle rule just before it counts those requests too.
#
# Whether a rule throttles is part of its priority (odd: throttle, even: not). The provider updates a
# rule in place by priority, and Google refuses to turn a throttle rule into any other kind in place
# (or the other way): it then wants rate limit options removed in the same request, which the
# provider cannot send. With the kind in the priority such a rule is removed and a new one added.
# ---------------------------------------------------------------------------------------------------

locals {
  firewall_services = { for id, service in local.lb_services : id => service if service.firewall != null }
}

resource "google_compute_security_policy" "firewall" {
  for_each = local.firewall_services
  name     = "sdf-${substr(sha256("${var.organization_id}/${var.environment_id}/service/${each.key}"), 0, 26)}"
  # The service's name, so a preview made from the plan alone can name the policy.
  description = "${local.ownership_description}, service=${each.value.name}"
  type        = "CLOUD_ARMOR"

  dynamic "rule" {
    for_each = each.value.firewall.rules
    content {
      priority = 1000 + 2 * rule.key + (rule.value.action == "allow" && each.value.firewall.rate_limit != null ? 1 : 0)
      action   = rule.value.action == "block" ? "deny(403)" : each.value.firewall.rate_limit == null ? "allow" : "throttle"

      match {
        versioned_expr = rule.value.match == "ip" ? "SRC_IPS_V1" : null

        dynamic "config" {
          for_each = rule.value.match == "ip" ? [rule.value.ranges] : []
          content {
            src_ip_ranges = config.value
          }
        }

        # Google allows 5 parts in one expression: a country rule names at most 5 countries.
        dynamic "expr" {
          for_each = rule.value.match == "country" ? [rule.value.countries] : []
          content {
            expression = join(" || ", [for code in expr.value : "origin.region_code == '${code}'"])
          }
        }
      }

      dynamic "rate_limit_options" {
        for_each = rule.value.action == "allow" && each.value.firewall.rate_limit != null ? [each.value.firewall.rate_limit] : []
        content {
          conform_action = "allow"
          exceed_action  = "deny(429)"
          enforce_on_key = "IP"

          rate_limit_threshold {
            count        = rate_limit_options.value
            interval_sec = 60
          }
        }
      }
    }
  }

  dynamic "rule" {
    for_each = each.value.firewall.otherwise == "allow" && each.value.firewall.rate_limit != null ? [each.value.firewall.rate_limit] : []
    content {
      priority = 2147483646
      action   = "throttle"

      match {
        versioned_expr = "SRC_IPS_V1"
        config {
          src_ip_ranges = ["*"]
        }
      }

      rate_limit_options {
        conform_action = "allow"
        exceed_action  = "deny(429)"
        enforce_on_key = "IP"

        rate_limit_threshold {
          count        = rule.value
          interval_sec = 60
        }
      }
    }
  }

  # Google's default rule: what no other rule matches.
  rule {
    priority = 2147483647
    action   = each.value.firewall.otherwise == "block" ? "deny(403)" : "allow"

    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }

  lifecycle {
    # Removing the rules takes the policy off the backend and deletes it in one change. Google
    # refuses to delete a policy a backend still uses, and without this OpenTofu deletes it before
    # it updates the backend. The name never changes, so nothing is ever made twice.
    create_before_destroy = true
  }
}
