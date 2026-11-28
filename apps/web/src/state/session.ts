import type { AuthBootstrapResponse, AuthMode, ChiefServerEvent } from "@chief/types";
import { ChiefApiError, type ChiefAuthCredentials } from "../api/client";

export type SessionAuthStatus =
  | "bootstrapping"
  | "awaiting_idp_token"
  | "authenticated"
  | "expired_401"
  | "forbidden_403"
  | "error";

export type SseConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "stopped";

export interface ChiefSessionState {
  authMode: AuthMode | "unknown";
  authStatus: SessionAuthStatus;
  credentials: ChiefAuthCredentials | null;
  authMessage: string | null;
  sseStatus: SseConnectionStatus;
  sseReconnectAttempt: number;
  sseError: string | null;
  sseWarning: string | null;
  lastSseEventAt: string | null;
  recentEvents: ChiefServerEvent[];
}

export const MAX_SSE_RECONNECT_ATTEMPTS = 5;
export const MAX_RECENT_SSE_EVENTS = 12;

export function createInitialSessionState(): ChiefSessionState {
  return {
    authMode: "unknown",
    authStatus: "bootstrapping",
    credentials: null,
    authMessage: null,
    sseStatus: "idle",
    sseReconnectAttempt: 0,
    sseError: null,
    sseWarning: null,
    lastSseEventAt: null,
    recentEvents: [],
  };
}

export type SessionAction =
  | { type: "BOOTSTRAP_START" }
  | { type: "BOOTSTRAP_SUCCESS"; payload: AuthBootstrapResponse }
  | { type: "BOOTSTRAP_FAILED"; message: string }
  | { type: "SET_IDP_TOKEN"; token: string }
  | { type: "CLEAR_CREDENTIALS"; message?: string }
  | { type: "AUTH_EXPIRED_401"; message: string }
  | { type: "AUTH_FORBIDDEN_403"; message: string }
  | { type: "SSE_CONNECTING" }
  | { type: "SSE_OPEN" }
  | { type: "SSE_EVENT"; event: ChiefServerEvent }
  | { type: "SSE_FRAME_WARNING"; warning: string }
  | { type: "SSE_RECONNECT_SCHEDULED"; attempt: number; error: string }
  | { type: "SSE_STOPPED"; error: string | null };

