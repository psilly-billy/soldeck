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

run "serverless_core" {
  command = plan

  variables {
    services = {
      api = {
        name            = "api"
        port            = 8080
        cpu             = "1"
        memory          = "512Mi"
        min_instances   = 0
        max_instances   = 5
        ingress         = "private"
        max_concurrency = 17
        request_timeout = "45s"
      }
    }
    jobs = {
      cleanup = {
        name     = "cleanup"
        cpu      = "1"
        memory   = "512Mi"
        command  = []
        args     = []
        schedule = "0 3 * * *"
      }
      manual = {
        name    = "manual"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
    databases = {
      postgres = {
        name             = "postgres"
        database_version = "POSTGRES_16"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = ["api"]
      }
    }
    secrets = {
      config = {
        name            = "config"
        bound_workloads = ["api"]
      }
    }
    buckets = {
      assets = {
        name            = "soldeck-example-assets"
        storage_class   = "STANDARD"
        bound_workloads = ["api"]
      }
    }
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["api"].template[0].max_instance_request_concurrency == 17 &&
      google_cloud_run_v2_service.services["api"].template[0].timeout == "45s"
    )
    error_message = "Explicit concurrency and timeout must be applied to the Cloud Run revision template."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["api"].template[0].containers[0].resources[0].cpu_idle == true &&
      google_cloud_run_v2_service.services["api"].template[0].scaling[0].min_instance_count == 0
    )
    error_message = "Services must use request-based CPU (cpu_idle = true) and keep the requested minimum of zero instances."
  }

  assert {
    condition = alltrue([
      for labels in [
        google_cloud_run_v2_service.services["api"].labels,
        google_cloud_run_v2_job.jobs["cleanup"].labels,
        google_sql_database_instance.databases["postgres"].settings[0].user_labels,
        google_secret_manager_secret.secrets["config"].labels,
        google_storage_bucket.buckets["assets"].labels,
        google_compute_global_address.private_services[0].labels,
      ] : labels["managed-by"] == "soldeck" && labels["soldeck-org"] == var.organization_id && labels["soldeck-env"] == var.environment_id
    ])
    error_message = "Every resource with GCP label support must carry the Soldeck ownership labels."
  }

  assert {
    condition = alltrue([
      for labels in [
        google_cloud_run_v2_service.services["api"].labels,
        google_sql_database_instance.databases["postgres"].settings[0].user_labels,
        google_storage_bucket.buckets["assets"].labels,
      ] : !contains(keys(labels), "soldeck-install")
    ])
    error_message = "Without install_id the module must not add the soldeck-install label, so existing callers plan as before."
  }

  assert {
    condition = (
      !google_sql_database_instance.databases["postgres"].settings[0].ip_configuration[0].ipv4_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" &&
      google_cloud_run_v2_service.services["api"].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY" &&
      length(google_service_networking_connection.private_services) == 1
    )
    error_message = "The bound Service must use private VPC egress and the Database must use Private Service Access with ENCRYPTED_ONLY TLS."
  }

  assert {
    condition     = length(google_cloud_scheduler_job.jobs) == 1 && google_cloud_scheduler_job.jobs["cleanup"].schedule == "0 3 * * *"
    error_message = "Only Jobs with a schedule should have a Cloud Scheduler job."
  }

  assert {
    condition     = google_storage_bucket_iam_member.runtime["assets/service/api"].role == "roles/storage.objectUser"
    error_message = "The bound workload runtime identity should receive object permissions scoped to the Bucket."
  }

  assert {
    condition = (
      length(google_service_account.runtime) == 3 &&
      google_service_account.runtime["service/api"].account_id == "sdw-${substr(sha256("${var.organization_id}/${var.environment_id}/service/api"), 0, 26)}" &&
      google_service_account.runtime["job/cleanup"].account_id == "sdw-${substr(sha256("${var.organization_id}/${var.environment_id}/job/cleanup"), 0, 26)}" &&
      google_service_account.runtime["service/api"].account_id != google_service_account.runtime["job/cleanup"].account_id &&
      length(google_service_account.scheduler) == 1 &&
      contains(keys(google_service_account.scheduler), "cleanup") &&
      google_cloud_run_v2_job_iam_member.scheduler["cleanup"].role == "roles/run.invoker"
    )
    error_message = "Each service and job must have its own 30-char sdw- runtime account, and only scheduled jobs get dedicated scheduler accounts."
  }

  assert {
    condition = (
      !google_sql_database_instance.databases["postgres"].deletion_protection &&
      !google_sql_database_instance.databases["postgres"].settings[0].deletion_protection_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].availability_type == "ZONAL" &&
      google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize &&
      google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize_limit == 0 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].start_time == "03:00" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 7 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retention_unit == "COUNT" &&
      !google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].transaction_log_retention_days == 0 &&
      length(google_sql_database_instance.databases["postgres"].settings[0].database_flags) == 0
    )
    error_message = "A legacy database spec should receive the Cloud SQL defaults."
  }

  assert {
    condition     = length(google_cloud_run_v2_service_iam_member.public_invoker) == 0
    error_message = "A service without allow_unauthenticated must not grant allUsers the invoker role."
  }
}

