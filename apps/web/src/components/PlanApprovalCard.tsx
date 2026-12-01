import { useEffect, useState } from "react";
import type {
  ExecutionScope,
  Mission,
  MissionApprovalPayload,
  MissionDagResponse,
  WorkspaceTrustCheckResponse,
} from "@chief/types";
import {
  EXECUTION_SCOPE_OPTIONS,
  buildPlanApprovalPayload,
  classifyApprovalFailure,
  resolveDagForMission,
} from "../state/missionControl";

export interface PlanApprovalCardProps {
  mission: Mission;
  dag: MissionDagResponse | null;
  workspaceRoot: string;
  onWorkspaceRootChange: (value: string) => void;
  trustStatus: WorkspaceTrustCheckResponse | null;
  isApproving: boolean;
  onCheckWorkspaceTrust: (workspacePath: string) => Promise<WorkspaceTrustCheckResponse>;
  onApprovePlan: (missionId: string, payload: MissionApprovalPayload) => Promise<void>;
}

export function PlanApprovalCard({
  mission,
  dag,
  workspaceRoot,
  onWorkspaceRootChange,
  trustStatus,
  isApproving,
  onCheckWorkspaceTrust,
  onApprovePlan,
}: PlanApprovalCardProps) {
  const [executionScope, setExecutionScope] = useState<ExecutionScope>("read_only");
  const [approvalError, setApprovalError] = useState<unknown>(null);
  const [trustCheckError, setTrustCheckError] = useState<string | null>(null);
  const [isCheckingTrust, setIsCheckingTrust] = useState(false);

  // Reset form state cleanly whenever the mission or reopen cycle changes
  useEffect(() => {
    setExecutionScope("read_only");
    setApprovalError(null);
    setTrustCheckError(null);
  }, [mission.id, mission.reopenCount]);

  if (mission.status !== "PLANNING" || mission.tasks.length === 0 || mission.approvedAt) {
    return null;
  }

  const matchedDag = resolveDagForMission(mission, dag);
  const classified = approvalError ? classifyApprovalFailure(approvalError) : null;
  const currentPlanHash = matchedDag?.planHash ?? null;

  const handleVerifyTrust = async () => {
    if (!workspaceRoot.trim() || isCheckingTrust || isApproving) return;
    setTrustCheckError(null);
    setIsCheckingTrust(true);
    try {
      await onCheckWorkspaceTrust(workspaceRoot.trim());
    } catch (err) {
      setTrustCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCheckingTrust(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setApprovalError(null);
    try {
      const payload = buildPlanApprovalPayload({
        workspaceRoot,
        executionScope,
        expectedPlanHash: currentPlanHash,
      });
      await onApprovePlan(mission.id, payload);
    } catch (err) {
      setApprovalError(err);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        marginTop: "0.9rem",
        background: "var(--bg-secondary)",
        border: "1px solid rgba(6, 182, 212, 0.35)",
        borderRadius: "8px",
        padding: "0.95rem",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "0.5rem",
          marginBottom: "0.6rem",
        }}
      >
        <strong style={{ color: "var(--accent-cyan)", fontSize: "0.92rem" }}>
          Controlled Plan Approval Gate
        </strong>
        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
          Approval requires both a server-approved workspace root and verification trust for all
          scopes.
        </span>
      </div>

      {trustCheckError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Workspace Trust Check Error:</strong> {trustCheckError}
        </div>
      )}

      {classified?.workspaceRootError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Approved Workspace Root Check Failed:</strong> {classified.workspaceRootError}
        </div>
      )}

      {classified?.verificationTrustError && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <strong>Verification Trust Check Failed:</strong> {classified.verificationTrustError}{" "}
          Grant trust in the Workspace Verification Trust Registry panel above before approving.
        </div>
      )}

      {classified?.planHashError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Plan Integrity Mismatch:</strong> {classified.planHashError}
        </div>
      )}

      {classified?.generalError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Approval Rejected:</strong> {classified.generalError}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
        <div>
          <label className="meta-label" style={{ display: "block" }}>
            Target Workspace Root
          </label>
          <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="text"
              placeholder="Canonical workspace path (must be approved & trusted)"
              value={workspaceRoot}
              onChange={(e) => {
                setTrustCheckError(null);
                onWorkspaceRootChange(e.target.value);
              }}
              className="input-field"
              style={{ flex: 1, minWidth: "250px", fontFamily: "monospace" }}
              required
            />
            <button
              type="button"
              className="btn"
              disabled={!workspaceRoot.trim() || isApproving || isCheckingTrust}
              onClick={() => void handleVerifyTrust()}
            >
              {isCheckingTrust ? "Checking..." : "Verify Trust Status"}
            </button>
            {trustStatus && trustStatus.workspacePath === workspaceRoot.trim() && (
              <span
                className={
                  trustStatus.trusted ? "status-badge connected" : "status-badge checking"
                }
                style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
              >
                {trustStatus.trusted ? "Trusted" : "Not Trusted"}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: "230px" }}>
            <label className="meta-label" style={{ display: "block" }}>
              Execution Scope
            </label>
            <select
              value={executionScope}
              onChange={(e) => setExecutionScope(e.target.value as ExecutionScope)}
              className="input-field"
              style={{ width: "100%" }}
            >
              {EXECUTION_SCOPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.value})
                </option>
              ))}
            </select>
            <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
              {EXECUTION_SCOPE_OPTIONS.find((o) => o.value === executionScope)?.description}
            </div>
          </div>

          <div style={{ flex: 1, minWidth: "230px" }}>
            <label className="meta-label" style={{ display: "block" }}>
              Expected Plan Hash (Sent as expectedPlanHash)
            </label>
            <div
              className="meta-item"
              style={{ fontFamily: "monospace", fontSize: "0.72rem", wordBreak: "break-all" }}
            >
              {currentPlanHash ?? "Load DAG to inspect current plan hash"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="submit"
            className="btn btn-success"
            disabled={isApproving || !workspaceRoot.trim() || !currentPlanHash}
          >
            {isApproving ? "Approving Plan..." : "Approve Mission Plan"}
          </button>
        </div>
      </div>
    </form>
  );
}
