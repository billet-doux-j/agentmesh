import { describe, expect, it } from 'vitest';
import {
  deriveWsUrl,
  extractConnectionFromHash,
  isLoopbackUrl,
  parseRuntimeInput,
} from '../src/lib/connection.js';
import { computeDagLayout } from '../src/lib/dag-layout.js';
import {
  formatCost,
  formatDuration,
  formatQuotaAmount,
  formatTokens,
  getProviderDisplayName,
  isTimestampStale,
} from '../src/lib/format.js';
import type { PlanNodeSummary } from '../src/lib/types.js';

function makeNode(
  nodeId: string,
  dependsOn: string[] = [],
): PlanNodeSummary {
  return {
    taskId: `task-${nodeId}`,
    nodeId,
    title: `Node ${nodeId}`,
    dependsOn,
    workspaceId: 'ws-1',
    workerId: 'dsh-desktop',
    modelId: 'deepseek-chat',
    taskType: 'coding',
    status: 'queued',
  };
}

describe('@agentmesh/desktop connection & security helpers', () => {
  it('accepts loopback URLs only and rejects remote origins', () => {
    expect(isLoopbackUrl('http://127.0.0.1:47821')).toBe(true);
    expect(isLoopbackUrl('http://localhost:47825')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:47821')).toBe(true);
    expect(isLoopbackUrl('https://evil.example.com:47821')).toBe(false);
    expect(isLoopbackUrl('http://192.168.1.5:47821')).toBe(false);
    expect(isLoopbackUrl('javascript:alert(1)')).toBe(false);
  });

  it('parses full daemon.runtime.json as well as raw Bearer token', () => {
    const jsonCfg = parseRuntimeInput(
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:49999',
        token: 'abcdef0123456789abcdef0123456789',
      }),
    );
    expect(jsonCfg.baseUrl).toBe('http://127.0.0.1:49999');
    expect(jsonCfg.wsUrl).toBe('ws://127.0.0.1:49999/ws');
    expect(jsonCfg.token).toBe('abcdef0123456789abcdef0123456789');

    const rawCfg = parseRuntimeInput(
      'Bearer 0123456789abcdef0123456789abcdef',
      'http://127.0.0.1:47821',
    );
    expect(rawCfg.baseUrl).toBe('http://127.0.0.1:47821');
    expect(rawCfg.token).toBe('0123456789abcdef0123456789abcdef');

    expect(() =>
      parseRuntimeInput(
        JSON.stringify({
          baseUrl: 'https://remote.attacker.test',
          token: 'abcdef0123456789',
        }),
      ),
    ).toThrow(/回环/);
  });

  it('extracts connection info from URL hash fragments', () => {
    const cfg = extractConnectionFromHash(
      '#token=deadbeef0011223344',
      'http://127.0.0.1:47821',
    );
    expect(cfg).not.toBeNull();
    expect(cfg?.baseUrl).toBe('http://127.0.0.1:47821');
    expect(cfg?.wsUrl).toBe('ws://127.0.0.1:47821/ws');
    expect(cfg?.token).toBe('deadbeef0011223344');
    expect(cfg?.source).toBe('hash');

    expect(deriveWsUrl('http://127.0.0.1:47821/')).toBe(
      'ws://127.0.0.1:47821/ws',
    );
  });
});

describe('@agentmesh/desktop DAG layout engine', () => {
  it('lays out diamond DAG (A -> B/C parallel -> D) into 3 clean columns with 4 edges', () => {
    const layout = computeDagLayout([
      makeNode('A'),
      makeNode('B', ['A']),
      makeNode('C', ['A']),
      makeNode('D', ['B', 'C']),
    ]);

    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges).toHaveLength(4);

    const byId = new Map(layout.nodes.map((n) => [n.node.nodeId, n]));
    expect(byId.get('A')?.layer).toBe(0);
    expect(byId.get('B')?.layer).toBe(1);
    expect(byId.get('C')?.layer).toBe(1);
    expect(byId.get('D')?.layer).toBe(2);

    // Column X coordinates strictly increase left-to-right
    expect(byId.get('A')!.x).toBeLessThan(byId.get('B')!.x);
    expect(byId.get('B')!.x).toBe(byId.get('C')!.x);
    expect(byId.get('B')!.x).toBeLessThan(byId.get('D')!.x);

    // B and C do not overlap vertically
    expect(byId.get('B')!.y + byId.get('B')!.height).toBeLessThan(
      byId.get('C')!.y,
    );

    // Every edge has valid cubic Bezier path
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M \d+/);
      expect(edge.path).toContain(' C ');
    }
  });

  it('handles empty graphs and cycle-safe fallback without throwing', () => {
    const empty = computeDagLayout([]);
    expect(empty.nodes).toHaveLength(0);
    expect(empty.edges).toHaveLength(0);

    const cyclic = computeDagLayout([
      makeNode('X', ['Y']),
      makeNode('Y', ['X']),
    ]);
    expect(cyclic.nodes).toHaveLength(2);
    expect(cyclic.edges).toHaveLength(2);
  });
});

describe('@agentmesh/desktop formatting helpers', () => {
  it('formats currency, quotas, tokens, durations, and staleness accurately', () => {
    expect(formatCost(1.25, 'CNY')).toBe('¥1.25');
    expect(formatCost(12.5, 'USD')).toBe('$12.50');
    expect(formatQuotaAmount(88.5, 'credits')).toBe('88.5 积分');
    expect(formatTokens(1500)).toBe('1.5K');
    expect(formatTokens(2_450_000)).toBe('2.45M');
    expect(formatDuration(450)).toBe('450ms');
    expect(formatDuration(65_000)).toBe('1m 5s');
    expect(getProviderDisplayName('workbuddy-cn')).toBe('WorkBuddy 反代池');

    const now = Date.parse('2026-12-05T10:00:00.000Z');
    expect(isTimestampStale('2026-12-05T09:58:00.000Z', 5 * 60_000, now)).toBe(
      false,
    );
    expect(isTimestampStale('2026-12-05T09:50:00.000Z', 5 * 60_000, now)).toBe(
      true,
    );
  });
});
