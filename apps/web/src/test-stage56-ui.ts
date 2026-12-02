import React, { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
(globalThis as any).React = React;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import type {
  Mission,
  MissionApprovalPayload,
  MissionDagResponse,
  PlannedTask,
  Task,
  TaskRetryRequest,
  WorkspaceTrustCheckResponse,
} from "@chief/types";
import { MissionExecutePanel } from "./components/MissionExecutePanel";
import { PlanApprovalCard } from "./components/PlanApprovalCard";
import { TaskRow } from "./components/TaskRow";
import { canExecuteMission, resolveMissionPendingMicroApproval } from "./state/missionControl";

// ---------------------------------------------------------------------------
// Minimal In-Memory DOM Shim for Mounted React 18 `createRoot` + `act` Tests
// ---------------------------------------------------------------------------
type EventListenerFn = (event: FakeEvent) => void;

class FakeEvent {
  public readonly type: string;
  public readonly bubbles: boolean;
  public readonly cancelable: boolean;
  public target: FakeNode | null = null;
  public currentTarget: FakeNode | null = null;
  public defaultPrevented = false;
  public propagationStopped = false;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }

  public preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  public stopPropagation(): void {
    this.propagationStopped = true;
  }
}

class FakeNode {
  public readonly nodeType: number;
  public readonly nodeName: string;
  public parentNode: FakeNode | null = null;
  public childNodes: FakeNode[] = [];
  public ownerDocument: FakeDocument;
  public nodeValue: string | null = null;
  private listeners = new Map<string, Set<EventListenerFn>>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  public get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  public get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  public get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }

  public appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  public insertBefore(newNode: FakeNode, refNode: FakeNode | null): FakeNode {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(newNode);
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  public removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  public get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    if (this.nodeType === 8) return "";
    return this.childNodes.map((c) => c.textContent).join("");
  }

  public set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (value !== "") {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }

  public addEventListener(type: string, fn: EventListenerFn): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  public removeEventListener(type: string, fn: EventListenerFn): void {
    this.listeners.get(type)?.delete(fn);
  }

  public dispatchEvent(event: FakeEvent): boolean {
    if (!event.target) event.target = this;
    let current: FakeNode | null = this;
    while (current) {
      event.currentTarget = current;
      const set = current.listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) {
          fn.call(current, event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      current = current.parentNode;
    }
    return !event.defaultPrevented;
  }
}

class FakeElement extends FakeNode {
  public readonly tagName: string;
  public style: Record<string, string> = {};
  public attributes = new Map<string, string>();
  public className = "";
  public id = "";
  public type = "";
  public disabled = false;
  public checked = false;
  private _value = "";
  public htmlFor = "";
  public selected = false;
  public oninput: unknown = null;
  public onchange: unknown = null;
  public onclick: unknown = null;
  public onsubmit: unknown = null;

  public get value(): string {
    if (this.tagName === "SELECT") {
      const selectedOpt = this.options.find((o) => o.selected);
      if (selectedOpt) return selectedOpt.value;
    }
    return this._value;
  }

  public set value(v: string) {
    const str = String(v);
    this._value = str;
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === str;
      }
    }
  }

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  public setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "class") this.className = str;
    if (name === "id") this.id = str;
    if (name === "type") this.type = str;
    if (name === "disabled") this.disabled = true;
    if (name === "value") this.value = str;
  }

  public removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "class") this.className = "";
    if (name === "id") this.id = "";
  }

  public getAttribute(name: string): string | null {
    if (name === "disabled") return this.disabled ? "" : null;
    return this.attributes.get(name) ?? null;
  }

  public hasAttribute(name: string): boolean {
    if (name === "disabled") return this.disabled;
    return this.attributes.has(name);
  }

  public get options(): FakeElement[] {
    return this.childNodes.filter(
      (c): c is FakeElement => c instanceof FakeElement && c.tagName === "OPTION"
    );
  }

  public set innerHTML(html: string) {
    this.textContent = html;
  }
}

