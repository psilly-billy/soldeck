# Round 16 (eval-4 N1): an existing Cloud SQL instance, possibly stopped, must never get an
# incidental settings update. Cloud SQL refuses every settings change on a stopped instance except
# activation policy and deletion protection, so adding the soldeck-install label to an existing
# database used to fail an unrelated apply. The module ignores user_labels and activation_policy on
# both SQL resources; this file proves the planned values keep the labels the instance was created
# with, while other resources still receive the label.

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
    postgres = {
      name                   = "postgres"
      postgres_version       = "POSTGRES_16"
      tier                   = "small"
      storage_gb             = 10
      bound_workloads        = []
      backup_enabled         = true
      point_in_time_recovery = true
      read_replicas = [{
        name       = "postgres-read"
        tier       = "small"
        storage_gb = 10
      }]
    }
  }
  buckets = {
    assets = {
      name            = "soldeck-example-assets"
      storage_class   = "STANDARD"
      bound_workloads = []
    }
  }
}

# Created before the install label existed (mocked; nothing reaches GCP).
run "created_without_install_label" {
  command = apply

  variables {
    install_id = ""
  }

  assert {
    condition     = !contains(keys(google_sql_database_instance.databases["postgres"].settings[0].user_labels), "soldeck-install")
    error_message = "Setup: the database starts without the install label."
  }
}

# The next change after upgrading carries install_id: only resources that accept label updates get it.
run "install_label_skips_existing_databases" {
  command = plan

  variables {
    install_id = "11111111-1111-4111-8111-111111111111"
  }

  assert {
    condition     = google_storage_bucket.buckets["assets"].labels["soldeck-install"] == "11111111-1111-4111-8111-111111111111"
    error_message = "Resources that accept label updates must still receive the install label."
  }

  assert {
    condition = alltrue([
      for instance in [google_sql_database_instance.databases["postgres"], google_sql_database_instance.read_replicas["postgres/postgres-read"]] :
      !contains(keys(instance.settings[0].user_labels), "soldeck-install")
    ])
    error_message = "An existing database or replica must keep its labels: a label update on a stopped instance fails the whole apply."
  }
}
