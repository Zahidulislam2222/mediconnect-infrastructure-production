# ── GCP BigQuery Datasets + Tables ─────────────────────────────────────────

# --- Datasets (6) ---

resource "google_bigquery_dataset" "mediconnect_analytics" {
  dataset_id = "mediconnect_analytics"
  project    = var.gcp_project_id
  location   = "US"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_bigquery_dataset" "mediconnect_analytics_eu" {
  dataset_id = "mediconnect_analytics_eu"
  project    = var.gcp_project_id
  location   = "EU"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_bigquery_dataset" "mediconnect_ai" {
  dataset_id = "mediconnect_ai"
  project    = var.gcp_project_id
  location   = "US"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_bigquery_dataset" "mediconnect_ai_eu" {
  dataset_id = "mediconnect_ai_eu"
  project    = var.gcp_project_id
  location   = "EU"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_bigquery_dataset" "iot" {
  dataset_id = "iot"
  project    = var.gcp_project_id
  location   = "US"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

resource "google_bigquery_dataset" "iot_eu" {
  dataset_id = "iot_eu"
  project    = var.gcp_project_id
  location   = "EU"

  labels = {
    project     = "mediconnect"
    environment = "prod"
    managed_by  = "terraform"
  }
}

# --- Tables (10) ---
# deletion_protection = true on every table: a schema edit that is not a pure column append would otherwise make
# Terraform replace the table and lose its rows (fresh review, 2026-12-04).
# Schemas live in bigquery-schemas/*.json and must equal ANALYTICS_TABLES in backend_v2/shared/analytics-sink.ts
# (checked by backend_v2/scripts/analytics_sink_test.mjs). Columns are only ever added, at the end, as NULLABLE.

# mediconnect_analytics (US): analytics_revenue, appointments_stream, doctor_onboarding_logs
# Created live on 2026-12-04 (it was never in Terraform); adopted into state on the next owner-run apply.
import {
  to = google_bigquery_table.analytics_revenue
  id = "projects/${var.gcp_project_id}/datasets/mediconnect_analytics/tables/analytics_revenue"
}

resource "google_bigquery_table" "analytics_revenue" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics.dataset_id
  table_id            = "analytics_revenue"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/analytics_revenue.json")
}

resource "google_bigquery_table" "analytics_appointments_stream" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics.dataset_id
  table_id            = "appointments_stream"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/appointments_stream.json")
}

resource "google_bigquery_table" "analytics_doctor_onboarding_logs" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics.dataset_id
  table_id            = "doctor_onboarding_logs"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/doctor_onboarding_logs.json")
}

# mediconnect_analytics_eu: analytics_revenue, appointments_stream, doctor_onboarding_logs
resource "google_bigquery_table" "analytics_eu_revenue" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics_eu.dataset_id
  table_id            = "analytics_revenue"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/analytics_revenue.json")
}

resource "google_bigquery_table" "analytics_eu_appointments_stream" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics_eu.dataset_id
  table_id            = "appointments_stream"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/appointments_stream.json")
}

resource "google_bigquery_table" "analytics_eu_doctor_onboarding_logs" {
  dataset_id          = google_bigquery_dataset.mediconnect_analytics_eu.dataset_id
  table_id            = "doctor_onboarding_logs"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/doctor_onboarding_logs.json")
}

# iot (US): vitals_raw
resource "google_bigquery_table" "iot_vitals_raw" {
  dataset_id          = google_bigquery_dataset.iot.dataset_id
  table_id            = "vitals_raw"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/vitals_raw.json")
}

# iot_eu: vitals_raw
resource "google_bigquery_table" "iot_eu_vitals_raw" {
  dataset_id          = google_bigquery_dataset.iot_eu.dataset_id
  table_id            = "vitals_raw"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/vitals_raw.json")
}

# mediconnect_ai (US): symptom_logs
resource "google_bigquery_table" "ai_symptom_logs" {
  dataset_id          = google_bigquery_dataset.mediconnect_ai.dataset_id
  table_id            = "symptom_logs"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/symptom_logs.json")
}

# mediconnect_ai_eu: symptom_logs
resource "google_bigquery_table" "ai_eu_symptom_logs" {
  dataset_id          = google_bigquery_dataset.mediconnect_ai_eu.dataset_id
  table_id            = "symptom_logs"
  project             = var.gcp_project_id
  deletion_protection = true
  schema              = file("${path.module}/bigquery-schemas/symptom_logs.json")
}
