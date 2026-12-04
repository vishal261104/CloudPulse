# AzureFlow — Phase 1: Revised Architecture & System Design

> **Phase:** 1 — Requirement Analysis & Architecture (Revision 2 — Addressing Review Feedback)  
> **Status:** Pending Final Architecture Approval (No implementation code written yet)  
> **Target Runtime:** Node.js 22 LTS, TypeScript 5.x, React 18/19, Azure Cloud Native

---

## 0. Summary of Architectural Revisions (Review Resolution)

1. **Single Consistent Transactional Outbox:** Eliminated direct API-to-Service-Bus publishing during job creation and manual retries. Both `POST /api/v1/jobs` and `POST /api/v1/jobs/:id/retry` write the `JOB` and `OUTBOX` documents atomically in a single **Cosmos DB Transactional Batch** inside the `jobs` container (PK: `/userId`). An Azure Functions **Cosmos DB Change Feed Outbox Dispatcher** is the sole publisher to Azure Service Bus `jobs-dispatch`.
2. **Cross-Container Execution Lease & Fencing:** Formalized a monotonic `leaseEpoch` + `executionId` + `_etag` fencing protocol bridging `idempotency_records` (PK: `/partitionKey`) and `jobs` (PK: `/userId`), handling simultaneous claims, mid-flight crashes, expired leases, and zombie worker fencing.
3. **Finalized Real-Time Architecture (Azure SignalR Serverless):** Replaced the separate `apps/realtime` Socket.IO gateway and `job-events` Service Bus topic with **Azure SignalR Service (Serverless Mode)** in production, paired with a thin `IRealtimePublisher` / `IRealtimeClient` local WebSocket/SSE dev adapter for offline Docker Compose.
4. **Verified Service Bus Lock Renewal & Timeout Hierarchy:** Documented exact Azure Functions v4 Node.js (`@azure/functions-extensions-servicebus`, `sdkBinding: true`, `autoCompleteMessages: false`, `cardinality: 'one'`) and `host.json` rules (`functionTimeout >= maxAutoLockRenewalDuration`), targeting **Flex Consumption / Elastic Premium** (avoiding Legacy Consumption's 10-minute cap), plus behavior when jobs exceed renewal or host timeout.
5. **Isolated Worker Scaling Across Priority Subscriptions:** Because `host.json` `extensions.serviceBus.maxConcurrentCalls` applies globally across all Service Bus triggers in a Function App, `apps/worker` is deployed as isolated priority worker profiles (`func-worker-high`, `func-worker-normal`, `func-worker-low`) alongside `func-platform-ops` (Outbox Dispatcher + DLQ Monitor). Concurrency values are explicitly defined as **initial baselines** subject to load-test tuning.
6. **Atomic Cosmos DB Email Uniqueness:** Eliminated the flawed cross-partition two-document lookup design. Each user is stored as a **single document** in `users` (PK: `/id`) keyed by `id = "usr_" + sha256(lowercaseEmail)` with an immutable internal `userId` claim (`ten_...`), guaranteeing atomic `409 Conflict` uniqueness and 1-RU point reads for both login and authenticated profile lookups. (All Cosmos DB IDs strictly avoid illegal characters `/`, `\`, `?`, `#`.)
7. **Container Architecture Justification:** Preserved the **5 domain containers** (`users`, `jobs`, `job_execution_events`, `workers`, `idempotency_records`) by co-locating `OUTBOX` records inside `jobs` (same `/userId` partition key), and explicitly justified **1 auxiliary infrastructure container (`leases`)** required by the Azure Functions Cosmos DB Change Feed Processor.
8. **Honest End-to-End Reliability Guarantees:** Audited every boundary from HTTP ingress through Outbox, Service Bus, Worker execution, Blob output, and SignalR push; explicitly disclaimed exactly-once execution and guaranteed WebSocket delivery.

---

## 1. Complete Architecture

**AzureFlow** is an event-driven, cloud-native distributed job processing and queue management platform built with a **Hexagonal (Ports & Adapters)** architecture.

### Core Architectural Principles

1. **Non-Blocking Ingestion:** `apps/api` never executes PDF, image, CSV, email, or file transformation workloads. It validates, persists blobs and database state atomically, and returns `202 Accepted` while the Change Feed Outbox Dispatcher asynchronously publishes to Service Bus.
2. **Database as Single Source of Truth:** Real-time notifications over Azure SignalR are strictly **best-effort cache-invalidation hints**. TanStack Query reconciles against REST APIs backed by Cosmos DB.
3. **At-Least-Once Delivery + Idempotent Outcomes (Not Exactly-Once Execution):** Service Bus delivers messages at-least-once. Workers combine monotonic lease epochs (`leaseEpoch`), deterministic output blob paths, and conditional Cosmos DB `_etag` writes so duplicate or crash-recovered executions converge safely without corrupting state.
4. **Extensible Processor Registry:** All 5 job types (`PDF_PROCESSING`, `IMAGE_COMPRESSION`, `CSV_PROCESSING`, `BULK_EMAIL_SIMULATION`, `FILE_TRANSFORMATION`) implement `IJobProcessor` registered in `ProcessorRegistry`.
5. **Cloud-First with Honest Local Parity:** Domain logic depends solely on TypeScript port interfaces (`packages/domain`). Production uses official Azure SDKs (`@azure/cosmos`, `@azure/service-bus`, `@azure/storage-blob`, `@azure/functions`, `@azure/functions-extensions-servicebus`, `@azure/keyvault-secrets`, `@azure/identity`, `@azure/monitor-opentelemetry`). Local development uses Dockerized Azurite + Azure Service Bus Emulator + explicitly labeled local adapters (`DB_PROVIDER=local`, `REALTIME_PROVIDER=local`) when Azure cloud services are unavailable.

### Consistent End-to-End Execution Flow

1. **Authenticate:** User registers/logs in via `apps/web` (`POST /api/v1/auth/login`), receiving an in-memory JWT access token (15 min) and an `httpOnly` rotating refresh token cookie (7 days).
2. **Submit Job:** Client sends `POST /api/v1/jobs` with `Idempotency-Key` and `X-Correlation-Id`.
3. **Reserve Submission Idempotency:** API creates `sub_<sha256(idempotencyKey)>` in `idempotency_records` (PK: `userId`, `status: "IN_PROGRESS"`, pre-generated `jobId`, `requestHash`, `ttl: 60`). On `409 Conflict`, API checks `requestHash` (mismatch -> `409`), `status === "COMMITTED"` (replay stored `jobId`), or checks `jobs` if `IN_PROGRESS` crashed mid-flight.
4. **Upload Input Binary:** If a file is attached, API validates magic bytes and size (<= 25 MB) and streams it to private Blob Storage (`uploads/{userId}/{jobId}/{sanitizedName}`).
5. **Atomic Job + Outbox Commit:** API executes a **Cosmos DB Transactional Batch** on `jobs` (PK: `userId`) creating both `JOB` (`status: 'QUEUED' | 'SCHEDULED'`) and `OUTBOX` (`status: 'PENDING'`), then updates `idempotency_records` to `COMMITTED` (`ttl: 86400`). API returns `202 Accepted` immediately.
6. **Outbox Dispatch (Change Feed):** `OutboxDispatcherFunction` triggers via `cosmosDBTrigger` on `jobs` (using the `leases` container), filters `docType === 'OUTBOX' && status === 'PENDING'`, checks the parent `JOB` is not `CANCELLED`, publishes (or calls `scheduleMessages`) to Service Bus Topic `jobs-dispatch` with deterministic `messageId = outboxId`, and patches `OUTBOX` to `DISPATCHED` (`ttl: 86400`).
7. **Consume & Fence:** Isolated priority worker Function Apps (`func-worker-high`, `func-worker-normal`, `func-worker-low`) receive messages using `sdkBinding: true`, `autoCompleteMessages: false`, `cardinality: 'one'`. Each worker verifies `JOB` is non-terminal, acquires/steals a fenced execution lease (`leaseEpoch`, `executionId`) in `idempotency_records`, and transitions `JOB` to `PROCESSING` via `_etag` conditional replace.
8. **Process & Renew:** `ProcessorRegistry` executes the job processor, streaming inputs/outputs and writing deterministically to `outputs/{userId}/{jobId}/result.{ext}` while periodic timers renew both the Service Bus lock (via `maxAutoLockRenewalDuration`) and the Cosmos DB execution lease.
9. **Commit & Notify:** Worker updates `JOB` to `COMPLETED` (or `RETRYING` / `FAILED` / `DEAD_LETTERED`) using `_etag` + `leaseEpoch` verification, appends to `job_execution_events`, marks the execution lease `COMPLETED`, settles the Service Bus message (`actions.complete` / `deadletter`), and pushes a best-effort delta via **Azure SignalR Serverless REST API**.
10. **UI Reconciliation:** `apps/web` receives the SignalR event, invalidates TanStack Query keys, and fetches authoritative state + short-lived read-only SAS download URLs from `apps/api`.

---

## 2. System Design Diagram

```mermaid
flowchart TB
    subgraph Client["Client Layer"]
        WEB["React SPA (apps/web)\nTailwind, TanStack Query, Recharts, SignalR Client"]
    end

    subgraph Ingress["Azure Container Apps"]
        API["Express REST API (apps/api)\nJWT Auth, Zod, Rate Limit, Multer Stream,\nSAS Signer, SignalR Negotiate"]
    end

    subgraph Realtime["Managed Real-Time PaaS"]
        SIG["Azure SignalR Service (Serverless)\nManaged WSS Connections & Fan-out"]
    end

    subgraph Data["Azure Storage & State"]
        COSMOS[("Azure Cosmos DB\n5 Domain Containers: users, jobs [JOB + OUTBOX],\njob_execution_events, workers, idempotency_records\n+ 1 Infra Container: leases")]
        BLOB[("Azure Blob Storage\nPrivate Containers: uploads / outputs")]
    end

    subgraph Messaging["Azure Service Bus (Standard/Premium, Duplicate Detection ON)"]
        TOPIC_DISPATCH["Topic: jobs-dispatch\nSQL Filters by Priority"]
        SUB_HIGH["Subscription: sub-high"]
        SUB_NORM["Subscription: sub-normal"]
        SUB_LOW["Subscription: sub-low"]
        DLQ["Native Dead-Letter Queues\n($deadletterqueue)"]
    end

    subgraph Compute["Azure Functions v4 (Flex Consumption / Elastic Premium)"]
        OPS["func-platform-ops\nOutboxDispatcher (Cosmos Change Feed)\nDLQMonitorFunction ($deadletterqueue)"]
        W_HIGH["func-worker-high\n(Isolated Scaling & Concurrency)"]
        W_NORM["func-worker-normal\n(Isolated Scaling & Concurrency)"]
        W_LOW["func-worker-low\n(Isolated Scaling & Concurrency)"]
        PROC["Shared Processor Registry\nPDF | Image | CSV | Email | Transform"]
    end

    subgraph SecurityObs["Security & Observability"]
        KV["Azure Key Vault\nManaged Identity Secrets"]
        APPINS["Azure Application Insights\nDistributed Traces, Metrics, Alerts"]
    end

    WEB -->|"HTTPS REST + Idempotency-Key"| API
    WEB <-->|"WSS (Best-Effort Invalidation)"| SIG
    WEB -->|"Short-lived Read SAS Download"| BLOB

    API -->|"Stream Upload / SAS"| BLOB
    API -->|"Atomic Batch (JOB+OUTBOX)\n& Point Reads"| COSMOS
    API -->|"Cancel Scheduled / Queue Metrics"| Messaging
    API -->|"Mint SignalR Token (/negotiate)"| SIG

    COSMOS -->|"Change Feed (via leases)"| OPS
    OPS -->|"Publish / Schedule (messageId = outboxId)"| TOPIC_DISPATCH
    DLQ -->|"Poison Message Trigger"| OPS
    OPS -->|"Mark DEAD_LETTERED"| COSMOS

    TOPIC_DISPATCH --> SUB_HIGH
    TOPIC_DISPATCH --> SUB_NORM
    TOPIC_DISPATCH --> SUB_LOW

    SUB_HIGH --> W_HIGH
    SUB_NORM --> W_NORM
    SUB_LOW --> W_LOW

    W_HIGH --> PROC
    W_NORM --> PROC
    W_LOW --> PROC

    SUB_HIGH -.->|"MaxDeliveryCount Exceeded"| DLQ
    SUB_NORM -.->|"MaxDeliveryCount Exceeded"| DLQ
    SUB_LOW -.->|"MaxDeliveryCount Exceeded"| DLQ

    PROC -->|"Read Input / Write Output"| BLOB
    W_HIGH & W_NORM & W_LOW -->|"Lease Fence & ETag State Updates"| COSMOS
    W_HIGH & W_NORM & W_LOW & OPS -->|"REST Push Notification"| SIG

    API & W_HIGH & OPS -.->|"Managed Identity"| KV
    API & W_HIGH & OPS -->|"W3C Trace Context"| APPINS
```

---

## 3. Component Responsibilities & Real-Time Decision

### Real-Time Architecture Comparison & Final Selection

| Criterion | Azure SignalR Service (Serverless Mode) — **SELECTED** | Separate Socket.IO Gateway (`apps/realtime` on ACA) |
| :--- | :--- | :--- |
| **Architecture & Complexity** | Eliminates `apps/realtime` and `job-events` Service Bus topic. `apps/api` exposes one `POST /api/v1/realtime/negotiate` endpoint; workers push via SignalR Serverless REST API. | Requires maintaining a separate Node.js container, JWT WebSocket handshake, sticky-session ingress tuning, and per-replica Service Bus/Redis backplane fan-out. |
| **Scalability** | Managed PaaS handles connection state, TLS termination, heartbeats, backplane fan-out, and protocol fallback (WSS -> SSE -> Long Polling). | Bounded per replica by RAM/file descriptors; requires KEDA TCP/HTTP rules and risks dropped connections on scale-in. |
| **Operational Overhead** | Zero WebSocket containers to build, patch, scale, or keep warm. | Extra Dockerfile, CI/CD pipeline target, health checks, and replica fan-out monitoring. |
| **Cost** | **Free_F1 (`\$0/mo`)** supports 20 concurrent connections & 20k msgs/day for dev/demo; **Standard_S1** (`~\$49/unit/mo`) gives 1,000 concurrent connections + 1M msgs/day with serverless backend scaling. | ACA persistent connections prevent scale-to-zero when clients are connected, incurring continuous 24/7 vCPU/memory charges plus Service Bus topic message costs. |
| **Local Development Parity** | No official SignalR emulator; handled cleanly via `IRealtimePublisher` / `IRealtimeClient` with a built-in local Socket.IO/WS dev adapter on `apps/api` (`REALTIME_PROVIDER=local`). | Native local Socket.IO execution without adapter switching. |

**Final Decision:** Adopt **Azure SignalR Service (Serverless Mode)** as the production real-time transport behind `IRealtimePublisher`, removing `apps/realtime` and the `job-events` Service Bus topic. For local Docker Compose / offline testing, `apps/api` mounts a lightweight local WebSocket/Socket.IO adapter under `REALTIME_PROVIDER=local`, and `apps/web` consumes events through a unified `RealtimeClient` hook (`@microsoft/signalr` in cloud mode, local client in dev mode).

### Component Responsibility Matrix

| Component | Location | Primary Responsibilities | Explicit Non-Responsibilities |
| :--- | :--- | :--- | :--- |
| **Web Frontend** | `apps/web` | 12 SaaS pages, auth session handling, TanStack Query caching, Recharts analytics, SignalR invalidation listener, dark/light theme | Queue operations, direct Cosmos DB access, SAS secret storage |
| **Express REST API** | `apps/api` | Auth & RBAC, Zod validation, streaming upload + magic-byte checks, idempotency reservation, atomic `JOB`+`OUTBOX` Cosmos batch, scheduled cancellation, queue metrics, SignalR `/negotiate`, short-lived SAS minting | Heavy CPU/IO processing, direct `jobs-dispatch` publishing on job submit/retry |
| **Platform Ops Functions** | `apps/worker` (`ops` profile) | `OutboxDispatcher` (Cosmos DB Change Feed -> Service Bus `jobs-dispatch`), `DLQMonitor` (`$deadletterqueue` -> Cosmos DB `DEAD_LETTERED`) | Running heavy user processors |
| **Priority Worker Functions** | `apps/worker` (`high`/`normal`/`low` profiles) | Isolated Service Bus triggers (`cardinality: 'one'`, `sdkBinding: true`, `autoCompleteMessages: false`), lease fencing, lock/lease renewal, `ProcessorRegistry` execution, backoff scheduling, heartbeats | Public HTTP ingress, JWT minting |
| **Shared Domain Core** | `packages/domain` | Entities, `JobStateMachine`, `TransientError` vs `PermanentError`, jittered backoff math, Zod schemas, port interfaces | Importing `@azure/*`, Express, or React |
| **Infrastructure Adapters** | `packages/azure-adapters` | Official Azure SDK adapters + explicitly labeled local dev adapters (`local-store`, `local-queue`, `local-realtime`) | Business rules or routing |
| **Shared Processors** | `packages/processors` | `IJobProcessor`, `ProcessorRegistry`, PDF, Image, CSV, Bulk Email Simulation, and File Transformation implementations | Queue settlement or HTTP formatting |

---

## 4. Database Schema, Outbox Storage & Partition Strategy

### Container Architecture: 5 Domain Containers + 1 Justified Infrastructure Container

To satisfy the 5-container domain model without introducing an extra domain outbox container, **`OUTBOX` documents are co-located in the `jobs` container** partitioned by `/userId`, allowing `JOB` creation/retry and `OUTBOX` insertion to execute in a single **Cosmos DB Transactional Batch**.

Because the **Azure Functions Cosmos DB Change Feed Trigger (`cosmosDBTrigger`)** requires a dedicated checkpoint store to coordinate partition leases across scaled dispatcher instances, **one standard Azure infrastructure container (`leases`, PK: `/id`)** is explicitly justified alongside the 5 domain containers.

| Container | Role | Partition Key | TTL | Access Patterns |
| :--- | :--- | :--- | :--- | :--- |
| `users` | Domain | `/id` | Disabled (`-1`) | 1-RU point read by `id = "usr_" + sha256(lowercaseEmail)` |
| `jobs` | Domain | `/userId` | Per-doc (`-1` for `JOB`; `86400` after `OUTBOX` dispatch) | Transactional Batch (`JOB` + `OUTBOX`), user job lists, 1-RU point read `(jobId, userId)` |
| `job_execution_events` | Domain | `/jobId` | `7776000` (90 days) | Single-partition timeline query `WHERE c.jobId = @jobId ORDER BY c.sequence ASC` |
| `workers` | Domain | `/id` | `86400` (24 hours) | 1-RU point upsert heartbeat per `workerId`; auto-prune crashed instances |
| `idempotency_records` | Domain | `/partitionKey` | Per-doc (`60`–`604800`) | Submission dedup (`userId`), fenced worker execution leases (`jobId`) |
| `leases` | Infrastructure (Change Feed) | `/id` | Disabled (`-1`) | Managed exclusively by Azure Cosmos DB Change Feed Processor for `OutboxDispatcher` |

> **Cosmos DB ID Character Rule:** All document `id` values use underscores (`usr_...`, `job_...`, `outbox_...`, `sub_...`, `exec_...`, `evt_...`) and strictly avoid Cosmos DB illegal characters (`/`, `\`, `?`, `#`).

### Corrected Schemas

#### A. `users` Container (PK: `/id`) — Atomic Single-Document Email Uniqueness
Instead of two documents across different partition keys (which cannot share a Transactional Batch and risk dangling lockouts), each account is **one document** whose `id` is deterministically derived from the normalized email:
- `id`: `"usr_" + sha256(email.trim().toLowerCase())`
- `userId`: Immutable UUID (`"ten_01J..."`), stored in JWT `sub` and used as `/userId` partition key in `jobs`.
- `emailKey`: Same `"usr_" + sha256(...)`, stored in JWT `emailKey` so **both** login (`email -> sha256 -> point read`) and authenticated `/me` or refresh (`JWT.emailKey -> point read`) execute as **1-RU point reads** with zero cross-partition queries.
- **Concurrency & Partial Failure Handling:** Registration performs a single atomic `containers.users.items.create()`. Concurrent registrations for the same email race on the exact `(id, partitionKey)` tuple—Cosmos DB guarantees one succeeds (`201`) and all others receive `409 Conflict` with zero orphan records. *(Trade-off: Login email is immutable in v1; profile management updates `name`, `password`, and preferences.)*

```json
{
  "id": "usr_5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8",
  "userId": "ten_01J...",
  "email": "alice@example.com",
  "name": "Alice Chen",
  "passwordHash": "$2b$12$...",
  "role": "USER",
  "isActive": true,
  "refreshTokens": [
    {
      "tokenId": "rt_01J...",
      "tokenHash": "sha256...",
      "expiresAt": "2026-12-10T12:00:00.000Z",
      "revokedAt": null
    }
  ],
  "createdAt": "2026-12-03T10:00:00.000Z",
  "updatedAt": "2026-12-03T10:00:00.000Z"
}
```

#### B. `jobs` Container (PK: `/userId`) — `JOB` and `OUTBOX` Documents
1. **`JOB` Document (`docType: "JOB"`):**
```json
{
  "id": "job_01J...",
  "userId": "ten_01J...",
  "docType": "JOB",
  "jobType": "PDF_PROCESSING",
  "jobName": "Q4-Financial-Report",
  "status": "PROCESSING",
  "priority": "HIGH",
  "payload": { "operation": "extract_text_and_watermark", "watermarkText": "CONFIDENTIAL" },
  "inputFile": {
    "blobContainer": "uploads",
    "blobPath": "ten_01J.../job_01J.../report.pdf",
    "originalName": "report.pdf",
    "mimeType": "application/pdf",
    "sizeBytes": 1842900
  },
  "outputFile": null,
  "scheduledAt": null,
  "scheduledSequenceNumber": null,
  "startedAt": "2026-12-03T10:01:02.150Z",
  "completedAt": null,
  "queueWaitMs": 140,
  "processingDurationMs": null,
  "retryCount": 0,
  "maxRetries": 3,
  "dispatchSeq": 1,
  "activeLeaseEpoch": 1,
  "executionId": "exec_01J...",
  "workerId": "worker-high-01",
  "cancellationRequested": false,
  "idempotencyKey": "req-991a-42c1",
  "correlationId": "corr_01J...",
  "error": null,
  "createdAt": "2026-12-03T10:01:02.010Z",
  "updatedAt": "2026-12-03T10:01:02.150Z"
}
```
2. **`OUTBOX` Document (`docType: "OUTBOX"`):**
```json
{
  "id": "outbox_job_01J..._1",
  "userId": "ten_01J...",
  "docType": "OUTBOX",
  "jobId": "job_01J...",
  "eventType": "JOB_DISPATCH",
  "status": "PENDING",
  "dispatchSeq": 1,
  "payload": {
    "jobId": "job_01J...",
    "userId": "ten_01J...",
    "jobType": "PDF_PROCESSING",
    "priority": "HIGH",
    "scheduledAt": null,
    "dispatchSeq": 1,
    "correlationId": "corr_01J..."
  },
  "attempts": 0,
  "lastError": null,
  "dispatchedAt": null,
  "createdAt": "2026-12-03T10:01:02.010Z",
  "ttl": -1
}
```
- **Indexing Policy (`jobs`):** Exclude `/payload/*`, `/error/stack`. Composite indexes: `(docType ASC, userId ASC, createdAt DESC)`, `(docType ASC, userId ASC, status ASC, createdAt DESC)`, `(docType ASC, status ASC, createdAt DESC)`, `(docType ASC, jobType ASC, createdAt DESC)`.

#### C. `idempotency_records` Container (PK: `/partitionKey`)
1. **Submission Record:** `id: "sub_" + sha256(idempotencyKey)`, `partitionKey: userId`, `docType: "SUBMISSION"`, `requestHash`, `jobId`, `status: "IN_PROGRESS" | "COMMITTED"`, `ttl: 60` while `IN_PROGRESS`, updated to `86400` on `COMMITTED`.
2. **Execution Lease Record:** `id: "exec_" + jobId`, `partitionKey: jobId`, `docType: "EXECUTION_LEASE"`, `jobId`, `leaseEpoch: 1`, `dispatchSeq: 1`, `executionId`, `workerId`, `leaseStatus: "LOCKED" | "COMPLETED"`, `leaseExpiresAt`, `ttl: 604800`.

*(Containers `job_execution_events` [PK `/jobId`, 90d TTL] and `workers` [PK `/id`, 24h TTL] retain the structures defined in Revision 1 with underscore-prefixed IDs.)*

---

## 5. Job Lifecycle & Outbox Sequence Diagram

### Job Finite State Machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED: "Atomic Batch (JOB + OUTBOX)"
    [*] --> SCHEDULED: "Atomic Batch with future scheduledAt"

    QUEUED --> PROCESSING: "Worker acquires leaseEpoch & claims"
    QUEUED --> CANCELLED: "User cancels before start"

    SCHEDULED --> PROCESSING: "Scheduled time reached & worker claims"
    SCHEDULED --> CANCELLED: "User cancels (Outbox skip or cancelScheduledMessages)"

    PROCESSING --> PROCESSING: "Crash recovery takeover (higher leaseEpoch)"
    PROCESSING --> COMPLETED: "Fenced processor succeeds & output saved"
    PROCESSING --> RETRYING: "TransientError & retryCount < maxRetries"
    PROCESSING --> FAILED: "PermanentError OR Outbox poison dispatch failure"
    PROCESSING --> DEAD_LETTERED: "Retries exhausted OR Service Bus MaxDeliveryCount"
    PROCESSING --> CANCELLED: "Cooperative cancellation checkpoint hit"

    RETRYING --> PROCESSING: "Backoff elapsed & worker claims"
    RETRYING --> CANCELLED: "User cancels during backoff"
    RETRYING --> DEAD_LETTERED: "Service Bus DLQ"

    FAILED --> QUEUED: "Manual retry (Atomic Batch: JOB + new OUTBOX)"
    DEAD_LETTERED --> QUEUED: "Manual DLQ replay (Atomic Batch: JOB + new OUTBOX)"

    COMPLETED --> [*]
    CANCELLED --> [*]
```

---

## 6. Failure-Handling, Concurrency & Distributed Systems Strategy

### A. Transactional Outbox Dispatch & Poison-Message Protection

- **Atomic Enqueue:** `POST /api/v1/jobs` and `POST /api/v1/jobs/:id/retry` never call `ServiceBusSender.sendMessages()` directly. Both execute `jobsContainer.items.batch([createOrReplaceJob, createOutbox], userId)`.
- **Change Feed Detection:** `OutboxDispatcher` (`cosmosDBTrigger` on `jobs` + `leases`) receives changed documents and filters `docType === 'OUTBOX' && status === 'PENDING'`. Patching `OUTBOX` to `DISPATCHED` triggers Change Feed once more, which is immediately ignored in memory (`status !== 'PENDING'`).
- **Duplicate Publishing Prevention:** `ServiceBusMessage.messageId` is set to `outbox.id` (`outbox_<jobId>_<dispatchSeq>`). Service Bus Topic `jobs-dispatch` enables **Duplicate Detection** (`requiresDuplicateDetection: true`, 10-minute history window), deduplicating accidental redeliveries by `OutboxDispatcher`. Beyond that window, worker lease fencing prevents duplicate processing.
- **Outbox Retry & Partition Unblocking:** If publishing fails transiently, `OutboxDispatcher` retries 3 times with short jittered backoff inside the invocation. If still failing on a transient Service Bus outage, throwing prevents advancing the Change Feed `leases` checkpoint so the batch retries. To prevent a single malformed/poison `OUTBOX` doc from blocking an entire Change Feed partition indefinitely, after `attempts >= 5` (tracked via conditional patch or poison detection), the dispatcher marks `OUTBOX` `FAILED_DISPATCH`, transitions `JOB` to `FAILED`, emits a critical Application Insights alert, and advances the checkpoint.
- **Cancel-Before-Dispatch Race:** Before calling `scheduleMessages` or `sendMessages`, `OutboxDispatcher` performs a 1-RU point read on `JOB` `(jobId, userId)`. If `JOB.status === 'CANCELLED'`, it skips Service Bus publishing and marks `OUTBOX` `SKIPPED_CANCELLED`.

### B. Cross-Container Execution Lease & Stale Worker Fencing

Because `idempotency_records` (PK: `jobId`) and `jobs` (PK: `userId`) reside in different containers, they cannot participate in a single Transactional Batch. Safety is enforced via **monotonic `leaseEpoch` fencing + `_etag` conditional updates**:

1. **Pre-Flight Check:** Worker reads `JOB` `(jobId, userId)`. If `COMPLETED`, `CANCELLED`, or `dispatchSeq < job.dispatchSeq` (stale delivery from an older attempt), it calls `actions.complete(message)` immediately.
2. **Acquire / Steal Lease (`idempotency_records`):**
   - No lease exists -> `items.create({ id: "exec_" + jobId, partitionKey: jobId, leaseEpoch: 1, executionId, leaseStatus: "LOCKED", leaseExpiresAt: now + 90s })`. Under simultaneous worker delivery, only one `create` succeeds; losers get `409 Conflict` and abandon/back off.
   - Lease exists:
     - `leaseStatus === "COMPLETED"` and `dispatchSeq <= lease.dispatchSeq` -> `actions.complete(message)` (duplicate redelivery).
     - `leaseStatus === "LOCKED"` and `leaseExpiresAt > now` and `dispatchSeq <= lease.dispatchSeq` -> another live worker holds the lease; worker calls `actions.abandon(message)` (or lets lock release) without mutating DB.
     - `leaseStatus === "LOCKED"` and (`leaseExpiresAt <= now` OR `dispatchSeq > lease.dispatchSeq`) -> expired crash lease or newer manual/backoff dispatch! Worker calls `replace()` with `If-Match: lease._etag`, setting `leaseEpoch = lease.leaseEpoch + 1`, new `executionId`, and `leaseExpiresAt = now + 90s`. Under simultaneous crash recovery, only one worker wins; losers get `412 Precondition Failed`.
3. **Fenced `JOB` Transition (`jobs`):** Worker updates `JOB` with `If-Match: job._etag` **only if `newEpoch > job.activeLeaseEpoch`** (supporting `QUEUED/SCHEDULED/RETRYING -> PROCESSING` and crash-takeover `PROCESSING -> PROCESSING`), setting `activeLeaseEpoch = newEpoch` and `executionId`.
   - *Crash between Step 2 and Step 3:* `jobs` stays `QUEUED`/`RETRYING`; once the 90s lease expires, the next worker steals `leaseEpoch + 1` and transitions `jobs` cleanly.
4. **Lease Renewal & Zombie Fencing:** Every 30s during execution, the worker renews `exec_<jobId>` (`If-Match: lease._etag` verifying `leaseEpoch === myEpoch`). If `412` or epoch mismatch occurs, a newer worker has taken over—the stale worker triggers `AbortController` immediately. At completion, `jobs` update checks `If-Match: job._etag && job.activeLeaseEpoch === myEpoch`, fencing out any stalled zombie before finalizing `exec_<jobId>` -> `COMPLETED` and calling `actions.complete(message)`.

### C. Service Bus Lock Renewal, Hosting Plan & Worker Scaling

- **Verified Azure Functions v4 Configuration:**
  - Trigger uses `@azure/functions-extensions-servicebus` (`sdkBinding: true`, `autoCompleteMessages: false`, `cardinality: 'one'`).
  - **Critical Platform Constraint:** In Azure Functions, `host.json` settings under `extensions.serviceBus` (`maxAutoLockRenewalDuration`, `maxConcurrentCalls`, `prefetchCount`) apply **globally to all Service Bus triggers in a Function App**—and `maxAutoLockRenewalDuration` applies **only to single-message (`cardinality: 'one'`) triggers**.
  - **Hosting Plan Choice:** **Azure Functions Flex Consumption** (or **Elastic Premium EP1+**) rather than Legacy Consumption, because Legacy Consumption caps `functionTimeout` at **10 minutes**. On Flex Consumption / Premium, we configure:
    - `functionTimeout: "00:30:00"` (30 min)
    - `extensions.serviceBus.maxAutoLockRenewalDuration: "00:20:00"` (20 min, strictly `<= functionTimeout`)
    - Service Bus subscription `lockDuration`: `"PT1M"` (60s), `maxDeliveryCount`: `5`
- **Handling Jobs Exceeding Lock Renewal or Host Timeout:**
  - *Exceeds 20m `maxAutoLockRenewalDuration` (still within 30m `functionTimeout`):* Service Bus stops renewing the lock; after 60s the message unlocks and redelivers (`deliveryCount++`). The second worker sees the active 90s execution lease (`leaseExpiresAt > now`) and abandons/defers, OR if the original worker finishes before `functionTimeout`, its `actions.complete()` throws `MessageLockLostError` *after* `jobs` and `exec_<jobId>` are already persisted as `COMPLETED`; the redelivered message then sees `COMPLETED` and settles cleanly!
  - *Exceeds 30m `functionTimeout`:* Azure Functions terminates the invocation. Both the Service Bus lock and 90s execution lease expire; Service Bus redelivers and (upon reaching `maxDeliveryCount: 5`) moves the message to `$deadletterqueue`, where `DLQMonitorFunction` marks the job `DEAD_LETTERED`. Input limits (25 MB) and bounded batch sizes keep normal jobs well under 20 minutes.
- **Isolated Priority Scaling & Resource Protection:**
  - `apps/worker` deploys as **3 separate Function Apps (deployment profiles)**—`func-worker-high`, `func-worker-normal`, `func-worker-low`—plus `func-platform-ops` (Outbox + DLQ). This gives each priority tier its own `host.json` concurrency cap and independent KEDA/scale-controller scaling without noisy-neighbor starvation.
  - **Initial Baseline Concurrency (to be tuned via Phase 11 load tests):**
    - `func-worker-high`: `maxConcurrentCalls: 8`, `prefetchCount: 0`
    - `func-worker-normal`: `maxConcurrentCalls: 4`, `prefetchCount: 0`
    - `func-worker-low`: `maxConcurrentCalls: 2`, `prefetchCount: 0`
  - **CPU/Memory & Node.js Event Loop Protection:** `prefetchCount: 0` avoids buffering unprocessed locked messages in RAM. Heavy processors use streaming (`csv-parse`) and native worker threads (`sharp`), paired with an in-process memory/concurrency guard so CPU-bound JS never starves the Node.js event loop (which would delay background Service Bus lock-renewal heartbeats!).

### D. End-to-End Reliability Guarantees Matrix

| Boundary / Failure Scenario | Mechanism | Actual Guarantee (No Overclaiming) |
| :--- | :--- | :--- |
| **Client retry of `POST /jobs`** | `idempotency_records` (`sub_...`) + payload hash + repair check against `jobs` | **Idempotent submission** (no duplicate job created for identical `Idempotency-Key` within 24h) |
| **Crash between `JOB` write & queue publish** | Atomic Cosmos DB Transactional Batch (`JOB` + `OUTBOX`) + Change Feed | **Zero ghost `QUEUED` jobs**; outbox guarantees eventual dispatch or explicit `FAILED` alert |
| **Outbox crash after publish, before patch** | Deterministic `messageId` + Service Bus dedup + worker lease check | **At-least-once enqueue** with safe duplicate suppression |
| **Crash after Blob write, before `COMPLETED` DB update** | Deterministic `outputs/{userId}/{jobId}/result.{ext}` overwrite | **Idempotent output storage** on retry/recovery; processor **may execute > 1 time** |
| **Crash after `COMPLETED` DB update, before `complete()`** | Pre-flight `JOB.status` check on redelivery | **Safe duplicate acknowledgment** without re-running processor |
| **Crash/network drop on SignalR push** | SignalR Serverless REST push + TanStack Query REST reconciliation | **Best-effort / at-most-once UI push**; Cosmos DB REST remains authoritative |
| **Overall Job Execution** | PeekLock + Lease Fencing + Idempotent Outputs | **At-least-once delivery with idempotent outcomes** — **NOT exactly-once execution** |

---

## 7. Repository Structure (Monorepo)

```text
azureflow/
├── .github/workflows/
│   ├── ci.yml                          # Lint, typecheck, unit & integration tests
│   └── cd-azure.yml                    # Build & deploy Bicep, ACA (api), Functions (ops + priority workers), Static/ACA (web)
├── apps/
│   ├── api/                            # Express REST API + SignalR /negotiate + local WS/SSE dev adapter
│   ├── worker/                         # Azure Functions v4 codebase deployed via profiles: ops, high, normal, low
│   │   ├── src/
│   │   │   ├── functions/              # outboxDispatcher, dlqMonitor, priorityWorker
│   │   │   ├── runtime/                # WorkerRunner, LeaseFenceManager, HeartbeatService, GracefulShutdown
│   │   │   └── profiles/               # host.ops.json, host.high.json, host.normal.json, host.low.json
│   └── web/                            # React + TypeScript + Tailwind SaaS Dashboard (12 pages, SignalR client)
├── packages/
│   ├── domain/                         # Pure TS entities, JobStateMachine, errors, backoff math, port interfaces
│   ├── processors/                     # IJobProcessor, ProcessorRegistry, PDF/Image/CSV/Email/Transform processors
│   ├── azure-adapters/                 # Official Azure SDK adapters + explicitly flagged local dev adapters
│   └── telemetry/                      # Structured pino logger + Application Insights / OpenTelemetry wrapper
├── infra/bicep/                        # main.bicep, cosmos (5 domain + leases), servicebus, storage, signalr, aca, functions, kv, insights
├── tests/                              # integration/, e2e/ (Playwright), load/ (k6/autocannon)
├── docs/                               # ARCHITECTURE.md, API.md, DATABASE_DESIGN.md, FAILURE_HANDLING.md, DEPLOYMENT.md
├── docker-compose.yml                  # API, Worker (local profile), Web, Azurite, Service Bus Emulator
├── .env.example
├── package.json                        # npm workspaces
└── README.md
```

---

## 8. Updated Implementation Roadmap (14 Phases)

| Phase | Scope | Key Verification Gate |
| :--- | :--- | :--- |
| **1** | **Requirement Analysis & Architecture** (Revised) | Final architecture review & approval |
| **2** | **Repository Structure & Dev Environment** | npm workspaces, TS strict, Vitest, `domain` + `telemetry` skeleton |
| **3** | **Database Design & Models** | Cosmos DB adapter (`users`, `jobs` [`JOB`+`OUTBOX`], `job_execution_events`, `workers`, `idempotency_records`, `leases`), indexing/TTL, local store parity |
| **4** | **Authentication & Authorization** | Single-doc email uniqueness, bcryptjs, JWT + rotating refresh tokens, RBAC, integration tests |
| **5** | **Job Submission APIs** | Multer streaming + magic bytes, Blob SAS, submission idempotency, atomic `JOB`+`OUTBOX` Transactional Batch |
| **6** | **Service Bus & Outbox Dispatcher** | `jobs-dispatch` topic (duplicate detection ON) + priority subscriptions, Change Feed `OutboxDispatcher`, scheduling/cancel |
| **7** | **Background Workers & Processors** | `@azure/functions-extensions-servicebus` single-message SDK binding, priority profiles, all 5 `IJobProcessor`s |
| **8** | **Retry, Lease Fencing & Failure Handling** | `leaseEpoch` cross-container fencing, jittered backoff, lock/lease renewal, `DLQMonitor`, cooperative cancel, fault tests |
| **9** | **Frontend Dashboard** | All 12 pages, dark/light theme, Recharts, loading/empty/error states |
| **10** | **Real-Time Updates & Analytics** | Azure SignalR Serverless `/negotiate` + REST push + local dev adapter, TanStack Query invalidation, analytics |
| **11** | **Testing & Load Testing** | Unit, integration, Playwright E2E, load tests (tuning initial `maxConcurrentCalls` baselines) |
| **12** | **Docker & Local Deployment** | Multi-stage Dockerfiles + `docker-compose.yml` full local stack verification |
| **13** | **Azure Infrastructure & Deployment** | Bicep templates (incl. SignalR, Flex Consumption/Premium profiles, `leases` container), GitHub Actions CI/CD |
| **14** | **Monitoring, Documentation & Final Verification** | App Insights dashboards/alerts, all 5 `docs/*.md` + `README.md`, final end-to-end verification |

---

## 9. Key Trade-Offs Summary

1. **Co-located `OUTBOX` in `jobs` + `leases` Container vs. Separate `outbox` Container:** Keeping `OUTBOX` in `jobs` (PK: `/userId`) enables atomic Cosmos DB Transactional Batches with `JOB` mutations without adding a 6th domain container; the single extra `leases` container is strictly Azure's Change Feed checkpoint store. *Trade-off:* All `jobs` read queries must include `c.docType = 'JOB'`, mitigated via composite indexes.
2. **Azure SignalR Serverless vs. Dedicated Socket.IO Gateway:** Offloading WebSockets to SignalR removes an entire stateful container tier and Service Bus event topic, reducing ops overhead and cost (`Free_F1` / `Standard_S1`), at the trade-off of requiring a local `IRealtimePublisher` adapter (`REALTIME_PROVIDER=local`) since Azure has no SignalR emulator.
3. **Separate Priority Function App Profiles vs. One Monolithic Function App:** Because `host.json` `maxConcurrentCalls` is global per Function App, splitting `func-worker-high`, `func-worker-normal`, and `func-worker-low` isolates CPU/memory and scaling across priorities at the cost of deploying 3 worker Function App targets from the shared `apps/worker` codebase.
4. **Immutable Account Email (`usr_<sha256>`) vs. Two-Doc Email Saga:** Eliminates cross-partition partial registration failures and guarantees 1-RU point reads at the cost of treating login email as immutable in v1.
5. **Conservative Initial Concurrency (`8`/`4`/`2`, `prefetchCount: 0`) vs. Aggressive Defaults:** Prevents Node.js event-loop starvation (which breaks lock renewal) and OOM kills on heavy PDF/Image workloads, trading peak single-instance throughput for stability until Phase 11 load testing calibrates optimal per-SKU limits.
