import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { BoardError } from './store.ts'
import type { GitBaseline, GitBaselineEntry, GitBranches, GitFile, GitMode, GitOverview, GitPatch, GitStat } from '../src/git-types.ts'

const MAX_DIFF_BYTES = 128 * 1024
const MAX_DIFF_LINES = 2000
const MAX_FILES = 500
const MAX_SIGNATURE_BYTES = 256 * 1024
const normalized = (path: string) => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path)
interface Repository { root: string; filterOverrides: string[] }

// 只传固定 Git 子命令，不经过 shell；清除调用环境中的仓库/配置覆盖。
function gitRaw(repository: Repository, args: string[], cap = 1024 * 1024, allowTruncated = false, allowEmpty = false, allowDiff = false): Promise<{ buffer: Buffer; truncated: boolean }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  return new Promise((done, reject) => {
    try {
      execFile('git', ['--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotePath=false', '-c', 'color.ui=false', ...repository.filterOverrides, ...args], { cwd: repository.root, env, shell: false, windowsHide: true, timeout: 5000, maxBuffer: cap, encoding: 'buffer' }, (error, stdout) => {
        const code = (error as { code?: string | number } | null)?.code
        const truncated = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        if (error && !(truncated && allowTruncated) && !(allowEmpty && code === 1 && stdout.length === 0) && !(allowDiff && code === 1)) {
          reject(new BoardError(truncated ? 413 : 400, 'git_read', truncated ? '变更列表过大，请在本地 Git 工具中查看。' : '无法读取 Git 仓库，请确认目录、Git 安装、仓库权限和状态。')); return
        }
        done({ buffer: Buffer.from(stdout).subarray(0, cap), truncated })
      })
    } catch {
      reject(new BoardError(400, 'git_read', '无法读取 Git 仓库，请确认目录、Git 安装、仓库权限和状态。'))
    }
  })
}

async function git(repository: Repository, args: string[], cap = 1024 * 1024, allowTruncated = false, allowEmpty = false, allowDiff = false): Promise<{ text: string; truncated: boolean }> {
  const { buffer, truncated } = await gitRaw(repository, args, cap, allowTruncated, allowEmpty, allowDiff)
  return { text: buffer.toString('utf8'), truncated }
}

async function repository(path: string) {
  if (!path || !isAbsolute(path)) throw new BoardError(400, 'git_project', '请为项目设置 Git 仓库根目录的绝对路径。')
  let root: string
  try { root = await realpath(path) } catch { throw new BoardError(400, 'git_project', '项目目录不存在或无法访问。') }
  const repository: Repository = { root, filterOverrides: [] }
  // --no-textconv 不会禁止 clean/process filter；显式清空所有本地过滤器命令。
  const filters = (await git(repository, ['config', '--null', '--name-only', '--get-regexp', '^filter[.].*[.](clean|smudge|process|required)$'], 64 * 1024, false, true)).text.split('\0').filter(Boolean)
  repository.filterOverrides = filters.flatMap((key) => ['-c', `${key}=${key.toLowerCase().endsWith('.required') ? 'false' : ''}`])
  const top = (await git(repository, ['rev-parse', '--show-toplevel'])).text.trim()
  if (!top || normalized(await realpath(top)) !== normalized(root)) throw new BoardError(400, 'git_root', '项目目录必须是 Git 工作区根目录，不能借用上级仓库。')
  return repository
}

