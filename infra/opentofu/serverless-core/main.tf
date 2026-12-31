locals {
  # The ownership labels every earlier version set. Revision templates and resource descriptions
  # keep exactly these, so adding the install label never rolls out a new revision or rewrites a
  # description.
  ownership_labels = {
    managed-by  = "soldeck"
    soldeck-org = var.organization_id
    soldeck-env = var.environment_id
  }
  # Resource labels: the ownership labels plus `soldeck-install` when the caller names the install.
  labels                = merge(local.ownership_labels, var.install_id == "" ? {} : { soldeck-install = var.install_id })
  ownership_description = join(", ", [for key, value in local.ownership_labels : "${key}=${value}"])
  environment_name      = "soldeck-${substr(sha256("${var.organization_id}/${var.environment_id}"), 0, 20)}"
  has_workloads         = length(var.services) + length(var.jobs) > 0
  has_databases         = length(var.databases) > 0
  # Private services access (the peering Cloud SQL's private addresses come through) is needed only
  # by databases and by workloads that reach an external database at its private address.
  has_private_services_access = local.has_databases || anytrue(concat(
    [for service in values(var.services) : service.external_private_tcp],
    [for job in values(var.jobs) : job.external_private_tcp],
  ))
  # The network and its subnet also carry the calls to Internal services ("Calls to Internal services" in main.tf).
  # Once made, they stay until the environment is torn down (var.keep_private_network).
  has_private_network = local.has_private_services_access || local.has_private_service_calls || var.keep_private_network
  scheduled_jobs      = { for id, job in var.jobs : id => job if job.schedule != null }

  workloads = merge(
    {
      for id, service in var.services : "service/${id}" => {
        key           = "service/${id}"
        workload_type = "service"
        resource_id   = id
        name          = service.name
        account_id    = "sdw-${substr(sha256("${var.organization_id}/${var.environment_id}/service/${id}"), 0, 26)}"
      }
    },
    {
      for id, job in var.jobs : "job/${id}" => {
        key           = "job/${id}"
        workload_type = "job"
        resource_id   = id
        name          = job.name
        account_id    = "sdw-${substr(sha256("${var.organization_id}/${var.environment_id}/job/${id}"), 0, 26)}"
      }
    },
  )

  workload_name_list       = [for w in values(local.workloads) : w.name]
  workload_names           = toset(local.workload_name_list)
  workload_names_unique    = length(local.workload_name_list) == length(local.workload_names)
  workload_account_ids     = toset([for w in values(local.workloads) : w.account_id])
  workload_accounts_unique = length(local.workloads) == length(local.workload_account_ids)

  scheduler_account_ids = {
    for id, job in local.scheduled_jobs : id => "sds-${substr(sha256("${var.organization_id}/${var.environment_id}/scheduler/${id}"), 0, 26)}"
  }
  scheduler_accounts_unique = length(local.scheduler_account_ids) == length(toset(values(local.scheduler_account_ids)))

  database_workloads          = toset(flatten([for database in var.databases : tolist(database.bound_workloads)]))
  reserved_cloud_run_env_vars = toset(["PORT", "K_SERVICE", "K_REVISION", "K_CONFIGURATION", "SOLDECK_EXTERNAL_DATABASES"])
  injectable_secrets = {
    for id, secret in var.secrets : id => merge(secret, {
      id             = id
      secret_version = secret.version != null && secret.version != "" ? secret.version : "latest"
      # The default variable name; a workload may have another in `variables`.
      env_name = (
        contains(local.reserved_cloud_run_env_vars, upper(replace(secret.name, "-", "_"))) ||
        startswith(upper(replace(secret.name, "-", "_")), "CLOUD_RUN_") ||
        startswith(upper(replace(secret.name, "-", "_")), "SOLDECK_SECRET_")
      ) ? "SOLDECK_SECRET_${upper(replace(secret.name, "-", "_"))}" : upper(replace(secret.name, "-", "_"))
    })
    if(secret.has_value || (secret.version != null && secret.version != "")) && length(setintersection(secret.bound_workloads, local.workload_names)) > 0
  }

  # Permission for one service to call another, keyed "<service id>/service/<caller id>": the caller
  # is a service of this Environment named in the service's `invokers`.
  service_invoker_bindings = merge([
    for service_id, service in var.services : {
      for caller_id, caller in var.services : "${service_id}/service/${caller_id}" => {
        service_id = service_id
        caller_id  = caller_id
      }
      if caller_id != service_id && contains(service.invokers, caller.name)
    }
  ]...)

  # The project number, read only when a service gets an address (another service's or its own): it
  # is part of a service's address.
  # A topic's push subscription sends to a service's address too (pubsub.tf).
  needs_project_number = length(local.service_invoker_bindings) > 0 || anytrue([for service in values(var.services) : length(service.own_url_env) > 0]) || local.has_topic_push
  project_number       = one(data.google_project.current[*].number)

  # The address of each service a service may call, by variable name. The address is the service's
  # deterministic run.app URL, known before the service exists, so two services may call each other.
  service_url_env = {
    for caller_id, caller in var.services : caller_id => {
      for binding in values(local.service_invoker_bindings) :
      "SOLDECK_SERVICE_URL_${upper(replace(var.services[binding.service_id].name, "-", "_"))}" => "https://${var.services[binding.service_id].name}-${local.project_number}.${var.region}.run.app"
      if binding.caller_id == caller_id
    }
  }

  # A service's own address, in each variable named in its `own_url_env`: the same deterministic URL.
  own_url_env = {
    for id, service in var.services : id => {
      for name in service.own_url_env : name => "https://${service.name}-${local.project_number}.${var.region}.run.app"
    }
  }

  # Every variable name each service gets: plain, kept from outside Soldeck, bound Secrets, the
  # addresses of the services it may call, its own address and its topics (pubsub.tf).
  service_env_names = {
    for id, service in var.services : id => concat(
      [for variable in service.env : variable.name],
      [for variable in service.kept_env : variable.name],
      [for secret in values(local.injectable_secrets) : lookup(secret.variables, service.name, secret.env_name) if contains(secret.bound_workloads, service.name)],
      keys(local.service_url_env[id]),
      keys(local.own_url_env[id]),
      keys(local.topic_env["service/${id}"]),
    )
  }

  secret_workload_bindings = merge([
    for secret_id, secret in var.secrets : {
      for workload_key, workload in local.workloads : "${secret_id}/${workload_key}" => {
        secret_id    = secret_id
        workload_key = workload_key
      }
      if contains(secret.bound_workloads, workload.name)
    }
  ]...)

  bucket_workload_bindings = merge([
    for bucket_id, bucket in var.buckets : {
      for workload_key, workload in local.workloads : "${bucket_id}/${workload_key}" => {
        bucket_id    = bucket_id
        workload_key = workload_key
      }
      if contains(bucket.bound_workloads, workload.name)
    }
  ]...)

  # The same machines as DATABASE_MACHINES in packages/core/src/cost-estimate.ts. Custom machines
  # take the same names on PostgreSQL and MySQL.
  tiers = {
    micro  = "db-f1-micro"
    small  = "db-custom-1-3840"
    medium = "db-custom-2-7680"
    large  = "db-custom-4-15360"
    xlarge = "db-custom-8-30720"
  }

  # The engine is named by the version: MYSQL_* is MySQL, everything else PostgreSQL.
  database_mysql = { for db_id, db in var.databases : db_id => startswith(db.database_version, "MYSQL_") }

  database_read_replicas = merge([
    for db_id, db in var.databases : {
      for replica in db.read_replicas : "${db_id}/${replica.name}" => {
        deletion_protection      = db.deletion_protection
        database_flags           = db.database_flags
        kept_flags               = lookup(db.replica_kept_flags, replica.name, {})
        primary_id               = db_id
        primary_label            = lower(replace(db_id, "/[^a-zA-Z0-9_-]/", "-"))
        name                     = replica.name
        region                   = coalesce(replica.region, var.region)
        database_version         = db.database_version
        mysql                    = local.database_mysql[db_id]
        tier                     = replica.tier
        storage_gb               = replica.storage_gb
        availability_type        = replica.availability_type
        disk_autoresize          = db.disk_autoresize
        disk_autoresize_limit_gb = db.disk_autoresize ? (db.disk_autoresize_limit_gb == 0 ? 0 : max(db.disk_autoresize_limit_gb, replica.storage_gb)) : 0
        iam_auth_enabled         = db.iam_auth_enabled
        max_connections          = db.max_connections
        log_min_duration_ms      = db.log_min_duration_ms
        pg_stat_statements       = db.pg_stat_statements
      }
    }
  ]...)
}

