import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FileDiff, RefreshCw } from 'lucide-react'
import { serviceRequest } from './api'
import type { Project } from './data'
import type { GitFileBaselineStatus, GitMode, GitOverview, GitPatch, GitStat } from './git-types'
import { parseUnifiedDiff, type DiffFeedback } from './diff-feedback'
import { loadUiPreferences, saveUiPreferences } from './ui-preferences'
import { EvidenceDiff } from './components/EvidenceDiff'

const modes: { id: GitMode; label: string }[] = [{ id: 'unstaged', label: '未暂存' }, { id: 'staged', label: '已暂存' }, { id: 'untracked', label: '未跟踪' }]
const baselineLabels: Record<GitFileBaselineStatus, string> = {
  task_new: '本任务新增',
  task_modified: '本任务续改',
  preexisting: '启动前原有',
}
function statText(stat?: GitStat) { return !stat ? '' : stat.added === null ? '二进制' : `+${stat.added} −${stat.deleted}` }

export function GitDiff({ project, taskId, taskVersion, onAddFeedback, onRefreshFeedback, feedbackEditor }: { project: Project; taskId: string; taskVersion?: number; onAddFeedback?: (item: DiffFeedback) => void; onRefreshFeedback?: () => void; feedbackEditor?: ReactNode }) {
  const [initialPrefs] = useState(loadUiPreferences)
  const [board, setBoard] = useState<GitOverview>()
  const [mode, setMode] = useState<GitMode>(initialPrefs.gitDiffMode)
  const [taskOnly, setTaskOnly] = useState(initialPrefs.gitDiffTaskOnly)
  const [path, setPath] = useState('')
  const [patch, setPatch] = useState<GitPatch>()
  const [error, setError] = useState('')
  const [patchError, setPatchError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState<'workspace' | 'initial' | 'round'>('workspace')
  const generation = useRef(0)
  const feedbackRefreshRef = useRef(onRefreshFeedback)
  feedbackRefreshRef.current = onRefreshFeedback
  const lines = patch ? parseUnifiedDiff(patch.text) : []
  const endpoint = `/api/projects/${encodeURIComponent(project.id)}/git?taskId=${encodeURIComponent(taskId)}`
  useEffect(() => {
    saveUiPreferences({ gitDiffMode: mode, gitDiffTaskOnly: taskOnly })
  }, [mode, taskOnly])
  useEffect(() => {
    if (view !== 'workspace') return
    let active = true
    generation.current++
    feedbackRefreshRef.current?.()
    setBusy(true); setError(''); setBoard(undefined); setPath(''); setPatch(undefined); setPatchError('')
    serviceRequest(endpoint).then((value: GitOverview) => { if (active) setBoard(value) }).catch((error) => { if (active) setError(error instanceof Error ? error.message : '读取失败。') }).finally(() => { if (active) setBusy(false) })
    return () => { active = false; generation.current++ }
  }, [endpoint, project.path, refresh, view])
  const scopedFiles = board?.baseline && taskOnly
    ? board.files.filter((file) => file.baselineStatus !== 'preexisting')
    : (board?.files ?? [])
  const files = scopedFiles.filter((file) => mode === 'untracked' ? file.untracked : !file.untracked && (mode === 'staged' ? file.index : file.worktree) !== ' ')
  const total = files.reduce((sum, file) => { const stat = mode === 'staged' ? file.staged : file.unstaged; return { added: sum.added + (stat?.added ?? 0), deleted: sum.deleted + (stat?.deleted ?? 0) } }, { added: 0, deleted: 0 })
  const selectFile = async (next: string) => {
    const request = ++generation.current
    setPath(next); setPatch(undefined); setPatchError('')
    try { const value = await serviceRequest(`${endpoint}&mode=${mode}&path=${encodeURIComponent(next)}`) as GitPatch; if (request === generation.current) setPatch(value) }
    catch (error) { if (request === generation.current) setPatchError(error instanceof Error ? error.message : '读取失败。') }
  }
  const views = <div className="git-tabs evidence-views" role="group" aria-label="内容比较范围">{([{ id: 'workspace', label: '当前工作区' }, { id: 'initial', label: '相对任务初始' }, { id: 'round', label: '所选执行轮次' }] as const).map((item) => <button type="button" key={item.id} aria-pressed={view === item.id} onClick={() => { generation.current++; setView(item.id) }}>{item.label}</button>)}</div>
  if (view !== 'workspace') return <div className="modal-body git-view">{feedbackEditor}{views}<EvidenceDiff taskId={taskId} taskVersion={taskVersion} projectPath={project.path} view={view} /></div>
  return <div className="modal-body git-view">
    {feedbackEditor}
    {views}
    <div className="git-heading"><div><h3><FileDiff size={17} />{project.name}</h3><p>项目工作区差异 · 只读</p></div><button className="button secondary" disabled={busy} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} />刷新差异</button></div>
    {board?.baseline ? (
      <div className="git-baseline-bar" role="status">
        <span>
          已关联任务启动基线（{new Date(board.baseline.capturedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} · {board.baseline.head ? board.baseline.head.slice(0, 8) : '初始仓库'}）：
          本任务变动 <strong>{board.baseline.taskChangedCount}</strong> 个，启动前原有 <strong>{board.baseline.preexistingCount}</strong> 个
          {(board.baseline.head !== board.head || board.baseline.branch !== board.branch) && (
            <> · <em>分支或 HEAD 自基线起已变化</em></>
          )}
        </span>
        <div className="git-baseline-toggle" role="group" aria-label="基线过滤">
          <button type="button" aria-pressed={taskOnly} onClick={() => { generation.current++; setTaskOnly(true); setPath(''); setPatch(undefined) }}>仅本任务变动</button>
          <button type="button" aria-pressed={!taskOnly} onClick={() => { generation.current++; setTaskOnly(false); setPath(''); setPatch(undefined) }}>全部工作区</button>
        </div>
      </div>
    ) : (
      <p className="detail-empty">尚未关联任务执行基线（首次通过 Codex 启动执行时自动记录）。这里显示整个项目当前的本地改动。</p>
    )}
    {error && <p className="form-error" role="alert">{error}</p>}
    {busy && <p role="status">正在读取 Git 工作区…</p>}
    {board && <>
      <div className="git-repository"><code>{board.root}</code><span>{board.branch} · {board.head ? board.head.slice(0, 8) : '尚无提交'}</span></div>
      {board.truncated && <p className="form-error">仅列出前 500 个变更文件，请使用本地 Git 工具查看其余文件。</p>}
      <div className="git-tabs" role="group" aria-label="差异类型">{modes.map((item) => <button key={item.id} aria-pressed={mode === item.id} onClick={() => { generation.current++; feedbackRefreshRef.current?.(); setMode(item.id); setPath(''); setPatch(undefined); setPatchError('') }}>{item.label}<span>{scopedFiles.filter((file) => item.id === 'untracked' ? file.untracked : !file.untracked && (item.id === 'staged' ? file.index : file.worktree) !== ' ').length}</span></button>)}</div>
      <div className="git-summary">{files.length} 个文件{mode !== 'untracked' && <span className="git-stat">+{total.added} −{total.deleted}（文本行）</span>}</div>
      <div className="git-layout"><nav className="git-files" aria-label="变更文件">{files.length === 0 ? <p className="detail-empty">此分类没有变更。</p> : files.map((file) => <button key={file.path} className={path === file.path ? 'selected' : ''} aria-pressed={path === file.path} disabled={file.unavailable} onClick={() => void selectFile(file.path)}><span className="git-file-name">{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span><small>{file.baselineStatus && <em className={`git-baseline-tag tag-${file.baselineStatus}`}>{baselineLabels[file.baselineStatus]}</em>}{file.unavailable ? '链接或不可访问路径，不预览/统计' : file.untracked ? '新文件' : `${mode === 'staged' ? file.index : file.worktree}  ${statText(mode === 'staged' ? file.staged : file.unstaged)}`}</small></button>)}</nav>
        <section className="git-patch" aria-label="文件差异"><div className="git-patch-title">{path || '选择一个文件查看差异'}</div>{patchError ? <p className="form-error" role="alert">{patchError}</p> : patch ? <>
          {patch.truncated && <p className="form-error">内容已截断（最多 128 KiB / 2000 行），请在本地工具中查看完整差异。</p>}
          {patch.binary && <p className="detail-empty">二进制或非 UTF-8 文件仅显示提示。</p>}
          <p className="field-caption">点击旧/新行号添加人工意见。二进制、截断或无明确行号的内容不能评论；意见不证明改动归属。</p>
          <div className="git-numbered-patch" tabIndex={0} aria-label="差异内容">{lines.map((line, index) => <div key={index} className={`diff-line diff-${line.kind}`}>
            {(['old', 'new'] as const).map((side) => {
              const number = side === 'old' ? line.oldLine : line.newLine
              return <button type="button" key={side} className="diff-line-number" aria-label={number ? `评论${side === 'old' ? '旧' : '新'}侧第 ${number} 行` : undefined} disabled={!onAddFeedback || !number || !patch.version || patch.truncated || patch.binary} onClick={() => {
                if (!number || !patch.version || !line.hunk) return
                onAddFeedback?.({ id: crypto.randomUUID(), taskId, projectId: project.id, path, oldPath: board.files.find((file) => file.path === path)?.oldPath, mode, side, line: number, hunk: line.hunk, context: lines.slice(Math.max(0, index - 2), index + 3).filter((entry) => entry.hunk === line.hunk).map((entry) => entry.text.length > 400 ? `${entry.text.slice(0, 400)} …（行内容截断）` : entry.text).join('\n'), version: patch.version, comment: '', state: 'current' })
              }}>{number ?? ''}</button>
            })}
            <code>{line.text || ' '}</code>
          </div>)}</div>
        </> : path ? <p role="status">正在读取文件差异…</p> : <p className="detail-empty">可分别查看暂存、未暂存和未跟踪文件。</p>}</section></div>
    </>}
  </div>
}
