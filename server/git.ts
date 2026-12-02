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
function git(repository: Repository, args: string[], cap = 1024 * 1024, allowTruncated = false, allowEmpty = false): Promise<{ text: string; truncated: boolean }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  return new Promise((done, reject) => {
    try {
      execFile('git', ['--no-pager', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotePath=false', '-c', 'color.ui=false', ...repository.filterOverrides, ...args], { cwd: repository.root, env, shell: false, windowsHide: true, timeout: 5000, maxBuffer: cap, encoding: 'buffer' }, (error, stdout) => {
        const code = (error as { code?: string | number } | null)?.code
        const truncated = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        if (error && !(truncated && allowTruncated) && !(allowEmpty && code === 1 && stdout.length === 0)) {
          reject(new BoardError(truncated ? 413 : 400, 'git_read', truncated ? '变更列表过大，请在本地 Git 工具中查看。' : '无法读取 Git 仓库，请确认目录、Git 安装、仓库权限和状态。')); return
        }
        done({ text: Buffer.from(stdout).subarray(0, cap).toString('utf8'), truncated })
      })
    } catch {
      reject(new BoardError(400, 'git_read', '无法读取 Git 仓库，请确认目录、Git 安装、仓库权限和状态。'))
    }
  })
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
