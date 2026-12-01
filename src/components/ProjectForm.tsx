import { useState, type FormEvent } from 'react'
import { Check, Plus, Trash2 } from 'lucide-react'
import type { Project } from '../data'
import { Modal } from './ui'

export function ProjectForm({
  project,
  taskCount = 0,
  trashBlocker,
  onClose,
  onSave,
  onTrash,
  feedback,
}: {
  project?: Project
  taskCount?: number
  trashBlocker?: string
  onClose: () => void
  onSave: (name: string, path: string) => void
  onTrash?: () => void
  feedback?: string
}) {
  const [name, setName] = useState(project?.name ?? '')
  const [path, setPath] = useState(project?.path ?? '')
  const [error, setError] = useState('')
  const [confirmTrash, setConfirmTrash] = useState(false)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setError('请输入项目名称。')
      return
    }
    onSave(name.trim(), path.trim())
  }
  return (
    <Modal title={project ? '编辑项目' : '新建项目'} onClose={onClose} className="project-modal" feedback={feedback}>
      <form className="modal-form" onSubmit={submit}>
        <div className="modal-body">
          <p className="modal-intro">{project ? '修改仅影响新建、已保存和待办任务；已进入进行中及后续状态的任务保留原项目信息。' : '为同一目标下的任务，留一个专属空间。'}</p>
          <label className="field">
            <span>
              项目名称 <em>*</em>
            </span>
            <input
              autoFocus
              required
              maxLength={40}
              placeholder="例如：我的 Web 项目"
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                setError('')
              }}
            />
          </label>
          <label className="field">
            <span>
              项目目录 <small>选填</small>
            </span>
            <input
              maxLength={1000}
              placeholder="填写项目目录的绝对路径"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <span className="field-caption">Git diff 和 Codex 执行使用此目录，请填写 Git 工作区根目录。</span>
          </label>
          {project && onTrash && confirmTrash && (
            <div className="trash-inline-confirm project-trash-confirm" role="alert">
              <span>
                {taskCount > 0
                  ? `确认将项目「${project.name}」及全部 ${taskCount} 项任务移入垃圾箱？可随时还原。`
                  : `确认将项目「${project.name}」移入垃圾箱？可随时还原。`}
              </span>
              <button type="button" className="button secondary compact-btn" onClick={() => setConfirmTrash(false)}>
                取消
              </button>
              <button
                type="button"
                className="button danger compact-btn"
                onClick={() => {
                  setConfirmTrash(false)
                  onTrash()
                }}
              >
                确认移入
              </button>
            </div>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="modal-footer project-modal-footer">
          {project && onTrash ? (
            <button
              className="button danger-ghost"
              type="button"
              title={trashBlocker ?? '将项目及下属任务移入垃圾箱'}
              onClick={() => {
                if (trashBlocker) {
                  setError(trashBlocker)
                  setConfirmTrash(false)
                  return
                }
                setError('')
                setConfirmTrash(true)
              }}
            >
              <Trash2 size={14} />
              移入垃圾箱
            </button>
          ) : (
            <span />
          )}
          <div className="project-modal-footer-right">
            <button className="button secondary" type="button" onClick={onClose}>
              取消
            </button>
            <button className="button primary" type="submit">
              {project ? <Check size={16} /> : <Plus size={16} />}
              {project ? '保存修改' : '创建项目'}
            </button>
          </div>
        </footer>
      </form>
    </Modal>
  )
}
