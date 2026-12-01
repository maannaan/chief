import { useEffect, useState } from "react";
import type { Mission, MissionDagResponse, MissionReopenRequest } from "@chief/types";
import {
  buildReopenPayload,
  canCancelMission,
  canExecuteMission,
  canReopenMission,
  isMissionCancelled,
  isUncertainOutcome,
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
  isReopening: boolean;
  isReplanning: boolean;
  executeSuccessMessage: string | null;
  executeError: string | null;
  cancelSuccessMessage: string | null;
  cancelError: string | null;
  reopenSuccessMessage: string | null;
  reopenError: string | null;
  replanError: string | null;
  onExecute: (missionId: string) => Promise<void>;
  onCancel: (missionId: string) => Promise<void>;
  onReopen: (missionId: string, payload: MissionReopenRequest) => Promise<void>;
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
  isReopening,
  isReplanning,
  executeSuccessMessage,
  executeError,
  cancelSuccessMessage,
  cancelError,
  reopenSuccessMessage,
  reopenError,
  replanError,
  onExecute,
  onCancel,
  onReopen,
  onReplan,
}: MissionExecutePanelProps) {
  const [cancelConfirmVisible, setCancelConfirmVisible] = useState(false);
  const [reopenConfirmVisible, setReopenConfirmVisible] = useState(false);

  useEffect(() => {
    setCancelConfirmVisible(false);
    setReopenConfirmVisible(false);
  }, [mission.id, mission.status, mission.reopenCount]);

  const cancelled = isMissionCancelled(mission);
  const matchedDag = resolveDagForMission(mission, dag);
  const failedTasksCount = mission.tasks.filter((t) => t.status === "FAILED").length;
  const uncertainFailedCount = mission.tasks.filter(
    (t) => t.status === "FAILED" && isUncertainOutcome(t)
  ).length;
  const canExecute = canExecuteMission(mission, dag, {
    isExecuting,
    isCancelling,
    isReopening,
    hasPendingMicroApproval,
  });
  const canCancel = canCancelMission(mission, { isCancelling });
  const canReopen = canReopenMission(mission, {
    isReopening,
    isBusyWithOtherAction: isExecuting || isCancelling || isReplanning,
  });
  const showExecuteGate =
    Boolean(mission.approvedAt) &&
    !cancelled &&
    (mission.status === "PLANNING" || mission.status === "WAITING_APPROVAL");
  const needsFreshApprovalAfterReopen =
    mission.status === "PLANNING" && !mission.approvedAt && (mission.reopenCount ?? 0) > 0;
  const hasLifecycleHistory = Boolean(
    (mission.cancellationCount ?? 0) > 0 ||
      (mission.reopenCount ?? 0) > 0 ||
      mission.lastCancelledAt ||
      mission.reopenedAt
  );

  const hashMismatch = Boolean(
    mission.planHash && matchedDag?.planHash && matchedDag.planHash !== mission.planHash
  );

  const executeBlockedReason =
    failedTasksCount > 0
      ? `Execution blocked: ${failedTasksCount} failed task(s) remain unresolved${
          uncertainFailedCount > 0
            ? ` (including ${uncertainFailedCount} UNCERTAIN_OUTCOME requiring manual inspection)`
            : ""
        }. Retry or reconcile failed tasks before executing.`
      : hashMismatch
      ? "Plan Hash Mismatch: Live DAG hash does not match the approved plan hash. Execution is blocked."
      : hasPendingMicroApproval === true
      ? "Execution blocked while a micro-approval is pending."
      : hasPendingMicroApproval === undefined
      ? "Verifying pending micro-approval state before enabling execution..."
      : isReopening
      ? "Execution blocked while mission reopen is in progress."
      : null;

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

      {reopenSuccessMessage && (
        <div
          className="alert-box"
          style={{
            marginBottom: "0.65rem",
            backgroundColor: "rgba(16, 185, 129, 0.14)",
            border: "1px solid var(--accent-green)",
            color: "var(--accent-green)",
          }}
        >
          {reopenSuccessMessage}
        </div>
      )}

      {reopenError && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Reopen Error:</strong> {reopenError}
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

      {hasLifecycleHistory && (
        <div
          style={{
            marginBottom: "0.65rem",
            padding: "0.5rem 0.65rem",
            background: "var(--bg-primary)",
            border: "1px solid var(--border-color)",
            borderRadius: "6px",
            fontSize: "0.74rem",
            color: "var(--text-muted)",
            display: "flex",
            gap: "0.85rem",
            flexWrap: "wrap",
          }}
        >
          <span>
            <strong style={{ color: "var(--text-main)" }}>Lifecycle History</strong> (Current status:{" "}
            <code>{mission.status}</code>
            {cancelled ? ", currently cancelled" : ""}):
          </span>
          {(mission.cancellationCount ?? 0) > 0 && (
            <span>Cancellations: {mission.cancellationCount}</span>
          )}
          {mission.lastCancelledAt && (
            <span>Last cancelled: {new Date(mission.lastCancelledAt).toLocaleString()}</span>
          )}
          {(mission.reopenCount ?? 0) > 0 && <span>Reopens: {mission.reopenCount}</span>}
          {mission.reopenedAt && (
            <span>
              Last reopened: {new Date(mission.reopenedAt).toLocaleString()}
              {mission.reopenedBy ? ` by ${mission.reopenedBy}` : ""}
            </span>
          )}
        </div>
      )}

      {needsFreshApprovalAfterReopen && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <strong>Fresh Authorization Required After Reopen:</strong> Prior approval, execution
          scope, and workspace bindings were cleared. Complete workspace trust verification and plan
          approval above before executing.
        </div>
      )}

      {cancelled && (
        <div className="alert-box warn" style={{ marginBottom: "0.65rem" }}>
          <div>
            <strong>Mission Cancelled:</strong>{" "}
            {mission.failureReason ?? "Mission cancelled by operator."}
            {mission.cancelledAt ? ` (${new Date(mission.cancelledAt).toLocaleString()})` : ""}
          </div>
          <div style={{ marginTop: "0.55rem", display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
            {!reopenConfirmVisible && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canReopen}
                onClick={() => setReopenConfirmVisible(true)}
              >
                {isReopening ? "Reopening..." : "Reopen Mission"}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={isReplanning || isReopening}
              onClick={() => void onReplan(mission)}
            >
              {isReplanning ? "Re-planning..." : "Re-plan with same objective"}
            </button>
            <span style={{ fontSize: "0.74rem", color: "var(--text-muted)" }}>
              Reopen returns this mission to PLANNING and requires fresh approval; Re-plan creates a
              brand-new PLANNING mission.
            </span>
          </div>

          {reopenConfirmVisible && (
            <div
              style={{
                marginTop: "0.65rem",
                padding: "0.6rem 0.7rem",
                background: "var(--bg-primary)",
                border: "1px solid var(--accent-amber)",
                borderRadius: "6px",
              }}
            >
              <div style={{ marginBottom: "0.45rem", fontSize: "0.76rem" }}>
                <strong>Confirm Reopen Mission:</strong> Reopening starts a new{" "}
                <code>PLANNING</code> cycle and invalidates prior plan approval, execution scope,
                and workspace bindings—fresh workspace trust and approval will be required before
                execution.
              </div>
              <div style={{ marginBottom: "0.55rem", fontSize: "0.74rem", color: "var(--accent-amber)" }}>
                <strong>Warning:</strong> Any <code>UNCERTAIN_OUTCOME</code> tasks are not made safe
                or reset by reopening and still require manual workspace inspection and explicit
                retry acknowledgment.
              </div>
              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!canReopen}
                  onClick={() => void onReopen(mission.id, buildReopenPayload(true))}
                >
                  {isReopening ? "Reopening..." : "Confirm Reopen Mission"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={isReopening}
                  onClick={() => setReopenConfirmVisible(false)}
                >
                  Keep Cancelled
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {!cancelled && mission.status === "FAILED" && mission.failureReason && (
        <div className="alert-box error" style={{ marginBottom: "0.65rem" }}>
          <strong>Mission Failed:</strong> {mission.failureReason}
        </div>
      )}

      {showExecuteGate && (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", marginBottom: canCancel ? "0.65rem" : 0 }}>
          {executeBlockedReason && (
            <div
              id={`execute-blocked-reason-${mission.id}`}
              className={failedTasksCount > 0 || hashMismatch ? "alert-box error" : undefined}
              style={
                failedTasksCount > 0 || hashMismatch
                  ? undefined
                  : { fontSize: "0.76rem", color: "var(--text-muted)" }
              }
            >
              {executeBlockedReason}
            </div>
          )}
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-success"
              disabled={!canExecute}
              aria-describedby={
                executeBlockedReason ? `execute-blocked-reason-${mission.id}` : undefined
              }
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

