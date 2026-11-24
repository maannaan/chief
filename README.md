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
- REST endpoints for mission creation, inspection, task assignment, and state transitions.
- Automated test suite with 10 end-to-end verification tests.
- Interactive Mission Explorer in the Web UI.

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
Executes the Milestone 2 persistence and FSM transition test suite:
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

## Mission REST Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Backend status, version, and server uptime. |
| `GET` | `/api/missions` | List all persisted missions with their ordered tasks. |
| `POST` | `/api/missions` | Create a new mission in `DRAFT` state (`{ title, objective }`). |
| `GET` | `/api/missions/:id` | Get mission details by ID. |
| `POST` | `/api/missions/:id/tasks` | Append tasks with agent roles (`researcher`, `engineer`, `reviewer`). |
| `POST` | `/api/missions/:id/status` | Advance mission state (strictly enforced by FSM). |
| `POST` | `/api/tasks/:id/status` | Advance task state (enforces `VERIFYING` before `DONE`). |
| `GET` | `/api/events` | Real-time Server-Sent Events (SSE) stream for live updates. |

---

## Verifying Milestone 2 Manually

### 1. Run the Test Suite
```bash
pnpm --filter @chief/core test
```
All 10 tests will execute, validating:
- Database creation and foreign key constraints.
- Valid mission status progression (`DRAFT` $\rightarrow$ `PLANNING` $\rightarrow$ `EXECUTING` $\rightarrow$ `COMPLETED`).
- Valid task progression (`PENDING` $\rightarrow$ `IN_PROGRESS` $\rightarrow$ `VERIFYING` $\rightarrow$ `DONE`).
- Rejection of invalid transitions (e.g. attempting to jump from `DRAFT` directly to `COMPLETED`).
- Fastify HTTP endpoint response codes (`201 Created`, `200 OK`, `400 Bad Request`).

### 2. Verify in the Browser
1. Start the dev servers with `pnpm dev`.
2. Navigate to `http://localhost:5173`.
3. Fill in the **Create Mission** form and click **+ Create Mission**.
4. Observe the newly created mission card in `DRAFT` state.
5. Click **+ Add 3 Specialist Tasks** to append sequenced tasks.
6. Click **Advance to PLANNING** $\rightarrow$ **Advance to EXECUTING**.
7. Click **Test Invalid Transition** to observe how the FSM rejects invalid jumps and displays the error rule.

---

## Next Milestone: Milestone 3

- **Security Perimeter & Execution Layer**:
  - Workspace path jail enforcer.
  - Environment scrubber and execution timeouts.
  - Policy Engine with Human-in-the-loop approval gates.
  - Sandboxed file manipulation and terminal tools.
