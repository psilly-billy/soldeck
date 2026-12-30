# Alerts: one Cloud Monitoring policy per alert, an uptime check for an uptime alert, and one email
# channel per address of the environment's alerts. Each condition watches exactly its own resource.

mock_provider "google" {
  mock_resource "google_monitoring_uptime_check_config" {
    defaults = {
      uptime_check_id = "check-123"
    }
  }

  mock_resource "google_compute_network" {
    defaults = {
      id = "projects/example-project/global/networks/mock-private-vpc"
    }
  }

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
  services = {
    s-web = {
      name                  = "web"
      port                  = 8080
      cpu                   = "1"
      memory                = "512Mi"
      min_instances         = 0
      max_instances         = 3
      ingress               = "public"
      allow_unauthenticated = true
    }
    s-api = {
      name          = "api"
      port          = 8080
      cpu           = "1"
      memory        = "512Mi"
      min_instances = 0
      max_instances = 3
      ingress       = "public"
    }
    s-site = {
      name                  = "site"
      port                  = 8080
      cpu                   = "1"
      memory                = "512Mi"
      min_instances         = 0
      max_instances         = 3
      ingress               = "public"
      allow_unauthenticated = true
      domains               = ["www.example.com", "example.com"]
      domains_only          = true
    }
    s-worker = {
      name          = "worker"
      port          = 8080
      cpu           = "1"
      memory        = "512Mi"
      min_instances = 0
      max_instances = 3
      ingress       = "private"
    }
  }
  jobs = {
    j-nightly = {
      name    = "nightly"
      cpu     = "1"
      memory  = "512Mi"
      command = []
      args    = []
    }
  }
  databases = {
    d-pg = {
      name             = "orders-db"
      database_version = "POSTGRES_16"
      tier             = "small"
      storage_gb       = 10
      bound_workloads  = []
    }
    d-my = {
      name             = "shop-db"
      database_version = "MYSQL_8_4"
      tier             = "small"
      storage_gb       = 10
      bound_workloads  = []
    }
  }
}

run "no_alerts_no_monitoring" {
  command = plan

  assert {
    condition = (
      length(google_monitoring_alert_policy.alerts) == 0 &&
      length(google_monitoring_uptime_check_config.alerts) == 0 &&
      length(google_monitoring_notification_channel.alert_email) == 0
    )
    error_message = "An environment without alerts makes no alert policy, uptime check or notification channel."
  }
}

run "uptime_on_run_app" {
  command = plan

  variables {
    environment_label = { environment = "prod", application = "shop" }
    alerts = {
      a-up = {
        name        = "web-down"
        target_type = "service"
        target_name = "web"
        condition   = "uptime"
        path        = "/health"
        emails      = ["ann@example.com"]
      }
      a-api = {
        name        = "api-down"
        target_type = "service"
        target_name = "api"
        condition   = "uptime"
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition = (
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].type == "cloud_run_revision" &&
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].labels["service_name"] == "web" &&
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].labels["location"] == "us-central1" &&
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].labels["project_id"] == "example-project" &&
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].labels["revision_name"] == "" &&
      google_monitoring_uptime_check_config.alerts["a-up"].monitored_resource[0].labels["configuration_name"] == "" &&
      google_monitoring_uptime_check_config.alerts["a-up"].http_check[0].path == "/health" &&
      google_monitoring_uptime_check_config.alerts["a-up"].http_check[0].use_ssl == true &&
      google_monitoring_uptime_check_config.alerts["a-up"].http_check[0].validate_ssl == false &&
      google_monitoring_uptime_check_config.alerts["a-up"].http_check[0].accepted_response_status_codes[0].status_class == "STATUS_CLASS_2XX" &&
      google_monitoring_uptime_check_config.alerts["a-up"].period == "60s" &&
      length(google_monitoring_uptime_check_config.alerts["a-up"].selected_regions) == 3 &&
      google_monitoring_uptime_check_config.alerts["a-api"].http_check[0].path == "/"
    )
    error_message = "An uptime check of a service that answers on run.app watches the Cloud Run service every minute from three places, at its path."
  }

  assert {
    condition = (
      length(google_monitoring_uptime_check_config.alerts["a-up"].http_check[0].service_agent_authentication) == 0 &&
      google_monitoring_uptime_check_config.alerts["a-api"].http_check[0].service_agent_authentication[0].type == "OIDC_TOKEN"
    )
    error_message = "The check signs in only to a service that needs sign-in."
  }

  assert {
    condition = (
      strcontains(google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].filter, "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\"") &&
      strcontains(google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].filter, "metric.label.check_id=\"check-123\"") &&
      strcontains(google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].filter, "resource.type=\"cloud_run_revision\"") &&
      google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].comparison == "COMPARISON_GT" &&
      google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].threshold_value == 1 &&
      google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].duration == "300s" &&
      google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].aggregations[0].cross_series_reducer == "REDUCE_COUNT_FALSE" &&
      google_monitoring_alert_policy.alerts["a-up"].conditions[0].condition_threshold[0].aggregations[0].per_series_aligner == "ALIGN_NEXT_OLDER"
    )
    error_message = "An uptime alert fires when the check fails from more than one place for 5 minutes."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-up"].display_name == "Soldeck alert web-down: Service web is not answering (the environment prod of shop)" &&
      strcontains(google_monitoring_alert_policy.alerts["a-up"].documentation[0].content, "set up in Soldeck") &&
      google_monitoring_alert_policy.alerts["a-up"].user_labels["managed-by"] == "soldeck" &&
      google_monitoring_alert_policy.alerts["a-up"].user_labels["soldeck-env"] == "example-env" &&
      google_monitoring_alert_policy.alerts["a-up"].alert_strategy[0].auto_close == "1800s" &&
      google_monitoring_alert_policy.alerts["a-up"].enabled == true
    )
    error_message = "A policy says what fired, where, and that Soldeck set it up, and carries Soldeck's ownership labels."
  }
}

