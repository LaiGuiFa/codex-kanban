export type GitMode = 'staged' | 'unstaged' | 'untracked'
export interface GitStat { added: number | null; deleted: number | null }
export interface GitFile {
  path: string
  oldPath?: string
  index: string
  worktree: string
  untracked: boolean
  unavailable?: boolean
  staged?: GitStat
  unstaged?: GitStat
}
export interface GitOverview {
  root: string
  branch: string
  head: string | null
  files: GitFile[]
  truncated: boolean
}
export interface GitPatch { text: string; truncated: boolean; binary: boolean }
