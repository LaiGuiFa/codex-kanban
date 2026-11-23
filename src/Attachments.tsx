import { useState } from 'react'
import { FileText, Paperclip, Upload, X } from 'lucide-react'
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENTS, type Attachment } from './data'
import { uploadAttachment } from './api'

function fileSize(size: number) { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB` }

export function Attachments({ value, onChange, onBusyChange, taskId }: { value: Attachment[]; onChange?: (value: Attachment[]) => void; onBusyChange?: (busy: boolean) => void; taskId?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState('')
  const editable = Boolean(onChange)
  return <section className="attachment-section" aria-label="任务附件">
    <div className="detail-section-heading"><h4><Paperclip size={15} />附件</h4><span>{value.length}/{MAX_TASK_ATTACHMENTS}</span></div>
    {editable && <label className="attachment-upload"><Upload size={15} /><span>{busy ? '正在上传，请稍候…' : '选择图片或常见文件'}</span><input type="file" aria-label="上传任务附件" multiple accept={ATTACHMENT_EXTENSIONS.join(',')} disabled={busy || value.length >= MAX_TASK_ATTACHMENTS} onChange={async (event) => {
      const files = Array.from(event.currentTarget.files ?? [])
      event.currentTarget.value = ''
      setError('')
      if (files.length + value.length > MAX_TASK_ATTACHMENTS || files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) { setError('每个任务最多 10 个附件，每个附件最多 20 MiB。'); return }
      const added = [...value]
      setBusy(true); onBusyChange?.(true)
      try { for (const file of files) { added.push(await uploadAttachment(file)); onChange?.([...added]) } }
      catch (error) { setError(error instanceof Error ? error.message : '上传失败；已成功上传的附件仍保留。') }
      finally { setBusy(false); onBusyChange?.(false) }
    }} /></label>}
    <p className="detail-empty">{editable ? '图片、PDF、文本、CSV/JSON、Office 文档或 ZIP。附件随任务保存，未保存关闭不会关联到任务。' : '图片可预览；普通文件仅下载。添加或移除附件请编辑任务。'}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <ul className="attachment-list">{value.map((file) => {
      const base = taskId ? `/api/tasks/${encodeURIComponent(taskId)}/attachments/${file.id}` : `/api/uploads/${file.id}`
      return <li key={file.id}>
        {file.mimeType.startsWith('image/') ? <a href={`${base}?inline=1`} target="_blank" rel="noreferrer" aria-label={`预览 ${file.name}`}><img src={`${base}?inline=1`} alt={file.name} loading="lazy" /></a> : <span className="attachment-icon"><FileText size={24} /></span>}
        <div><a href={base} download={file.name}>{file.name}</a><small>{fileSize(file.size)}</small></div>
        {onChange && <button type="button" className="icon-button" aria-label={`移除附件 ${file.name}`} disabled={busy} onClick={() => {
          if (removing !== file.id) { setRemoving(file.id); return }
          onChange(value.filter((item) => item.id !== file.id)); setRemoving('')
        }}>{removing === file.id ? '确认' : <X size={15} />}</button>}
      </li>
    })}</ul>
  </section>
}
