mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      email  = "mock-sa@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:mock-sa@example-project.iam.gserviceaccount.com"
    }
  }

  mock_resource "google_compute_network" {
    defaults = {
      id = "projects/example-project/global/networks/mock-private-vpc"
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

run "internal_service_with_a_caller_and_no_database" {
  command = plan

  variables {
    services = {
      web = { name = "shop-web", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
      api = {
        name     = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        invokers = ["shop-web"]
      }
      other = { name = "other", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 1 &&
      length(google_compute_subnetwork.private) == 1 &&
      google_compute_subnetwork.private[0].private_ip_google_access == true &&
      google_compute_subnetwork.private[0].ip_cidr_range == "10.8.0.0/24"
    )
    error_message = "A caller of an Internal service needs the private network and its subnet, with Private Google Access, also without a database."
  }

  assert {
    condition = (
      length(google_compute_global_address.private_services) == 0 &&
      length(google_service_networking_connection.private_services) == 0
    )
    error_message = "Without a database the network gets no private services access peering."
  }

  assert {
    condition = (
      length(google_dns_managed_zone.run_app) == 1 &&
      google_dns_managed_zone.run_app[0].dns_name == "run.app." &&
      google_dns_managed_zone.run_app[0].visibility == "private" &&
      [for network in google_dns_managed_zone.run_app[0].private_visibility_config[0].networks : network.network_url] == ["projects/example-project/global/networks/mock-private-vpc"] &&
      google_dns_managed_zone.run_app[0].labels["managed-by"] == "soldeck" &&
      google_dns_managed_zone.run_app[0].labels["soldeck-env"] == var.environment_id
    )
    error_message = "The environment gets one private run.app zone, visible only on its own network, with the ownership labels."
  }

  assert {
    condition = (
      google_dns_record_set.run_app[0].name == "run.app." &&
      google_dns_record_set.run_app[0].type == "A" &&
      toset(google_dns_record_set.run_app[0].rrdatas) == toset(["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]) &&
      google_dns_record_set.run_app_wildcard[0].name == "*.run.app." &&
      google_dns_record_set.run_app_wildcard[0].type == "CNAME" &&
      toset(google_dns_record_set.run_app_wildcard[0].rrdatas) == toset(["run.app."])
    )
    error_message = "run.app and every name under it resolve to the private.googleapis.com addresses."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["web"].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY" &&
      google_cloud_run_v2_service.services["web"].template[0].vpc_access[0].network_interfaces[0].subnetwork == google_compute_subnetwork.private[0].name &&
      length(google_cloud_run_v2_service.services["api"].template[0].vpc_access) == 0 &&
      length(google_cloud_run_v2_service.services["other"].template[0].vpc_access) == 0
    )
    error_message = "Only the caller is attached to the network, with private-ranges-only egress; the Internal service and the others are not."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["api"].ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY" &&
      toset(keys(google_cloud_run_v2_service_iam_member.service_invoker)) == toset(["api/service/web"]) &&
      google_cloud_run_v2_service_iam_member.service_invoker["api/service/web"].role == "roles/run.invoker" &&
      length(google_cloud_run_v2_service_iam_member.public_invoker) == 0
    )
    error_message = "The Internal service stays internal, the caller gets the invoker role on it, and allUsers gets nothing."
  }

  assert {
    condition = (
      [for e in google_cloud_run_v2_service.services["web"].template[0].containers[0].env : { name = e.name, value = e.value }] == [
        { name = "SOLDECK_SERVICE_URL_SHOP_API", value = "https://shop-api-123456789012.us-central1.run.app" },
      ]
    )
    error_message = "The caller gets the Internal service's ordinary run.app address."
  }
}

run "internal_service_with_a_caller_and_a_database" {
  command = plan

  variables {
    services = {
      web = { name = "shop-web", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
      api = {
        name     = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        invokers = ["shop-web"]
      }
    }
    databases = {
      main = {
        name = "shop-db", database_version = "POSTGRES_16", tier = "micro", storage_gb = 10, bound_workloads = ["shop-api"]
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 1 &&
      length(google_compute_subnetwork.private) == 1 &&
      google_compute_subnetwork.private[0].private_ip_google_access == true &&
      length(google_service_networking_connection.private_services) == 1 &&
      length(google_dns_managed_zone.run_app) == 1
    )
    error_message = "The database and the calls share one network and subnet; the zone is added beside the peering."
  }

  assert {
    condition = (
      length(google_cloud_run_v2_service.services["web"].template[0].vpc_access) == 1 &&
      length(google_cloud_run_v2_service.services["api"].template[0].vpc_access) == 1 &&
      google_cloud_run_v2_service.services["api"].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
    )
    error_message = "The caller is attached for the call, and the Internal service only because its database needs it."
  }

  assert {
    condition     = length(google_cloud_run_v2_service_iam_member.public_invoker) == 0
    error_message = "Internal with callers never grants allUsers."
  }
}

run "public_service_with_callers_makes_no_network" {
  command = plan

  variables {
    services = {
      web = { name = "shop-web", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
      api = {
        name     = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public"
        invokers = ["shop-web"]
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 0 &&
      length(google_compute_subnetwork.private) == 0 &&
      length(google_dns_managed_zone.run_app) == 0 &&
      length(google_dns_record_set.run_app) == 0 &&
      length(google_dns_record_set.run_app_wildcard) == 0 &&
      length(google_cloud_run_v2_service.services["web"].template[0].vpc_access) == 0 &&
      toset(keys(google_cloud_run_v2_service_iam_member.service_invoker)) == toset(["api/service/web"])
    )
    error_message = "A caller of an Authenticated or Public service still calls it over the internet: no network, no zone."
  }
}

run "internal_service_whose_callers_are_not_services_makes_no_zone" {
  command = plan

  variables {
    services = {
      api = {
        name     = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        invokers = ["deleted-service"]
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 0 &&
      length(google_dns_managed_zone.run_app) == 0 &&
      length(google_cloud_run_v2_service_iam_member.service_invoker) == 0
    )
    error_message = "A caller name with no service in the environment grants nothing and makes nothing."
  }
}

run "database_only_environment_plans_as_before" {
  command = plan

  variables {
    services = {
      api = { name = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private" }
    }
    databases = {
      main = {
        name = "shop-db", database_version = "POSTGRES_16", tier = "micro", storage_gb = 10, bound_workloads = ["shop-api"]
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 1 &&
      google_compute_subnetwork.private[0].private_ip_google_access == true &&
      length(google_compute_global_address.private_services) == 1 &&
      length(google_service_networking_connection.private_services) == 1 &&
      length(google_dns_managed_zone.run_app) == 0 &&
      length(google_dns_record_set.run_app) == 0 &&
      length(google_dns_record_set.run_app_wildcard) == 0
    )
    error_message = "An environment with a database and no calls to an Internal service keeps its network as before (Private Google Access was already on) and gets no zone."
  }
}

# The change that removes the last caller: the worker passes keep_private_network because the stored
# state has the network. The zone, records and grant go and the caller is detached; the network and
# subnet stay, since Cloud Run holds the detached caller's address in the subnet for an hour or two.
run "last_caller_removed_keeps_network_and_subnet_removes_zone_records_grant_detaches_caller" {
  command = plan

  variables {
    keep_private_network = true
    services = {
      web = { name = "shop-web", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
      api = { name = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private" }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 1 &&
      length(google_compute_subnetwork.private) == 1 &&
      google_compute_subnetwork.private[0].private_ip_google_access == true
    )
    error_message = "The network and subnet the environment already has stay when the last caller goes."
  }

  assert {
    condition = (
      length(google_dns_managed_zone.run_app) == 0 &&
      length(google_dns_record_set.run_app) == 0 &&
      length(google_dns_record_set.run_app_wildcard) == 0 &&
      length(google_cloud_run_v2_service_iam_member.service_invoker) == 0
    )
    error_message = "The private run.app zone, its records and the invoker grant go with the last caller."
  }

  assert {
    condition = (
      length(google_cloud_run_v2_service.services["web"].template[0].vpc_access) == 0 &&
      length(google_cloud_run_v2_service.services["api"].template[0].vpc_access) == 0
    )
    error_message = "The former caller is detached from the network; a kept network attaches nothing."
  }

  assert {
    condition = (
      length(google_compute_global_address.private_services) == 0 &&
      length(google_service_networking_connection.private_services) == 0
    )
    error_message = "A kept network gets no private services access peering of its own."
  }
}

# Removing the last database while workloads were attached: the peering and its range go, the
# network and subnet stay for the same reason.
run "last_database_removed_keeps_network_and_subnet" {
  command = plan

  variables {
    keep_private_network = true
    services = {
      api = { name = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private" }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 1 &&
      length(google_compute_subnetwork.private) == 1 &&
      length(google_compute_global_address.private_services) == 0 &&
      length(google_service_networking_connection.private_services) == 0 &&
      length(google_cloud_run_v2_service.services["api"].template[0].vpc_access) == 0
    )
    error_message = "Without a database the peering and its range go, the network and subnet stay and the workload is detached."
  }
}

run "environment_without_a_network_gets_none" {
  command = plan

  variables {
    services = {
      api = { name = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private" }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 0 &&
      length(google_compute_subnetwork.private) == 0 &&
      length(google_dns_managed_zone.run_app) == 0
    )
    error_message = "keep_private_network defaults to false, so an environment that never had the network gets none."
  }
}