run "public_service_grants_all_users_invoker" {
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

  assert {
    condition = (
      toset(keys(google_cloud_run_v2_service_iam_member.public_invoker)) == toset(["web"]) &&
      google_cloud_run_v2_service_iam_member.public_invoker["web"].member == "allUsers" &&
      google_cloud_run_v2_service_iam_member.public_invoker["web"].role == "roles/run.invoker" &&
      google_cloud_run_v2_service_iam_member.public_invoker["web"].name == "web" &&
      google_cloud_run_v2_service_iam_member.public_invoker["web"].location == var.region &&
      google_cloud_run_v2_service.services["web"].ingress == "INGRESS_TRAFFIC_ALL" &&
      google_cloud_run_v2_service.services["api"].ingress == "INGRESS_TRAFFIC_ALL"
    )
    error_message = "Only the Public service gets the allUsers invoker grant; an Authenticated service keeps all ingress without it."
  }
}

run "cpu_always_allocated_only_when_asked" {
  command = plan

  variables {
    services = {
      worker = {
        name                 = "worker"
        port                 = 5678
        cpu                  = "1"
        memory               = "2Gi"
        min_instances        = 0
        max_instances        = 1
        ingress              = "public"
        cpu_always_allocated = true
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

  assert {
    condition = (
      google_cloud_run_v2_service.services["worker"].template[0].containers[0].resources[0].cpu_idle == false &&
      google_cloud_run_v2_service.services["api"].template[0].containers[0].resources[0].cpu_idle == true
    )
    error_message = "Only a service that asks for CPU between requests gets it (cpu_idle = false); every other keeps request-based CPU."
  }
}

run "deployed_revision_name_kept_only_when_set" {
  command = plan

  variables {
    services = {
      deployed = {
        name          = "deployed"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "private"
        revision      = "deployed-6603e169d9648"
      }
      fresh = {
        name          = "fresh"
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
      google_cloud_run_v2_service.services["deployed"].template[0].revision == "deployed-6603e169d9648" &&
      google_cloud_run_v2_service.services["fresh"].template[0].revision == null
    )
    error_message = "A service keeps the revision name the runner passes; without one, Cloud Run names the new revision."
  }
}

run "reject_unauthenticated_without_public_ingress" {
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
        ingress               = "private"
        allow_unauthenticated = true
      }
    }
  }

  expect_failures = [var.services]
}

run "protected_regional_database" {
  command = plan

  variables {
    database_deletion_protection = true
    databases = {
      postgres = {
        name                     = "postgres"
        database_version         = "POSTGRES_16"
        tier                     = "small"
        storage_gb               = 20
        bound_workloads          = []
        availability_type        = "REGIONAL"
        preferred_zone           = "us-central1-a"
        backup_start_time        = "09:35"
        backup_retention_count   = 15
        point_in_time_recovery   = true
        disk_autoresize          = true
        disk_autoresize_limit_gb = 50
        iam_auth_enabled         = true
        max_connections          = 50
        log_min_duration_ms      = 1000
        pg_stat_statements       = false
      }
    }
  }

  assert {
    condition = (
      google_sql_database_instance.databases["postgres"].deletion_protection &&
      google_sql_database_instance.databases["postgres"].settings[0].deletion_protection_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].availability_type == "REGIONAL" &&
      google_sql_database_instance.databases["postgres"].settings[0].location_preference[0].zone == "us-central1-a" &&
      google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize &&
      google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize_limit == 50 &&
      google_sql_database_instance.databases["postgres"].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].transaction_log_retention_days == 7 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].start_time == "09:35" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 15 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retention_unit == "COUNT"
    )
    error_message = "A Protected Environment should apply deletion protection (OpenTofu and GCP) and custom settings."
  }

  assert {
    condition = tomap({
      for flag in google_sql_database_instance.databases["postgres"].settings[0].database_flags : flag.name => flag.value
      }) == tomap({
      "cloudsql.iam_authentication" = "on"
      "log_min_duration_statement"  = "1000"
      "max_connections"             = "50"
      "pg_stat_statements.track"    = "none"
    })
    error_message = "Provider flags must use the Cloud SQL names and Google API string values."
  }
}

run "downgrade_deletion_protection" {
  command = plan

  variables {
    database_deletion_protection = false
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        availability_type      = "REGIONAL"
        point_in_time_recovery = true
      }
    }
  }

  assert {
    condition = (
      !google_sql_database_instance.databases["postgres"].deletion_protection &&
      !google_sql_database_instance.databases["postgres"].settings[0].deletion_protection_enabled
    )
    error_message = "Downgrading a Protected Environment to Standard must disable both OpenTofu and GCP deletion protection."
  }
}

run "pitr_short_retention_clamps_transaction_logs" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "micro"
        storage_gb             = 10
        bound_workloads        = []
        availability_type      = "ZONAL"
        backup_enabled         = true
        backup_retention_count = 3
        point_in_time_recovery = true
      }
    }
  }

  assert {
    condition = (
      google_sql_database_instance.databases["postgres"].settings[0].tier == "db-f1-micro" &&
      google_sql_database_instance.databases["postgres"].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 3 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retention_unit == "COUNT" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].transaction_log_retention_days == 3
    )
    error_message = "PITR transaction log retention days must not exceed retained backups."
  }
}

run "pitr_seven_backups_retention" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        availability_type      = "ZONAL"
        backup_enabled         = true
        backup_retention_count = 7
        point_in_time_recovery = true
      }
    }
  }

  assert {
    condition = (
      google_sql_database_instance.databases["postgres"].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retained_backups == 7 &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings[0].retention_unit == "COUNT" &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].transaction_log_retention_days == 7
    )
    error_message = "PITR with 7 retained backups must configure 7 days of transaction logs and COUNT snapshot retention."
  }
}

