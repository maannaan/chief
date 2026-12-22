import { z } from "zod";
import {
  ROLE_CAPABILITIES,
  type ArtifactReference,
  type ExecutionScope,
  type Mission,
  type Task,
  type ToolName,
} from "@chief/types";
import { generateStructuredWithRepair, type LlmProvider } from "../llm/index.js";
import type { ExecutionInvocationResult } from "./engine.js";

export const MAX_SPECIALIST_STEPS = 8;
const MAX_UPSTREAM_SUMMARY_CHARS = 1500;
const MAX_TOTAL_UPSTREAM_CHARS = 6000;
const MAX_ARTIFACT_SUMMARY_CHARS = 600;
const MAX_TOTAL_ARTIFACT_CHARS = 4000;
const MAX_STEP_OUTPUT_CHARS = 2000;
const MAX_OUTPUT_SUMMARY_CHARS = 8000;

export const ALLOWED_TOOL_NAMES = [
  "list_directory",
  "read_file",
  "write_file",
  "search_files",
  "inspect_diff",
  "execute_approved_command",
  "run_approved_verification",
] as const;

export const ToolNameSchema = z.enum(ALLOWED_TOOL_NAMES);

export const TOOL_PARAM_SCHEMAS: Record<ToolName, z.ZodType<Record<string, unknown>>> = {
  list_directory: z.object({
    path: z.string().min(1).default("."),
  }),
  read_file: z.object({
    path: z.string().min(1),
  }),
  write_file: z.object({
    path: z.string().min(1),
    content: z.string(),
  }),
  search_files: z.object({
    path: z.string().min(1).default("."),
    query: z.string().min(1),
  }),
  inspect_diff: z.object({
    path: z.string().min(1).optional(),
  }),
  execute_approved_command: z.object({
    executable: z.literal("git"),
    args: z.array(z.string()).default([]),
    timeoutMs: z.number().int().positive().max(60000).optional(),
  }),
  run_approved_verification: z
    .object({
      profileId: z.string().min(1).optional(),
      executable: z.string().min(1).optional(),
      args: z.array(z.string()).optional(),
    })
    .refine((v) => Boolean(v.profileId || v.executable), {
      message: "Either 'profileId' or 'executable' is required for run_approved_verification.",
    }),
};

export const SpecialistStepDecisionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tool_call"),
    tool: ToolNameSchema,
    params: z.record(z.string(), z.unknown()),
    reasoning: z.string().max(1000).optional(),
  }),
  z.object({
    type: z.literal("complete"),
    outputSummary: z.string().min(1).max(MAX_OUTPUT_SUMMARY_CHARS),
  }),
]);

export type SpecialistStepDecision = z.infer<typeof SpecialistStepDecisionSchema>;

export interface SpecialistStepObservation {
  step: number;
  tool: ToolName;
  output: string;
}

export type SpecialistRunResult =
  | { status: "COMPLETED"; outputSummary: string }
  | { status: "WAITING_APPROVAL"; approvalId: string; tool: ToolName }
  | { status: "BLOCKED"; error: string }
  | { status: "ABORTED" };

export interface RunSpecialistTaskInput {
  mission: Mission;
  task: Task;
  upstreamTasks: Task[];
  upstreamArtifacts?: ArtifactReference[];
  workspaceRoot: string;
  executionScope: ExecutionScope;
  signal?: AbortSignal;
  initialSteps?: SpecialistStepObservation[];
  assertFenced: (actionDesc: string) => void;
  invokeTool: (input: {
    tool: ToolName;
    params: Record<string, unknown>;
  }) => Promise<ExecutionInvocationResult>;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + "\n...[truncated]";
}

export function validateToolParams(
  tool: ToolName,
  rawParams: Record<string, unknown>
): Record<string, unknown> {
  const schema = TOOL_PARAM_SCHEMAS[tool];
  if (!schema) {
    throw new Error(`Unsupported tool '${tool}'.`);
  }
  const parsed = schema.safeParse(rawParams);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((i) => `${i.path.join(".") || "params"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid parameters for tool '${tool}': ${issueSummary}`);
  }
  return parsed.data;
}

