import { useState, useEffect, useCallback, useRef } from "react";
import type {
  HealthStatusResponse,
  Mission,
  MissionApprovalPayload,
  MissionDagResponse,
  ApprovalRequest,
  Conversation,
  ConversationWithMessages,
  MemoryItem,
  MemoryCategory,
  TrustedWorkspaceEntry,
  WorkspaceTrustCheckResponse,
  ChiefServerEvent,
} from "@chief/types";
import { ChiefApiClient } from "./api/client";
import { useChiefSession } from "./hooks/useChiefSession";
import { AuthBanner } from "./components/AuthBanner";
import { WorkspaceTrustPanel } from "./components/WorkspaceTrustPanel";
import { MissionDagView } from "./components/MissionDagView";
import { PlanApprovalCard } from "./components/PlanApprovalCard";
import { isPlannedMission, createLatestRequestGuard, resolveDagForMission, resolveEffectiveMission } from "./state/missionControl";
import { getCredentialSessionKey, shouldClearAuthenticatedData } from "./state/session";

type ConnectionState = "checking" | "connected" | "disconnected";

function getStatusBadgeClass(status: string): string {
  switch (status) {
    case "EXECUTING":
    case "COMPLETED":
    case "DONE":
    case "APPROVED":
      return "status-badge connected";
    case "FAILED":
    case "REJECTED":
    case "EXPIRED":
      return "status-badge disconnected";
    default:
      return "status-badge checking";
  }
}

function getIntentBadgeStyle(category?: string) {
  switch (category) {
    case "MISSION_OBJECTIVE":
      return {
        background: "rgba(16, 185, 129, 0.2)",
        color: "var(--accent-green)",
        border: "1px solid var(--accent-green)",
      };
    case "CLARIFICATION_REQUIRED":
      return {
        background: "rgba(245, 158, 11, 0.2)",
        color: "var(--accent-amber)",
        border: "1px solid var(--accent-amber)",
      };
    case "CONTROL_COMMAND":
      return {
        background: "rgba(168, 85, 247, 0.2)",
        color: "#a855f7",
        border: "1px solid #a855f7",
      };
    case "CONVERSATION":
    default:
      return {
        background: "rgba(6, 182, 212, 0.2)",
        color: "var(--accent-cyan)",
        border: "1px solid var(--accent-cyan)",
      };
  }
}