// 分支识别也支持仓库内的项目子目录；没有 Git 标记时不依赖 Git 安装。
// 保留损坏的 .git 为读取错误，不能将其降级成非 Git 项目后绕过校验。
export async function projectGitBranches(path: string): Promise<GitBranches> {
  const nonGit: GitBranches = { state: 'non_git', currentBranch: null, branches: [] }
  if (!path) return nonGit
  if (!isAbsolute(path)) throw new BoardError(400, 'git_project', '请为项目设置已有目录的绝对路径。')
  let root: string
  try {
    root = await realpath(path)
    if (!(await lstat(root)).isDirectory()) throw new Error('not directory')
  } catch { throw new BoardError(400, 'git_project', '项目目录不存在或无法访问，请检查项目设置。') }
  const exists = async (path: string) => {
    try { await lstat(path); return true }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new BoardError(400, 'git_read', '无法读取 Git 信息，请检查项目目录和仓库权限。')
    }
  }
  let current = root
  while (!await exists(join(current, '.git'))) {
    // 裸仓库没有 .git 目录，但不能作为普通项目执行。
    if (await exists(join(current, 'HEAD')) && await exists(join(current, 'objects')) && await exists(join(current, 'refs'))) break
    const parent = dirname(current)
    if (parent === current) return nonGit
    current = parent
  }
  const repo: Repository = { root, filterOverrides: [] }
  const top = (await git(repo, ['rev-parse', '--show-toplevel'])).text.trim()
  if (!top || normalized(await realpath(top)) !== normalized(current)) {
    throw new BoardError(400, 'git_read', '无法读取指定 Git 仓库，Git 返回了其他仓库目录。请人工检查项目的 .git 状态。')
  }
  if ((await git(repo, ['rev-parse', '--is-inside-work-tree'])).text.trim() !== 'true') {
    throw new BoardError(400, 'git_worktree', '项目目录不是 Git 工作区，请人工设置可用的工作区目录。')
  }
  const readHead = async () => (await git(repo, ['symbolic-ref', '--quiet', 'HEAD'], 4096, false, true)).text.replace(/\r?\n$/, '')
  const headRef = await readHead()
  if (headRef && !headRef.startsWith('refs/heads/')) throw new BoardError(400, 'git_read', 'HEAD 未指向本地分支，请人工修复仓库状态。')
  const branches = (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).text
    .split('\n').filter(Boolean).map((ref) => ref.slice('refs/heads/'.length))
  const head = (await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 4096, false, true)).text.trim()
  if (headRef !== await readHead()) throw new BoardError(409, 'git_changed', '读取期间当前分支已变化，请刷新分支信息后重试。')
  const currentBranch = headRef ? headRef.slice('refs/heads/'.length) : null
  if (!head && (!currentBranch || branches.includes(currentBranch))) throw new BoardError(400, 'git_read', '无法读取当前分支的提交，请人工检查仓库状态。')
  return { state: !head ? 'unborn' : currentBranch ? 'ready' : 'detached', currentBranch, branches }
}

export async function assertTaskBranch(path: string, targetBranch: string | undefined, execution = true): Promise<GitBranches> {
  const info = await projectGitBranches(path)
  if (info.state === 'non_git') {
    if (targetBranch !== undefined) throw new BoardError(409, 'git_branch_missing', `任务绑定分支「${targetBranch}」，但项目已无法识别为 Git 仓库。请人工检查目录或调整未执行任务的设置。`)
    return info
  }
  if (targetBranch !== undefined && !info.branches.includes(targetBranch)) {
    throw new BoardError(409, 'git_branch_missing', `目标本地分支「${targetBranch}」不存在或已删除。请人工恢复分支，或调整尚未执行任务的分支设置。`)
  }
  if (!execution) return info
  if (info.state === 'unborn') throw new BoardError(409, 'git_unborn', 'Git 仓库当前分支尚无提交，无法执行。请人工准备已有提交的本地分支，再编辑任务确认目标分支。')
  if (info.state === 'detached') throw new BoardError(409, 'git_detached', 'Git 仓库处于分离 HEAD，无法执行。请人工切换到任务目标本地分支后重试。')
  if (targetBranch === undefined) throw new BoardError(409, 'git_branch_required', '任务尚未绑定目标分支（旧任务也需确认）。请打开编辑任务，明确确认并保存目标分支后重试；不会自动采用当前分支。')
  if (info.currentBranch !== targetBranch) throw new BoardError(409, 'git_branch_mismatch', `当前分支「${info.currentBranch}」与任务目标分支「${targetBranch}」不一致，已阻止执行。请人工切换分支，或调整尚未执行任务的分支设置后重试。`)
  return info
}

function validPath(path: string) {
  if (!path || path.length > 4096 || isAbsolute(path) || /[\x00\\:]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new BoardError(400, 'git_path', '文件路径无效。')
}

// 禁止通过符号链接或 junction 读取项目以外的内容；删除文件检查仍存在的父目录。
async function checkedPath(root: string, path: string) {
  validPath(path)
  let current = root
  for (const part of path.split('/')) {
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new BoardError(400, 'git_link', '首版不预览符号链接或 junction 中的文件。')
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error }
  }
  return resolve(root, path)
}

