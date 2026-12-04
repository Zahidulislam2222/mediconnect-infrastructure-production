# ── GCP Pub/Sub Topics ─────────────────────────────────────────────────────

resource "google_pubsub_topic" "iot_health_sync" {
  name    = "iot-health-sync"
  project = var.gcp_project_id

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_pubsub_topic" "video_call_analytics" {
  name    = "video-call-analytics"
  project = var.gcp_project_id

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

# ── GCP Healthcare API ────────────────────────────────────────────────────

resource "google_healthcare_dataset" "main" {
  name     = "mediconnect-main"
  location = "us-east1"
  project  = var.gcp_project_id
}

resource "google_healthcare_dicom_store" "xray_archive" {
  name    = "xray-archive"
  dataset = google_healthcare_dataset.main.id
}

# Finding #2: EU Healthcare API for GDPR compliance
resource "google_healthcare_dataset" "eu" {
  name     = "mediconnect-eu"
  location = "europe-west3"
  project  = var.gcp_project_id
}

resource "google_healthcare_dicom_store" "xray_archive_eu" {
  name    = "xray-archive"
  dataset = google_healthcare_dataset.eu.id
}

# ── GCP Cloud Storage Buckets ─────────────────────────────────────────────

resource "google_storage_bucket" "cloudbuild" {
  name                        = "mediconnect-analytics_cloudbuild"
  location                    = "US"
  project                     = var.gcp_project_id
  uniform_bucket_level_access = true

  retention_policy {
    retention_period = 2592000 # 30 days
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }

  lifecycle {
    ignore_changes = [lifecycle_rule]
  }
}

resource "google_storage_bucket" "medical_images" {
  name                        = "mediconnect-medical-images"
  location                    = "US"
  project                     = var.gcp_project_id
  uniform_bucket_level_access = true

  retention_policy {
    retention_period = 220752000 # 7 years (HIPAA retention)
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }

  lifecycle {
    ignore_changes = [lifecycle_rule]
  }
}

# ── GCP Artifact Registry ─────────────────────────────────────────────────

# ── GCP Artifact Registry (requires billing) ──────────────────────────────

resource "google_artifact_registry_repository" "mediconnect_repo" {
  count         = var.gcp_billing_enabled ? 1 : 0
  repository_id = "mediconnect-repo"
  location      = "us-central1"
  format        = "DOCKER"
  project       = var.gcp_project_id

  cleanup_policy_dry_run = false
  dynamic "cleanup_policies" {
    for_each = { for policy in jsondecode(file("${path.module}/config/artifact-retention.json")) : policy.name => policy }
    content {
      id     = cleanup_policies.key
      action = upper(cleanup_policies.value.action.type)
      condition {
        tag_state             = upper(cleanup_policies.value.condition.tagState)
        older_than            = try(cleanup_policies.value.condition.olderThan, null)
        tag_prefixes          = try(cleanup_policies.value.condition.tagPrefixes, null)
        package_name_prefixes = try(cleanup_policies.value.condition.packageNamePrefixes, null)
      }
    }
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

# EU images live in the EU region: Cloud Run in europe-west3 pulls from the same location free of charge, while a pull
# from us-central1 is billed as cross-continent transfer (Artifact Registry pricing, read 2026-12-04; owner free-only rule).
resource "google_artifact_registry_repository" "mediconnect_repo_eu" {
  count         = var.gcp_billing_enabled ? 1 : 0
  repository_id = "mediconnect-repo-eu"
  location      = "europe-west3"
  format        = "DOCKER"
  project       = var.gcp_project_id

  cleanup_policy_dry_run = false
  dynamic "cleanup_policies" {
    for_each = { for policy in jsondecode(file("${path.module}/config/artifact-retention.json")) : policy.name => policy }
    content {
      id     = cleanup_policies.key
      action = upper(cleanup_policies.value.action.type)
      condition {
        tag_state             = upper(cleanup_policies.value.condition.tagState)
        older_than            = try(cleanup_policies.value.condition.olderThan, null)
        tag_prefixes          = try(cleanup_policies.value.condition.tagPrefixes, null)
        package_name_prefixes = try(cleanup_policies.value.condition.packageNamePrefixes, null)
      }
    }
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

# ── GCP Secret Manager (requires billing) ─────────────────────────────────
# Note: These store AWS credentials — Phase 2 finding #1 recommends
# migrating to Workload Identity Federation instead

resource "google_secret_manager_secret" "aws_access_key_id" {
  count     = var.gcp_billing_enabled ? 1 : 0
  secret_id = "aws_access_key_id"
  project   = var.gcp_project_id

  replication {
    auto {}
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_secret_manager_secret" "aws_secret_access_key" {
  count     = var.gcp_billing_enabled ? 1 : 0
  secret_id = "aws_secret_access_key"
  project   = var.gcp_project_id

  replication {
    auto {}
  }

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}
