import { useEffect, useState } from "react";
import type { ApprovalRequest, Mission } from "@chief/types";
import {
  canApproveMicroApproval,
  canRejectMicroApproval,
  formatApprovalPayloadPreview,
  getMicroApprovalLifecycleStatus,
  hasValidApprovalPayload,
} from "../state/missionControl";
import type { PendingMicroApprovalNotice } from "../state/session";

export interface MicroApprovalDrawerProps {
  isOpen: boolean;
  mission: Mission;
  activeNotice: PendingMicroApprovalNotice | null;
  approvalRecord: ApprovalRequest | null;
  approvalsLoaded: boolean;
  pendingNoticesForMission: PendingMicroApprovalNotice[];
  respondingApprovalId: string | null;
  decisionSuccess: string | null;
  decisionError: string | null;
  onSelectApproval: (approvalId: string) => void;
  onClose: () => void;
  onRefreshApprovals: () => Promise<void>;
  onRespond: (
    approval: ApprovalRequest,
    decision: "APPROVED" | "REJECTED",
    fullPayloadReviewed: boolean
  ) => Promise<void>;
}

export function MicroApprovalDrawer({
  isOpen,
  mission,
  activeNotice,
  approvalRecord,
  approvalsLoaded,
  pendingNoticesForMission,
  respondingApprovalId,
  decisionSuccess,
  decisionError,
  onSelectApproval,
  onClose,
  onRefreshApprovals,
  onRespond,
}: MicroApprovalDrawerProps) {
  const [expandedPayload, setExpandedPayload] = useState(false);
  const [fullPayloadReviewed, setFullPayloadReviewed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeApprovalId = approvalRecord?.id ?? activeNotice?.approvalId ?? null;

  useEffect(() => {
    setExpandedPayload(false);
    setFullPayloadReviewed(false);
  }, [mission.id, activeApprovalId]);

  useEffect(() => {
    if (!isOpen) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isOpen, activeApprovalId]);

  if (!isOpen) {
    return null;
  }

  // Mission-scoped guard: never render an approval belonging to another mission
  if (activeNotice && activeNotice.missionId && activeNotice.missionId !== mission.id) {
    return null;
  }

  const lifecycle = getMicroApprovalLifecycleStatus(approvalRecord, nowMs);
  const isSubmitting = Boolean(respondingApprovalId && respondingApprovalId === activeApprovalId);
  const taskId = approvalRecord?.taskId ?? activeNotice?.taskId ?? "";
  const runtimeTask = mission.tasks.find((t) => t.id === taskId);
  const payloadAvailable = hasValidApprovalPayload(approvalRecord);
  const payloadInfo = payloadAvailable && approvalRecord
    ? formatApprovalPayloadPreview(approvalRecord.payload)
    : null;

  const approveEnabled = canApproveMicroApproval({
    approval: approvalRecord,
    fullPayloadReviewed,
    isSubmitting,
    nowMs,
  });
  const rejectEnabled = canRejectMicroApproval({
    approval: approvalRecord,
    isSubmitting,
    nowMs,
  });

  const expiresInSeconds =
    approvalRecord && Number.isFinite(new Date(approvalRecord.expiresAt).getTime())
      ? Math.max(0, Math.floor((new Date(approvalRecord.expiresAt).getTime() - nowMs) / 1000))
      : null;

  return (
    <div
      style={{
        marginTop: "0.9rem",
        background: "var(--bg-secondary)",
        border: "1px solid var(--accent-amber)",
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
          marginBottom: "0.75rem",
        }}
      >
        <div>
          <strong style={{ color: "var(--accent-amber)", fontSize: "0.94rem" }}>
            Micro-Approval Decision Drawer
          </strong>
          <span
            className="status-badge checking"
            style={{ marginLeft: "0.6rem", fontSize: "0.7rem", padding: "0.15rem 0.45rem" }}
          >
            {lifecycle.toUpperCase()}
          </span>
        </div>
        <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn"
            style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
            disabled={isSubmitting}
            onClick={() => void onRefreshApprovals()}
          >
            Refresh
          </button>
          <button
            type="button"
            className="btn"
            style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>

      {pendingNoticesForMission.length > 1 && (
        <div
          style={{
            display: "flex",
            gap: "0.4rem",
            flexWrap: "wrap",
            marginBottom: "0.75rem",
          }}
        >
          {pendingNoticesForMission.map((n) => (
            <button
              key={n.approvalId}
              type="button"
              className="btn"
              style={{
                fontSize: "0.72rem",
                padding: "0.2rem 0.5rem",
                borderColor:
                  n.approvalId === activeApprovalId ? "var(--accent-amber)" : "var(--border-color)",
              }}
              onClick={() => onSelectApproval(n.approvalId)}
            >
              {n.actionType} ({n.riskLevel}) · {n.approvalId.slice(0, 12)}…
            </button>
          ))}
        </div>
      )}

      {decisionSuccess && (
        <div
          className="alert-box"
          style={{
            marginBottom: "0.75rem",
            backgroundColor: "rgba(16, 185, 129, 0.14)",
            border: "1px solid var(--accent-green)",
            color: "var(--accent-green)",
          }}
        >
          {decisionSuccess}
        </div>
      )}

      {decisionError && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          <strong>Approval Decision Error:</strong> {decisionError}
        </div>
      )}

      {!approvalRecord ? (
        <div className="alert-box warn">
          {!approvalsLoaded
            ? "Loading authoritative approval record from server... Approve remains disabled until full payload is loaded."
            : "This approval request is no longer pending on the server (expired, already resolved, or unavailable)."}
        </div>
      ) : (
        <>
          {lifecycle === "expired" && (
            <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
              <strong>Approval Expired:</strong> This request expired at{" "}
              {new Date(approvalRecord.expiresAt).toLocaleString()} and can no longer be approved or
              rejected.
            </div>
          )}

          {lifecycle === "resolved" && (
            <div className="alert-box warn" style={{ marginBottom: "0.75rem" }}>
              <strong>Already Resolved:</strong> Status is <code>{approvalRecord.status}</code>.
            </div>
          )}

          <div className="meta-grid" style={{ marginTop: 0, marginBottom: "0.75rem" }}>
            <div className="meta-item">
              <div className="meta-label">Task</div>
              <div className="meta-value" style={{ fontSize: "0.78rem" }}>
                {runtimeTask ? `${runtimeTask.title} (${runtimeTask.id})` : approvalRecord.taskId}
              </div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Action Type &amp; Risk</div>
              <div className="meta-value" style={{ fontSize: "0.78rem" }}>
                {approvalRecord.actionType} · {approvalRecord.riskLevel}
              </div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Workspace Root</div>
              <div className="meta-value" style={{ fontSize: "0.76rem", wordBreak: "break-all" }}>
                {approvalRecord.workspaceRoot}
              </div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Expiry</div>
              <div className="meta-value" style={{ fontSize: "0.78rem" }}>
                {new Date(approvalRecord.expiresAt).toLocaleTimeString()}
                {expiresInSeconds !== null && lifecycle === "pending"
                  ? ` (${expiresInSeconds}s remaining)`
                  : ""}
              </div>
            </div>
          </div>

          <div style={{ marginBottom: "0.75rem", fontSize: "0.82rem" }}>
            <strong>Description:</strong> {approvalRecord.description}
          </div>

          <div style={{ marginBottom: "0.75rem" }}>
            <div className="meta-label" style={{ marginBottom: "0.25rem" }}>
              Canonical Payload Hash (SHA-256)
            </div>
            <code
              style={{
                display: "block",
                padding: "0.45rem 0.6rem",
                background: "var(--bg-primary)",
                border: "1px solid var(--border-color)",
                borderRadius: "6px",
                fontSize: "0.74rem",
                wordBreak: "break-all",
                userSelect: "all",
              }}
            >
              {approvalRecord.payloadHash}
            </code>
          </div>

          <div style={{ marginBottom: "0.75rem" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "0.25rem",
              }}
            >
              <span className="meta-label">Action Payload</span>
              {payloadInfo?.isTruncated && (
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: "0.72rem", padding: "0.15rem 0.5rem" }}
                  onClick={() => setExpandedPayload((prev) => !prev)}
                >
                  {expandedPayload ? "Show Preview" : "Expand Full Payload"}
                </button>
              )}
            </div>

            {!payloadAvailable || !payloadInfo ? (
              <div className="alert-box error">
                Full payload could not be loaded. Approve is disabled (fail-closed).
              </div>
            ) : (
              <pre
                style={{
                  background: "var(--bg-primary)",
                  border: "1px solid var(--border-color)",
                  borderRadius: "6px",
                  padding: "0.6rem",
                  fontSize: "0.74rem",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  maxHeight: expandedPayload ? "320px" : "150px",
                  overflowY: "auto",
                  userSelect: "all",
                }}
              >
                {expandedPayload || !payloadInfo.isTruncated
                  ? approvalRecord.payload
                  : `${payloadInfo.preview}\n... [truncated — click "Expand Full Payload" to review all ${approvalRecord.payload.length} characters]`}
              </pre>
            )}
          </div>

          <label
            style={{
              display: "flex",
              gap: "0.5rem",
              alignItems: "flex-start",
              fontSize: "0.8rem",
              marginBottom: "0.8rem",
              cursor: payloadAvailable && lifecycle === "pending" ? "pointer" : "not-allowed",
            }}
          >
            <input
              type="checkbox"
              checked={fullPayloadReviewed}
              disabled={!payloadAvailable || lifecycle !== "pending" || isSubmitting}
              onChange={(e) => setFullPayloadReviewed(e.target.checked)}
            />
            <span>
              I reviewed the full payload and verify this exact action should execute in{" "}
              <code>{approvalRecord.workspaceRoot}</code>.
            </span>
          </label>

          <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-danger"
              disabled={!rejectEnabled}
              onClick={() => void onRespond(approvalRecord, "REJECTED", fullPayloadReviewed)}
            >
              {isSubmitting ? "Submitting..." : "Reject"}
            </button>
            <button
              type="button"
              className="btn btn-success"
              disabled={!approveEnabled}
              onClick={() => void onRespond(approvalRecord, "APPROVED", fullPayloadReviewed)}
            >
              {isSubmitting ? "Submitting..." : "Approve"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