run "uptime_on_domain" {
  command = plan

  variables {
    alerts = {
      a-site = {
        name        = "site-down"
        target_type = "service"
        target_name = "site"
        condition   = "uptime"
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition = (
      google_monitoring_uptime_check_config.alerts["a-site"].monitored_resource[0].type == "uptime_url" &&
      google_monitoring_uptime_check_config.alerts["a-site"].monitored_resource[0].labels["host"] == "example.com" &&
      google_monitoring_uptime_check_config.alerts["a-site"].http_check[0].validate_ssl == true &&
      length(google_monitoring_uptime_check_config.alerts["a-site"].http_check[0].service_agent_authentication) == 0 &&
      strcontains(google_monitoring_alert_policy.alerts["a-site"].conditions[0].condition_threshold[0].filter, "resource.type=\"uptime_url\"") &&
      strcontains(google_monitoring_alert_policy.alerts["a-site"].display_name, "(this environment)")
    )
    error_message = "A Public service that answers only on its domains is checked on its first domain, without signing in."
  }
}

run "uptime_of_an_internal_service_makes_nothing" {
  command = plan

  variables {
    alerts = {
      a-worker = {
        name        = "worker-down"
        target_type = "service"
        target_name = "worker"
        condition   = "uptime"
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition = (
      length(google_monitoring_uptime_check_config.alerts) == 0 &&
      length(google_monitoring_alert_policy.alerts) == 0 &&
      length(google_monitoring_notification_channel.alert_email) == 0
    )
    error_message = "An Internal service cannot be checked from the internet, so its uptime alert makes nothing."
  }
}

run "service_metrics" {
  command = plan

  variables {
    alerts = {
      a-err = {
        name        = "web-errors"
        target_type = "service"
        target_name = "web"
        condition   = "error_rate"
        threshold   = 5
        emails      = ["ann@example.com"]
      }
      a-slow = {
        name        = "web-slow"
        target_type = "service"
        target_name = "web"
        condition   = "latency"
        threshold   = 2000
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-err"].conditions[0].condition_threshold[0].filter == "metric.type=\"run.googleapis.com/request_count\" AND resource.type=\"cloud_run_revision\" AND resource.label.service_name=\"web\" AND resource.label.location=\"us-central1\" AND metric.label.response_code_class=\"5xx\"" &&
      google_monitoring_alert_policy.alerts["a-err"].conditions[0].condition_threshold[0].denominator_filter == "metric.type=\"run.googleapis.com/request_count\" AND resource.type=\"cloud_run_revision\" AND resource.label.service_name=\"web\" AND resource.label.location=\"us-central1\"" &&
      google_monitoring_alert_policy.alerts["a-err"].conditions[0].condition_threshold[0].threshold_value == 0.05 &&
      google_monitoring_alert_policy.alerts["a-err"].conditions[0].condition_threshold[0].aggregations[0].alignment_period == "300s" &&
      google_monitoring_alert_policy.alerts["a-err"].conditions[0].condition_threshold[0].denominator_aggregations[0].cross_series_reducer == "REDUCE_SUM" &&
      length(google_monitoring_uptime_check_config.alerts) == 0
    )
    error_message = "A server-error alert compares 5xx requests with all requests of exactly this service over 5 minutes, as a share."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-slow"].conditions[0].condition_threshold[0].filter == "metric.type=\"run.googleapis.com/request_latencies\" AND resource.type=\"cloud_run_revision\" AND resource.label.service_name=\"web\" AND resource.label.location=\"us-central1\"" &&
      google_monitoring_alert_policy.alerts["a-slow"].conditions[0].condition_threshold[0].threshold_value == 2000 &&
      google_monitoring_alert_policy.alerts["a-slow"].conditions[0].condition_threshold[0].aggregations[0].cross_series_reducer == "REDUCE_PERCENTILE_95"
    )
    error_message = "A latency alert watches the 95th percentile of the service's request latencies in milliseconds."
  }
}

run "failed_job_run" {
  command = plan

  variables {
    alerts = {
      a-job = {
        name        = "nightly-failed"
        target_type = "job"
        target_name = "nightly"
        condition   = "failed_run"
        emails      = ["ops@example.com"]
      }
    }
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-job"].conditions[0].condition_threshold[0].filter == "metric.type=\"run.googleapis.com/job/completed_execution_count\" AND resource.type=\"cloud_run_job\" AND resource.label.job_name=\"nightly\" AND resource.label.location=\"us-central1\" AND metric.label.result=\"failed\"" &&
      google_monitoring_alert_policy.alerts["a-job"].conditions[0].condition_threshold[0].threshold_value == 0 &&
      google_monitoring_alert_policy.alerts["a-job"].conditions[0].condition_threshold[0].comparison == "COMPARISON_GT"
    )
    error_message = "A failed-run alert fires on any failed execution of exactly this job."
  }
}

run "database_targets_postgres_and_mysql" {
  command = plan

  variables {
    alerts = {
      a-cpu = {
        name        = "orders-cpu"
        target_type = "database"
        target_name = "orders-db"
        condition   = "cpu"
        threshold   = 80
        emails      = ["ann@example.com"]
      }
      a-mem = {
        name        = "shop-memory"
        target_type = "database"
        target_name = "shop-db"
        condition   = "memory"
        threshold   = 90
        emails      = ["ann@example.com"]
      }
      a-disk = {
        name        = "shop-disk"
        target_type = "database"
        target_name = "shop-db"
        condition   = "disk"
        threshold   = 70
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-cpu"].conditions[0].condition_threshold[0].filter == "metric.type=\"cloudsql.googleapis.com/database/cpu/utilization\" AND resource.type=\"cloudsql_database\" AND resource.label.database_id=\"example-project:orders-db\"" &&
      google_monitoring_alert_policy.alerts["a-cpu"].conditions[0].condition_threshold[0].threshold_value == 0.8 &&
      google_monitoring_alert_policy.alerts["a-cpu"].conditions[0].condition_threshold[0].duration == "300s"
    )
    error_message = "A PostgreSQL CPU alert watches exactly this instance above the threshold for 5 minutes."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.alerts["a-mem"].conditions[0].condition_threshold[0].filter == "metric.type=\"cloudsql.googleapis.com/database/memory/utilization\" AND resource.type=\"cloudsql_database\" AND resource.label.database_id=\"example-project:shop-db\"" &&
      google_monitoring_alert_policy.alerts["a-mem"].conditions[0].condition_threshold[0].threshold_value == 0.9 &&
      google_monitoring_alert_policy.alerts["a-disk"].conditions[0].condition_threshold[0].filter == "metric.type=\"cloudsql.googleapis.com/database/disk/utilization\" AND resource.type=\"cloudsql_database\" AND resource.label.database_id=\"example-project:shop-db\"" &&
      google_monitoring_alert_policy.alerts["a-disk"].conditions[0].condition_threshold[0].threshold_value == 0.7
    )
    error_message = "A MySQL instance is watched with the same metrics, by its own name."
  }
}

run "channels_shared_across_alerts" {
  command = plan

  variables {
    alerts = {
      a-one = {
        name        = "web-errors"
        target_type = "service"
        target_name = "web"
        condition   = "error_rate"
        threshold   = 5
        emails      = ["ann@example.com", "bob@example.com"]
      }
      a-two = {
        name        = "nightly-failed"
        target_type = "job"
        target_name = "nightly"
        condition   = "failed_run"
        emails      = ["ann@example.com", "cy@example.com"]
      }
    }
  }

  assert {
    condition = (
      toset(keys(google_monitoring_notification_channel.alert_email)) == toset(["ann@example.com", "bob@example.com", "cy@example.com"]) &&
      google_monitoring_notification_channel.alert_email["ann@example.com"].type == "email" &&
      google_monitoring_notification_channel.alert_email["ann@example.com"].labels["email_address"] == "ann@example.com" &&
      google_monitoring_notification_channel.alert_email["ann@example.com"].force_delete == true &&
      google_monitoring_notification_channel.alert_email["ann@example.com"].user_labels["managed-by"] == "soldeck"
    )
    error_message = "Each distinct address gets one email channel, shared by the alerts that send to it."
  }

  assert {
    condition = (
      length(google_monitoring_alert_policy.alerts["a-one"].notification_channels) == 2 &&
      length(google_monitoring_alert_policy.alerts["a-two"].notification_channels) == 2
    )
    error_message = "Each policy sends to the channels of its own addresses."
  }
}

run "alert_on_a_missing_target_makes_nothing" {
  command = plan

  variables {
    alerts = {
      a-gone = {
        name        = "gone-errors"
        target_type = "service"
        target_name = "gone"
        condition   = "error_rate"
        threshold   = 5
        emails      = ["ann@example.com"]
      }
      a-kind = {
        name        = "wrong-kind"
        target_type = "job"
        target_name = "web"
        condition   = "failed_run"
        emails      = ["ann@example.com"]
      }
    }
  }

  assert {
    condition     = length(google_monitoring_alert_policy.alerts) == 0 && length(google_monitoring_notification_channel.alert_email) == 0
    error_message = "An alert whose target is not a resource of that kind in this environment makes nothing, so deleting the target deletes the policy."
  }
}

run "reject_condition_of_another_kind" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "job", target_name = "nightly", condition = "cpu", threshold = 80, emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_threshold_out_of_range" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "service", target_name = "web", condition = "latency", threshold = 50, emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_missing_threshold" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "database", target_name = "orders-db", condition = "disk", emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_threshold_on_uptime" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "service", target_name = "web", condition = "uptime", threshold = 5, emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_bad_path" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "service", target_name = "web", condition = "uptime", path = "health?x=1", emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_path_on_another_condition" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "bad", target_type = "service", target_name = "web", condition = "error_rate", threshold = 5, path = "/x", emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_bad_emails" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "none", target_type = "job", target_name = "nightly", condition = "failed_run", emails = [] }
      a2 = { name = "upper", target_type = "job", target_name = "nightly", condition = "failed_run", emails = ["Ann@Example.com"] }
      a3 = {
        name        = "six"
        target_type = "job"
        target_name = "nightly"
        condition   = "failed_run"
        emails      = ["a@example.com", "b@example.com", "c@example.com", "d@example.com", "e@example.com", "f@example.com"]
      }
    }
  }

  expect_failures = [var.alerts]
}

run "reject_two_alerts_with_one_name" {
  command = plan

  variables {
    alerts = {
      a1 = { name = "same", target_type = "job", target_name = "nightly", condition = "failed_run", emails = ["ann@example.com"] }
      a2 = { name = "same", target_type = "service", target_name = "web", condition = "uptime", emails = ["ann@example.com"] }
    }
  }

  expect_failures = [var.alerts]
}
