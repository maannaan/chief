import { useEffect, useState } from "react";
import type { Mission, PlannedTask, Task, TaskRetryRequest } from "@chief/types";
import {
  buildRetryPayload,
  getTaskRetryAvailability,
  parseTaskFailureInfo,
  parseUncertainOutcome,
} from "../state/missionControl";

export interface TaskRowProps {
  plannedTask: PlannedTask;
  runtimeTask?: Task;
  mission: Mission;
  isRetrying: boolean;
  isBusyWithOtherAction: boolean;
  onRetryTask?: (task: Task, payload: TaskRetryRequest) => Promise<void>;
}

function getTaskStatusBadgeClass(status: string): string {
  switch (status) {
    case "DONE":
      return "status-badge connected";
    case "FAILED":
      return "status-badge disconnected";
    default:
      return "status-badge checking";
  }
}

export function TaskRow({
  plannedTask,
  runtimeTask,
  mission,
  isRetrying,
  isBusyWithOtherAction,
  onRetryTask,
}: TaskRowProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [ackInspected, setAckInspected] = useState(false);
  const [ackMayHaveExecuted, setAckMayHaveExecuted] = useState(false);
  const [ackTaskSideEffect, setAckTaskSideEffect] = useState(false);
  const [showOutput, setShowOutput] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setConfirmOpen(false);
    setAckInspected(false);
    setAckMayHaveExecuted(false);
    setAckTaskSideEffect(false);
    setShowOutput(false);
    setLocalError(null);
  }, [mission.id, plannedTask.id, runtimeTask?.status]);

  const status = runtimeTask?.status ?? "PENDING";
  const failureInfo = runtimeTask ? parseTaskFailureInfo(runtimeTask) : null;
  const uncertain = runtimeTask ? parseUncertainOutcome(runtimeTask) : null;
  const retryAvailability = runtimeTask ? getTaskRetryAvailability(runtimeTask, mission) : null;
  const retryAllowed = Boolean(runtimeTask && onRetryTask && retryAvailability?.allowed);
  const disabled = isRetrying || isBusyWithOtherAction;
  const uncertainAckComplete = ackInspected && ackMayHaveExecuted && ackTaskSideEffect;

  const cancelledCategoryLabel =
    failureInfo?.kind === "cancelled"
      ? failureInfo.code === "CANCELLED_NOT_STARTED"
        ? "Cancelled (Never Started)"
        : failureInfo.code === "CANCELLED_READ_ONLY"
        ? "Cancelled (Read-Only Tool Interrupted)"
        : "Cancelled While Awaiting Approval"
      : null;

  const handleConfirmRetry = async () => {
    if (!runtimeTask || !onRetryTask || disabled) return;
    setLocalError(null);
    try {
      if (uncertain && !uncertainAckComplete) {
        setLocalError("All three manual inspection acknowledgments are required.");
        return;
      }
      const payload = buildRetryPayload(runtimeTask, {
        confirmed: true,
        acknowledgedTaskId: uncertain ? runtimeTask.id : undefined,
        acknowledgedUncertainSideEffects: uncertain ? uncertainAckComplete : undefined,
      });
      await onRetryTask(runtimeTask, payload);
      setConfirmOpen(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="dag-node-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "0.35rem",
        }}
      >
        <span
          style={{
            fontSize: "0.72rem",
            fontWeight: 700,
            color: "var(--accent-cyan)",
          }}
        >
          [{plannedTask.agentRole.toUpperCase()}]
        </span>
        <span
          className={getTaskStatusBadgeClass(status)}
          style={{ fontSize: "0.68rem", padding: "0.1rem 0.4rem" }}
        >
          {status}
        </span>
      </div>

      <div style={{ fontWeight: 600, fontSize: "0.83rem", marginTop: "0.25rem" }}>
        {plannedTask.title}
      </div>
      <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.2rem" }}>
        {plannedTask.description}
      </div>

      {plannedTask.dependencies.length > 0 && (
        <div
          style={{
            fontSize: "0.7rem",
            color: "var(--accent-amber)",
            marginTop: "0.3rem",
            fontFamily: "monospace",
          }}
        >
          Depends on: {plannedTask.dependencies.join(", ")}
        </div>
      )}

      {plannedTask.expectedOutput && (
        <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
          Target: {plannedTask.expectedOutput}
        </div>
      )}

      {runtimeTask &&
        retryAvailability &&
        (retryAvailability.retryCount > 0 || status === "FAILED") && (
          <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
            Retries: {retryAvailability.retryCount} / {retryAvailability.maxRetries} (
            {retryAvailability.remainingRetries} remaining)
          </div>
        )}

      {runtimeTask?.currentTool && (status === "IN_PROGRESS" || status === "WAITING_APPROVAL") && (
        <div
          style={{
            fontSize: "0.7rem",
            color: "var(--accent-cyan)",
            marginTop: "0.25rem",
            fontFamily: "monospace",
          }}
        >
          Active tool: {runtimeTask.currentTool}
        </div>
      )}

      {status === "DONE" && runtimeTask?.outputSummary && (
        <div style={{ marginTop: "0.35rem" }}>
          <button
            type="button"
            className="btn"
            style={{ fontSize: "0.68rem", padding: "0.15rem 0.45rem" }}
            onClick={() => setShowOutput((prev) => !prev)}
          >
            {showOutput ? "Hide Output" : "Show Output"}
          </button>
          {showOutput && (
            <pre
              style={{
                marginTop: "0.3rem",
                padding: "0.45rem",
                background: "var(--bg-primary)",
                border: "1px solid var(--border-color)",
                borderRadius: "4px",
                fontSize: "0.68rem",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: "140px",
                overflowY: "auto",
              }}
            >
              {runtimeTask.outputSummary}
            </pre>
          )}
        </div>
      )}

      {status === "FAILED" && uncertain && (
        <div
          className="alert-box warn"
          style={{ marginTop: "0.45rem", padding: "0.5rem 0.6rem", fontSize: "0.73rem" }}
        >
          <div>
            <strong>UNCERTAIN_OUTCOME — Manual Workspace Inspection Required</strong>
          </div>
          <div style={{ marginTop: "0.2rem" }}>{uncertain.reason}</div>
          <div style={{ marginTop: "0.2rem", fontFamily: "monospace", fontSize: "0.69rem" }}>
            Code: UNCERTAIN_OUTCOME · Side effect: {uncertain.sideEffectType}
            {uncertain.toolName ? ` · Tool: ${uncertain.toolName}` : ""}
            {uncertain.interruptedAt ? ` · Interrupted: ${uncertain.interruptedAt}` : ""}
          </div>
          <div style={{ marginTop: "0.2rem" }}>
            The previous attempt may have already modified the workspace and was not rolled back.
          </div>
        </div>
      )}

      {status === "FAILED" && failureInfo?.kind === "dependency_blocked" && (
        <div
          style={{
            marginTop: "0.45rem",
            padding: "0.5rem 0.6rem",
            fontSize: "0.73rem",
            background: "var(--bg-primary)",
            border: "1px solid var(--border-color)",
            borderRadius: "6px",
          }}
        >
          <div>
            <strong>Blocked by Failed Prerequisite</strong> (<code>{failureInfo.failedDepId}</code>)
          </div>
          <div style={{ marginTop: "0.2rem", color: "var(--text-muted)" }}>
            {failureInfo.reason}
          </div>
          <div style={{ marginTop: "0.2rem", fontFamily: "monospace", fontSize: "0.69rem", color: "var(--text-muted)" }}>
            Code: {failureInfo.code} · Side effects: none (task did not start)
          </div>
        </div>
      )}

      {status === "FAILED" && failureInfo?.kind === "cancelled" && cancelledCategoryLabel && (
        <div
          style={{
            marginTop: "0.45rem",
            padding: "0.5rem 0.6rem",
            fontSize: "0.73rem",
            background: "var(--bg-primary)",
            border: "1px solid var(--border-color)",
            borderRadius: "6px",
          }}
        >
          <div>
            <strong>{cancelledCategoryLabel}</strong>
          </div>
          <div style={{ marginTop: "0.2rem", color: "var(--text-muted)" }}>
            {failureInfo.reason}
          </div>
          <div style={{ marginTop: "0.2rem", fontFamily: "monospace", fontSize: "0.69rem", color: "var(--text-muted)" }}>
            Code: {failureInfo.code} · Side effects: none
            {failureInfo.toolName ? ` · Tool: ${failureInfo.toolName}` : ""}
            {failureInfo.previousTaskStatus ? ` · Previous: ${failureInfo.previousTaskStatus}` : ""}
            {failureInfo.abortedAt ? ` · Aborted: ${failureInfo.abortedAt}` : ""}
          </div>
        </div>
      )}

      {status === "FAILED" && failureInfo?.kind === "error" && (
        <div
          className="alert-box error"
          style={{ marginTop: "0.45rem", padding: "0.45rem 0.55rem", fontSize: "0.73rem" }}
        >
          <div>
            <strong>Task Failed</strong>
          </div>
          <div style={{ marginTop: "0.15rem" }}>{failureInfo.reason}</div>
        </div>
      )}

      {localError && (
        <div
          className="alert-box error"
          style={{ marginTop: "0.45rem", padding: "0.4rem 0.55rem", fontSize: "0.72rem" }}
        >
          {localError}
        </div>
      )}

      {status === "FAILED" && !retryAllowed && retryAvailability?.reason && (
        <div
          style={{
            marginTop: "0.4rem",
            fontSize: "0.71rem",
            color: "var(--text-muted)",
          }}
        >
          Retry unavailable: {retryAvailability.reason}
        </div>
      )}

      {retryAllowed && runtimeTask && (
        <div style={{ marginTop: "0.5rem" }}>
          {!confirmOpen ? (
            <button
              type="button"
              className="btn"
              style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
              disabled={disabled}
              onClick={() => {
                setLocalError(null);
                setConfirmOpen(true);
              }}
            >
              {isRetrying
                ? "Retrying..."
                : uncertain
                ? "Review & Retry Uncertain Task"
                : "Retry Task"}
            </button>
          ) : uncertain ? (
            <div
              style={{
                background: "var(--bg-primary)",
                border: "1px solid var(--accent-amber)",
                borderRadius: "6px",
                padding: "0.55rem",
                display: "flex",
                flexDirection: "column",
                gap: "0.35rem",
                fontSize: "0.72rem",
              }}
            >
              <strong>Explicit UNCERTAIN_OUTCOME Acknowledgments:</strong>
              <label style={{ display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  checked={ackInspected}
                  disabled={disabled}
                  onChange={(e) => setAckInspected(e.target.checked)}
                />
                <span>I have manually inspected the workspace and verified its current state.</span>
              </label>
              <label style={{ display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  checked={ackMayHaveExecuted}
                  disabled={disabled}
                  onChange={(e) => setAckMayHaveExecuted(e.target.checked)}
                />
                <span>
                  I understand the original action ({uncertain.sideEffectType}) may have already
                  taken effect.
                </span>
              </label>
              <label style={{ display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  checked={ackTaskSideEffect}
                  disabled={disabled}
                  onChange={(e) => setAckTaskSideEffect(e.target.checked)}
                />
                <span>
                  I explicitly acknowledge uncertain side effects for task{" "}
                  <code>{runtimeTask.id}</code>. Retry will not auto-execute; I will use Execute Plan
                  separately.
                </span>
              </label>
              <div style={{ display: "flex", gap: "0.4rem", marginTop: "0.2rem", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
                  disabled={disabled || !uncertainAckComplete}
                  onClick={() => void handleConfirmRetry()}
                >
                  {isRetrying ? "Retrying..." : "Confirm Uncertain Retry"}
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
                  disabled={disabled}
                  onClick={() => setConfirmOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", gap: "0.4rem", alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
                disabled={disabled}
                onClick={() => void handleConfirmRetry()}
              >
                {isRetrying ? "Retrying..." : "Confirm Retry"}
              </button>
              <button
                type="button"
                className="btn"
                style={{ fontSize: "0.72rem", padding: "0.2rem 0.55rem" }}
                disabled={disabled}
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

