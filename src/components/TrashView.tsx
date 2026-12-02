import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  ListChecks,
  Paperclip,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { serviceRequest } from '../api'
import { modelLabel, STATUSES, taskProject, type Project, type TrashedProject, type TrashedTask } from '../data'
import type { CodexModel } from '../codex-types'
import { loadUiPreferences, saveUiPreferences } from '../ui-preferences'
import { relativeTime, STATUS_ICONS, UrgencyMark } from './ui'

interface OrphanReport {
  totalOrphans: number
  eligibleCount: number
  eligibleBytes: number
  protectedCount: number
  graceHours: number
}

interface TrashProjectGroup {
  project: Project
  isProjectTrashed: boolean
  projectTrashedAt?: number
  tasks: TrashedTask[]
  latestTrashedAt: number
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

export function TrashView({
  tasks,
  projects,
  trashedProjects = [],
  codexModels,
  boardLoaded = true,
  disabled,
  onBack,
  onRestore,
  onPurge,
  onRestoreProject,
  onPurgeProject,
  onEmpty,
}: {
  tasks: TrashedTask[]
  projects: Project[]
  trashedProjects?: TrashedProject[]
  codexModels: CodexModel[]
  boardLoaded?: boolean
  disabled: boolean
  onBack: () => void
  onRestore: (id: string) => void
  onPurge: (id: string) => void
  onRestoreProject?: (id: string) => void
  onPurgeProject?: (id: string) => void
  onEmpty: () => void
}) {
  const [initialPrefs] = useState(loadUiPreferences)
  const [trashQuery, setTrashQuery] = useState(initialPrefs.trashQuery)
  const [trashProject, setTrashProject] = useState(initialPrefs.trashProject)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set(initialPrefs.trashCollapsedGroups))
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null)
  const [confirmPurgeProjectId, setConfirmPurgeProjectId] = useState<string | null>(null)
  const [confirmEmpty, setConfirmEmpty] = useState(false)
  const [orphans, setOrphans] = useState<OrphanReport | null>(null)
  const [orphanBusy, setOrphanBusy] = useState(false)
  const [confirmSweep, setConfirmSweep] = useState(false)
  const [sweepNotice, setSweepNotice] = useState('')

  const totalItemCount = tasks.length + trashedProjects.length

  useEffect(() => {
    if (disabled) return
    let active = true
    void serviceRequest('/api/uploads/orphans')
      .then((value) => { if (active) setOrphans(value as OrphanReport) })
      .catch(() => {})
    return () => { active = false }
  }, [tasks.length, trashedProjects.length, disabled])

  const allGroups = useMemo<TrashProjectGroup[]>(() => {
    const activeMap = new Map(projects.map((p) => [p.id, p]))
    const trashedMap = new Map(trashedProjects.map((p) => [p.id, p]))
    const groupMap = new Map<string, TrashProjectGroup>()

    for (const tp of trashedProjects) {
      groupMap.set(tp.id, {
        project: tp,
        isProjectTrashed: true,
        projectTrashedAt: tp.trashedAt,
        tasks: [],
        latestTrashedAt: tp.trashedAt,
      })
    }

    for (const task of tasks) {
      let group = groupMap.get(task.projectId)
      if (!group) {
        const trashedProj = trashedMap.get(task.projectId)
        const resolved = trashedProj
          ?? activeMap.get(task.projectId)
          ?? taskProject(task, projects, trashedProjects)
          ?? { id: task.projectId, name: task.projectId, path: '', color: '#89929e' }
        group = {
          project: resolved,
          isProjectTrashed: Boolean(trashedProj),
          projectTrashedAt: trashedProj?.trashedAt,
          tasks: [],
          latestTrashedAt: trashedProj?.trashedAt ?? 0,
        }
        groupMap.set(task.projectId, group)
      }
      group.tasks.push(task)
      if (task.trashedAt > group.latestTrashedAt) group.latestTrashedAt = task.trashedAt
    }

    return [...groupMap.values()]
      .map((group) => ({
        ...group,
        tasks: group.tasks.slice().sort((a, b) => b.trashedAt - a.trashedAt),
      }))
      .sort((a, b) => b.latestTrashedAt - a.latestTrashedAt)
  }, [projects, tasks, trashedProjects])

  const effectiveProjectFilter = trashProject === 'all' || allGroups.some((g) => g.project.id === trashProject)
    ? trashProject
    : 'all'

  useEffect(() => {
    if (!boardLoaded) return
    if (trashProject !== effectiveProjectFilter) setTrashProject(effectiveProjectFilter)
  }, [boardLoaded, trashProject, effectiveProjectFilter])

  useEffect(() => {
    if (!boardLoaded || collapsedGroups.size === 0) return
    const validIds = new Set(allGroups.map((group) => group.project.id))
    let stale = false
    for (const id of collapsedGroups) {
      if (!validIds.has(id)) {
        stale = true
        break
      }
    }
    if (stale) {
      setCollapsedGroups((current) => new Set([...current].filter((id) => validIds.has(id))))
    }
  }, [boardLoaded, allGroups, collapsedGroups])

  useEffect(() => {
    saveUiPreferences({
      trashQuery,
      trashProject,
      trashCollapsedGroups: [...collapsedGroups],
    })
  }, [trashQuery, trashProject, collapsedGroups])

  const sweepOrphans = async () => {
    setOrphanBusy(true)
    setSweepNotice('')
    try {
      const result = await serviceRequest('/api/uploads/orphans/sweep', 'POST', {}) as { removedCount: number; freedBytes: number; remainingOrphans: number }
      setSweepNotice(result.removedCount > 0 ? `已清理 ${result.removedCount} 个孤立附件，释放 ${formatBytes(result.freedBytes)}。` : '当前没有超过宽限期的孤立附件可清理。')
      setConfirmSweep(false)
      void serviceRequest('/api/uploads/orphans')
        .then((value) => setOrphans(value as OrphanReport))
        .catch(() => {})
    } catch (error) {
      setSweepNotice(error instanceof Error ? error.message : '孤立附件清理失败。')
    } finally {
      setOrphanBusy(false)
    }
  }

  const needle = trashQuery.trim().toLowerCase()
  const visibleGroups = useMemo(() => {
    const filtered: TrashProjectGroup[] = []
    for (const group of allGroups) {
      if (effectiveProjectFilter !== 'all' && group.project.id !== effectiveProjectFilter) continue
      if (!needle) {
        filtered.push(group)
        continue
      }
      const projectMatches = `${group.project.name} ${group.project.path}`.toLowerCase().includes(needle)
      const matchedTasks = group.tasks.filter((t) => `${t.id} ${t.title} ${t.description}`.toLowerCase().includes(needle))
      if (matchedTasks.length > 0) {
        filtered.push({ ...group, tasks: matchedTasks })
      } else if (projectMatches) {
        filtered.push(group)
      }
    }
    return filtered
  }, [allGroups, effectiveProjectFilter, needle])

  const visibleTaskCount = visibleGroups.reduce((sum, group) => sum + group.tasks.length, 0)
  const hasFilters = Boolean(needle || effectiveProjectFilter !== 'all')

  const emptyConfirmLabel = (() => {
    if (trashedProjects.length > 0 && tasks.length > 0) {
      return `永久清空全部 ${trashedProjects.length} 个项目与 ${tasks.length} 项任务？`
    }
    if (trashedProjects.length > 0) {
      return `永久清空全部 ${trashedProjects.length} 个已删项目？`
    }
    return `永久清空全部 ${tasks.length} 项？`
  })()

  const toggleGroup = (id: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="trash-workspace">
      <section className="workspace-header trash-header" aria-label="垃圾箱概览">
        <div className="workspace-title-group">
          <div className="workspace-title-line">
            <span className="trash-title-icon"><Trash2 size={17} /></span>
            <h1>垃圾箱</h1>
            <span className="title-badge">{totalItemCount}</span>
            {trashedProjects.length > 0 && (
              <span className="trash-header-breakdown">
                {trashedProjects.length} 个项目 · {tasks.length} 项任务
              </span>
            )}
          </div>
          <p className="trash-subtitle">
            移入垃圾箱的项目与任务不计入看板统计与并发名额，也不会被主管助手或 Agent 操作；垃圾箱按项目分类展示，需要时可随时还原，或彻底删除释放空间。
          </p>
        </div>

        <div className="workspace-header-right trash-header-actions">
          <button type="button" className="button secondary compact-btn" onClick={onBack}>
            <ArrowLeft size={14} />
            返回看板
          </button>
          {totalItemCount > 0 && (
            confirmEmpty ? (
              <div className="trash-inline-confirm" role="alert">
                <span>{emptyConfirmLabel}</span>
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
                  setConfirmPurgeProjectId(null)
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

      {orphans && (orphans.totalOrphans > 0 || sweepNotice) && (
        <section className="orphan-cleanup-bar" aria-label="孤立附件回收">
          <div className="orphan-cleanup-info">
            <HardDrive size={14} />
            <span>
              <strong>孤立附件存储：</strong>
              可清理 <strong>{orphans.eligibleCount}</strong> 个（{formatBytes(orphans.eligibleBytes)}，超过 {orphans.graceHours} 小时未关联任何活跃/垃圾箱任务）
              {orphans.protectedCount > 0 && `；另有 ${orphans.protectedCount} 个近期上传文件处于宽限保护期`}
            </span>
            {sweepNotice && <span className="orphan-sweep-notice" role="status">{sweepNotice}</span>}
          </div>
          <div className="orphan-cleanup-actions">
            {orphans.eligibleCount > 0 && (
              confirmSweep ? (
                <div className="trash-inline-confirm" role="alert">
                  <span>永久删除 {orphans.eligibleCount} 个过期孤立文件？</span>
                  <button type="button" className="button secondary compact-btn" onClick={() => setConfirmSweep(false)}>取消</button>
                  <button type="button" className="button danger compact-btn" disabled={disabled || orphanBusy} onClick={() => void sweepOrphans()}>
                    确认清理
                  </button>
                </div>
              ) : (
                <button type="button" className="button secondary compact-btn" disabled={disabled || orphanBusy} onClick={() => setConfirmSweep(true)}>
                  <Trash2 size={13} />清理过期孤立附件
                </button>
              )
            )}
          </div>
        </section>
      )}

      <section className="board-panel trash-panel" aria-label="垃圾箱任务列表">
        {totalItemCount > 0 && (
          <div className="board-toolbar trash-toolbar">
            <div className="toolbar-left">
              <div className="search-box">
                <Search size={14} />
                <input
                  aria-label="搜索垃圾箱任务"
                  placeholder="搜索已删除的项目或任务…"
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
                  <span>匹配 {visibleGroups.length} 个项目 · {visibleTaskCount} 项任务</span>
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
                  value={effectiveProjectFilter}
                  onChange={(e) => setTrashProject(e.target.value)}
                >
                  <option value="all">全部项目（{allGroups.length}）</option>
                  {allGroups.map((group) => (
                    <option key={group.project.id} value={group.project.id}>
                      {group.project.name}{group.isProjectTrashed ? '（已删项目）' : ''} · {group.tasks.length}
                    </option>
                  ))}
                </select>
                <ChevronDown size={12} />
              </label>
            </div>
          </div>
        )}

        {visibleGroups.length > 0 ? (
          <div className="trash-project-groups">
            {visibleGroups.map((group) => {
              const collapsed = collapsedGroups.has(group.project.id)
              const confirmingProjectPurge = confirmPurgeProjectId === group.project.id
              return (
                <section
                  key={group.project.id}
                  className={`trash-project-group ${group.isProjectTrashed ? 'is-trashed-project' : ''}`}
                  aria-label={`项目分组 ${group.project.name}`}
                >
                  <header className="trash-project-group-header">
                    <div className="trash-project-group-title">
                      <button
                        type="button"
                        className="icon-button trash-group-toggle"
                        aria-expanded={!collapsed}
                        aria-label={`${collapsed ? '展开' : '收起'}项目 ${group.project.name}`}
                        onClick={() => toggleGroup(group.project.id)}
                      >
                        {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                      </button>
                      <span className="project-dot-mark" style={{ backgroundColor: group.project.color }} />
                      <h2 className="trash-project-name">{group.project.name}</h2>
                      <span className={`trash-project-badge ${group.isProjectTrashed ? 'is-trashed' : 'is-active'}`}>
                        {group.isProjectTrashed ? '项目已移入垃圾箱' : '活跃项目'}
                      </span>
                      <span className="trash-group-count">{group.tasks.length} 项任务</span>
                      {group.isProjectTrashed && group.projectTrashedAt !== undefined && (
                        <span className="trash-group-time" title={new Date(group.projectTrashedAt).toLocaleString('zh-CN')}>
                          <Trash2 size={11} />
                          移入于 {relativeTime(group.projectTrashedAt)}
                        </span>
                      )}
                      {group.isProjectTrashed && group.project.path && (
                        <span className="trash-group-path" title={group.project.path}>
                          <FolderOpen size={11} />
                          <span>{group.project.path}</span>
                        </span>
                      )}
                    </div>

                    {group.isProjectTrashed && (
                      <div className="trash-project-group-actions">
                        {confirmingProjectPurge ? (
                          <div className="trash-inline-confirm" role="alert">
                            <span>
                              {group.tasks.length > 0
                                ? `永久删除项目及全部 ${group.tasks.length} 项任务？`
                                : '永久删除该项目？'}
                            </span>
                            <button
                              type="button"
                              className="button secondary compact-btn"
                              onClick={() => setConfirmPurgeProjectId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="button danger compact-btn"
                              disabled={disabled}
                              onClick={() => {
                                setConfirmPurgeProjectId(null)
                                onPurgeProject?.(group.project.id)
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
                              onClick={() => onRestoreProject?.(group.project.id)}
                            >
                              <RotateCcw size={13} />
                              {group.tasks.length > 0 ? `还原项目（含 ${group.tasks.length} 项任务）` : '还原项目'}
                            </button>
                            <button
                              type="button"
                              className="button danger-ghost compact-btn"
                              disabled={disabled}
                              onClick={() => {
                                setConfirmEmpty(false)
                                setConfirmPurgeId(null)
                                setConfirmPurgeProjectId(group.project.id)
                              }}
                            >
                              <Trash2 size={13} />
                              彻底删除项目
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </header>

                  {!collapsed && (
                    group.tasks.length > 0 ? (
                      <ul className="trash-list">
                        {group.tasks.map((task) => {
                          const status = STATUSES.find((s) => s.id === task.status)!
                          const StatusIcon = STATUS_ICONS[task.status]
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
                                      title={group.isProjectTrashed ? `还原该任务（所属项目「${group.project.name}」将一并还原）` : '还原该任务'}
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
                                        setConfirmPurgeProjectId(null)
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
                      <div className="trash-group-empty">
                        该项目下暂无垃圾箱任务，可直接还原项目或彻底删除。
                      </div>
                    )
                  )}
                </section>
              )
            })}
          </div>
        ) : (
          <div className="trash-empty">
            <div className="trash-empty-icon">
              <Trash2 size={28} />
            </div>
            <strong>{hasFilters ? '没有找到匹配的已删项目或任务' : '垃圾箱是空的'}</strong>
            <p>
              {hasFilters
                ? '尝试调整搜索关键词或项目筛选条件。'
                : '想移除不需要的项目或任务时，可在左侧项目栏/项目头部点击移入垃圾箱，或直接拖动卡片到底部悬浮垃圾箱。'}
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