resource "google_service_account" "runtime" {
  for_each    = local.workloads
  account_id  = each.value.account_id
  description = "${local.ownership_description}, workload=${each.key}"

  lifecycle {
    precondition {
      condition     = local.workload_names_unique
      error_message = "Services and jobs in the same Environment must have distinct display names because bindings reference workloads by name."
    }
    precondition {
      condition     = local.workload_accounts_unique
      error_message = "Computed per-workload runtime Service Account IDs must be unique."
    }
  }
}

# A service that answers only on its domains takes internal traffic and the load balancer's, so its
# run.app address refuses requests from the internet while its domains keep working.
resource "google_cloud_run_v2_service" "services" {
  for_each            = var.services
  name                = each.value.name
  location            = var.region
  ingress             = each.value.ingress != "public" ? "INGRESS_TRAFFIC_INTERNAL_ONLY" : each.value.domains_only ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_ALL"
  deletion_protection = false
  labels              = local.labels

  template {
    # Null lets Cloud Run name a new revision. The runner sets the deployed revision's own name only
    # when nothing else in the template changes, so an unrelated change makes no new revision.
    revision                         = each.value.revision
    labels                           = local.ownership_labels
    service_account                  = google_service_account.runtime["service/${each.key}"].email
    max_instance_request_concurrency = each.value.max_concurrency
    timeout                          = each.value.request_timeout

    scaling {
      min_instance_count = each.value.min_instances
      max_instance_count = each.value.max_instances
    }

    dynamic "volumes" {
      for_each = length(each.value.cloud_sql_instances) > 0 ? [1] : []
      content {
        name = "external-cloudsql"
        cloud_sql_instance {
          instances = each.value.cloud_sql_instances
        }
      }
    }

    containers {
      dynamic "volume_mounts" {
        for_each = length(each.value.cloud_sql_instances) > 0 ? [1] : []
        content {
          name       = "external-cloudsql"
          mount_path = "/cloudsql"
        }
      }
      dynamic "env" {
        for_each = each.value.external_database_json == null ? [] : [each.value.external_database_json]
        content {
          name  = "SOLDECK_EXTERNAL_DATABASES"
          value = env.value
        }
      }
      # Plain variables set in Soldeck. A service without any gets no block, so it plans as before.
      dynamic "env" {
        for_each = each.value.env
        content {
          name  = env.value.name
          value = env.value.value
        }
      }
      image = var.service_image
      ports {
        container_port = each.value.port
      }
      resources {
        limits = { cpu = each.value.cpu, memory = each.value.memory }
        # Request-based billing: CPU is only allocated while a request is handled, unless the
        # service asks for CPU between requests too (`cpu_always_allocated`, instance-based billing).
        # The provider leaves CPU always allocated when `resources` is set without `cpu_idle`, so it
        # must be explicit. Cloud Run Jobs have no equivalent setting.
        cpu_idle = !each.value.cpu_always_allocated
      }
      dynamic "env" {
        for_each = {
          for id, secret in local.injectable_secrets : lookup(secret.variables, each.value.name, secret.env_name) => secret
          if contains(secret.bound_workloads, each.value.name)
        }
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.secrets[env.value.id].secret_id
              version = env.value.secret_version
            }
          }
        }
      }
      # Variables set outside Soldeck, passed back as they are so that no apply removes them.
      dynamic "env" {
        for_each = each.value.kept_env
        content {
          name  = env.value.name
          value = env.value.value
          dynamic "value_source" {
            for_each = env.value.secret == null ? [] : [env.value]
            content {
              secret_key_ref {
                secret  = value_source.value.secret
                version = value_source.value.version
              }
            }
          }
        }
      }
      # The address of each service this one may call. None: no block, so the service plans as before.
      dynamic "env" {
        for_each = local.service_url_env[each.key]
        content {
          name  = env.key
          value = env.value
        }
      }
      # The service's own address, in the variables its `own_url_env` names. None: no block.
      dynamic "env" {
        for_each = local.own_url_env[each.key]
        content {
          name  = env.key
          value = env.value
        }
      }
      # The topics it publishes to and the subscriptions it pulls from (pubsub.tf). None: no block.
      dynamic "env" {
        for_each = local.topic_env["service/${each.key}"]
        content {
          name  = env.key
          value = env.value
        }
      }
    }

    # A service that calls an Internal service is attached too: private-ranges-only egress sends the
    # private.googleapis.com addresses its run.app lookups get through the network ("Calls to Internal services" in main.tf).
    dynamic "vpc_access" {
      for_each = (contains(local.database_workloads, each.value.name) || each.value.external_private_tcp || contains(local.private_caller_ids, each.key)) ? [1] : []
      content {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = google_compute_network.private[0].name
          subnetwork = google_compute_subnetwork.private[0].name
        }
      }
    }
  }

  lifecycle {
    # client and client_version name the tool that made the last change (gcloud, the console). They are
    # not settings; without this, the next plan after a gcloud change clears them and shows a bare update.
    ignore_changes = [template[0].containers[0].image, traffic, client, client_version]

    precondition {
      condition     = length(local.service_env_names[each.key]) == length(toset(local.service_env_names[each.key]))
      error_message = "A plain environment variable of service ${each.value.name} has the same name as a bound Secret, a variable set outside Soldeck, the address of a service it may call, a variable that gets its own address, or a topic variable. Rename the variable or unbind the Secret."
    }
  }

  # The run.app records come first, so a new caller of an Internal service never starts while its
  # lookups still go to the internet.
  depends_on = [google_secret_manager_secret_iam_member.runtime, google_dns_record_set.run_app, google_dns_record_set.run_app_wildcard]
}

