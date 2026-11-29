import type { Mission, MissionDagResponse, Task, TaskRetryRequest } from "@chief/types";
import { groupTasksByTopologicalLevels, resolveDagForMission } from "../state/missionControl";
import { TaskRow } from "./TaskRow";

export interface MissionDagViewProps {
  mission: Mission;
  dag: MissionDagResponse | null;
  isLoading: boolean;
  error: string | null;
  onRefreshDag: () => void;
  retryingTaskId?: string | null;
  isMissionActionInFlight?: boolean;
  retrySuccessMessage?: string | null;
  retryError?: string | null;
  onRetryTask?: (task: Task, payload: TaskRetryRequest) => Promise<void>;
}

export function MissionDagView({
  mission,
  dag,
  isLoading,
  error,
  onRefreshDag,
  retryingTaskId = null,
  isMissionActionInFlight = false,
  retrySuccessMessage = null,
  retryError = null,
  onRetryTask,
}: MissionDagViewProps) {
  const matchedDag = resolveDagForMission(mission, dag);
  const levels = matchedDag ? groupTasksByTopologicalLevels(matchedDag) : [];
  const runtimeTaskById = new Map(mission.tasks.map((t) => [t.id, t]));
  const isApproved = Boolean(mission.approvedAt && mission.planHash);

  return (
    <div
      style={{
        marginTop: "0.85rem",
        background: "var(--bg-secondary)",
        border: "1px solid var(--border-color)",
        borderRadius: "8px",
        padding: "0.9rem",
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
          <strong style={{ color: "var(--accent-cyan)", fontSize: "0.92rem" }}>
            Execution Plan DAG
          </strong>
          {matchedDag && (
            <span style={{ marginLeft: "0.6rem", fontSize: "0.78rem", color: "var(--text-muted)" }}>
              {matchedDag.nodeCount} nodes · {matchedDag.edgeCount} edges ·{" "}
              {matchedDag.topologicalLevels.length} levels
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn"
          style={{ fontSize: "0.75rem", padding: "0.2rem 0.55rem" }}
          onClick={onRefreshDag}
          disabled={isLoading}
        >
          {isLoading ? "Loading DAG..." : "Refresh DAG"}
        </button>
      </div>

      {error && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          {error}
        </div>
      )}

      {retrySuccessMessage && (
        <div
          className="alert-box"
          style={{
            marginBottom: "0.75rem",
            backgroundColor: "rgba(16, 185, 129, 0.14)",
            border: "1px solid var(--accent-green)",
            color: "var(--accent-green)",
          }}
        >
          {retrySuccessMessage}
        </div>
      )}

      {retryError && (
        <div className="alert-box error" style={{ marginBottom: "0.75rem" }}>
          <strong>Task Retry Failed:</strong> {retryError}
        </div>
      )}

      {/* Plan Hash & Approval Metadata */}
      <div className="meta-grid" style={{ marginTop: 0, marginBottom: "0.85rem" }}>
        <div className="meta-item">
          <div className="meta-label">
            {isApproved ? "Approved Plan Hash (Persisted)" : "Current Plan Hash (Pending Approval)"}
          </div>
          <div
            className="meta-value"
            style={{ fontSize: "0.75rem", wordBreak: "break-all" }}
          >
            {(isApproved ? mission.planHash : matchedDag?.planHash) ?? "Unavailable"}
          </div>
        </div>
        {isApproved ? (
          <>
            <div className="meta-item">
              <div className="meta-label">Approved By (Server Bound)</div>
              <div className="meta-value" style={{ fontSize: "0.8rem" }}>
                {mission.approvedBy ?? "—"}
              </div>
            </div>
            <div className="meta-item">
              <div className="meta-label">Execution Scope & Workspace</div>
              <div className="meta-value" style={{ fontSize: "0.78rem", wordBreak: "break-all" }}>
                {mission.executionScope} · {mission.workspaceRoot}
              </div>
            </div>
          </>
        ) : (
          <div className="meta-item">
            <div className="meta-label">Approval State</div>
            <div className="meta-value" style={{ fontSize: "0.8rem", color: "var(--accent-amber)" }}>
              Not yet approved (awaiting operator review)
            </div>
          </div>
        )}
      </div>

      {isApproved && (
        <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.75rem" }}>
          Plan is approved and cryptographically bound. Execution, cancellation, and task retry
          controls are active; micro-approval decision and audit drawers arrive in Stage 5.3-D/E.
        </p>
      )}

      {levels.length > 0 ? (
        <div className="dag-levels">
          {levels.map((group) => (
            <div key={group.levelIndex} className="dag-level-column">
              <div className="dag-level-header">Stage Level {group.levelIndex + 1}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                {group.tasks.map((task) => {
                  const runtimeTask = runtimeTaskById.get(task.id);
                  const isThisRetrying = retryingTaskId === task.id;
                  const isOtherBusy =
                    isMissionActionInFlight ||
                    (retryingTaskId !== null && retryingTaskId !== task.id);
                  return (
                    <TaskRow
                      key={task.id}
                      plannedTask={task}
                      runtimeTask={runtimeTask}
                      mission={mission}
                      isRetrying={isThisRetrying}
                      isBusyWithOtherAction={isOtherBusy}
                      onRetryTask={onRetryTask}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontStyle: "italic" }}>
          {isLoading ? "Loading DAG levels..." : "No DAG levels available for this mission."}
        </p>
      )}
    </div>
  );
}