function stats(text: string) {
  const result = new Map<string, GitStat>()
  const tokens = text.split('\0')
  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index]
    const first = token.indexOf('\t'), second = token.indexOf('\t', first + 1)
    if (first < 0 || second < 0) continue
    const added = token.slice(0, first), deleted = token.slice(first + 1, second)
    let path = token.slice(second + 1)
    if (!path) { index++; path = tokens[++index] }
    result.set(path, { added: added === '-' ? null : Number(added), deleted: deleted === '-' ? null : Number(deleted) })
  }
  return result
}

const diffArgs = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', '--submodule=short']

async function fileStats(repository: Repository, files: GitFile[], staged: boolean) {
  const result = new Map<string, GitStat>()
  const groups = files.filter((file) => !file.untracked && !file.unavailable && (staged ? file.index : file.worktree) !== ' ').map((file) => file.oldPath ? [file.oldPath, file.path] : [file.path])
  // 避免 Windows 命令行长度上限，同时只统计已校验过的路径。
  for (let index = 0; index < groups.length;) {
    const batch: string[] = []
    let length = 0
    while (index < groups.length) {
      const size = groups[index].reduce((sum, path) => sum + path.length + 4, 0)
      if (length + size >= 12000) break
      length += size; batch.push(...groups[index++])
    }
    if (batch.length === 0) throw new BoardError(400, 'git_path', '文件路径过长。')
    for (const [path, stat] of stats((await git(repository, ['diff', ...diffArgs, ...(staged ? ['--cached'] : []), '--numstat', '-z', '-M', '--', ...batch])).text)) result.set(path, stat)
  }
  return result
}

async function overview(repository: Repository): Promise<GitOverview> {
  const status = (await git(repository, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])).text.split('\0')
  const files: GitFile[] = []
  for (let index = 0; index < status.length - 1; index++) {
    const token = status[index]
    const file: GitFile = { path: token.slice(3), index: token[0], worktree: token[1], untracked: token.startsWith('??') }
    if (/[RC]/.test(token.slice(0, 2))) file.oldPath = status[++index]
    files.push(file)
  }
  const shown = files.slice(0, MAX_FILES)
  for (const file of shown) {
    try { await checkedPath(repository.root, file.path); if (file.oldPath) await checkedPath(repository.root, file.oldPath) }
    catch { file.unavailable = true }
  }
  const staged = await fileStats(repository, shown, true)
  const unstaged = await fileStats(repository, shown, false)
  for (const file of shown) { file.staged = staged.get(file.path); file.unstaged = unstaged.get(file.path) }
  const branch = (await git(repository, ['branch', '--show-current'])).text.trim() || '分离 HEAD'
  // 初次提交前 HEAD 不存在，暂存区和未跟踪文件仍可查看。
  const head = (await git(repository, ['rev-parse', '--verify', 'HEAD']).catch(() => ({ text: '' }))).text.trim() || null
  return { root: repository.root, branch, head, files: shown, truncated: files.length > MAX_FILES }
}

function capPatch(text: string, truncated = false, binary = false): GitPatch {
  const bytes = Buffer.from(text)
  if (bytes.length > MAX_DIFF_BYTES) { text = bytes.subarray(0, MAX_DIFF_BYTES).toString('utf8'); truncated = true }
  const lines = text.split('\n')
  if (lines.length > MAX_DIFF_LINES) { text = lines.slice(0, MAX_DIFF_LINES).join('\n'); truncated = true }
  return { text, truncated, binary }
}

async function fileSignature(root: string, file: GitFile): Promise<string> {
  const meta = `${file.index}${file.worktree}|${file.untracked ? 1 : 0}|${file.staged?.added ?? ''}:${file.staged?.deleted ?? ''}|${file.unstaged?.added ?? ''}:${file.unstaged?.deleted ?? ''}`
  if (file.unavailable) return `${meta}|unavailable`
  try {
    const handle = await open(resolve(root, file.path), 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) return `${meta}|nonfile`
      const sampleLen = Math.min(info.size, MAX_SIGNATURE_BYTES)
      const buffer = Buffer.alloc(sampleLen)
      const { bytesRead } = await handle.read(buffer, 0, sampleLen, 0)
      const hash = createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex').slice(0, 16)
      // 小于等于采样上限的文件已完整哈希，无需纳入 mtime 避免仅触碰时间戳导致误判；超大文件保留 mtime 以感知尾部改动。
      return info.size <= MAX_SIGNATURE_BYTES
        ? `${meta}|f:${info.size}:${hash}`
        : `${meta}|f:${info.size}:${Math.trunc(info.mtimeMs)}:${hash}`
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return `${meta}|deleted`
    return `${meta}|unreadable`
  }
}

