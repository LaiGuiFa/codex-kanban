import type { DetailTab } from './ui-preferences.ts'

export interface TaskLocation { projectId: string; taskId: string | null; tab: DetailTab }
const validId = (value: string | null) => value && value.length <= 100 && !/[\x00-\x1f]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value) ? value : null
const tabs = new Set(['overview', 'codex', 'review', 'discussion'])

export function readTaskLocation(search: string): TaskLocation | null {
  const params = new URLSearchParams(search)
  if (!['project', 'task', 'tab'].some((key) => params.has(key))) return null
  return {
    projectId: validId(params.get('project')) ?? 'all',
    taskId: validId(params.get('task')),
    tab: tabs.has(params.get('tab') ?? '') ? params.get('tab') as DetailTab : 'overview',
  }
}

// 分享链接只承载定位；不沿用输入 URL 中的正文、凭证、路径或无关查询。
export function taskLocationUrl(base: string, location: TaskLocation): string {
  const url = new URL(base)
  url.username = ''; url.password = ''
  url.search = ''; url.hash = ''
  if (location.projectId !== 'all' && validId(location.projectId)) url.searchParams.set('project', location.projectId)
  if (location.taskId && validId(location.taskId)) {
    url.searchParams.set('task', location.taskId)
    url.searchParams.set('tab', tabs.has(location.tab) ? location.tab : 'overview')
  }
  return url.href
}
