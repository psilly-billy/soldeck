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

run "no_domains_no_load_balancer" {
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
      }
    }
  }

  assert {
    condition = (
      length(google_compute_global_address.lb) == 0 &&
      length(google_compute_region_network_endpoint_group.lb) == 0 &&
      length(google_compute_backend_service.lb) == 0 &&
      length(google_compute_managed_ssl_certificate.lb) == 0 &&
      length(google_compute_url_map.lb) == 0 &&
      length(google_compute_target_https_proxy.lb) == 0 &&
      length(google_compute_global_forwarding_rule.lb_https) == 0 &&
      length(google_compute_url_map.lb_redirect) == 0 &&
      length(google_compute_target_http_proxy.lb_redirect) == 0 &&
      length(google_compute_global_forwarding_rule.lb_http) == 0 &&
      length(google_dns_record_set.lb) == 0 &&
      output.load_balancer_address == null
    )
    error_message = "An environment without domains must not create any piece of a load balancer."
  }
}

run "domains_share_one_load_balancer" {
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
        domains       = ["www.example.com", "example.com"]
        dns_zone      = "example-zone"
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
      worker = {
        name          = "worker"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "private"
      }
    }
  }

  assert {
    condition = (
      length(google_compute_global_address.lb) == 1 &&
      google_compute_global_address.lb[0].address_type == "EXTERNAL" &&
      google_compute_global_address.lb[0].labels["managed-by"] == "soldeck" &&
      length(google_compute_url_map.lb) == 1 &&
      length(google_compute_target_https_proxy.lb) == 1 &&
      length(google_compute_global_forwarding_rule.lb_https) == 1 &&
      length(google_compute_global_forwarding_rule.lb_http) == 1
    )
    error_message = "All domains of an environment must share one address and one load balancer."
  }

  assert {
    condition = (
      toset(keys(google_compute_region_network_endpoint_group.lb)) == toset(["web", "api"]) &&
      toset(keys(google_compute_backend_service.lb)) == toset(["web", "api"]) &&
      google_compute_region_network_endpoint_group.lb["web"].network_endpoint_type == "SERVERLESS" &&
      google_compute_region_network_endpoint_group.lb["web"].region == var.region &&
      google_compute_region_network_endpoint_group.lb["web"].cloud_run[0].service == "web" &&
      google_compute_region_network_endpoint_group.lb["api"].cloud_run[0].service == "api" &&
      google_compute_backend_service.lb["web"].load_balancing_scheme == "EXTERNAL_MANAGED" &&
      google_compute_backend_service.lb["web"].name != google_compute_backend_service.lb["api"].name
    )
    error_message = "Each service with a domain gets its own endpoint group and backend, and a service without one gets none."
  }

  assert {
    condition = (
      toset(keys(google_compute_managed_ssl_certificate.lb)) == toset(["www.example.com", "example.com", "api.example.com"]) &&
      google_compute_managed_ssl_certificate.lb["example.com"].managed[0].domains == tolist(["example.com"]) &&
      length(google_compute_target_https_proxy.lb[0].ssl_certificates) == 3
    )
    error_message = "Each domain gets its own Google-managed certificate, and the HTTPS proxy uses all of them."
  }

  assert {
    condition = (
      google_compute_url_map.lb[0].default_url_redirect[0].host_redirect == "api.example.com" &&
      google_compute_url_map.lb[0].default_url_redirect[0].https_redirect &&
      length(google_compute_url_map.lb[0].host_rule) == 2 &&
      length(google_compute_url_map.lb[0].path_matcher) == 2 &&
      contains([for rule in google_compute_url_map.lb[0].host_rule : tolist(rule.hosts)], tolist(["example.com", "www.example.com"])) &&
      contains([for rule in google_compute_url_map.lb[0].host_rule : tolist(rule.hosts)], tolist(["api.example.com"]))
    )
    error_message = "Each service's domains are one host rule, and any other name is redirected to the first domain."
  }

  assert {
    condition = (
      google_compute_global_forwarding_rule.lb_https[0].port_range == "443" &&
      google_compute_global_forwarding_rule.lb_https[0].load_balancing_scheme == "EXTERNAL_MANAGED" &&
      google_compute_global_forwarding_rule.lb_http[0].port_range == "80" &&
      google_compute_url_map.lb_redirect[0].default_url_redirect[0].https_redirect &&
      !google_compute_url_map.lb_redirect[0].default_url_redirect[0].strip_query
    )
    error_message = "Port 443 serves the domains and port 80 only redirects to HTTPS."
  }

  assert {
    condition = (
      toset(keys(google_dns_record_set.lb)) == toset(["www.example.com", "example.com"]) &&
      google_dns_record_set.lb["example.com"].managed_zone == "example-zone" &&
      google_dns_record_set.lb["example.com"].name == "example.com." &&
      google_dns_record_set.lb["example.com"].type == "A" &&
      google_dns_record_set.lb["www.example.com"].name == "www.example.com."
    )
    error_message = "DNS records are created only for the domains of a service that names a zone."
  }
}