export default function App() {
  const [connectionState, setConnectionState] = useState<ConnectionState>("checking");
  const [healthData, setHealthData] = useState<HealthStatusResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<string>("");

  // Missions & DAG state
  const [missions, setMissions] = useState<Mission[]>([]);
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [selectedDag, setSelectedDag] = useState<MissionDagResponse | null>(null);
  const [isLoadingDag, setIsLoadingDag] = useState(false);
  const [dagError, setDagError] = useState<string | null>(null);

  const [planTitle, setPlanTitle] = useState("");
  const [planObjective, setPlanObjective] = useState("");
  const [isPlanning, setIsPlanning] = useState(false);
  const [missionError, setMissionError] = useState<string | null>(null);
  const [isApprovingPlan, setIsApprovingPlan] = useState(false);

  // Workspace Trust state
  const [trustedWorkspaces, setTrustedWorkspaces] = useState<TrustedWorkspaceEntry[]>([]);
  const [approvalWorkspaceRoot, setApprovalWorkspaceRoot] = useState("");
  const [trustCheckResult, setTrustCheckResult] = useState<WorkspaceTrustCheckResponse | null>(null);
  const [trustWarning, setTrustWarning] = useState<string | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [isUpdatingTrust, setIsUpdatingTrust] = useState(false);

  // Approvals state (Milestone 3 runtime approvals)
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);

  // Conversations & Memories state (Phase 4.2)
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<ConversationWithMessages | null>(null);
  const [messageInput, setMessageInput] = useState("");
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [conversationError, setConversationError] = useState<string | null>(null);

  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [showMemorySection, setShowMemorySection] = useState(false);
  const [newMemCategory, setNewMemCategory] = useState<MemoryCategory>("preference");
  const [newMemKey, setNewMemKey] = useState("");
  const [newMemContent, setNewMemContent] = useState("");
  const [isAddingMemory, setIsAddingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const sseRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dagGuardRef = useRef(createLatestRequestGuard());
  const effectiveMissionIdRef = useRef<string | null>(null);
  const activeConversationIdRef = useRef<string | null>(null);
  const lastCredentialKeyRef = useRef<string | null>(null);

  const effectiveMission = resolveEffectiveMission(missions, selectedMissionId);
  const effectiveMissionId = effectiveMission?.id ?? null;
  effectiveMissionIdRef.current = effectiveMissionId;
  activeConversationIdRef.current = activeConversationId;

  const clientRef = useRef<ChiefApiClient | null>(null);
  const handleErrorRef = useRef<(err: unknown) => string>(() => "");

  const clearAuthenticatedData = useCallback(() => {
    if (sseRefreshTimerRef.current !== null) {
      clearTimeout(sseRefreshTimerRef.current);
      sseRefreshTimerRef.current = null;
    }
    dagGuardRef.current.invalidate();
    setMissions([]);
    setSelectedMissionId(null);
    setSelectedDag(null);
    setIsLoadingDag(false);
    setDagError(null);
    setMissionError(null);
    setApprovals([]);
    setTrustedWorkspaces([]);
    setApprovalWorkspaceRoot("");
    setTrustCheckResult(null);
    setTrustWarning(null);
    setTrustError(null);
    setConversations([]);
    setActiveConversationId(null);
    setActiveConversation(null);
    setConversationError(null);
    setMemories([]);
    setMemoryError(null);
  }, []);

  const loadMissions = useCallback(async () => {
    const api = clientRef.current;
    if (!api || !api.getAuth()) return;
    try {
      const data = await api.listMissions();
      setMissions(data);
      const resolved = resolveEffectiveMission(data, effectiveMissionIdRef.current);
      const nextId = resolved?.id ?? null;
      if (nextId !== effectiveMissionIdRef.current) {
        setSelectedMissionId(nextId);
      }
    } catch (err) {
      setMissionError(handleErrorRef.current(err));
    }
  }, []);

  const loadMissionDag = useCallback(async (missionId: string) => {
    const api = clientRef.current;
    if (!api || !api.getAuth()) return;
    const seq = dagGuardRef.current.next();
    setIsLoadingDag(true);
    setDagError(null);
    try {
      const dag = await api.getMissionDag(missionId);
      if (!dagGuardRef.current.isCurrent(seq) || effectiveMissionIdRef.current !== missionId) {
        return;
      }
      setSelectedDag(dag);
    } catch (err) {
      if (!dagGuardRef.current.isCurrent(seq) || effectiveMissionIdRef.current !== missionId) {
        return;
      }
      setDagError(handleErrorRef.current(err));
    } finally {
      if (dagGuardRef.current.isCurrent(seq) && effectiveMissionIdRef.current === missionId) {
        setIsLoadingDag(false);
      }
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    const api = clientRef.current;
    if (!api || !api.getAuth()) return;
    try {
      const data = await api.listApprovals();
      setApprovals(data);
    } catch (err) {
      handleErrorRef.current(err);
    }
  }, []);

  const loadTrustedWorkspaces = useCallback(async () => {
    const api = clientRef.current;
    if (!api || !api.getAuth()) return;
    try {
      const res = await api.listTrustedWorkspaces();
      setTrustedWorkspaces(res.workspaces);
      setTrustError(null);
    } catch (err) {
      setTrustError(handleErrorRef.current(err));
    }
  }, []);

  const handleServerEvent = useCallback(
    (_event: ChiefServerEvent) => {
      if (sseRefreshTimerRef.current !== null) {
        clearTimeout(sseRefreshTimerRef.current);
      }
      sseRefreshTimerRef.current = setTimeout(() => {
        sseRefreshTimerRef.current = null;
        void loadMissions();
        void loadApprovals();
        if (effectiveMissionIdRef.current) {
          void loadMissionDag(effectiveMissionIdRef.current);
        }
      }, 150);
    },
    [loadMissions, loadApprovals, loadMissionDag]
  );

  const {
    client,
    session,
    bootstrap,
    setIdpToken,
    clearSessionToken,
    handleApiError,
    reconnectSse,
  } = useChiefSession({ onServerEvent: handleServerEvent });

  clientRef.current = client;
  handleErrorRef.current = handleApiError;

  useEffect(() => {
    return () => {
      if (sseRefreshTimerRef.current !== null) {
        clearTimeout(sseRefreshTimerRef.current);
      }
    };
  }, []);

  const checkHealth = useCallback(async () => {
    try {
      const data = await client.getHealth();
      setHealthData(data);
      setConnectionState("connected");
      setHealthError(null);
    } catch (err: unknown) {
      setConnectionState("disconnected");
      setHealthData(null);
      setHealthError(
        err instanceof Error
          ? err.message
          : "Unable to connect to Fastify backend on http://localhost:3001/api/health"
      );
    } finally {
      setLastChecked(new Date().toLocaleTimeString());
    }
  }, [client]);

  const loadConversations = useCallback(async () => {
    if (!client.getAuth()) return;
    try {
      const data = await client.listConversations();
      setConversations(data);
      if (data.length > 0 && !activeConversationIdRef.current) {
        setActiveConversationId(data[0].id);
      }
    } catch (err) {
      handleApiError(err);
    }
  }, [client, handleApiError]);

  const loadActiveConversation = useCallback(
    async (id: string) => {
      if (!client.getAuth()) return;
      try {
        const data = await client.getConversation(id);
        setActiveConversation(data);
      } catch (err) {
        handleApiError(err);
      }
    },
    [client, handleApiError]
  );

  const loadMemories = useCallback(async () => {
    if (!client.getAuth()) return;
    try {
      const data = await client.listMemories();
      setMemories(data);
    } catch (err) {
      handleApiError(err);
    }
  }, [client, handleApiError]);

  // Lightweight unauthenticated health poll (backend reachability only)
  useEffect(() => {
    void checkHealth();
    const interval = setInterval(() => {
      void checkHealth();
    }, 10000);
    return () => clearInterval(interval);
  }, [checkHealth]);

  const credentialKey = getCredentialSessionKey(session.credentials);

  // Clear authenticated data on logout / 401 / 403 / token switch; load fresh data on new active session
  useEffect(() => {
    if (shouldClearAuthenticatedData(session.authStatus, lastCredentialKeyRef.current, credentialKey)) {
      clearAuthenticatedData();
    }

    if (session.authStatus !== "authenticated" || !credentialKey) {
      lastCredentialKeyRef.current = null;
      return;
    }

    lastCredentialKeyRef.current = credentialKey;

    void loadMissions();
    void loadApprovals();
    void loadConversations();
    void loadMemories();
    void loadTrustedWorkspaces();
  }, [
    session.authStatus,
    credentialKey,
    clearAuthenticatedData,
    loadMissions,
    loadApprovals,
    loadConversations,
    loadMemories,
    loadTrustedWorkspaces,
  ]);

  useEffect(() => {
    if (activeConversationId && session.authStatus === "authenticated") {
      void loadActiveConversation(activeConversationId);
    } else if (!activeConversationId) {
      setActiveConversation(null);
    }
  }, [activeConversationId, session.authStatus, loadActiveConversation]);

  // Immediately clear stale DAG when active mission changes, then load DAG for effectiveMissionId
  useEffect(() => {
    dagGuardRef.current.invalidate();
    setSelectedDag(null);
    setDagError(null);
    if (effectiveMissionId && session.authStatus === "authenticated") {
      void loadMissionDag(effectiveMissionId);
    } else {
      setIsLoadingDag(false);
    }
  }, [effectiveMissionId, session.authStatus, loadMissionDag]);

  // Conversation handlers
  const handleCreateConversation = async () => {
    setConversationError(null);
    try {
      const newConv = await client.createConversation(`Conversation #${conversations.length + 1}`);
      setConversations((prev) => [newConv, ...prev]);
      setActiveConversationId(newConv.id);
    } catch (err) {
      setConversationError(handleApiError(err));
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!messageInput.trim() || isSendingMessage) return;

    let targetConvId = activeConversationId;
    setIsSendingMessage(true);
    setConversationError(null);

    try {
      if (!targetConvId) {
        const createdConv = await client.createConversation("New Conversation");
        targetConvId = createdConv.id;
        setConversations((prev) => [createdConv, ...prev]);
        setActiveConversationId(createdConv.id);
      }

      const response = await client.sendMessage(targetConvId, messageInput.trim());
      setMessageInput("");
      await loadActiveConversation(targetConvId);
      await loadConversations();
      await loadMissions();

      if (response.mission) {
        setSelectedMissionId(response.mission.id);
      }
    } catch (err) {
      setConversationError(handleApiError(err));
      if (targetConvId) {
        void loadActiveConversation(targetConvId);
      }
    } finally {
      setIsSendingMessage(false);
    }
  };

  // Memory handlers
  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemKey.trim() || !newMemContent.trim() || isAddingMemory) return;

    setIsAddingMemory(true);
    setMemoryError(null);
    try {
      await client.createMemory({
        category: newMemCategory,
        key: newMemKey.trim(),
        content: newMemContent.trim(),
        sourceType: "explicit_user",
        provenance: "Added explicitly via CHIEF Web UI",
      });
      setNewMemKey("");
      setNewMemContent("");
      await loadMemories();
    } catch (err) {
      setMemoryError(handleApiError(err));
    } finally {
      setIsAddingMemory(false);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setMemoryError(null);
    try {
      await client.deleteMemory(id);
      await loadMemories();
    } catch (err) {
      setMemoryError(handleApiError(err));
    }
  };

  // Mission planning (Stage 5.2 primary flow)
  const handlePlanMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planObjective.trim() || isPlanning) return;

    setIsPlanning(true);
    setMissionError(null);
    try {
      const res = await client.planMission({
        objective: planObjective.trim(),
        title: planTitle.trim() || undefined,
      });
      setPlanTitle("");
      setPlanObjective("");
      await loadMissions();
      setSelectedMissionId(res.mission.id);
    } catch (err) {
      setMissionError(handleApiError(err));
    } finally {
      setIsPlanning(false);
    }
  };

  // Workspace trust handlers
  const handleCheckWorkspaceTrust = async (
    workspacePath: string
  ): Promise<WorkspaceTrustCheckResponse> => {
    setTrustError(null);
    try {
      const result = await client.checkWorkspaceTrust(workspacePath);
      setTrustCheckResult(result);
      return result;
    } catch (err) {
      const message = handleApiError(err);
      throw new Error(message);
    }
  };

  const handleGrantWorkspaceTrust = async (input: {
    workspacePath: string;
    confirmed: boolean;
  }): Promise<boolean> => {
    setIsUpdatingTrust(true);
    setTrustError(null);
    setTrustWarning(null);
    try {
      const res = await client.grantWorkspaceTrust(input);
      setTrustWarning(res.warning);
      setTrustCheckResult({ workspacePath: res.canonicalPath, trusted: true });
      setApprovalWorkspaceRoot(res.canonicalPath);
      await loadTrustedWorkspaces();
      return true;
    } catch (err) {
      setTrustError(handleApiError(err));
      return false;
    } finally {
      setIsUpdatingTrust(false);
    }
  };

  const handleRevokeWorkspaceTrust = async (input: {
    workspacePath: string;
    reason?: string;
  }) => {
    setIsUpdatingTrust(true);
    setTrustError(null);
    try {
      const res = await client.revokeWorkspaceTrust(input);
      await loadTrustedWorkspaces();

      // Revalidate any displayed trust-check result against the server so canonical/relative variants never go stale
      const pathToRecheck = trustCheckResult?.workspacePath ?? approvalWorkspaceRoot.trim();
      if (pathToRecheck) {
        if (pathToRecheck === res.canonicalPath || pathToRecheck === input.workspacePath) {
          setTrustCheckResult({ workspacePath: pathToRecheck, trusted: false });
        } else {
          try {
            const refreshed = await client.checkWorkspaceTrust(pathToRecheck);
            setTrustCheckResult(refreshed);
          } catch {
            setTrustCheckResult(null);
          }
        }
      }
    } catch (err) {
      setTrustError(handleApiError(err));
    } finally {
      setIsUpdatingTrust(false);
    }
  };

  // Controlled Plan Approval
  const handleApprovePlan = async (missionId: string, payload: MissionApprovalPayload) => {
    setIsApprovingPlan(true);
    setMissionError(null);
    try {
      await client.approveMission(missionId, payload);
      await loadMissions();
      await loadMissionDag(missionId);
    } catch (err) {
      handleApiError(err);
      throw err;
    } finally {
      setIsApprovingPlan(false);
    }
  };

  // Pending Security Approval Response
  const handleRespondApproval = async (approvalId: string, decision: "APPROVED" | "REJECTED") => {
    setMissionError(null);
    try {
      await client.respondApproval(approvalId, { decision });
      await loadApprovals();
      await loadMissions();
    } catch (err) {
      setMissionError(handleApiError(err));
    }
  };

  const selectedMission = effectiveMission;

  return (
    <div className="container">
      <header className="header">
        <div className="title-group">
          <h1>
            CHIEF <span className="logo-badge">v0.4.4</span>
          </h1>
          <p className="subtitle">
            Personal Autonomous Intelligence Platform — Stage 5.2: Mission Deck, DAG Review &amp;
            Plan Approval
          </p>
        </div>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <button
            className="btn"
            onClick={() => {
              void checkHealth();
              if (session.authStatus === "authenticated") {
                void loadMissions();
                void loadApprovals();
                void loadConversations();
                void loadMemories();
                void loadTrustedWorkspaces();
                if (selectedMission?.id) {
                  void loadMissionDag(selectedMission.id);
                }
              }
            }}
          >
            Refresh
          </button>
        </div>
      </header>

      {/* Operator Auth & Authenticated SSE Transport */}
      <AuthBanner
        session={session}
        onRetryBootstrap={() => void bootstrap()}
        onSetIdpToken={setIdpToken}
        onClearToken={() => clearSessionToken("In-memory Bearer token cleared.")}
        onReconnectSse={reconnectSse}
      />

      {/* Backend & Security Status Card */}
      <section className="card">
        <div className="card-title">
          <span>Platform Health &amp; Security Perimeter</span>
          <div
            className={
              connectionState === "connected"
                ? "status-badge connected"
                : connectionState === "disconnected"
                ? "status-badge disconnected"
                : "status-badge checking"
            }
          >
            <span className="pulse-dot" />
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
              <div className="meta-label">Trusted Workspaces</div>
              <div className="meta-value">{trustedWorkspaces.length} Trusted</div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Pending Approvals</div>
              <div className="meta-value">{approvals.length} Pending</div>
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
            {healthError ?? "Cannot connect to Fastify backend on port 3001."}
          </p>
        )}
      </section>

      {/* Workspace Trust Management Panel */}
      <WorkspaceTrustPanel
        trustedWorkspaces={trustedWorkspaces}
        isLoading={isUpdatingTrust}
        error={trustError}
        checkResult={trustCheckResult}
        warningMessage={trustWarning}
        onRefresh={() => void loadTrustedWorkspaces()}
        onCheckTrust={handleCheckWorkspaceTrust}
        onGrantTrust={handleGrantWorkspaceTrust}
        onRevokeTrust={handleRevokeWorkspaceTrust}
        onSelectForApproval={(p) => {
          setApprovalWorkspaceRoot(p);
          void handleCheckWorkspaceTrust(p).catch((err) => {
            setTrustError(err instanceof Error ? err.message : String(err));
          });
        }}
      />

      {/* Mission Deck: Plan Generation, DAG Inspector & Controlled Approval */}
      <section className="card">
        <div className="card-title">
          <span>Mission Deck &amp; Plan Approval ({missions.length})</span>
        </div>

        {missionError && (
          <div className="alert-box error" style={{ marginBottom: "1rem" }}>
            <strong>Mission Deck Error:</strong> {missionError}
          </div>
        )}

        {/* Primary Plan Mission Form */}
        <form
          onSubmit={handlePlanMission}
          style={{ display: "flex", flexDirection: "column", gap: "0.75rem", marginBottom: "1.25rem" }}
        >
          <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
            <input
              type="text"
              placeholder="Optional Plan Title (e.g. Audit Security Config)"
              value={planTitle}
              onChange={(e) => setPlanTitle(e.target.value)}
              className="input-field"
              style={{ flex: 1, minWidth: "200px" }}
            />
            <input
              type="text"
              placeholder="Mission Objective (generates a verified DAG plan for approval)"
              value={planObjective}
              onChange={(e) => setPlanObjective(e.target.value)}
              className="input-field"
              style={{ flex: 2, minWidth: "280px" }}
              required
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isPlanning || session.authStatus !== "authenticated"}
            >
              {isPlanning ? "Planning..." : "+ Generate Plan"}
            </button>
          </div>
        </form>

        {/* Mission Selector Strip */}
        {missions.length === 0 ? (
          <p style={{ color: "var(--text-muted)", fontSize: "0.9rem", fontStyle: "italic" }}>
            No missions yet. Generate a structured plan above or request one via Conversation.
          </p>
        ) : (
          <>
            <div
              style={{
                display: "flex",
                gap: "0.5rem",
                overflowX: "auto",
                paddingBottom: "0.75rem",
                marginBottom: "1rem",
                borderBottom: "1px solid var(--border-color)",
              }}
            >
              {missions.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSelectedMissionId(m.id)}
                  className="btn"
                  style={{
                    background: selectedMission?.id === m.id ? "var(--bg-card)" : "transparent",
                    borderColor:
                      selectedMission?.id === m.id ? "var(--accent-cyan)" : "var(--border-color)",
                    whiteSpace: "nowrap",
                    fontSize: "0.82rem",
                    display: "flex",
                    alignItems: "center",
                    gap: "0.45rem",
                  }}
                >
                  <span>{m.title}</span>
                  <span
                    className={getStatusBadgeClass(m.status)}
                    style={{ fontSize: "0.68rem", padding: "0.1rem 0.4rem" }}
                  >
                    {m.status}
                  </span>
                </button>
              ))}
            </div>

            {selectedMission && (
              <div
                style={{
                  background: "var(--bg-primary)",
                  border: "1px solid var(--border-color)",
                  borderRadius: "8px",
                  padding: "1rem",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    flexWrap: "wrap",
                    gap: "0.5rem",
                  }}
                >
                  <div>
                    <h3 style={{ fontSize: "1.1rem", fontWeight: 600 }}>{selectedMission.title}</h3>
                    <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginTop: "0.2rem" }}>
                      {selectedMission.objective}
                    </p>
                    {selectedMission.summary && (
                      <p
                        style={{
                          color: "var(--accent-cyan)",
                          fontSize: "0.8rem",
                          marginTop: "0.25rem",
                          fontStyle: "italic",
                        }}
                      >
                        Strategy: {selectedMission.summary}
                      </p>
                    )}
                    <span
                      style={{
                        fontSize: "0.75rem",
                        color: "var(--accent-cyan)",
                        fontFamily: "monospace",
                      }}
                    >
                      ID: {selectedMission.id}
                    </span>
                  </div>
                  <span className={getStatusBadgeClass(selectedMission.status)}>
                    {selectedMission.status}
                  </span>
                </div>

                {isPlannedMission(selectedMission) ? (
                  <>
                    <MissionDagView
                      mission={selectedMission}
                      dag={resolveDagForMission(selectedMission, selectedDag)}
                      isLoading={isLoadingDag}
                      error={dagError}
                      onRefreshDag={() => void loadMissionDag(selectedMission.id)}
                    />
                    <PlanApprovalCard
                      key={selectedMission.id}
                      mission={selectedMission}
                      dag={resolveDagForMission(selectedMission, selectedDag)}
                      workspaceRoot={approvalWorkspaceRoot}
                      onWorkspaceRootChange={setApprovalWorkspaceRoot}
                      trustStatus={trustCheckResult}
                      isApproving={isApprovingPlan}
                      onCheckWorkspaceTrust={handleCheckWorkspaceTrust}
                      onApprovePlan={handleApprovePlan}
                    />
                  </>
                ) : (
                  <p
                    style={{
                      marginTop: "0.75rem",
                      fontSize: "0.82rem",
                      color: "var(--text-muted)",
                      fontStyle: "italic",
                    }}
                  >
                    Legacy unplanned DRAFT mission ({selectedMission.tasks.length} tasks). Use
                    Generate Plan above to create a DAG-verified mission for approval.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* Conversational Intelligence & Intent Triage Card */}
      <section className="card">
        <div className="card-title">
          <span>Conversational Intelligence &amp; Intent Triage</span>
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
            <button
              className="btn"
              style={{ fontSize: "0.8rem", padding: "0.3rem 0.6rem" }}
              onClick={handleCreateConversation}
              disabled={session.authStatus !== "authenticated"}
            >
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

        {conversations.length > 0 && (
          <div
            style={{
              display: "flex",
              gap: "0.5rem",
              overflowX: "auto",
              paddingBottom: "0.75rem",
              marginBottom: "1rem",
              borderBottom: "1px solid var(--border-color)",
            }}
          >
            {conversations.map((c) => (
              <button
                key={c.id}
                onClick={() => setActiveConversationId(c.id)}
                className="btn"
                style={{
                  background: activeConversationId === c.id ? "var(--bg-card)" : "transparent",
                  borderColor:
                    activeConversationId === c.id ? "var(--accent-cyan)" : "var(--border-color)",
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
          <div className="alert-box error" style={{ marginBottom: "1rem" }}>
            <strong>Conversation Error:</strong> {conversationError}
          </div>
        )}

        <div
          style={{
            background: "var(--bg-primary)",
            border: "1px solid var(--border-color)",
            borderRadius: "8px",
            padding: "1rem",
            minHeight: "240px",
            maxHeight: "400px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "1rem",
            marginBottom: "1rem",
          }}
        >
          {!activeConversation || activeConversation.messages.length === 0 ? (
            <div
              style={{
                color: "var(--text-muted)",
                fontSize: "0.85rem",
                fontStyle: "italic",
                textAlign: "center",
                margin: "auto",
              }}
            >
              No messages in this conversation yet. Send a message below to engage CHIEF&apos;s
              intent triage engine.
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
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.5rem",
                    marginBottom: "0.25rem",
                  }}
                >
                  <span
                    style={{
                      fontSize: "0.75rem",
                      fontWeight: 700,
                      color: m.role === "user" ? "var(--accent-cyan)" : "var(--accent-green)",
                    }}
                  >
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
                    {new Date(m.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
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

                  {m.intentData && (
                    <div
                      style={{
                        marginTop: "0.5rem",
                        paddingTop: "0.5rem",
                        borderTop: "1px solid var(--border-color)",
                        fontSize: "0.8rem",
                        color: "var(--text-muted)",
                      }}
                    >
                      {m.intentData.objective && (
                        <div>
                          <strong style={{ color: "var(--accent-green)" }}>
                            Mission Objective:{" "}
                          </strong>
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
                      {Boolean(
                        m.intentData.planningContext &&
                          (m.intentData.planningContext as Record<string, unknown>).missionId
                      ) && (
                        <div style={{ marginTop: "0.45rem" }}>
                          <button
                            type="button"
                            className="btn"
                            style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
                            onClick={() =>
                              setSelectedMissionId(
                                String(
                                  (m.intentData?.planningContext as Record<string, unknown>)
                                    .missionId
                                )
                              )
                            }
                          >
                            Open Planned Mission in Mission Deck
                          </button>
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

        <form onSubmit={handleSendMessage} style={{ display: "flex", gap: "0.5rem" }}>
          <input
            type="text"
            placeholder="Type a greeting, request an objective, or ask a question..."
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            disabled={isSendingMessage || session.authStatus !== "authenticated"}
            className="input-field"
            style={{ flex: 1 }}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              isSendingMessage ||
              !messageInput.trim() ||
              session.authStatus !== "authenticated"
            }
          >
            {isSendingMessage ? "Triaging..." : "Send"}
          </button>
        </form>

        {showMemorySection && (
          <div
            style={{
              marginTop: "1.5rem",
              paddingTop: "1rem",
              borderTop: "1px solid var(--border-color)",
            }}
          >
            <h4
              style={{
                fontSize: "0.95rem",
                fontWeight: 600,
                marginBottom: "0.75rem",
                color: "var(--accent-cyan)",
              }}
            >
              Durable Relational Memory Store
            </h4>
            {memoryError && (
              <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
                {memoryError}
              </div>
            )}

            <form
              onSubmit={handleAddMemory}
              style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "1rem" }}
            >
              <select
                value={newMemCategory}
                onChange={(e) => setNewMemCategory(e.target.value as MemoryCategory)}
                className="input-field"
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
                className="input-field"
                style={{ flex: 1, minWidth: "160px" }}
                required
              />
              <input
                type="text"
                placeholder="Content (e.g. Always use pnpm and tsx for tests)"
                value={newMemContent}
                onChange={(e) => setNewMemContent(e.target.value)}
                className="input-field"
                style={{ flex: 2, minWidth: "220px" }}
                required
              />
              <button type="submit" className="btn btn-success" disabled={isAddingMemory}>
                {isAddingMemory ? "Saving..." : "+ Save Memory"}
              </button>
            </form>

            {memories.length === 0 ? (
              <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic" }}>
                No durable memories stored yet.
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
                      <span
                        style={{
                          fontSize: "0.75rem",
                          color: "var(--accent-cyan)",
                          fontWeight: 600,
                          marginRight: "0.5rem",
                        }}
                      >
                        [{mem.category.toUpperCase()}: {mem.key}]
                      </span>
                      <span>{mem.content}</span>
                      <span
                        style={{
                          fontSize: "0.7rem",
                          color: "var(--text-muted)",
                          marginLeft: "0.5rem",
                        }}
                      >
                        ({mem.provenance})
                      </span>
                    </div>
                    <button
                      className="btn btn-danger"
                      style={{ fontSize: "0.75rem", padding: "0.2rem 0.5rem" }}
                      onClick={() => handleDeleteMemory(mem.id)}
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

      {/* Pending Security Approvals Card */}
      <section className="card">
        <div className="card-title">
          <span>Pending Security Approvals ({approvals.length})</span>
        </div>
        {approvals.length === 0 ? (
          <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic" }}>
            No pending approvals. High-risk operations pause and await human authorization here.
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
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    flexWrap: "wrap",
                    gap: "0.75rem",
                  }}
                >
                  <div style={{ flex: 1, minWidth: "260px" }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                        marginBottom: "0.25rem",
                      }}
                    >
                      <span
                        style={{
                          fontSize: "0.75rem",
                          padding: "0.15rem 0.5rem",
                          borderRadius: "4px",
                          background:
                            app.riskLevel === "HIGH"
                              ? "rgba(239, 68, 68, 0.2)"
                              : "rgba(245, 158, 11, 0.2)",
                          color:
                            app.riskLevel === "HIGH" ? "var(--accent-red)" : "var(--accent-amber)",
                          fontWeight: 700,
                        }}
                      >
                        {app.riskLevel} RISK
                      </span>
                      <strong style={{ fontSize: "0.9rem" }}>{app.actionType.toUpperCase()}</strong>
                      <span
                        className={getStatusBadgeClass(app.status)}
                        style={{ fontSize: "0.75rem", padding: "0.1rem 0.4rem" }}
                      >
                        {app.status}
                      </span>
                    </div>
                    <p style={{ color: "var(--text-main)", fontSize: "0.85rem", marginTop: "0.25rem" }}>
                      {app.description}
                    </p>
                    <p
                      style={{
                        color: "var(--text-muted)",
                        fontSize: "0.75rem",
                        fontFamily: "monospace",
                        marginTop: "0.25rem",
                      }}
                    >
                      Workspace: {app.workspaceRoot}
                    </p>
                    <pre
                      style={{
                        background: "var(--bg-secondary)",
                        padding: "0.5rem",
                        borderRadius: "4px",
                        fontSize: "0.75rem",
                        marginTop: "0.5rem",
                        overflowX: "auto",
                      }}
                    >
                      {app.payload}
                    </pre>
                  </div>
                  <div style={{ display: "flex", gap: "0.5rem" }}>
                    <button
                      className="btn btn-success"
                      style={{ padding: "0.4rem 0.85rem" }}
                      onClick={() => void handleRespondApproval(app.id, "APPROVED")}
                    >
                      ✓ Approve
                    </button>
                    <button
                      className="btn btn-danger"
                      style={{ padding: "0.4rem 0.85rem" }}
                      onClick={() => void handleRespondApproval(app.id, "REJECTED")}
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
    </div>
  );
}