# Public services: anyone on the internet may invoke them. Non-authoritative (iam_member), so it
# only adds or removes this one binding and never replaces other invoker grants on the service.
resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  for_each = { for id, service in var.services : id => service if service.allow_unauthenticated }
  name     = google_cloud_run_v2_service.services[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Services that may call another service of this Environment: each caller's own runtime service
# account gets the invoker role on that one service only. Non-authoritative (iam_member), like the
# public grant, so other invoker grants on the service are never replaced.
resource "google_cloud_run_v2_service_iam_member" "service_invoker" {
  for_each = local.service_invoker_bindings
  name     = google_cloud_run_v2_service.services[each.value.service_id].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.runtime["service/${each.value.caller_id}"].member
}

data "google_project" "current" {
  count      = local.needs_project_number ? 1 : 0
  project_id = var.project_id
}

resource "google_cloud_run_v2_job" "jobs" {
  for_each            = var.jobs
  name                = each.value.name
  location            = var.region
  deletion_protection = false
  labels              = local.labels

  template {
    labels = local.ownership_labels

    template {
      service_account = google_service_account.runtime["job/${each.key}"].email
      # Null keeps the Cloud Run defaults.
      max_retries = each.value.max_retries
      timeout     = each.value.task_timeout

      dynamic "volumes" {
        for_each = length(each.value.cloud_sql_instances) > 0 ? [1] : []
        content {
          name = "external-cloudsql"
          cloud_sql_instance {
            instances = each.value.cloud_sql_instances
          }
        }
      }

      containers {
        dynamic "volume_mounts" {
          for_each = length(each.value.cloud_sql_instances) > 0 ? [1] : []
          content {
            name       = "external-cloudsql"
            mount_path = "/cloudsql"
          }
        }
        dynamic "env" {
          for_each = each.value.external_database_json == null ? [] : [each.value.external_database_json]
          content {
            name  = "SOLDECK_EXTERNAL_DATABASES"
            value = env.value
          }
        }
        image   = var.job_image
        command = each.value.command
        args    = each.value.args
        resources {
          limits = { cpu = each.value.cpu, memory = each.value.memory }
        }
        dynamic "env" {
          for_each = each.value.env
          content {
            name  = env.value.name
            value = env.value.value
          }
        }
        dynamic "env" {
          for_each = {
            for id, secret in local.injectable_secrets : lookup(secret.variables, each.value.name, secret.env_name) => secret
            if contains(secret.bound_workloads, each.value.name)
          }
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = google_secret_manager_secret.secrets[env.value.id].secret_id
                version = env.value.secret_version
              }
            }
          }
        }
        # Variables set outside Soldeck, passed back as they are so that no apply removes them.
        dynamic "env" {
          for_each = each.value.kept_env
          content {
            name  = env.value.name
            value = env.value.value
            dynamic "value_source" {
              for_each = env.value.secret == null ? [] : [env.value]
              content {
                secret_key_ref {
                  secret  = value_source.value.secret
                  version = value_source.value.version
                }
              }
            }
          }
        }
        # The topics it publishes to and the subscriptions it pulls from (pubsub.tf). None: no block.
        dynamic "env" {
          for_each = local.topic_env["job/${each.key}"]
          content {
            name  = env.key
            value = env.value
          }
        }
      }

      dynamic "vpc_access" {
        for_each = (contains(local.database_workloads, each.value.name) || each.value.external_private_tcp) ? [1] : []
        content {
          egress = "PRIVATE_RANGES_ONLY"
          network_interfaces {
            network    = google_compute_network.private[0].name
            subnetwork = google_compute_subnetwork.private[0].name
          }
        }
      }
    }
  }

  lifecycle {
    # client and client_version name the tool that made the last change (gcloud, the console). They are
    # not settings; without this, the next plan after a gcloud change clears them and shows a bare update.
    ignore_changes = [template[0].template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime]
}

