import { useCallback, useEffect, useState } from 'react'

const KEY = 'dotnet-prep:progress:v1'

// status: undefined (unseen) | 'learning' | 'mastered'
// shape: { [questionId]: { status, starred, seenAt } }
function load() {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function useProgress() {
  const [progress, setProgress] = useState(load)

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(progress))
    } catch {
      // storage full or blocked (private mode) — progress just won't persist
    }
  }, [progress])

  const update = useCallback((id, patch) => {
    setProgress((prev) => ({
      ...prev,
      [id]: { ...prev[id], ...patch },
    }))
  }, [])

  const setStatus = useCallback(
    (id, status) => {
      update(id, { status, seenAt: Date.now() })
    },
    [update],
  )

  const toggleStar = useCallback((id) => {
    setProgress((prev) => ({
      ...prev,
      [id]: { ...prev[id], starred: !prev[id]?.starred },
    }))
  }, [])

  const statusOf = useCallback((id) => progress[id]?.status ?? 'unseen', [progress])
  const isStarred = useCallback((id) => Boolean(progress[id]?.starred), [progress])

  const reset = useCallback(() => setProgress({}), [])

  return { progress, setStatus, toggleStar, statusOf, isStarred, reset }
}

export function useLocalState(key, initial) {
  const storageKey = `dotnet-prep:${key}`
  const [value, setValue] = useState(() => {
    try {
      const raw = localStorage.getItem(storageKey)
      return raw !== null ? JSON.parse(raw) : initial
    } catch {
      return initial
    }
  })

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value))
    } catch {
      /* ignore */
    }
  }, [storageKey, value])

  return [value, setValue]
}