export async function captureGitBaseline(projectPath: string): Promise<GitBaseline | undefined> {
  try {
    const repo = await repository(projectPath)
    const current = await overview(repo)
    const files: GitBaselineEntry[] = await Promise.all(
      current.files.map(async (file) => ({
        path: file.path,
        index: file.index,
        worktree: file.worktree,
        untracked: file.untracked,
        signature: await fileSignature(repo.root, file),
      })),
    )
    return {
      capturedAt: Date.now(),
      branch: current.branch,
      head: current.head,
      files,
    }
  } catch {
    return undefined
  }
}

export async function projectGitOverview(path: string, baseline?: GitBaseline): Promise<GitOverview> {
  const repo = await repository(path)
  const current = await overview(repo)
  if (!baseline) return current
  const baselineByPath = new Map(baseline.files.map((entry) => [entry.path, entry]))
  let preexistingCount = 0
  let taskChangedCount = 0
  await Promise.all(current.files.map(async (file) => {
    const prev = baselineByPath.get(file.path)
    if (!prev) {
      file.baselineStatus = 'task_new'
      taskChangedCount += 1
      return
    }
    const sig = await fileSignature(repo.root, file)
    if (sig === prev.signature) {
      file.baselineStatus = 'preexisting'
      preexistingCount += 1
    } else {
      file.baselineStatus = 'task_modified'
      taskChangedCount += 1
    }
  }))
  current.baseline = {
    capturedAt: baseline.capturedAt,
    branch: baseline.branch,
    head: baseline.head,
    preexistingCount,
    taskChangedCount,
  }
  return current
}