resource "google_service_account" "scheduler" {
  for_each    = local.scheduled_jobs
  account_id  = local.scheduler_account_ids[each.key]
  description = "${local.ownership_description}, scheduler=job/${each.key}"

  lifecycle {
    precondition {
      condition     = local.scheduler_accounts_unique
      error_message = "Computed scheduler Service Account IDs must be unique."
    }
  }
}

resource "google_cloud_run_v2_job_iam_member" "scheduler" {
  for_each = local.scheduled_jobs
  name     = google_cloud_run_v2_job.jobs[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.scheduler[each.key].member
}

resource "google_cloud_scheduler_job" "jobs" {
  for_each    = local.scheduled_jobs
  name        = "${local.environment_name}-${each.value.name}"
  region      = var.region
  description = local.ownership_description
  schedule    = each.value.schedule
  # Null for every job saved before a time zone could be chosen: those keep Etc/UTC.
  time_zone = coalesce(each.value.time_zone, "Etc/UTC")

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/${google_cloud_run_v2_job.jobs[each.key].id}:run"

    oauth_token {
      service_account_email = google_service_account.scheduler[each.key].email
    }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.scheduler]
}

resource "google_compute_network" "private" {
  count                   = local.has_private_network ? 1 : 0
  name                    = local.environment_name
  description             = local.ownership_description
  auto_create_subnetworks = false
}