run "backups_and_autoresize_disabled_with_flags" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                     = "postgres"
        database_version         = "POSTGRES_18"
        tier                     = "medium"
        storage_gb               = 100
        bound_workloads          = []
        availability_type        = "ZONAL"
        backup_enabled           = false
        point_in_time_recovery   = false
        disk_autoresize          = false
        disk_autoresize_limit_gb = 0
        iam_auth_enabled         = false
        log_min_duration_ms      = -1
        pg_stat_statements       = true
      }
    }
  }

  assert {
    condition = (
      google_sql_database_instance.databases["postgres"].settings[0].tier == "db-custom-2-7680" &&
      !google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize &&
      google_sql_database_instance.databases["postgres"].settings[0].disk_autoresize_limit == 0 &&
      !google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].enabled &&
      length(google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].backup_retention_settings) == 0 &&
      !google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].point_in_time_recovery_enabled &&
      google_sql_database_instance.databases["postgres"].settings[0].backup_configuration[0].transaction_log_retention_days == 0
    )
    error_message = "Disabled backups and disabled auto-resize must omit retention settings and keep limit at 0."
  }

  assert {
    condition = tomap({
      for flag in google_sql_database_instance.databases["postgres"].settings[0].database_flags : flag.name => flag.value
      }) == tomap({
      "log_min_duration_statement" = "-1"
      "pg_stat_statements.track"   = "top"
    })
    error_message = "Explicit slow query disable (-1) and statement tracking (top) must map cleanly without IAM flag."
  }
}

