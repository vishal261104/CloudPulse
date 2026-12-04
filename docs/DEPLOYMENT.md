# CloudPulse Deployment Guide

## 1. Local Development (Zero Azure Dependencies)

Local mode uses JSON-backed repositories (`.local-data/db.json`), a local priority queue (`.local-data/queue.json`), filesystem blob storage (`.local-data/blobs`), and an SSE realtime stream (`REALTIME_PROVIDER=local`).

```bash
cp .env.example .env
npm install
npm run build
```

Start all three services in separate terminals:
1. `npm run dev:api` — Express API on port `4000`
2. `npm run dev:worker` — Local Outbox + Priority Queue + DLQ loop
3. `npm run dev:web` — Vite React Dashboard on port `5173`

---

## 2. Docker Compose (Containerized Local Stack)

```bash
docker compose up --build
```

- `cloudpulse-api` (`apps/api/Dockerfile`): Express API on `http://localhost:4000`
- `cloudpulse-worker` (`apps/worker/Dockerfile`, target `local-runner`): Background worker sharing the `cloudpulse_local_data` volume
- `cloudpulse-web` (`apps/web/Dockerfile`): Nginx serving the production Vite bundle on `http://localhost:8080` and proxying `/api/` to `api:4000`

---

## 3. Azure Production Provisioning (Bicep)

The Bicep templates in [`infra/bicep/`](../infra/bicep/main.bicep) provision cost-efficient, consumption-based Azure infrastructure:

| Resource | Tier / Plan | Purpose |
| :--- | :--- | :--- |
| Azure Cosmos DB (NoSQL) | Serverless | `cloudpulse` DB (`users`, `jobs`, `job_execution_events`, `workers`, `idempotency_records`, `leases`) |
| Azure Service Bus | Standard | `jobs-dispatch` topic (10m duplicate detection) + `sub-high`, `sub-normal`, `sub-low` SQL-filtered subscriptions |
| Azure Blob Storage | Standard_LRS (Hot) | Private `uploads` and `outputs` containers with CORS for browser SAS downloads |
| Azure SignalR Service | `Free_F1` (Serverless) | Real-time `jobUpdated` push notifications |
| Azure Key Vault | Standard (RBAC) | `jwt-access-secret`, `jwt-refresh-secret`, connection strings |
| Azure Container Apps | Consumption (minReplicas=0) | `cloudpulse-api` & `cloudpulse-web` with scale-to-zero |
| Azure Functions | Consumption (`Y1`, Node 22) | 4 isolated profiles: `ops`, `high`, `normal`, `low` |
| Application Insights | Log Analytics (PerGB2018) | Distributed OpenTelemetry tracing, metrics & exceptions |

### One-Command Automated Script (Windows PowerShell)
Once Azure CLI (`az`) is installed and authenticated (`az login`):
```powershell
.\scripts\deploy-azure.ps1 -ResourceGroup rg-cloudpulse-prod -Location eastus
```

### Provision Manually via Azure CLI
```bash
az group create --name rg-cloudpulse-prod --location eastus

az deployment group create \
  --resource-group rg-cloudpulse-prod \
  --template-file infra/bicep/main.bicep \
  --parameters infra/bicep/main.bicepparam \
  --parameters corsOrigin="https://<your-web-fqdn>"
```

### Key Vault Secrets & Managed Identity RBAC
Store JWT secrets in Key Vault (`jwt-access-secret`, `jwt-refresh-secret`) and grant the Container App and Function App system-assigned identities:
- `Key Vault Secrets User` on the Key Vault
- `Cosmos DB Built-in Data Contributor` on the Cosmos DB account
- `Azure Service Bus Data Owner` on the Service Bus namespace
- `Storage Blob Data Contributor` on the Storage account

---

## 4. GitHub Actions CI/CD

- **CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml))**: Runs on every push/PR to `main` — `npm ci`, `npm run lint`, `npm run build`, `npm test` (Vitest + Supertest), and `npm run test:e2e` (Playwright).
- **CD ([`.github/workflows/cd-azure.yml`](../.github/workflows/cd-azure.yml))**: Uses Azure OIDC (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` repository variables) to deploy Bicep infrastructure, build/push API & Web images to ACR, update Container Apps, and package all 4 Azure Functions worker profiles (`ops`, `high`, `normal`, `low`).
