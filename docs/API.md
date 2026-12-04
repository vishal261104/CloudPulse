# CloudPulse API & Environment Reference

Base URL (local): `http://localhost:4000/api/v1`

Every response includes an `x-correlation-id` header. Errors follow a consistent envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable description",
    "details": {},
    "correlationId": "corr_..."
  }
}
```

---

## 1. Health Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Returns service status and active provider configuration (`db`, `queue`, `storage`, `realtime`). |
| `GET` | `/ready` | Public | Readiness probe for Azure Container Apps / Docker health checks. |

---

## 2. Authentication & Profile (`/api/v1/auth`)

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/register` | Public | Register a new `USER` account (`name`, `email`, `password`). Sets `cloudpulse_refresh_token` `HttpOnly` cookie and returns `{ user, accessToken }`. |
| `POST` | `/auth/login` | Public | Authenticate credentials. Returns `{ user, accessToken }` and sets rotating refresh cookie. |
| `POST` | `/auth/refresh` | Cookie | Rotates refresh token; revokes all user sessions immediately if token reuse is detected. |
| `POST` | `/auth/logout` | Cookie | Revokes current refresh token family and clears cookie. |
| `GET` | `/auth/me` | Bearer | Returns authenticated user's profile (`1-RU` point read). |
| `PATCH` | `/auth/me` | Bearer | Updates authenticated user's display `name`. |
| `POST` | `/auth/change-password` | Bearer | Verifies `currentPassword`, updates `passwordHash`, and revokes active refresh sessions. |

---

## 3. Jobs (`/api/v1/jobs`)

All endpoints require `Authorization: Bearer <accessToken>`.

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/jobs` | Submit an individual job (`application/json` or `multipart/form-data` with `file`). Supports `Idempotency-Key` header (`202 Accepted` on creation, `200 OK` on idempotent replay). |
| `POST` | `/jobs/batch` | Submit 1–20 JSON-configured jobs atomically per item (`202 Accepted`). |
| `GET` | `/jobs` | List caller's jobs with query filters: `status`, `jobType`, `priority`, `search`, `sortBy`, `sortOrder`, `limit`, `continuationToken`. |
| `GET` | `/jobs/:id` | Fetch authoritative job record (`JOB`). |
| `GET` | `/jobs/:id/history` | Fetch ordered execution timeline (`job_execution_events`). |
| `GET` | `/jobs/:id/output` | Generate short-lived (300s), read-only Blob SAS download URL (or signed local download URL). |
| `POST` | `/jobs/:id/cancel` | Cancel `QUEUED`/`SCHEDULED`/`RETRYING` job immediately, or flag `cancellationRequested=true` for cooperative `PROCESSING` cancellation. |
| `POST` | `/jobs/:id/retry` | Enqueue manual retry for `FAILED` or `DEAD_LETTERED` jobs via atomic `JOB` + `OUTBOX` batch (`202 Accepted`). |

### Supported `jobType` Values & Payloads
- `PDF_PROCESSING`: `{ operation: 'extract_text' | 'watermark' | 'extract_text_and_watermark' | 'metadata', watermarkText?: string }` (requires PDF upload)
- `IMAGE_COMPRESSION`: `{ format: 'webp' | 'jpeg' | 'png', quality: 10..100, maxWidth?: 64..4096 }` (requires JPEG/PNG/WebP upload)
- `CSV_PROCESSING`: `{ operation: 'normalize' | 'aggregate' | 'deduplicate' | 'validate', delimiter?: ',' | ';' | '\t', groupByColumn?: string, numericColumn?: string, inlineCsv?: string }`
- `BULK_EMAIL_SIMULATION`: `{ recipients: string[], subject: string, templateBody: string, simulateFailureRate?: 0..1 }`
- `FILE_TRANSFORMATION`: `{ targetFormat: 'json' | 'ndjson' | 'csv' | 'txt' | 'base64', uppercase?: boolean, trimWhitespace?: boolean, inlineContent?: string }`

---

## 4. Queues, Workers, Realtime & Admin

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/queues` | Bearer | Runtime message counts (`active`, `scheduled`, `deadLetter`) for `sub-high`, `sub-normal`, `sub-low`. |
| `GET` | `/queues/:queueId/metrics` | Bearer | Metrics for a specific priority subscription. |
| `GET` | `/workers` | Bearer | Registered worker heartbeats classified as `ACTIVE`, `STALE`, or `OFFLINE`, plus capacity summary. |
| `GET` | `/workers/:workerId` | Bearer | Single worker heartbeat details. |
| `POST` | `/realtime/negotiate` | Bearer | Returns Azure SignalR Serverless `{ provider: 'signalr', url, accessToken }` or `{ provider: 'local', eventsUrl }`. |
| `GET` | `/realtime/events` | Bearer / `?token=` | Server-Sent Events stream (`jobUpdated`) when `REALTIME_PROVIDER=local`. |
| `GET` | `/admin/users` | `ADMIN` | Paginated user directory. |
| `GET` | `/admin/jobs` | `ADMIN` | Cross-tenant job listing with filters. |
| `GET` | `/admin/dead-letter-jobs` | `ADMIN` | Paginated list of `DEAD_LETTERED` jobs. |

---

## 5. Environment Variables

See [`.env.example`](../.env.example) for the full annotated list. Key provider toggles:

| Variable | Local Default | Azure Production |
| :--- | :--- | :--- |
| `DB_PROVIDER` | `local` | `cosmos` |
| `QUEUE_PROVIDER` | `local` | `servicebus` |
| `STORAGE_PROVIDER` | `local` | `azure` |
| `REALTIME_PROVIDER` | `local` | `signalr` |
| `SECRETS_PROVIDER` | `env` | `keyvault` |
| `COOKIE_SECURE` | `false` | `true` |
