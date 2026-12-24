# Application key storage without a paid key service (owner free-only decision D1, 2026-12-04).
#
# The paid KMS keys formerly declared in kms.tf (prescription signer and PHI encryption, both regions) are
# replaced by SSM standard parameters, which are free:
#   /mediconnect/prod/crypto/phi_data_key              SecureString (aws/ssm key), 32-byte AES-256-GCM data key
#   /mediconnect/prod/crypto/prescription_signing_key  SecureString, RSA-2048 private key (PKCS#8 PEM)
#   /mediconnect/prod/crypto/prescription_verify_keys  String, JSON list of public keys (current, then retired)
# They exist in both regions and are created outside Terraform so key values never enter Terraform state.
# This file limits who may read them: every other role that could read a key through a broad managed policy
# gets an explicit Deny. Re-check with the IAM policy simulator after any role or policy change. IAM users (the owner's
# administrator) are not restricted here.

data "aws_caller_identity" "crypto_keys" {}
data "aws_region" "crypto_keys_us" { provider = aws.us }
data "aws_region" "crypto_keys_eu" { provider = aws.eu }

locals {
  crypto_key_parameters = {
    data    = "/mediconnect/prod/crypto/phi_data_key"
    signing = "/mediconnect/prod/crypto/prescription_signing_key"
  }
  crypto_key_regions = [data.aws_region.crypto_keys_us.name, data.aws_region.crypto_keys_eu.name]
  crypto_key_arns = {
    for kind, name in local.crypto_key_parameters : kind => [
      for region in local.crypto_key_regions :
      "arn:aws:ssm:${region}:${data.aws_caller_identity.crypto_keys.account_id}:parameter${name}"
    ]
  }

  # Readers by design: data key -> patient, doctor, booking, communication, admin, staff (doctors' names); signing key -> doctor only.
  # Roles below could read keys they do not need (IAM simulator survey 2026-12-04) and receive a Deny. The two roles
  # without "mediconnect" in the name are MediConnect's (GitHub OIDC for this repository; AKS staging service account)
  # and hold AdministratorAccess (Phase 8 least-privilege finding). The eksctl node role name is generated; no EKS
  # cluster exists (2026-12-04), so remove that entry if the node group is ever recreated under a new name.
  # Not coverable: AWSServiceRoleForAutoScaling (AWS service-linked role; customer policies cannot be attached).
  crypto_key_denied_roles = {
    "GitHubActionsRole"                                                = ["data", "signing"]
    "Azure-to-AWS-Bridge-Role"                                         = ["data", "signing"]
    "MediconnectBuildRole"                                             = ["data", "signing"]
    "MediconnectPipelineRole"                                          = ["data", "signing"]
    "eksctl-mediconnect-eks-eu-nodegrou-NodeInstanceRole-F7QXo0jgDluv" = ["data", "signing"]
    "mediconnect-azure-role-us"                                        = ["data", "signing"]
    "mediconnect-eks-pod-role"                                         = ["data", "signing"]
    "mediconnect-migration-role"                                       = ["data", "signing"]
    "mediconnect-booking-role"                                         = ["signing"]
    "mediconnect-comm-role"                                            = ["signing"]
    "mediconnect-patient-role"                                         = ["signing"]
  }
}

resource "aws_iam_role_policy" "crypto_key_scope" {
  for_each = local.crypto_key_denied_roles

  name = "mediconnect-crypto-key-scope"
  role = each.key
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [for kind in each.value : {
        Sid      = "Deny${title(kind)}Key"
        Effect   = "Deny"
        Action   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParameterHistory"]
        Resource = local.crypto_key_arns[kind]
      }],
      [{
        # Every ancestor path, the root and trailing-slash forms return the keys; no service reads by path.
        Sid      = "DenyCryptoPathReads"
        Effect   = "Deny"
        Action   = ["ssm:GetParametersByPath"]
        Resource = "*"
      }]
    )
  })
}
