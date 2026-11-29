import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import type { ChiefServerEvent } from "@chief/types";
import { ChiefApiClient } from "../api/client";
import {
  MAX_SSE_RECONNECT_ATTEMPTS,
  classifyAuthError,
  computeReconnectDelayMs,
  createInitialSessionState,
  sessionReducer,
  sleepWithAbort,
  type PendingMicroApprovalNotice,
} from "../state/session";

export interface UseChiefSessionOptions {
  onServerEvent?: (event: ChiefServerEvent) => void;
}

/**
 * Manages ChiefApiClient authentication strictly in React memory alongside
 * the header-authenticated SSE lifecycle and 401/403 error transitions.
 */
export function useChiefSession(options?: UseChiefSessionOptions) {
  const [state, dispatch] = useReducer(sessionReducer, undefined, createInitialSessionState);
  const client = useMemo(() => new ChiefApiClient({ baseUrl: "" }), []);

  const onServerEventRef = useRef(options?.onServerEvent);
  onServerEventRef.current = options?.onServerEvent;

  const [reconnectNonce, forceReconnectRender] = useReducer((x: number) => x + 1, 0);

  // Sync in-memory credentials into ChiefApiClient whenever state changes
  useEffect(() => {
    client.setAuth(state.credentials);
  }, [client, state.credentials]);

  const handleApiError = useCallback(
    (err: unknown): string => {
      const classified = classifyAuthError(err);
      if (classified.kind === "unauthorized_401") {
        client.setAuth(null);
        dispatch({ type: "AUTH_EXPIRED_401", message: classified.message });
      } else if (classified.kind === "forbidden_403") {
        dispatch({ type: "AUTH_FORBIDDEN_403", message: classified.message });
      }
      return classified.message;
    },
    [client]
  );

  const bootstrap = useCallback(async () => {
    dispatch({ type: "BOOTSTRAP_START" });
    try {
      const res = await client.bootstrapAuth();
      if (res.authMode === "static") {
        client.setAuth({ mode: "static", token: res.token });
      } else {
        client.setAuth(null);
      }
      dispatch({ type: "BOOTSTRAP_SUCCESS", payload: res });
    } catch (err) {
      client.setAuth(null);
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({ type: "BOOTSTRAP_FAILED", message: msg });
    }
  }, [client]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const setIdpToken = useCallback(
    (token: string) => {
      const trimmed = token.trim();
      client.setAuth(trimmed ? { mode: "idp", token: trimmed } : null);
      dispatch({ type: "SET_IDP_TOKEN", token });
    },
    [client]
  );

  const clearSessionToken = useCallback(
    (message?: string) => {
      client.setAuth(null);
      dispatch({ type: "CLEAR_CREDENTIALS", message });
    },
    [client]
  );

  const reconnectSse = useCallback(() => {
    forceReconnectRender();
  }, []);

  const notifyMicroApprovalPending = useCallback(
    (approval: PendingMicroApprovalNotice, selectedMissionId: string | null) => {
      dispatch({ type: "MICRO_APPROVAL_PENDING", approval, selectedMissionId });
    },
    []
  );

  const notifyMicroApprovalResolved = useCallback((approvalId: string) => {
    dispatch({ type: "MICRO_APPROVAL_RESOLVED", approvalId });
  }, []);

  const notifySelectedMissionChanged = useCallback((selectedMissionId: string | null) => {
    dispatch({ type: "SELECTED_MISSION_CHANGED", selectedMissionId });
  }, []);

  const notifyReconcileMicroApprovalMissions = useCallback(
    (
      missions: Array<{ id: string; tasks: Array<{ id: string }> }>,
      selectedMissionId: string | null
    ) => {
      dispatch({ type: "MICRO_APPROVAL_RECONCILE_MISSIONS", missions, selectedMissionId });
    },
    []
  );

  const openMicroApprovalDrawer = useCallback(
    (approvalId: string, selectedMissionId: string | null) => {
      dispatch({
        type: "MICRO_APPROVAL_DRAWER_SET_OPEN",
        open: true,
        approvalId,
        selectedMissionId,
      });
    },
    []
  );

  const closeMicroApprovalDrawer = useCallback(() => {
    dispatch({ type: "MICRO_APPROVAL_DRAWER_SET_OPEN", open: false });
  }, []);

  // Authenticated SSE loop with bounded transient backoff and immediate 401/403 halt
  useEffect(() => {
    if (!state.credentials || state.authStatus !== "authenticated") {
      return;
    }

    const abortController = new AbortController();
    let attempt = 0;

    const runLoop = async () => {
      while (!abortController.signal.aborted) {
        dispatch({ type: "SSE_CONNECTING" });
        try {
          await client.subscribeEvents(
            {
              onOpen: () => {
                attempt = 0;
                dispatch({ type: "SSE_OPEN" });
              },
              onEvent: (event) => {
                dispatch({ type: "SSE_EVENT", event });
                onServerEventRef.current?.(event);
              },
              onError: (parseErr) => {
                // Frame parse warnings do not close or reconnect the active stream
                dispatch({
                  type: "SSE_FRAME_WARNING",
                  warning: `Malformed SSE frame ignored: ${parseErr.message}`,
                });
              },
            },
            abortController.signal
          );

          if (abortController.signal.aborted) {
            return;
          }

          // Stream ended cleanly at EOF; schedule bounded reconnect
          if (attempt >= MAX_SSE_RECONNECT_ATTEMPTS) {
            dispatch({
              type: "SSE_STOPPED",
              error: "Live stream ended and reached maximum reconnect attempts.",
            });
            return;
          }
          attempt += 1;
          const delayMs = computeReconnectDelayMs(attempt - 1);
          dispatch({
            type: "SSE_RECONNECT_SCHEDULED",
            attempt,
            error: `Live stream closed; reconnecting in ${Math.round(delayMs / 1000)}s...`,
          });
          await sleepWithAbort(delayMs, abortController.signal);
        } catch (err) {
          if (abortController.signal.aborted) {
            return;
          }

          const classified = classifyAuthError(err);
          if (classified.kind === "unauthorized_401") {
            client.setAuth(null);
            dispatch({ type: "AUTH_EXPIRED_401", message: classified.message });
            return;
          }
          if (classified.kind === "forbidden_403") {
            dispatch({ type: "AUTH_FORBIDDEN_403", message: classified.message });
            return;
          }

          if (attempt >= MAX_SSE_RECONNECT_ATTEMPTS) {
            dispatch({
              type: "SSE_STOPPED",
              error: `Live stream disconnected (${classified.message}). Click Reconnect to retry.`,
            });
            return;
          }

          attempt += 1;
          const delayMs = computeReconnectDelayMs(attempt - 1);
          dispatch({
            type: "SSE_RECONNECT_SCHEDULED",
            attempt,
            error: `${classified.message} — retrying in ${Math.round(delayMs / 1000)}s...`,
          });
          await sleepWithAbort(delayMs, abortController.signal);
        }
      }
    };

    void runLoop();

    return () => {
      abortController.abort();
    };
  }, [client, state.credentials, state.authStatus, reconnectNonce]);

  return {
    client,
    session: state,
    bootstrap,
    setIdpToken,
    clearSessionToken,
    handleApiError,
    reconnectSse,
    notifyMicroApprovalPending,
    notifyMicroApprovalResolved,
    notifySelectedMissionChanged,
    notifyReconcileMicroApprovalMissions,
    openMicroApprovalDrawer,
    closeMicroApprovalDrawer,
  };
}
