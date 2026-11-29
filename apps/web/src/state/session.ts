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

export interface PendingMicroApprovalNotice {
  approvalId: string;
  taskId: string;
  missionId: string | null;
  actionType: "file_write" | "command_exec" | "network_request";
  description: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH";
  timestamp: string;
}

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
  pendingMicroApprovals: Record<string, PendingMicroApprovalNotice>;
  activeMicroApprovalId: string | null;
  isMicroApprovalDrawerOpen: boolean;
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
    pendingMicroApprovals: {},
    activeMicroApprovalId: null,
    isMicroApprovalDrawerOpen: false,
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
  | { type: "SSE_STOPPED"; error: string | null }
  | {
      type: "MICRO_APPROVAL_PENDING";
      approval: PendingMicroApprovalNotice;
      selectedMissionId: string | null;
    }
  | {
      type: "MICRO_APPROVAL_DRAWER_SET_OPEN";
      open: boolean;
      approvalId?: string | null;
      selectedMissionId?: string | null;
    }
  | { type: "SELECTED_MISSION_CHANGED"; selectedMissionId: string | null }
  | {
      type: "MICRO_APPROVAL_RECONCILE_MISSIONS";
      missions: Array<{ id: string; tasks: Array<{ id: string }> }>;
      selectedMissionId: string | null;
    }
  | { type: "MICRO_APPROVAL_RESOLVED"; approvalId: string };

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
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
      };

    case "BOOTSTRAP_FAILED":
      return {
        ...state,
        authStatus: "error",
        credentials: null,
        authMessage: action.message,
        sseStatus: "stopped",
        sseWarning: null,
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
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
          pendingMicroApprovals: {},
          activeMicroApprovalId: null,
          isMicroApprovalDrawerOpen: false,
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
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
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
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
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
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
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
        pendingMicroApprovals: {},
        activeMicroApprovalId: null,
        isMicroApprovalDrawerOpen: false,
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

    case "MICRO_APPROVAL_PENDING": {
      const nextApprovals = {
        ...state.pendingMicroApprovals,
        [action.approval.approvalId]: action.approval,
      };
      const matchesSelected = Boolean(
        action.selectedMissionId &&
          action.approval.missionId &&
          action.approval.missionId === action.selectedMissionId
      );
      if (matchesSelected && !state.isMicroApprovalDrawerOpen) {
        return {
          ...state,
          pendingMicroApprovals: nextApprovals,
          activeMicroApprovalId: action.approval.approvalId,
          isMicroApprovalDrawerOpen: true,
        };
      }
      return {
        ...state,
        pendingMicroApprovals: nextApprovals,
      };
    }

    case "MICRO_APPROVAL_DRAWER_SET_OPEN": {
      if (!action.open) {
        return {
          ...state,
          activeMicroApprovalId: null,
          isMicroApprovalDrawerOpen: false,
        };
      }
      const targetId = action.approvalId ?? state.activeMicroApprovalId;
      const target = targetId ? state.pendingMicroApprovals[targetId] : undefined;
      if (!target) {
        return state;
      }
      if (
        action.selectedMissionId !== undefined &&
        target.missionId !== action.selectedMissionId
      ) {
        return {
          ...state,
          activeMicroApprovalId: null,
          isMicroApprovalDrawerOpen: false,
        };
      }
      return {
        ...state,
        activeMicroApprovalId: target.approvalId,
        isMicroApprovalDrawerOpen: true,
      };
    }

    case "SELECTED_MISSION_CHANGED": {
      if (!state.isMicroApprovalDrawerOpen || !state.activeMicroApprovalId) {
        return state;
      }
      const active = state.pendingMicroApprovals[state.activeMicroApprovalId];
      if (!active || active.missionId !== action.selectedMissionId) {
        return {
          ...state,
          activeMicroApprovalId: null,
          isMicroApprovalDrawerOpen: false,
        };
      }
      return state;
    }

    case "MICRO_APPROVAL_RECONCILE_MISSIONS": {
      const taskToMissionId = new Map<string, string>();
      for (const m of action.missions) {
        for (const t of m.tasks) {
          taskToMissionId.set(t.id, m.id);
        }
      }

      let changed = false;
      const nextApprovals: Record<string, PendingMicroApprovalNotice> = {
        ...state.pendingMicroApprovals,
      };
      let nextActiveId = state.activeMicroApprovalId;
      let nextDrawerOpen = state.isMicroApprovalDrawerOpen;

      for (const [id, notice] of Object.entries(state.pendingMicroApprovals)) {
        if (notice.missionId !== null) continue;
        const resolvedMissionId = taskToMissionId.get(notice.taskId);
        if (!resolvedMissionId) continue;
        changed = true;
        nextApprovals[id] = { ...notice, missionId: resolvedMissionId };
        if (
          action.selectedMissionId &&
          resolvedMissionId === action.selectedMissionId &&
          !nextDrawerOpen
        ) {
          nextActiveId = id;
          nextDrawerOpen = true;
        }
      }

      if (!changed) {
        return state;
      }

      return {
        ...state,
        pendingMicroApprovals: nextApprovals,
        activeMicroApprovalId: nextActiveId,
        isMicroApprovalDrawerOpen: nextDrawerOpen,
      };
    }

    case "MICRO_APPROVAL_RESOLVED": {
      if (!(action.approvalId in state.pendingMicroApprovals)) {
        return state;
      }
      const { [action.approvalId]: _removed, ...remaining } = state.pendingMicroApprovals;
      const isClosingActive = state.activeMicroApprovalId === action.approvalId;
      return {
        ...state,
        pendingMicroApprovals: remaining,
        activeMicroApprovalId: isClosingActive ? null : state.activeMicroApprovalId,
        isMicroApprovalDrawerOpen: isClosingActive ? false : state.isMicroApprovalDrawerOpen,
      };
    }
  }
}

export function getPendingMicroApprovalsForMission(
  pendingMicroApprovals: Record<string, PendingMicroApprovalNotice>,
  missionId: string | null
): PendingMicroApprovalNotice[] {
  if (!missionId) return [];
  return Object.values(pendingMicroApprovals).filter((a) => a.missionId === missionId);
}

export function getOtherMissionMicroApprovals(
  pendingMicroApprovals: Record<string, PendingMicroApprovalNotice>,
  selectedMissionId: string | null
): PendingMicroApprovalNotice[] {
  return Object.values(pendingMicroApprovals).filter(
    (a) => a.missionId !== null && a.missionId !== selectedMissionId
  );
}

export function getUnassignedMicroApprovals(
  pendingMicroApprovals: Record<string, PendingMicroApprovalNotice>
): PendingMicroApprovalNotice[] {
  return Object.values(pendingMicroApprovals).filter((a) => a.missionId === null);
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