function getPermittedToolsForTask(role: Task["agentRole"], scope: ExecutionScope): ToolName[] {
  const roleTools = ROLE_CAPABILITIES[role] ?? [];
  const scopeSet: Set<ToolName> = (() => {
    switch (scope) {
      case "read_only":
        return new Set(["list_directory", "read_file", "search_files", "inspect_diff"]);
      case "workspace_write":
        return new Set(["list_directory", "read_file", "write_file", "search_files", "inspect_diff"]);
      case "verification_only":
        return new Set([
          "list_directory",
          "read_file",
          "search_files",
          "inspect_diff",
          "run_approved_verification",
          "execute_approved_command",
        ]);
      case "full_execution":
        return new Set(ALLOWED_TOOL_NAMES);
    }
  })();

  return roleTools.filter((t) => scopeSet.has(t));
}

function buildBoundedUpstreamContext(task: Task, upstreamTasks: Task[]): string {
  const depIds = new Set(task.dependencies ?? []);
  if (depIds.size === 0) {
    return "No upstream task dependencies.";
  }

  const doneDeps = upstreamTasks.filter((t) => depIds.has(t.id) && t.status === "DONE");
  if (doneDeps.length === 0) {
    return "No completed upstream task outputs.";
  }

  let totalChars = 0;
  const lines: string[] = [];
  for (const dep of doneDeps) {
    const summary = truncateText(
      dep.outputSummary?.trim() || "(completed without summary)",
      MAX_UPSTREAM_SUMMARY_CHARS
    );
    const block = `- [${dep.id} | ${dep.agentRole}] ${dep.title}: ${summary}`;
    if (totalChars + block.length > MAX_TOTAL_UPSTREAM_CHARS) {
      lines.push("- ...(additional upstream summaries omitted due to context budget)");
      break;
    }
    lines.push(block);
    totalChars += block.length;
  }

  return lines.join("\n");
}

function buildBoundedUpstreamArtifacts(upstreamArtifacts?: ArtifactReference[]): string {
  if (!upstreamArtifacts || upstreamArtifacts.length === 0) {
    return "No structured upstream artifacts.";
  }

  let totalChars = 0;
  const lines: string[] = [];
  for (const ref of upstreamArtifacts) {
    const location = ref.filePath
      ? `path=${ref.filePath}`
      : ref.contentRef
      ? `ref=${ref.contentRef}`
      : "inline";
    const summary = truncateText(ref.summary, MAX_ARTIFACT_SUMMARY_CHARS);
    const hashPrefix = ref.contentHash.slice(0, 12);
    const block = `- [${ref.artifactId}] task=${ref.taskId} producer=${ref.producingRole}/${ref.producingTool} type=${ref.artifactType} ${location} sha256=${hashPrefix} verification=${ref.verificationStatus}: ${summary}`;
    if (totalChars + block.length > MAX_TOTAL_ARTIFACT_CHARS) {
      lines.push("- ...(additional upstream artifacts omitted due to context budget)");
      break;
    }
    lines.push(block);
    totalChars += block.length;
  }

  return lines.join("\n");
}

/**
 * Bounded LLM-driven specialist task runner.
 * Enforces MAX_SPECIALIST_STEPS, strict tool schema validation, lease fencing,
 * and AbortSignal cancellation between every step.
 */
export class SpecialistRunner {
  constructor(private readonly llmProvider: LlmProvider) {}

