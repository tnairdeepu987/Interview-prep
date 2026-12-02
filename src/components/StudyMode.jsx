import { useCallback, useEffect, useMemo, useState } from 'react'
import Markdown from './Markdown.jsx'

function shuffle(arr, seed) {
  const a = [...arr]
  let s = seed
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) % 4294967296
    const j = s % (i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export default function StudyMode({ questions, statusOf, onStatus, isStarred, onStar }) {
  const [seed, setSeed] = useState(() => Date.now() % 100000)
  const [pos, setPos] = useState(0)
  const [revealed, setRevealed] = useState(false)

  const deck = useMemo(() => shuffle(questions, seed), [questions, seed])
  const current = deck[pos]

  const next = useCallback(() => {
    setRevealed(false)
    setPos((p) => (p + 1 < deck.length ? p + 1 : 0))
  }, [deck.length])

  const prev = useCallback(() => {
    setRevealed(false)
    setPos((p) => (p - 1 >= 0 ? p - 1 : deck.length - 1))
  }, [deck.length])

  const mark = useCallback(
    (status) => {
      if (current) onStatus(current.id, status)
      next()
    },
    [current, next, onStatus],
  )

  useEffect(() => {
    function onKey(e) {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return
      if (e.code === 'Space') {
        e.preventDefault()
        setRevealed((r) => !r)
      } else if (e.key === 'ArrowRight' || e.key === 'j') next()
      else if (e.key === 'ArrowLeft' || e.key === 'k') prev()
      else if (e.key === '1') mark('learning')
      else if (e.key === '2') mark('mastered')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [next, prev, mark])

  // Reset to the top of the deck whenever the filtered set changes size.
  useEffect(() => {
    setPos(0)
    setRevealed(false)
  }, [questions.length, seed])

  if (!current) {
    return (
      <div className="empty">
        <h2>Nothing in the deck</h2>
        <p>Widen your filters — no questions match the current topic and level selection.</p>
      </div>
    )
  }

  return (
    <div className="study">
      <div className="study-bar">
        <span className="study-pos">
          {pos + 1} / {deck.length}
        </span>
        <span className="study-topic">{current.topicName}</span>
        <span className={`pill level-${current.level}`}>{current.level}</span>
        {current.source && <span className="pill pill-src">{current.source}</span>}
        <span className="study-bar-right">
          <button className="ghost" onClick={() => onStar(current.id)}>
            {isStarred(current.id) ? '★' : '☆'}
          </button>
          <button className="ghost" onClick={() => setSeed(Date.now() % 100000)}>
            Reshuffle
          </button>
        </span>
      </div>

      <div className="flashcard">
        <h2 className="flash-q">{current.question}</h2>

        {!revealed ? (
          <div className="flash-hidden">
            <p className="flash-hint">
              Answer it out loud first — say the <em>what</em>, the <em>why</em>, the{' '}
              <em>trade-off</em>, and a real example. Then reveal.
            </p>
            <button className="primary" onClick={() => setRevealed(true)}>
              Reveal answer <kbd>space</kbd>
            </button>
          </div>
        ) : (
          <div className="flash-answer">
            {current.short && <p className="headline">{current.short}</p>}
            {current.answered ? (
              <Markdown source={current.answer} />
            ) : (
              <p className="pending">No written answer yet for this question.</p>
            )}
          </div>
        )}
      </div>

      <div className="study-controls">
        <button className="ghost" onClick={prev}>
          ← Back
        </button>
        <button className="warn-btn" onClick={() => mark('learning')}>
          Needs review <kbd>1</kbd>
        </button>
        <button className="good-btn" onClick={() => mark('mastered')}>
          Got it <kbd>2</kbd>
        </button>
        <button className="ghost" onClick={next}>
          Skip →
        </button>
      </div>

      <p className="kbd-hint">
        <kbd>space</kbd> reveal · <kbd>1</kbd> needs review · <kbd>2</kbd> got it ·{' '}
        <kbd>←</kbd>/<kbd>→</kbd> move
      </p>
    </div>
  )
}
