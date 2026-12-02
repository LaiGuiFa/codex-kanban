import { useState } from 'react'
import { notificationPreferences, saveNotificationPreferences } from '../desktop-notifications'

export function NotificationSettings() {
  const [prefs, setPrefs] = useState(notificationPreferences)
  const [message, setMessage] = useState('')
  const available = typeof Notification !== 'undefined' && Boolean(navigator.locks)
  const change = (next: typeof prefs) => { saveNotificationPreferences(next); setPrefs(notificationPreferences()) }
  return <details className="notification-settings"><summary>桌面通知{prefs.enabled ? '：已开启' : '：关闭'}</summary><div>
    <p>仅提醒待审批、执行失败和待验收。默认只显示任务编号与状态。</p>
    <button type="button" className="button secondary compact-btn" disabled={!available} onClick={async () => {
      if (prefs.enabled) { change({ ...prefs, enabled: false }); return }
      try {
        const permission = await Notification.requestPermission()
        change({ ...prefs, enabled: permission === 'granted' })
        setMessage(permission === 'granted' ? '' : '通知未获授权，看板操作不受影响。')
      } catch { setMessage('无法启用通知，看板操作不受影响。') }
    }}>{prefs.enabled ? '关闭通知' : '开启通知'}</button>
    <label><input type="checkbox" checked={prefs.showTitle} onChange={(event) => change({ ...prefs, showTitle: event.target.checked })} />在通知中显示任务标题（可能包含隐私）</label>
    {!available && <p>当前浏览器不支持可靠的多标签页通知去重，桌面通知不可用。</p>}
    {message && <p role="status">{message}</p>}
  </div></details>
}
