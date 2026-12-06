export const AGENTMESH_PROTOCOL_VERSION = '0.1.0' as const;

export const DEFAULT_DAEMON_HOST = '127.0.0.1' as const;
export const DEFAULT_DAEMON_PORT = 47821 as const;
export const DEFAULT_DSH_BRIDGE_HOST = '127.0.0.1' as const;
export const DEFAULT_DSH_BRIDGE_PORT = 47822 as const;

export const TASK_TYPES = [
  'coding',
  'refactor',
  'bugfix',
  'unit-test',
  'docs',
  'lint',
  'review',
  'research',
  'custom',
] as const;

export const CAPABILITY_TAGS = [
  'coding',
  'refactor',
  'test',
  'docs',
  'fast',
  'reasoning',
  'vision',
  'long-context',
  'agentic',
] as const;

export const COST_TIERS = ['free', 'low', 'medium', 'high'] as const;

export const COST_TIER_RANK: Record<(typeof COST_TIERS)[number], number> = {
  free: 0,
  low: 1,
  medium: 2,
  high: 3,
};

export const SENSITIVE_DIR_NAMES = [
  '.ssh',
  '.dsh',
  '.gemini',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.docker',
  'workbuddy-vault',
] as const;

export const SENSITIVE_WINDOWS_ROOTS = [
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
] as const;

export const SENSITIVE_FILE_NAMES = [
  '.credentials.yaml',
  '.credentials.yml',
  '.env',
  'id_rsa',
  'id_ed25519',
] as const;
