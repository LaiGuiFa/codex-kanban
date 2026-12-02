import { HardDrive, LayoutGrid, Pencil, Plus, Trash2, X } from 'lucide-react'
import { MAX_IN_PROGRESS_TASKS, type BoardData, type Project } from '../data'
import { APP_VERSION } from '../version'
import { DRAG_TYPE } from './ui'

export function Sidebar({
  data,
  trashedCount,
  section,
  projectId,
  sidebarOpen,
  connected,
  saving,
  activeCount,
  syncLabel,
  dragId,
  dropTrash,
  onCloseMobile,
  onSelectProject,
  onResetFilters,
  onOpenTrash,
  onNewProject,
  onEditProject,
  onTrashProject,
  getProjectTrashBlocker,
  onDragTrashOver,
  onDragTrashLeave,
  onDropTrash,
}: {
  data: BoardData
  trashedCount: number
  section: 'tasks' | 'trash'
  projectId: string
  sidebarOpen: boolean
  connected: boolean
  saving: boolean
  activeCount: number
  syncLabel: string
  dragId: string | null
  dropTrash: boolean
  onCloseMobile: () => void
  onSelectProject: (id: string) => void
  onResetFilters: () => void
  onOpenTrash: () => void
  onNewProject: () => void
  onEditProject: (project: Project) => void
  onTrashProject: (project: Project) => void
  getProjectTrashBlocker?: (project: Project) => string | undefined
  onDragTrashOver: () => void
  onDragTrashLeave: () => void
  onDropTrash: (id: string) => void
}) {
  return (
    <>
      {sidebarOpen && (
        <button className="sidebar-scrim" aria-label="关闭导航" onClick={onCloseMobile} />
      )}
      <aside id="workspace-sidebar" className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="sidebar-brand-row">
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault()
              onSelectProject('all')
              onResetFilters()
            }}
          >
            <span className="brand-mark">
              <i />
              <i />
              <i />
            </span>
            <span>
              kanban<span className="brand-period">.</span>
            </span>
          </a>
          <button
            type="button"
            className="icon-button mobile-close-nav"
            aria-label="关闭导航"
            onClick={onCloseMobile}
          >
            <X size={16} />
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="sidebar-section-label">视图</div>
          <nav aria-label="工作台导航">
            <button
              className={`nav-item ${section === 'tasks' && projectId === 'all' ? 'active' : ''}`}
              onClick={() => onSelectProject('all')}
            >
              <LayoutGrid size={15} />
              <span>全部任务</span>
              <span className="nav-count">{data.tasks.length}</span>
            </button>
            <button
              className={`nav-item trash-nav-item ${section === 'trash' ? 'active' : ''} ${dragId && dropTrash ? 'drop-active' : ''}`}
              onClick={onOpenTrash}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  onDragTrashOver()
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onDragTrashLeave()
              }}
              onDrop={(e) => {
                e.preventDefault()
                const id = e.dataTransfer.getData(DRAG_TYPE)
                if (id) onDropTrash(id)
              }}
            >
              <Trash2 size={15} />
              <span>垃圾箱</span>
              <span className={`nav-count ${trashedCount > 0 ? 'has-trash' : ''}`}>{trashedCount}</span>
            </button>
          </nav>

          <div className="sidebar-section-label project-section-label">
            <span>项目</span>
            <button className="icon-button" aria-label="新建项目" title="新建项目" onClick={onNewProject}>
              <Plus size={14} />
            </button>
          </div>
          <nav className="project-nav" aria-label="项目列表">
            {data.projects.map((p) => {
              const count = data.tasks.filter((t) => t.projectId === p.id).length
              const blocker = getProjectTrashBlocker?.(p)
              return (
                <div key={p.id} className={`project-nav-row ${section === 'tasks' && p.id === projectId ? 'active' : ''}`}>
                  <button
                    className={`nav-item project-nav-item ${section === 'tasks' && p.id === projectId ? 'active' : ''}`}
                    onClick={() => onSelectProject(p.id)}
                  >
                    <span className="project-dot-mark" style={{ backgroundColor: p.color }} />
                    <span className="nav-project-name" title={p.name}>{p.name}</span>
                    <span className="nav-count">{count}</span>
                  </button>
                  <div className="project-row-actions">
                    <button
                      type="button"
                      className="icon-button project-edit-trigger"
                      aria-label={`编辑项目 ${p.name}`}
                      title={`编辑项目 ${p.name}`}
                      disabled={!connected || saving}
                      onClick={() => onEditProject(p)}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className={`icon-button project-trash-trigger ${blocker ? 'is-blocked' : ''}`}
                      aria-label={`将项目 ${p.name} 移入垃圾箱`}
                      title={blocker ?? `将项目 ${p.name} 移入垃圾箱`}
                      disabled={!connected || saving}
                      onClick={() => onTrashProject(p)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              )
            })}
            <button className="nav-item add-project" onClick={onNewProject}>
              <Plus size={15} />
              <span>新建项目</span>
            </button>
          </nav>
        </div>

        <div className="sidebar-bottom">
          <div className={`sidebar-sync-card ${connected ? 'is-connected' : 'is-offline'}`}>
            <div className="sidebar-sync-row">
              <span className="sync-dot" />
              <strong>{connected ? '本机台账已同步' : '等待本地服务连接'}</strong>
            </div>
            <div className="sidebar-sync-meta">
              <span><HardDrive size={11} />{syncLabel}</span>
              <span>并发 {activeCount}/{MAX_IN_PROGRESS_TASKS}</span>
            </div>
          </div>
          <footer className="sidebar-version" aria-label={`版本号 v${APP_VERSION}`}>
            <span>版本号</span>
            <span className="sidebar-version-value">v{APP_VERSION}</span>
          </footer>
        </div>
      </aside>
    </>
  )
}
