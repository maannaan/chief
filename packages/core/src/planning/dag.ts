import type { PlannedTask, DagMetadata } from "@chief/types";

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanValidationError";
  }
}

export interface ValidatedDagResult {
  orderedTasks: PlannedTask[];
  dag: DagMetadata;
}

export const MIN_TASK_COUNT = 1;
export const MAX_TASK_COUNT = 20;

/**
 * Validates a structured task plan as a strict Directed Acyclic Graph (DAG).
 *
 * Checks:
 * 1. Task count limits (1 to 20 tasks).
 * 2. Unique task IDs.
 * 3. Valid dependency references (all dependencies must point to defined tasks).
 * 4. Self-dependency rejection (task cannot depend on itself).
 * 5. Cycle detection via 3-color Depth-First Search (DFS).
 * 6. Computes topological levels and deterministic sequence order.
 */
export function validateAndOrderDag(
  tasks: PlannedTask[],
  options?: { minTasks?: number; maxTasks?: number }
): ValidatedDagResult {
  const minTasks = options?.minTasks ?? MIN_TASK_COUNT;
  const maxTasks = options?.maxTasks ?? MAX_TASK_COUNT;

  if (!Array.isArray(tasks) || tasks.length < minTasks) {
    throw new PlanValidationError(
      `Plan must contain at least ${minTasks} task(s). Received: ${tasks?.length ?? 0}.`
    );
  }

  if (tasks.length > maxTasks) {
    throw new PlanValidationError(
      `Plan exceeds the maximum allowable limit of ${maxTasks} tasks. Received: ${tasks.length}.`
    );
  }

  // 1. Validate unique IDs and required string properties
  const taskMap = new Map<string, PlannedTask>();
  const taskIds = new Set<string>();

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];

    if (!t.id || typeof t.id !== "string" || !t.id.trim()) {
      throw new PlanValidationError(`Task #${i + 1} has an invalid or empty ID.`);
    }

    const trimmedId = t.id.trim();
    if (taskIds.has(trimmedId)) {
      throw new PlanValidationError(`Duplicate task ID detected: '${trimmedId}'.`);
    }

    if (!t.title || typeof t.title !== "string" || !t.title.trim()) {
      throw new PlanValidationError(`Task '${trimmedId}' must have a non-empty title.`);
    }

    if (!t.description || typeof t.description !== "string" || !t.description.trim()) {
      throw new PlanValidationError(`Task '${trimmedId}' must have a non-empty description.`);
    }

    if (!t.expectedOutput || typeof t.expectedOutput !== "string" || !t.expectedOutput.trim()) {
      throw new PlanValidationError(`Task '${trimmedId}' must specify expected output.`);
    }

    const normalizedTask: PlannedTask = {
      ...t,
      id: trimmedId,
      title: t.title.trim(),
      description: t.description.trim(),
      dependencies: Array.isArray(t.dependencies)
        ? t.dependencies.map((d) => d.trim()).filter(Boolean)
        : [],
      expectedOutput: t.expectedOutput.trim(),
    };

    taskIds.add(trimmedId);
    taskMap.set(trimmedId, normalizedTask);
  }

  // 2. Validate dependency references and self-dependencies
  const edges: Array<{ from: string; to: string }> = [];

  for (const [id, task] of taskMap.entries()) {
    const seenDeps = new Set<string>();

    for (const depId of task.dependencies) {
      if (depId === id) {
        throw new PlanValidationError(`Task '${id}' has a self-dependency.`);
      }

      if (!taskMap.has(depId)) {
        throw new PlanValidationError(
          `Task '${id}' references non-existent dependency '${depId}'.`
        );
      }

      if (seenDeps.has(depId)) {
        throw new PlanValidationError(
          `Task '${id}' contains duplicate dependency on '${depId}'.`
        );
      }
      seenDeps.add(depId);

      // Edge: depId must finish before id can run (depId -> id)
      edges.push({ from: depId, to: id });
    }
  }

  // 3. Cycle Detection using 3-Color DFS
  // 0: UNVISITED, 1: VISITING (in current recursion path), 2: VISITED
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of taskIds) {
    color.set(id, 0);
  }

  const pathStack: string[] = [];

  function dfs(currentId: string) {
    color.set(currentId, 1);
    pathStack.push(currentId);

    const task = taskMap.get(currentId)!;
    for (const depId of task.dependencies) {
      const depColor = color.get(depId);

      if (depColor === 1) {
        const cycleStartIndex = pathStack.indexOf(depId);
        const cyclePath = pathStack.slice(cycleStartIndex).concat(depId);
        throw new PlanValidationError(
          `Dependency cycle detected: ${cyclePath.join(" -> ")}.`
        );
      }

      if (depColor === 0) {
        dfs(depId);
      }
    }

    pathStack.pop();
    color.set(currentId, 2);
  }

  for (const id of taskIds) {
    if (color.get(id) === 0) {
      dfs(id);
    }
  }

  // 4. Compute Topological Levels (Kahn's / Level by level)
  // in-degree based on dependencies: how many dependencies a task has
  const remainingDepsCount = new Map<string, number>();
  // dependents map: who depends on this task (from -> to)
  const dependentsMap = new Map<string, string[]>();

  for (const id of taskIds) {
    remainingDepsCount.set(id, taskMap.get(id)!.dependencies.length);
    dependentsMap.set(id, []);
  }

  for (const edge of edges) {
    dependentsMap.get(edge.from)!.push(edge.to);
  }

  const topologicalLevels: string[][] = [];
  const orderedIds: string[] = [];

  let currentLevel: string[] = [];
  for (const [id, count] of remainingDepsCount.entries()) {
    if (count === 0) {
      currentLevel.push(id);
    }
  }

  // Sort within level for deterministic ordering
  currentLevel.sort();

  while (currentLevel.length > 0) {
    topologicalLevels.push(currentLevel);
    orderedIds.push(...currentLevel);

    const nextLevel: string[] = [];
    for (const completedId of currentLevel) {
      for (const dependentId of dependentsMap.get(completedId)!) {
        const currentRemaining = remainingDepsCount.get(dependentId)! - 1;
        remainingDepsCount.set(dependentId, currentRemaining);
        if (currentRemaining === 0) {
          nextLevel.push(dependentId);
        }
      }
    }

    nextLevel.sort();
    currentLevel = nextLevel;
  }

  if (orderedIds.length !== taskIds.size) {
    throw new PlanValidationError("Unable to compute complete topological ordering for DAG.");
  }

  const orderedTasks = orderedIds.map((id) => taskMap.get(id)!);

  return {
    orderedTasks,
    dag: {
      nodeCount: taskIds.size,
      edgeCount: edges.length,
      topologicalLevels,
      edges,
    },
  };
}
