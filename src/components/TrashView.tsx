import { useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  Folder,
  ListChecks,
  Paperclip,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { modelLabel, STATUSES, taskProject, type Project, type TrashedTask } from '../data'
import type { CodexModel } from '../codex-types'
import { ProjectDot, relativeTime, STATUS_ICONS, UrgencyMark } from './ui'

export function TrashView({
  tasks,
  projects,
  codexModels,
  disabled,
  onBack,
  onRestore,
  onPurge,
  onEmpty,
}: {
  tasks: TrashedTask[]
  projects: Project[]
  codexModels: CodexModel[]
  disabled: boolean
  onBack: () => void
  onRestore: (id: string) => void
  onPurge: (id: string) => void
  onEmpty: () => void
}) {
  const [trashQuery, setTrashQuery] = useState('')
  const [trashProject, setTrashProject] = useState('all')
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null)
  const [confirmEmpty, setConfirmEmpty] = useState(false)

  const needle = trashQuery.trim().toLowerCase()
  const visible = tasks
    .filter((t) =>
      (trashProject === 'all' || t.projectId === trashProject) &&
      (!needle || `${t.id} ${t.title} ${t.description}`.toLowerCase().includes(needle)),
    )
    .slice()
    .sort((a, b) => b.trashedAt - a.trashedAt)
  const hasFilters = Boolean(needle || trashProject !== 'all')

  return (
    <div className="trash-workspace">
      <section className="workspace-header trash-header" aria-label="垃圾箱概览">
        <div className="workspace-title-group">
          <div className="workspace-title-line">
            <span className="trash-title-icon"><Trash2 size={17} /></span>
            <h1>垃圾箱</h1>
            <span className="title-badge">{tasks.length}</span>
          </div>
          <p className="trash-subtitle">
            移入垃圾箱的任务不计入看板统计与并发名额，也不会被主管助手或 Agent 操作；需要时可随时还原，或彻底删除释放空间。
          </p>
        </div>

        <div className="workspace-header-right trash-header-actions">
          <button type="button" className="button secondary compact-btn" onClick={onBack}>
            <ArrowLeft size={14} />
            返回看板
          </button>
          {tasks.length > 0 && (
            confirmEmpty ? (
              <div className="trash-inline-confirm" role="alert">
                <span>永久清空全部 {tasks.length} 项？</span>
                <button type="button" className="button secondary compact-btn" onClick={() => setConfirmEmpty(false)}>取消</button>
                <button
                  type="button"
                  className="button danger compact-btn"
                  disabled={disabled}
                  onClick={() => {
                    setConfirmEmpty(false)
                    onEmpty()
                  }}
                >
                  确认清空
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="button danger-soft compact-btn"
                disabled={disabled}
                onClick={() => {
                  setConfirmPurgeId(null)
                  setConfirmEmpty(true)
                }}
              >
                <Trash2 size={14} />
                清空垃圾箱
              </button>
            )
          )}
        </div>
      </section>

      <section className="board-panel trash-panel" aria-label="垃圾箱任务列表">
        {tasks.length > 0 && (
          <div className="board-toolbar trash-toolbar">
            <div className="toolbar-left">
              <div className="search-box">
                <Search size={14} />
                <input
                  aria-label="搜索垃圾箱任务"
                  placeholder="搜索已删除的任务…"
                  value={trashQuery}
                  onChange={(e) => setTrashQuery(e.target.value)}
                />
                {trashQuery && (
                  <button type="button" className="icon-button" aria-label="清空搜索" onClick={() => setTrashQuery('')}>
                    <X size={13} />
                  </button>
                )}
              </div>
              {hasFilters && (
                <div className="filter-summary">
                  <span>匹配 {visible.length} 项</span>
                  <button
                    type="button"
                    className="text-button filter-reset-btn"
                    onClick={() => { setTrashQuery(''); setTrashProject('all') }}
                  >
                    <X size={12} />重置
                  </button>
                </div>
              )}
            </div>

            <div className="toolbar-actions">
              <label className="toolbar-select project-filter-select">
                <Folder size={13} />
                <select
                  aria-label="按项目筛选垃圾箱"
                  value={trashProject}
                  onChange={(e) => setTrashProject(e.target.value)}
                >
                  <option value="all">全部项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <ChevronDown size={12} />
              </label>
            </div>
          </div>
        )}

        {visible.length > 0 ? (
          <ul className="trash-list">
            {visible.map((task) => {
              const status = STATUSES.find((s) => s.id === task.status)!
              const StatusIcon = STATUS_ICONS[task.status]
              const project = taskProject(task, projects)
              const checked = task.checklist.filter((item) => item.checked).length
              const attachmentCount = task.attachments?.length ?? 0
              const confirming = confirmPurgeId === task.id

              return (
                <li key={task.id} className="trash-item">
                  <div className="trash-item-main">
                    <div className="trash-item-head">
                      <span className="task-id-chip">{task.id}</span>
                      <span className="status-pill" style={{ color: status.color }} title={`原所在队列：${status.label}`}>
                        <StatusIcon size={12} />
                        原状态 · {status.label}
                      </span>
                      <UrgencyMark value={task.urgency} />
                      <ProjectDot project={project} />
                    </div>
                    <h3 className="trash-item-title">{task.title}</h3>
                    {task.description.trim() && (
                      <p className="trash-item-desc">{task.description.trim()}</p>
                    )}
                    <div className="trash-item-meta">
                      <span title={new Date(task.trashedAt).toLocaleString('zh-CN')}>
                        <Trash2 size={11} />
                        移入于 {relativeTime(task.trashedAt)}
                      </span>
                      <span>
                        <Sparkles size={11} />
                        {modelLabel(task.modelId, codexModels)}
                      </span>
                      {task.checklist.length > 0 && (
                        <span>
                          <ListChecks size={11} />
                          验收 {checked}/{task.checklist.length}
                        </span>
                      )}
                      {attachmentCount > 0 && (
                        <span>
                          <Paperclip size={11} />
                          {attachmentCount} 个附件
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="trash-item-actions">
                    {confirming ? (
                      <div className="trash-inline-confirm" role="alert">
                        <span>永久删除后无法恢复</span>
                        <button type="button" className="button secondary compact-btn" onClick={() => setConfirmPurgeId(null)}>取消</button>
                        <button
                          type="button"
                          className="button danger compact-btn"
                          disabled={disabled}
                          onClick={() => {
                            setConfirmPurgeId(null)
                            onPurge(task.id)
                          }}
                        >
                          确认删除
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="button secondary compact-btn trash-restore-btn"
                          disabled={disabled}
                          onClick={() => onRestore(task.id)}
                        >
                          <RotateCcw size={13} />
                          还原任务
                        </button>
                        <button
                          type="button"
                          className="button danger-ghost compact-btn"
                          disabled={disabled}
                          onClick={() => {
                            setConfirmEmpty(false)
                            setConfirmPurgeId(task.id)
                          }}
                        >
                          <Trash2 size={13} />
                          彻底删除
                        </button>
                      </>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="trash-empty">
            <div className="trash-empty-icon">
              <Trash2 size={28} />
            </div>
            <strong>{hasFilters ? '没有找到匹配的已删任务' : '垃圾箱是空的'}</strong>
            <p>
              {hasFilters
                ? '尝试调整搜索关键词或项目筛选条件。'
                : '想移除不需要的任务时，可以直接拖动卡片到底部悬浮垃圾箱，或点击卡片/列表右侧的垃圾箱按钮。'}
            </p>
            {hasFilters ? (
              <button
                type="button"
                className="button secondary compact-btn"
                onClick={() => { setTrashQuery(''); setTrashProject('all') }}
              >
                清除筛选
              </button>
            ) : (
              <button type="button" className="button primary compact-btn" onClick={onBack}>
                <ArrowLeft size={14} />
                回到任务看板
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
