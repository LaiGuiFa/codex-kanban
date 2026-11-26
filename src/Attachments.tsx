import { useState } from 'react'
import { FileText, Paperclip, Upload, X } from 'lucide-react'
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENTS, type Attachment } from './data'
import { uploadAttachment } from './api'

function fileSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB` }

export function Attachments({
  value,
  onChange,
  onBusyChange,
  taskId,
  hideHeader = false,
}: {
  value: Attachment[]
  onChange?: (value: Attachment[]) => void
  onBusyChange?: (busy: boolean) => void
  taskId?: string
  hideHeader?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState('')
  const editable = Boolean(onChange)
  const limitReached = value.length >= MAX_TASK_ATTACHMENTS
  return (
    <section className={`attachment-section ${hideHeader ? 'attachment-embedded' : ''}`} aria-label="任务附件">
      {!hideHeader && (
        <div className="detail-section-heading">
          <h4><Paperclip size={15} />附件</h4>
          <span className="section-count-badge">{value.length}/{MAX_TASK_ATTACHMENTS}</span>
        </div>
      )}
      {editable && (
        <label className={`attachment-upload ${busy || limitReached ? 'is-disabled' : ''}`}>
          <span className="attachment-upload-icon"><Upload size={16} /></span>
          <span className="attachment-upload-copy">
            <strong>{busy ? '正在上传，请稍候…' : limitReached ? '已达到附件数量上限' : '点击选择图片或文件'}</strong>
            <small>支持图片、PDF、文本、Office 文档与 ZIP，单个不超过 20 MiB</small>
          </span>
          <input
            type="file"
            className="sr-only-input"
            aria-label="上传任务附件"
            multiple
            accept={ATTACHMENT_EXTENSIONS.join(',')}
            disabled={busy || limitReached}
            onChange={async (event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              setError('')
              if (files.length + value.length > MAX_TASK_ATTACHMENTS || files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) {
                setError('每个任务最多 10 个附件，每个附件最多 20 MiB。')
                return
              }
              const added = [...value]
              setBusy(true); onBusyChange?.(true)
              try {
                for (const file of files) {
                  added.push(await uploadAttachment(file))
                  onChange?.([...added])
                }
              } catch (error) {
                setError(error instanceof Error ? error.message : '上传失败；已成功上传的附件仍保留。')
              } finally {
                setBusy(false); onBusyChange?.(false)
              }
            }}
          />
        </label>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {value.length > 0 ? (
        <ul className="attachment-list">
          {value.map((file) => {
            const base = taskId ? `/api/tasks/${encodeURIComponent(taskId)}/attachments/${file.id}` : `/api/uploads/${file.id}`
            return (
              <li key={file.id}>
                {file.mimeType.startsWith('image/') ? (
                  <a className="attachment-thumb" href={`${base}?inline=1`} target="_blank" rel="noreferrer" aria-label={`预览 ${file.name}`}>
                    <img src={`${base}?inline=1`} alt={file.name} loading="lazy" />
                  </a>
                ) : (
                  <span className="attachment-icon"><FileText size={20} /></span>
                )}
                <div className="attachment-meta">
                  <a href={base} download={file.name} title={file.name}>{file.name}</a>
                  <small>{fileSize(file.size)}</small>
                </div>
                {onChange && (
                  <button
                    type="button"
                    className={`icon-button attachment-remove ${removing === file.id ? 'is-confirming' : ''}`}
                    aria-label={`移除附件 ${file.name}`}
                    disabled={busy}
                    onClick={() => {
                      if (removing !== file.id) { setRemoving(file.id); return }
                      onChange(value.filter((item) => item.id !== file.id))
                      setRemoving('')
                    }}
                  >
                    {removing === file.id ? '确认' : <X size={14} />}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        !editable && <p className="detail-empty compact-empty">暂无附件，点击右上角「编辑」可补充参考文件。</p>
      )}
    </section>
  )
}
