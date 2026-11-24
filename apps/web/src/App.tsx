import { useState, useEffect, useCallback } from "react";
import type { HealthStatusResponse, Mission, AgentRole, ApprovalRequest } from "@chief/types";

type ConnectionState = "checking" | "connected" | "disconnected";

export default function App() {
  const [connectionState, setConnectionState] = useState<ConnectionState>("checking");
  const [healthData, setHealthData] = useState<HealthStatusResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string>("");

  // Missions state
  const [missions, setMissions] = useState<Mission[]>([]);
  const [newTitle, setNewTitle] = useState("");
  const [newObjective, setNewObjective] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Milestone 3: Approvals state & local session authentication
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [authToken, setAuthToken] = useState<string | null>(null);

  const fetchAuthToken = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/auth/token");
      } catch {
        res = await fetch("http://localhost:3001/api/auth/token");
      }
      if (res.ok) {
        const data = await res.json();
        setAuthToken(data.token);
      }
    } catch {
      // Handled silently
    }
  }, []);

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
      // Handled silently
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/approvals");
      } catch {
        res = await fetch("http://localhost:3001/api/approvals");
      }
      if (res.ok) {
        const data: ApprovalRequest[] = await res.json();
        setApprovals(data);
      }
    } catch {
      // Handled silently
    }
  }, []);

  useEffect(() => {
    void fetchAuthToken();
    void checkHealth();
    void loadMissions();
    void loadApprovals();
    const interval = setInterval(() => {
      void checkHealth();
      void loadMissions();
      void loadApprovals();
    }, 4000);
    return () => clearInterval(interval);
  }, [fetchAuthToken, checkHealth, loadMissions, loadApprovals]);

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

  const handleRespondApproval = async (approvalId: string, decision: "APPROVED" | "REJECTED") => {
    setActionError(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (authToken) {
        headers["X-Chief-Auth"] = authToken;
      }

      let res: Response;
      try {
        res = await fetch(`/api/approvals/${approvalId}/respond`, {
          method: "POST",
          headers,
          body: JSON.stringify({ decision }),
        });
      } catch {
        res = await fetch(`http://localhost:3001/api/approvals/${approvalId}/respond`, {
          method: "POST",
          headers,
          body: JSON.stringify({ decision }),
        });
      }

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Approval response failed");
      }
      await loadApprovals();
      await loadMissions();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "DRAFT":
      case "PLANNING":
        return "status-badge checking";
      case "EXECUTING":
      case "COMPLETED":
      case "DONE":
      case "APPROVED":
        return "status-badge connected";
      case "FAILED":
      case "REJECTED":
      case "EXPIRED":
        return "status-badge disconnected";
      case "WAITING_APPROVAL":
        return "status-badge checking";
      default:
        return "status-badge checking";
    }
  };

  return (
    <div className="container">
      <header className="header">
        <div className="title-group">
          <h1>
            CHIEF <span className="logo-badge">v0.3.0</span>
          </h1>
          <p className="subtitle">Personal Autonomous Intelligence Platform — Milestone 3: Security Perimeter</p>
        </div>
        <div>
          <button className="btn" onClick={() => { void checkHealth(); void loadMissions(); void loadApprovals(); }}>
            Refresh
          </button>
        </div>
      </header>

      {/* Backend & Security Status Card */}
      <section className="card">
        <div className="card-title">
          <span>Platform Health & Security Perimeter</span>
          <div className={connectionState === "connected" ? "status-badge connected" : connectionState === "disconnected" ? "status-badge disconnected" : "status-badge checking"}>
            <span className="pulse-dot"></span>
            {connectionState === "connected" ? "Connected & Active" : connectionState === "disconnected" ? "Disconnected" : "Checking..."}
          </div>
        </div>

        {connectionState === "connected" && healthData && (
          <div className="meta-grid">
            <div className="meta-item">
              <div className="meta-label">Path Jail</div>
              <div className="meta-value">Active (Symlink Safe)</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Pending Approvals</div>
              <div className="meta-value">{approvals.length} Pending</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Process Execution</div>
              <div className="meta-value">Allowlist (shell: false)</div>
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

      {/* Pending Approvals Card (Milestone 3) */}
      <section className="card">
        <div className="card-title">
          <span>Pending Security Approvals ({approvals.length})</span>
        </div>
        {approvals.length === 0 ? (
          <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic" }}>
            No pending approvals. High-risk operations (file writes, process execution) will pause and await human authorization here.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
            {approvals.map((app) => (
              <div key={app.id} style={{ background: "var(--bg-primary)", border: "1px solid var(--border-color)", borderRadius: "8px", padding: "1rem" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "0.75rem" }}>
                  <div style={{ flex: 1, minWidth: "260px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
                      <span style={{ fontSize: "0.75rem", padding: "0.15rem 0.5rem", borderRadius: "4px", background: app.riskLevel === "HIGH" ? "rgba(239, 68, 68, 0.2)" : "rgba(245, 158, 11, 0.2)", color: app.riskLevel === "HIGH" ? "var(--accent-red)" : "var(--accent-amber)", fontWeight: 700 }}>
                        {app.riskLevel} RISK
                      </span>
                      <strong style={{ fontSize: "0.9rem" }}>{app.actionType.toUpperCase()}</strong>
                      <span className={getStatusColor(app.status)} style={{ fontSize: "0.75rem", padding: "0.1rem 0.4rem" }}>{app.status}</span>
                    </div>
                    <p style={{ color: "var(--text-main)", fontSize: "0.85rem", marginTop: "0.25rem" }}>{app.description}</p>
                    <p style={{ color: "var(--text-muted)", fontSize: "0.75rem", fontFamily: "monospace", marginTop: "0.25rem" }}>
                      Workspace: {app.workspaceRoot}
                    </p>
                    <pre style={{ background: "var(--bg-secondary)", padding: "0.5rem", borderRadius: "4px", fontSize: "0.75rem", marginTop: "0.5rem", overflowX: "auto" }}>
                      {app.payload}
                    </pre>
                  </div>
                  <div style={{ display: "flex", gap: "0.5rem" }}>
                    <button className="btn" style={{ background: "var(--accent-green)", color: "#000", fontWeight: 700, padding: "0.4rem 0.85rem" }} onClick={() => handleRespondApproval(app.id, "APPROVED")}>
                      ✓ Approve
                    </button>
                    <button className="btn" style={{ background: "rgba(239, 68, 68, 0.2)", color: "var(--accent-red)", borderColor: "var(--accent-red)", padding: "0.4rem 0.85rem" }} onClick={() => handleRespondApproval(app.id, "REJECTED")}>
                      ✕ Reject
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Mission Manager Card */}
      <section className="card">
        <div className="card-title">
          <span>Mission Manager (FSM)</span>
        </div>

        {actionError && (
          <div style={{ backgroundColor: "rgba(239, 68, 68, 0.15)", border: "1px solid var(--accent-red)", padding: "0.75rem", borderRadius: "8px", marginBottom: "1rem", color: "var(--accent-red)", fontSize: "0.85rem" }}>
            <strong>FSM / Policy Rule:</strong> {actionError}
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
