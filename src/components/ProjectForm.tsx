import { useState, type FormEvent } from 'react'
import { Check, Plus } from 'lucide-react'
import type { Project } from '../data'
import { Modal } from './ui'

export function ProjectForm({
  project,
  onClose,
  onSave,
  feedback,
}: {
  project?: Project
  onClose: () => void
  onSave: (name: string, path: string) => void
  feedback?: string
}) {
  const [name, setName] = useState(project?.name ?? '')
  const [path, setPath] = useState(project?.path ?? '')
  const [error, setError] = useState('')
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
              placeholder="例如：E:\projects\my-app"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <span className="field-caption">Git diff 和 Codex 执行使用此目录，请填写 Git 工作区根目录。</span>
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="modal-footer">
          <button className="button secondary" type="button" onClick={onClose}>
            取消
          </button>
          <button className="button primary" type="submit">
            {project ? <Check size={16} /> : <Plus size={16} />}
            {project ? '保存修改' : '创建项目'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
