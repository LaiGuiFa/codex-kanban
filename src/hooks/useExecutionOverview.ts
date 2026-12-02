import { useEffect, useRef, useState } from 'react'
import { BoardRequestError, serviceRequest } from '../api'
import type { Task } from '../data'
import type { ExecutionSummary } from '../execution-overview'
import { notifyOnce } from '../desktop-notifications'
import { isSseLive, onServerEvent } from '../sse'

export function useExecutionOverview(connected: boolean, tasks: Task[], onOpen: (id: string) => void, onUnauthorized?: () => void) {
  const [summaries, setSummaries] = useState<ExecutionSummary[]>([])
  const [stale, setStale] = useState(false)
  const taskRef = useRef(tasks)
  const openRef = useRef(onOpen)
  taskRef.current = tasks
  openRef.current = onOpen
  const baseline = useRef(new Map<string, Set<string>>())
  const initialized = useRef(false)
  useEffect(() => {
    if (!connected) {
      initialized.current = false
      if (!connected) setSummaries([])
      return
    }
    let active = true
    let pending = false
    let again = false
    const sync = async () => {
      if (pending) { again = true; return }
      pending = true
      try {
        const value = await serviceRequest('/api/codex/summaries') as { summaries?: ExecutionSummary[]; acceptance?: { taskId: string; eventId: string }[] }
        if (!active) return
        const ids = new Set(taskRef.current.map((task) => task.id))
        const fresh = (value.summaries ?? []).filter((summary) => ids.has(summary.taskId))
        setSummaries(fresh)
        setStale(false)
        const next = new Map<string, Set<string>>()
        for (const task of taskRef.current) {
          const summary = fresh.find((entry) => entry.taskId === task.id)
          const acceptance = value.acceptance?.find((entry) => entry.taskId === task.id)
          const events: { key: string; label: string }[] = []
          if (acceptance) events.push({ key: `${task.id}:acceptance:${acceptance.eventId}`, label: '待验收' })
          const runKey = `${task.id}:${summary?.runId}:${summary?.turnId ?? ''}`
          if (summary?.status === 'failed') events.push({ key: `${runKey}:failed`, label: '执行失败' })
          if (summary?.pendingApprovalCount || summary?.status === 'waiting_approval') {
            for (const id of summary.approvalKey?.split(',').filter(Boolean) ?? ['waiting']) events.push({ key: `${runKey}:approval:${id}`, label: '待审批' })
          }
          next.set(task.id, new Set(events.map((event) => event.key)))
          for (const event of events) {
            if (initialized.current && baseline.current.has(task.id) && !baseline.current.get(task.id)!.has(event.key)) {
              void notifyOnce(event.key, task.id, task.title, event.label, () => openRef.current(task.id), () => active && taskRef.current.some((current) => current.id === task.id))
            }
          }
        }
        baseline.current = next
        initialized.current = true
      } catch (error) {
        if (!active) return
        initialized.current = false
        setStale(true)
        if (error instanceof BoardRequestError && error.status === 401) { setSummaries([]); onUnauthorized?.() }
      } finally {
        pending = false
        if (again && active) { again = false; void sync() }
      }
    }
    initialized.current = false
    void sync()
    const unsub = onServerEvent('codex', () => { void sync() })
    const unboard = onServerEvent('board', () => { void sync() })
    const unstatus = onServerEvent('status', () => { initialized.current = false; void sync() })
    const restored = () => { if (document.visibilityState !== 'hidden') { initialized.current = false; void sync() } }
    document.addEventListener('visibilitychange', restored)
    const timer = setInterval(() => { void sync() }, isSseLive() ? 15_000 : 3_000)
    return () => { active = false; unsub(); unboard(); unstatus(); document.removeEventListener('visibilitychange', restored); clearInterval(timer) }
  }, [connected, onUnauthorized])

  return { summaries: connected ? summaries : [], stale }
}
