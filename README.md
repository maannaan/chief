<div align="center">

# CHIEF

### **One Chief. An Adaptive Workforce. One Mission.**

A **local-first, TypeScript-native autonomous intelligence platform** for **controlled, auditable, and crash-resilient AI operations**.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-24.x%20(node%3Asqlite)-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5.x-000000?style=flat-square&logo=fastify&logoColor=white)](https://fastify.dev/)
[![React](https://img.shields.io/badge/React-18%20%2B%20Vite-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev/)
[![Local-First](https://img.shields.io/badge/Local--First-Zero%20Native%20Builds-10B981?style=flat-square)](#quickstart)

[Quickstart](#quickstart) • [How It Works](#how-it-works) • [Specialist Workforce](#specialist-workforce--artifacts) • [Security Model](#security--governance-perimeter) • [API Reference](#rest--sse-api-reference) • [Test Suites](#automated-verification-suites)

</div>

---

## What Is CHIEF?

Most AI coding and automation tools run inside an unconstrained loop: they edit files without scoped sign-off, lose state on crashes, silently replay partial side effects, and pass unverified text summaries between steps.

**CHIEF** takes a systems-engineering approach to local autonomous agents. Through a single conversational operator deck, CHIEF turns natural-language objectives into topologically validated task DAGs, binds human approval to a **cryptographic `SHA-256` plan hash**, routes bounded multi-step execution across **least-privilege specialist roles**, persists **content-hashed structured artifacts** between tasks, and protects every state transition with **SQLite `BEGIN IMMEDIATE` transactions, persistent execution leases, and immutable audit logs**.

| Without Governance | With **CHIEF** |
| :--- | :--- |
| Agents run arbitrary shell commands and scripts | Allowlisted `execFile` binaries, scrubbed env (`SEC-09`), workspace jail (`SEC-08`) |
| Plan changes silently after user approval | Canonical `SHA-256` `planHash` + `workspaceRoot` + `executionScope` verified at every gate |
| Crashes or cancels leave half-written state | Fail-closed `UNCERTAIN_OUTCOME` classification + explicit operator acknowledgment |
| Unbounded retry loops and duplicate runs | SQLite leases (`30s` TTL, monotonic fencing tokens) + `MAX_TASK_RETRIES = 5` |
| Unstructured text passed between agents | SHA-256 content-hashed `StructuredArtifact` handoffs with provenance & redaction |

---

## Key Capabilities

### 1. Conversational Workspace & Topological DAG Planning
- **Intent-Aware Conversations** (`POST /api/conversations/:id/messages`): Classifies operator turns (`MISSION_OBJECTIVE`, `CONVERSATION`, `CLARIFICATION_REQUIRED`, `CONTROL_COMMAND`) and maintains persistent workspace **Memories** (`/api/memories`).
- **Deterministic DAG Validation** (`packages/core/src/planning/dag.ts`): Decomposes objectives into cycle-free, topologically ordered task DAGs (capped at 20 tasks) with deterministic tie-breaking (`sequenceOrder ASC, id ASC`).

### 2. Specialist Workforce & Artifacts
- **Least-Privilege Roles (`ROLE_CAPABILITIES`)**:
  - `researcher` — `list_directory`, `read_file`, `search_files`
  - `engineer` — read tools + `write_file`, `execute_approved_command`
  - `reviewer` — `list_directory`, `read_file`, `inspect_diff`, `run_approved_verification`
- **Bounded Specialist Runtime (`SpecialistRunner`)**: Executes LLM-proposed, Zod-validated tool steps strictly through `ExecutionEngine.invokeTool()` with a hard **`MAX_SPECIALIST_STEPS = 8`** budget, checking `AbortSignal` and lease fencing between every step.
- **Exact-Payload `WAITING_APPROVAL` Resumption**: When a tool requires human sign-off (`write_file`, `execute_approved_command`), CHIEF persists the exact tool name and canonical parameters. Upon approval, it resumes that exact invocation without asking the model to regenerate it.
- **Structured Artifacts & Provenance (`ArtifactStore`)**:
  - Persists typed artifacts (`file`, `diff`, `report`, `verification`) with `producingRole`, `producingTool`, `contentHash` (SHA-256), `idempotencyKey`, and automatic credential redaction.
  - Passes integrity-verified `ArtifactReference[]` downstream to dependent tasks; fails closed if an upstream artifact hash is tampered.
  - Enforces **no self-certification**: producer artifacts always start `UNVERIFIED` and can only be marked `VERIFIED` or `FAILED` by an independent `reviewer` task with an `evidenceRef`.
  - Marks prior task artifacts `superseded = 1` atomically inside `retryTask` and `reopenMission` transactions.

### 3. Cryptographic Plan Approval & Workspace Trust
- **Workspace Trust Registry**: Workspaces are canonicalized via `realpathSync` and explicitly trusted (`/api/workspaces/trust`) with optional HMAC-signed `VerificationTrustProof` tokens, revocable at any time.
- **Four Granular Execution Scopes**:
  - `read_only` — Read and search workspace files only.
  - `workspace_write` — File inspection and writes inside the approved workspace root.
  - `verification_only` — Read inspection plus vetted verification profiles (`run_approved_verification`).
  - `full_execution` — Authorized reads, writes, verification, and approved commands.
- **Plan-Hash Binding (`POST /api/missions/:id/approve`)**: Locks `plan_hash`, `workspace_root`, `approved_at`, `approved_by`, `execution_scope`, and `approval_audit_id` with an immutable `HUMAN_APPROVED` audit entry.

### 4. Crash Resilience, Leases, Cancellation & Reopen
- **Persistent Execution Leases**: In-process mutex + SQLite `BEGIN IMMEDIATE` lease acquisition (`30s` TTL, `10s` heartbeat, monotonic `executionLeaseToken`) prevents duplicate runs and fences stale workers (`409 Conflict` / `LeaseIntegrityError`).
- **Startup Crash Classification**: On boot (`scanAndReconcileInterruptedExecutions`), read-only interrupted tasks become `INTERRUPTED_FAILURE` (safe retry), while mutating/unknown `IN_PROGRESS` or `VERIFYING` tasks fail closed as `UNCERTAIN_OUTCOME`.
- **Transactional Cancellation & Reopen**:
  - `POST /api/missions/:id/cancel` atomically classifies every task (`CANCELLED_READ_ONLY`, `CANCELLED_WAITING_APPROVAL`, `CANCELLED_NOT_STARTED`, or `UNCERTAIN_OUTCOME`), expires pending approvals, releases leases, and bumps the fencing token.
  - `POST /api/missions/:id/reopen` returns a cancelled mission to `PLANNING`, preserves cancellation history, **clears all prior approval/scope/workspace bindings**, restores safely cancelled tasks, and preserves `DONE` and `UNCERTAIN_OUTCOME` tasks.
  - `POST /api/tasks/:id/retry` enforces `MAX_TASK_RETRIES = 5`, requires explicit `UNCERTAIN_OUTCOME` workspace-inspection confirmation, logs `OPERATOR_ACTION` (distinct from `HUMAN_APPROVED`), and unblocks zero-side-effect `DEPENDENCY_BLOCKED` descendants.
- **Graceful Shutdown & SSE Cleanup**: `SIGINT`/`SIGTERM` and Fastify close hooks abort active executions, terminate child process groups, clean up active `/api/events` SSE streams/timers, and defer SQLite `.close()` until lingering executions drain.

---

## How It Works

```mermaid
flowchart LR
    DRAFT["DRAFT"] --> PLANNING["PLANNING (Approve Plan + Trust)"]
    PLANNING -->|"Lease Acquired (Token + 1)"| EXECUTING["EXECUTING (Bounded Specialist Loop <= 8 Steps)"]
    EXECUTING -->|"Micro-Approval Needed"| WAITING["WAITING_APPROVAL"]
    WAITING -->|"Exact-Payload Approved"| EXECUTING
    EXECUTING -->|"Artifacts Persisted + Tasks DONE"| COMPLETED["COMPLETED"]
    PLANNING -->|"Cancel"| CANCELLED["FAILED (cancelledAt Set)"]
    EXECUTING -->|"Cancel"| CANCELLED
    WAITING -->|"Cancel"| CANCELLED
    EXECUTING -->|"Failure / Crash Recovery"| FAILED["FAILED (cancelledAt Null)"]
    FAILED -->|"Retry <= 5 (Uncertain Ack if Needed)"| PLANNING
    CANCELLED -->|"Reopen (History Kept, Approvals Cleared)"| PLANNING
```

---

## Quickstart

### Prerequisites
- **Node.js**: `v24.x` (uses native `node:sqlite`, zero `node-gyp` native compilation)
- **pnpm**: `v10.x` or `v12.x` (`corepack enable pnpm`)

### 1. Install & Build
```bash
git clone <your-repo-url>
cd Chief
pnpm install
pnpm build
```
*(In offline/sandboxed environments without registry access, pass `--config.verify-deps-before-run=false` to `pnpm` commands.)*

### 2. Run Locally
```bash
pnpm dev
```
This starts both workspaces in parallel:
- **Backend API (`@chief/core`)**: `http://127.0.0.1:3001` (`pnpm dev:core`)
- **Operator Console (`@chief/web`)**: `http://localhost:5173` (`pnpm dev:web`)

In default `static` auth mode, the backend generates an ephemeral 256-bit token and serves it to the local operator deck via `/api/auth/token`.

---

## Architecture & Repository Layout

```text
chief/
├── packages/
│   ├── types/                         # @chief/types — shared domain, SSE, artifact, security & lifecycle contracts
│   │   └── src/
│   │       ├── artifact.ts            # StructuredArtifact, ArtifactReference, ArtifactVerificationStatus
│   │       ├── mission.ts             # Mission/Task FSM types, MAX_TASK_RETRIES, structured lifecycle payloads
│   │       ├── security.ts            # ExecutionScope, ApprovalRequest, ApprovalDecision, AuditLogEntry
│   │       ├── events.ts              # ChiefServerEvent union for /api/events SSE
│   │       ├── conversation.ts        # Conversation & intent classification contracts
│   │       ├── memory.ts              # Persistent memory record types
│   │       ├── runtime.ts             # Tool invocation & verification profiles
│   │       └── health.ts              # Health & readiness contract
│   └── core/                          # @chief/core — Fastify 5 API, SQLite/Drizzle persistence, execution engine
│       └── src/
│           ├── db/                    # client.ts (9 versioned migrations + triggers + busy_timeout), schema.ts
│           ├── mission/               # manager.ts (FSM, approval, retry, reopen), lifecycle-payloads.ts
│           ├── planning/              # planner.ts, dag.ts (Kahn topological validator)
│           ├── execution/             # engine.ts, scheduler.ts, specialist.ts, artifacts.ts, plan-hash.ts
│           ├── security/              # identity.ts (static/IdP JWT + HMAC), approvals.ts, jail.ts, policy.ts, audit.ts, process.ts
│           ├── conversation/          # manager.ts, intent.ts
│           ├── memory/                # store.ts
│           ├── llm/                   # anthropic.ts, mock.ts, provider.ts, schema.ts
│           ├── routes/                # health.ts, missions.ts, security.ts, conversations.ts, memories.ts
│           └── test-*.ts              # Unit, security, adversarial, lifecycle, E2E HTTP & artifact suites
├── apps/
│   └── web/                           # @chief/web — React 18 + Vite 6 operator console
│       └── src/
│           ├── api/                   # client.ts, sse.ts
│           ├── state/                 # session.ts, missionControl.ts
│           ├── components/            # AuthBanner, MissionDagView, TaskRow, PlanApprovalCard, MissionExecutePanel, MicroApprovalDrawer, AuditDrawer, WorkspaceTrustPanel
│           └── test-*.ts              # API client, state, lifecycle & mounted React UI interaction tests
├── data/                              # Local runtime SQLite DB & HMAC/auth artifacts (gitignored)
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## Security & Governance Perimeter

### Authentication & Identity Modes
- **`static` mode (dev/test default)**: Authenticates via `X-Chief-Auth` or `Authorization: Bearer` using a 256-bit ephemeral token (or `CHIEF_AUTH_TOKEN` $\ge 32$ chars in production) paired with a 64-hex-char `CHIEF_HMAC_SECRET` (`0400`/`0600`).
- **`idp` mode (`CHIEF_AUTH_MODE=idp`)**: Fail-closed JWT verification (`jose`) supporting `HS256`, `RS256`, and `ES256` **SPKI-only** keys (certificates rejected at startup), mandatory `exp`/`sub`, issuer/audience validation, and `CHIEF_OPERATOR_SUBJECT` allowlist enforcement.
- **Host/Origin & Anti-Spoofing**: Localhost-bound (`127.0.0.1`) by default, validates `Host` and `Origin` headers, and strips client-spoofable identity headers (`checkIdentityAntiSpoofing`).

### Execution Hardening Controls (`SEC-01` – `SEC-10`)

| Control | Summary |
| :--- | :--- |
| **SEC-01 Path Safety** | Rejects binary path traversal (`./`, `../`, `/tmp`, workspace binaries); resolves vetted system binaries only. |
| **SEC-02 API & Role Binding** | Authenticated routes, Host/Origin validation, and server-side role lookup preventing role forgery. |
| **SEC-03 Single-Use Approvals** | Atomic `APPROVED -> CONSUMED` SQLite guard eliminating replay and concurrent race execution. |
| **SEC-04 Script Restrictions** | Blocks `node -e/-r/script.js`, arbitrary `pnpm`/`npm` scripts, `git -c`/hooks/`commit`. |
| **SEC-05 Context Hashing** | Canonical JSON SHA-256 hash over mission, task, role, tool, workspace root, and params. |
| **SEC-06 Process Tree Kill** | Detached POSIX process groups terminated cleanly (`SIGTERM` then `SIGKILL` on `-pid`) + AbortSignal cleanup. |
| **SEC-07 Versioned Migrations** | Transactional SQLite `PRAGMA user_version` migrations (`v1 -> v9`) with `busy_timeout = 5000`. |
| **SEC-08 Protected Paths** | Blocks read/write access to `.git`, `.env*`, `data/*.db`, `package.json`, and workspace escapes/symlinks. |
| **SEC-09 Env Allowlisting** | Strips ambient secrets, `NODE_OPTIONS`, `DYLD_*`, `LD_*`, `GIT_*`; passes strict minimal env allowlist. |
| **SEC-10 Audit Redaction & Immutability** | Append-only SQLite triggers (`BEFORE UPDATE` / `BEFORE DELETE`) + credential redaction across audit logs and artifacts. |

> [!IMPORTANT]
> **Security Model Disclosure:** CHIEF's execution perimeter provides application-level defense-in-depth (workspace jail canonicalization, non-shell `execFile` argument arrays, command/profile allowlists, environment scrubbing, and process-group teardown). It is **not** an OS kernel container or VM sandbox (such as Docker, gVisor, or Firecracker).

---

## REST & SSE API Reference

All non-health routes require authentication (`X-Chief-Auth` or `Authorization: Bearer`).

| Group | Method & Path | Purpose |
| :--- | :--- | :--- |
| **Health & Auth** | `GET /api/health` | Server health with live SQLite `SELECT 1` readiness probe (`503` on DB failure). |
| | `GET /api/auth/token` | Returns ephemeral session token in `static` mode; explicit disabled status in `idp` mode. |
| | `GET /api/events` | Authenticated SSE stream (`mission_status`, `task_status`, `approval_required`, `20s` heartbeats). |
| **Planning & Lifecycle** | `POST /api/missions/plan` | Generates and persists a validated `PLANNING` mission + DAG + `planHash`. |
| | `GET /api/missions`, `GET /api/missions/:id` | Lists or fetches mission and task states. |
| | `GET /api/missions/:id/dag` | Returns topological DAG metadata and live `planHash`. |
| | `GET /api/missions/:id/artifacts` | Lists non-superseded (or `?includeSuperseded=true`) structured artifacts with provenance & hashes. |
| | `POST /api/missions/:id/approve` | Locks `planHash`, canonical `workspaceRoot`, `executionScope`, trust proof, and `HUMAN_APPROVED` audit row. |
| | `POST /api/missions/:id/execute` | Acquires persistent execution lease and runs/resumes sequential DAG execution (`409` on lease conflict). |
| | `POST /api/missions/:id/cancel` | Atomically cancels mission, reconciles tasks, expires approvals, releases lease, and bumps fencing token. |
| | `POST /api/missions/:id/reopen` | Reopens cancelled mission to `PLANNING`, preserves history, clears stale approvals, and bumps fencing token. |
| | `POST /api/tasks/:id/retry` | Retries failed task (`<= 5`), requires `UNCERTAIN_OUTCOME` acknowledgment when applicable, unblocks safe descendants. |
| **Security & Trust** | `GET /api/approvals`, `POST /api/approvals/:id/respond` | Lists pending micro-approvals; approves/rejects atomically with payload & state validation. |
| | `POST /api/tools/execute` | Direct centrally gated tool execution endpoint. |
| | `GET /api/audit-logs` | Filtered immutable audit trail (`missionId`, `taskId`). |
| | `GET / POST /api/workspaces/trust`, `POST /api/workspaces/revoke-trust` | Lists, grants, and revokes trusted workspaces (`VerificationTrustProof`). |
| **Conversations & Memory** | `GET / POST / DELETE /api/conversations` | Conversation CRUD and `POST /api/conversations/:id/messages` turn processing. |
| | `GET / POST / PUT / DELETE /api/memories` | Persistent operator/workspace memory store. |

---

## Configuration & Environment Variables

| Variable | Default / Behavior | Notes |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | Localhost-bound by default (`SEC-02`). |
| `CHIEF_DB_PATH` | `<cwd>/data/chief.db` | SQLite database file path (or `:memory:` for tests). |
| `CHIEF_AUTH_MODE` | `static` | `"static"` or `"idp"`. Required explicitly in `NODE_ENV=production`. |
| `CHIEF_AUTH_TOKEN` | Ephemeral 256-bit random | Required ($\ge 32$ chars) when `CHIEF_AUTH_MODE=static` in production. |
| `CHIEF_HMAC_SECRET` | Auto-generated in `dataDir` | 64-hex-char (`32`-byte) secret (`0600`/`0400`). Required in production. |
| `CHIEF_OPERATOR_SUBJECT` | Optional (dev/test) | Comma-separated allowlist of authorized operator subjects (required in production). |
| `CHIEF_IDP_ALGORITHM` | `—` | `HS256`, `RS256`, or `ES256` when `CHIEF_AUTH_MODE=idp`. |
| `CHIEF_IDP_ISSUER` / `CHIEF_IDP_AUDIENCE` | `—` | Required JWT issuer and audience in IdP mode. |
| `CHIEF_IDP_VERIFICATION_KEY` | `—` | 64-hex HMAC secret (`HS256`) or SPKI PEM public key (`RS256`/`ES256`). |
| `CHIEF_LLM_PROVIDER` | Auto (`anthropic` if configured, else `mock` in non-prod) | Explicit provider (`anthropic` or `mock`; `mock` blocked in production). |
| `CHIEF_LLM_MODEL` / `CHIEF_LLM_API_KEY` / `CHIEF_LLM_BASE_URL` | Anthropic defaults | `CHIEF_LLM_TIMEOUT_MS` (`45000`), `CHIEF_LLM_MAX_RETRIES` (`2`). |

---

## Automated Verification Suites

Run all backend suites with `pnpm test` (`pnpm --filter @chief/core test`) and frontend suites with `pnpm --filter @chief/web test`:

| Suite | Coverage |
| :--- | :--- |
| `packages/core/src/test-verification.ts` | FSM guards, cross-entity integrity, transactions, REST validation (`15/15`) |
| `packages/core/src/test-security.ts` | Path traversal, symlinks, role/tool matrix, timeouts, secret scrubbing, approvals (`15/15`) |
| `packages/core/src/test-security-remediation.ts` | `SEC-01` through `SEC-10` adversarial security suite |
| `packages/core/src/test-phase41.ts` – `test-phase44-stage4.ts` | Auth boundaries, conversations/memory, intent/DAG planning, `planHash`, scopes, SPKI JWTs |
| `packages/core/src/test-stage54-c1.ts` – `test-stage54-d.ts` | Persistent SQLite leases, startup crash classification, bounded retry (`<= 5`), cancel & reopen |
| `packages/core/src/test-stage56-e2e.ts` | Real HTTP `ChiefApiClient` <-> `buildServer` end-to-end lifecycle integration |
| `packages/core/src/test-stage57-inc1.ts` & `inc2.ts` | Process abort/SQLite `busy_timeout`, graceful shutdown, SSE cleanup, `/api/health` readiness |
| `packages/core/src/test-stage58-inc1.ts` | Bounded `SpecialistRunner` (`<= 8` steps), schema validation, approval restart durability (`10/10`) |
| `packages/core/src/test-stage59-1.ts` | `StructuredArtifact` validation, SHA-256 tamper detection, secret redaction, DAG provenance, retry superseding (`4/4`) |
| `apps/web/src/test-api-client.ts`, `test-stage52.ts`, `test-stage53.ts`, `test-stage55.ts`, `test-stage56-ui.ts` | Auth bootstrap, SSE backoff, reducer, lifecycle helpers & mounted React UI interaction tests (`50/50`) |

---

<div align="center">

Built with strict TypeScript, native `node:sqlite`, Fastify 5, and React 18.

</div>
