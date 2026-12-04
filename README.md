<div align="center">

# CloudPulse

**Cloud-Native Distributed Job Processing & Queue Management Platform**

*Event-driven asynchronous job execution built with Node.js 22, TypeScript, React, Azure Cosmos DB, Azure Service Bus, Azure Functions, Azure SignalR, and Azure Container Apps.*

</div>

---

## Overview

**CloudPulse** lets users submit computationally intensive jobs individually or in batches, assign queue priorities (`HIGH`, `NORMAL`, `LOW`), schedule future executions, monitor live progress over Azure SignalR Serverless, cancel in-flight work cooperatively, retry failures, inspect full execution timelines, and download outputs via short-lived read-only Blob SAS URLs.

The codebase follows a **Hexagonal (Ports & Adapters)** architecture: pure domain rules live in `packages/domain` with zero cloud SDK imports, while `packages/azure-adapters` provides interchangeable **Azure Cloud** and **Zero-Credential Local** adapters.

---

## Live Deployment (Azure)

| Service | Live Endpoint / Resource | Notes |
| :--- | :--- | :--- |
| **Web Dashboard** | https://cloudpulse-web.happyforest-3dee41b6.eastasia.azurecontainerapps.io | Azure Container Apps (`Consumption`, scale-to-zero) |
| **REST API** | https://cloudpulse-api.happyforest-3dee41b6.eastasia.azurecontainerapps.io | Express + JWT + Key Vault + Managed Identity |
| **API Health** | https://cloudpulse-api.happyforest-3dee41b6.eastasia.azurecontainerapps.io/health | Verifies live `cosmos`, `servicebus`, `azure` blob, `signalr` providers |
| **Ops Functions** | `cloudpulse-func-ops-k2h3o4` | `outboxDispatcher` (Cosmos Change Feed) + `dlqMonitor` (`High`/`Normal`/`Low`) |
| **Worker Functions** | `cloudpulse-func-{high,normal,low}-k2h3o4` | Isolated priority Service Bus consumers (`Y1` Consumption) |

> **Cold-Start Note:** Container Apps (`minReplicas: 0`) and Azure Functions (`Y1` Consumption) scale to zero when idle to minimize cost, so the first request after inactivity may take a few seconds to warm up.

---

## Architecture Flow

```text
React SPA (apps/web)
   │  HTTPS REST + Idempotency-Key + JWT
   ▼
Express API (apps/api · Azure Container Apps)
   │  Atomic Transactional Batch (JOB + OUTBOX)
   ▼
Azure Cosmos DB (NoSQL · PK: /userId)
   │  Cosmos DB Change Feed (leases container)
   ▼
OutboxDispatcher (Azure Functions · ops profile)
   │  Publish / Schedule (messageId = outboxId, Duplicate Detection ON)
   ▼
Azure Service Bus Standard (Topic: jobs-dispatch)
   ├── sub-high   ──▶ Worker Function (high profile, concurrency 8)
   ├── sub-normal ──▶ Worker Function (normal profile, concurrency 4)
   ├── sub-low    ──▶ Worker Function (low profile, concurrency 2)
   └── $deadletterqueue ──▶ DLQMonitor Function (ops profile)
         │
         ├── Read / Write deterministic outputs ──▶ Azure Blob Storage (uploads / outputs)
         └── Best-effort status push ──▶ Azure SignalR Service (Serverless) ──▶ TanStack Query UI
```

---

## Core Features

### 1. Five Background Job Processors (`packages/processors`)
| Processor | `jobType` | Capabilities |
| :--- | :--- | :--- |
| **PDF Processing** | `PDF_PROCESSING` | Metadata extraction (`pageCount`, dimensions, title/author) and configurable diagonal watermarking (`pdf-lib`). |
| **Image Compression** | `IMAGE_COMPRESSION` | JPEG, PNG, and WebP compression, alpha transparency preservation, `maxWidth` resizing, EXIF stripping, and output-size regression guard (`sharp`). |
| **CSV Processing** | `CSV_PROCESSING` | Record normalization, validation, deduplication, and numeric column aggregation. |
| **Bulk Email Simulation** | `BULK_EMAIL_SIMULATION` | Simulated SMTP delivery tracking, throttling, and configurable transient failure rates. |
| **File Transformation** | `FILE_TRANSFORMATION` | Bidirectional conversion across JSON, NDJSON, CSV, Base64, and TXT formats. |

### 2. Distributed Systems Guarantees
- **Transactional Outbox Pattern**: `POST /api/v1/jobs` and `POST /api/v1/jobs/:id/retry` persist `JOB` and `OUTBOX` documents in a single Cosmos DB Transactional Batch; the Change Feed `OutboxDispatcher` is the sole Service Bus publisher.
- **At-Least-Once Delivery + Idempotent Outcomes**: Combines Service Bus duplicate detection, submission `Idempotency-Key` deduplication (`sub_<sha256>`), deterministic output paths (`outputs/{userId}/{jobId}/result.{ext}`), and Cosmos DB `_etag` optimistic concurrency. *(Never claims exactly-once execution.)*
- **Execution Leases & Fencing (`leaseEpoch`)**: Monotonic `leaseEpoch` + `executionId` + periodic lease/lock renewal prevent stale or crashed workers from overwriting newer runs.
- **Retries, Cancellation & DLQ**: Jittered exponential backoff scheduling, cooperative in-flight cancellation (`AbortController` + checkpoints), graceful worker draining on `SIGTERM`, and automated `$deadletterqueue` state reconciliation.

