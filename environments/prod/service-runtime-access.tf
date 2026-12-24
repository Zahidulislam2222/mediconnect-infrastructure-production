# Application access; applied live 2026-12-11 with the owner's approval (put-role-policy, same documents).
# Index and batch calls the doctor and communication services make that their roles did not allow (found live and by
# the code-versus-role audit of 2026-12-11: T3-10, T7-26, T8-86). One new inline policy per role; the existing inline
# policies are not changed. Not granted here on purpose: doctor-payouts (its handler is not routed, T3-11).
# T8-87 (applied live 2026-12-12 with the owner's approval, put-role-policy, same document): patient erasure removes the subject's own WebSocket connection rows (index query + one
# conditional delete per row); the patient role gets no Scan or BatchWriteItem there and may never write or delete a
# sign-in ticket (ticket#*), which the table TTL on ticketExpiresAt removes. The same policy adds the two stores the
# erasure also searches and the role lacked: EU recordings and the US analytics dead-letter prefixes.
# Applied live 2026-12-24 with the owner's approval (put-role-policy, same documents): the subscription read of the
# communication role, the data key of the admin role, the account check of the patient role and the imaging role's policy.
locals {
  service_runtime_table_arn_prefixes = [
    for region in [data.aws_region.booking_runtime_us.name, data.aws_region.booking_runtime_eu.name] :
    "arn:aws:dynamodb:${region}:${data.aws_caller_identity.booking_runtime.account_id}:table"
  ]
  service_runtime_access = {
    "mediconnect-doctor-role" = {
      policy = "t310-doctor-runtime-table-access"
      grants = [
        {
          # Prescription lists (patient and doctor views), medication reconciliation, refill and cancel billing
          # look-ups, doctor erasure sweeps.
          actions = ["dynamodb:Query"]
          resources = [
            "mediconnect-prescriptions/index/PatientIndex",
            "mediconnect-prescriptions/index/DoctorIndex",
            "mediconnect-transactions/index/PatientIndex",
            "mediconnect-transactions/index/DoctorIndex",
          ]
        },
        {
          # Doctor erasure removes the doctor's own graph rows in batches.
          actions   = ["dynamodb:BatchWriteItem"]
          resources = ["mediconnect-graph-data"]
        },
      ]
    }
    "mediconnect-comm-role" = {
      policy = "t726-comm-chat-connection-index"
      grants = [
        {
          # Chat delivery looks up the recipient's open connections. Sending to them (execute-api:ManageConnections) and
          # removing a dead one come from this role's older inline policy MediConnect-CommService-Strict (live, not in Terraform).
          actions   = ["dynamodb:Query"]
          resources = ["mediconnect-chat-connections/index/UserIdIndex"]
        },
        {
          # The plan of the assistant user; without it every member gets the free limit.
          actions   = ["dynamodb:GetItem"]
          resources = ["mediconnect-subscriptions"]
        },
      ]
    }
    "mediconnect-admin-role" = {
      policy = "admin-runtime-access"
      grants = [
        {
          # Readable names on the admin pages: the shared data key, never the prescription signing key.
          actions = ["ssm:GetParameter"]
          arns    = local.crypto_key_arns["data"]
        },
      ]
    }
    "mediconnect-staff-role" = {
      policy = "staff-directory-names"
      grants = [
        {
          # Doctors' names in the staff directory (T8-115, owner decision 2026-12-24): the data key, never the signing key.
          actions = ["ssm:GetParameter"]
          arns    = local.crypto_key_arns["data"]
        },
      ]
    }
    "mediconnect-patient-role" = {
      policy = "t887-patient-erasure-access"
      grants = [
        {
          # Erasure finds the subject's own WebSocket connection rows.
          actions   = ["dynamodb:Query"]
          resources = ["mediconnect-chat-connections/index/UserIdIndex"]
        },
        {
          # Erasure deletes those rows one by one (the code also requires userId = subject).
          actions   = ["dynamodb:DeleteItem"]
          resources = ["mediconnect-chat-connections"]
          condition = { "ForAllValues:StringNotLike" = { "dynamodb:LeadingKeys" = ["ticket#*"] } }
        },
        {
          # Never a sign-in ticket, whatever another policy allows (defence in depth).
          effect    = "Deny"
          actions   = ["dynamodb:DeleteItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:BatchWriteItem"]
          resources = ["mediconnect-chat-connections"]
          condition = { "ForAnyValue:StringLike" = { "dynamodb:LeadingKeys" = ["ticket#*"] } }
        },
        {
          # EU consultation recordings: list and delete every version under recordings/<appointment>/.
          actions   = ["s3:ListBucketVersions"]
          arns      = [module.s3_eu.bucket_arns["mediconnect-consultation-recordings-eu"]]
          condition = { "StringLike" = { "s3:prefix" = ["recordings/*"] } }
        },
        {
          actions = ["s3:DeleteObjectVersion"]
          arns    = ["${module.s3_eu.bucket_arns["mediconnect-consultation-recordings-eu"]}/recordings/*"]
        },
        {
          # US analytics dead-letter store: failed rows the legacy stream-to-BigQuery function wrote (DLQ_BUCKET).
          actions   = ["s3:ListBucketVersions"]
          arns      = [module.s3_us.bucket_arns["mediconnect-datalake-950110266426"]]
          condition = { "StringLike" = { "s3:prefix" = ["failed/*", "failed-inserts/*"] } }
        },
        {
          actions = ["s3:GetObjectVersion", "s3:DeleteObjectVersion"]
          arns = [
            "${module.s3_us.bucket_arns["mediconnect-datalake-950110266426"]}/failed/*",
            "${module.s3_us.bucket_arns["mediconnect-datalake-950110266426"]}/failed-inserts/*",
          ]
        },
        {
          # A new consent and a Blue Button link are stored together with a check that the account is still open. One ARN for
          # both regions, as in this role's older policies: its inline policies may hold 10,240 characters in total and are
          # nearly full. Put the next permission of this role into a managed policy.
          actions = ["dynamodb:ConditionCheckItem"]
          arns    = ["arn:aws:dynamodb:*:${data.aws_caller_identity.booking_runtime.account_id}:table/mediconnect-patients"]
        },
      ]
    }
    "mediconnect-dicom-role" = {
      policy = "dicom-runtime-access"
      grants = [
        {
          # The account state before an upload.
          actions   = ["dynamodb:GetItem"]
          resources = ["mediconnect-patients"]
        },
        {
          # The list of a person's studies: written with every upload, read by search, view and delete.
          actions   = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
          resources = ["mediconnect-dicom-studies"]
        },
        {
          # Open and delete a stored scan and its preview.
          actions = ["s3:GetObject", "s3:DeleteObject"]
          arns = [
            "${module.s3_us.bucket_arns["mediconnect-medical-images"]}/patient/*",
            "${module.s3_eu.bucket_arns["mediconnect-medical-images-eu"]}/patient/*",
          ]
        },
      ]
    }
  }
}

resource "aws_iam_role_policy" "service_runtime_tables" {
  for_each = local.service_runtime_access
  name     = each.value.policy
  role     = each.key
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [for grant in each.value.grants : merge({
      Effect = try(grant.effect, "Allow")
      Action = grant.actions
      Resource = concat(flatten([
        for prefix in local.service_runtime_table_arn_prefixes : [for resource in try(grant.resources, []) : "${prefix}/${resource}"]
      ]), try(grant.arns, []))
    }, try({ Condition = grant.condition }, {}))]
  })

  lifecycle {
    precondition {
      # try() above would silently drop a misspelt key (an unconditional DeleteItem would allow ticket deletes).
      condition = alltrue([for grant in each.value.grants :
        length(setsubtract(keys(grant), ["actions", "resources", "arns", "condition", "effect"])) == 0
        && length(concat(try(grant.resources, []), try(grant.arns, []))) > 0
        && contains(["Allow", "Deny"], try(grant.effect, "Allow"))
      ])
      error_message = "Each grant may use only actions, resources, arns, condition and effect, and needs at least one resource."
    }
  }
}
