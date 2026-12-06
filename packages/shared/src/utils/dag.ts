export interface DagNodeLike {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

export interface DagValidationResult {
  readonly valid: boolean;
  readonly topologicalOrder: string[];
  readonly errors: string[];
  readonly cycleNodeIds: string[];
}

/**
 * Validates that a list of DAG nodes has unique IDs, all declared dependencies exist,
 * no self-dependencies occur, and the dependency graph is acyclic (Kahn's algorithm).
 */
export function validateDagNodes(nodes: readonly DagNodeLike[]): DagValidationResult {
  const errors: string[] = [];
  const nodeIds = new Set<string>();
  const duplicates = new Set<string>();

  for (const node of nodes) {
    if (nodeIds.has(node.id)) {
      duplicates.add(node.id);
    } else {
      nodeIds.add(node.id);
    }
  }

  for (const dup of duplicates) {
    errors.push(`Duplicate DAG node id: "${dup}"`);
  }

  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of nodeIds) {
    dependents.set(id, []);
    inDegree.set(id, 0);
  }

  for (const node of nodes) {
    if (duplicates.has(node.id)) {
      continue;
    }
    const seenDeps = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.id) {
        errors.push(`DAG node "${node.id}" cannot depend on itself`);
        continue;
      }
      if (!nodeIds.has(dep)) {
        errors.push(`DAG node "${node.id}" depends on unknown node "${dep}"`);
        continue;
      }
      if (seenDeps.has(dep)) {
        continue;
      }
      seenDeps.add(dep);
      dependents.get(dep)?.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      topologicalOrder: [],
      errors,
      cycleNodeIds: [],
    };
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
    }
  }

  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    topologicalOrder.push(current);

    for (const next of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  if (topologicalOrder.length !== nodeIds.size) {
    const cycleNodeIds = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id);
    errors.push(`Cycle detected involving DAG nodes: ${cycleNodeIds.join(', ')}`);
    return {
      valid: false,
      topologicalOrder: [],
      errors,
      cycleNodeIds,
    };
  }

  return {
    valid: true,
    topologicalOrder,
    errors: [],
    cycleNodeIds: [],
  };
}
