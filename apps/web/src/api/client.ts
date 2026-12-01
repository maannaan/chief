import type {
  AgentRole,
  ApprovalRequest,
  AuditLogEntry,
  AuthBootstrapResponse,
  Conversation,
  ConversationWithMessages,
  CreateMemoryInput,
  HealthStatusResponse,
  MemoryCategory,
  MemoryItem,
  MemorySourceType,
  Mission,
  MissionApprovalPayload,
  MissionDagResponse,
  MissionExecutePayload,
  MissionPlanResponse,
  MissionReopenRequest,
  MissionStatus,
  SendMessageResponse,
  Task,
  TaskRetryRequest,
  UpdateMemoryInput,
  WorkspaceTrustCheckResponse,
  WorkspaceTrustGrantRequest,
  WorkspaceTrustGrantResponse,
  WorkspaceTrustListResponse,
  WorkspaceTrustRevokeRequest,
  WorkspaceTrustRevokeResponse,
} from "@chief/types";
import {
  ChiefApiError,
  buildAuthHeaders,
  subscribeChiefEvents,
  type ChiefAuthCredentials,
  type SseSubscriptionHandlers,
} from "./sse";

export { ChiefApiError, type ChiefAuthCredentials, type SseSubscriptionHandlers };

export interface ChiefApiClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  initialAuth?: ChiefAuthCredentials | null;
}

/**
 * Typed HTTP + SSE client for the CHIEF core API.
 * Keeps credentials strictly in memory (never localStorage or sessionStorage).
 */