  public async runTask(input: RunSpecialistTaskInput): Promise<SpecialistRunResult> {
    const {
      mission,
      task,
      upstreamTasks,
      upstreamArtifacts,
      executionScope,
      signal,
      initialSteps = [],
      assertFenced,
      invokeTool,
    } = input;

    if (task.status === "DONE" || task.status === "FAILED") {
      throw new Error(
        `Specialist cannot run task '${task.id}' in terminal status '${task.status}'.`
      );
    }

    const permittedTools = getPermittedToolsForTask(task.agentRole, executionScope);
    if (permittedTools.length === 0) {
      throw new Error(
        `No permitted tools available for role '${task.agentRole}' under scope '${executionScope}'.`
      );
    }

    const upstreamContext = buildBoundedUpstreamContext(task, upstreamTasks);
    const upstreamArtifactContext = buildBoundedUpstreamArtifacts(upstreamArtifacts);
    const stepHistory: SpecialistStepObservation[] = [...initialSteps];

    const systemPrompt = `You are CHIEF's '${task.agentRole}' specialist executing a single mission task.
You operate inside a strictly governed sandbox.

AVAILABLE TOOLS FOR THIS TASK (role=${task.agentRole}, scope=${executionScope}):
${permittedTools.map((t) => `- ${t}`).join("\n")}

RULES:
1. Respond with valid JSON conforming to SpecialistStepDecision:
   - Either {"type": "tool_call", "tool": "<tool_name>", "params": {...}, "reasoning": "..."}
   - Or {"type": "complete", "outputSummary": "<concise verifiable summary of work completed>"}
2. Propose only tools from the AVAILABLE TOOLS list above with valid parameters.
3. You have a hard maximum of ${MAX_SPECIALIST_STEPS} steps total for this task.
4. Never attempt path traversal, secret access, or unapproved commands.`;

    for (let step = initialSteps.length + 1; step <= MAX_SPECIALIST_STEPS; step++) {
      if (signal?.aborted) {
        return { status: "ABORTED" };
      }
      assertFenced(`specialist step ${step} model call`);

      const stepHistoryText =
        stepHistory.length === 0
          ? "No tool steps executed yet."
          : stepHistory
              .map(
                (s) =>
                  `Step ${s.step} [${s.tool}]:\n${truncateText(s.output, MAX_STEP_OUTPUT_CHARS)}`
              )
              .join("\n\n");

      const userPrompt = `MISSION OBJECTIVE: ${truncateText(mission.objective, 1000)}
TASK ID: ${task.id}
TASK TITLE: ${task.title}
TASK DESCRIPTION: ${truncateText(task.description, 2000)}
EXPECTED OUTPUT: ${truncateText(task.expectedOutput ?? "Complete the assigned task.", 1000)}
STEP BUDGET: Step ${step} of ${MAX_SPECIALIST_STEPS}

UPSTREAM COMPLETED TASK OUTPUTS:
${upstreamContext}

UPSTREAM ARTIFACTS (PROVENANCE):
${upstreamArtifactContext}

PRIOR STEPS IN THIS TASK:
${stepHistoryText}

Choose the next governed tool call or complete the task.`;

      const structured = await generateStructuredWithRepair<SpecialistStepDecision>(
        this.llmProvider,
        {
          systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
          schema: SpecialistStepDecisionSchema,
          schemaName: "SpecialistStepDecision",
          schemaDescription: "Next governed tool invocation or final task completion summary",
          temperature: 0.1,
          timeoutMs: 30000,
        },
        signal
      );

      if (signal?.aborted) {
        return { status: "ABORTED" };
      }
      assertFenced(`specialist step ${step} post-model check`);

      const decision = structured.data;
      if (decision.type === "complete") {
        return {
          status: "COMPLETED",
          outputSummary: truncateText(decision.outputSummary, MAX_OUTPUT_SUMMARY_CHARS),
        };
      }

      // Validate tool name and parameters strictly before governed invocation
      const validatedParams = validateToolParams(decision.tool, decision.params);

      const res = await invokeTool({
        tool: decision.tool,
        params: validatedParams,
      });

      if (signal?.aborted) {
        return { status: "ABORTED" };
      }

      if (res.status === "WAITING_APPROVAL") {
        return {
          status: "WAITING_APPROVAL",
          approvalId: res.approvalId ?? "",
          tool: decision.tool,
        };
      }

      if (res.status === "BLOCKED") {
        return {
          status: "BLOCKED",
          error: res.error ?? "Tool execution was blocked.",
        };
      }

      const rawOutput =
        typeof res.output === "string" ? res.output : JSON.stringify(res.output ?? "");
      stepHistory.push({
        step,
        tool: decision.tool,
        output: truncateText(rawOutput, MAX_STEP_OUTPUT_CHARS),
      });
    }

    throw new Error(
      `Specialist exceeded maximum step budget (${MAX_SPECIALIST_STEPS} steps) without completing task '${task.id}'.`
    );
  }
}