# Private Google Access also lets a caller of an Internal service reach run.app at the
# private.googleapis.com addresses ("Calls to Internal services" in main.tf).
resource "google_compute_subnetwork" "private" {
  count                    = local.has_private_network ? 1 : 0
  name                     = local.environment_name
  description              = local.ownership_description
  region                   = var.region
  network                  = google_compute_network.private[0].id
  ip_cidr_range            = "10.8.0.0/24"
  private_ip_google_access = true
}

resource "google_compute_global_address" "private_services" {
  count         = local.has_private_services_access ? 1 : 0
  name          = local.environment_name
  description   = local.ownership_description
  labels        = local.labels
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.private[0].id
}

resource "google_service_networking_connection" "private_services" {
  count                   = local.has_private_services_access ? 1 : 0
  network                 = google_compute_network.private[0].id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services[0].name]
}

resource "google_sql_database_instance" "databases" {
  for_each            = var.databases
  name                = each.value.name
  region              = var.region
  database_version    = each.value.database_version
  deletion_protection = var.database_deletion_protection || each.value.deletion_protection

  settings {
    edition                     = "ENTERPRISE"
    tier                        = local.tiers[each.value.tier]
    disk_size                   = each.value.storage_gb
    disk_autoresize             = each.value.disk_autoresize
    disk_autoresize_limit       = each.value.disk_autoresize ? each.value.disk_autoresize_limit_gb : 0
    availability_type           = each.value.availability_type
    deletion_protection_enabled = var.database_deletion_protection || each.value.deletion_protection
    user_labels                 = local.labels

    # MySQL recovers to a point in time from its binary log; the provider refuses the other engine's switch.
    backup_configuration {
      enabled                        = each.value.backup_enabled
      start_time                     = each.value.backup_enabled ? each.value.backup_start_time : null
      point_in_time_recovery_enabled = local.database_mysql[each.key] ? null : each.value.point_in_time_recovery
      binary_log_enabled             = local.database_mysql[each.key] ? each.value.point_in_time_recovery : null
      transaction_log_retention_days = each.value.point_in_time_recovery ? min(each.value.backup_retention_count, 7) : null

      dynamic "backup_retention_settings" {
        for_each = each.value.backup_enabled ? [each.value.backup_retention_count] : []
        content {
          retained_backups = backup_retention_settings.value
          retention_unit   = "COUNT"
        }
      }
    }

    dynamic "location_preference" {
      for_each = each.value.preferred_zone == null ? [] : [each.value.preferred_zone]
      content {
        zone = location_preference.value
      }
    }

    # The flags Soldeck sets, after the flags kept from outside Soldeck (never the same names).
    dynamic "database_flags" {
      for_each = merge(each.value.kept_flags, {
        for name, value in merge(each.value.database_flags, {
          # MySQL spells the IAM login flag with an underscore. The PostgreSQL-only flags below are refused for MySQL (variables.tf).
          "cloudsql.iam_authentication" = !local.database_mysql[each.key] && each.value.iam_auth_enabled ? "on" : null
          "cloudsql_iam_authentication" = local.database_mysql[each.key] && each.value.iam_auth_enabled ? "on" : null
          "max_connections"             = each.value.max_connections == null ? null : tostring(each.value.max_connections)
          "log_min_duration_statement"  = each.value.log_min_duration_ms == null ? null : tostring(each.value.log_min_duration_ms)
          "pg_stat_statements.track"    = each.value.pg_stat_statements == null ? null : (each.value.pg_stat_statements ? "top" : "none")
        }) : name => value if value != null
      })
      content {
        name  = database_flags.key
        value = database_flags.value
      }
    }

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.private[0].id
      ssl_mode        = "ENCRYPTED_ONLY"
    }
  }

  lifecycle {
    # Day-2 start and stop own the activation policy. Labels are set when the instance is created and
    # never change afterwards (they are the fixed ownership labels), so label changes are ignored:
    # Cloud SQL refuses any settings update on a stopped instance, so adding `soldeck-install` to an
    # existing stopped database would fail the whole apply. Existing databases keep the labels they
    # were created with; new ones are created with `soldeck-install`.
    ignore_changes = [settings[0].activation_policy, settings[0].user_labels]
  }

  depends_on = [google_service_networking_connection.private_services]
}

