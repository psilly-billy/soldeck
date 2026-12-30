# ---------------------------------------------------------------------------------------------------
# Alerts. Per alert: one Cloud Monitoring alert policy that watches one service, job or database of
# this environment, and for an uptime alert an uptime check of the service. Per email address the
# environment's alerts send to: one email notification channel, shared by those alerts. An alert whose
# target is not a resource of this environment of that kind makes nothing, so deleting the target
# deletes its alerts' policies in the same change.
# ---------------------------------------------------------------------------------------------------

locals {
  # Name => id, grouped: the precondition on the runtime service accounts, not these maps, refuses
  # two services or jobs with the same name.
  alert_service_ids  = { for id, service in var.services : service.name => id... }
  alert_job_ids      = { for id, job in var.jobs : job.name => id... }
  alert_database_ids = { for id, database in var.databases : database.name => id... }
  alert_target_ids = {
    service  = local.alert_service_ids
    job      = local.alert_job_ids
    database = local.alert_database_ids
  }

  alerts = {
    for id, alert in var.alerts : id => merge(alert, {
      target_id = local.alert_target_ids[alert.target_type][alert.target_name][0]
    })
    if contains(keys(local.alert_target_ids[alert.target_type]), alert.target_name)
  }

  # How a service's uptime check reaches it: its run.app address, signing in as Google's monitoring
  # agent unless the service is Public; or its first domain when it answers only on its domains,
  # which needs it to be Public (the check cannot sign in there). An Internal service cannot be
  # checked from the internet. The same rule as `uptimeCheckTarget` in packages/core/src/alerts.ts.
  uptime_alerts = {
    for id, alert in local.alerts : id => {
      service   = var.services[alert.target_id]
      on_domain = var.services[alert.target_id].domains_only
      sign_in   = !var.services[alert.target_id].allow_unauthenticated
      path      = alert.path
    }
    if alert.condition == "uptime" && var.services[alert.target_id].ingress == "public"
    && (!var.services[alert.target_id].domains_only || var.services[alert.target_id].allow_unauthenticated)
  }

  # Every policy but an uptime one whose service cannot be checked.
  alert_policies = { for id, alert in local.alerts : id => alert if alert.condition != "uptime" || contains(keys(local.uptime_alerts), id) }

  alert_emails = toset(flatten([for alert in values(local.alert_policies) : tolist(alert.emails)]))

  alert_environment_words = var.environment_label == null ? "this environment" : "the environment ${var.environment_label.environment} of ${var.environment_label.application}"

  alert_kind_words = { service = "Service", job = "Job", database = "Database" }
  alert_condition_words = {
    uptime     = "is not answering"
    error_rate = "has too many server errors"
    latency    = "is answering slowly"
    failed_run = "had a failed run"
    cpu        = "is using too much CPU"
    memory     = "is using too much memory"
    disk       = "has a disk filling up"
  }
  alert_detail_words = {
    for id, alert in local.alert_policies : id => (
      alert.condition == "uptime" ? "Google's uptime check could not open ${alert.path} with success from more than one place for 5 minutes."
      : alert.condition == "error_rate" ? "More than ${alert.threshold}% of its requests ended with a server error (5xx) over 5 minutes."
      : alert.condition == "latency" ? "The slowest 5% of its requests took longer than ${alert.threshold} ms over 5 minutes."
      : alert.condition == "failed_run" ? "A run of the job ended in failure."
      : alert.condition == "cpu" ? "It used more than ${alert.threshold}% of its CPU for 5 minutes."
      : alert.condition == "memory" ? "It used more than ${alert.threshold}% of its memory for 5 minutes."
      : "Its disk was more than ${alert.threshold}% full for 5 minutes."
    )
  }

  # The filter each condition watches, narrowed to exactly this resource: a Cloud Run service or job
  # by name and region, a Cloud SQL instance by `project:instance`.
  alert_run_filter = {
    for id, alert in local.alert_policies : id => "resource.type=\"cloud_run_revision\" AND resource.label.service_name=\"${alert.target_name}\" AND resource.label.location=\"${var.region}\""
    if alert.target_type == "service"
  }
  alert_database_metric = {
    cpu    = "cloudsql.googleapis.com/database/cpu/utilization"
    memory = "cloudsql.googleapis.com/database/memory/utilization"
    disk   = "cloudsql.googleapis.com/database/disk/utilization"
  }
}