run "reject_regional_micro" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "micro"
        storage_gb             = 10
        bound_workloads        = []
        availability_type      = "REGIONAL"
        point_in_time_recovery = true
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_regional_without_pitr" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        availability_type      = "REGIONAL"
        point_in_time_recovery = false
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_pitr_without_backups" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                   = "postgres"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = false
        point_in_time_recovery = true
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_wrong_region_zone" {
  command = plan

  variables {
    databases = {
      postgres = {
        name             = "postgres"
        database_version = "POSTGRES_16"
        tier             = "small"
        storage_gb       = 20
        bound_workloads  = []
        preferred_zone   = "europe-west1-a"
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_disk_limit_when_autoresize_disabled" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                     = "postgres"
        database_version         = "POSTGRES_16"
        tier                     = "small"
        storage_gb               = 20
        bound_workloads          = []
        disk_autoresize          = false
        disk_autoresize_limit_gb = 50
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_disk_limit_below_storage" {
  command = plan

  variables {
    databases = {
      postgres = {
        name                     = "postgres"
        database_version         = "POSTGRES_16"
        tier                     = "small"
        storage_gb               = 40
        bound_workloads          = []
        disk_autoresize          = true
        disk_autoresize_limit_gb = 25
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_unsupported_tier_and_version" {
  command = plan

  variables {
    databases = {
      postgres = {
        name             = "postgres"
        database_version = "POSTGRES_12"
        tier             = "huge"
        storage_gb       = 20
        bound_workloads  = []
      }
    }
  }

  expect_failures = [var.databases]
}

run "secret_env_injection_and_reserved_collisions" {
  command = plan

  variables {
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "private"
      }
    }
    jobs = {
      migrate = {
        name    = "migrate"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
    secrets = {
      db_pass = {
        name            = "db-password"
        bound_workloads = ["api", "migrate"]
        has_value       = true
        version         = "3"
      }
      empty_secret = {
        name            = "empty-key"
        bound_workloads = ["api"]
        has_value       = false
      }
      reserved_port = {
        name            = "port"
        bound_workloads = ["api", "migrate"]
        has_value       = true
        version         = "1"
      }
      escaped_port_twin = {
        name            = "soldeck-secret-port"
        bound_workloads = ["api", "migrate"]
        has_value       = true
        version         = "2"
      }
      reserved_job_var = {
        name            = "cloud-run-task-index"
        bound_workloads = ["api", "migrate"]
        has_value       = true
        version         = "4"
      }
    }
  }

  assert {
    condition = (
      toset([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.name]) == toset(["DB_PASSWORD", "SOLDECK_SECRET_PORT", "SOLDECK_SECRET_SOLDECK_SECRET_PORT", "SOLDECK_SECRET_CLOUD_RUN_TASK_INDEX"]) &&
      toset([for e in google_cloud_run_v2_job.jobs["migrate"].template[0].template[0].containers[0].env : e.name]) == toset(["DB_PASSWORD", "SOLDECK_SECRET_PORT", "SOLDECK_SECRET_SOLDECK_SECRET_PORT", "SOLDECK_SECRET_CLOUD_RUN_TASK_INDEX"])
    )
    error_message = "Populated bound secrets must be injected with injective escaping (preventing port/soldeck-secret-port and CLOUD_RUN_* collisions) while empty secrets wait for a value."
  }

  assert {
    condition = (
      one([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "DB_PASSWORD"]) == "3" &&
      one([for e in google_cloud_run_v2_job.jobs["migrate"].template[0].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "DB_PASSWORD"]) == "3"
    )
    error_message = "Mounted secrets must pin the exact Secret Manager version instead of latest."
  }
}

run "per_workload_least_privilege_isolation" {
  command = plan

  variables {
    services = {
      svc_a = {
        name          = "svc-a"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 2
        ingress       = "private"
      }
      svc_b = {
        name          = "svc-b"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 2
        ingress       = "private"
      }
    }
    jobs = {
      job_sched = {
        name     = "job-sched"
        cpu      = "1"
        memory   = "512Mi"
        command  = []
        args     = []
        schedule = "0 4 * * *"
      }
      job_manual = {
        name    = "job-manual"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
    secrets = {
      secret_s = {
        name            = "secret-s"
        bound_workloads = ["svc-a"]
        has_value       = true
        version         = "1"
      }
    }
    buckets = {
      bucket_b = {
        name            = "soldeck-bucket-b"
        storage_class   = "STANDARD"
        bound_workloads = ["job-sched"]
      }
    }
  }

  assert {
    condition = (
      toset(keys(google_secret_manager_secret_iam_member.runtime)) == toset(["secret_s/service/svc_a"]) &&
      length(google_cloud_run_v2_service.services["svc_a"].template[0].containers[0].env) == 1 &&
      length(google_cloud_run_v2_service.services["svc_b"].template[0].containers[0].env) == 0 &&
      length(google_cloud_run_v2_job.jobs["job_sched"].template[0].template[0].containers[0].env) == 0
    )
    error_message = "Workload A must receive Secret S IAM + env injection while unbound Workload B and jobs receive neither."
  }

  assert {
    condition = (
      toset(keys(google_storage_bucket_iam_member.runtime)) == toset(["bucket_b/job/job_sched"]) &&
      toset(keys(google_service_account.scheduler)) == toset(["job_sched"]) &&
      toset(keys(google_cloud_run_v2_job_iam_member.scheduler)) == toset(["job_sched"]) &&
      google_service_account.runtime["service/svc_a"].account_id != google_service_account.runtime["service/svc_b"].account_id &&
      google_service_account.runtime["job/job_sched"].account_id != google_service_account.runtime["job/job_manual"].account_id
    )
    error_message = "Bucket IAM and Cloud Scheduler invoker permissions must be strictly isolated to the bound job."
  }
}

run "reject_ambiguous_service_and_job_names" {
  command = plan

  variables {
    services = {
      svc_dup = {
        name          = "shared-name"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 1
        ingress       = "private"
      }
    }
    jobs = {
      job_dup = {
        name    = "shared-name"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
  }

  expect_failures = [google_service_account.runtime]
}

run "empty_environment" {
  command = plan

  assert {
    condition     = length(google_compute_network.private) == 0 && length(google_service_account.runtime) == 0 && length(output.native_names) == 0 && length(output.database_read_replicas) == 0
    error_message = "An empty Environment should provision no shared infrastructure."
  }
}

run "managed_read_replicas_with_pitr_and_protection" {
  command = plan

  variables {
    database_deletion_protection = true
    databases = {
      primary_db = {
        name                     = "orders-primary"
        database_version         = "POSTGRES_16"
        tier                     = "small"
        storage_gb               = 20
        bound_workloads          = []
        availability_type        = "REGIONAL"
        backup_enabled           = true
        point_in_time_recovery   = true
        iam_auth_enabled         = true
        disk_autoresize          = true
        disk_autoresize_limit_gb = 40
        read_replicas = [
          {
            name       = "orders-read-local"
            tier       = "small"
            storage_gb = 20
          },
          {
            name              = "orders-read-west"
            region            = "us-west1"
            tier              = "medium"
            storage_gb        = 50
            availability_type = "REGIONAL"
          },
        ]
      }
    }
  }

  assert {
    condition = (
      google_sql_database_instance.databases["primary_db"].name == "orders-primary" &&
      output.native_names["primary_db"] == "orders-primary" &&
      toset(keys(google_sql_database_instance.read_replicas)) == toset(["primary_db/orders-read-local", "primary_db/orders-read-west"]) &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-local"].master_instance_name == "orders-primary" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-local"].region == "us-central1" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-local"].settings[0].tier == "db-custom-1-3840" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-local"].settings[0].availability_type == "ZONAL" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-west"].master_instance_name == "orders-primary" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-west"].region == "us-west1" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-west"].settings[0].tier == "db-custom-2-7680" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-west"].settings[0].availability_type == "REGIONAL" &&
      google_sql_database_instance.read_replicas["primary_db/orders-read-west"].settings[0].disk_autoresize_limit == 50
    )
    error_message = "Managed read replicas must keep primary addresses unchanged, reference master_instance_name, default region/availability, and respect tier/storage."
  }

  assert {
    condition = alltrue([
      for key in ["primary_db/orders-read-local", "primary_db/orders-read-west"] : (
        google_sql_database_instance.read_replicas[key].deletion_protection &&
        google_sql_database_instance.read_replicas[key].settings[0].deletion_protection_enabled &&
        !google_sql_database_instance.read_replicas[key].settings[0].ip_configuration[0].ipv4_enabled &&
        google_sql_database_instance.read_replicas[key].settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" &&
        google_sql_database_instance.read_replicas[key].settings[0].user_labels["managed-by"] == "soldeck" &&
        google_sql_database_instance.read_replicas[key].settings[0].user_labels["soldeck-primary-resource"] == "primary_db" &&
        length(google_sql_database_instance.read_replicas[key].settings[0].backup_configuration) == 0 &&
        contains([for f in google_sql_database_instance.read_replicas[key].settings[0].database_flags : "${f.name}=${f.value}"], "cloudsql.iam_authentication=on")
      )
    ])
    error_message = "Managed read replicas must enforce private networking, ENCRYPTED_ONLY TLS, deletion protection, ownership labels, inherited IAM auth, and no backup configuration."
  }

  assert {
    condition = (
      output.database_read_replicas["primary_db/orders-read-local"].name == "orders-read-local" &&
      output.database_read_replicas["primary_db/orders-read-west"].region == "us-west1"
    )
    error_message = "database_read_replicas output must expose each planned read replica."
  }
}

run "reject_replica_without_pitr" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = false
        read_replicas = [
          {
            name       = "orders-read-1"
            tier       = "small"
            storage_gb = 20
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_replica_micro_tier" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "orders-read-1"
            tier       = "micro"
            storage_gb = 20
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_replica_storage_below_primary" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 30
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "orders-read-1"
            tier       = "small"
            storage_gb = 20
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_duplicate_replica_and_primary_names" {
  command = plan

  variables {
    databases = {
      primary_a = {
        name                   = "db-a"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "db-b"
            tier       = "small"
            storage_gb = 20
          },
        ]
      }
      primary_b = {
        name             = "db-b"
        database_version = "POSTGRES_16"
        tier             = "small"
        storage_gb       = 20
        bound_workloads  = []
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_replica_invalid_region" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "orders-read-1"
            region     = "not_a_region"
            tier       = "small"
            storage_gb = 20
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "bound_job_and_unbound_service_vpc_isolation" {
  command = plan

  variables {
    services = {
      unbound_web = {
        name          = "unbound-web"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 2
        ingress       = "public"
      }
    }
    jobs = {
      db_migrator = {
        name    = "db-migrator"
        cpu     = "1"
        memory  = "512Mi"
        command = ["npm", "run", "migrate"]
        args    = []
      }
      unbound_cron = {
        name    = "unbound-cron"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
    databases = {
      primary_db = {
        name             = "app-db"
        database_version = "POSTGRES_17"
        tier             = "small"
        storage_gb       = 20
        bound_workloads  = ["db-migrator"]
      }
    }
  }

  assert {
    condition = (
      length(google_cloud_run_v2_job.jobs["db_migrator"].template[0].template[0].vpc_access) == 1 &&
      google_cloud_run_v2_job.jobs["db_migrator"].template[0].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY" &&
      length(google_cloud_run_v2_job.jobs["unbound_cron"].template[0].template[0].vpc_access) == 0 &&
      length(google_cloud_run_v2_service.services["unbound_web"].template[0].vpc_access) == 0
    )
    error_message = "Only workloads bound to a managed database must receive private VPC egress."
  }
}

run "replica_inherits_flags_and_disabled_autoresize" {
  command = plan

  variables {
    database_deletion_protection = false
    databases = {
      primary_db = {
        name                     = "analytics-primary"
        database_version         = "POSTGRES_18"
        tier                     = "medium"
        storage_gb               = 40
        bound_workloads          = []
        availability_type        = "ZONAL"
        backup_enabled           = true
        point_in_time_recovery   = true
        disk_autoresize          = false
        disk_autoresize_limit_gb = 0
        iam_auth_enabled         = true
        max_connections          = 200
        log_min_duration_ms      = 500
        pg_stat_statements       = true
        read_replicas = [
          {
            name              = "analytics-ro-1"
            region            = "europe-west1"
            tier              = "small"
            storage_gb        = 60
            availability_type = "ZONAL"
          },
        ]
      }
    }
  }

  assert {
    condition = (
      !google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].deletion_protection &&
      !google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].settings[0].deletion_protection_enabled &&
      !google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].settings[0].disk_autoresize &&
      google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].settings[0].disk_autoresize_limit == 0 &&
      google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].database_version == "POSTGRES_18" &&
      google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].settings[0].disk_size == 60
    )
    error_message = "Replica must inherit PostgreSQL version, deletion protection off, and disabled disk autoresize."
  }

  assert {
    condition = tomap({
      for flag in google_sql_database_instance.read_replicas["primary_db/analytics-ro-1"].settings[0].database_flags : flag.name => flag.value
      }) == tomap({
      "cloudsql.iam_authentication" = "on"
      "log_min_duration_statement"  = "500"
      "max_connections"             = "200"
      "pg_stat_statements.track"    = "top"
    })
    error_message = "Replica must inherit all typed primary database flags."
  }
}

run "reject_replica_colliding_with_own_primary_and_duplicates" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "orders-primary"
            tier       = "small"
            storage_gb = 20
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_duplicate_replica_names_on_same_primary" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name                   = "orders-primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [
          {
            name       = "orders-ro"
            tier       = "small"
            storage_gb = 20
          },
          {
            name       = "orders-ro"
            tier       = "medium"
            storage_gb = 30
          },
        ]
      }
    }
  }

  expect_failures = [var.databases]
}

