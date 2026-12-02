import Markdown from './Markdown.jsx'

const LEVEL_LABEL = { mid: 'Mid', senior: 'Senior', architect: 'Architect' }

export default function QuestionCard({
  question,
  index,
  expanded,
  onToggle,
  status,
  starred,
  onStatus,
  onStar,
}) {
  return (
    <article className={`card ${expanded ? 'is-open' : ''} status-${status}`}>
      <header className="card-head">
        <button className="card-q" onClick={onToggle} aria-expanded={expanded}>
          <span className="card-num">{index}</span>
          <span className="card-qtext">{question.question}</span>
          <span className="card-chev" aria-hidden="true">
            {expanded ? '−' : '+'}
          </span>
        </button>
      </header>

      <div className="card-meta">
        <span className={`pill level-${question.level}`}>{LEVEL_LABEL[question.level] ?? question.level}</span>
        <span className="pill pill-topic">{question.topicName}</span>
        {question.tags.slice(0, 5).map((t) => (
          <span key={t} className="pill pill-tag">
            {t}
          </span>
        ))}
        {question.source && <span className="pill pill-src">{question.source}</span>}
        {!question.answered && <span className="pill pill-todo">answer pending</span>}

        <span className="card-actions">
          <button
            className={`ghost ${starred ? 'is-on' : ''}`}
            onClick={onStar}
            title="Star this question"
          >
            {starred ? '★' : '☆'}
          </button>
          <button
            className={`ghost ${status === 'learning' ? 'is-on warn' : ''}`}
            onClick={() => onStatus(status === 'learning' ? 'unseen' : 'learning')}
            title="Mark as needs review"
          >
            Review
          </button>
          <button
            className={`ghost ${status === 'mastered' ? 'is-on good' : ''}`}
            onClick={() => onStatus(status === 'mastered' ? 'unseen' : 'mastered')}
            title="Mark as mastered"
          >
            Got it
          </button>
        </span>
      </div>

      {expanded && (
        <div className="card-body">
          {question.short && <p className="headline">{question.short}</p>}
          {question.answered ? (
            <Markdown source={question.answer} />
          ) : (
            <p className="pending">
              A full answer for this one hasn't been written yet. The question is here so the bank
              stays complete — see the README for how the content batches are being filled in.
            </p>
          )}
        </div>
      )}
    </article>
  )
}