resource "google_monitoring_notification_channel" "alert_email" {
  for_each     = local.alert_emails
  display_name = "Soldeck alerts to ${each.value} (${local.alert_environment_words})"
  type         = "email"
  labels = {
    email_address = each.value
  }
  user_labels = local.labels
  # An address another alert of this environment still uses is kept; one no alert uses any more is
  # deleted, and Google takes it off any policy that still names it instead of refusing.
  force_delete = true
}

resource "google_monitoring_uptime_check_config" "alerts" {
  for_each     = local.uptime_alerts
  display_name = "Soldeck uptime check ${var.alerts[each.key].name} of Service ${each.value.service.name}"
  # Every minute from three places (two in the USA, one in Europe): Google's minimum is three.
  period           = "60s"
  timeout          = "10s"
  selected_regions = ["USA_OREGON", "USA_VIRGINIA", "EUROPE"]
  user_labels      = local.labels

  http_check {
    path    = each.value.path
    port    = 443
    use_ssl = true
    # Google checks the certificate only of a check by address ("uptime_url"), so only of a domain:
    # it refuses the setting on a check of a Cloud Run service, whose run.app certificate is its own.
    validate_ssl = each.value.on_domain
    accepted_response_status_codes {
      status_class = "STATUS_CLASS_2XX"
    }
    # Google's monitoring agent signs in with an identity token; its own role may call any Cloud Run
    # service of the project. Only on the run.app address, which is the token's audience.
    dynamic "service_agent_authentication" {
      for_each = !each.value.on_domain && each.value.sign_in ? [1] : []
      content {
        type = "OIDC_TOKEN"
      }
    }
  }

  monitored_resource {
    type = each.value.on_domain ? "uptime_url" : "cloud_run_revision"
    labels = each.value.on_domain ? {
      project_id = var.project_id
      host       = sort(tolist(each.value.service.domains))[0]
      } : {
      project_id   = var.project_id
      service_name = google_cloud_run_v2_service.services[local.alerts[each.key].target_id].name
      location     = var.region
      # Every revision. Google stores these two as empty when they are left out, and a check whose
      # stored labels differ from the written ones would be replaced at every change.
      revision_name      = ""
      configuration_name = ""
    }
  }

  lifecycle {
    # Moving the check (a new address) makes a new one: the policy moves to it before the old one,
    # which Google does not delete while a policy uses it, goes.
    create_before_destroy = true
  }
}