async function readGitPatch(projectPath: string, path: string, mode: GitMode): Promise<GitPatch> {
  const repo = await repository(projectPath)
  const root = repo.root
  await checkedPath(root, path)
  if (!['staged', 'unstaged', 'untracked'].includes(mode)) throw new BoardError(400, 'git_mode', '差异类型无效。')
  const current = await overview(repo)
  const file = current.files.find((file) => file.path === path)
  if (!file || (mode === 'untracked' ? !file.untracked : file.untracked || (mode === 'staged' ? file.index : file.worktree) === ' ')) throw new BoardError(409, 'git_changed', '该文件状态已改变，请刷新文件列表。')
  if (file.oldPath) await checkedPath(root, file.oldPath)
  if (mode === 'untracked') {
    const handle = await open(resolve(root, path), 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new BoardError(400, 'git_file', '只能查看普通文件。')
      const buffer = Buffer.alloc(Math.min(info.size, MAX_DIFF_BYTES + 1))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const data = buffer.subarray(0, bytesRead)
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: info.size > MAX_DIFF_BYTES }) }
      catch { return { text: '二进制或非 UTF-8 文件，不提供文本预览。', truncated: info.size > MAX_DIFF_BYTES, binary: true } }
      if (data.includes(0)) return { text: '二进制文件，不提供文本预览。', truncated: false, binary: true }
      const lines = text ? text.split('\n') : []
      if (text.endsWith('\n')) lines.pop()
      return capPatch(`diff --git a/${path} b/${path}\nnew file\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((line) => `+${line}`).join('\n') + (text && !text.endsWith('\n') ? '\n\\ No newline at end of file' : ''), info.size > MAX_DIFF_BYTES)
    } finally { await handle.close() }
  }
  const result = await git(repo, ['diff', ...diffArgs, ...(mode === 'staged' ? ['--cached'] : []), '--unified=3', '-M', '--', ...(file.oldPath ? [file.oldPath] : []), path], MAX_DIFF_BYTES, true)
  const stat = mode === 'staged' ? file.staged : file.unstaged
  return capPatch(result.text || '该文件当前没有可显示的文本差异，请刷新核对。', result.truncated, stat?.added === null)
}

// 轻量内容标识用于核对行内意见，不保存文件快照或写 Git 对象。
export async function projectGitPatch(projectPath: string, path: string, mode: GitMode): Promise<GitPatch> {
  const patch = await readGitPatch(projectPath, path, mode)
  return { ...patch, version: createHash('sha256').update(JSON.stringify([projectPath, path, mode, patch.text, patch.binary, patch.truncated])).digest('hex') }
}

export const EVIDENCE_LIMITS = { files: 500, fileBytes: 256 * 1024, snapshotBytes: 20 * 1024 * 1024 } as const
export type SnapshotMode = 'full' | 'head_delta'
export interface ContentEntry {
  path: string
  hash?: string
  excluded?: string
  stateDigest?: string
  deleted?: boolean
}
export interface GitContent {
  mode?: SnapshotMode
  root: string
  branch: string
  head: string | null
  capturedAt: number
  version: string
  entries: ContentEntry[]
  contents: Map<string, string>
  partial: boolean
  overflow: boolean
  fileCount: number
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const gitContentVersion = (
  root: string,
  branch: string,
  head: string | null,
  entries: ContentEntry[],
  fileCount: number,
  mode?: SnapshotMode,
) => digest(JSON.stringify(
  mode === undefined
    ? [normalized(root), { branch, head }, entries, fileCount]
    : [mode, normalized(root), { branch, head }, entries, fileCount],
))
const sensitivePath = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:secrets?|credentials?)(?:\.[^/]*)?|one_time_key\.json(?:\.[^/]*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|keystore)$/i
const internalDirPath = /(?:^|\/)(?:\.git|\.kanban|\.preview|node_modules|review_log)(?:\/|$)/i

function isExcludedRootPath(absolute: string, excludedRoots: string[]): boolean {
  const target = normalized(absolute)
  const sep = process.platform === 'win32' ? '\\' : '/'
  return excludedRoots.some((root) => {
    const resolved = normalized(resolve(root))
    return target === resolved || target.startsWith(`${resolved}${sep}`)
  })
}

async function computeStateDigest(
  absolute: string,
  observed: { path: string; size: number; mtime: number; ino: number }[],
): Promise<string> {
  const info = await lstat(absolute)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error('unverifiable')
  const handle = await open(absolute, 'r')
  try {
    const headLen = Math.min(info.size, MAX_SIGNATURE_BYTES)
    const headBuf = Buffer.alloc(headLen)
    const { bytesRead: headRead } = headLen > 0 ? await handle.read(headBuf, 0, headLen, 0) : { bytesRead: 0 }
    let tailBuf = Buffer.alloc(0)
    if (info.size > MAX_SIGNATURE_BYTES) {
      const tailLen = Math.min(64 * 1024, info.size - MAX_SIGNATURE_BYTES)
      tailBuf = Buffer.alloc(tailLen)
      const { bytesRead: tailRead } = await handle.read(tailBuf, 0, tailLen, info.size - tailLen)
      tailBuf = tailBuf.subarray(0, tailRead)
    }
    const after = await handle.stat()
    if (headRead !== headLen || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ino !== after.ino) {
      throw new BoardError(409, 'evidence_changed', '采集期间工作区发生变化，未建立可靠快照，请重试。')
    }
    observed.push({ path: absolute, size: info.size, mtime: info.mtimeMs, ino: info.ino })
    return createHash('sha256')
      .update(`s:${info.size}:m:${info.size > MAX_SIGNATURE_BYTES ? Math.trunc(info.mtimeMs) : 0}:`)
      .update(headBuf.subarray(0, headRead))
      .update(tailBuf)
      .digest('hex')
  } finally {
    await handle.close()
  }
}

// 采集最终工作区文本，不读 index 内容、不写 Git 对象；排除项保留原因与非明文状态摘要，不保留正文。
export async function captureGitContent(
  projectPath: string,
  excludedRoots: string[] = [],
  forceMode?: 'legacy',
): Promise<GitContent> {
  const repo = await repository(projectPath)
  const ignoredRes = await git(repo, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], 8 * 1024 * 1024, true)
  const ignored = new Set(ignoredRes.text.split('\0').filter(Boolean))

  const scanState = async () => {
    const [statusRes, allRes] = await Promise.all([
      git(repo, ['status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all'], 16 * 1024 * 1024, true),
      git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 16 * 1024 * 1024, true),
    ])
    const allPaths = [...new Set(allRes.text.split('\0').filter(Boolean))].sort()
    let branch = '分离 HEAD'
    let head: string | null = null
    const dirtyPaths: string[] = []
    const existedInHead = new Set<string>()
    for (const token of statusRes.text.split('\0')) {
      if (!token) continue
      if (token.startsWith('# branch.oid ')) {
        const oid = token.slice('# branch.oid '.length).trim()
        head = oid && oid !== '(initial)' ? oid : null
      } else if (token.startsWith('# branch.head ')) {
        const name = token.slice('# branch.head '.length).trim()
        branch = name && name !== '(detached)' ? name : '分离 HEAD'
      } else if (token.startsWith('? ')) {
        dirtyPaths.push(token.slice(2))
      } else if (token.startsWith('1 ')) {
        let spaceIdx = 0
        for (let count = 0; count < 8 && spaceIdx >= 0; count++) spaceIdx = token.indexOf(' ', spaceIdx + 1)
        if (spaceIdx > 0) {
          const xy = token.slice(2, 4)
          const filePath = token.slice(spaceIdx + 1)
          dirtyPaths.push(filePath)
          if (xy[0] !== 'A') existedInHead.add(filePath)
        }
      } else if (token.startsWith('u ')) {
        let spaceIdx = 0
        for (let count = 0; count < 10 && spaceIdx >= 0; count++) spaceIdx = token.indexOf(' ', spaceIdx + 1)
        if (spaceIdx > 0) {
          const filePath = token.slice(spaceIdx + 1)
          dirtyPaths.push(filePath)
          existedInHead.add(filePath)
        }
      }
    }
    const mode: SnapshotMode | undefined = forceMode === 'legacy' ? undefined : head ? 'head_delta' : 'full'
    if (mode !== 'head_delta') {
      return {
        branch,
        head,
        mode,
        fileCount: allPaths.length,
        candidates: allPaths,
        existedInHead: new Set<string>(),
        listOverflow: allRes.truncated || ignoredRes.truncated || statusRes.truncated,
      }
    }
    for (const ig of ignored) existedInHead.add(ig)
    return {
      branch,
      head,
      mode,
      fileCount: allPaths.length,
      candidates: [...new Set([...dirtyPaths, ...ignored])].sort(),
      existedInHead,
      listOverflow: allRes.truncated || ignoredRes.truncated || statusRes.truncated,
    }
  }

  const initialScan = await scanState()
  const { branch, head, mode, candidates, existedInHead, fileCount } = initialScan
  const before = { branch, head }
  const entries: ContentEntry[] = []
  const contents = new Map<string, string>()
  const observed: { path: string; size: number; mtime: number; ino: number }[] = []
  let bytes = 0
  let unverifiable = false
  for (const path of candidates.slice(0, EVIDENCE_LIMITS.files)) {
    const entry: ContentEntry = { path }
    entries.push(entry)
    try {
      validPath(path)
      const absolute = resolve(repo.root, path)
      if (isExcludedRootPath(absolute, excludedRoots)) {
        entry.excluded = '服务数据目录，不采集'; continue
      }
      await checkedPath(repo.root, path)
      if (ignored.has(path) || sensitivePath.test(path) || internalDirPath.test(path)) {
        entry.excluded = '忽略项或敏感路径，不采集'
        if (mode !== undefined) {
          try { entry.stateDigest = await computeStateDigest(absolute, observed) }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              if (mode === 'head_delta' && existedInHead.has(path)) { delete entry.excluded; entry.deleted = true }
              else entries.pop()
              continue
            }
            if (err instanceof BoardError) throw err
            unverifiable = true
          }
        }
        continue
      }
      const info = await lstat(absolute)
      if (!info.isFile() || info.nlink > 1) {
        entry.excluded = '非普通独立文件，不采集'
        unverifiable = true
        continue
      }
      if (info.size > EVIDENCE_LIMITS.fileBytes || bytes + info.size > EVIDENCE_LIMITS.snapshotBytes) {
        entry.excluded = '超过快照容量限制'
        if (mode !== undefined) entry.stateDigest = await computeStateDigest(absolute, observed)
        continue
      }
      const handle = await open(absolute, 'r')
      try {
        const buffer = Buffer.alloc(info.size + 1)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        const after = await handle.stat()
        if (bytesRead !== info.size || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ino !== after.ino) {
          throw new BoardError(409, 'evidence_changed', '采集期间工作区发生变化，未建立可靠快照，请重试。')
        }
        const data = buffer.subarray(0, bytesRead)
        if (data.includes(0)) {
          entry.excluded = '二进制内容，不采集'
          if (mode !== undefined) entry.stateDigest = digest(data)
          observed.push({ path: absolute, size: info.size, mtime: info.mtimeMs, ino: info.ino })
          continue
        }
        let text: string
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) }
        catch {
          entry.excluded = '非 UTF-8 文本，不采集'
          if (mode !== undefined) entry.stateDigest = digest(data)
          observed.push({ path: absolute, size: info.size, mtime: info.mtimeMs, ino: info.ino })
          continue
        }
        entry.hash = digest(data)
        contents.set(entry.hash, text)
        bytes += data.length
        observed.push({ path: absolute, size: info.size, mtime: info.mtimeMs, ino: info.ino })
      } finally { await handle.close() }
    } catch (error) {
      if (error instanceof BoardError && error.code === 'evidence_changed') throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (mode === 'head_delta' && existedInHead.has(path)) { entry.deleted = true; continue }
        entries.pop()
        continue
      }
      entry.excluded = '路径不可读、包含链接或采集时变化'
      unverifiable = true
    }
  }
  for (const file of observed) {
    const info = await lstat(file.path)
    if (!info.isFile() || info.size !== file.size || info.mtimeMs !== file.mtime || info.ino !== file.ino) throw new BoardError(409, 'evidence_changed', '采集期间工作区发生变化，未建立可靠快照，请重试。')
  }
  const recheck = await scanState()
  if (before.branch !== recheck.branch || before.head !== recheck.head || recheck.fileCount !== fileCount || JSON.stringify(candidates) !== JSON.stringify(recheck.candidates)) {
    throw new BoardError(409, 'evidence_changed', '采集期间分支、HEAD 或文件列表发生变化，未建立可靠快照。')
  }
  const overflow = initialScan.listOverflow || candidates.length > EVIDENCE_LIMITS.files || unverifiable
  const partial = overflow || entries.some((entry) => !!entry.excluded)
  return {
    ...(mode ? { mode } : {}),
    root: repo.root,
    ...before,
    capturedAt: Date.now(),
    entries,
    contents,
    partial,
    overflow,
    fileCount,
    version: gitContentVersion(repo.root, before.branch, before.head, entries, fileCount, mode),
  }
}

export async function diffGitTrees(projectPath: string, headA: string | null, headB: string | null): Promise<{ paths: string[]; truncated: boolean }> {
  if (headA === headB) return { paths: [], truncated: false }
  const repo = await repository(projectPath)
  const verifyCommit = async (oid: string) => {
    if (!/^[a-f0-9]{40,64}$/i.test(oid)) throw new BoardError(409, 'evidence_unavailable', '历史提交标识无效。')
    const verified = (await git(repo, ['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], 4096, false, true)).text.trim()
    if (!verified) throw new BoardError(409, 'evidence_unavailable', '历史提交已不存在或被清理，无法比较快照范围。')
  }
  if (headA) await verifyCommit(headA)
  if (headB) await verifyCommit(headB)
  const res = headA && headB
    ? await git(repo, ['diff-tree', '-r', '-z', '--name-only', '--no-commit-id', '--no-renames', headA, headB], 8 * 1024 * 1024, true)
    : await git(repo, ['ls-tree', '-r', '-z', '--name-only', (headA ?? headB)!], 8 * 1024 * 1024, true)
  const rawParts = res.text.split('\0')
  if (res.truncated && rawParts.length > 0) rawParts.pop()
  return { paths: [...new Set(rawParts.filter(Boolean))].sort(), truncated: res.truncated }
}

export type HeadFileInspection =
  | { state: 'missing' }
  | { state: 'excluded'; reason: string }
  | { state: 'present'; hash: string; text?: string }

export interface HeadTreeEntry {
  mode: string
  type: string
  oid: string
  size: number
}

export function classifyHeadEntryPath(root: string, path: string, excludedRoots: string[] = []): string | undefined {
  try { validPath(path) }
  catch { return '文件路径无效，不采集' }
  const absolute = resolve(root, path)
  if (isExcludedRootPath(absolute, excludedRoots)) return '服务数据目录，不采集'
  if (sensitivePath.test(path) || internalDirPath.test(path)) return '忽略项或敏感路径，不采集'
  return undefined
}

export async function readGitHeadTree(
  projectPath: string,
  head: string,
): Promise<{ root: string; entries: Map<string, HeadTreeEntry>; truncated: boolean }> {
  const repo = await repository(projectPath)
  if (!/^[a-f0-9]{40,64}$/i.test(head)) throw new BoardError(409, 'evidence_unavailable', '历史提交标识无效。')
  const verified = (await git(repo, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`], 4096, false, true)).text.trim()
  if (!verified) throw new BoardError(409, 'evidence_unavailable', '历史提交已不存在或被清理，无法读取历史文件。')
  const res = await git(repo, ['ls-tree', '-r', '-z', '-l', head], 32 * 1024 * 1024, true)
  const tokens = res.text.split('\0')
  if (res.truncated && tokens.length > 0) tokens.pop()
  const entries = new Map<string, HeadTreeEntry>()
  for (const token of tokens) {
    if (!token) continue
    const tabIdx = token.indexOf('\t')
    if (tabIdx <= 0) continue
    const filePath = token.slice(tabIdx + 1)
    const meta = token.slice(0, tabIdx).trim().split(/\s+/)
    if (meta.length < 4) continue
    const [mode, type, oid, sizeRaw] = meta
    entries.set(filePath, { mode, type, oid, size: Number(sizeRaw) })
  }
  return { root: repo.root, entries, truncated: res.truncated }
}