run "reject_invalid_flag_and_backup_window" {
  command = plan

  variables {
    databases = {
      primary_db = {
        name              = "orders-primary"
        database_version  = "POSTGRES_16"
        tier              = "small"
        storage_gb        = 20
        bound_workloads   = []
        backup_start_time = "24:00"
        max_connections   = 13
      }
    }
  }

  expect_failures = [var.databases]
}

run "no_database_networking_for_workload_only_env" {
  command = plan

  variables {
    services = {
      web = {
        name          = "web"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 2
        ingress       = "public"
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 0 &&
      length(google_compute_subnetwork.private) == 0 &&
      length(google_compute_global_address.private_services) == 0 &&
      length(google_service_networking_connection.private_services) == 0
    )
    error_message = "Environments without databases must not provision private VPC/PSA networking."
  }
}


run "protected_database_override_and_custom_flags" {
  command = plan
  variables {
    databases = {
      primary = {
        name                   = "primary"
        database_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 20
        bound_workloads        = []
        point_in_time_recovery = true
        deletion_protection    = true
        database_flags         = { work_mem = "64", maintenance_work_mem = "1024" }
        read_replicas          = [{ name = "reader", tier = "small", storage_gb = 20 }]
      }
    }
  }

  assert {
    condition = alltrue([
      for instance in [google_sql_database_instance.databases["primary"], google_sql_database_instance.read_replicas["primary/reader"]] :
      instance.deletion_protection && instance.settings[0].deletion_protection_enabled &&
      contains([for flag in instance.settings[0].database_flags : "${flag.name}=${flag.value}"], "work_mem=64") &&
      contains([for flag in instance.settings[0].database_flags : "${flag.name}=${flag.value}"], "maintenance_work_mem=1024")
    ])
    error_message = "The primary and replica must inherit custom flags and per-database protection."
  }
}

run "public_external_database_does_not_create_vpc" {
  command = plan
  variables {
    services = {
      web = {
        name                   = "web", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        cloud_sql_instances    = ["example-project:us-central1:external"]
        external_database_json = "{}"
      }
    }
    jobs = {
      job = {
        name                   = "job", cpu = "1", memory = "512Mi", command = [], args = []
        cloud_sql_instances    = ["example-project:us-central1:external"]
        external_database_json = "{}"
      }
    }
  }

  assert {
    condition = (
      length(google_compute_network.private) == 0 &&
      one(one(one(google_cloud_run_v2_service.services["web"].template[0].volumes).cloud_sql_instance).instances) == "example-project:us-central1:external" &&
      one(google_cloud_run_v2_job.jobs["job"].template[0].template[0].containers[0].volume_mounts).mount_path == "/cloudsql" &&
      contains([for env in google_cloud_run_v2_service.services["web"].template[0].containers[0].env : env.name], "SOLDECK_EXTERNAL_DATABASES")
    )
    error_message = "Public external databases must mount the Cloud SQL socket and inject metadata without creating a VPC."
  }
}

run "edited_job_and_bucket_settings" {
  command = plan

  variables {
    jobs = {
      report = {
        name         = "report", cpu = "1", memory = "512Mi", command = [], args = []
        env          = [{ name = "MODE", value = "full" }, { name = "LEVEL", value = "2" }]
        max_retries  = 1
        task_timeout = "900s"
      }
      plain = {
        name = "plain", cpu = "1", memory = "512Mi", command = [], args = []
      }
    }
    buckets = {
      media = {
        name                                  = "soldeck-example-media"
        storage_class                         = "STANDARD"
        bound_workloads                       = []
        labels                                = { team = "web", "managed-by" = "someone-else" }
        versioning                            = true
        public_access_prevention              = "inherited"
        lifecycle_delete_after_days           = 30
        lifecycle_noncurrent_versions_to_keep = 3
      }
      plain = {
        name            = "soldeck-example-plain"
        storage_class   = "STANDARD"
        bound_workloads = []
      }
    }
  }

  expect_failures = [var.buckets]
}

run "edited_job_and_bucket_settings_applied" {
  command = plan

  variables {
    jobs = {
      report = {
        name         = "report", cpu = "1", memory = "512Mi", command = [], args = []
        env          = [{ name = "MODE", value = "full" }, { name = "LEVEL", value = "2" }]
        max_retries  = 1
        task_timeout = "900s"
      }
      plain = {
        name = "plain", cpu = "1", memory = "512Mi", command = [], args = []
      }
    }
    buckets = {
      media = {
        name                                  = "soldeck-example-media"
        storage_class                         = "STANDARD"
        bound_workloads                       = []
        labels                                = { team = "web" }
        versioning                            = true
        public_access_prevention              = "inherited"
        lifecycle_delete_after_days           = 30
        lifecycle_noncurrent_versions_to_keep = 3
      }
      plain = {
        name            = "soldeck-example-plain"
        storage_class   = "STANDARD"
        bound_workloads = []
      }
    }
  }

  assert {
    condition = (
      google_cloud_run_v2_job.jobs["report"].template[0].template[0].max_retries == 1 &&
      google_cloud_run_v2_job.jobs["report"].template[0].template[0].timeout == "900s" &&
      toset([for e in google_cloud_run_v2_job.jobs["report"].template[0].template[0].containers[0].env : "${e.name}=${e.value}"]) == toset(["MODE=full", "LEVEL=2"]) &&
      length(google_cloud_run_v2_job.jobs["plain"].template[0].template[0].containers[0].env) == 0
    )
    error_message = "Job env vars, retries and task timeout must reach the Cloud Run Job template."
  }

  assert {
    condition = (
      google_storage_bucket.buckets["media"].labels["team"] == "web" &&
      google_storage_bucket.buckets["media"].labels["managed-by"] == "soldeck" &&
      google_storage_bucket.buckets["media"].public_access_prevention == "inherited" &&
      google_storage_bucket.buckets["media"].versioning[0].enabled == true &&
      length(google_storage_bucket.buckets["media"].lifecycle_rule) == 2 &&
      google_storage_bucket.buckets["plain"].public_access_prevention == "enforced" &&
      length(google_storage_bucket.buckets["plain"].lifecycle_rule) == 0
    )
    error_message = "Bucket labels, public access prevention, versioning and lifecycle rules must follow the spec; defaults stay enforced and unmanaged."
  }
}

run "install_id_labels_resources_but_not_revision_templates" {
  command = plan

  variables {
    install_id = "0b5f3c1e-7d2a-4c11-9e8b-2f4a6d8c0e13"
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 2
        ingress       = "private"
      }
    }
    jobs = {
      cleanup = {
        name     = "cleanup"
        cpu      = "1"
        memory   = "512Mi"
        command  = []
        args     = []
        schedule = "0 3 * * *"
      }
    }
    databases = {
      postgres = {
        name             = "postgres"
        database_version = "POSTGRES_16"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = ["api"]
      }
    }
    secrets = {
      config = {
        name            = "config"
        bound_workloads = ["api"]
      }
    }
    buckets = {
      assets = {
        name            = "soldeck-example-assets"
        storage_class   = "STANDARD"
        bound_workloads = ["api"]
        labels          = { team = "web" }
      }
    }
  }

  assert {
    condition = alltrue([
      for labels in [
        google_cloud_run_v2_service.services["api"].labels,
        google_cloud_run_v2_job.jobs["cleanup"].labels,
        google_sql_database_instance.databases["postgres"].settings[0].user_labels,
        google_secret_manager_secret.secrets["config"].labels,
        google_storage_bucket.buckets["assets"].labels,
        google_compute_global_address.private_services[0].labels,
      ] : labels["soldeck-install"] == var.install_id && labels["managed-by"] == "soldeck" && labels["soldeck-env"] == var.environment_id
    ])
    error_message = "With install_id every labelled resource must carry soldeck-install next to the ownership labels."
  }

  assert {
    condition = (
      !contains(keys(google_cloud_run_v2_service.services["api"].template[0].labels), "soldeck-install") &&
      !contains(keys(google_cloud_run_v2_job.jobs["cleanup"].template[0].labels), "soldeck-install") &&
      !strcontains(google_service_account.runtime["service/api"].description, "soldeck-install")
    )
    error_message = "Revision templates and descriptions keep the original ownership labels, so the install label never rolls out a revision."
  }
}

