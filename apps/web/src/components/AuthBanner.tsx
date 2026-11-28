import { useState } from "react";
import { MAX_SSE_RECONNECT_ATTEMPTS, type ChiefSessionState } from "../state/session";

export interface AuthBannerProps {
  session: ChiefSessionState;
  onRetryBootstrap: () => void;
  onSetIdpToken: (token: string) => void;
  onClearToken: () => void;
  onReconnectSse: () => void;
}

export function AuthBanner({
  session,
  onRetryBootstrap,
  onSetIdpToken,
  onClearToken,
  onReconnectSse,
}: AuthBannerProps) {
  const [tokenInput, setTokenInput] = useState("");

  const handleSubmitIdpToken = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    onSetIdpToken(tokenInput);
    setTokenInput("");
  };

  const authBadgeClass =
    session.authStatus === "authenticated"
      ? "status-badge connected"
      : session.authStatus === "expired_401" ||
        session.authStatus === "forbidden_403" ||
        session.authStatus === "error"
      ? "status-badge disconnected"
      : "status-badge checking";

  const sseBadgeClass =
    session.sseStatus === "connected"
      ? "status-badge connected"
      : session.sseStatus === "stopped"
      ? "status-badge disconnected"
      : "status-badge checking";

  return (
    <section className="card">
      <div className="card-title" style={{ flexWrap: "wrap", gap: "0.75rem" }}>
        <span>Operator Session & Live Event Transport</span>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
          <span className={authBadgeClass}>
            <span className="pulse-dot" />
            {session.authMode === "unknown"
              ? "Auth Checking..."
              : session.authMode === "idp"
              ? `IdP Mode (${session.authStatus})`
              : `Static Mode (${session.authStatus})`}
          </span>
          <span className={sseBadgeClass}>
            SSE: {session.sseStatus}
            {session.sseStatus === "reconnecting"
              ? ` (${session.sseReconnectAttempt}/${MAX_SSE_RECONNECT_ATTEMPTS})`
              : ""}
          </span>
        </div>
      </div>

      <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.75rem" }}>
        Credentials are kept in React memory only (never stored in browser storage or URL query
        parameters).
        {session.lastSseEventAt
          ? ` Last SSE event: ${new Date(session.lastSseEventAt).toLocaleTimeString()}.`
          : ""}
      </p>

      {(session.authStatus === "expired_401" || session.authStatus === "error") && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          <strong>Session Authentication Required (401):</strong>{" "}
          {session.authMessage ?? "Authentication token expired or invalid."}
          {session.authMode !== "idp" && (
            <button
              type="button"
              className="btn"
              style={{ marginLeft: "0.75rem", fontSize: "0.8rem", padding: "0.25rem 0.6rem" }}
              onClick={onRetryBootstrap}
            >
              Retry Bootstrap
            </button>
          )}
        </div>
      )}

      {session.authStatus === "forbidden_403" && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          <strong>Identity Not Authorized (403):</strong>{" "}
          {session.authMessage ?? "Operator subject is not authorized by server policy."}
        </div>
      )}

      {session.sseError &&
        session.authStatus !== "expired_401" &&
        session.authStatus !== "forbidden_403" && (
          <div className="alert-box warn" style={{ marginBottom: "0.75rem" }}>
            <span>{session.sseError}</span>
            {session.authStatus === "authenticated" && session.sseStatus === "stopped" && (
              <button
                type="button"
                className="btn"
                style={{ marginLeft: "0.75rem", fontSize: "0.8rem", padding: "0.25rem 0.6rem" }}
                onClick={onReconnectSse}
              >
                Reconnect Live Stream
              </button>
            )}
          </div>
        )}

      {session.sseWarning &&
        session.authStatus === "authenticated" &&
        session.sseStatus === "connected" && (
          <div className="alert-box warn" style={{ marginBottom: "0.75rem" }}>
            <strong>Live Stream Warning:</strong> {session.sseWarning}
          </div>
        )}

      {session.authMode === "idp" && (
        <form
          onSubmit={handleSubmitIdpToken}
          style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}
        >
          <input
            type="password"
            autoComplete="off"
            placeholder="Paste IdP Bearer JWT (stored in memory only)"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            className="input-field"
            style={{ flex: 1, minWidth: "260px" }}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!tokenInput.trim()}
          >
            {session.credentials ? "Replace Bearer Token" : "Authenticate Session"}
          </button>
          {session.credentials && (
            <button type="button" className="btn btn-danger" onClick={onClearToken}>
              Clear In-Memory Token
            </button>
          )}
        </form>
      )}
    </section>
  );
}