resource "google_sql_database_instance" "read_replicas" {
  for_each             = local.database_read_replicas
  name                 = each.value.name
  master_instance_name = google_sql_database_instance.databases[each.value.primary_id].name
  region               = each.value.region
  database_version     = each.value.database_version
  deletion_protection  = var.database_deletion_protection || each.value.deletion_protection

  settings {
    edition                     = "ENTERPRISE"
    tier                        = local.tiers[each.value.tier]
    disk_size                   = each.value.storage_gb
    disk_autoresize             = each.value.disk_autoresize
    disk_autoresize_limit       = each.value.disk_autoresize_limit_gb
    availability_type           = each.value.availability_type
    deletion_protection_enabled = var.database_deletion_protection || each.value.deletion_protection
    user_labels = merge(local.labels, {
      soldeck-primary-resource = each.value.primary_label
    })

    # The flags Soldeck sets, after the flags kept from outside Soldeck (never the same names).
    dynamic "database_flags" {
      for_each = merge(each.value.kept_flags, {
        for name, value in merge(each.value.database_flags, {
          # MySQL spells the IAM login flag with an underscore. The PostgreSQL-only flags below are refused for MySQL (variables.tf).
          "cloudsql.iam_authentication" = !each.value.mysql && each.value.iam_auth_enabled ? "on" : null
          "cloudsql_iam_authentication" = each.value.mysql && each.value.iam_auth_enabled ? "on" : null
          "max_connections"             = each.value.max_connections == null ? null : tostring(each.value.max_connections)
          "log_min_duration_statement"  = each.value.log_min_duration_ms == null ? null : tostring(each.value.log_min_duration_ms)
          "pg_stat_statements.track"    = each.value.pg_stat_statements == null ? null : (each.value.pg_stat_statements ? "top" : "none")
        }) : name => value if value != null
      })
      content {
        name  = database_flags.key
        value = database_flags.value
      }
    }

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.private[0].id
      ssl_mode        = "ENCRYPTED_ONLY"
    }
  }

  lifecycle {
    # Day-2 start and stop own the activation policy. Labels are set when the instance is created and
    # never change afterwards (they are the fixed ownership labels), so label changes are ignored:
    # Cloud SQL refuses any settings update on a stopped instance, so adding `soldeck-install` to an
    # existing stopped database would fail the whole apply. Existing databases keep the labels they
    # were created with; new ones are created with `soldeck-install`.
    ignore_changes = [settings[0].activation_policy, settings[0].user_labels]
  }

  depends_on = [
    google_service_networking_connection.private_services,
    google_sql_database_instance.databases,
  ]
}

resource "google_secret_manager_secret" "secrets" {
  for_each  = var.secrets
  secret_id = each.value.name
  labels    = local.labels

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "runtime" {
  for_each  = local.secret_workload_bindings
  secret_id = google_secret_manager_secret.secrets[each.value.secret_id].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime[each.value.workload_key].member
}

resource "google_storage_bucket" "buckets" {
  for_each      = var.buckets
  name          = each.value.name
  location      = var.region
  storage_class = each.value.storage_class
  # Soldeck's ownership labels come last, so a user label can never replace them.
  labels                      = merge(each.value.labels, local.labels)
  uniform_bucket_level_access = true
  public_access_prevention    = each.value.public_access_prevention
  # A bucket is deleted together with its files, so that a confirmed delete or teardown can finish.
  # The confirmation is Soldeck's, not OpenTofu's: before it queues the deletion, the server counts
  # the files in Google Cloud and asks the user to confirm that number (`not_empty`). OpenTofu reads
  # this setting from state when it destroys, so turning it on only at delete time would need an
  # extra apply first; with it off, a confirmed deletion of a bucket with files would fail halfway.
  force_destroy = true

  dynamic "versioning" {
    for_each = each.value.versioning == null ? [] : [each.value.versioning]
    content {
      enabled = versioning.value
    }
  }

  dynamic "lifecycle_rule" {
    for_each = each.value.lifecycle_delete_after_days == null ? [] : [each.value.lifecycle_delete_after_days]
    content {
      condition {
        age = lifecycle_rule.value
      }
      action {
        type = "Delete"
      }
    }
  }

  dynamic "lifecycle_rule" {
    for_each = each.value.lifecycle_noncurrent_versions_to_keep == null ? [] : [each.value.lifecycle_noncurrent_versions_to_keep]
    content {
      condition {
        num_newer_versions = lifecycle_rule.value
        with_state         = "ARCHIVED"
      }
      action {
        type = "Delete"
      }
    }
  }

  # Rules added outside Soldeck, passed back as they are so that no apply removes them.
  dynamic "lifecycle_rule" {
    for_each = each.value.kept_lifecycle_rules
    content {
      condition {
        age                                     = lifecycle_rule.value.condition.age
        created_before                          = lifecycle_rule.value.condition.created_before
        custom_time_before                      = lifecycle_rule.value.condition.custom_time_before
        days_since_custom_time                  = lifecycle_rule.value.condition.days_since_custom_time
        days_since_noncurrent_time              = lifecycle_rule.value.condition.days_since_noncurrent_time
        matches_prefix                          = lifecycle_rule.value.condition.matches_prefix
        matches_storage_class                   = lifecycle_rule.value.condition.matches_storage_class
        matches_suffix                          = lifecycle_rule.value.condition.matches_suffix
        noncurrent_time_before                  = lifecycle_rule.value.condition.noncurrent_time_before
        num_newer_versions                      = lifecycle_rule.value.condition.num_newer_versions
        send_age_if_zero                        = lifecycle_rule.value.condition.send_age_if_zero
        send_days_since_custom_time_if_zero     = lifecycle_rule.value.condition.send_days_since_custom_time_if_zero
        send_days_since_noncurrent_time_if_zero = lifecycle_rule.value.condition.send_days_since_noncurrent_time_if_zero
        send_num_newer_versions_if_zero         = lifecycle_rule.value.condition.send_num_newer_versions_if_zero
        with_state                              = lifecycle_rule.value.condition.with_state
      }
      action {
        type          = lifecycle_rule.value.action.type
        storage_class = lifecycle_rule.value.action.storage_class
      }
    }
  }
}

resource "google_storage_bucket_iam_member" "runtime" {
  for_each = local.bucket_workload_bindings
  bucket   = google_storage_bucket.buckets[each.value.bucket_id].name
  role     = "roles/storage.objectUser"
  member   = google_service_account.runtime[each.value.workload_key].member
}

# ---------------------------------------------------------------------------------------------------
# Domains: one global external Application Load Balancer per environment, made when any service has
# a domain. One address; per service with domains a serverless endpoint group and a backend; per
# domain a Google-managed certificate and a host rule. Port 80 only redirects to HTTPS.
# ---------------------------------------------------------------------------------------------------

locals {
  lb_services = { for id, service in var.services : id => service if length(service.domains) > 0 }
  # Domain => the id of its service. variables.tf refuses a domain on two services.
  lb_domains = merge([for id, service in local.lb_services : { for domain in service.domains : domain => id }]...)
  has_lb     = length(local.lb_domains) > 0
  # Sorted, so the host an unknown name is sent to changes only when that domain itself goes.
  lb_first_domain = local.has_lb ? sort(keys(local.lb_domains))[0] : null
  lb_dns_records  = { for domain, id in local.lb_domains : domain => local.lb_services[id].dns_zone if local.lb_services[id].dns_zone != null }
}

resource "google_compute_global_address" "lb" {
  count        = local.has_lb ? 1 : 0
  name         = "${local.environment_name}-lb"
  description  = local.ownership_description
  labels       = local.labels
  address_type = "EXTERNAL"
}

resource "google_compute_region_network_endpoint_group" "lb" {
  for_each              = local.lb_services
  name                  = "sdl-${substr(sha256("${var.organization_id}/${var.environment_id}/service/${each.key}"), 0, 26)}"
  description           = local.ownership_description
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.services[each.key].name
  }

  lifecycle {
    # Its backend (below) is made before it is deleted, and OpenTofu does the same for everything such
    # a resource uses (this group, and through it its Cloud Run service). Said here so it is not hidden;
    # the name comes from the service's id and never changes.
    create_before_destroy = true
  }
}

