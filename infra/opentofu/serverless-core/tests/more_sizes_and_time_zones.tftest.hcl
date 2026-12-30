# Bigger sizes and schedule time zones. A service or job takes up to 8 CPUs and 32Gi in the pairs
# Cloud Run accepts; a database can be large (4 vCPU, 15 GB) or xlarge (8 vCPU, 30 GB); and a
# scheduled job runs in the time zone it names, or in Etc/UTC as every job did before.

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

run "bigger_sizes_and_a_time_zone" {
  command = plan

  variables {
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "4"
        memory        = "16Gi"
        min_instances = 0
        max_instances = 2
        ingress       = "private"
      }
    }
    jobs = {
      berlin = {
        name      = "berlin"
        cpu       = "8"
        memory    = "32Gi"
        command   = []
        args      = []
        schedule  = "0 2 * * *"
        time_zone = "Europe/Berlin"
      }
      utc = {
        name     = "utc"
        cpu      = "1"
        memory   = "512Mi"
        command  = []
        args     = []
        schedule = "0 3 * * *"
      }
    }
    databases = {
      orders = {
        name                   = "orders"
        database_version       = "POSTGRES_16"
        tier                   = "large"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [{
          name       = "orders-read"
          tier       = "xlarge"
          storage_gb = 20
        }]
      }
      shop = {
        name             = "shop"
        database_version = "MYSQL_8_4"
        tier             = "xlarge"
        storage_gb       = 20
        bound_workloads  = []
      }
    }
  }

  assert {
    condition = (
      google_cloud_run_v2_service.services["api"].template[0].containers[0].resources[0].limits["cpu"] == "4" &&
      google_cloud_run_v2_service.services["api"].template[0].containers[0].resources[0].limits["memory"] == "16Gi" &&
      google_cloud_run_v2_job.jobs["berlin"].template[0].template[0].containers[0].resources[0].limits["cpu"] == "8" &&
      google_cloud_run_v2_job.jobs["berlin"].template[0].template[0].containers[0].resources[0].limits["memory"] == "32Gi"
    )
    error_message = "A service with 4 CPUs and 16Gi, and a job with 8 CPUs and 32Gi, must get exactly those limits."
  }

  assert {
    condition = (
      google_sql_database_instance.databases["orders"].settings[0].tier == "db-custom-4-15360" &&
      google_sql_database_instance.read_replicas["orders/orders-read"].settings[0].tier == "db-custom-8-30720" &&
      google_sql_database_instance.databases["shop"].settings[0].tier == "db-custom-8-30720"
    )
    error_message = "large must be db-custom-4-15360 and xlarge db-custom-8-30720, for a primary, a read replica and a MySQL database alike."
  }

  assert {
    condition = (
      google_cloud_scheduler_job.jobs["berlin"].time_zone == "Europe/Berlin" &&
      google_cloud_scheduler_job.jobs["utc"].time_zone == "Etc/UTC"
    )
    error_message = "A scheduled job runs in the time zone it names, and in Etc/UTC when it names none."
  }
}

run "refuse_memory_above_what_the_cpus_allow" {
  command = plan

  variables {
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "2"
        memory        = "16Gi"
        min_instances = 0
        max_instances = 1
        ingress       = "private"
      }
    }
  }

  expect_failures = [var.services]
}

run "refuse_too_little_memory_for_eight_cpus" {
  command = plan

  variables {
    jobs = {
      batch = {
        name    = "batch"
        cpu     = "8"
        memory  = "2Gi"
        command = []
        args    = []
      }
    }
  }

  expect_failures = [var.jobs]
}

run "refuse_four_gi_with_one_cpu" {
  command = plan

  variables {
    services = {
      api = {
        name          = "api"
        port          = 8080
        cpu           = "1"
        memory        = "4Gi"
        min_instances = 0
        max_instances = 1
        ingress       = "private"
      }
    }
  }

  expect_failures = [var.services]
}

run "refuse_a_time_zone_without_a_schedule" {
  command = plan

  variables {
    jobs = {
      manual = {
        name      = "manual"
        cpu       = "1"
        memory    = "512Mi"
        command   = []
        args      = []
        time_zone = "Europe/Berlin"
      }
    }
  }

  expect_failures = [var.jobs]
}

run "refuse_an_offset_as_a_time_zone" {
  command = plan

  variables {
    jobs = {
      nightly = {
        name      = "nightly"
        cpu       = "1"
        memory    = "512Mi"
        command   = []
        args      = []
        schedule  = "0 2 * * *"
        time_zone = "+01:00"
      }
    }
  }

  expect_failures = [var.jobs]
}

run "refuse_a_micro_read_replica" {
  command = plan

  variables {
    databases = {
      orders = {
        name                   = "orders"
        database_version       = "POSTGRES_16"
        tier                   = "large"
        storage_gb             = 20
        bound_workloads        = []
        backup_enabled         = true
        point_in_time_recovery = true
        read_replicas = [{
          name       = "orders-read"
          tier       = "micro"
          storage_gb = 20
        }]
      }
    }
  }

  expect_failures = [var.databases]
}
