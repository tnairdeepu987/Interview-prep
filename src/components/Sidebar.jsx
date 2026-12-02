import { TOPICS, GROUPS } from '../content/topics.js'

function Bar({ done, total }) {
  const pct = total ? Math.round((done / total) * 100) : 0
  return (
    <span className="minibar" title={`${done} of ${total} mastered`}>
      <span className="minibar-fill" style={{ width: `${pct}%` }} />
    </span>
  )
}

export default function Sidebar({ stats, mastery, activeTopic, onSelect, open, onClose }) {
  const allTotal = Object.values(stats).reduce((a, s) => a + s.total, 0)
  const allMastered = Object.values(mastery).reduce((a, m) => a + m, 0)

  return (
    <>
      {open && <div className="scrim" onClick={onClose} />}
      <aside className={`sidebar ${open ? 'is-open' : ''}`}>
        <button
          className={`topic-row ${activeTopic === 'all' ? 'is-active' : ''}`}
          onClick={() => onSelect('all')}
        >
          <span className="topic-name">All topics</span>
          <span className="topic-count">{allTotal}</span>
          <Bar done={allMastered} total={allTotal} />
        </button>

        <button
          className={`topic-row ${activeTopic === 'starred' ? 'is-active' : ''}`}
          onClick={() => onSelect('starred')}
        >
          <span className="topic-name">★ Starred</span>
        </button>

        {GROUPS.map((group) => (
          <div key={group} className="topic-group">
            <div className="group-label">{group}</div>
            {TOPICS.filter((t) => t.group === group).map((t) => {
              const s = stats[t.id] ?? { total: 0, answered: 0 }
              return (
                <button
                  key={t.id}
                  className={`topic-row ${activeTopic === t.id ? 'is-active' : ''}`}
                  onClick={() => onSelect(t.id)}
                  title={t.blurb}
                >
                  <span className="topic-name">{t.name}</span>
                  <span className="topic-count">{s.total}</span>
                  <Bar done={mastery[t.id] ?? 0} total={s.total} />
                </button>
              )
            })}
          </div>
        ))}
      </aside>
    </>
  )
}