export function sessionReducer(
  state: ChiefSessionState,
  action: SessionAction
): ChiefSessionState {
  switch (action.type) {
    case "BOOTSTRAP_START":
      return {
        ...state,
        authStatus: "bootstrapping",
        authMessage: null,
        sseError: null,
        sseWarning: null,
      };

    case "BOOTSTRAP_SUCCESS":
      if (action.payload.authMode === "static") {
        return {
          ...state,
          authMode: "static",
          authStatus: "authenticated",
          credentials: { mode: "static", token: action.payload.token },
          authMessage: null,
          sseReconnectAttempt: 0,
          sseError: null,
          sseWarning: null,
        };
      }
      return {
        ...state,
        authMode: "idp",
        authStatus: "awaiting_idp_token",
        credentials: null,
        authMessage: action.payload.message,
        sseStatus: "idle",
        sseReconnectAttempt: 0,
        sseError: null,
        sseWarning: null,
      };

    case "BOOTSTRAP_FAILED":
      return {
        ...state,
        authStatus: "error",
        credentials: null,
        authMessage: action.message,
        sseStatus: "stopped",
        sseWarning: null,
      };

    case "SET_IDP_TOKEN": {
      const trimmed = action.token.trim();
      if (!trimmed) {
        return {
          ...state,
          authMode: "idp",
          authStatus: "awaiting_idp_token",
          credentials: null,
          authMessage: "Enter a valid IdP Bearer JWT to authenticate.",
          sseStatus: "idle",
          sseReconnectAttempt: 0,
          sseWarning: null,
        };
      }
      return {
        ...state,
        authMode: "idp",
        authStatus: "authenticated",
        credentials: { mode: "idp", token: trimmed },
        authMessage: null,
        sseReconnectAttempt: 0,
        sseError: null,
        sseWarning: null,
      };
    }

    case "CLEAR_CREDENTIALS":
      return {
        ...state,
        authStatus: state.authMode === "idp" ? "awaiting_idp_token" : "expired_401",
        credentials: null,
        authMessage: action.message ?? null,
        sseStatus: "idle",
        sseReconnectAttempt: 0,
        sseError: null,
        sseWarning: null,
      };

    case "AUTH_EXPIRED_401":
      return {
        ...state,
        authStatus: "expired_401",
        credentials: null,
        authMessage: action.message,
        sseStatus: "stopped",
        sseReconnectAttempt: 0,
        sseError: action.message,
        sseWarning: null,
      };

    case "AUTH_FORBIDDEN_403":
      return {
        ...state,
        authStatus: "forbidden_403",
        authMessage: action.message,
        sseStatus: "stopped",
        sseReconnectAttempt: 0,
        sseError: action.message,
        sseWarning: null,
      };

    case "SSE_CONNECTING":
      return {
        ...state,
        sseStatus: "connecting",
        sseError: null,
        sseWarning: null,
      };

    case "SSE_OPEN":
      return {
        ...state,
        sseStatus: "connected",
        sseReconnectAttempt: 0,
        sseError: null,
        sseWarning: null,
      };

    case "SSE_EVENT":
      return {
        ...state,
        lastSseEventAt: action.event.timestamp,
        recentEvents: [action.event, ...state.recentEvents].slice(0, MAX_RECENT_SSE_EVENTS),
      };

    case "SSE_FRAME_WARNING":
      return {
        ...state,
        sseWarning: action.warning,
      };

    case "SSE_RECONNECT_SCHEDULED":
      return {
        ...state,
        sseStatus: "reconnecting",
        sseReconnectAttempt: action.attempt,
        sseError: action.error,
      };

    case "SSE_STOPPED":
      return {
        ...state,
        sseStatus: "stopped",
        sseError: action.error,
        sseWarning: null,
      };
  }
}

export type ClassifiedErrorKind = "unauthorized_401" | "forbidden_403" | "other";

export function classifyAuthError(err: unknown): {
  kind: ClassifiedErrorKind;
  message: string;
} {
  if (err instanceof ChiefApiError) {
    if (err.status === 401) {
      return {
        kind: "unauthorized_401",
        message: err.message || "Authentication token expired or invalid (HTTP 401).",
      };
    }
    if (err.status === 403) {
      return {
        kind: "forbidden_403",
        message: err.message || "Operator identity is not authorized (HTTP 403).",
      };
    }
    return { kind: "other", message: err.message };
  }

  return {
    kind: "other",
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Computes bounded exponential backoff in milliseconds (1s base, capped at 15s).
 */
export function computeReconnectDelayMs(attempt: number, baseMs = 1000, maxMs = 15000): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

/**
 * Computes an identity-scoped session key to detect auth mode/token changes.
 */
export function getCredentialSessionKey(credentials: ChiefAuthCredentials | null): string | null {
  if (!credentials) {
    return null;
  }
  return `${credentials.mode}:${credentials.token}`;
}

/**
 * Returns true when authenticated UI data must be cleared (auth invalid/cleared or identity switched).
 */
export function shouldClearAuthenticatedData(
  authStatus: SessionAuthStatus,
  prevCredentialKey: string | null,
  nextCredentialKey: string | null
): boolean {
  if (authStatus !== "authenticated" || !nextCredentialKey) {
    return true;
  }
  return prevCredentialKey !== null && prevCredentialKey !== nextCredentialKey;
}

/**
 * Abort-safe delay helper that cleans up both timers and abort listeners.
 */
export function sleepWithAbort(
  delayMs: number,
  signal: AbortSignal,
  scheduleFn: typeof setTimeout = setTimeout,
  clearFn: typeof clearTimeout = clearTimeout
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const onTimer = () => {
      if (settled) return;
      settled = true;
      timerId = null;
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timerId !== null) {
        clearFn(timerId);
        timerId = null;
      }
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    signal.addEventListener("abort", onAbort, { once: true });
    timerId = scheduleFn(onTimer, delayMs);
  });
}
