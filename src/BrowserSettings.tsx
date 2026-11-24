import { useEffect, useState } from 'react'
import { forgetBrowserAuthentication, requestPairingAddress, serviceRequest } from './api'

interface RememberedBrowser { id: string; label: string; createdAt: number; current: boolean }

export function BrowserSettings({ connected, onBusyChange }: { connected: boolean; onBusyChange: (busy: boolean) => void }) {
  const [browsers, setBrowsers] = useState<RememberedBrowser[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [pairingUrl, setPairingUrl] = useState('')
  const [revoking, setRevoking] = useState('')
  const refresh = async () => setBrowsers((await serviceRequest('/api/browsers')).browsers)
  useEffect(() => { onBusyChange(busy); return () => onBusyChange(false) }, [busy, onBusyChange])
  useEffect(() => { if (connected) void refresh().catch((error: Error) => setError(error.message)); else { setBrowsers([]); setPairingUrl('') } }, [connected])
  const getPairing = async () => {
    setBusy(true); setError(''); setMessage(''); setPairingUrl('')
    try {
      if (connected) setPairingUrl((await serviceRequest('/api/pairing', 'POST', {})).url)
      else setMessage(await requestPairingAddress())
    } catch (error) { setError(error instanceof Error ? error.message : '获取配对地址失败') }
    finally { setBusy(false) }
  }
  return <div className="modal-body">
    <p className="modal-intro">首次配对后记住当前浏览器，关闭页面或服务重启后自动恢复认证。清除站点数据或撤销浏览器后，需要重新配对。</p>
    <button className="button secondary" disabled={busy} onClick={() => void getPairing()}>重新获取配对地址</button>
    {!connected && <p className="detail-empty">当前浏览器尚未认证。点击后，完整配对地址会重新显示在服务启动终端，无需重启服务。</p>}
    {pairingUrl && <div className="field agent-token"><span>完整配对地址（用于授权浏览器，请勿公开）</span><textarea readOnly rows={3} aria-label="完整配对地址" value={pairingUrl} /><button className="button secondary" disabled={busy} onClick={async () => {
      try { await navigator.clipboard.writeText(pairingUrl); setMessage('配对地址已复制。'); setError('') }
      catch { setError('无法自动复制，请选中上方完整地址手动复制。') }
    }}>复制配对地址</button></div>}
    {message && <p className="detail-empty" role="status">{message}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {connected && <>
      <h4 className="browser-list-heading">已记住的浏览器</h4>
      <p className="detail-empty">撤销后，该浏览器已建立的会话也会失效。撤销当前浏览器将退出并刷新页面。</p>
      <ul className="agent-list">{browsers.map((browser) => <li key={browser.id}><div><strong>{browser.label}{browser.current ? '（当前浏览器）' : ''}</strong><p>配对于 {new Date(browser.createdAt).toLocaleString('zh-CN')}</p></div><button className="button secondary" disabled={busy} onClick={async () => {
        if (revoking !== browser.id) { setRevoking(browser.id); return }
        setBusy(true); setError(''); setPairingUrl(''); setMessage('')
        try {
          await serviceRequest(`/api/browsers/${browser.id}`, 'DELETE')
          if (browser.current) { forgetBrowserAuthentication(); location.reload(); return }
          await refresh(); setRevoking(''); setMessage('已撤销该浏览器。')
        } catch (error) { setError(error instanceof Error ? error.message : '撤销失败') }
        finally { setBusy(false) }
      }}>{revoking === browser.id ? browser.current ? '确认撤销并退出' : '确认撤销' : '撤销'}</button></li>)}</ul>
    </>}
  </div>
}
