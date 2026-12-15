# Settings someone made outside Soldeck (Cloud Console, gcloud) on a job, a database or a bucket.
# The runner reads them from the refreshed plan and passes them back; the module must set them
# exactly as given, next to Soldeck's own, so an apply never removes them.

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
}

run "kept_outside_settings" {
  command = plan

  variables {
    jobs = {
      nightly = {
        name    = "nightly"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
        env     = [{ name = "MODE", value = "full" }]
        kept_env = [
          { name = "DEBUG", value = "1" },
          { name = "API_KEY", secret = "projects/example-project/secrets/console-key", version = "2" },
        ]
      }
      plain = {
        name    = "plain"
        cpu     = "1"
        memory  = "512Mi"
        command = []
        args    = []
      }
    }
    databases = {
      main = {
        name                   = "main"
        postgres_version       = "POSTGRES_16"
        tier                   = "small"
        storage_gb             = 10
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        database_flags         = { work_mem = "4096" }
        kept_flags             = { temp_file_limit = "1048576" }
        replica_kept_flags     = { "main-read" = { log_lock_waits = "on" } }
        read_replicas          = [{ name = "main-read", tier = "small", storage_gb = 10 }]
      }
    }
    buckets = {
      uploads = {
        name                        = "uploads-example"
        storage_class               = "STANDARD"
        bound_workloads             = []
        lifecycle_delete_after_days = 30
        kept_lifecycle_rules = [{
          action    = { type = "SetStorageClass", storage_class = "NEARLINE" }
          condition = { age = 7, matches_prefix = ["logs/"], with_state = "LIVE" }
        }]
      }
    }
  }

  assert {
    condition = toset([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.name]) == toset([
      "MODE", "DEBUG", "API_KEY",
    ])
    error_message = "A job gets its plain variables and the variables kept from outside Soldeck."
  }

  assert {
    condition = (
      one([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.value if e.name == "DEBUG"]) == "1" &&
      one([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].secret if e.name == "API_KEY"]) == "projects/example-project/secrets/console-key" &&
      one([for e in google_cloud_run_v2_job.jobs["nightly"].template[0].template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "API_KEY"]) == "2"
    )
    error_message = "A job variable set outside Soldeck is passed back exactly as it was, value or secret reference."
  }

  assert {
    condition     = length(google_cloud_run_v2_job.jobs["plain"].template[0].template[0].containers[0].env) == 0
    error_message = "A job with nothing kept plans exactly as before."
  }

  assert {
    condition = {
      for flag in google_sql_database_instance.databases["main"].settings[0].database_flags : flag.name => flag.value
      } == {
      work_mem        = "4096"
      temp_file_limit = "1048576"
    }
    error_message = "A database gets its own flags and the flags kept from outside Soldeck."
  }

  assert {
    condition = {
      for flag in google_sql_database_instance.read_replicas["main/main-read"].settings[0].database_flags : flag.name => flag.value
      } == {
      work_mem       = "4096"
      log_lock_waits = "on"
    }
    error_message = "A read replica gets the primary's flags and its own flags kept from outside Soldeck, not the primary's kept flags."
  }

  assert {
    condition     = length(google_storage_bucket.buckets["uploads"].lifecycle_rule) == 2
    error_message = "A bucket gets Soldeck's lifecycle rule and the rule kept from outside Soldeck."
  }

  assert {
    condition = (
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[0].condition).age == 30 &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[0].action).type == "Delete" &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[1].condition).age == 7 &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[1].condition).matches_prefix == tolist(["logs/"]) &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[1].condition).with_state == "LIVE" &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[1].action).type == "SetStorageClass" &&
      one(google_storage_bucket.buckets["uploads"].lifecycle_rule[1].action).storage_class == "NEARLINE"
    )
    error_message = "A lifecycle rule set outside Soldeck is passed back exactly as it was, after Soldeck's rules."
  }
}

run "soldeck_flag_wins_over_unset_flag" {
  command = plan

  variables {
    databases = {
      main = {
        name             = "main"
        postgres_version = "POSTGRES_16"
        tier             = "small"
        storage_gb       = 10
        bound_workloads  = []
        # Soldeck leaves max_connections unset: a kept value of it is not cleared by Soldeck's null.
        kept_flags = { max_connections = "250" }
      }
    }
  }

  assert {
    condition = {
      for flag in google_sql_database_instance.databases["main"].settings[0].database_flags : flag.name => flag.value
    } == { max_connections = "250" }
    error_message = "A flag Soldeck does not set is kept, even when Soldeck has a setting of that name left unset."
  }
}

run "kept_job_variable_must_be_value_or_secret" {
  command = plan

  variables {
    jobs = {
      nightly = {
        name     = "nightly"
        cpu      = "1"
        memory   = "512Mi"
        command  = []
        args     = []
        kept_env = [{ name = "BROKEN" }]
      }
    }
  }

  expect_failures = [var.jobs]
}
