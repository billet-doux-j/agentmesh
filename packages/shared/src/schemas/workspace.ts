import { z } from 'zod';

export const WorkspaceKindSchema = z.enum(['whitelist', 'discovered']);
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>;

export const WorkspaceConcurrencyModeSchema = z.enum([
  'git-worktree',
  'serial-lock',
]);
export type WorkspaceConcurrencyMode = z.infer<typeof WorkspaceConcurrencyModeSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  kind: WorkspaceKindSchema,
  parentRootId: z.string().min(1).optional(),
  isGitRepo: z.boolean(),
  defaultBranch: z.string().min(1).optional(),
  concurrencyMode: WorkspaceConcurrencyModeSchema,
  techStack: z.array(z.string().min(1)).default([]),
  description: z.string().optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const AuthorizedRootSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  autoScan: z.boolean().default(true),
  allowCreateSubdir: z.boolean().default(true),
  maxDepth: z.number().int().min(1).max(3).default(1),
  createdAt: z.string().datetime({ offset: true }),
});
export type AuthorizedRoot = z.infer<typeof AuthorizedRootSchema>;

export const EnsureWorkspaceInputSchema = z.object({
  parentRootId: z.string().min(1),
  dirName: z
    .string()
    .min(1)
    .max(120)
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
      'dirName must be a single safe directory name without path separators',
    ),
  initGit: z.boolean().default(true),
  description: z.string().max(500).optional(),
});
export type EnsureWorkspaceInput = z.infer<typeof EnsureWorkspaceInputSchema>;
