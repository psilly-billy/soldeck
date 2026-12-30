# A Cloud SQL for MySQL database is the same `databases` entry as a PostgreSQL one, told apart by its
# version. MySQL recovers to a point in time from its binary log (the provider refuses
# point_in_time_recovery_enabled on MySQL), spells the IAM login flag with an underscore, and has none
# of the PostgreSQL-only flags. A PostgreSQL database beside it keeps exactly what it had.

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
}

variables {
  project_id      = "example-project"
  region          = "us-central1"
  organization_id = "example-org"
  environment_id  = "example-env"
  databases = {
    shop = {
      name                   = "shop"
      database_version       = "MYSQL_8_4"
      tier                   = "small"
      storage_gb             = 10
      bound_workloads        = []
      availability_type      = "REGIONAL"
      backup_enabled         = true
      backup_retention_count = 5
      point_in_time_recovery = true
      iam_auth_enabled       = true
      max_connections        = 500
      read_replicas = [{
        name       = "shop-read"
        tier       = "small"
        storage_gb = 10
      }]
    }
    orders = {
      name                   = "orders"
      database_version       = "POSTGRES_16"
      tier                   = "small"
      storage_gb             = 10
      bound_workloads        = []
      backup_enabled         = true
      point_in_time_recovery = true
      iam_auth_enabled       = true
      max_connections        = 200
      log_min_duration_ms    = 500
      pg_stat_statements     = true
    }
  }
}

run "mysql_primary_and_replica" {
  command = plan

  assert {
    condition     = google_sql_database_instance.databases["shop"].database_version == "MYSQL_8_4" && google_sql_database_instance.read_replicas["shop/shop-read"].database_version == "MYSQL_8_4"
    error_message = "The MySQL primary and its read replica must be created with the chosen MySQL version."
  }

  assert {
    condition = (
      google_sql_database_instance.databases["shop"].settings[0].backup_configuration[0].binary_log_enabled == true &&
      google_sql_database_instance.databases["shop"].settings[0].backup_configuration[0].point_in_time_recovery_enabled == null &&
      google_sql_database_instance.databases["shop"].settings[0].backup_configuration[0].transaction_log_retention_days == 5
    )
    error_message = "MySQL point-in-time recovery must turn on binary logging (which its read replica needs), keep the log for the retention, and never set point_in_time_recovery_enabled."
  }

  assert {
    condition = alltrue([
      for instance in [google_sql_database_instance.databases["shop"], google_sql_database_instance.read_replicas["shop/shop-read"]] :
      tomap({ for flag in instance.settings[0].database_flags : flag.name => flag.value }) == tomap({
        "cloudsql_iam_authentication" = "on"
        "max_connections"             = "500"
      })
    ])
    error_message = "MySQL instances get the underscore IAM flag and the connection limit, and none of the PostgreSQL-only flags."
  }

  assert {
    condition = alltrue([
      for instance in [google_sql_database_instance.databases["shop"], google_sql_database_instance.read_replicas["shop/shop-read"]] :
      instance.settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY" && instance.settings[0].ip_configuration[0].ipv4_enabled == false && instance.settings[0].edition == "ENTERPRISE"
    ])
    error_message = "MySQL instances keep private networking only, encrypted connections only and the Enterprise edition."
  }

  assert {
    condition = (
      google_sql_database_instance.databases["orders"].settings[0].backup_configuration[0].point_in_time_recovery_enabled == true &&
      google_sql_database_instance.databases["orders"].settings[0].backup_configuration[0].binary_log_enabled == null
    )
    error_message = "A PostgreSQL database keeps point_in_time_recovery_enabled and never sets the binary log."
  }

  assert {
    condition = tomap({
      for flag in google_sql_database_instance.databases["orders"].settings[0].database_flags : flag.name => flag.value
      }) == tomap({
      "cloudsql.iam_authentication" = "on"
      "max_connections"             = "200"
      "log_min_duration_statement"  = "500"
      "pg_stat_statements.track"    = "top"
    })
    error_message = "A PostgreSQL database keeps exactly the flags it had, with the dotted IAM flag."
  }
}

run "mysql_refuses_postgres_only_flags" {
  command = plan

  variables {
    databases = {
      shop = {
        name             = "shop"
        database_version = "MYSQL_8_0"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = []
        database_flags   = { work_mem = "4096" }
      }
    }
  }

  expect_failures = [var.databases]
}

run "mysql_refuses_slow_query_logging" {
  command = plan

  variables {
    databases = {
      shop = {
        name                = "shop"
        database_version    = "MYSQL_8_0"
        tier                = "small"
        storage_gb          = 10
        bound_workloads     = []
        log_min_duration_ms = 100
      }
    }
  }

  expect_failures = [var.databases]
}

run "mysql_refuses_unoffered_version" {
  command = plan

  variables {
    databases = {
      shop = {
        name             = "shop"
        database_version = "MYSQL_5_7"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = []
      }
    }
  }

  expect_failures = [var.databases]
}

run "mysql_connection_limit_range" {
  command = plan

  variables {
    databases = {
      shop = {
        name             = "shop"
        database_version = "MYSQL_8_4"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = []
        max_connections  = 100001
      }
    }
  }

  expect_failures = [var.databases]
}
