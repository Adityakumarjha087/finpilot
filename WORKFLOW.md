# How FinPilot works

FinPilot is a three-service application: a React single-page app, a Spring Boot API that owns all business
logic and the database, and a small FastAPI service that hosts the machine-learning models. The browser only
ever talks to the API; the API talks to PostgreSQL, Redis (optional) and the ML service.

## Architecture overview

| Layer | Code | Runs on (production) | Runs on (local) |
|---|---|---|---|
| Web app (React 19, Vite, Tailwind 4) | `frontend/` | Vercel project `finpilot` (static build) | `npm run dev` on :20800, or the nginx container |
| API (Java 21, Spring Boot 3.5) | `backend/` | Render web service `finpilot-api` (Docker) | container on :20801 |
| ML service (Python 3.12, FastAPI) | `ml/` | Render web service `finpilot-ml` (Docker) | container on :20802 |
| Database | Flyway migrations in `backend/src/main/resources/db/migration` | managed PostgreSQL (Neon) | `postgres:16-alpine` on :20810 |
| Rate-limit store | `backend/.../ratelimit` | in-memory (`RATE_LIMIT_BACKEND=memory`) | Redis 7 on :20811 |

## Request / data flow

```mermaid
flowchart LR
    subgraph Browser
      SPA[React SPA<br/>TanStack Query, React Router]
    end
    SPA -->|HTTPS JSON /api/v1<br/>Bearer access token| API
    subgraph API[Spring Boot API]
      SEC[SecurityConfig + JWT filter<br/>rate-limit filter] --> CTRL[Controllers]
      CTRL --> SVC[Services: import, transactions,<br/>budgets, goals, dashboard,<br/>forecast, anomalies, assistant]
      SVC --> REPO[JPA repositories]
      SVC --> MLC[MlClient]
      SVC --> LLM[LlmProvider<br/>fake / Anthropic / OpenAI / Gemini / Ollama]
      SVC --> RO[ReadOnlyQueryExecutor]
    end
    REPO -->|read/write role| PG[(PostgreSQL)]
    RO -->|finpilot_readonly role<br/>nl_* views, READ ONLY tx| PG
    SEC -.->|optional| RD[(Redis)]
    MLC -->|X-Internal-Token| ML[FastAPI ML service<br/>categorise, train, forecast, anomalies]
    ML --> MD[(model files<br/>ML_MODEL_DIR)]
```

Typical paths:

1. **Sign in** - `POST /api/v1/auth/login` returns a short-lived JWT access token and a rotating refresh
   token (optionally after a TOTP step, `/auth/login/mfa`). The SPA keeps the access token in memory and the
   refresh token in `localStorage` (`frontend/src/lib/tokens.ts`), and `api-client.ts` refreshes on 401.
2. **Import a statement** - the Import page uploads CSV/XLSX, the API (`importing/`) parses it, suggests a
   column mapping, de-duplicates rows, stores `transactions`, then calls the ML service `POST /v1/categorize`.
   Merchant rules from user corrections win over the model.
3. **Dashboard, budgets, goals, subscriptions** - computed in the API from SQL aggregates
   (`dashboard/SpendQueries`, `budget/`, `goal/SavingsPlanner`, `recurring/RecurringDetector`).
4. **Forecast and anomalies** - the API sends monthly series / transactions to `POST /v1/forecast` (ETS)
   and `POST /v1/anomalies` (Isolation Forest) and adds plain-English reasons.
5. **Ask (text-to-SQL)** - `AssistantService` asks the configured `LlmProvider` for SQL, `SqlValidator`
   allows only one `SELECT` over allow-listed `nl_*` views, then `ReadOnlyQueryExecutor` runs it as the
   read-only role with `finpilot.user_id` bound, and `ChartSuggester` picks a chart.
6. **Active learning** - category corrections are stored; `RetrainService` (cron `RETRAIN_CRON`) retrains the
   categoriser through `POST /v1/train` once enough corrections accumulate.

## Main components

### Frontend (`frontend/src`)
* `App.tsx` - routes: `/login`, `/register`, then protected `/`, `/transactions`, `/import`, `/budgets`,
  `/forecast`, `/anomalies`, `/ask`, `/subscriptions`, `/goals`, `/settings`, `/audit`, `/admin/ml`.
* `lib/api-client.ts`, `lib/api.ts` - typed fetch wrapper, problem+json errors, token refresh.
  `VITE_API_URL` is baked in at build time when the SPA is hosted apart from the API.
* `lib/auth.tsx`, `components/protected-route.tsx` - session state and route guard.
* `lib/theme.tsx`, `components/theme-toggle.tsx`, `public/theme-init.js` - light/dark theme. The choice is
  stored in `localStorage` (`finpilot.theme`), defaults to the OS preference, and `theme-init.js` sets the
  `dark` class before first paint (an external file because the CSP forbids inline scripts).
* `components/app-shell.tsx` - sidebar, header, mobile sheet navigation. `components/ui/` - Radix-based
  primitives. Colours are CSS variables in `index.css`.

### Backend (`backend/src/main/java/com/finpilot`)
* `auth/`, `security/`, `config/SecurityConfig` - JWT, refresh-token rotation, TOTP 2FA, RBAC,
  AES-GCM encrypted columns (`EncryptedStringConverter`), CORS and security headers.