class FakeDocument extends FakeNode {
  public defaultView: Record<string, unknown>;
  public activeElement: FakeElement | null = null;
  public body: FakeElement;
  public oninput: unknown = null;
  public onchange: unknown = null;

  constructor() {
    super(9, "#document", null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = globalThis as unknown as Record<string, unknown>;
    this.body = new FakeElement("body", this);
    this.appendChild(this.body);
  }

  public createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  public createElementNS(_ns: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  public createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, "#text", this);
    node.nodeValue = String(text);
    return node;
  }

  public createComment(data: string): FakeNode {
    const node = new FakeNode(8, "#comment", this);
    node.nodeValue = String(data);
    return node;
  }
}

function installDomShim(): { document: FakeDocument } {
  const fakeDoc = new FakeDocument();
  const fakeWindow = {
    document: fakeDoc,
    navigator: { userAgent: "node" },
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
  };
  fakeDoc.defaultView = fakeWindow as unknown as Record<string, unknown>;
  Object.assign(globalThis, {
    window: fakeWindow,
    document: fakeDoc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
  });
  return { document: fakeDoc };
}

function findAll(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const results: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) {
      results.push(node);
    }
    for (const child of node.childNodes) {
      visit(child);
    }
  };
  visit(root);
  return results;
}

function findButtonByText(root: FakeNode, text: string): FakeElement {
  const matches = findAll(
    root,
    (el) => el.tagName === "BUTTON" && el.textContent.trim().includes(text)
  );
  if (matches.length === 0) {
    throw new Error(`Button containing "${text}" not found in:\n${root.textContent}`);
  }
  return matches[0];
}

async function clickElement(el: FakeElement): Promise<void> {
  await act(async () => {
    if (el.disabled) return;
    if (el.tagName === "INPUT" && el.type === "checkbox") {
      el.checked = !el.checked;
    }
    el.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function setInputValue(el: FakeElement, value: string): Promise<void> {
  await act(async () => {
    const protoSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, "value")?.set;
    if (protoSetter) {
      protoSetter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new FakeEvent("input", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: true }));
  });
}

async function setSelectValue(el: FakeElement, value: string): Promise<void> {
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: true }));
  });
}

async function submitForm(form: FakeElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new FakeEvent("submit", { bubbles: true, cancelable: true }));
  });
}

