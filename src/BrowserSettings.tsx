import { useEffect, useState, type FormEvent } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { BoardRequestError, forgetBrowserAuthentication, redeemOneTimeKey, serviceRequest, type PairingKeyStatus } from './api'

interface RememberedBrowser { id: string; label: string; createdAt: number; current: boolean }

export function OneTimeKeyPairing({
  keyStatus = 'available',
  onPaired,
  onRecheck,
  onBusyChange,
}: {
  keyStatus?: PairingKeyStatus
  onPaired: () => void
  onRecheck?: () => Promise<void>
  onBusyChange?: (busy: boolean) => void
}) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<PairingKeyStatus>(keyStatus)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => { setStatus(keyStatus) }, [keyStatus])
  useEffect(() => { onBusyChange?.(busy); return () => onBusyChange?.(false) }, [busy, onBusyChange])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = key.trim()
    if (!trimmed) {
      setError('请输入一次性配对码。')
      return
    }
    setBusy(true); setError(''); setNotice('')
    try {
      await redeemOneTimeKey(trimmed)
      onPaired()
    } catch (err) {
      if (err instanceof BoardRequestError && err.keyStatus) setStatus(err.keyStatus)
      setError(err instanceof Error ? err.message : '配对失败，请核对配对码。')
    } finally {
      setBusy(false)
    }
  }

  return <form className="pairing-form" onSubmit={(event) => void submit(event)}>
    <p className="modal-intro">
      请打开项目目录下的 <code>one_time_key.json</code>，输入本次启动生成的一次性配对码。配对成功后将记住当前浏览器，重启服务后自动恢复；配对码仅可使用一次。
    </p>
    {status === 'used' && (
      <div className="pairing-status-note" role="status">
        本次启动的一次性配对码已使用。如需配对当前浏览器，请重启服务生成新的 <code>one_time_key.json</code>。
      </div>
    )}
    {status === 'invalidated' && (
      <div className="pairing-status-note" role="status">
        当前一次性配对码因错误次数过多已作废。请重启服务生成新的 <code>one_time_key.json</code>。
      </div>
    )}
    <label className="field">
      <span>一次性配对码</span>
      <input
        className="pairing-key-input"
        type="text"
        value={key}
        onChange={(event) => { setKey(event.target.value); if (error) setError('') }}
        placeholder="例如：XXXX-XXXX-XXXX"
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
      />
    </label>
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p className="detail-empty" role="status">{notice}</p>}
    <div className="pairing-actions">
      <button className="button primary" type="submit" disabled={busy || !key.trim()}>
        {busy ? '正在验证…' : '确认配对'}
      </button>
      {onRecheck && status !== 'available' && (
        <button className="button secondary" type="button" disabled={busy} onClick={async () => {
          setBusy(true); setError(''); setNotice('')
          try { await onRecheck(); setNotice('已重新检查服务状态。') }
          catch (err) { setError(err instanceof Error ? err.message : '检查失败。') }
          finally { setBusy(false) }
        }}>
          我已重启，重新检查
        </button>
      )}
    </div>
  </form>
}

export function BrowserSettings({
  connected,
  keyStatus,
  onPaired,
  onRecheck,
  onBusyChange,
}: {
  connected: boolean
  keyStatus?: PairingKeyStatus
  onPaired: () => void
  onRecheck?: () => Promise<void>
  onBusyChange: (busy: boolean) => void
}) {
  const [browsers, setBrowsers] = useState<RememberedBrowser[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [revoking, setRevoking] = useState('')
  const [freshKey, setFreshKey] = useState('')
  const [copiedKey, setCopiedKey] = useState(false)

  const refresh = async () => setBrowsers((await serviceRequest('/api/browsers')).browsers)

  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false) }, [busy, onBusyChange])
  useEffect(() => {
    if (connected) void refresh().catch((err: Error) => setError(err.message))
    else { setBrowsers([]); setFreshKey(''); setCopiedKey(false) }
  }, [connected])

  if (!connected) {
    return <div className="modal-body">
      <OneTimeKeyPairing keyStatus={keyStatus} onPaired={onPaired} onRecheck={onRecheck} onBusyChange={setBusy} />
    </div>
  }

  const regenerateKey = async () => {
    setBusy(true); setError(''); setMessage(''); setCopiedKey(false)
    try {
      const issued = await serviceRequest('/api/browsers/pairing-key', 'POST', {}) as { key: string; createdAt: string }
      setFreshKey(issued.key)
      setMessage('已生成新的一次性配对码并同步写入 one_time_key.json，仅可使用一次。')
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成新配对码失败。')
    } finally {
      setBusy(false)
    }
  }

  const copyFreshKey = async () => {
    if (!freshKey) return
    try {
      await navigator.clipboard.writeText(freshKey)
      setCopiedKey(true)
      setMessage('配对码已复制到剪贴板，请勿粘贴到公开位置。')
    } catch {
      setError('剪贴板复制受限，请直接选中配对码手动复制。')
    }
  }

  return <div className="modal-body">
    <p className="modal-intro">
      首次配对后会记住当前浏览器，关闭页面或服务重启后自动恢复认证。如需配对新浏览器，无需重启服务，可直接在此重新生成一次性配对码并复制使用。
    </p>
    <div className="pairing-reissue-bar">
      <button type="button" className="button secondary compact-btn" disabled={busy} onClick={() => void regenerateKey()}>
        <RefreshCw size={13} />
        重新生成配对码
      </button>
      {freshKey && (
        <div className="pairing-generated-box" role="region" aria-label="新生成的一次性配对码">
          <code className="pairing-generated-code">{freshKey}</code>
          <button type="button" className="button primary compact-btn" onClick={() => void copyFreshKey()}>
            {copiedKey ? <Check size={13} /> : <Copy size={13} />}
            {copiedKey ? '已复制' : '一键复制'}
          </button>
          <button type="button" className="text-button" onClick={() => { setFreshKey(''); setCopiedKey(false) }}>
            隐藏
          </button>
        </div>
      )}
    </div>
    {message && <p className="detail-empty" role="status">{message}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <h4 className="browser-list-heading">已记住的浏览器</h4>
    <p className="detail-empty">撤销后，该浏览器已建立的会话也会失效。撤销当前浏览器将退出并重新要求配对。</p>
    <ul className="agent-list">
      {browsers.map((browser) => (
        <li key={browser.id}>
          <div>
            <strong>{browser.label}{browser.current ? '（当前浏览器）' : ''}</strong>
            <p>配对于 {new Date(browser.createdAt).toLocaleString('zh-CN')}</p>
          </div>
          <button className="button secondary" disabled={busy} onClick={async () => {
            if (revoking !== browser.id) { setRevoking(browser.id); return }
            setBusy(true); setError(''); setMessage('')
            try {
              await serviceRequest(`/api/browsers/${browser.id}`, 'DELETE')
              if (browser.current) { forgetBrowserAuthentication(); location.reload(); return }
              await refresh(); setRevoking(''); setMessage('已撤销该浏览器。')
            } catch (err) { setError(err instanceof Error ? err.message : '撤销失败') }
            finally { setBusy(false) }
          }}>
            {revoking === browser.id ? browser.current ? '确认撤销并退出' : '确认撤销' : '撤销'}
          </button>
        </li>
      ))}
    </ul>
  </div>
}
