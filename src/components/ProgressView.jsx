import { TOPICS } from '../content/topics.js'

export default function ProgressView({ questions, statusOf, stats, onReset, onJump }) {
  const counts = { unseen: 0, learning: 0, mastered: 0 }
  for (const q of questions) counts[statusOf(q.id)] = (counts[statusOf(q.id)] ?? 0) + 1

  const total = questions.length
  const pct = (n) => (total ? Math.round((n / total) * 100) : 0)

  const rows = TOPICS.map((t) => {
    const list = questions.filter((q) => q.topic === t.id)
    const mastered = list.filter((q) => statusOf(q.id) === 'mastered').length
    const learning = list.filter((q) => statusOf(q.id) === 'learning').length
    return { topic: t, total: list.length, mastered, learning }
  }).filter((r) => r.total > 0)

  const weakest = [...rows]
    .filter((r) => r.total >= 3)
    .sort((a, b) => a.mastered / a.total - b.mastered / b.total)
    .slice(0, 3)

  return (
    <div className="progress-view">
      <h2>Your progress</h2>

      <div className="stat-row">
        <div className="stat">
          <div className="stat-num">{total}</div>
          <div className="stat-label">questions in bank</div>
        </div>
        <div className="stat good">
          <div className="stat-num">{counts.mastered}</div>
          <div className="stat-label">mastered · {pct(counts.mastered)}%</div>
        </div>
        <div className="stat warn">
          <div className="stat-num">{counts.learning}</div>
          <div className="stat-label">needs review</div>
        </div>
        <div className="stat">
          <div className="stat-num">{counts.unseen}</div>
          <div className="stat-label">not started</div>
        </div>
      </div>

      <div className="stackbar">
        <span className="seg good" style={{ width: `${pct(counts.mastered)}%` }} />
        <span className="seg warn" style={{ width: `${pct(counts.learning)}%` }} />
      </div>

      {weakest.length > 0 && counts.mastered + counts.learning > 0 && (
        <>
          <h3>Focus next on</h3>
          <div className="focus-row">
            {weakest.map((r) => (
              <button key={r.topic.id} className="focus-chip" onClick={() => onJump(r.topic.id)}>
                {r.topic.name}
                <span>
                  {r.mastered}/{r.total}
                </span>
              </button>
            ))}
          </div>
        </>
      )}

      <h3>By topic</h3>
      <table className="progress-table">
        <thead>
          <tr>
            <th>Topic</th>
            <th>Mastered</th>
            <th>Review</th>
            <th>Total</th>
            <th className="col-bar" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.topic.id}>
              <td>
                <button className="linkish" onClick={() => onJump(r.topic.id)}>
                  {r.topic.name}
                </button>
              </td>
              <td>{r.mastered}</td>
              <td>{r.learning}</td>
              <td>{r.total}</td>
              <td className="col-bar">
                <span className="minibar wide">
                  <span
                    className="minibar-fill"
                    style={{ width: `${r.total ? (r.mastered / r.total) * 100 : 0}%` }}
                  />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="danger-zone">
        <button
          className="ghost"
          onClick={() => {
            if (confirm('Clear all progress, stars and review marks? This cannot be undone.')) {
              onReset()
            }
          }}
        >
          Reset all progress
        </button>
        <span className="muted">Progress is stored in this browser only (localStorage).</span>
      </div>
    </div>
  )
}