run "service_plain_env_and_kept_outside_env" {
  command = plan

  variables {
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 3
        ingress       = "private"
        env           = [{ name = "NODE_ENV", value = "production" }, { name = "LOG_LEVEL", value = "info" }]
        kept_env = [
          { name = "FEATURE_X", value = "on" },
          { name = "API_KEY", secret = "projects/example-project/secrets/console-key", version = "2" },
        ]
      }
      plain = {
        name          = "plain"
        port          = 8080
        cpu           = "1"
        memory        = "512Mi"
        min_instances = 0
        max_instances = 1
        ingress       = "private"
      }
    }
    secrets = {
      db_pass = {
        name            = "db-password"
        bound_workloads = ["api"]
        has_value       = true
        version         = "3"
      }
    }
  }

  assert {
    condition = toset([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.name]) == toset([
      "NODE_ENV", "LOG_LEVEL", "DB_PASSWORD", "FEATURE_X", "API_KEY",
    ])
    error_message = "A service gets its plain variables, its bound Secrets and the variables kept from outside Soldeck."
  }

  assert {
    condition = (
      one([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.value if e.name == "FEATURE_X"]) == "on" &&
      one([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].secret if e.name == "API_KEY"]) == "projects/example-project/secrets/console-key" &&
      one([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "API_KEY"]) == "2"
    )
    error_message = "A variable set outside Soldeck is passed back exactly as it was, value or secret reference."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.services["plain"].template[0].containers[0].env) == 0
    error_message = "A service without variables gets no env blocks, so it plans exactly as before."
  }
}

