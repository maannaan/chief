# CHIEF — Personal Autonomous Intelligence Platform

> *"One Chief. An adaptive workforce. One mission."*

CHIEF is a local-first, TypeScript-native autonomous mission execution platform engineered for **controlled, auditable, and crash-resilient AI operations**. Through a single conversational operator workspace, CHIEF converts natural-language objectives into verifiable task DAGs, enforces workspace trust and cryptographic plan-hash approvals, routes work across specialized agent roles under a strict tool perimeter, and protects every state transition with SQLite transactions, execution leases, monotonic fencing tokens, and immutable audit logs.

---

## Why CHIEF?

- **Cryptographically Bound Execution**: Mission plans are canonically hashed (`SHA-256` `planHash`) before execution. Every tool invocation, micro-approval, and atomic execution transition revalidates that neither tasks, workspace root, nor execution scope drifted since human sign-off.
- **Persistent Concurrency & Crash Safety**: SQLite-backed execution leases (`30s` TTL, `10s` heartbeat, monotonic `executionLeaseToken`) prevent duplicate concurrent runs across requests or processes and fence stale workers after crashes, cancellations, or mission reopens.
- **Conservative Recovery — Never Silent Replay**: Mutating or verifying tasks interrupted by a server crash or operator cancellation fail closed as `UNCERTAIN_OUTCOME`, blocking automatic replay until an operator manually inspects the workspace and explicitly acknowledges recovery.
- **Zero-Native-Build Local Stack**: Built on Node.js 24 native `node:sqlite` (WAL mode + `BEGIN IMMEDIATE` transactions) with Drizzle ORM, Fastify 5, and React 18 + Vite — zero C/C++ node-gyp toolchain required.

---

## Core Capabilities

### 1. Conversational Workspace & DAG Mission Planning
- Multi-turn **Conversations** (`POST /api/conversations/:id/messages`) classify user intent (`MISSION_OBJECTIVE`, `CONVERSATION`, `CLARIFICATION_REQUIRED`, `CONTROL_COMMAND`) and maintain persistent **Memories** (`/api/memories`).
- **Mission Planner** decomposes objectives into topologically ordered task DAGs (`packages/core/src/planning/dag.ts`) capped at 20 sequential tasks with cycle/dangling-dependency validation and deterministic tie-breaking (`sequenceOrder ASC, id ASC`).
- **Specialist Agent Roles** with least-privilege tool capabilities (`ROLE_CAPABILITIES`):
  - `researcher`: `list_directory`, `read_file`, `search_files`
  - `engineer`: read tools + `write_file`, `execute_approved_command`
  - `reviewer`: `list_directory`, `read_file`, `inspect_diff`, `run_approved_verification`

### 2. Workspace Trust, Execution Scopes & Plan Approval
- **Explicit Workspace Trust**: Workspaces must be canonicalized (`realpathSync`) and granted verification trust (`/api/workspaces/trust`) with optional HMAC-signed `VerificationTrustProof` tokens. Trust can be revoked at any time (`/api/workspaces/revoke-trust`).
- **Four Granular Execution Scopes** (`ExecutionScope`):
  - `read_only` — Read/search workspace files only.
  - `workspace_write` — File inspection and writes inside the approved workspace root.
  - `verification_only` — Read inspection plus server-defined verification profiles (`run_approved_verification`).
  - `full_execution` — Authorized reads, writes, verification, and vetted commands.
- **Single-Approval Plan Binding (`POST /api/missions/:id/approve`)**: Atomically locks `plan_hash`, `workspace_root`, `approved_at`, `approved_by`, `execution_scope`, and `approval_audit_id` while writing an immutable `mission_plan_approval` entry in `audit_logs`.

### 3. Controlled Execution & Single-Use Micro-Approvals
- **Bounded Sequential DAG Scheduler** executes one task at a time inside the approved workspace, verifying prerequisites (`DONE`) before dispatching each node.
- **Interactive Micro-Approvals (`WAITING_APPROVAL`)**: Risk-gated tool invocations pause execution with a time-limited, SHA-256 context-bound `ApprovalRequest` (`file_write`, `command_exec`, `network_request`).
- **Atomic Single-Use Consumption (SEC-03)**: Approving (`/api/approvals/:id/respond`) validates payload hash, expiry, and non-terminal parent task/mission state; resuming execution consumes the approval atomically (`WHERE id = ? AND status = 'APPROVED'`) into `CONSUMED`, preventing replay or double-execution races.

