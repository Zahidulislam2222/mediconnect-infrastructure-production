# Application access; applied live 2026-12-11 with the owner's approval (put-role-policy, same documents).
# Index and batch calls the doctor and communication services make that their roles did not allow (found live and by
# the code-versus-role audit of 2026-12-11: T3-10, T7-26, T8-86). One new inline policy per role; the existing inline
# policies are not changed. Not granted here on purpose: doctor-payouts (its handler is not routed) and the patient
# role's chat-connections ticket clean-up (needs a narrower code path first, T8-87).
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
          # Chat delivery looks up the recipient's open connections.
          actions   = ["dynamodb:Query"]
          resources = ["mediconnect-chat-connections/index/UserIdIndex"]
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
    Statement = [for grant in each.value.grants : {
      Effect = "Allow"
      Action = grant.actions
      Resource = flatten([
        for prefix in local.service_runtime_table_arn_prefixes : [for resource in grant.resources : "${prefix}/${resource}"]
      ])
    }]
  })
}
