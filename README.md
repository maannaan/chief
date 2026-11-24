# CHIEF — Personal Autonomous Intelligence Platform

> *"One Chief. An adaptive workforce. One mission."*

CHIEF is a personal autonomous AI operating system built with a TypeScript-first, local-first architecture. Through a single conversational workspace, CHIEF understands user objectives, constructs verified plans, dynamically coordinates specialist personas, interacts with local and external runtimes, and enforces safety gates.

---

## Architecture Overview

This repository is structured as a lightweight **pnpm monorepo**:

```text
chief/
├── packages/
│   ├── types/          # Domain models, event schemas, security, and runtime contracts
│   └── core/           # Fastify backend, SQLite persistence (Drizzle), and Mission Manager
├── apps/
│   └── web/            # Conversational workspace & Mission Deck UI (React + Vite)
├── data/               # Local SQLite database (chief.db, gitignored)
├── pnpm-workspace.yaml # Workspace definitions
└── tsconfig.base.json  # Shared strict TypeScript configuration
```

---

## Milestones Summary

### Milestone 1: Monorepo Foundation & Health Connectivity (Completed)
- Monorepo structure configured with strict TypeScript.
- Fastify backend providing `GET /api/health`.
- React + Vite web frontend displaying live backend connectivity.

### Milestone 2: Relational Persistence & Mission State Machine (Completed)
- **SQLite Database** integrated via Drizzle ORM using Node.js 24 native `node:sqlite`. Zero external C/C++ compilation required.
- Relational schema for `missions`, `tasks`, `approvals`, and `artifacts`.
- **Mission Manager** deterministic Finite State Machine (FSM) controlling valid state transitions:
  - Missions: `DRAFT` $\rightarrow$ `PLANNING` $\rightarrow$ `EXECUTING` $\rightarrow$ `WAITING_APPROVAL` $\rightarrow$ `COMPLETED` / `FAILED`.
  - Tasks: `PENDING` $\rightarrow$ `IN_PROGRESS` $\rightarrow$ `WAITING_APPROVAL` $\rightarrow$ `VERIFYING` $\rightarrow$ `DONE` / `FAILED`.

### Milestone 2.1: Reliability & Integrity Hardening (Completed)
- **Cross-Entity Guards:**
  - Missions cannot transition to `COMPLETED` if any task is not `DONE`.
  - Zero-task missions cannot be marked `COMPLETED` (requires at least one verified task).
  - Tasks cannot be transitioned unless the parent mission is in `EXECUTING` state.
  - Tasks cannot be added to finished (`COMPLETED` or `FAILED`) missions.
- **Transactional Integrity:** Task batch creation (`addTasks`) runs inside an immediate SQLite transaction with automatic rollback on error.
- **Foreign-Key Indexes:** Added 4 SQLite indexes (`idx_tasks_mission_id`, `idx_tasks_status`, `idx_approvals_task_id`, `idx_artifacts_task_id`) to optimize join queries.
- **REST Boundary Validation:** Strict string length limits (titles $\le 255$, descriptions $\le 5000$) and enum validations on all route inputs.
- **Resilient SSE:** 20-second keepalive heartbeats and safe write guards preventing `EPIPE` socket errors on client disconnect.
- **Automated Verification:** Expanded to 15 end-to-end edge-case tests.