resource "google_compute_backend_service" "lb" {
  for_each              = local.lb_services
  name                  = "sdl-${substr(sha256("${var.organization_id}/${var.environment_id}/service/${each.key}"), 0, 26)}"
  description           = local.ownership_description
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTPS"
  security_policy       = each.value.firewall == null ? null : google_compute_security_policy.firewall[each.key].self_link
  enable_cdn            = each.value.cdn != null

  backend {
    group = google_compute_region_network_endpoint_group.lb[each.key].id
  }

  lifecycle {
    # Removing a service's domains (or the service) takes its backend off the URL map and deletes it in
    # one change. Google refuses to delete a backend the URL map still uses, and without this OpenTofu
    # deletes it before it updates the URL map (as for the firewall policy, firewall.tf). The name
    # comes from the service's id and never changes, so nothing is ever made twice.
    create_before_destroy = true
  }

  # Caching on the service's domains: the policy and why each value is what it is are in cdn.tf.
  dynamic "cdn_policy" {
    for_each = local.cdn_policies[each.key]
    content {
      cache_mode        = cdn_policy.value.cache_mode
      default_ttl       = cdn_policy.value.default_ttl
      client_ttl        = cdn_policy.value.client_ttl
      max_ttl           = cdn_policy.value.max_ttl
      serve_while_stale = 0
      negative_caching  = false

      cache_key_policy {
        include_host         = true
        include_protocol     = true
        include_query_string = true
      }
    }
  }
}

resource "google_compute_managed_ssl_certificate" "lb" {
  for_each    = local.lb_domains
  name        = "sdc-${substr(sha256("${var.organization_id}/${var.environment_id}/domain/${each.key}"), 0, 26)}"
  description = local.ownership_description

  managed {
    domains = [each.key]
  }

  lifecycle {
    # Removing one of several domains takes its certificate off the HTTPS proxy and deletes it in one
    # change. Google refuses to delete a certificate the proxy still uses, and without this OpenTofu
    # deletes it before it updates the proxy. The name comes from the domain, which a certificate
    # never changes, so nothing is ever made twice.
    create_before_destroy = true
  }
}