export async function inspectGitBlobByOid(
  projectPath: string,
  oid: string,
  expectedSize: number,
  includeText = false,
): Promise<HeadFileInspection> {
  if (!Number.isFinite(expectedSize) || expectedSize > EVIDENCE_LIMITS.fileBytes) {
    return { state: 'excluded', reason: '超过快照容量限制' }
  }
  const repo = await repository(projectPath)
  const { buffer, truncated } = await gitRaw(repo, ['cat-file', 'blob', oid], EVIDENCE_LIMITS.fileBytes + 1024, true)
  if (truncated || buffer.length !== expectedSize) return { state: 'excluded', reason: '超过快照容量限制' }
  if (buffer.includes(0)) return { state: 'excluded', reason: '二进制内容，不采集' }
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer) }
  catch { return { state: 'excluded', reason: '非 UTF-8 文本，不采集' } }
  return { state: 'present', hash: digest(buffer), ...(includeText ? { text } : {}) }
}

export async function inspectGitHeadFile(
  projectPath: string,
  head: string,
  path: string,
  excludedRoots: string[] = [],
  includeText = false,
): Promise<HeadFileInspection> {
  const repo = await repository(projectPath)
  const excludedReason = classifyHeadEntryPath(repo.root, path, excludedRoots)
  if (!/^[a-f0-9]{40,64}$/i.test(head)) throw new BoardError(409, 'evidence_unavailable', '历史提交标识无效。')
  const verified = (await git(repo, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`], 4096, false, true)).text.trim()
  if (!verified) throw new BoardError(409, 'evidence_unavailable', '历史提交已不存在或被清理，无法读取历史文件。')
  try { validPath(path) }
  catch { return { state: 'excluded', reason: '文件路径无效，不采集' } }
  const treeLine = (await git(repo, ['ls-tree', '-z', '-l', head, '--', path], 16 * 1024)).text.split('\0').find(Boolean)
  if (!treeLine) return { state: 'missing' }
  if (excludedReason) return { state: 'excluded', reason: excludedReason }
  const tabIdx = treeLine.indexOf('\t')
  const meta = (tabIdx >= 0 ? treeLine.slice(0, tabIdx) : treeLine).trim().split(/\s+/)
  const [fileMode, objType, oid, sizeText] = meta
  if (objType !== 'blob' || !oid || (fileMode !== '100644' && fileMode !== '100755')) {
    return { state: 'excluded', reason: '非普通独立文件，不采集' }
  }
  return inspectGitBlobByOid(projectPath, oid, Number(sizeText), includeText)
}

// 两端均为服务自己建立的临时文本；--no-index 只读，不接触项目工作文件和真实暂存区。
export async function evidenceTextPatch(directory: string, before: string, after: string, path: string, added: boolean, deleted: boolean): Promise<GitPatch> {
  validPath(path)
  const result = await git({ root: directory, filterOverrides: [] }, ['diff', '--no-index', ...diffArgs, '--unified=3', '--', before, after], MAX_DIFF_BYTES, true, false, true)
  const hunk = result.text.indexOf('@@ ')
  const text = hunk < 0 ? '文件存在性或换行发生变化，但没有可显示的文本行差异。' : `diff --git a/${path} b/${path}\n--- ${added ? '/dev/null' : `a/${path}`}\n+++ ${deleted ? '/dev/null' : `b/${path}`}\n${result.text.slice(hunk)}`
  return capPatch(text, result.truncated)
}