### 4. Crash Recovery, Leases, Cancellation & Reopen Lifecycle (Stage 5.4)
- **Persistent Execution Leases (Stage 5.4-C1)**: Synchronous in-process mutex combined with SQLite atomic acquisition (`BEGIN IMMEDIATE`) transitions `PLANNING` / `WAITING_APPROVAL` / `EXECUTING` -> `EXECUTING`, increments `execution_lease_token`, enforces strict lease field consistency (`LeaseIntegrityError` fail-closed on corrupt/partial metadata), and revalidates the live `planHash` and approval binding at entry.
- **Startup Crash Classification (Stage 5.4-C2)**: On boot (`scanAndReconcileInterruptedExecutions`), active unexpired leases are left untouched while interrupted executions are classified idempotently inside a transaction:
  - Read-only `IN_PROGRESS` tasks (`list_directory`, `read_file`, `search_files`, `inspect_diff`) -> `INTERRUPTED_FAILURE` (safe to retry without uncertain-outcome ceremony).
  - Mutating/`null`/unknown `IN_PROGRESS` and all `VERIFYING` tasks -> `UNCERTAIN_OUTCOME` (`requiresManualReconciliation: true`).
  - Valid `WAITING_APPROVAL` missions are preserved (`EXPIRED` applied cleanly to timed-out pending approvals).
- **Transactional Cancellation (Stage 5.4-D)**: `POST /api/missions/:id/cancel` atomically reconciles `IN_PROGRESS` (`CANCELLED_READ_ONLY` vs fail-closed `UNCERTAIN_OUTCOME`), `VERIFYING` (`UNCERTAIN_OUTCOME`), `WAITING_APPROVAL` (`CANCELLED_WAITING_APPROVAL` + expires `PENDING`/`APPROVED` approvals while failing closed if `CONSUMED`), and never-started `PENDING` (`CANCELLED_NOT_STARTED`); clears leases; bumps `execution_lease_token`; and increments `cancellationCount` while preserving `lastCancelledAt`.
- **Bounded Retry & Safe Downstream Recovery (Stage 5.4-D)**: `POST /api/tasks/:id/retry` runs inside `BEGIN IMMEDIATE`, blocks retries on cancelled missions or active leases (`409`), enforces `MAX_TASK_RETRIES = 5`, requires explicit `UNCERTAIN_OUTCOME` workspace-inspection acknowledgment, records `OPERATOR_ACTION` audit entries (never mislabeled `HUMAN_APPROVED`), and topologically unblocks `DEPENDENCY_BLOCKED` descendants **only** when proven never started with zero side effects and zero remaining failed prerequisites. Execution refuses to start (`acquireExecutionLease`) while any task remains `FAILED`.
- **Explicit Mission Reopen (Stage 5.4-D)**: `POST /api/missions/:id/reopen` transitions a cancelled mission (`status === "FAILED"` with `cancelledAt`) back to `PLANNING`, preserves `lastCancelledAt`, `cancellationCount`, and immutable audit rows, increments `reopenCount` and `execution_lease_token`, clears `cancelledAt` and **all** stale authorization bindings (`approvedAt`, `planHash`, `executionScope`, `workspaceRoot`, `approvalAuditId`) to require fresh plan approval and trust checks, and restores safely cancelled tasks (`CANCELLED_NOT_STARTED`, `CANCELLED_WAITING_APPROVAL`, `CANCELLED_READ_ONLY`) while preserving `DONE` and refusing to revive `UNCERTAIN_OUTCOME` tasks.

```mermaid
flowchart LR
    DRAFT["DRAFT"] --> PLANNING["PLANNING (Approve Plan + Trust)"]
    PLANNING -->|"Lease Acquired (Token + 1)"| EXECUTING["EXECUTING"]
    EXECUTING -->|"Micro-Approval Needed"| WAITING["WAITING_APPROVAL"]
    WAITING -->|"Approved + Resumed"| EXECUTING
    EXECUTING -->|"All Tasks DONE"| COMPLETED["COMPLETED"]
    PLANNING -->|"Cancel"| CANCELLED["FAILED (cancelledAt Set)"]
    EXECUTING -->|"Cancel"| CANCELLED
    WAITING -->|"Cancel"| CANCELLED
    EXECUTING -->|"Failure / Startup Recovery"| FAILED["FAILED (cancelledAt Null)"]
    FAILED -->|"POST /tasks/:id/retry (<= 5, Zero-Side-Effect Descendants Unblocked)"| PLANNING
    CANCELLED -->|"POST /missions/:id/reopen (History Kept, Approvals Cleared)"| PLANNING
```

