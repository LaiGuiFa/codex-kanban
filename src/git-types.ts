export type GitMode = 'staged' | 'unstaged' | 'untracked'
export interface GitBranches {
  state: 'ready' | 'non_git' | 'unborn' | 'detached'
  currentBranch: string | null
  branches: string[]
}
export type GitFileBaselineStatus = 'task_new' | 'task_modified' | 'preexisting'
export interface GitStat { added: number | null; deleted: number | null }
export interface GitBaselineEntry {
  path: string
  index: string
  worktree: string
  untracked: boolean
  signature: string
}
export interface GitBaseline {
  capturedAt: number
  branch: string
  head: string | null
  files: GitBaselineEntry[]
}
export interface GitFile {
  path: string
  oldPath?: string
  index: string
  worktree: string
  untracked: boolean
  unavailable?: boolean
  staged?: GitStat
  unstaged?: GitStat
  baselineStatus?: GitFileBaselineStatus
}
export interface GitOverview {
  root: string
  branch: string
  head: string | null
  files: GitFile[]
  truncated: boolean
  baseline?: {
    capturedAt: number
    branch: string
    head: string | null
    preexistingCount: number
    taskChangedCount: number
  }
}
export interface GitPatch { text: string; truncated: boolean; binary: boolean; version?: string }
