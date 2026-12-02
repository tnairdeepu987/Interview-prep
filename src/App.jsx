import { useEffect, useMemo, useState } from 'react'
import { QUESTIONS, topicStats, TOTALS } from './content/loader.js'
import { TOPICS, LEVELS } from './content/topics.js'
import { useProgress, useLocalState } from './hooks/useProgress.js'
import Sidebar from './components/Sidebar.jsx'
import QuestionCard from './components/QuestionCard.jsx'
import StudyMode from './components/StudyMode.jsx'
import ProgressView from './components/ProgressView.jsx'

const VIEWS = [
  { id: 'browse', name: 'Browse' },
  { id: 'study', name: 'Study' },
  { id: 'progress', name: 'Progress' },
]

export default function App() {
  const { setStatus, toggleStar, statusOf, isStarred, reset, progress } = useProgress()

  const [view, setView] = useLocalState('view', 'browse')
  const [topic, setTopic] = useLocalState('topic', 'all')
  const [levels, setLevels] = useLocalState('levels', ['mid', 'senior', 'architect'])
  const [statusFilter, setStatusFilter] = useLocalState('statusFilter', 'all')
  const [answeredOnly, setAnsweredOnly] = useLocalState('answeredOnly', false)
  const [theme, setTheme] = useLocalState('theme', 'dark')

  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(() => new Set())
  const [navOpen, setNavOpen] = useState(false)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const stats = useMemo(() => topicStats(), [])

  const mastery = useMemo(() => {
    const m = {}
    for (const t of TOPICS) m[t.id] = 0
    for (const q of QUESTIONS) {
      if (progress[q.id]?.status === 'mastered') m[q.topic] = (m[q.topic] ?? 0) + 1
    }
    return m
  }, [progress])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return QUESTIONS.filter((q) => {
      if (topic === 'starred') {
        if (!isStarred(q.id)) return false
      } else if (topic !== 'all' && q.topic !== topic) return false

      if (!levels.includes(q.level)) return false
      if (answeredOnly && !q.answered) return false
      if (statusFilter !== 'all' && statusOf(q.id) !== statusFilter) return false

      if (needle) {
        const haystack = `${q.question} ${q.short} ${q.tags.join(' ')} ${q.answer} ${q.source}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    })
  }, [query, topic, levels, statusFilter, answeredOnly, isStarred, statusOf])

  function toggleExpanded(id) {
    setExpanded((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  function toggleLevel(id) {
    setLevels((prev) => (prev.includes(id) ? prev.filter((l) => l !== id) : [...prev, id]))
  }

  function jumpToTopic(topicId) {
    setTopic(topicId)
    setView('browse')
    setQuery('')
  }

  return (
    <div className="app">
      <header className="topbar">
        <button className="hamburger" onClick={() => setNavOpen((o) => !o)} aria-label="Toggle topics">
          ☰
        </button>

        <div className="brand">
          <strong>.NET Interview Prep</strong>
          <span className="brand-sub">
            {TOTALS.answered} of {TOTALS.total} answered
          </span>
        </div>

        <nav className="views">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              className={`view-tab ${view === v.id ? 'is-active' : ''}`}
              onClick={() => setView(v.id)}
            >
              {v.name}
            </button>
          ))}
        </nav>

        <input
          className="search"
          type="search"
          placeholder="Search questions, answers, tags…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <button
          className="ghost theme-btn"
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          title="Toggle theme"
        >
          {theme === 'dark' ? '☀' : '☾'}
        </button>
      </header>

      <div className="shell">
        <Sidebar
          stats={stats}
          mastery={mastery}
          activeTopic={topic}
          onSelect={(t) => {
            setTopic(t)
            setNavOpen(false)
          }}
          open={navOpen}
          onClose={() => setNavOpen(false)}
        />

        <main className="main">
          <div className="filters">
            <div className="filter-group">
              <span className="filter-label">Level</span>
              {LEVELS.map((l) => (
                <button
                  key={l.id}
                  className={`chip ${levels.includes(l.id) ? 'is-on' : ''}`}
                  onClick={() => toggleLevel(l.id)}
                  title={l.hint}
                >
                  {l.name}
                </button>
              ))}
            </div>

            <div className="filter-group">
              <span className="filter-label">Status</span>
              {['all', 'unseen', 'learning', 'mastered'].map((s) => (
                <button
                  key={s}
                  className={`chip ${statusFilter === s ? 'is-on' : ''}`}
                  onClick={() => setStatusFilter(s)}
                >
                  {s === 'learning' ? 'review' : s}
                </button>
              ))}
            </div>

            <label className="switch">
              <input
                type="checkbox"
                checked={answeredOnly}
                onChange={(e) => setAnsweredOnly(e.target.checked)}
              />
              Answered only
            </label>

            <span className="result-count">{filtered.length} shown</span>
          </div>

          {view === 'browse' && (
            <div className="list">
              {filtered.length === 0 && (
                <div className="empty">
                  <h2>No matches</h2>
                  <p>Try clearing the search box or turning filters back on.</p>
                </div>
              )}

              {filtered.length > 0 && (
                <div className="list-tools">
                  <button className="ghost" onClick={() => setExpanded(new Set(filtered.map((q) => q.id)))}>
                    Expand all
                  </button>
                  <button className="ghost" onClick={() => setExpanded(new Set())}>
                    Collapse all
                  </button>
                </div>
              )}

              {filtered.map((q, i) => (
                <QuestionCard
                  key={q.id}
                  question={q}
                  index={i + 1}
                  expanded={expanded.has(q.id)}
                  onToggle={() => toggleExpanded(q.id)}
                  status={statusOf(q.id)}
                  starred={isStarred(q.id)}
                  onStatus={(s) => setStatus(q.id, s)}
                  onStar={() => toggleStar(q.id)}
                />
              ))}
            </div>
          )}

          {view === 'study' && (
            <StudyMode
              questions={filtered}
              statusOf={statusOf}
              onStatus={setStatus}
              isStarred={isStarred}
              onStar={toggleStar}
            />
          )}

          {view === 'progress' && (
            <ProgressView
              questions={QUESTIONS}
              statusOf={statusOf}
              stats={stats}
              onReset={reset}
              onJump={jumpToTopic}
            />
          )}
        </main>
      </div>
    </div>
  )
}
