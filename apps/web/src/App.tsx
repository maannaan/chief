import { useState, useEffect, useCallback } from "react";
import type {
  HealthStatusResponse,
  Mission,
  AgentRole,
  ApprovalRequest,
  Conversation,
  ConversationWithMessages,
  MemoryItem,
  MemoryCategory,
} from "@chief/types";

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

  // Milestone 4 - Phase 4.2: Conversations & Relational Memory State
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<ConversationWithMessages | null>(null);
  const [messageInput, setMessageInput] = useState("");
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [conversationError, setConversationError] = useState<string | null>(null);

  // Memories State
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [showMemorySection, setShowMemorySection] = useState(false);
  const [newMemCategory, setNewMemCategory] = useState<MemoryCategory>("preference");
  const [newMemKey, setNewMemKey] = useState("");
  const [newMemContent, setNewMemContent] = useState("");
  const [isAddingMemory, setIsAddingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const getAuthHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authToken) {
      headers["X-Chief-Auth"] = authToken;
    }
    return headers;
  }, [authToken]);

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
        res = await fetch("/api/missions", { headers: getAuthHeaders() });
      } catch {
        res = await fetch("http://localhost:3001/api/missions", { headers: getAuthHeaders() });
      }
      if (res.ok) {
        const data: Mission[] = await res.json();
        setMissions(data);
      }
    } catch {
      // Handled silently
    }
  }, [getAuthHeaders]);

  const loadApprovals = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/approvals", { headers: getAuthHeaders() });
      } catch {
        res = await fetch("http://localhost:3001/api/approvals", { headers: getAuthHeaders() });
      }
      if (res.ok) {
        const data: ApprovalRequest[] = await res.json();
        setApprovals(data);
      }
    } catch {
      // Handled silently
    }
  }, [getAuthHeaders]);

  // Phase 4.2: Load Conversations
  const loadConversations = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/conversations", { headers: getAuthHeaders() });
      } catch {
        res = await fetch("http://localhost:3001/api/conversations", { headers: getAuthHeaders() });
      }
      if (res.ok) {
        const data: Conversation[] = await res.json();
        setConversations(data);
        if (data.length > 0 && !activeConversationId) {
          setActiveConversationId(data[0].id);
        }
      }
    } catch {
      // Handled silently
    }
  }, [getAuthHeaders, activeConversationId]);

  // Phase 4.2: Load Single Conversation Details
  const loadActiveConversation = useCallback(
    async (id: string) => {
      try {
        let res: Response;
        try {
          res = await fetch(`/api/conversations/${id}`, { headers: getAuthHeaders() });
        } catch {
          res = await fetch(`http://localhost:3001/api/conversations/${id}`, {
            headers: getAuthHeaders(),
          });
        }
        if (res.ok) {
          const data: ConversationWithMessages = await res.json();
          setActiveConversation(data);
        }
      } catch {
        // Handled silently
      }
    },
    [getAuthHeaders]
  );

  // Phase 4.2: Load Memories
  const loadMemories = useCallback(async () => {
    try {
      let res: Response;
      try {
        res = await fetch("/api/memories", { headers: getAuthHeaders() });
      } catch {
        res = await fetch("http://localhost:3001/api/memories", { headers: getAuthHeaders() });
      }
      if (res.ok) {
        const data: MemoryItem[] = await res.json();
        setMemories(data);
      }
    } catch {
      // Handled silently
    }
  }, [getAuthHeaders]);

  useEffect(() => {
    void fetchAuthToken();
    void checkHealth();
    void loadMissions();
    void loadApprovals();
    void loadConversations();
    void loadMemories();
    const interval = setInterval(() => {
      void checkHealth();
      void loadMissions();
      void loadApprovals();
    }, 4000);
    return () => clearInterval(interval);
  }, [fetchAuthToken, checkHealth, loadMissions, loadApprovals, loadConversations, loadMemories]);

  useEffect(() => {
    if (activeConversationId) {
      void loadActiveConversation(activeConversationId);
    } else {
      setActiveConversation(null);
    }
  }, [activeConversationId, loadActiveConversation]);

  // Create Conversation Handler
  const handleCreateConversation = async () => {
    setConversationError(null);
    try {
      const res = await fetch("/api/conversations", {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify({ title: `Conversation #${conversations.length + 1}` }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to create conversation");
      }
      const newConv: Conversation = await res.json();
      setConversations((prev) => [newConv, ...prev]);
      setActiveConversationId(newConv.id);
    } catch (err) {
      setConversationError(err instanceof Error ? err.message : String(err));
    }
  };

  // Send Message Handler
  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!messageInput.trim() || isSendingMessage) return;

    let targetConvId = activeConversationId;
    setIsSendingMessage(true);
    setConversationError(null);

    try {
      // Auto-create conversation if none selected
      if (!targetConvId) {
        const convRes = await fetch("/api/conversations", {
          method: "POST",
          headers: getAuthHeaders(),
          body: JSON.stringify({ title: "New Conversation" }),
        });
        if (!convRes.ok) {
          throw new Error("Could not initialize conversation thread");
        }
        const createdConv: Conversation = await convRes.json();
        targetConvId = createdConv.id;
        setConversations((prev) => [createdConv, ...prev]);
        setActiveConversationId(createdConv.id);
      }

      const res = await fetch(`/api/conversations/${targetConvId}/messages`, {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify({ content: messageInput.trim() }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to send message");
      }

      setMessageInput("");
      await loadActiveConversation(targetConvId);
      await loadConversations();
      await loadMissions();
    } catch (err) {
      setConversationError(err instanceof Error ? err.message : String(err));
      if (targetConvId) {
        void loadActiveConversation(targetConvId);
      }
    } finally {
      setIsSendingMessage(false);
    }
  };

  // Memory Handlers
  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemKey.trim() || !newMemContent.trim() || isAddingMemory) return;

    setIsAddingMemory(true);
    setMemoryError(null);
    try {
      const res = await fetch("/api/memories", {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify({
          category: newMemCategory,
          key: newMemKey.trim(),
          content: newMemContent.trim(),
          sourceType: "explicit_user",
          provenance: "Added explicitly via CHIEF Web UI",
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to add memory");
      }

      setNewMemKey("");
      setNewMemContent("");
      await loadMemories();
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsAddingMemory(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setMemoryError(null);
    try {
      const res = await fetch(`/api/memories/${id}`, {
        method: "DELETE",
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? "Failed to delete memory");
      }
      await loadMemories();
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newObjective.trim()) return;

    setIsCreating(true);
    setActionError(null);
    try {
      const res = await fetch("/api/missions", {
        method: "POST",
        headers: getAuthHeaders(),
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
        headers: getAuthHeaders(),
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
        headers: getAuthHeaders(),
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
      let res: Response;
      try {
        res = await fetch(`/api/approvals/${approvalId}/respond`, {
          method: "POST",
          headers: getAuthHeaders(),
          body: JSON.stringify({ decision }),
        });
      } catch {
        res = await fetch(`http://localhost:3001/api/approvals/${approvalId}/respond`, {
          method: "POST",
          headers: getAuthHeaders(),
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

  const getIntentBadgeStyle = (category?: string) => {
    switch (category) {
      case "MISSION_OBJECTIVE":
        return { background: "rgba(16, 185, 129, 0.2)", color: "var(--accent-green)", border: "1px solid var(--accent-green)" };
      case "CLARIFICATION_REQUIRED":
        return { background: "rgba(245, 158, 11, 0.2)", color: "var(--accent-amber)", border: "1px solid var(--accent-amber)" };
      case "CONTROL_COMMAND":
        return { background: "rgba(168, 85, 247, 0.2)", color: "#a855f7", border: "1px solid #a855f7" };
      case "CONVERSATION":
      default:
        return { background: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)", border: "1px solid var(--accent-cyan)" };
    }
  };

  return (
    <div className="container">
      <header className="header">
        <div className="title-group">
          <h1>
            CHIEF <span className="logo-badge">v0.4.2</span>
          </h1>
          <p className="subtitle">Personal Autonomous Intelligence Platform — Milestone 4: Conversational Intelligence</p>
        </div>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <button
            className="btn"
            onClick={() => {
              void checkHealth();
              void loadMissions();
              void loadApprovals();
              void loadConversations();
              void loadMemories();
            }}
          >
            Refresh
          </button>
        </div>
      </header>

      {/* Backend & Security Status Card */}
      <section className="card">
        <div className="card-title">
          <span>Platform Health & Security Perimeter</span>
          <div
            className={
              connectionState === "connected"
                ? "status-badge connected"
                : connectionState === "disconnected"
                ? "status-badge disconnected"
                : "status-badge checking"
            }
          >
            <span className="pulse-dot"></span>
            {connectionState === "connected"
              ? "Connected & Active"
              : connectionState === "disconnected"
              ? "Disconnected"
              : "Checking..."}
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
              <div className="meta-label">Intent Triage</div>
              <div className="meta-value">Structured Output Active</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Relational Memories</div>
              <div className="meta-value">{memories.length} Registered</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Last Checked</div>
              <div className="meta-value">{lastChecked || "Checking..."}</div>
            </div>
          </div>
        )}

        {connectionState === "disconnected" && (
          <p style={{ color: "var(--accent-red)", fontSize: "0.9rem", marginTop: "0.5rem" }}>
            {errorMessage ?? "Cannot connect to Fastify backend on port 3001."}
          </p>
        )}
      </section>

      {/* Milestone 4 - Phase 4.2: Conversational Intelligence & Intent Triage Card */}
      <section className="card">
        <div className="card-title">
          <span>Conversational Intelligence & Intent Triage</span>
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
            <button className="btn" style={{ fontSize: "0.8rem", padding: "0.3rem 0.6rem" }} onClick={handleCreateConversation}>
              + New Conversation
            </button>
            <button
              className="btn"
              style={{ fontSize: "0.8rem", padding: "0.3rem 0.6rem" }}
              onClick={() => setShowMemorySection((prev) => !prev)}
            >
              {showMemorySection ? "Hide Memories" : `Durable Memories (${memories.length})`}
            </button>
          </div>
        </div>

        {/* Conversation Thread Selector */}
        {conversations.length > 0 && (
          <div style={{ display: "flex", gap: "0.5rem", overflowX: "auto", paddingBottom: "0.75rem", marginBottom: "1rem", borderBottom: "1px solid var(--border-color)" }}>
            {conversations.map((c) => (
              <button
                key={c.id}
                onClick={() => setActiveConversationId(c.id)}
                className="btn"
                style={{
                  background: activeConversationId === c.id ? "var(--bg-card)" : "transparent",
                  borderColor: activeConversationId === c.id ? "var(--accent-cyan)" : "var(--border-color)",
                  color: activeConversationId === c.id ? "var(--text-main)" : "var(--text-muted)",
                  whiteSpace: "nowrap",
                  fontSize: "0.8rem",
                  padding: "0.35rem 0.75rem",
                }}
              >
                {c.title}
              </button>
            ))}
          </div>
        )}

        {conversationError && (
          <div style={{ backgroundColor: "rgba(239, 68, 68, 0.15)", border: "1px solid var(--accent-red)", padding: "0.75rem", borderRadius: "8px", marginBottom: "1rem", color: "var(--accent-red)", fontSize: "0.85rem" }}>
            <strong>Conversation Error:</strong> {conversationError}
          </div>
        )}

        {/* Message History Display */}
        <div
          style={{
            background: "var(--bg-primary)",
            border: "1px solid var(--border-color)",
            borderRadius: "8px",
            padding: "1rem",
            minHeight: "260px",
            maxHeight: "420px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "1rem",
            marginBottom: "1rem",
          }}
        >
          {(!activeConversation || activeConversation.messages.length === 0) ? (
            <div style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic", textAlign: "center", margin: "auto" }}>
              No messages in this conversation yet. Send a message below to engage CHIEF's intent triage engine.
            </div>
          ) : (
            activeConversation.messages.map((m) => (
              <div
                key={m.id}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignSelf: m.role === "user" ? "flex-end" : "flex-start",
                  maxWidth: "85%",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
                  <span style={{ fontSize: "0.75rem", fontWeight: 700, color: m.role === "user" ? "var(--accent-cyan)" : "var(--accent-green)" }}>
                    {m.role === "user" ? "USER" : "CHIEF ASSISTANT"}
                  </span>
                  {m.intentCategory && (
                    <span
                      style={{
                        fontSize: "0.7rem",
                        padding: "0.1rem 0.4rem",
                        borderRadius: "4px",
                        fontWeight: 600,
                        ...getIntentBadgeStyle(m.intentCategory),
                      }}
                    >
                      {m.intentCategory.replace("_", " ")}
                    </span>
                  )}
                  <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>
                    {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                </div>

                <div
                  style={{
                    background: m.role === "user" ? "var(--bg-card)" : "var(--bg-secondary)",
                    border: `1px solid ${m.role === "user" ? "var(--accent-cyan)" : "var(--border-color)"}`,
                    borderRadius: "8px",
                    padding: "0.75rem 1rem",
                    fontSize: "0.9rem",
                    lineHeight: "1.5",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {m.content}

                  {/* Structured Intent Details for Assistant Messages */}
                  {m.intentData && (
                    <div style={{ marginTop: "0.5rem", paddingTop: "0.5rem", borderTop: "1px solid var(--border-color)", fontSize: "0.8rem", color: "var(--text-muted)" }}>
                      {m.intentData.objective && (
                        <div>
                          <strong style={{ color: "var(--accent-green)" }}>Mission Objective: </strong>
                          {m.intentData.objective}
                        </div>
                      )}
                      {m.intentData.clarificationPrompt && (
                        <div style={{ color: "var(--accent-amber)" }}>
                          <strong>Clarification Needed: </strong>
                          {m.intentData.clarificationPrompt}
                        </div>
                      )}
                      {m.intentData.command && (
                        <div>
                          <strong style={{ color: "#a855f7" }}>Control Command: </strong>
                          {m.intentData.command}
                        </div>
                      )}
                      {/* Milestone 4 - Phase 4.3: Mission Plan Card */}
                      {Boolean(m.intentData.planningContext && (m.intentData.planningContext as Record<string, unknown>).plan) && (
                        <div style={{ marginTop: "0.5rem", background: "var(--bg-primary)", border: "1px solid var(--border-color)", borderRadius: "6px", padding: "0.75rem" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
                            <strong style={{ color: "var(--accent-cyan)", fontSize: "0.85rem" }}>
                              Planned DAG: {String(((m.intentData.planningContext as Record<string, unknown>).plan as Record<string, unknown>).title || "Mission Plan")}
                            </strong>
                            <span style={{ fontSize: "0.7rem", padding: "0.1rem 0.4rem", borderRadius: "4px", background: "rgba(56, 189, 248, 0.2)", color: "var(--accent-cyan)", fontWeight: 700 }}>
                              PLANNING (AWAITING REVIEW)
                            </span>
                          </div>
                          <div style={{ fontSize: "0.8rem", color: "var(--text-main)", marginBottom: "0.5rem" }}>
                            {String(((m.intentData.planningContext as Record<string, unknown>).plan as Record<string, unknown>).summary || "")}
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem" }}>
                            {((((m.intentData.planningContext as Record<string, unknown>).plan as Record<string, unknown>).tasks as Array<Record<string, unknown>>) || []).map((t, idx: number) => (
                              <div key={String(t.id || idx)} style={{ background: "var(--bg-card)", padding: "0.35rem 0.5rem", borderRadius: "4px", fontSize: "0.75rem" }}>
                                <div style={{ display: "flex", justifyContent: "space-between" }}>
                                  <span style={{ fontWeight: 600, color: "var(--accent-cyan)" }}>
                                    #{idx + 1} [{String(t.agentRole || "").toUpperCase()}]: {String(t.title || "")}
                                  </span>
                                  {Array.isArray(t.dependencies) && t.dependencies.length > 0 && (
                                    <span style={{ color: "var(--accent-amber)", fontSize: "0.7rem" }}>
                                      Depends on: {t.dependencies.join(", ")}
                                    </span>
                                  )}
                                </div>
                                {t.expectedOutput ? (
                                  <div style={{ color: "var(--text-muted)", marginTop: "0.15rem", fontSize: "0.7rem" }}>
                                    Output: {String(t.expectedOutput)}
                                  </div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      <div style={{ fontSize: "0.7rem", marginTop: "0.25rem", opacity: 0.8 }}>
                        Confidence: {(m.intentData.confidence * 100).toFixed(0)}%
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Message Input Form */}
        <form onSubmit={handleSendMessage} style={{ display: "flex", gap: "0.5rem" }}>
          <input
            type="text"
            placeholder="Type a greeting, request an objective, or ask a question..."
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            disabled={isSendingMessage}
            style={{
              flex: 1,
              background: "var(--bg-primary)",
              border: "1px solid var(--border-color)",
              color: "var(--text-main)",
              padding: "0.65rem 1rem",
              borderRadius: "6px",
              fontSize: "0.9rem",
            }}
          />
          <button
            type="submit"
            className="btn"
            disabled={isSendingMessage || !messageInput.trim()}
            style={{
              background: "var(--accent-cyan)",
              color: "#000",
              fontWeight: 600,
              padding: "0.65rem 1.25rem",
            }}
          >
            {isSendingMessage ? "Triaging..." : "Send"}
          </button>
        </form>

        {/* Durable Relational Memory Sub-section (collapsible) */}
        {showMemorySection && (
          <div style={{ marginTop: "1.5rem", paddingTop: "1rem", borderTop: "1px solid var(--border-color)" }}>
            <h4 style={{ fontSize: "0.95rem", fontWeight: 600, marginBottom: "0.75rem", color: "var(--accent-cyan)" }}>
              Durable Relational Memory Store
            </h4>
            <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "1rem" }}>
              Explicit user preferences, facts, and conventions with full provenance. Durable memory is separated from transient conversation context and isolated from unauthorized instructions.
            </p>

            {memoryError && (
              <div style={{ backgroundColor: "rgba(239, 68, 68, 0.15)", border: "1px solid var(--accent-red)", padding: "0.5rem", borderRadius: "6px", marginBottom: "0.75rem", color: "var(--accent-red)", fontSize: "0.8rem" }}>
                {memoryError}
              </div>
            )}

            {/* Add Memory Form */}
            <form onSubmit={handleAddMemory} style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "1rem" }}>
              <select
                value={newMemCategory}
                onChange={(e) => setNewMemCategory(e.target.value as MemoryCategory)}
                style={{ background: "var(--bg-primary)", border: "1px solid var(--border-color)", color: "var(--text-main)", padding: "0.45rem 0.75rem", borderRadius: "6px", fontSize: "0.85rem" }}
              >
                <option value="preference">Preference</option>
                <option value="project_fact">Project Fact</option>
                <option value="convention">Convention</option>
                <option value="user_instruction">User Instruction</option>
              </select>
              <input
                type="text"
                placeholder="Key (e.g. test_framework)"
                value={newMemKey}
                onChange={(e) => setNewMemKey(e.target.value)}
                style={{ flex: 1, minWidth: "160px", background: "var(--bg-primary)", border: "1px solid var(--border-color)", color: "var(--text-main)", padding: "0.45rem 0.75rem", borderRadius: "6px", fontSize: "0.85rem" }}
                required
              />
              <input
                type="text"
                placeholder="Content (e.g. Always use pnpm and tsx for tests)"
                value={newMemContent}
                onChange={(e) => setNewMemContent(e.target.value)}
                style={{ flex: 2, minWidth: "220px", background: "var(--bg-primary)", border: "1px solid var(--border-color)", color: "var(--text-main)", padding: "0.45rem 0.75rem", borderRadius: "6px", fontSize: "0.85rem" }}
                required
              />
              <button type="submit" className="btn" disabled={isAddingMemory} style={{ background: "var(--accent-green)", color: "#000", fontWeight: 600 }}>
                {isAddingMemory ? "Saving..." : "+ Save Memory"}
              </button>
            </form>

            {/* Memories List */}
            {memories.length === 0 ? (
              <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic" }}>
                No durable memories stored yet. Add an explicit memory above.
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                {memories.map((mem) => (
                  <div
                    key={mem.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      background: "var(--bg-primary)",
                      border: "1px solid var(--border-color)",
                      borderRadius: "6px",
                      padding: "0.5rem 0.75rem",
                      fontSize: "0.85rem",
                    }}
                  >
                    <div>
                      <span style={{ fontSize: "0.75rem", color: "var(--accent-cyan)", fontWeight: 600, marginRight: "0.5rem" }}>
                        [{mem.category.toUpperCase()}: {mem.key}]
                      </span>
                      <span>{mem.content}</span>
                      <span style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginLeft: "0.5rem" }}>
                        ({mem.provenance})
                      </span>
                    </div>
                    <button
                      className="btn"
                      onClick={() => handleDeleteMemory(mem.id)}
                      style={{ fontSize: "0.75rem", padding: "0.2rem 0.5rem", color: "var(--accent-red)", borderColor: "var(--accent-red)" }}
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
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
              <div
                key={app.id}
                style={{
                  background: "var(--bg-primary)",
                  border: "1px solid var(--border-color)",
                  borderRadius: "8px",
                  padding: "1rem",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "0.75rem" }}>
                  <div style={{ flex: 1, minWidth: "260px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.25rem" }}>
                      <span
                        style={{
                          fontSize: "0.75rem",
                          padding: "0.15rem 0.5rem",
                          borderRadius: "4px",
                          background: app.riskLevel === "HIGH" ? "rgba(239, 68, 68, 0.2)" : "rgba(245, 158, 11, 0.2)",
                          color: app.riskLevel === "HIGH" ? "var(--accent-red)" : "var(--accent-amber)",
                          fontWeight: 700,
                        }}
                      >
                        {app.riskLevel} RISK
                      </span>
                      <strong style={{ fontSize: "0.9rem" }}>{app.actionType.toUpperCase()}</strong>
                      <span className={getStatusColor(app.status)} style={{ fontSize: "0.75rem", padding: "0.1rem 0.4rem" }}>
                        {app.status}
                      </span>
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
                    <button
                      className="btn"
                      style={{ background: "var(--accent-green)", color: "#000", fontWeight: 700, padding: "0.4rem 0.85rem" }}
                      onClick={() => handleRespondApproval(app.id, "APPROVED")}
                    >
                      ✓ Approve
                    </button>
                    <button
                      className="btn"
                      style={{ background: "rgba(239, 68, 68, 0.2)", color: "var(--accent-red)", borderColor: "var(--accent-red)", padding: "0.4rem 0.85rem" }}
                      onClick={() => handleRespondApproval(app.id, "REJECTED")}
                    >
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
                    {m.summary && (
                      <p style={{ color: "var(--accent-cyan)", fontSize: "0.8rem", marginTop: "0.25rem", fontStyle: "italic" }}>
                        Strategy: {m.summary}
                      </p>
                    )}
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
                {m.tasks && m.tasks.length > 0 ? (
                  <div style={{ marginTop: "1rem", borderTop: "1px solid var(--border-color)", paddingTop: "0.75rem" }}>
                    <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "0.5rem" }}>
                      Decomposed Tasks ({m.tasks.length})
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                      {m.tasks.map((t) => (
                        <div key={t.id} style={{ display: "flex", flexDirection: "column", background: "var(--bg-secondary)", padding: "0.5rem 0.75rem", borderRadius: "6px", fontSize: "0.85rem", gap: "0.25rem" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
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
                          {((t.dependencies && t.dependencies.length > 0) || t.expectedOutput) && (
                            <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", display: "flex", gap: "1rem", flexWrap: "wrap", marginTop: "0.15rem" }}>
                              {t.dependencies && t.dependencies.length > 0 && (
                                <span style={{ color: "var(--accent-amber)" }}>
                                  Prerequisites: {t.dependencies.join(", ")}
                                </span>
                              )}
                              {t.expectedOutput && (
                                <span>Target Output: {t.expectedOutput}</span>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: "0.75rem", fontSize: "0.8rem", color: "var(--text-muted)", fontStyle: "italic" }}>
                    No tasks configured for this mission.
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