### Milestone 3.1: Security Remediation & Adversarial Hardening (Completed)
- **SEC-01 (Executable Path Security):** Slashes, backslashes, and path traversal in binary names are strictly rejected. Binaries resolve exclusively to vetted system paths outside the workspace; workspace-resident executables are rejected.
- **SEC-02 (API Security, Authentication & CSRF):**
  - Backend default binding changed from `0.0.0.0` to `127.0.0.1`.
  - DNS rebinding protection via strict Host header validation (`localhost`, `127.0.0.1`).
  - CORS origin restricted strictly to approved frontend origins (`http://localhost:5173`, `http://127.0.0.1:5173`). Wildcard `origin: true` removed.
  - Ephemeral 256-bit cryptographic local session auth token required on all state-changing endpoints (`X-Chief-Auth`).
  - Server-side task lookup eliminates role forgery (the server derives the effective role from the task's database record, not `request.body.role`).
- **SEC-03 (Single-Use Approval Consumption):**
  - Introduced terminal `CONSUMED` approval state.
  - Atomic conditional SQLite status transition (`WHERE id = ? AND status = 'APPROVED'`) before execution begins.
  - Approval reuse and concurrent execution races are strictly prevented.
- **SEC-04 (Script Execution Restrictions):**
  - Prohibited arbitrary script execution via `node <script.js>`, `node -e`, `node -r`.
  - Blocked package script execution (`pnpm run`, `pnpm exec`, `pnpm dlx`, `npm exec`).
  - Blocked Git configuration overrides (`-c`, `--config`), custom pagers, fsmonitor, and hook execution triggers (`git commit`).
- **SEC-05 (Context-Bound Approvals):**
  - Approval hash generated over canonical deterministic JSON (mission ID, task ID, agent role, tool name, action type, workspace root, parameters).
  - Execution strictly rejects task, mission, tool, or workspace substitutions.
- **SEC-06 (Process Tree Termination):**
  - Reliable POSIX/macOS process group signaling (`detached: true`, negative PID kill `process.kill(-pid, "SIGTERM")` followed by `process.kill(-pid, "SIGKILL")`).
- **SEC-07 (Versioned SQLite Migrations):**
  - `PRAGMA user_version` tracking with idempotent migrations.
  - Existing Milestone 2.1 databases upgrade safely without losing missions, tasks, or approvals.
- **SEC-08 (Protected Workspace Paths):**
  - Explicit path protection for `.git`, `.env*`, `data/*.db`, `package.json`, and platform sources inside workspaces.
- **SEC-09 (Environment Allowlisting):**
  - Replaced denylist with a strict allowlist (`PATH`, `HOME`, `TMPDIR`, `NODE_ENV`, `LANG`, `TERM`).
  - Stripped `NODE_OPTIONS`, `DYLD_*`, `LD_*`, `GIT_*`, and ambient credentials.
- **SEC-10 (Audit Credential Redaction):**
  - Universal redaction for OpenAI keys, GitHub tokens, AWS keys, Bearer tokens, URL credentials, CLI password flags, SSH private keys, and JWTs across command targets, summaries, and error logs.
- **Automated Verification:**
  - Consolidated adversarial regression suite (`test-security-remediation.ts`) demonstrating all ten remediations.
  - All test suites passing (15 reliability + 15 baseline security + 34 adversarial remediation tests = 64 automated tests).

> [!IMPORTANT]
> **Security Model Disclosure:** CHIEF's execution layer implements application-level defense-in-depth controls (path canonicalization, argument array separation without a shell, executable allowlists, and environment variable scrubbing). It is **not** an operating system kernel sandbox or containerization boundary (such as Docker, gVisor, or Firecracker microVMs). Residual risks such as filesystem Time-of-Check to Time-of-Use (TOCTOU) race conditions are documented and handled defensively where OS primitives allow.

---

## Prerequisites

- **Node.js**: v24.x LTS/Current (Verified on Node `v24.19.0`)
- **pnpm**: v10.x or v12.x (`corepack enable pnpm`)

---

## Quickstart Guide

### 1. Install Dependencies
```bash
pnpm install
```

### 2. Build All Packages
```bash
pnpm build
```

### 3. Run Automated Tests
Executes the complete 30-test suite (15 reliability tests + 15 security perimeter tests):
```bash
pnpm test
```

*Or run individual test suites:*
- **Reliability & State Machine Tests (15 tests):**
  ```bash
  pnpm --filter @chief/core test:unit
  ```
- **Security Perimeter & Execution Layer Tests (15 tests):**
  ```bash
  pnpm --filter @chief/core test:security
  ```

### 4. Run Development Servers
```bash
pnpm dev
```

*Or in separate terminal tabs:*
* **Backend Core (Fastify):** `pnpm dev:core` (runs on `http://localhost:3001`)
* **Frontend Web (Vite):** `pnpm dev:web` (runs on `http://localhost:5173`)

---

## Next Milestone: Milestone 4

- **Chief Intelligence Core & Planner**:
  - Objective understanding and mission decomposition into specialist tasks.
  - Dynamic agent routing (Researcher, Engineer, Reviewer).
  - Autonomous task execution loops guarded by the Milestone 3 Security Perimeter.