* `importing/`, `transaction/` - statement parsing and transaction CRUD, categorisation, merchant rules.
* `budget/`, `goal/`, `recurring/`, `dashboard/`, `forecast/`, `anomaly/` - feature services and controllers.
* `assistant/`, `ai/` - text-to-SQL pipeline and pluggable LLM providers.
* `ml/MlClient` - HTTP client for the ML service. `admin/` - model info and retrain runs.
* `audit/` - audit log of security-relevant events. `ratelimit/` - Redis or in-memory limiter.
* `seed/DemoDataSeeder` - seeds the demo and admin users with synthetic data when `SEED_DEMO_DATA=true`.

### ML service (`ml/src/finpilot_ml`)
* `main.py` - FastAPI app: `GET /health`, and token-protected `/v1/categories`, `/v1/model`,
  `/v1/categorize`, `/v1/train`, `/v1/forecast`, `/v1/anomalies`, `/v1/synthetic/transactions`.
* `categorizer.py` (TF-IDF + logistic regression), `forecasting.py` (statsmodels ETS),
  `anomaly.py` (Isolation Forest), `synthetic.py` (synthetic statements), `scripts/evaluate.py` (metrics).

## Data model

Created by Flyway (`V1__core_schema.sql` ... `V4__lock_down_set_config.sql`):

| Table / view | Purpose |
|---|---|
| `users` | accounts, role, encrypted TOTP secret, lockout counters |
| `refresh_tokens` | hashed rotating refresh tokens |
| `import_batches` | one row per uploaded statement |
| `transactions` | booked transactions, category + source + confidence, anomaly status |
| `category_corrections`, `merchant_rules` | user feedback used for rules and retraining |
| `budgets`, `goals` | monthly category budgets and savings goals |
| `audit_events` | security / activity log |
| `assistant_queries` | history of Ask questions and generated SQL |
| `ml_training_runs` | retrain history |
| `nl_transactions`, `nl_budgets`, `nl_goals` | per-user views, the only objects the read-only role can query |

## External services

* PostgreSQL (Neon in production), optional Redis.
* Optional LLM provider (`LLM_PROVIDER`); the default `fake` provider is offline and deterministic.
* Vercel (static hosting of the SPA) and Render (Docker hosting of the API and ML service).

## Local setup

```bash
./infra/gen-env.sh                 # writes .env with random secrets
docker compose up -d --build       # postgres, redis, ml, backend, frontend
open http://localhost:20800        # see README "Demo account"
```

Without Docker for the app itself: run Postgres/Redis via compose, then `cd ml && uv run uvicorn
finpilot_ml.main:app --port 20802`, `cd backend && mvn spring-boot:run`, `cd frontend && npm run dev`.

## Tests

| Suite | Command |
|---|---|
| Frontend lint / types / unit (Vitest) / build | `cd frontend && npm run lint && npm run typecheck && npm test && npm run build` |
| Frontend end-to-end (Playwright) | `E2E_BASE_URL=http://localhost:20800 npm run test:e2e` against the compose stack |
| Backend unit + integration (JUnit 5, Testcontainers) | `cd backend && mvn verify` (or `./infra/mvn.sh verify`; needs Docker) |
| ML | `cd ml && uv run pytest && uv run ruff check . && uv run mypy` |
| Smoke | `./scripts/smoke.sh` against a running stack |

CI (`.github/workflows/ci.yml`) runs all of the above on every push.

## Deployment

* **Frontend** - Vercel project `finpilot`, built from `frontend/` (`npm run build`, output `dist`,
  SPA rewrites and security headers in `frontend/vercel.json`). Deployed with the Vercel CLI from the
  `frontend` directory with `VITE_API_URL` pointing at the Render API. The project's root directory setting is
  `.`, so Git-triggered builds from the repository root fail; deploy with
  `vercel deploy --prod --build-env VITE_API_URL=<api origin>` from `frontend/`.
* **API** - Render web service `finpilot-api` (Docker, root `backend`, health check `/actuator/health`),
  auto-deploys on pushes that touch `backend/`. Flyway migrates on start.
* **ML** - Render web service `finpilot-ml` (Docker, root `ml`, health check `/health`), auto-deploys on
  pushes that touch `ml/`.
* Free Render instances sleep when idle; the first request can take about a minute.

## Environment variables (names only)

* **API:** `DB_URL`, `DB_USER`, `DB_PASSWORD`, `DB_READONLY_URL`, `DB_READONLY_USER`, `DB_READONLY_PASSWORD`,
  `JWT_SECRET`, `JWT_ACCESS_TTL`, `JWT_REFRESH_TTL`, `FINPILOT_ENCRYPTION_KEY`, `ML_BASE_URL`,
  `ML_SERVICE_TOKEN`, `ML_TIMEOUT`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_TIMEOUT`,
  `REDIS_HOST`, `REDIS_PORT`, `RATE_LIMIT_BACKEND`, `RATE_LIMIT_LOGIN`, `RATE_LIMIT_API`,
  `CORS_ALLOWED_ORIGINS`, `APP_TIMEZONE`, `SEED_DEMO_DATA`, `RETRAIN_MIN_CORRECTIONS`, `RETRAIN_CRON`,
  `LOG_FORMAT`, `LOG_LEVEL`, `SERVER_PORT`.
* **ML service:** `ML_SERVICE_TOKEN`, `ML_MODEL_DIR`, `ML_LOG_LEVEL`, `ML_MAX_BATCH`.
* **Frontend (build time):** `VITE_API_URL`. Dev server only: `VITE_BACKEND_URL` (proxy target).
* **Docker Compose:** `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` (see `.env.example`).
