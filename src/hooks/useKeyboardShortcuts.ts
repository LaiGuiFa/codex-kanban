import { useEffect, type RefObject } from 'react'

export function useKeyboardShortcuts(options: {
  disabled: boolean
  searchRef: RefObject<HTMLInputElement | null>
  onNewTask: () => void
}) {
  const { disabled, searchRef, onNewTask } = options
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (disabled) return
      const target = e.target as HTMLElement
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        searchRef.current?.focus()
      }
      if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        onNewTask()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [disabled, searchRef, onNewTask])
}