resource "google_monitoring_alert_policy" "alerts" {
  for_each     = local.alert_policies
  display_name = "Soldeck alert ${each.value.name}: ${local.alert_kind_words[each.value.target_type]} ${each.value.target_name} ${local.alert_condition_words[each.value.condition]} (${local.alert_environment_words})"
  combiner     = "OR"
  enabled      = true
  user_labels  = local.labels
  notification_channels = [
    for email in sort(tolist(each.value.emails)) : google_monitoring_notification_channel.alert_email[email].id
  ]

  documentation {
    mime_type = "text/markdown"
    subject   = "${local.alert_kind_words[each.value.target_type]} ${each.value.target_name} ${local.alert_condition_words[each.value.condition]}"
    content   = "${local.alert_kind_words[each.value.target_type]} ${each.value.target_name} of ${local.alert_environment_words} ${local.alert_condition_words[each.value.condition]}. ${local.alert_detail_words[each.key]}\n\nThis alert (${each.value.name}) was set up in Soldeck. Change or delete it there: Soldeck sets back changes made to it here at its next change."
  }

  alert_strategy {
    # An incident with no new data (a failed run is one point) closes itself after 30 minutes.
    auto_close = "1800s"
  }

  conditions {
    display_name = "${local.alert_kind_words[each.value.target_type]} ${each.value.target_name} ${local.alert_condition_words[each.value.condition]}"

    # Uptime: the count of checker locations whose latest result failed is above 1 for 5 minutes
    # (Google's own uptime alert, https://docs.cloud.google.com/monitoring/alerts/policies-in-json).
    dynamic "condition_threshold" {
      for_each = each.value.condition == "uptime" ? [1] : []
      content {
        filter          = "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.label.check_id=\"${google_monitoring_uptime_check_config.alerts[each.key].uptime_check_id}\" AND resource.type=\"${local.uptime_alerts[each.key].on_domain ? "uptime_url" : "cloud_run_revision"}\""
        comparison      = "COMPARISON_GT"
        threshold_value = 1
        duration        = "300s"
        aggregations {
          alignment_period     = "120s"
          per_series_aligner   = "ALIGN_NEXT_OLDER"
          cross_series_reducer = "REDUCE_COUNT_FALSE"
          group_by_fields      = ["metric.label.check_id"]
        }
        trigger {
          count = 1
        }
      }
    }

    # Server errors: requests with a 5xx answer over all requests, per 5 minutes, as a ratio.
    dynamic "condition_threshold" {
      for_each = each.value.condition == "error_rate" ? [1] : []
      content {
        filter             = "metric.type=\"run.googleapis.com/request_count\" AND ${local.alert_run_filter[each.key]} AND metric.label.response_code_class=\"5xx\""
        denominator_filter = "metric.type=\"run.googleapis.com/request_count\" AND ${local.alert_run_filter[each.key]}"
        comparison         = "COMPARISON_GT"
        threshold_value    = each.value.threshold / 100
        duration           = "0s"
        aggregations {
          alignment_period     = "300s"
          per_series_aligner   = "ALIGN_DELTA"
          cross_series_reducer = "REDUCE_SUM"
          group_by_fields      = ["resource.label.service_name"]
        }
        denominator_aggregations {
          alignment_period     = "300s"
          per_series_aligner   = "ALIGN_DELTA"
          cross_series_reducer = "REDUCE_SUM"
          group_by_fields      = ["resource.label.service_name"]
        }
        trigger {
          count = 1
        }
      }
    }

    # Slow responses: the 95th percentile of every revision's latencies together, per 5 minutes.
    dynamic "condition_threshold" {
      for_each = each.value.condition == "latency" ? [1] : []
      content {
        filter          = "metric.type=\"run.googleapis.com/request_latencies\" AND ${local.alert_run_filter[each.key]}"
        comparison      = "COMPARISON_GT"
        threshold_value = each.value.threshold
        duration        = "0s"
        aggregations {
          alignment_period     = "300s"
          per_series_aligner   = "ALIGN_DELTA"
          cross_series_reducer = "REDUCE_PERCENTILE_95"
          group_by_fields      = ["resource.label.service_name"]
        }
        trigger {
          count = 1
        }
      }
    }

    # A failed run: any execution of the job that ended as failed.
    dynamic "condition_threshold" {
      for_each = each.value.condition == "failed_run" ? [1] : []
      content {
        filter          = "metric.type=\"run.googleapis.com/job/completed_execution_count\" AND resource.type=\"cloud_run_job\" AND resource.label.job_name=\"${each.value.target_name}\" AND resource.label.location=\"${var.region}\" AND metric.label.result=\"failed\""
        comparison      = "COMPARISON_GT"
        threshold_value = 0
        duration        = "0s"
        aggregations {
          alignment_period     = "60s"
          per_series_aligner   = "ALIGN_DELTA"
          cross_series_reducer = "REDUCE_SUM"
          group_by_fields      = ["resource.label.job_name"]
        }
        trigger {
          count = 1
        }
      }
    }

    # A database's CPU, memory or disk, as a share of what it has, above the threshold for 5 minutes.
    # The same metrics for PostgreSQL and MySQL; the primary only, not its read replicas.
    dynamic "condition_threshold" {
      for_each = contains(["cpu", "memory", "disk"], each.value.condition) ? [1] : []
      content {
        filter          = "metric.type=\"${local.alert_database_metric[each.value.condition]}\" AND resource.type=\"cloudsql_database\" AND resource.label.database_id=\"${var.project_id}:${google_sql_database_instance.databases[each.value.target_id].name}\""
        comparison      = "COMPARISON_GT"
        threshold_value = each.value.threshold / 100
        duration        = "300s"
        aggregations {
          alignment_period   = "60s"
          per_series_aligner = "ALIGN_MEAN"
        }
        trigger {
          count = 1
        }
      }
    }
  }
}
