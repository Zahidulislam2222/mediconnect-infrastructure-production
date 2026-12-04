module "s3_eu" {
  source = "../../modules/aws/s3"

  providers = {
    aws = aws.eu
  }

  buckets = {
    "mediconnect-consultation-recordings-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA
        },
      ]
    }

    "mediconnect-doctor-data-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA
        },
      ]
    }

    "mediconnect-ehr-records-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA/CLIA
        },
      ]
    }

    "mediconnect-medical-images-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA/ACR
        },
      ]
    }

    "mediconnect-patient-data-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA
        },
      ]
    }

    "mediconnect-prescriptions-eu" = {
      versioning         = true
      sse_algorithm      = "AES256" # S3-managed keys; paid KMS key retired 2026-12-04
      bucket_key_enabled = false    # a bucket key only reduces KMS requests; unused with S3-managed keys
      lifecycle_rules = [
        {
          id                                 = "phi-retention"
          noncurrent_version_expiration_days = 2555 # 7 years — HIPAA/DEA
        },
      ]
    }
  }
}