### 5. Operator Control Deck (`apps/web`)
React 18 + Vite frontend workspace communicating strictly via authenticated headers and real-time SSE (`/api/events` with exponential backoff and malformed-frame safety):
- `AuthBanner` — Static token bootstrap (`/api/auth/token`) or IdP bearer token entry + identity failure handling.
- `MissionDagView` & `TaskRow` — Interactive DAG topological levels, tool indicators, output inspection, and guided `UNCERTAIN_OUTCOME` retry confirmation checklists.
- `WorkspaceTrustPanel` & `PlanApprovalCard` — Canonical workspace trust grant/revocation and `expectedPlanHash`-pinned plan approval.
- `MissionExecutePanel` — Live execution, resume, irreversible cancel confirmation, and clean objective re-planning controls.
- `MicroApprovalDrawer` & `AuditDrawer` — Payload-verified micro-approval review drawer and mission-scoped redacted audit timeline.

---

## Architecture & Repository Layout

This repository is a **pnpm monorepo** configured with strict TypeScript (`tsconfig.base.json`):

```text
chief/
├── packages/
│   ├── types/                         # @chief/types — domain, SSE, runtime, security, lifecycle contracts
│   │   └── src/
│   │       ├── mission.ts             # Mission/Task FSM types, MAX_TASK_RETRIES, lifecycle payloads
│   │       ├── security.ts            # ExecutionScope, ApprovalRequest, ApprovalDecision, AuditLogEntry
│   │       ├── events.ts              # ChiefServerEvent union for /api/events SSE
│   │       ├── conversation.ts        # Conversation & intent classification types
│   │       ├── memory.ts              # Persistent memory record types
│   │       ├── runtime.ts             # Tool invocation & verification profiles
│   │       └── health.ts              # Health status contract
│   └── core/                          # @chief/core — Fastify API, SQLite/Drizzle persistence, execution engine
│       └── src/
│           ├── db/                    # client.ts (8 versioned migrations + triggers), schema.ts
│           ├── mission/               # manager.ts (FSM, approval, retry, reopen), lifecycle-payloads.ts
│           ├── planning/              # planner.ts, dag.ts (Kahn topological validator)
│           ├── execution/             # engine.ts, scheduler.ts (leases, fencing, recovery, cancel), plan-hash.ts
│           ├── security/              # identity.ts (static/IdP JWT + HMAC), approvals.ts, jail.ts, policy.ts, audit.ts
│           ├── conversation/          # manager.ts, intent.ts
│           ├── memory/                # store.ts
│           ├── llm/                   # anthropic.ts, mock.ts, provider.ts, schema.ts
│           ├── routes/                # health.ts, missions.ts, security.ts, conversations.ts, memories.ts
│           └── test-*.ts              # Unit, security, adversarial, migration, and lifecycle suites
├── apps/
│   └── web/                           # @chief/web — React 18 + Vite operator console
│       └── src/
│           ├── api/                   # client.ts, sse.ts
│           ├── state/                 # session.ts, missionControl.ts
│           └── components/            # AuthBanner, MissionDagView, PlanApprovalCard, MissionExecutePanel, ...
├── data/                              # Local runtime data & chief.db (gitignored)
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## Security & Persistence Architecture

### Authentication & Operator Identity Modes
- **`static` mode (default in dev/test)**: Authenticates requests via `X-Chief-Auth` or `Authorization: Bearer` using a 256-bit ephemeral token (or `CHIEF_AUTH_TOKEN` in production, required $\ge 32$ chars in `NODE_ENV=production`) paired with HMAC session reference derivation (`CHIEF_HMAC_SECRET`, exact 64-hex-char 32-byte key on disk at `0400`/`0600` mode or via env).
- **`idp` mode (`CHIEF_AUTH_MODE=idp`)**: Enforces fail-closed JWT verification (`StandardJwtVerifier` via `jose`) supporting `HS256`, `RS256`, and `ES256` **SPKI-only** verification keys (`-----BEGIN CERTIFICATE-----` rejected at startup before listening; RSA strength and EC P-256 curve validated up front), mandatory `exp` and `sub` claims, issuer/audience validation, and comma-separated `CHIEF_OPERATOR_SUBJECT` allowlist enforcement.
- **CSRF, Origin & Host Defense**: Binds to `127.0.0.1` by default, rejects untrusted `Host` headers (DNS rebinding guard) and cross-origin browser requests outside `http://localhost:5173` / `http://127.0.0.1:5173`, and strips client-spoofable identity headers (`checkIdentityAntiSpoofing`).