resource "google_compute_url_map" "lb" {
  count       = local.has_lb ? 1 : 0
  name        = "${local.environment_name}-lb"
  description = local.ownership_description

  # A request for a name that is not one of the domains (the bare address, for example) is sent on
  # to the first domain, so no service answers for a name it was not given.
  default_url_redirect {
    host_redirect  = local.lb_first_domain
    https_redirect = true
    strip_query    = false
  }

  dynamic "host_rule" {
    for_each = local.lb_services
    content {
      hosts        = sort(tolist(host_rule.value.domains))
      path_matcher = "s-${substr(sha256(host_rule.key), 0, 20)}"
    }
  }

  dynamic "path_matcher" {
    for_each = local.lb_services
    content {
      name            = "s-${substr(sha256(path_matcher.key), 0, 20)}"
      default_service = google_compute_backend_service.lb[path_matcher.key].id
    }
  }
}

resource "google_compute_target_https_proxy" "lb" {
  count            = local.has_lb ? 1 : 0
  name             = "${local.environment_name}-lb"
  description      = local.ownership_description
  url_map          = google_compute_url_map.lb[0].id
  ssl_certificates = [for domain in sort(keys(local.lb_domains)) : google_compute_managed_ssl_certificate.lb[domain].id]
}

resource "google_compute_global_forwarding_rule" "lb_https" {
  count                 = local.has_lb ? 1 : 0
  name                  = "${local.environment_name}-lb-https"
  description           = local.ownership_description
  labels                = local.labels
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = google_compute_global_address.lb[0].id
  port_range            = "443"
  target                = google_compute_target_https_proxy.lb[0].id
}

resource "google_compute_url_map" "lb_redirect" {
  count       = local.has_lb ? 1 : 0
  name        = "${local.environment_name}-lb-redirect"
  description = local.ownership_description

  default_url_redirect {
    https_redirect         = true
    strip_query            = false
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
  }
}

resource "google_compute_target_http_proxy" "lb_redirect" {
  count       = local.has_lb ? 1 : 0
  name        = "${local.environment_name}-lb-redirect"
  description = local.ownership_description
  url_map     = google_compute_url_map.lb_redirect[0].id
}

resource "google_compute_global_forwarding_rule" "lb_http" {
  count                 = local.has_lb ? 1 : 0
  name                  = "${local.environment_name}-lb-http"
  description           = local.ownership_description
  labels                = local.labels
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = google_compute_global_address.lb[0].id
  port_range            = "80"
  target                = google_compute_target_http_proxy.lb_redirect[0].id
}

resource "google_dns_record_set" "lb" {
  for_each     = local.lb_dns_records
  managed_zone = each.value
  name         = "${each.key}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_global_address.lb[0].address]
}

# ---------------------------------------------------------------------------------------------------
# Calls to Internal services. A service named in the invokers of a service with internal ingress is
# attached to the environment's private network (Direct VPC egress, private-ranges-only, main.tf),
# whose subnet has Private Google Access. A private Cloud DNS zone for run.app, visible only on that
# network, answers every run.app name with the private.googleapis.com addresses, which
# private-ranges-only egress sends through the network, so Cloud Run counts the request as internal
# and the caller's other internet traffic still leaves directly. Records as Google's "Configure
# Private Google Access" page sets them for run.app: A records at the apex, a CNAME for the rest. No
# AAAA record: the subnet has no IPv6 range, and Google says IPv4 reaches the same services.
# packages/core/src/private-service-calls.ts explains the choice.
# ---------------------------------------------------------------------------------------------------

locals {
  # Invoker grants on a service with internal ingress, keyed as service_invoker_bindings (main.tf).
  private_call_bindings = {
    for key, binding in local.service_invoker_bindings : key => binding
    if var.services[binding.service_id].ingress != "public"
  }
  # Ids of the services that call an Internal service: each gets Direct VPC egress (main.tf).
  private_caller_ids        = toset([for binding in values(local.private_call_bindings) : binding.caller_id])
  has_private_service_calls = length(local.private_call_bindings) > 0

  # private.googleapis.com, 199.36.153.8/30.
  private_google_access_addresses = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]
}

resource "google_dns_managed_zone" "run_app" {
  count       = local.has_private_service_calls ? 1 : 0
  name        = "${local.environment_name}-run-app"
  dns_name    = "run.app."
  description = local.ownership_description
  labels      = local.labels
  visibility  = "private"

  private_visibility_config {
    networks {
      network_url = google_compute_network.private[0].id
    }
  }
}

resource "google_dns_record_set" "run_app" {
  count        = local.has_private_service_calls ? 1 : 0
  managed_zone = google_dns_managed_zone.run_app[0].name
  name         = "run.app."
  type         = "A"
  ttl          = 300
  rrdatas      = local.private_google_access_addresses
}

resource "google_dns_record_set" "run_app_wildcard" {
  count        = local.has_private_service_calls ? 1 : 0
  managed_zone = google_dns_managed_zone.run_app[0].name
  name         = "*.run.app."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["run.app."]
}