### 3. Security & Observability
- **Authentication & RBAC**: `bcryptjs` password hashing, short-lived JWT access tokens, rotating `HttpOnly` refresh cookies with reuse detection, and `USER` / `ADMIN` role enforcement.
- **Validation & Storage**: Zod request validation, MIME + magic-byte upload inspection (up to 25 MB), and 5-minute read-only Blob SAS download URLs.
- **Cloud Security & Telemetry**: `DefaultAzureCredential` Managed Identity, Azure Key Vault (`SECRETS_PROVIDER=keyvault`), Pino structured logging with secret redaction, and Azure Monitor / Application Insights OpenTelemetry (`@azure/monitor-opentelemetry`).

### 4. SaaS Dashboard (`apps/web`)
13 responsive views built with React, Tailwind CSS, TanStack Query, React Router, and Recharts (dark/light mode + real-time SignalR/SSE cache invalidation):
- Landing, Sign In, Register
- Operations Overview, Submit Job (Single & Batch), All Jobs (search, filters, sorting, pagination), Job Details & Execution Timeline
- Queues Monitor, Workers Health & Capacity, Execution Analytics, Dead-Letter Queue, User Settings, and Admin Console

---

## Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 18, TypeScript, Tailwind CSS v4, TanStack Query, React Router, Recharts, `@microsoft/signalr` |
| **Backend API** | Node.js 22, Express, TypeScript, Zod, JWT, `bcryptjs`, Multer, Helmet, Rate Limiter |
| **Workers** | Azure Functions v4 (`@azure/functions-extensions-servicebus`), `pdf-lib`, `sharp` |
| **Azure Cloud** | Cosmos DB (NoSQL Serverless / Free Tier 1000 RU/s), Service Bus Standard, Blob Storage (Hot LRS), SignalR (`Free_F1` Serverless), Key Vault (Standard), Application Insights, Container Apps (Consumption scale-to-zero), Azure Functions (`Y1`) |
| **DevOps & Testing** | Docker, Docker Compose, Azure Bicep, GitHub Actions, Vitest, Supertest, Playwright |

---

## Repository Layout

```text
cloudpulse/
├── apps/
│   ├── api/                 # Express REST API, auth, job submission, SAS minting, SignalR negotiate / SSE
│   ├── worker/              # Azure Functions v4 triggers, OutboxDispatcher, DLQMonitor, localDevRunner
│   └── web/                 # React SPA dashboard + CloudPulse SVG branding
├── packages/
│   ├── domain/              # Pure TS entities, JobStateMachine, errors, backoff math, port interfaces
│   ├── processors/          # IJobProcessor implementations & ProcessorRegistry
│   ├── azure-adapters/      # Cosmos, Service Bus, Blob, SignalR, Key Vault & Local dev adapters
│   └── telemetry/           # Pino structured logger & Azure Monitor OpenTelemetry exporter
├── infra/bicep/             # Modular Bicep templates (full stack + existing-infra compute overlay)
├── scripts/                 # Automated Azure deployment scripts (deploy-azure.ps1, deploy-existing-azure.ps1)
├── .github/workflows/       # CI (lint, build, Vitest, Playwright) & CD (Bicep, ACR, ACA, Functions)
├── tests/e2e/               # Playwright end-to-end tests
└── docs/                    # ARCHITECTURE.md, API.md, DEPLOYMENT.md
```

---

## Getting Started

### Option 1: Local Development (No Azure Credentials Required)
```bash
npm install
cp .env.example .env
npm run build
```

Run in three terminals:
```bash
npm run dev:api      # http://localhost:4000
npm run dev:worker   # Local outbox + priority queue worker
npm run dev:web      # http://localhost:5173
```

### Option 2: Docker Compose
```bash
docker compose up --build
```
- Web UI: `http://localhost:8080`
- API Health: `http://localhost:4000/health`

### Option 3: Deploy to Azure
See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for full details.

```powershell
# Authenticate Azure CLI (device-code flow avoids Windows WAM broker hangs)
az login --use-device-code

# Deploy full stack from scratch (Bicep + ACR + ACA + 4 Azure Functions)
.\scripts\deploy-azure.ps1 -ResourceGroup rg-cloudpulse-prod -Location eastasia

# Or deploy compute onto existing Azure Cosmos/ServiceBus/Storage/SignalR/KeyVault resources
.\scripts\deploy-existing-azure.ps1 -ResourceGroup rg-cloudpulse -Location eastasia
```

> Both scripts automatically detect local Docker to build & push ACR images when remote ACR Tasks (`az acr build`) are restricted, and include `Microsoft.Azure.Functions.ExtensionBundle` `[4.*, 5.0.0)` for Cosmos DB Change Feed & Service Bus bindings.

---

## Testing & Verification

```bash
npm run lint       # ESLint check across all workspaces
npm run build      # TypeScript project build + Vite production bundle
npm test           # Vitest unit & Supertest integration tests (19 suites, 84 tests)
npm run test:e2e   # Playwright end-to-end suite
```

---

## Documentation
- [System Architecture & Distributed Guarantees](docs/ARCHITECTURE.md)
- [REST & Realtime API Reference](docs/API.md)
- [Local, Docker & Azure Deployment Guide](docs/DEPLOYMENT.md)