### Execution & Tool Hardening Controls (`SEC-01` – `SEC-10`)

| Control | Summary |
| :--- | :--- |
| **SEC-01** Path Safety | Rejects binary path traversal (`./`, `../`, `/tmp`, workspace executables); resolves vetted system binaries only. |
| **SEC-02** API & Role Binding | Authenticated routes, Host/Origin validation, and server-side role lookup preventing role forgery. |
| **SEC-03** Single-Use Approvals | Atomic `APPROVED -> CONSUMED` SQLite guard eliminating replay and concurrent race execution. |
| **SEC-04** Script Restrictions | Blocks `node -e/-r/script.js`, arbitrary `pnpm`/`npm` scripts, `git -c`/hooks/`commit`. |
| **SEC-05** Context Hashing | Canonical JSON SHA-256 hash over mission, task, role, tool, workspace root, and params. |
| **SEC-06** Process Tree Kill | Detached POSIX process groups terminated cleanly (`SIGTERM` then `SIGKILL` on `-pid`). |
| **SEC-07** Versioned Migrations | Transactional SQLite `PRAGMA user_version` migrations (`v1 -> v8`) with rollback safety. |
| **SEC-08** Protected Paths | Blocks read/write access to `.git`, `.env*`, `data/*.db`, `package.json`, and workspace escapes/symlinks. |
| **SEC-09** Env Allowlisting | Strips ambient secrets, `NODE_OPTIONS`, `DYLD_*`, `LD_*`, `GIT_*`; passes strict minimal env allowlist. |
| **SEC-10** Audit Redaction & Immutability | Append-only SQLite triggers (`prevent_audit_logs_update`, `prevent_audit_logs_delete`) + redaction of OpenAI/GitHub/AWS keys, JWTs, Bearer tokens, PEM private keys, and URL passwords. |

> [!IMPORTANT]
> **Security Model Disclosure:** CHIEF's execution perimeter provides application-level defense-in-depth (workspace jail canonicalization, non-shell `execFile` argument arrays, command/profile allowlists, environment scrubbing, and process-group teardown). It is **not** an OS kernel container or VM sandbox (such as Docker, gVisor, or Firecracker). Residual filesystem TOCTOU risks between canonicalization and OS syscall execution remain governed defensively where OS primitives allow.

