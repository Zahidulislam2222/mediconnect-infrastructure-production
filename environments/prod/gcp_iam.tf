# ── GCP IAM: Service Accounts + Workload Identity ─────────────────────────

# --- Service Accounts (1 custom + 1 default compute) ---

# Custom service account for Cloud Run + data logging
resource "google_service_account" "data_logger" {
  account_id   = "data-logger"
  display_name = "data-logger"
  project      = var.gcp_project_id
}

# Default compute SA is auto-managed by Google — not imported

# Deploy identity for GitHub Actions (T8-13, 2026-12-04). Services run as data-logger; only this identity deploys.
resource "google_service_account" "deployer" {
  account_id   = "mediconnect-deployer"
  display_name = "mediconnect-deployer (CI deploys only)"
  description  = "GitHub Actions deploy identity; Cloud Run services run as data-logger"
  project      = var.gcp_project_id
}

# Least privilege (T8-13): the runtime identity holds only what the services call (BigQuery writes and load jobs,
# Vertex AI generateContent). Editor, Run/Secret Manager admin, token creation and service-account use were removed.
locals {
  gcp_runtime_roles  = ["roles/bigquery.dataEditor", "roles/bigquery.jobUser", "roles/aiplatform.user"]
  gcp_deployer_roles = ["roles/run.admin", "roles/artifactregistry.writer"]
}

resource "google_project_iam_member" "runtime" {
  for_each = toset(local.gcp_runtime_roles)
  project  = var.gcp_project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.data_logger.email}"
}

resource "google_project_iam_member" "deployer" {
  for_each = toset(local.gcp_deployer_roles)
  project  = var.gcp_project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.deployer.email}"
}

# The deployer may deploy services that run as data-logger.
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  service_account_id = google_service_account.data_logger.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployer.email}"
}

# Only this repository's workflows may sign in as the deployer (the provider also requires it).
resource "google_service_account_iam_member" "github_deployer" {
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/Zahidulislam2222/mediconnect-infrastructure-production"
}


# --- Workload Identity Pools + Providers ---

# GitHub Actions → GCP (CI/CD deploys)
resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-pool"
  display_name              = "GitHub Actions Pool"
  project                   = var.gcp_project_id
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-provider"
  display_name                       = "GitHub Actions Provider"
  project                            = var.gcp_project_id

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.actor"      = "assertion.actor"
    "attribute.repository" = "assertion.repository"
  }

  # Live 2026-12-04: this repository's main branch only, like the AWS deploy role (T8-13 review). The former
  # owner-based condition named a different account.
  attribute_condition = "attribute.repository == 'Zahidulislam2222/mediconnect-infrastructure-production' && assertion.ref == 'refs/heads/main'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

  lifecycle {
    ignore_changes = [attribute_mapping, oidc]
  }
}

# AWS → GCP (cross-cloud auth bridge)
resource "google_iam_workload_identity_pool" "aws_bridge" {
  workload_identity_pool_id = "aws-to-gcp-bridge"
  display_name              = "aws-to-gcp-bridge"
  project                   = var.gcp_project_id
}

resource "google_iam_workload_identity_pool_provider" "aws" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.aws_bridge.workload_identity_pool_id
  workload_identity_pool_provider_id = "aws-provider"
  display_name                       = "aws-provider"
  project                            = var.gcp_project_id

  attribute_condition = "assertion.account_id == '950110266426'"

  aws {
    account_id = "950110266426"
  }

  lifecycle {
    ignore_changes = [aws, attribute_mapping]
  }
}
