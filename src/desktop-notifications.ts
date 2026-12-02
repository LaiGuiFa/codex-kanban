export const NOTIFICATION_PREFS_KEY = 'kanban-notifications-v1'
const SEEN_KEY = 'kanban-notification-events-v1'
const openNotices = new Set<Notification>()
let notificationGeneration = 0
export function closeDesktopNotifications() {
  notificationGeneration++
  for (const notice of openNotices) notice.close()
  openNotices.clear()
}
export interface NotificationPreferences { enabled: boolean; showTitle: boolean }
export function notificationPreferences(): NotificationPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(NOTIFICATION_PREFS_KEY) ?? '{}')
    return { enabled: value?.enabled === true, showTitle: value?.showTitle === true }
  } catch { return { enabled: false, showTitle: false } }
}
export function saveNotificationPreferences(value: NotificationPreferences) {
  try { localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(value)) } catch { /* 无持久存储时不启用通知。 */ }
}
// Web Locks 串行化多标签页的读取/认领；缺少原子锁或存储时不发送桌面通知。
export async function notifyOnce(key: string, taskId: string, title: string, label: string, onClick: () => void, stillCurrent: () => boolean) {
  if (typeof Notification === 'undefined' || !navigator.locks || Notification.permission !== 'granted') return
  const generation = notificationGeneration
  await navigator.locks.request('kanban-desktop-notification', () => {
    const prefs = notificationPreferences()
    if (!prefs.enabled || generation !== notificationGeneration || !stillCurrent()) return
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
      const seen = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
      if (seen.includes(key)) return
      localStorage.setItem(SEEN_KEY, JSON.stringify([...seen.slice(-499), key]))
      const notice = new Notification(`${taskId} · ${label}`, { body: prefs.showTitle ? title : '打开看板处理', tag: key })
      openNotices.add(notice)
      notice.onclick = () => { notice.close(); openNotices.delete(notice); if (stillCurrent()) { window.focus(); onClick() } }
      setTimeout(() => { notice.close(); openNotices.delete(notice) }, 15_000)
    } catch { /* 通知或存储不可用不影响任务操作。 */ }
  }).catch(() => {})
}
