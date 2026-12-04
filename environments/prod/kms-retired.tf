# The paid KMS keys (formerly kms.tf) are retired by owner free-only decision D1 (2026-12-04), but they must outlive
# this configuration change: legacy `kms:` values and the 10 noncurrent S3 object versions still need them until the
# new code is deployed and verified. An apply therefore only forgets them (destroy = false); their deletion is
# scheduled separately with a 30-day window after that verification, with owner notice (A11 in the retirement record).
# Requires Terraform >= 1.7 (removed blocks).

removed {
  from = module.kms_us

  lifecycle {
    destroy = false
  }
}

removed {
  from = module.kms_eu

  lifecycle {
    destroy = false
  }
}
