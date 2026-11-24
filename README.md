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

### 3. Run Automated Verification Tests
Executes the comprehensive 15-test verification suite:
```bash
pnpm --filter @chief/core test
```

### 4. Run Development Servers
```bash
pnpm dev
```

*Or in separate terminal tabs:*
* **Backend Core (Fastify):** `pnpm dev:core` (runs on `http://localhost:3001`)
* **Frontend Web (Vite):** `pnpm dev:web` (runs on `http://localhost:5173`)

---

## Next Milestone: Milestone 3

- **Security Perimeter & Execution Layer**:
  - Workspace path jail enforcer with realpath symlink resolution.
  - Sanitized process execution environment (without `shell: true`).
  - Command timeouts and child-process process-group tree termination.
  - Policy Engine with Human-in-the-loop approval gates.
  - Security audit log and tool execution tracking.