run "reject_domains_without_public_ingress" {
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
        ingress       = "private"
        domains       = ["example.com"]
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_one_domain_on_two_services" {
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
        domains       = ["example.com"]
      }
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "public"
        domains       = ["example.com"]
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_invalid_domain_and_zone_without_domain" {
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
        domains       = ["Example.com"]
      }
    }
  }

  expect_failures = [var.services]
}

run "domains_only_lets_only_the_load_balancer_in" {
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
        domains       = ["example.com"]
        domains_only  = true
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
      worker = {
        name          = "worker"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "private"
      }
    }
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["web"].ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" &&
      google_cloud_run_v2_service.services["api"].ingress == "INGRESS_TRAFFIC_ALL" &&
      google_cloud_run_v2_service.services["worker"].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY"
    )
    error_message = "Only a service that answers only on its domains takes internal and load balancer traffic; the others keep their ingress."
  }

  assert {
    condition     = toset(keys(google_compute_backend_service.lb)) == toset(["web", "api"])
    error_message = "A service that answers only on its domains is still served by the load balancer."
  }
}

run "reject_domains_only_without_a_domain" {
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
        domains_only  = true
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_domains_only_with_invokers" {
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
        domains       = ["example.com"]
        domains_only  = true
        invokers      = ["api"]
      }
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "public"
      }
    }
  }

  expect_failures = [var.services]
}

# Removing one of several domains, or every domain of one of two services, is one change: the HTTPS
# proxy and the URL map are updated in place, and the certificate, backend and endpoint group that go
# are made before they are deleted (create_before_destroy), so Google never sees them deleted while the
# proxy or the URL map still uses them. These runs apply both steps with the mock provider.
run "removal_setup_two_services_with_domains" {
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
        domains       = ["www.example.com", "example.com"]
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
      length(google_compute_managed_ssl_certificate.lb) == 3 &&
      toset(keys(google_compute_backend_service.lb)) == toset(["web", "api"])
    )
    error_message = "The starting point must have three certificates and two backends."
  }
}

run "removing_one_domain_keeps_the_others" {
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
        domains       = ["example.com"]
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
      toset(keys(google_compute_managed_ssl_certificate.lb)) == toset(["example.com", "api.example.com"]) &&
      length(google_compute_target_https_proxy.lb[0].ssl_certificates) == 2 &&
      toset(keys(google_compute_backend_service.lb)) == toset(["web", "api"])
    )
    error_message = "Removing one domain must delete only its certificate and keep the proxy with the others."
  }
}

run "removing_the_domains_of_one_service_keeps_the_other" {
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
      toset(keys(google_compute_backend_service.lb)) == toset(["api"]) &&
      toset(keys(google_compute_region_network_endpoint_group.lb)) == toset(["api"]) &&
      toset(keys(google_compute_managed_ssl_certificate.lb)) == toset(["api.example.com"]) &&
      length(google_compute_url_map.lb[0].path_matcher) == 1 &&
      google_compute_url_map.lb[0].default_url_redirect[0].host_redirect == "api.example.com"
    )
    error_message = "Removing one service's domains must delete only its backend, endpoint group and certificates."
  }
}