### Database Schema & Migrations (`v1` -> `v8`)
SQLite runs via `node:sqlite` in `WAL` mode with `PRAGMA foreign_keys = ON`. Schema tables in [packages/core/src/db/schema.ts](file:///Users/mananpaliwal/Desktop/Manan/Chief/packages/core/src/db/schema.ts):
- `missions` (plan hashes, approval metadata, execution scope, persistent leases & fencing tokens, cancellation & reopen history)
- `tasks` (`PENDING | IN_PROGRESS | WAITING_APPROVAL | VERIFYING | DONE | FAILED`, dependencies JSON, `retry_count`, `started_at`, `current_tool`, `current_approval_id`)
- `approvals` (`PENDING | APPROVED | REJECTED | EXPIRED | CONSUMED`, `payload_hash`, TTL `expires_at`)
- `artifacts`
- `audit_logs` (strictly append-only via SQLite `BEFORE UPDATE` / `BEFORE DELETE` triggers; `approval_decision` includes `AUTO_APPROVED`, `HUMAN_APPROVED`, `REJECTED`, `BLOCKED_POLICY`, `OPERATOR_ACTION`)
- `workspace_trust`
- `conversations` & `messages`
- `memories`

---

## REST & Streaming API Reference

All non-health routes require authentication (`X-Chief-Auth` or `Authorization: Bearer`).

| Group | Method & Path | Purpose |
| :--- | :--- | :--- |
| **Health / Auth** | `GET /api/health` | Server health, DB status, and runtime metadata. |
| | `GET /api/auth/token` | Returns ephemeral session token in `static` mode; returns explicit disabled status in `idp` mode. |
| | `GET /api/events` | Authenticated SSE stream of `mission_status`, `task_status`, `approval_required`, and 20s heartbeats. |
| **Planning & Lifecycle** | `POST /api/missions/plan` | Generates and persists a validated `PLANNING` mission + DAG + `planHash`. |
| | `GET /api/missions`, `GET /api/missions/:id` | Lists or fetches mission and task states. |
| | `POST /api/missions`, `POST /api/missions/:id/tasks` | Low-level mission creation and transactional task appending. |
| | `GET /api/missions/:id/dag` | Returns topological DAG metadata and live `planHash`. |
| | `POST /api/missions/:id/approve` | Locks `planHash`, canonical `workspaceRoot`, `executionScope`, trust proof, and `HUMAN_APPROVED` audit row. |
| | `POST /api/missions/:id/execute` | Acquires persistent execution lease and runs/resumes sequential DAG execution (`409` on lease conflict). |
| | `POST /api/missions/:id/cancel` | Atomically cancels mission, reconciles all active/pending tasks, expires approvals, releases lease, and increments fencing token. |
| | `POST /api/missions/:id/reopen` | Explicitly reopens cancelled mission to `PLANNING`, preserves cancellation history, clears prior approval bindings, and increments fencing token. |
| | `POST /api/tasks/:id/retry` | Retries failed task (`<= 5`), requires `UNCERTAIN_OUTCOME` acknowledgment when applicable, unblocks safe `DEPENDENCY_BLOCKED` descendants, and logs `OPERATOR_ACTION`. |
| | `POST /api/missions/:id/status`, `POST /api/tasks/:id/status` | FSM-validated status transitions. |
| **Security & Trust** | `GET /api/approvals`, `POST /api/approvals/:id/respond` | Lists pending approvals; approves/rejects atomically with parent task/mission race guard. |
| | `POST /api/tools/execute` | Direct centrally gated tool execution endpoint. |
| | `GET /api/audit-logs` | Filtered immutable audit trail (`missionId`, `taskId`). |
| | `GET /api/workspaces/trust`, `POST /api/workspaces/trust`, `POST /api/workspaces/revoke-trust` | Lists, grants, and revokes trusted workspaces (`VerificationTrustProof`). |
| **Conversations & Memory** | `GET /api/conversations`, `POST /api/conversations`, `GET /api/conversations/:id`, `DELETE /api/conversations/:id` | Conversation CRUD. |
| | `POST /api/conversations/:id/messages` | Processes user turns with intent classification and optional plan creation. |
| | `GET/POST/PUT/DELETE /api/memories` | Persistent operator/workspace memory store. |

---

## Configuration & Environment Variables

| Variable | Default / Behavior | Notes |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | Localhost-bound by default (`SEC-02`). |
| `CHIEF_DB_PATH` | `<cwd>/data/chief.db` | SQLite database file path (or `:memory:` for tests). |
| `CHIEF_AUTH_MODE` | `static` | `"static"` or `"idp"`. Required explicitly in `NODE_ENV=production`. |
| `CHIEF_AUTH_TOKEN` | Ephemeral 256-bit random | Required ($\ge 32$ chars) when `CHIEF_AUTH_MODE=static` in production. |
| `CHIEF_HMAC_SECRET` | Auto-generated in `dataDir` | 64-hex-char (`32`-byte) secret (`0600`/`0400`). Required in production. |
| `CHIEF_OPERATOR_SUBJECT` | Optional (dev/test) | Comma-separated allowlist of authorized operator subjects (required non-empty in production). |
| `CHIEF_IDP_ALGORITHM` | `—` | `HS256`, `RS256`, or `ES256` when `CHIEF_AUTH_MODE=idp`. |
| `CHIEF_IDP_ISSUER` / `CHIEF_IDP_AUDIENCE` | `—` | Required JWT issuer and audience in IdP mode. |
| `CHIEF_IDP_VERIFICATION_KEY` | `—` | 64-hex HMAC secret (`HS256`) or SPKI PEM public key (`RS256`/`ES256`; certificates rejected). |
| `CHIEF_LLM_PROVIDER` | Auto (`anthropic` if model configured, else `mock` in non-prod) | Explicit provider selection (`anthropic` or `mock`; `mock` blocked in production unless explicitly tested). |
| `CHIEF_LLM_MODEL` / `CHIEF_LLM_API_KEY` / `CHIEF_LLM_BASE_URL` | Anthropic defaults | Model config (`CHIEF_LLM_TIMEOUT_MS` default `45000`, `CHIEF_LLM_MAX_RETRIES` default `2`). |

---

## Prerequisites & Quickstart

### Prerequisites
- **Node.js**: v24.x (verified on Node `v24.19.0`, uses native `node:sqlite`)
- **pnpm**: v10.x or v12.x (`corepack enable pnpm`)

### Install & Build
```bash
pnpm install
pnpm build
```
*(In offline/sandboxed environments where `pnpm` registry verification is unavailable, run workspace builds directly: `./node_modules/.bin/tsc -p packages/types/tsconfig.json && ./node_modules/.bin/tsc -p packages/core/tsconfig.json && ./node_modules/.bin/tsc -p apps/web/tsconfig.json && ./apps/web/node_modules/.bin/vite build apps/web`.)*

### Run Development Servers
```bash
pnpm dev
```
Or separately:
- **Backend Core (`@chief/core`)**: `pnpm dev:core` (`http://127.0.0.1:3001`)
- **Frontend Web (`@chief/web`)**: `pnpm dev:web` (`http://localhost:5173`)

---

## Automated Verification Suites

Run all core tests via `pnpm test` (`pnpm --filter @chief/core test`) or run individual suites with `./node_modules/.bin/tsx <path>`:

| Suite | Coverage | Verified Status |
| :--- | :--- | :--- |
| `packages/core/src/test-verification.ts` | FSM guards, cross-entity integrity, transactions, REST validation | **15/15 PASSED** |
| `packages/core/src/test-security.ts` | Path traversal, symlinks, role/tool matrix, timeouts, secret scrubbing, approvals | **15/15 PASSED** |
| `packages/core/src/test-security-remediation.ts` | SEC-01 through SEC-10 adversarial security suite | **PASSED** |
| `packages/core/src/test-phase41.ts` | Auth boundaries, command narrowing, verification profiles, workspace trust | **PASSED** |
| `packages/core/src/test-phase42.ts` | Conversations, memory store, LLM provider factory & mock/schema contracts | **PASSED** |
| `packages/core/src/test-phase43.ts` | Intent analyzer, planner DAG ordering, Migration 5 idempotency | **PASSED** |
| `packages/core/src/test-phase44-stage1.ts` | Types, Migration 6 (`v5 -> v6`), append-only `audit_logs` triggers | **10/10 PASSED** |
| `packages/core/src/test-phase44-stage2.ts` | Canonical `planHash`, operator identity HMAC, plan approval & audit binding | **24/24 PASSED** |
| `packages/core/src/test-phase44-stage3.ts` | Execution scopes, DAG scheduler, micro-approvals, cancellation & recovery | **23/23 PASSED** |
| `packages/core/src/test-phase44-stage4.ts` | Production startup checks, HS256/RS256/ES256 SPKI verification, identity parity | **26/26 PASSED** |
| `packages/core/src/test-stage54-c1.ts` | Persistent SQLite leases, heartbeat/TTL expiry, monotonic fencing tokens, Migration 7 | **21/21 PASSED** |
| `packages/core/src/test-stage54-c2.ts` | Startup crash classification (`UNCERTAIN_OUTCOME` vs `INTERRUPTED_FAILURE`), idempotency | **10/10 PASSED** |
| `packages/core/src/test-stage54-d.ts` | Migration 8, retry bounds (`<= 5`), `OPERATOR_ACTION` audit, diamond/side-effect DAG recovery, transactional cancel + approval race, explicit reopen | **10/10 PASSED** |
| `apps/web/src/test-api-client.ts` | Auth bootstrap, header-only auth, SSE frame/backoff/abort guards | **10/10 PASSED** |
| `apps/web/src/test-stage52.ts` | Session reducer, DAG grouping, trust classification, API client contracts | **10/10 PASSED** |
| `apps/web/src/test-stage53.ts` | Execution/cancel/uncertain-retry gates, scoped micro-approval & audit helpers | **10/10 PASSED** |