run "reject_service_env_reserved_name" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        env  = [{ name = "K_SERVICE", value = "x" }]
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_service_env_named_like_bound_secret" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        env  = [{ name = "DB_PASSWORD", value = "plain" }]
      }
    }
    secrets = {
      db_pass = { name = "db-password", bound_workloads = ["api"], has_value = true, version = "3" }
    }
  }

  expect_failures = [google_cloud_run_v2_service.services]
}

run "secret_chosen_variable_name_per_workload" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
      }
    }
    jobs = {
      migrate = { name = "migrate", cpu = "1", memory = "512Mi", command = [], args = [] }
    }
    secrets = {
      key = {
        name      = "app-encryption-key", bound_workloads = ["api", "migrate"], has_value = true, version = "2"
        variables = { api = "N8N_ENCRYPTION_KEY" }
      }
    }
  }

  assert {
    condition = (
      [for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.name] == ["N8N_ENCRYPTION_KEY"] &&
      one([for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "N8N_ENCRYPTION_KEY"]) == "2" &&
      [for e in google_cloud_run_v2_job.jobs["migrate"].template[0].template[0].containers[0].env : e.name] == ["APP_ENCRYPTION_KEY"]
    )
    error_message = "A chosen variable name applies to its own workload only; another bound workload keeps the default name."
  }
}

run "reject_secret_variable_name_reserved" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
      }
    }
    secrets = {
      key = { name = "app-key", bound_workloads = ["api"], has_value = true, version = "1", variables = { api = "K_SERVICE" } }
    }
  }

  expect_failures = [var.secrets]
}

run "reject_secret_variable_name_for_unbound_workload" {
  command = plan

  variables {
    secrets = {
      key = { name = "app-key", bound_workloads = ["api"], has_value = true, version = "1", variables = { web = "APP_KEY" } }
    }
  }

  expect_failures = [var.secrets]
}

run "reject_service_env_named_like_chosen_secret_variable" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
        env  = [{ name = "DATABASE_URL", value = "plain" }]
      }
    }
    secrets = {
      url = { name = "shop-database-url", bound_workloads = ["api"], has_value = true, version = "1", variables = { api = "DATABASE_URL" } }
    }
  }

  expect_failures = [google_cloud_run_v2_service.services]
}

