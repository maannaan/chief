import { useState, useEffect, useCallback } from "react";
import type { HealthStatusResponse } from "@chief/types";

type ConnectionState = "checking" | "connected" | "disconnected";

export default function App() {
  const [connectionState, setConnectionState] = useState<ConnectionState>("checking");
  const [healthData, setHealthData] = useState<HealthStatusResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string>("");

  const checkHealth = useCallback(async () => {
    try {
      // First try relative /api/health (proxied by Vite), then direct fallback
      let res: Response;
      try {
        res = await fetch("/api/health");
      } catch {
        res = await fetch("http://localhost:3001/api/health");
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }
      const data: HealthStatusResponse = await res.json();
      setHealthData(data);
      setConnectionState("connected");
      setErrorMessage(null);
    } catch (err: unknown) {
      setConnectionState("disconnected");
      setHealthData(null);
      if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Unable to connect to Fastify backend on http://localhost:3001/api/health");
      }
    } finally {
      setLastChecked(new Date().toLocaleTimeString());
    }
  }, []);

  useEffect(() => {
    void checkHealth();
    const interval = setInterval(() => {
      void checkHealth();
    }, 4000);
    return () => clearInterval(interval);
  }, [checkHealth]);

  const responsibilities = [
    { num: "01", name: "Chief Intelligence Core", desc: "Understands intent and manages the mission conversation." },
    { num: "02", name: "Mission Manager", desc: "Coordinates mission state machine and lifecycle checkpoints." },
    { num: "03", name: "Planner", desc: "Decomposes high-level objectives into sequential verified tasks." },
    { num: "04", name: "Agent Router", desc: "Assembles and dispatches tasks to specialist agents." },
    { num: "05", name: "Agent Workforce", desc: "Researcher, Engineer, and Reviewer specialist personas." },
    { num: "06", name: "Execution Layer", desc: "Jailed file manipulation, terminal execution, and tool adapters." },
    { num: "07", name: "Memory System", desc: "Relational persistence tracking missions, tasks, and artifacts." },
    { num: "08", name: "Verification Engine", desc: "Validates task output assertions before marking completion." },
    { num: "09", name: "Approval & Policy Engine", desc: "Human-in-the-loop gates for high-risk and sensitive actions." },
    { num: "10", name: "User Interface", desc: "Live conversational workspace with real-time SSE progress." },
  ];

  return (
    <div className="container">
      <header className="header">
        <div className="title-group">
          <h1>
            CHIEF <span className="logo-badge">v0.1.0</span>
          </h1>
          <p className="subtitle">Personal Autonomous Intelligence Platform — Milestone 1</p>
        </div>
        <div>
          <button className="btn" onClick={() => void checkHealth()}>
            Check Status
          </button>
        </div>
      </header>

      {/* Connection Status Card */}
      <section className="card">
        <div className="card-title">
          <span>Backend Health Status</span>
          {connectionState === "connected" && (
            <div className="status-badge connected">
              <span className="pulse-dot"></span>
              Connected
            </div>
          )}
          {connectionState === "disconnected" && (
            <div className="status-badge disconnected">
              <span className="pulse-dot"></span>
              Disconnected
            </div>
          )}
          {connectionState === "checking" && (
            <div className="status-badge checking">
              <span className="pulse-dot"></span>
              Checking...
            </div>
          )}
        </div>

        {connectionState === "connected" && healthData && (
          <div>
            <p style={{ color: "var(--accent-green)", fontSize: "0.95rem", marginBottom: "0.75rem" }}>
              Fastify core backend is reachable and healthy at <code>/api/health</code>.
            </p>
            <div className="meta-grid">
              <div className="meta-item">
                <div className="meta-label">Backend Status</div>
                <div className="meta-value">{healthData.status.toUpperCase()}</div>
              </div>
              <div className="meta-item">
                <div className="meta-label">Version</div>
                <div className="meta-value">v{healthData.version}</div>
              </div>
              <div className="meta-item">
                <div className="meta-label">Server Uptime</div>
                <div className="meta-value">{healthData.uptimeSeconds}s</div>
              </div>
              <div className="meta-item">
                <div className="meta-label">Last Checked</div>
                <div className="meta-value">{lastChecked}</div>
              </div>
            </div>
          </div>
        )}

        {connectionState === "disconnected" && (
          <div>
            <p style={{ color: "var(--accent-red)", fontSize: "0.95rem", marginBottom: "0.5rem" }}>
              Unable to reach Fastify backend server on <code>http://localhost:3001/api/health</code>.
            </p>
            <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
              Error: {errorMessage ?? "Connection refused. Start the backend with `pnpm dev:core`."}
            </p>
            <div className="meta-grid">
              <div className="meta-item">
                <div className="meta-label">Expected Host</div>
                <div className="meta-value">http://localhost:3001</div>
              </div>
              <div className="meta-item">
                <div className="meta-label">Last Attempt</div>
                <div className="meta-value">{lastChecked || "Just now"}</div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Core Principle & Architecture Overview */}
      <section className="card">
        <div className="card-title">
          <span>Core Principle</span>
        </div>
        <p style={{ fontSize: "1.05rem", fontStyle: "italic", color: "var(--accent-cyan)", marginBottom: "0.5rem" }}>
          &ldquo;One Chief. An adaptive workforce. One mission.&rdquo;
        </p>
        <p style={{ color: "var(--text-muted)", fontSize: "0.9rem", lineHeight: "1.5" }}>
          Milestone 1 establishes the monorepo foundation, typed contracts across packages, the Fastify HTTP backend, and the React + Vite frontend workspace.
        </p>

        <div className="card-title" style={{ marginTop: "1.5rem" }}>
          <span>10 Architectural Responsibilities</span>
        </div>
        <div className="responsibilities-grid">
          {responsibilities.map((r) => (
            <div key={r.num} className="resp-item">
              <div className="resp-number">{r.num}</div>
              <div className="resp-name">{r.name}</div>
              <div className="resp-desc">{r.desc}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
