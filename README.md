# ParikshaHub

**ParikshaHub** is an end-to-end state recruitment exam platform built for the **Saptagiri State Recruitment Board**. It handles the full exam lifecycle: candidate registration and fee payments, deterministic seat allocation, admit card PDF/QR generation, OMR answer sheet scanning, scoring and shift normalisation, answer key objections and refunds, timed result publication, candidate notifications (SMS + WhatsApp fallback), and signed webhook updates for recruiting departments.

> **Live Deployment URL:** Not deployed (running locally as instructed in the assessment update).  
> **Walkthrough Video (<= 3 mins):** `<Paste your Google Drive or Loom link with View Access here>`

---

## 1. Quick Start (One Command from a Fresh Clone)

Make sure **Docker Desktop** (or Docker Engine + Compose) is running on your machine.

```bash
git clone https://github.com/pushpalathainagala/ParikshaHub.git
cd ParikshaHub

# Start PostgreSQL, Redis, S3 object storage, all 5 services, 3 worker pools, simulator, and UI
docker compose up --build -d
```

Once the containers are healthy, open **http://localhost** in your browser.

To populate sample data (25 candidates, 30 districts, 60 centres, 3 shifts, and answer keys):

```bash
npm install
npm run build
node --import tsx scripts/seed-demo.ts
```

### Fast Local Mode (Optional, for low-RAM laptops)

If you prefer running only PostgreSQL, Redis, and S3 object storage in Docker while running the Node.js services directly on your machine:

```bash
docker compose up -d --wait postgres redis minio
npm install
npm run build
node scripts/run-local.mjs
```

Then open **http://localhost:5173** in your browser, and point scripts to it with:
- PowerShell: `$env:PARIKSHA_BASE_URL = "http://localhost:5173"`
- Bash: `export PARIKSHA_BASE_URL=http://localhost:5173`

---

## 2. How to Log In (Demo Roles & Accounts)

When you open the app, you will land on the **Sign In / Create Account** page:
- **Create a new account:** Click **Create Account**, enter your name, email, password (6+ characters), and choose any role (`Candidate`, `Board Administration`, `Subject Expert`, `Scanning Hub Operator`, or `Recruiting Department`).
- **Quick evaluation logins:** Use the role buttons under **Quick Demo Role Access** on the Sign In page to enter directly as `ADMIN`, `CANDIDATE`, `EXPERT`, `HUB_OPERATOR`, or `DEPARTMENT`.

---

## 3. Running Tests, Scenarios & Load Test

1. **Automated Unit & Randomized Invariant Tests** (verifies scoring, normalisation, tie-breakers, HMAC signing, event versioning, and 50 random allocation seeds):
   ```bash
   npm test
   ```

2. **End-to-End Scenario Runner** (runs all 18 failure & concurrency scenarios against the live running system, repeatable from a seed):
   ```bash
   npm run scenario -- --scenario=all --seed=42
   # Or run one specific scenario:
   npm run scenario -- --scenario=4 --seed=42
   ```

3. **Scaled-Down Result Lookup Load Test** (measures real throughput and p50/p95/p99 latency on result lookups):
   ```bash
   npm run loadtest
   ```

---

## 4. Scaling Workers & Testing Worker Failure

Each background job type (`allocation-worker`, `scoring-worker`, `notification-worker`) runs in its own worker pool reading from BullMQ queues. You can scale any worker horizontally with one command:

```bash
# Run 3 copies of allocation/admit-card workers and 3 copies of scoring workers
docker compose up -d --scale allocation-worker=3 --scale scoring-worker=3

# Simulate a worker crash mid-run while jobs continue on surviving workers
docker kill <worker-container-name>
```

---

## 5. Project Documents

- **[Solution & Architecture Document](docs/solution.md)** — Requirements we derived, stakeholder conflicts and how we resolved them, architecture diagram, service/worker boundaries, decision records, scenario pass matrix, known limitations, and AI verification notes.
- **[OpenAPI Specification](docs/openapi.yaml)** — Complete API contract for public, candidate, admin, and department endpoints.
- **[Events & Queues Catalogue](docs/events.md)** — Domain events, v1/v2 schema compatibility, BullMQ queues, retry/DLQ policies, and how departments verify HMAC-SHA256 webhook signatures.
- **[Operations & Scaling Document](docs/operations.md)** — Real measured load-test numbers, capacity plan for 9 lakh admit cards and 20 lakh result-day lookups, bottlenecks, monitoring alerts, and monthly cost estimate.
