import { useState } from "react";
import type { TrustedWorkspaceEntry, WorkspaceTrustCheckResponse } from "@chief/types";
import { nextTrustConfirmationState } from "../state/missionControl";

export interface WorkspaceTrustPanelProps {
  trustedWorkspaces: TrustedWorkspaceEntry[];
  isLoading: boolean;
  error: string | null;
  checkResult: WorkspaceTrustCheckResponse | null;
  warningMessage: string | null;
  onRefresh: () => void;
  onCheckTrust: (workspacePath: string) => Promise<WorkspaceTrustCheckResponse>;
  onGrantTrust: (input: { workspacePath: string; confirmed: boolean }) => Promise<boolean>;
  onRevokeTrust: (input: { workspacePath: string; reason?: string }) => Promise<void>;
  onSelectForApproval: (workspacePath: string) => void;
}

export function WorkspaceTrustPanel({
  trustedWorkspaces,
  isLoading,
  error,
  checkResult,
  warningMessage,
  onRefresh,
  onCheckTrust,
  onGrantTrust,
  onRevokeTrust,
  onSelectForApproval,
}: WorkspaceTrustPanelProps) {
  const [workspaceInput, setWorkspaceInput] = useState("");
  const [confirmedRisk, setConfirmedRisk] = useState(false);
  const [revokeReason, setRevokeReason] = useState("");
  const [checkError, setCheckError] = useState<string | null>(null);

  const handleCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceInput.trim() || isLoading) return;
    setCheckError(null);
    try {
      await onCheckTrust(workspaceInput.trim());
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGrant = async () => {
    if (!workspaceInput.trim() || !confirmedRisk || isLoading) return;
    setCheckError(null);
    const succeeded = await onGrantTrust({
      workspacePath: workspaceInput.trim(),
      confirmed: confirmedRisk,
    });
    setConfirmedRisk((prev) => nextTrustConfirmationState(prev, succeeded));
  };

  return (
    <section className="card">
      <div className="card-title">
        <span>Workspace Verification Trust Registry ({trustedWorkspaces.length})</span>
        <button
          type="button"
          className="btn"
          style={{ fontSize: "0.8rem", padding: "0.3rem 0.65rem" }}
          onClick={onRefresh}
          disabled={isLoading}
        >
          Refresh Trust List
        </button>
      </div>

      <p style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginBottom: "0.85rem" }}>
        Plan approval requires <strong>both</strong> a server-approved{" "}
        <code>workspaceRoots</code> entry and explicit verification trust for{" "}
        <strong>every</strong> execution scope (including <code>read_only</code>).
      </p>

      {(error || checkError) && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          <strong>Workspace Trust Error:</strong> {error ?? checkError}
        </div>
      )}

      {warningMessage && (
        <div className="alert-box warn" style={{ marginBottom: "0.75rem" }}>
          {warningMessage}
        </div>
      )}

      <form
        onSubmit={handleCheck}
        style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "0.75rem" }}
      >
        <input
          type="text"
          placeholder="Workspace path (e.g. /Users/you/repo)"
          value={workspaceInput}
          onChange={(e) => setWorkspaceInput(e.target.value)}
          className="input-field"
          style={{ flex: 1, minWidth: "260px", fontFamily: "monospace" }}
        />
        <button
          type="submit"
          className="btn"
          disabled={isLoading || !workspaceInput.trim()}
        >
          Check Trust Status
        </button>
        <button
          type="button"
          className="btn"
          disabled={!workspaceInput.trim()}
          onClick={() => onSelectForApproval(workspaceInput.trim())}
        >
          Use in Plan Approval
        </button>
      </form>

      {checkResult && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
            marginBottom: "0.75rem",
            fontSize: "0.82rem",
          }}
        >
          <span
            className={
              checkResult.trusted ? "status-badge connected" : "status-badge checking"
            }
            style={{ fontSize: "0.75rem", padding: "0.2rem 0.6rem" }}
          >
            {checkResult.trusted ? "VERIFICATION TRUSTED" : "NOT VERIFICATION TRUSTED"}
          </span>
          <span style={{ fontFamily: "monospace", color: "var(--text-muted)" }}>
            {checkResult.workspacePath}
          </span>
        </div>
      )}

      <div
        style={{
          background: "var(--bg-primary)",
          border: "1px solid var(--border-color)",
          borderRadius: "8px",
          padding: "0.75rem",
          marginBottom: "1rem",
        }}
      >
        <label
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "0.55rem",
            fontSize: "0.82rem",
            color: "var(--text-main)",
            cursor: "pointer",
            marginBottom: "0.6rem",
          }}
        >
          <input
            type="checkbox"
            checked={confirmedRisk}
            onChange={(e) => setConfirmedRisk(e.target.checked)}
            style={{ marginTop: "0.2rem" }}
          />
          <span>
            I explicitly confirm verification trust: CHIEF verification executes
            workspace-controlled package scripts which may access the network and produce side
            effects under application-level process controls (not an OS kernel sandbox).
          </span>
        </label>
        <button
          type="button"
          className="btn btn-success"
          disabled={isLoading || !workspaceInput.trim() || !confirmedRisk}
          onClick={handleGrant}
        >
          {isLoading ? "Updating..." : "Grant Verification Trust"}
        </button>
      </div>

      {trustedWorkspaces.length === 0 ? (
        <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", fontStyle: "italic" }}>
          No workspaces are currently trusted for verification execution.
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
            <input
              type="text"
              placeholder="Optional revocation reason"
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              className="input-field"
              style={{ flex: 1, minWidth: "220px", fontSize: "0.8rem", padding: "0.35rem 0.65rem" }}
            />
          </div>
          {trustedWorkspaces.map((ws) => (
            <div
              key={ws.canonicalPath}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "0.5rem",
                background: "var(--bg-primary)",
                border: "1px solid var(--border-color)",
                borderRadius: "6px",
                padding: "0.55rem 0.75rem",
              }}
            >
              <div>
                <div style={{ fontFamily: "monospace", fontSize: "0.85rem" }}>
                  {ws.canonicalPath}
                </div>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                  Granted by {ws.grantedBy} at {new Date(ws.trustedAt).toLocaleString()}
                </div>
              </div>
              <div style={{ display: "flex", gap: "0.45rem" }}>
                <button
                  type="button"
                  className="btn"
                  style={{ fontSize: "0.78rem", padding: "0.25rem 0.55rem" }}
                  onClick={() => onSelectForApproval(ws.canonicalPath)}
                >
                  Select
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ fontSize: "0.78rem", padding: "0.25rem 0.55rem" }}
                  disabled={isLoading}
                  onClick={() =>
                    void onRevokeTrust({
                      workspacePath: ws.canonicalPath,
                      reason: revokeReason.trim() || undefined,
                    })
                  }
                >
                  Revoke Trust
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

