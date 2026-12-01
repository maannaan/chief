import { useEffect, useState } from "react";
import type { AuditLogEntry, Mission } from "@chief/types";
import {
  extractAuditActor,
  filterAuditLogsForMission,
  formatAuditTextPreview,
  getAuditDecisionLabel,
  getAuditOperationLabel,
  sanitizeAuditMetadataText,
} from "../state/missionControl";

export interface AuditDrawerProps {
  mission: Mission;
  isOpen: boolean;
  logs: AuditLogEntry[];
  isLoading: boolean;
  error: string | null;
  isUnauthorized: boolean;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

function getAuditStatusClass(status: AuditLogEntry["status"]): string {
  switch (status) {
    case "SUCCESS":
      return "status-badge connected";
    case "FAILED":
    case "BLOCKED":
    case "TIMEOUT":
      return "status-badge disconnected";
  }
}

export function AuditDrawer({
  mission,
  isOpen,
  logs,
  isLoading,
  error,
  isUnauthorized,
  onRefresh,
  onClose,
}: AuditDrawerProps) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedIds({});
  }, [mission.id]);

  if (!isOpen) {
    return null;
  }

  const missionLogs = filterAuditLogsForMission(logs, mission.id);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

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
        <div>
          <strong style={{ color: "var(--accent-cyan)", fontSize: "0.92rem" }}>
            Mission Audit Log (Read-Only)
          </strong>
          <span style={{ marginLeft: "0.55rem", fontSize: "0.74rem", color: "var(--text-muted)" }}>
            {missionLogs.length} event(s) for {mission.id}
          </span>
        </div>
        <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn"
            style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
            disabled={isLoading}
            onClick={() => void onRefresh()}
          >
            {isLoading ? "Refreshing..." : "Refresh"}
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

      <p style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginBottom: "0.75rem" }}>
        Ordered newest first (<code>startedAt DESC</code>). Server returns an unpaginated snapshot;
        large fields are server-bounded and credential-redacted.
      </p>

      {isUnauthorized ? (
        <div className="alert-box error">
          <strong>Not Authorized:</strong> {error ?? "You are not authorized to view audit logs."}
        </div>
      ) : error ? (
        <div className="alert-box error" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          <span>
            <strong>Audit Load Error:</strong> {error}
          </span>
          <button
            type="button"
            className="btn"
            style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
            onClick={() => void onRefresh()}
          >
            Retry
          </button>
        </div>
      ) : isLoading && missionLogs.length === 0 ? (
        <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontStyle: "italic" }}>
          Loading mission audit events...
        </p>
      ) : missionLogs.length === 0 ? (
        <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontStyle: "italic" }}>
          No audit events recorded for this mission yet.
        </p>
      ) : (
        <div
          style={{
            maxHeight: "360px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "0.55rem",
            paddingRight: "0.2rem",
          }}
        >
          {missionLogs.map((entry) => {
            const actor = extractAuditActor(entry);
            const operationLabel = getAuditOperationLabel(entry.operation);
            const decisionDisplay = getAuditDecisionLabel(entry.approvalDecision);
            const safeTarget = sanitizeAuditMetadataText(entry.targetPathOrCommand);
            const safeSummary = sanitizeAuditMetadataText(entry.outputSummary);
            const safeBlock = sanitizeAuditMetadataText(entry.blockReason);
            const summaryPreview = safeSummary ? formatAuditTextPreview(safeSummary) : null;
            const isExpanded = Boolean(expandedIds[entry.id]);

            return (
              <div
                key={entry.id}
                style={{
                  background: "var(--bg-primary)",
                  border: "1px solid var(--border-color)",
                  borderRadius: "6px",
                  padding: "0.65rem 0.75rem",
                  fontSize: "0.77rem",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "0.4rem",
                    marginBottom: "0.35rem",
                  }}
                >
                  <div style={{ display: "flex", gap: "0.45rem", alignItems: "center", flexWrap: "wrap" }}>
                    <strong style={{ color: "var(--text-main)" }}>{operationLabel}</strong>
                    {operationLabel !== entry.operation && (
                      <code style={{ fontSize: "0.68rem", color: "var(--text-muted)" }}>
                        {entry.operation}
                      </code>
                    )}
                    <span
                      className={getAuditStatusClass(entry.status)}
                      style={{ fontSize: "0.66rem", padding: "0.1rem 0.4rem" }}
                    >
                      {entry.status}
                    </span>
                  </div>
                  <span style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                    {new Date(entry.startedAt).toLocaleString()} · {entry.durationMs}ms
                  </span>
                </div>

                <div
                  style={{
                    display: "flex",
                    gap: "0.85rem",
                    flexWrap: "wrap",
                    alignItems: "center",
                    fontSize: "0.72rem",
                    color: "var(--text-muted)",
                    marginBottom: "0.3rem",
                  }}
                >
                  <span>Actor: {actor ?? `Unavailable (role: ${entry.agentRole})`}</span>
                  <span>Tool: {entry.toolName}</span>
                  <span>
                    Decision:{" "}
                    <span
                      className={
                        decisionDisplay.isHumanApproval
                          ? "status-badge connected"
                          : entry.approvalDecision === "REJECTED" ||
                            entry.approvalDecision === "BLOCKED_POLICY"
                          ? "status-badge disconnected"
                          : "status-badge checking"
                      }
                      style={{ fontSize: "0.65rem", padding: "0.08rem 0.4rem" }}
                    >
                      {decisionDisplay.label}
                    </span>{" "}
                    <code style={{ fontSize: "0.67rem" }}>({decisionDisplay.rawCode})</code>
                  </span>
                  <span>Task: {entry.taskId}</span>
                  {entry.approvalId && <span>Approval: {entry.approvalId}</span>}
                  {entry.exitCode !== undefined && <span>Exit: {entry.exitCode}</span>}
                </div>

                {safeTarget && (
                  <div style={{ fontSize: "0.72rem", marginTop: "0.2rem", wordBreak: "break-all" }}>
                    <span style={{ color: "var(--text-muted)" }}>Target: </span>
                    <code>{safeTarget}</code>
                  </div>
                )}

                {safeBlock && (
                  <div
                    className="alert-box warn"
                    style={{ marginTop: "0.35rem", padding: "0.35rem 0.5rem", fontSize: "0.72rem" }}
                  >
                    <strong>Block Reason:</strong> {safeBlock}
                  </div>
                )}

                {safeSummary && summaryPreview && (
                  <div style={{ marginTop: "0.35rem" }}>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        marginBottom: "0.2rem",
                      }}
                    >
                      <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>
                        Metadata / Output Summary
                      </span>
                      {summaryPreview.isTruncated && (
                        <button
                          type="button"
                          className="btn"
                          style={{ fontSize: "0.68rem", padding: "0.1rem 0.45rem" }}
                          onClick={() => toggleExpanded(entry.id)}
                        >
                          {isExpanded ? "Show Preview" : "Expand"}
                        </button>
                      )}
                    </div>
                    <pre
                      style={{
                        background: "var(--bg-secondary)",
                        border: "1px solid var(--border-color)",
                        borderRadius: "4px",
                        padding: "0.45rem",
                        fontSize: "0.7rem",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        maxHeight: isExpanded ? "220px" : "100px",
                        overflowY: "auto",
                      }}
                    >
                      {isExpanded || !summaryPreview.isTruncated
                        ? safeSummary
                        : `${summaryPreview.preview}...`}
                    </pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

