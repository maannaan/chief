import { z } from "zod";
import type { MissionPlan, PlannedTask, DagMetadata } from "@chief/types";
import { type LlmProvider, generateStructuredWithRepair } from "../llm/index.js";
import { validateAndOrderDag, PlanValidationError } from "./dag.js";

export const PlannedTaskSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().min(1).max(255),
  description: z.string().min(1).max(5000),
  agentRole: z.enum(["researcher", "engineer", "reviewer"]),
  dependencies: z.array(z.string()).default([]),
  expectedOutput: z.string().min(1).max(5000),
});

export const MissionPlanSchema = z.object({
  title: z.string().min(1).max(255),
  objective: z.string().min(1).max(5000),
  summary: z.string().min(1).max(5000),
  tasks: z.array(PlannedTaskSchema).min(1).max(20),
});

export interface ValidatedMissionPlan extends MissionPlan {
  dag: DagMetadata;
}

export interface PlanObjectiveInput {
  objective: string;
  title?: string;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  planningContext?: Record<string, unknown>;
}

/**
 * MissionPlanner decomposes high-level mission objectives into validated,
 * dependency-ordered Directed Acyclic Graphs (DAGs) using LLM structured output.
 */
export class MissionPlanner {
  constructor(private readonly llmProvider: LlmProvider) {}

  public async planObjective(
    input: PlanObjectiveInput,
    signal?: AbortSignal
  ): Promise<ValidatedMissionPlan> {
    if (!input.objective || typeof input.objective !== "string" || !input.objective.trim()) {
      throw new PlanValidationError("A non-empty mission objective is required for planning.");
    }

    const trimmedObjective = input.objective.trim();
    const suggestedTitle = input.title?.trim();

    const systemPrompt = `You are CHIEF's Autonomous Mission Planning Engine.
Your responsibility is to decompose a substantive mission objective into a structured, dependency-aware Directed Acyclic Graph (DAG) of discrete tasks.

RULES & SPECIALIST ROLES:
1. Break down the objective into actionable, logical tasks assigned to specialist roles:
   - 'researcher': codebase exploration, dependency analysis, log analysis, information gathering.
   - 'engineer': code implementation, package modifications, file updates, refactoring.
   - 'reviewer': automated testing, verification, security inspection, exit-code validation.
2. Explicitly specify concise task IDs (e.g. 'task_research', 'task_engineer', 'task_verify').
3. Specify 'dependencies' as an array of prerequisite task IDs that must complete before this task can run.
4. Tasks with no prerequisites MUST have an empty dependencies array: [].
5. Under NO circumstances create self-dependencies or dependency cycles (A -> B -> A).
6. Specify a concrete, verifiable 'expectedOutput' for every task.
7. Provide a concise 'summary' explaining the execution strategy.
8. Keep the plan between 1 and 20 tasks.

Output valid JSON conforming strictly to schema 'MissionPlan'. Do not include extra commentary.`;

    const historyContext =
      input.history && input.history.length > 0
        ? `\nPRIOR CONVERSATION CONTEXT:\n` +
          input.history
            .slice(-6)
            .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
            .join("\n") +
          "\n"
        : "";

    const userPrompt = `MISSION OBJECTIVE:
${trimmedObjective}
${suggestedTitle ? `SUGGESTED TITLE: ${suggestedTitle}\n` : ""}${historyContext}${
      input.planningContext
        ? `CONTEXT METADATA: ${JSON.stringify(input.planningContext)}\n`
        : ""
    }
Please generate the comprehensive DAG mission plan.`;

    const structuredResponse = await generateStructuredWithRepair<MissionPlan>(
      this.llmProvider,
      {
        systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
        schema: MissionPlanSchema,
        schemaName: "MissionPlan",
        schemaDescription: "Structured DAG task plan for autonomous mission execution",
        temperature: 0.1,
        timeoutMs: 30000,
      },
      signal
    );

    const rawPlan = structuredResponse.data;

    // Strict DAG validation and cycle detection
    const { orderedTasks, dag } = validateAndOrderDag(rawPlan.tasks);

    return {
      title: suggestedTitle || rawPlan.title,
      objective: rawPlan.objective || trimmedObjective,
      summary: rawPlan.summary,
      tasks: orderedTasks,
      dag,
    };
  }
}
