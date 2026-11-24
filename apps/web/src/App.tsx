import { useState, useEffect, useCallback } from "react";
import type { HealthStatusResponse, Mission, AgentRole } from "@chief/types";

type ConnectionState = "checking" | "connected" | "disconnected";

export default function App() {
  const [connectionState, setConnectionState] = useState<ConnectionState>("checking");
  const [healthData, setHealthData] = useState<HealthStatusResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string>("");

  // Milestone 2: Missions state
  const [missions, setMissions] = useState<Mission[]>([]);
  const [newTitle, setNewTitle] = useState("");
  const [newObjective, setNewObjective] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const checkHealth = useCallback(async () => {
    try {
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

  const loadMissions = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/missions");
      } catch {
        res = await fetch("http://localhost:3001/api/missions");
      }
      if (res.ok) {
        const data: Mission[] = await res.json();
        setMissions(data);
      }
    } catch {
      // Handled silently when server is down
    }
  }, []);

  useEffect(() => {
    void checkHealth();
    void loadMissions();
    const interval = setInterval(() => {
      void checkHealth();
      void loadMissions();
    }, 4000);
    return () => clearInterval(interval);
  }, [checkHealth, loadMissions]);

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newObjective.trim()) return;

    setIsCreating(true);
    setActionError(null);
    try {
      const res = await fetch("/api/missions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle.trim(), objective: newObjective.trim() }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to create mission");
      }
      setNewTitle("");
      setNewObjective("");
      await loadMissions();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCreating(false);
    }
  };

  const handleAddSampleTasks = async (missionId: string) => {
    setActionError(null);
    try {
      const sampleTasks: Array<{ title: string; description: string; agentRole: AgentRole }> = [
        {
          title: "Explore Workspace",
          description: "Analyze project dependencies and code layout",
          agentRole: "researcher",
        },
        {
          title: "Implement Feature",
          description: "Generate and test implementation changes",
          agentRole: "engineer",
        },
        {
          title: "Verify Quality",
          description: "Run automated test suites and verify exit codes",
          agentRole: "reviewer",
        },
      ];

      const res = await fetch(`/api/missions/${missionId}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tasks: sampleTasks }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to add tasks");
      }
      await loadMissions();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTransitionMission = async (missionId: string, targetStatus: string) => {
    setActionError(null);
    try {
      const res = await fetch(`/api/missions/${missionId}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: targetStatus }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Transition rejected");
      }
      await loadMissions();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "DRAFT":
        return "status-badge checking";
      case "PLANNING":
        return "status-badge checking";
      case "EXECUTING":
        return "status-badge connected";
      case "COMPLETED":
      case "DONE":
        return "status-badge connected";
      case "FAILED":
        return "status-badge disconnected";
      default:
        return "status-badge checking";
    }
  };

  return (
    <div className="container">
      <header className="header">
        <div className="title-group">
          <h1>
            CHIEF <span className="logo-badge">v0.2.0</span>
          </h1>
          <p className="subtitle">Personal Autonomous Intelligence Platform — Milestone 2: Relational Persistence</p>
        </div>
        <div>
          <button className="btn" onClick={() => { void checkHealth(); void loadMissions(); }}>
            Refresh
          </button>
        </div>
      </header>

      {/* Backend Connection Card */}
      <section className="card">
        <div className="card-title">
          <span>Backend & Persistence Health</span>
          <div className={connectionState === "connected" ? "status-badge connected" : connectionState === "disconnected" ? "status-badge disconnected" : "status-badge checking"}>
            <span className="pulse-dot"></span>
            {connectionState === "connected" ? "Connected" : connectionState === "disconnected" ? "Disconnected" : "Checking..."}
          </div>
        </div>

        {connectionState === "connected" && healthData && (
          <div className="meta-grid">
            <div className="meta-item">
              <div className="meta-label">Storage Engine</div>
              <div className="meta-value">SQLite (Native node:sqlite)</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Total Missions</div>
              <div className="meta-value">{missions.length} Persisted</div>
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
        )}

        {connectionState === "disconnected" && (
          <p style={{ color: "var(--accent-red)", fontSize: "0.9rem", marginTop: "0.5rem" }}>
            {errorMessage ?? "Cannot connect to Fastify backend on port 3001."}
          </p>
        )}
      </section>

      {/* Milestone 2: Mission Manager & FSM Explorer */}
      <section className="card">
        <div className="card-title">
          <span>Mission Manager (Finite State Machine)</span>
        </div>

        {actionError && (
          <div style={{ backgroundColor: "rgba(239, 68, 68, 0.15)", border: "1px solid var(--accent-red)", padding: "0.75rem", borderRadius: "8px", marginBottom: "1rem", color: "var(--accent-red)", fontSize: "0.85rem" }}>
            <strong>FSM Rule:</strong> {actionError}
          </div>
        )}

        {/* Create Mission Form */}
        <form onSubmit={handleCreateMission} style={{ display: "flex", flexDirection: "column", gap: "0.75rem", marginBottom: "1.5rem" }}>
          <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
            <input
              type="text"
              placeholder="Mission Title (e.g. Audit Repository Dependencies)"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              style={{ flex: 1, minWidth: "220px", background: "var(--bg-primary)", border: "1px solid var(--border-color)", color: "var(--text-main)", padding: "0.6rem 0.85rem", borderRadius: "6px" }}
              required
            />
            <input
              type="text"
              placeholder="Objective (e.g. Scan code, resolve vulnerabilities, verify build)"
              value={newObjective}
              onChange={(e) => setNewObjective(e.target.value)}
              style={{ flex: 2, minWidth: "280px", background: "var(--bg-primary)", border: "1px solid var(--border-color)", color: "var(--text-main)", padding: "0.6rem 0.85rem", borderRadius: "6px" }}
              required
            />
            <button type="submit" className="btn" disabled={isCreating} style={{ background: "var(--accent-cyan)", color: "#000", fontWeight: 600 }}>
              {isCreating ? "Creating..." : "+ Create Mission"}
            </button>
          </div>
        </form>

        {/* Missions List */}
        {missions.length === 0 ? (
          <p style={{ color: "var(--text-muted)", fontSize: "0.9rem", fontStyle: "italic" }}>
            No missions created yet. Use the form above to initialize your first autonomous mission.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
            {missions.map((m) => (
              <div key={m.id} style={{ background: "var(--bg-primary)", border: "1px solid var(--border-color)", borderRadius: "8px", padding: "1rem" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "0.5rem" }}>
                  <div>
                    <h3 style={{ fontSize: "1.1rem", fontWeight: 600 }}>{m.title}</h3>
                    <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginTop: "0.2rem" }}>{m.objective}</p>
                    <span style={{ fontSize: "0.75rem", color: "var(--accent-cyan)", fontFamily: "monospace" }}>ID: {m.id}</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                    <span className={getStatusColor(m.status)}>{m.status}</span>
                  </div>
                </div>

                {/* State Machine Action Controls */}
                <div style={{ marginTop: "0.75rem", display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                  <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>FSM Transitions:</span>
                  {m.status === "DRAFT" && (
                    <>
                      <button className="btn" style={{ fontSize: "0.75rem", padding: "0.25rem 0.6rem" }} onClick={() => handleAddSampleTasks(m.id)}>
                        + Add 3 Specialist Tasks
                      </button>
                      <button className="btn" style={{ fontSize: "0.75rem", padding: "0.25rem 0.6rem" }} onClick={() => handleTransitionMission(m.id, "PLANNING")}>
                        Advance to PLANNING
                      </button>
                    </>
                  )}
                  {m.status === "PLANNING" && (
                    <button className="btn" style={{ fontSize: "0.75rem", padding: "0.25rem 0.6rem" }} onClick={() => handleTransitionMission(m.id, "EXECUTING")}>
                      Advance to EXECUTING
                    </button>
                  )}
                  {m.status === "EXECUTING" && (
                    <button className="btn" style={{ fontSize: "0.75rem", padding: "0.25rem 0.6rem" }} onClick={() => handleTransitionMission(m.id, "COMPLETED")}>
                      Mark COMPLETED
                    </button>
                  )}
                  {/* Invalid transition test trigger */}
                  {m.status === "DRAFT" && (
                    <button className="btn" style={{ fontSize: "0.75rem", padding: "0.25rem 0.6rem", opacity: 0.6 }} onClick={() => handleTransitionMission(m.id, "COMPLETED")}>
                      Test Invalid Transition (Jump to COMPLETED)
                    </button>
                  )}
                </div>

                {/* Tasks Breakdown */}
                {m.tasks.length > 0 && (
                  <div style={{ marginTop: "1rem", borderTop: "1px solid var(--border-color)", paddingTop: "0.75rem" }}>
                    <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "0.5rem" }}>
                      Decomposed Tasks ({m.tasks.length})
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                      {m.tasks.map((t) => (
                        <div key={t.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "var(--bg-secondary)", padding: "0.5rem 0.75rem", borderRadius: "6px", fontSize: "0.85rem" }}>
                          <div>
                            <span style={{ color: "var(--accent-cyan)", fontWeight: 600, marginRight: "0.5rem" }}>
                              #{t.sequenceOrder + 1} [{t.agentRole.toUpperCase()}]
                            </span>
                            <span>{t.title}</span>
                          </div>
                          <span className={getStatusColor(t.status)} style={{ fontSize: "0.75rem", padding: "0.15rem 0.5rem" }}>
                            {t.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