export class ChiefApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private auth: ChiefAuthCredentials | null;

  constructor(options?: ChiefApiClientOptions) {
    this.baseUrl = (options?.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchFn = options?.fetchFn ?? fetch;
    this.auth = options?.initialAuth ?? null;
  }

  public setAuth(auth: ChiefAuthCredentials | null): void {
    this.auth = auth ? { mode: auth.mode, token: auth.token } : null;
  }

  public getAuth(): ChiefAuthCredentials | null {
    return this.auth ? { ...this.auth } : null;
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options?: { body?: unknown; includeAuth?: boolean; signal?: AbortSignal }
  ): Promise<T> {
    const includeAuth = options?.includeAuth ?? true;
    const hasBody = options?.body !== undefined;
    const headers = buildAuthHeaders(
      includeAuth ? this.auth : null,
      hasBody ? { "Content-Type": "application/json" } : undefined
    );

    const response = await this.fetchFn(this.url(path), {
      method,
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options?.signal,
    });

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      let errCode = response.statusText || "RequestError";
      let errMessage = `HTTP ${response.status} error calling ${method} ${path}`;
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.error === "string") errCode = obj.error;
        if (typeof obj.message === "string") errMessage = obj.message;
      }
      throw new ChiefApiError(response.status, errCode, errMessage, parsed);
    }

    return parsed as T;
  }

  // ---------------------------------------------------------------------------
  // Health & Auth Bootstrap
  // ---------------------------------------------------------------------------

  public getHealth(): Promise<HealthStatusResponse> {
    return this.request<HealthStatusResponse>("GET", "/api/health", { includeAuth: false });
  }

  public bootstrapAuth(): Promise<AuthBootstrapResponse> {
    return this.request<AuthBootstrapResponse>("GET", "/api/auth/token", { includeAuth: false });
  }

  // ---------------------------------------------------------------------------
  // Missions, Planning & Controlled Execution (Phase 4.3 / 4.4)
  // ---------------------------------------------------------------------------

  public listMissions(): Promise<Mission[]> {
    return this.request<Mission[]>("GET", "/api/missions");
  }

  public getMission(missionId: string): Promise<Mission> {
    return this.request<Mission>("GET", `/api/missions/${encodeURIComponent(missionId)}`);
  }

  public createMission(input: { title: string; objective: string }): Promise<Mission> {
    return this.request<Mission>("POST", "/api/missions", { body: input });
  }

  public addMissionTasks(
    missionId: string,
    tasks: Array<{ title: string; description: string; agentRole: AgentRole }>
  ): Promise<Task[]> {
    return this.request<Task[]>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/tasks`,
      { body: { tasks } }
    );
  }

  public transitionMissionStatus(missionId: string, status: MissionStatus): Promise<Mission> {
    return this.request<Mission>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/status`,
      { body: { status } }
    );
  }

  public planMission(input: { objective: string; title?: string }): Promise<MissionPlanResponse> {
    return this.request<MissionPlanResponse>("POST", "/api/missions/plan", { body: input });
  }

  public getMissionDag(missionId: string): Promise<MissionDagResponse> {
    return this.request<MissionDagResponse>(
      "GET",
      `/api/missions/${encodeURIComponent(missionId)}/dag`
    );
  }

  public approveMission(missionId: string, payload: MissionApprovalPayload): Promise<Mission> {
    return this.request<Mission>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/approve`,
      { body: payload }
    );
  }

  public executeMission(missionId: string, payload?: MissionExecutePayload): Promise<Mission> {
    return this.request<Mission>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/execute`,
      { body: payload ?? {} }
    );
  }

  public cancelMission(missionId: string): Promise<Mission> {
    return this.request<Mission>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/cancel`,
      { body: {} }
    );
  }

  public reopenMission(missionId: string, payload: MissionReopenRequest): Promise<Mission> {
    return this.request<Mission>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/reopen`,
      { body: payload }
    );
  }

  public retryTask(taskId: string, payload: TaskRetryRequest): Promise<Task> {
    return this.request<Task>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/retry`,
      { body: payload }
    );
  }

  // ---------------------------------------------------------------------------
  // Security Approvals, Workspace Trust & Audit Logs
  // ---------------------------------------------------------------------------

  public listApprovals(taskId?: string): Promise<ApprovalRequest[]> {
    const query = taskId ? `?taskId=${encodeURIComponent(taskId)}` : "";
    return this.request<ApprovalRequest[]>("GET", `/api/approvals${query}`);
  }

  public respondApproval(
    approvalId: string,
    payload: { decision: "APPROVED" | "REJECTED"; expectedPayload?: string }
  ): Promise<ApprovalRequest> {
    return this.request<ApprovalRequest>(
      "POST",
      `/api/approvals/${encodeURIComponent(approvalId)}/respond`,
      { body: payload }
    );
  }

  public listTrustedWorkspaces(): Promise<WorkspaceTrustListResponse> {
    return this.request<WorkspaceTrustListResponse>("GET", "/api/workspaces/trust");
  }

  public checkWorkspaceTrust(workspacePath: string): Promise<WorkspaceTrustCheckResponse> {
    return this.request<WorkspaceTrustCheckResponse>(
      "GET",
      `/api/workspaces/trust?workspacePath=${encodeURIComponent(workspacePath)}`
    );
  }

  public grantWorkspaceTrust(
    payload: WorkspaceTrustGrantRequest
  ): Promise<WorkspaceTrustGrantResponse> {
    return this.request<WorkspaceTrustGrantResponse>("POST", "/api/workspaces/trust", {
      body: payload,
    });
  }

  public revokeWorkspaceTrust(
    payload: WorkspaceTrustRevokeRequest
  ): Promise<WorkspaceTrustRevokeResponse> {
    return this.request<WorkspaceTrustRevokeResponse>("POST", "/api/workspaces/revoke-trust", {
      body: payload,
    });
  }

  public listAuditLogs(filters?: {
    missionId?: string;
    taskId?: string;
  }): Promise<AuditLogEntry[]> {
    const params = new URLSearchParams();
    if (filters?.missionId) params.set("missionId", filters.missionId);
    if (filters?.taskId) params.set("taskId", filters.taskId);
    const qs = params.toString();
    return this.request<AuditLogEntry[]>("GET", `/api/audit-logs${qs ? `?${qs}` : ""}`);
  }

  // ---------------------------------------------------------------------------
  // Conversations & Memories (Phase 4.2)
  // ---------------------------------------------------------------------------

  public listConversations(): Promise<Conversation[]> {
    return this.request<Conversation[]>("GET", "/api/conversations");
  }

  public createConversation(title?: string): Promise<Conversation> {
    return this.request<Conversation>("POST", "/api/conversations", {
      body: title !== undefined ? { title } : {},
    });
  }

  public getConversation(conversationId: string): Promise<ConversationWithMessages> {
    return this.request<ConversationWithMessages>(
      "GET",
      `/api/conversations/${encodeURIComponent(conversationId)}`
    );
  }

  public sendMessage(conversationId: string, content: string): Promise<SendMessageResponse> {
    return this.request<SendMessageResponse>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { body: { content } }
    );
  }

  public deleteConversation(conversationId: string): Promise<{ status: "DELETED"; id: string }> {
    return this.request<{ status: "DELETED"; id: string }>(
      "DELETE",
      `/api/conversations/${encodeURIComponent(conversationId)}`
    );
  }

  public listMemories(filters?: {
    category?: MemoryCategory;
    key?: string;
    sourceType?: MemorySourceType;
  }): Promise<MemoryItem[]> {
    const params = new URLSearchParams();
    if (filters?.category) params.set("category", filters.category);
    if (filters?.key) params.set("key", filters.key);
    if (filters?.sourceType) params.set("sourceType", filters.sourceType);
    const qs = params.toString();
    return this.request<MemoryItem[]>("GET", `/api/memories${qs ? `?${qs}` : ""}`);
  }

  public createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
    return this.request<MemoryItem>("POST", "/api/memories", { body: input });
  }

  public updateMemory(id: string, input: UpdateMemoryInput): Promise<MemoryItem> {
    return this.request<MemoryItem>("PUT", `/api/memories/${encodeURIComponent(id)}`, {
      body: input,
    });
  }

  public deleteMemory(id: string): Promise<{ status: "DELETED"; id: string }> {
    return this.request<{ status: "DELETED"; id: string }>(
      "DELETE",
      `/api/memories/${encodeURIComponent(id)}`
    );
  }

  // ---------------------------------------------------------------------------
  // Authenticated SSE Event Stream
  // ---------------------------------------------------------------------------

  public subscribeEvents(handlers: SseSubscriptionHandlers, signal?: AbortSignal): Promise<void> {
    return subscribeChiefEvents({
      url: this.url("/api/events"),
      auth: this.auth,
      fetchFn: this.fetchFn,
      signal,
      handlers,
    });
  }
}

