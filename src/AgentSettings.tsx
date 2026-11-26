import { useEffect, useState, type FormEvent } from 'react'
import { Check, Copy, EyeOff } from 'lucide-react'
import type { Project } from './data'
import { serviceRequest } from './api'

interface Agent { id: string; label: string; projectIds: string[]; createdAt: number }

export function AgentSettings({ projects, onBusyChange }: { projects: Project[]; onBusyChange: (busy: boolean) => void }) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [label, setLabel] = useState('Codex')
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [token, setToken] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revoking, setRevoking] = useState('')

  const refresh = async () => setAgents((await serviceRequest('/api/agents')).agents)

  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false) }, [busy, onBusyChange])
  useEffect(() => { void refresh().catch((err: Error) => setError(err.message)) }, [])
  useEffect(() => {
    setProjectIds((ids) => ids.filter((id) => projects.some((project) => project.id === id)))
  }, [projects])

  const issue = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedLabel = label.trim()
    if (!trimmedLabel || projectIds.length === 0 || busy) return
    setBusy(true); setError(''); setToken(''); setCopied(false); setRevoking('')
    try {
      const result = await serviceRequest('/api/agents', 'POST', { label: trimmedLabel, projectIds })
      setToken(result.token)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  const copyToken = async () => {
    if (!token) return
    try {
      await navigator.clipboard.writeText(token)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setError('无法访问剪贴板，请手动选中上方凭证复制。')
    }
  }

  const revokeAgent = async (id: string) => {
    setBusy(true); setError('')
    try {
      await serviceRequest(`/api/agents/${id}`, 'DELETE')
      await refresh()
      setRevoking('')
      setToken('')
      setCopied(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-body agent-settings">
      <p className="modal-intro">给工具单独授权项目。Agent 最多推进到待审查，不能修改已有需求、验收条件或执行权限；审查与验收由人工处理。</p>
      <div className="agent-connection">
        <span>MCP 地址</span>
        <code>{location.origin}/mcp</code>
        <p>使用 HTTP Bearer 凭证连接；本页不会修改 Codex 设置或启动会话。</p>
      </div>
      <form onSubmit={(event) => void issue(event)}>
        <fieldset className="agent-fields" disabled={busy}>
          <h3>新建凭证</h3>
          <label className="field">
            <span>凭证名称</span>
            <input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={60} required />
          </label>
          <fieldset className="agent-projects">
            <legend>
              <span>授权项目 <small>至少选择一项</small></span>
              <span>已选 {projectIds.length} / {projects.length}</span>
            </legend>
            {projects.length === 0 && <p className="agent-empty">暂无可授权项目，请先创建项目。</p>}
            <div className="agent-project-options">
              {projects.map((project) => (
                <label key={project.id} className="agent-project">
                  <input
                    type="checkbox"
                    checked={projectIds.includes(project.id)}
                    onChange={(event) => setProjectIds((ids) => event.target.checked ? [...ids, project.id] : ids.filter((id) => id !== project.id))}
                  />
                  <span>{project.name}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="agent-actions">
            <button className="button primary" type="submit" disabled={!label.trim() || !projectIds.length}>
              生成项目凭证
            </button>
          </div>
        </fieldset>
      </form>
      {token && (
        <div className="field agent-token">
          <div className="agent-token-head">
            <span>凭证仅显示这一次，请妥善保存；关闭后不能找回</span>
            <div className="agent-token-actions">
              <button type="button" className="button secondary agent-mini-btn" onClick={() => void copyToken()}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? '已复制' : '复制凭证'}
              </button>
              <button
                type="button"
                className="button secondary agent-mini-btn"
                onClick={() => { setToken(''); setCopied(false) }}
              >
                <EyeOff size={13} />隐藏
              </button>
            </div>
          </div>
          <textarea readOnly rows={2} aria-label="新 Agent 凭证" value={token} />
          <small>不要发送给无关服务或写入 Git。服务端仅保存摘要，撤销后立即拒绝新请求。</small>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <section className="agent-credentials" aria-label="已授权凭证">
        <h3>已授权凭证 <span>{agents.length}</span></h3>
        {agents.length === 0 && <p className="agent-empty">尚未创建凭证。</p>}
        <ul className="agent-list">
          {agents.map((agent) => (
            <li key={agent.id}>
              <div>
                <strong>{agent.label}</strong>
                <p>
                  {agent.projectIds.map((id) => projects.find((project) => project.id === id)?.name ?? `已删除项目 (${id})`).join('、')}
                </p>
              </div>
              <div className="agent-row-actions">
                {revoking === agent.id ? (
                  <>
                    <button
                      type="button"
                      className="button danger agent-mini-btn"
                      disabled={busy}
                      onClick={() => void revokeAgent(agent.id)}
                    >
                      确认撤销
                    </button>
                    <button
                      type="button"
                      className="button secondary agent-mini-btn"
                      disabled={busy}
                      onClick={() => setRevoking('')}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => setRevoking(agent.id)}
                  >
                    撤销
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
