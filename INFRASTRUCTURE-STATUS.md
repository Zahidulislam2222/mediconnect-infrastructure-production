# Infrastructure status

Reviewed 2026-12-25. This repository holds more infrastructure than is running. Nothing here is started by a push to GitHub.

| Part | State |
|---|---|
| Seven services on Cloud Run, US and EU | Live |
| Records, files, sign-in, messages and the chat gateway on AWS, US and EU | Live |
| Figures in BigQuery | Live |
| Website and articles on an own server | Live |
| Kubernetes on AWS, Azure and Google Cloud (`backend_v2/k8s/`, modules) | Definitions only, switched off to save cost |
| Lambda versions of old services (`legacy_lambdas/`) | Reference only |
| Event stream (Kafka) | Code present, off |
| GuardDuty and Security Hub | Definitions only |
| Deployment workflow (`.github/workflows/deploy.yml`) | Disabled on GitHub; needs a start by hand and a written cost confirmation |

## What a reader can check without any account

1. The Terraform modules and the environment that joins them.
2. The Kubernetes rules for access, network, growth and alerts.
3. The deployment workflow with tests, scans, staging and return.
4. `bash verify_app_vs_iac.sh`: does every table, bucket and setting used by the code exist in the definitions?
5. `bash verify_migration.sh`: are the reference parts complete and the deployment really off?

Do not run `terraform apply`, `destroy` or `import`, `kubectl apply` or a deployment from this repository to try it out: it changes or creates paid resources. Definitions that are not running prove no availability, no failover and no certification. Current versions are in [release status](docs/RELEASE-STATUS.md).
