import { useEffect, useState } from "react";
import type { Mission, MissionDagResponse } from "@chief/types";
import {
  canCancelMission,
  canExecuteMission,
  isMissionCancelled,
  resolveDagForMission,
} from "../state/missionControl";
import type { PendingMicroApprovalNotice } from "../state/session";

export interface MissionExecutePanelProps {
  mission: Mission;
  dag: MissionDagResponse | null;
  hasPendingMicroApproval: boolean | undefined;
  pendingApprovalNotices: PendingMicroApprovalNotice[];
  unassignedApprovalNotices: PendingMicroApprovalNotice[];
  otherMissionNoticeCount: number;
  onOpenMicroApprovalDrawer?: (approvalId: string) => void;
  isExecuting: boolean;
  isCancelling: boolean;
  isReplanning: boolean;
  executeSuccessMessage: string | null;
  executeError: string | null;
  cancelSuccessMessage: string | null;
  cancelError: string | null;
  replanError: string | null;
  onExecute: (missionId: string) => Promise<void>;
  onCancel: (missionId: string) => Promise<void>;
  onReplan: (mission: Mission) => Promise<void>;
}

export function MissionExecutePanel({
  mission,
  dag,
  hasPendingMicroApproval,
  pendingApprovalNotices,
  unassignedApprovalNotices,
  otherMissionNoticeCount,
  onOpenMicroApprovalDrawer,
  isExecuting,
  isCancelling,
  isReplanning,
  executeSuccessMessage,
  executeError,
  cancelSuccessMessage,
  cancelError,
  replanError,
  onExecute,
  onCancel,
  onReplan,
}: MissionExecutePanelProps) {
  const [cancelConfirmVisible, setCancelConfirmVisible] = useState(false);

  useEffect(() => {
    setCancelConfirmVisible(false);
  }, [mission.id]);

  const cancelled = isMissionCancelled(mission);
  const matchedDag = resolveDagForMission(mission, dag);
  const canExecute = canExecuteMission(mission, dag, {
    isExecuting,
    isCancelling,
    hasPendingMicroApproval,
  });
  const canCancel = canCancelMission(mission, { isCancelling });
  const showExecuteGate =
    Boolean(mission.approvedAt) &&
    !cancelled &&
    (mission.status === "PLANNING" || mission.status === "WAITING_APPROVAL");

  const hashMismatch = Boolean(
    mission.planHash && matchedDag?.planHash && matchedDag.planHash !== mission.planHash
  );

  return (
    <div
      style={{
        marginTop: "0.9rem",
        background: "var(--bg-secondary)",
        border: "1px solid var(--border-color)",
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
          marginBottom: "0.65rem",
        }}
      >
        <strong style={{ color: "var(--accent-cyan)", fontSize: "0.92rem" }}>
          Controlled Execution &amp; Cancellation
        </strong>
        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
          Execution requires valid server approval, matching plan hash, and no pending micro-approval.
        </span>
      </div>

      {executeSuccessMessage && (
        <div
          className="alert-box"
          style={{
            marginBottom: "0.65rem",
            backgroundColor: "rgba(16, 185, 129, 0.14)",
            border: "1px solid var(--accent-green)",
            color: "var(--accent-green)",
          }}
        >
          {executeSuccessMessage}
        </div>
      )}

      {executeError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Execution Failed:</strong> {executeError}
        </div>
      )}

      {cancelSuccessMessage && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          {cancelSuccessMessage}
        </div>
      )}

      {cancelError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Cancellation Error:</strong> {cancelError}
        </div>
      )}

      {replanError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Re-plan Error:</strong> {replanError}
        </div>
      )}

      {pendingApprovalNotices.length > 0 && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <div>
            <strong>Pending Micro-Approval ({pendingApprovalNotices.length}):</strong>{" "}
            {pendingApprovalNotices.map((n) => `${n.actionType} (${n.riskLevel})`).join(", ")}.{" "}
            Execution is paused until resolved.
          </div>
          {onOpenMicroApprovalDrawer && (
            <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", marginTop: "0.45rem" }}>
              {pendingApprovalNotices.map((n) => (
                <button
                  key={n.approvalId}
                  type="button"
                  className="btn btn-primary"
                  style={{ fontSize: "0.74rem", padding: "0.2rem 0.55rem" }}
                  onClick={() => onOpenMicroApprovalDrawer(n.approvalId)}
                >
                  Review &amp; Decide ({n.actionType})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {unassignedApprovalNotices.length > 0 && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <strong>Pending Micro-Approval (Mission Syncing — {unassignedApprovalNotices.length}):</strong>{" "}
          {unassignedApprovalNotices.map((n) => `${n.actionType} (${n.riskLevel})`).join(", ")}.{" "}
          Execution remains blocked until mission ownership and approval status are reconciled.
        </div>
      )}

      {otherMissionNoticeCount > 0 && (
        <div
          style={{
            fontSize: "0.75rem",
            color: "var(--accent-amber)",
            marginBottom: "0.65rem",
          }}
        >
          Note: {otherMissionNoticeCount} pending micro-approval notice(s) exist on other mission(s).
        </div>
      )}

      {mission.status === "COMPLETED" && (
        <div
          className="alert-box"
          style={{
            marginBottom: "0.65rem",
            backgroundColor: "rgba(16, 185, 129, 0.12)",
            border: "1px solid var(--accent-green)",
            color: "var(--accent-green)",
          }}
        >
          <strong>Mission Completed:</strong> All planned tasks verified DONE.
        </div>
      )}

      {cancelled && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <div>
            <strong>Mission Cancelled (Terminal):</strong>{" "}
            {mission.failureReason ?? "Mission cancelled by operator."}
            {mission.cancelledAt ? ` (${new Date(mission.cancelledAt).toLocaleString()})` : ""}
          </div>
          <div style={{ marginTop: "0.55rem", display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={isReplanning}
              onClick={() => void onReplan(mission)}
            >
              {isReplanning ? "Re-planning..." : "Re-plan with same objective"}
            </button>
            <span style={{ fontSize: "0.74rem", color: "var(--text-muted)" }}>
              Creates a new PLANNING mission without carrying over prior approval, plan hash, or workspace trust.
            </span>
          </div>
        </div>
      )}

      {!cancelled && mission.status === "FAILED" && mission.failureReason && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Mission Failed:</strong> {mission.failureReason}
        </div>
      )}

      {showExecuteGate && (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", marginBottom: canCancel ? "0.65rem" : 0 }}>
          {hashMismatch && (
            <div className="alert-box error">
              <strong>Plan Hash Mismatch:</strong> Live DAG hash does not match the approved plan hash. Execution is blocked.
            </div>
          )}
          {hasPendingMicroApproval !== false && !hashMismatch && (
            <div style={{ fontSize: "0.76rem", color: "var(--text-muted)" }}>
              {hasPendingMicroApproval === true
                ? "Execution blocked while a micro-approval is pending."
                : "Verifying pending micro-approval state before enabling execution..."}
            </div>
          )}
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-success"
              disabled={!canExecute}
              onClick={() => void onExecute(mission.id)}
            >
              {isExecuting
                ? "Executing..."
                : mission.status === "WAITING_APPROVAL"
                ? "Resume Mission Execution"
                : "Execute Plan"}
            </button>
          </div>
        </div>
      )}

      {canCancel && (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
          {!cancelConfirmVisible ? (
            <div>
              <button
                type="button"
                className="btn btn-danger"
                disabled={isCancelling}
                onClick={() => setCancelConfirmVisible(true)}
              >
                Cancel Mission
              </button>
            </div>
          ) : (
            <div className="alert-box warn">
              <div style={{ marginBottom: "0.5rem" }}>
                <strong>Confirm Irreversible Cancellation:</strong> Cancelling stops the execution loop and marks this mission terminally FAILED. Any in-flight mutating tool may leave an <code>UNCERTAIN_OUTCOME</code> requiring manual workspace inspection.
              </div>
              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={isCancelling}
                  onClick={() => void onCancel(mission.id)}
                >
                  {isCancelling ? "Cancelling..." : "Confirm Cancel Mission"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={isCancelling}
                  onClick={() => setCancelConfirmVisible(false)}
                >
                  Keep Running
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