// ---------------------------------------------------------------------------
// Assertion & Fixture Helpers
// ---------------------------------------------------------------------------
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${message}): expected ${String(expected)}, got ${String(actual)}`
    );
  }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    missionId: "m1",
    title: "Write file",
    description: "Mutate workspace file",
    agentRole: "engineer",
    status: "PENDING",
    sequenceOrder: 0,
    dependencies: [],
    retryCount: 0,
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makePlannedTask(overrides: Partial<PlannedTask> = {}): PlannedTask {
  return {
    id: "t1",
    title: "Write file",
    description: "Mutate workspace file",
    agentRole: "engineer",
    dependencies: [],
    expectedOutput: "File written",
    ...overrides,
  };
}

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: "m1",
    title: "Mission 1",
    objective: "Verify UI interactions",
    status: "PLANNING",
    tasks: [makeTask()],
    createdAt: "2026-12-01T00:00:00Z",
    approvedAt: "2026-12-01T00:01:00Z",
    planHash: "hash_m1",
    workspaceRoot: "/repo/project",
    executionScope: "full_execution",
    approvalAuditId: "audit_1",
    ...overrides,
  };
}

function makeDag(overrides: Partial<MissionDagResponse> = {}): MissionDagResponse {
  return {
    missionId: "m1",
    status: "PLANNING",
    planHash: "hash_m1",
    nodeCount: 1,
    edgeCount: 0,
    topologicalLevels: [["t1"]],
    edges: [],
    tasks: [makePlannedTask()],
    ...overrides,
  };
}

async function mountComponent(
  doc: FakeDocument,
  createRootFn: (container: Element) => Root,
  element: React.ReactElement
): Promise<{
  container: FakeElement;
  rerender: (next: React.ReactElement) => Promise<void>;
  unmount: () => Promise<void>;
}> {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  let root: Root;
  await act(async () => {
    root = createRootFn(container as unknown as HTMLElement);
    root.render(element);
  });
  return {
    container,
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root!.render(next);
      });
    },
    unmount: async () => {
      await act(async () => {
        root!.unmount();
      });
      if (container.parentNode) container.parentNode.removeChild(container);
    },
  };
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------
async function runTests() {
  console.log("\n=======================================================");
  console.log("  CHIEF Milestone 4 — Stage 5.6 Increment 3 UI Tests");
  console.log("  Mounted React Interactions & State Transitions");
  console.log("=======================================================\n");

  const { document: doc } = installDomShim();
  const { createRoot } = await import("react-dom/client");
  let passed = 0;
  let total = 0;

  async function runTest(name: string, fn: () => Promise<void>) {
    total++;
    process.stdout.write(`[TEST ${total}] ${name}... `);
    try {
      await fn();
      console.log("PASSED");
      passed++;
    } catch (err) {
      console.log("FAILED");
      console.error(err);
      throw err;
    }
  }

  // 1. Execute / Cancel / Reopen confirmation controls
  await runTest(
    "MissionExecutePanel: execute runs directly when allowed; cancel & reopen require two-step confirmation",
    async () => {
      const calls: string[] = [];
      const baseProps = {
        dag: makeDag(),
        hasPendingMicroApproval: false,
        pendingApprovalNotices: [],
        unassignedApprovalNotices: [],
        otherMissionNoticeCount: 0,
        isExecuting: false,
        isCancelling: false,
        isReopening: false,
        isReplanning: false,
        executeSuccessMessage: null,
        executeError: null,
        cancelSuccessMessage: null,
        cancelError: null,
        reopenSuccessMessage: null,
        reopenError: null,
        replanError: null,
        onExecute: async (id: string) => {
          calls.push(`execute:${id}`);
        },
        onCancel: async (id: string) => {
          calls.push(`cancel:${id}`);
        },
        onReopen: async (id: string, payload: { confirmed: boolean }) => {
          calls.push(`reopen:${id}:${payload.confirmed}`);
        },
        onReplan: async () => {},
      };

      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({ id: "m_exec", status: "PLANNING" }),
          dag: makeDag({ missionId: "m_exec" }),
        })
      );

      // Execute Plan triggers onExecute
      await clickElement(findButtonByText(mounted.container, "Execute Plan"));
      assertEqual(calls.join(","), "execute:m_exec", "Execute Plan triggers onExecute once");

      // Switch to WAITING_APPROVAL for Cancel two-step confirmation
      await mounted.rerender(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({ id: "m_cancel", status: "WAITING_APPROVAL" }),
          dag: makeDag({ missionId: "m_cancel", status: "WAITING_APPROVAL" }),
        })
      );

      await clickElement(findButtonByText(mounted.container, "Cancel Mission"));
      assertEqual(calls.length, 1, "first Cancel Mission click does NOT call onCancel");
      assert(
        mounted.container.textContent.includes("Confirm Irreversible Cancellation:"),
        "cancel confirmation prompt appears"
      );

      // Dismissing with Keep Running does not call onCancel
      await clickElement(findButtonByText(mounted.container, "Keep Running"));
      assertEqual(calls.length, 1, "Keep Running dismisses without calling onCancel");

      // Confirming cancel calls onCancel
      await clickElement(findButtonByText(mounted.container, "Cancel Mission"));
      await clickElement(findButtonByText(mounted.container, "Confirm Cancel Mission"));
      assertEqual(
        calls.join(","),
        "execute:m_exec,cancel:m_cancel",
        "Confirm Cancel Mission calls onCancel"
      );

      // Switch to CANCELLED mission for Reopen two-step confirmation
      await mounted.rerender(
        React.createElement(MissionExecutePanel, {
          ...baseProps,
          mission: makeMission({
            id: "m_reopen",
            status: "FAILED",
            cancelledAt: "2026-12-01T00:05:00Z",
            cancellationCount: 1,
          }),
          dag: makeDag({ missionId: "m_reopen", status: "FAILED" }),
        })
      );

      await clickElement(findButtonByText(mounted.container, "Reopen Mission"));
      assertEqual(calls.length, 2, "first Reopen Mission click does NOT call onReopen");
      assert(
        mounted.container.textContent.includes("Confirm Reopen Mission:"),
        "reopen confirmation prompt appears"
      );

      await clickElement(findButtonByText(mounted.container, "Keep Cancelled"));
      assertEqual(calls.length, 2, "Keep Cancelled dismisses without calling onReopen");

      await clickElement(findButtonByText(mounted.container, "Reopen Mission"));
      await clickElement(findButtonByText(mounted.container, "Confirm Reopen Mission"));
      assertEqual(
        calls.join(","),
        "execute:m_exec,cancel:m_cancel,reopen:m_reopen:true",
        "Confirm Reopen Mission submits { confirmed: true }"
      );

      await mounted.unmount();
    }
  );

  // 2. Uncertainty acknowledgement & context reset
  await runTest(
    "TaskRow: requires all 3 UNCERTAIN_OUTCOME acknowledgements and resets on mission/task switch",
    async () => {
      const retryCalls: Array<{ taskId: string; payload: TaskRetryRequest }> = [];
      const uncertainError = JSON.stringify({
        code: "UNCERTAIN_OUTCOME",
        reason: "Process interrupted mid-write",
        interruptedAt: "2026-12-01T01:00:00Z",
        sideEffectType: "write_file",
        requiresManualReconciliation: true,
      });

      const missionA = makeMission({
        id: "m_u1",
        status: "FAILED",
        tasks: [makeTask({ id: "t_u1", missionId: "m_u1", status: "FAILED", errorMessage: uncertainError })],
      });
      const taskA = missionA.tasks[0];
      const plannedA = makePlannedTask({ id: "t_u1" });

      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(TaskRow, {
          plannedTask: plannedA,
          runtimeTask: taskA,
          mission: missionA,
          isRetrying: false,
          isBusyWithOtherAction: false,
          onRetryTask: async (task, payload) => {
            retryCalls.push({ taskId: task.id, payload });
          },
        })
      );

      await clickElement(findButtonByText(mounted.container, "Review & Retry Uncertain Task"));
      const checkboxes = findAll(
        mounted.container,
        (el) => el.tagName === "INPUT" && el.type === "checkbox"
      );
      assertEqual(checkboxes.length, 3, "renders all 3 uncertain outcome checkboxes");

      // With 0, 1, or 2 checkboxes checked, Confirm Uncertain Retry stays disabled & does not invoke onRetryTask
      let confirmBtn = findButtonByText(mounted.container, "Confirm Uncertain Retry");
      assertEqual(confirmBtn.disabled, true, "disabled with 0/3 checks");

      await clickElement(checkboxes[0]);
      confirmBtn = findButtonByText(mounted.container, "Confirm Uncertain Retry");
      assertEqual(confirmBtn.disabled, true, "disabled with 1/3 checks");

      await clickElement(checkboxes[1]);
      confirmBtn = findButtonByText(mounted.container, "Confirm Uncertain Retry");
      assertEqual(confirmBtn.disabled, true, "disabled with 2/3 checks");
      await clickElement(confirmBtn);
      assertEqual(retryCalls.length, 0, "does not fire retry when incomplete");

      // Switching mission/task context resets confirmation & checkboxes
      const missionB = makeMission({
        id: "m_u2",
        status: "FAILED",
        tasks: [makeTask({ id: "t_u2", missionId: "m_u2", status: "FAILED", errorMessage: uncertainError })],
      });
      await mounted.rerender(
        React.createElement(TaskRow, {
          plannedTask: makePlannedTask({ id: "t_u2" }),
          runtimeTask: missionB.tasks[0],
          mission: missionB,
          isRetrying: false,
          isBusyWithOtherAction: false,
          onRetryTask: async (task, payload) => {
            retryCalls.push({ taskId: task.id, payload });
          },
        })
      );

      assert(
        mounted.container.textContent.includes("Review & Retry Uncertain Task"),
        "confirmation panel closed on mission/task switch"
      );

      // Re-open on missionB and check all 3 checkboxes -> enabled & fires payload
      await clickElement(findButtonByText(mounted.container, "Review & Retry Uncertain Task"));
      const checkboxesB = findAll(
        mounted.container,
        (el) => el.tagName === "INPUT" && el.type === "checkbox"
      );
      assert(checkboxesB.every((cb) => !cb.checked), "all 3 checkboxes reset to unchecked");

      for (const cb of checkboxesB) {
        await clickElement(cb);
      }
      const confirmBtnB = findButtonByText(mounted.container, "Confirm Uncertain Retry");
      assertEqual(confirmBtnB.disabled, false, "enabled when all 3 acknowledgements checked");
      await clickElement(confirmBtnB);

      assertEqual(retryCalls.length, 1, "fires onRetryTask once all 3 checked");
      assertEqual(retryCalls[0].taskId, "t_u2", "targets current task");
      assertEqual(retryCalls[0].payload.confirmed, true, "payload confirmed=true");
      assertEqual(retryCalls[0].payload.acknowledgedTaskId, "t_u2", "payload acknowledgedTaskId");
      assertEqual(
        retryCalls[0].payload.acknowledgedUncertainSideEffects,
        true,
        "payload acknowledgedUncertainSideEffects=true"
      );

      await mounted.unmount();
    }
  );

  // 3. Plan approval / reopen resets stale approval form state
  await runTest(
    "PlanApprovalCard: changing reopenCount or mission.id resets executionScope and approval errors",
    async () => {
      const mission0 = makeMission({
        id: "m_plan_reset",
        status: "PLANNING",
        approvedAt: undefined,
        planHash: undefined,
        workspaceRoot: undefined,
        executionScope: undefined,
        approvalAuditId: undefined,
        reopenCount: 0,
      });

      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(PlanApprovalCard, {
          mission: mission0,
          dag: makeDag({ missionId: "m_plan_reset", planHash: "hash_plan_reset" }),
          workspaceRoot: "/repo/project",
          onWorkspaceRootChange: () => {},
          trustStatus: { workspacePath: "/repo/project", trusted: true },
          isApproving: false,
          onCheckWorkspaceTrust: async (p) => ({ workspacePath: p, trusted: true }),
          onApprovePlan: async () => {
            throw new Error("Simulated stale approval rejection");
          },
        })
      );

      const select = findAll(mounted.container, (el) => el.tagName === "SELECT")[0];
      assertEqual(select.value, "read_only", "initial scope defaults to read_only");
      await setSelectValue(select, "full_execution");
      assertEqual(
        findAll(mounted.container, (el) => el.tagName === "SELECT")[0].value,
        "full_execution",
        "scope updated to full_execution"
      );

      const form = findAll(mounted.container, (el) => el.tagName === "FORM")[0];
      await submitForm(form);
      assert(
        mounted.container.textContent.includes("Simulated stale approval rejection"),
        "approval error displayed after rejected submit"
      );

      // Increment reopenCount (same mission) -> resets scope to read_only and clears error
      await mounted.rerender(
        React.createElement(PlanApprovalCard, {
          mission: { ...mission0, reopenCount: 1 },
          dag: makeDag({ missionId: "m_plan_reset", planHash: "hash_plan_reset" }),
          workspaceRoot: "/repo/project",
          onWorkspaceRootChange: () => {},
          trustStatus: { workspacePath: "/repo/project", trusted: true },
          isApproving: false,
          onCheckWorkspaceTrust: async (p) => ({ workspacePath: p, trusted: true }),
          onApprovePlan: async () => {},
        })
      );

      assertEqual(
        findAll(mounted.container, (el) => el.tagName === "SELECT")[0].value,
        "read_only",
        "reopenCount change resets executionScope to read_only"
      );
      assert(
        !mounted.container.textContent.includes("Simulated stale approval rejection"),
        "reopenCount change clears stale approvalError"
      );

      await mounted.unmount();
    }
  );

  // 4. Mission switching clears workspace trust & approval workspace root while ordinary rerenders preserve them
  await runTest(
    "Mission switching clears approvalWorkspaceRoot and trustCheckResult while ordinary rerenders preserve them",
    async () => {
      function MissionSwitchHarness({
        effectiveMissionId,
        tick,
      }: {
        effectiveMissionId: string;
        tick: number;
      }) {
        const [approvalWorkspaceRoot, setApprovalWorkspaceRoot] = useState("");
        const [trustCheckResult, setTrustCheckResult] =
          useState<WorkspaceTrustCheckResponse | null>(null);

        // Mirrors App.tsx selection-change useEffect dependency shape
        useEffect(() => {
          setApprovalWorkspaceRoot("");
          setTrustCheckResult(null);
        }, [effectiveMissionId]);

        const mission = makeMission({
          id: effectiveMissionId,
          status: "PLANNING",
          approvedAt: undefined,
          planHash: undefined,
          workspaceRoot: undefined,
          executionScope: undefined,
          approvalAuditId: undefined,
        });

        return React.createElement(
          "div",
          null,
          React.createElement("span", { id: "tick-marker" }, `tick:${tick}`),
          React.createElement(PlanApprovalCard, {
            mission,
            dag: makeDag({ missionId: effectiveMissionId, planHash: "hash_switch" }),
            workspaceRoot: approvalWorkspaceRoot,
            onWorkspaceRootChange: setApprovalWorkspaceRoot,
            trustStatus: trustCheckResult,
            isApproving: false,
            onCheckWorkspaceTrust: async (p) => {
              const res = { workspacePath: p, trusted: true };
              setTrustCheckResult(res);
              return res;
            },
            onApprovePlan: async (_id: string, _payload: MissionApprovalPayload) => {},
          })
        );
      }

      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(MissionSwitchHarness, { effectiveMissionId: "m_sw_1", tick: 1 })
      );

      const input = findAll(
        mounted.container,
        (el) => el.tagName === "INPUT" && el.type === "text"
      )[0];
      await setInputValue(input, "/tmp/trusted-ws");
      const verifyBtn = findButtonByText(mounted.container, "Verify Trust Status");
      assertEqual(verifyBtn.disabled, false, "Verify Trust Status enabled after typing workspaceRoot");
      await clickElement(verifyBtn);

      assertEqual(
        findAll(mounted.container, (el) => el.tagName === "INPUT" && el.type === "text")[0].value,
        "/tmp/trusted-ws",
        "workspace root input populated"
      );
      assert(
        mounted.container.textContent.includes("Trusted"),
        "trust badge rendered for current mission"
      );

      // Ordinary rerender (tick changes, same effectiveMissionId) preserves workspace & trust
      await mounted.rerender(
        React.createElement(MissionSwitchHarness, { effectiveMissionId: "m_sw_1", tick: 2 })
      );
      assertEqual(
        findAll(mounted.container, (el) => el.tagName === "INPUT" && el.type === "text")[0].value,
        "/tmp/trusted-ws",
        "ordinary rerender preserves approvalWorkspaceRoot"
      );
      assert(
        mounted.container.textContent.includes("Trusted"),
        "ordinary rerender preserves trustCheckResult"
      );

      // Switching effectiveMissionId clears both workspace root and trust status
      await mounted.rerender(
        React.createElement(MissionSwitchHarness, { effectiveMissionId: "m_sw_2", tick: 3 })
      );
      assertEqual(
        findAll(mounted.container, (el) => el.tagName === "INPUT" && el.type === "text")[0].value,
        "",
        "mission switch clears approvalWorkspaceRoot"
      );
      assert(
        !mounted.container.textContent.includes("Trusted"),
        "mission switch clears trustCheckResult"
      );

      await mounted.unmount();
    }
  );

  // 5. Approval-load error visible & execution remains fail-closed until approvals load
  await runTest(
    "Approval-load error renders visibly and keeps Execute Plan disabled until approvalsLoaded=true",
    async () => {
      const executeCalls: string[] = [];
      const mission = makeMission({ id: "m_err_gate", status: "PLANNING" });
      const dag = makeDag({ missionId: "m_err_gate" });

      function ApprovalGateHarness({
        approvalsError,
        approvalsLoaded,
      }: {
        approvalsError: string | null;
        approvalsLoaded: boolean;
      }) {
        const pendingFlag = resolveMissionPendingMicroApproval({
          mission,
          approvals: [],
          pendingMicroApprovals: {},
          approvalsLoaded,
        });
        assertEqual(
          canExecuteMission(mission, dag, { hasPendingMicroApproval: pendingFlag }),
          approvalsLoaded,
          "canExecuteMission matches approvalsLoaded when no pending approvals exist"
        );

        return React.createElement(
          "div",
          null,
          approvalsError
            ? React.createElement(
                "div",
                { className: "alert-box error" },
                "Approval State Load Error: ",
                approvalsError
              )
            : null,
          React.createElement(MissionExecutePanel, {
            mission,
            dag,
            hasPendingMicroApproval: pendingFlag,
            pendingApprovalNotices: [],
            unassignedApprovalNotices: [],
            otherMissionNoticeCount: 0,
            isExecuting: false,
            isCancelling: false,
            isReopening: false,
            isReplanning: false,
            executeSuccessMessage: null,
            executeError: null,
            cancelSuccessMessage: null,
            cancelError: null,
            reopenSuccessMessage: null,
            reopenError: null,
            replanError: null,
            onExecute: async (id) => {
              executeCalls.push(id);
            },
            onCancel: async () => {},
            onReopen: async () => {},
            onReplan: async () => {},
          })
        );
      }

      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(ApprovalGateHarness, {
          approvalsError: "Failed to load /api/approvals (HTTP 503)",
          approvalsLoaded: false,
        })
      );

      assert(
        mounted.container.textContent.includes(
          "Approval State Load Error: Failed to load /api/approvals (HTTP 503)"
        ),
        "approvalsError banner is visible"
      );
      assert(
        mounted.container.textContent.includes("Verifying pending micro-approval state"),
        "fail-closed verification message is visible"
      );
      const execBtnBlocked = findButtonByText(mounted.container, "Execute Plan");
      assertEqual(execBtnBlocked.disabled, true, "Execute Plan is disabled while approvalsLoaded=false");
      await clickElement(execBtnBlocked);
      assertEqual(executeCalls.length, 0, "clicking disabled Execute Plan does not call onExecute");

      // Once approvals load cleanly, error clears and Execute Plan becomes enabled
      await mounted.rerender(
        React.createElement(ApprovalGateHarness, {
          approvalsError: null,
          approvalsLoaded: true,
        })
      );

      assert(
        !mounted.container.textContent.includes("Approval State Load Error:"),
        "approvalsError banner clears after successful load"
      );
      const execBtnReady = findButtonByText(mounted.container, "Execute Plan");
      assertEqual(execBtnReady.disabled, false, "Execute Plan enabled once approvalsLoaded=true");
      await clickElement(execBtnReady);
      assertEqual(executeCalls.length, 1, "Execute Plan triggers onExecute once enabled");

      await mounted.unmount();
    }
  );

  // 6. Mission switch invalidates prior approval state and stays fail-closed if refresh fails
  await runTest(
    "Mission switch invalidates previously loaded approval state, stays fail-closed on refresh failure, and restores on success",
    async () => {
      const executeCalls: string[] = [];
      let nextRefreshShouldFail = false;

      function MissionApprovalLifecycleHarness({
        effectiveMissionId,
      }: {
        effectiveMissionId: string;
      }) {
        const [approvalsLoaded, setApprovalsLoaded] = useState(false);
        const [approvalsError, setApprovalsError] = useState<string | null>(null);
        const [refreshCounter, setRefreshCounter] = useState(0);

        const mission = makeMission({ id: effectiveMissionId, status: "PLANNING" });
        const dag = makeDag({ missionId: effectiveMissionId });

        const runApprovalRefresh = async () => {
          if (nextRefreshShouldFail) {
            setApprovalsLoaded(false);
            setApprovalsError("HTTP 503 Service Unavailable");
            return;
          }
          setApprovalsLoaded(true);
          setApprovalsError(null);
        };

        // Mirrors App.tsx context-change invalidation + refresh
        useEffect(() => {
          setApprovalsLoaded(false);
          setApprovalsError(null);
          void runApprovalRefresh();
        }, [effectiveMissionId, refreshCounter]);

        const pendingFlag = resolveMissionPendingMicroApproval({
          mission,
          approvals: [],
          pendingMicroApprovals: {},
          approvalsLoaded,
        });

        return React.createElement(
          "div",
          null,
          approvalsError
            ? React.createElement(
                "div",
                { className: "alert-box error" },
                "Approval State Load Error: ",
                approvalsError
              )
            : null,
          React.createElement(
            "button",
            {
              type: "button",
              onClick: () => setRefreshCounter((c) => c + 1),
            },
            "Retry Approval Refresh"
          ),
          React.createElement(MissionExecutePanel, {
            mission,
            dag,
            hasPendingMicroApproval: pendingFlag,
            pendingApprovalNotices: [],
            unassignedApprovalNotices: [],
            otherMissionNoticeCount: 0,
            isExecuting: false,
            isCancelling: false,
            isReopening: false,
            isReplanning: false,
            executeSuccessMessage: null,
            executeError: null,
            cancelSuccessMessage: null,
            cancelError: null,
            reopenSuccessMessage: null,
            reopenError: null,
            replanError: null,
            onExecute: async (id) => {
              executeCalls.push(id);
            },
            onCancel: async () => {},
            onReopen: async () => {},
            onReplan: async () => {},
          })
        );
      }

      // 1. Mission 1 loads approvals cleanly -> Execute Plan is enabled
      const mounted = await mountComponent(
        doc,
        createRoot,
        React.createElement(MissionApprovalLifecycleHarness, {
          effectiveMissionId: "m_ctx_1",
        })
      );
      assertEqual(
        findButtonByText(mounted.container, "Execute Plan").disabled,
        false,
        "Mission 1 Execute Plan enabled after approval load succeeds"
      );

      // 2. Switch to Mission 2 while approval refresh fails -> prior state invalidated & execution fail-closed
      nextRefreshShouldFail = true;
      await mounted.rerender(
        React.createElement(MissionApprovalLifecycleHarness, {
          effectiveMissionId: "m_ctx_2",
        })
      );

      assert(
        mounted.container.textContent.includes(
          "Approval State Load Error: HTTP 503 Service Unavailable"
        ),
        "Mission 2 shows approval-load error banner"
      );
      const execBlocked = findButtonByText(mounted.container, "Execute Plan");
      assertEqual(
        execBlocked.disabled,
        true,
        "Mission 2 Execute Plan stays disabled when approval refresh fails"
      );
      await clickElement(execBlocked);
      assertEqual(executeCalls.length, 0, "stale Mission 1 approvals cannot authorize Mission 2 execution");

      // 3. Successful refresh restores gate and clears error
      nextRefreshShouldFail = false;
      await clickElement(findButtonByText(mounted.container, "Retry Approval Refresh"));

      assert(
        !mounted.container.textContent.includes("Approval State Load Error:"),
        "approval-load error clears after successful refresh"
      );
      const execRestored = findButtonByText(mounted.container, "Execute Plan");
      assertEqual(execRestored.disabled, false, "Execute Plan restored after successful refresh");
      await clickElement(execRestored);
      assertEqual(executeCalls.join(","), "m_ctx_2", "restored gate executes Mission 2");

      await mounted.unmount();
    }
  );

  console.log(`\nStage 5.6 Increment 3 UI Results: ${passed}/${total} tests passed\n`);
}

runTests().catch((err) => {
  console.error("Stage 5.6 Increment 3 UI test suite failed:", err);
  process.exit(1);
});