run "service_invoker_grants_and_address" {
  command = plan

  variables {
    services = {
      api = {
        name = "shop-api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public"
      }
      worker = {
        name     = "shop-worker", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public"
        invokers = ["shop-api", "deleted-service"]
      }
      other = {
        name = "other", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private"
      }
    }
    jobs = {
      shop_api_job = { name = "shop-job", cpu = "1", memory = "512Mi", command = [], args = [] }
    }
  }

  assert {
    condition = (
      toset(keys(google_cloud_run_v2_service_iam_member.service_invoker)) == toset(["worker/service/api"]) &&
      google_cloud_run_v2_service_iam_member.service_invoker["worker/service/api"].name == "shop-worker" &&
      google_cloud_run_v2_service_iam_member.service_invoker["worker/service/api"].role == "roles/run.invoker" &&
      google_cloud_run_v2_service_iam_member.service_invoker["worker/service/api"].location == var.region &&
      length(google_cloud_run_v2_service_iam_member.public_invoker) == 0 &&
      google_cloud_run_v2_service.services["worker"].ingress == "INGRESS_TRAFFIC_ALL"
    )
    error_message = "Only the named caller gets the invoker role, on the one service it may call; no public access is added."
  }

  assert {
    condition = (
      [for e in google_cloud_run_v2_service.services["api"].template[0].containers[0].env : { name = e.name, value = e.value }] == [
        { name = "SOLDECK_SERVICE_URL_SHOP_WORKER", value = "https://shop-worker-123456789012.us-central1.run.app" },
      ] &&
      length(google_cloud_run_v2_service.services["worker"].template[0].containers[0].env) == 0 &&
      length(google_cloud_run_v2_service.services["other"].template[0].containers[0].env) == 0
    )
    error_message = "The caller, and only the caller, gets the called service's address."
  }
}

run "services_may_call_each_other" {
  command = plan

  variables {
    services = {
      a = {
        name = "a", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public", invokers = ["b"]
      }
      b = {
        name = "b", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public", invokers = ["a"]
      }
    }
  }

  assert {
    condition     = toset(keys(google_cloud_run_v2_service_iam_member.service_invoker)) == toset(["a/service/b", "b/service/a"])
    error_message = "Two services that call each other each get one grant, without a cycle between them."
  }
}

run "no_project_read_without_invokers" {
  command = plan

  variables {
    services = {
      api = { name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
    }
  }

  assert {
    condition     = length(data.google_project.current) == 0 && length(google_cloud_run_v2_service_iam_member.service_invoker) == 0
    error_message = "Without callers the module reads nothing more and grants nothing."
  }
}

run "invokers_on_internal_service_are_accepted" {
  command = plan

  variables {
    services = {
      api = { name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
      worker = {
        name = "worker", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "private", invokers = ["api"]
      }
    }
  }

  assert {
    condition     = toset(keys(google_cloud_run_v2_service_iam_member.service_invoker)) == toset(["worker/service/api"])
    error_message = "An Internal service may have callers; private_service_calls.tftest.hcl checks how they reach it."
  }
}

run "reject_service_invoking_itself" {
  command = plan

  variables {
    services = {
      api = {
        name = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public", invokers = ["api"]
      }
    }
  }

  expect_failures = [var.services]
}

run "service_gets_its_own_address" {
  command = plan

  variables {
    services = {
      n8n = {
        name        = "demo-n8n", port = 5678, cpu = "1", memory = "2Gi", min_instances = 1, max_instances = 1, ingress = "public"
        env         = [{ name = "N8N_PORT", value = "5678" }]
        own_url_env = ["N8N_WEBHOOK_URL", "N8N_EDITOR_BASE_URL"]
      }
      other = { name = "other", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public" }
    }
  }

  assert {
    condition = (
      length(data.google_project.current) == 1 &&
      toset([for e in google_cloud_run_v2_service.services["n8n"].template[0].containers[0].env : { name = e.name, value = e.value }]) == toset([
        { name = "N8N_PORT", value = "5678" },
        { name = "N8N_EDITOR_BASE_URL", value = "https://demo-n8n-123456789012.us-central1.run.app" },
        { name = "N8N_WEBHOOK_URL", value = "https://demo-n8n-123456789012.us-central1.run.app" },
      ]) &&
      length(google_cloud_run_v2_service.services["other"].template[0].containers[0].env) == 0 &&
      length(google_cloud_run_v2_service_iam_member.service_invoker) == 0
    )
    error_message = "The service gets its own deterministic address in each variable it names, and no other service gets it."
  }
}

run "reject_plain_variable_named_like_own_address" {
  command = plan

  variables {
    services = {
      n8n = {
        name        = "demo-n8n", port = 5678, cpu = "1", memory = "2Gi", min_instances = 1, max_instances = 1, ingress = "public"
        env         = [{ name = "N8N_WEBHOOK_URL", value = "https://elsewhere.example" }]
        own_url_env = ["N8N_WEBHOOK_URL"]
      }
    }
  }

  expect_failures = [google_cloud_run_v2_service.services]
}

run "reject_reserved_own_address_variable" {
  command = plan

  variables {
    services = {
      api = {
        name        = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public"
        own_url_env = ["SOLDECK_SERVICE_URL_API"]
      }
    }
  }

  expect_failures = [var.services]
}

run "reject_kept_variable_named_like_service_address" {
  command = plan

  variables {
    services = {
      api = {
        name     = "api", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public"
        kept_env = [{ name = "SOLDECK_SERVICE_URL_WORKER", value = "https://elsewhere.example" }]
      }
      worker = {
        name = "worker", port = 8080, cpu = "1", memory = "512Mi", min_instances = 0, max_instances = 1, ingress = "public", invokers = ["api"]
      }
    }
  }

  expect_failures = [google_cloud_run_v2_service.services]
}
