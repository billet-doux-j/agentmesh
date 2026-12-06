import { describe, expect, it } from 'vitest';
import { validateDagNodes } from '../src/index.js';

describe('validateDagNodes', () => {
  it('returns valid topological order for a diamond DAG', () => {
    const res = validateDagNodes([
      { id: 'A', dependsOn: [] },
      { id: 'B', dependsOn: ['A'] },
      { id: 'C', dependsOn: ['A'] },
      { id: 'D', dependsOn: ['B', 'C'] },
    ]);

    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.topologicalOrder[0]).toBe('A');
    expect(res.topologicalOrder[3]).toBe('D');
    expect(res.topologicalOrder).toHaveLength(4);
  });

  it('deduplicates repeated dependency edges cleanly', () => {
    const res = validateDagNodes([
      { id: 'A', dependsOn: [] },
      { id: 'B', dependsOn: ['A', 'A'] },
    ]);

    expect(res.valid).toBe(true);
    expect(res.topologicalOrder).toEqual(['A', 'B']);
  });

  it('rejects duplicate node IDs', () => {
    const res = validateDagNodes([
      { id: 'A', dependsOn: [] },
      { id: 'A', dependsOn: [] },
    ]);

    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('Duplicate DAG node id');
  });

  it('rejects missing dependencies and self-loops', () => {
    const res = validateDagNodes([
      { id: 'A', dependsOn: ['A'] },
      { id: 'B', dependsOn: ['MISSING'] },
    ]);

    expect(res.valid).toBe(false);
    expect(res.errors).toHaveLength(2);
  });

  it('detects 3-node cycles and reports participating nodes', () => {
    const res = validateDagNodes([
      { id: 'root', dependsOn: [] },
      { id: 'x', dependsOn: ['root', 'z'] },
      { id: 'y', dependsOn: ['x'] },
      { id: 'z', dependsOn: ['y'] },
    ]);

    expect(res.valid).toBe(false);
    expect(res.cycleNodeIds.sort()).toEqual(['x', 'y', 'z']);
  });
});
