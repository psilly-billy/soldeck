terraform {
  required_version = "~> 1.10"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "7.21.0"
    }
  }

  backend "gcs" {}
}

variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "service_name" {
  type = string
}

import {
  to = google_cloud_run_v2_service.adopted
  id = "projects/${var.project_id}/locations/${var.region}/services/${var.service_name}"
}

resource "google_cloud_run_v2_service" "adopted" {
  project  = var.project_id
  location = var.region
  name     = var.service_name

  template {
    containers {
      image = "us-docker.pkg.dev/cloudrun/container/hello"
    }
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
