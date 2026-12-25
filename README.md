# MediConnect: healthcare platform for the US and EU

MediConnect brings patients, doctors, clinic staff and administrators together: visits, records, prescriptions, chat, video, payments and a careful health assistant, in separate US and EU regions. It comes as a website and as apps for Windows, Android and iPhone.

**[Website](https://mediconnect.zahidul-islam.com)** · **[Download the apps](https://github.com/Zahidulislam2222/mediconnect-hub/releases/latest)** · **[All documents](docs/README.md)** · **[What is live](docs/RELEASE-STATUS.md)**

Built and maintained by [Zahidul Islam](https://github.com/Zahidulislam2222). This repository holds the backend, the infrastructure definitions and the documents of the whole platform.

## At a glance

| | |
|---|---|
| Services | Seven, live in the US and the EU: patient, doctor, booking, communication, staff, administration, imaging |
| Apps | Website, Windows, Android, iPhone |
| Security | Sign-in with a second factor, roles and care relationship on the server, encrypted personal fields, audit records |
| Privacy | Records of EU accounts are stored in the EU; outside companies that receive data are [listed](compliance/baa-readiness.md); export and reviewed erasure; no trackers on the public pages |
| Health data standards | FHIR R4, HL7 v2, C-CDA, CDS Hooks, DICOMweb ([how far](docs/INTEROPERABILITY.md)) |
| Assistant | Approved sources, fixed emergency texts, no actions in the account, spending limit |
| Tests | 1,011 backend, 1,544 website, 166 browser, 458 Android tests ([details](docs/QUALITY-AND-TESTING.md)) |
| Targets | 1,000,000+ simultaneous users and 99.9% to 99.95% availability, with a plan and staged proof |

Accounts are by invitation and hold synthetic test data. MediConnect treats no patients, and payments run in test mode. Do not enter real health data. The steps to real care are in [law and service activation](docs/COMPLIANCE-AND-LAW.md).

## How it fits together

```mermaid
flowchart LR
    Web[Website] --> API
    Win[Windows app] --> API
    And[Android app] --> API
    Ios[iPhone app] --> API
    subgraph Region[US region and EU region, separate]
        API[Seven services on Cloud Run] --> ID[Sign-in, AWS Cognito]
        API --> DB[Records, DynamoDB]
        API --> Files[Files and scans, S3]
        API --> Live[Live chat gateway]
    end
    API --> Pay[Stripe, test mode]
    API --> AI[Assistant models]
    Web --> CMS[Articles, Strapi]
```

| Folder | Content |
|---|---|
| `backend_v2/` | Five Node.js and TypeScript services, two Python services, shared security code |
| `environments/`, `modules/` | Terraform for AWS, Google Cloud and Azure |
| `backend_v2/k8s/`, `legacy_lambdas/` | Kubernetes and Lambda definitions, kept as reference and switched off ([status](INFRASTRUCTURE-STATUS.md)) |
| `docs/`, `compliance/`, `architecture/` | Documents |

## Documents

| For | Read |
|---|---|
| Clients and decision makers | [What is live](docs/RELEASE-STATUS.md), [changes](CHANGELOG.md), [the apps](docs/APPS.md), [roadmap](docs/ROADMAP.md) |
| Law and privacy | [Law US and EU](docs/COMPLIANCE-AND-LAW.md), [privacy](docs/PRIVACY-AND-DATA.md), [vendors](compliance/baa-readiness.md), [data retention](compliance/data-retention-policy.md), [impact assessment](compliance/dpia.md) |
| Security | [Security architecture](docs/SECURITY-ARCHITECTURE.md), [incident and breach response](compliance/incident-and-breach-response.md), [report a weakness](SECURITY.md) |
| Growth and uptime | [Plan for 1,000,000+ users](docs/SCALABILITY.md), [cost model](docs/COST-AND-CAPACITY.md), [availability](docs/RELIABILITY.md), [disaster recovery](compliance/disaster-recovery.md) |
| Developers | [Getting started](docs/GETTING-STARTED.md), [architecture](docs/ARCHITECTURE.md), [API](docs/API-CONTRACTS.md), [standards](docs/INTEROPERABILITY.md), [quality](docs/QUALITY-AND-TESTING.md), [operations](docs/OPERATIONS.md) |
| Assistant and access for all | [AI rules](docs/AI-GOVERNANCE.md), [accessibility](docs/ACCESSIBILITY.md) |

## Start as a developer

```bash
cd backend_v2
npm ci
npm test
npm run lint
npm run typecheck --workspaces --if-present
npm run build --workspaces --if-present
```

Tests never reach a cloud account. [Getting started](docs/GETTING-STARTED.md) explains how to start a single service safely. From the main folder, `bash verify_app_vs_iac.sh` compares the code with the infrastructure definitions. A push to GitHub deploys nothing: releases are started by hand, compared with the reviewed version and can be taken back.

## Repositories

| Repository | Content |
|---|---|
| [mediconnect-hub](https://github.com/Zahidulislam2222/mediconnect-hub) | Website, Windows, Android and iPhone apps, downloads |
| mediconnect-infrastructure-production | This one |
| [mediconnect-cms](https://github.com/Zahidulislam2222/mediconnect-cms) | Articles and health texts |
| [mediconnect-rag](https://github.com/Zahidulislam2222/mediconnect-rag) | Knowledge search, runs locally |
| [Mediconnect-infrastructure-develop](https://github.com/Zahidulislam2222/Mediconnect-infrastructure-develop) | First version, kept for its history |

## Contact and licence

Support: **muhammadzahidulislam2222@gmail.com**, please without health records, passwords or payment data. Weaknesses: [SECURITY.md](SECURITY.md). [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT licence](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)
