# CHIEF — Personal Autonomous Intelligence Platform

> *"One Chief. An adaptive workforce. One mission."*

CHIEF is a personal autonomous AI operating system built with a TypeScript-first, local-first architecture. Through a single conversational workspace, CHIEF understands user objectives, constructs verified plans, dynamically coordinates specialist personas, interacts with local and external runtimes, and enforces safety gates.

---

## Architecture Overview (Milestone 1)

This repository is structured as a lightweight **pnpm monorepo** divided into modular packages:

```text
chief/
├── packages/
│   ├── types/          # Domain models, event schemas, security, and runtime contracts
│   └── core/           # Fastify backend, mission state machine, and orchestrator
├── apps/
│   └── web/            # Conversational workspace UI (React + Vite)
├── pnpm-workspace.yaml # Workspace definitions
└── tsconfig.base.json  # Shared strict TypeScript configuration
```

### The 10 Architectural Responsibilities

1. **Chief Intelligence Core:** Understands user intent and drives the conversational interface.
2. **Mission Manager:** Deterministic Finite State Machine (FSM) governing mission lifecycles.
3. **Planner:** Decomposes objectives into ordered, verified tasks.
4. **Agent Router:** Selects and coordinates specialist agent personas.
5. **Agent Workforce:** Specialist personas (Researcher, Engineer, Reviewer).
6. **Execution Layer:** Abstracted tool operations (file operations, shell execution, external adapters).
7. **Memory System:** Relational persistence (SQLite) tracking missions, tasks, logs, and artifacts.
8. **Verification Engine:** Automated output assertions preventing hallucinated completion.
9. **Approval and Policy Engine:** Human-in-the-loop gates for high-risk and sensitive actions.
10. **User Interface:** Single conversational command deck with live Server-Sent Events (SSE).

---

## Prerequisites

- **Node.js**: v24.x LTS/Current (Node 24 is verified and recommended)
- **pnpm**: v10.x or v12.x (`corepack enable pnpm`)

---

## Quickstart Guide

### 1. Install Dependencies
```bash
pnpm install
```

### 2. Build All Packages
Verifies strict TypeScript across `@chief/types`, `@chief/core`, and `@chief/web`:
```bash
pnpm build
```

### 3. Run Development Servers

You can run both backend and frontend concurrently:
```bash
pnpm dev
```

Or run them in separate terminals:

**Terminal 1 — Backend Core (Fastify):**
```bash
pnpm dev:core
# Listens on http://localhost:3001
```

**Terminal 2 — Frontend UI (Vite + React):**
```bash
pnpm dev:web
# Listens on http://localhost:5173
```

---

## Verifying Milestone 1 Manually

### 1. Verify Backend Health Endpoint
Open your browser or run `curl`:
```bash
curl http://localhost:3001/api/health
```

Expected response (`200 OK`):
```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 12,
  "timestamp": "2026-11-24T09:00:54.271Z"
}
```

### 2. Verify Frontend Connectivity
1. Open your browser to `http://localhost:5173`.
2. Observe the **Backend Health Status** card:
   - **Connected (Green):** When `@chief/core` is running on port 3001, the UI displays a green pulsing badge with uptime and status metadata.
   - **Disconnected (Red):** If the backend process is stopped, the UI transitions to a red warning badge showing connection diagnostics.
   - Click **Check Status** to trigger an on-demand verification query.

---

## Next Milestone: Milestone 2

- SQLite database setup with Drizzle ORM in `packages/core`.
- Mission and Task relational schemas.
- Mission Manager Finite State Machine (FSM) implementation.
- REST endpoints for mission creation and state inspection.
