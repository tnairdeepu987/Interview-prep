import { TOPICS, TOPIC_BY_ID } from './topics.js'

// Every topic's questions live in one markdown file, src/content/md/<topic>.md.
// Questions are separated by a line starting with "@id ". Recognised fields:
//
//   @id      unique slug (required)
//   @level   mid | senior | architect
//   @tags    comma separated
//   @source  provenance, e.g. "pdf:Q147" or "docx:set3" or "extra"
//   @q       the question, single line (required)
//   @short   one-line summary shown as the "headline" answer
//   @a       everything after this line is the markdown answer
//
// A question with no @a block is a stub: it shows in the bank as "answer pending"
// so the question set is complete and browsable while answers are still being written.
const rawFiles = import.meta.glob('./md/*.md', { query: '?raw', import: 'default', eager: true })

function parseTopicFile(topicId, raw) {
  // Split on lines that begin a new question record.
  const chunks = raw.split(/^(?=@id\s)/m).filter((c) => c.trim().startsWith('@id'))

  return chunks.map((chunk, index) => {
    const lines = chunk.split(/\r?\n/)
    const meta = {}
    let answerStart = -1

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.trim() === '@a' || line.startsWith('@a ')) {
        answerStart = i + 1
        break
      }
      const match = /^@(id|level|tags|source|q|short)\s+([\s\S]*)$/.exec(line)
      if (match) meta[match[1]] = match[2].trim()
    }

    const answer = answerStart >= 0 ? lines.slice(answerStart).join('\n').trim() : ''

    return {
      id: meta.id || `${topicId}-${index + 1}`,
      topic: topicId,
      topicName: TOPIC_BY_ID[topicId]?.name ?? topicId,
      question: meta.q || '(question text missing)',
      short: meta.short || '',
      level: meta.level || 'senior',
      tags: meta.tags
        ? meta.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
      source: meta.source || '',
      answer,
      answered: answer.length > 0,
    }
  })
}

function build() {
  const all = []
  for (const topic of TOPICS) {
    const raw = rawFiles[`./md/${topic.id}.md`]
    if (!raw) continue
    all.push(...parseTopicFile(topic.id, raw))
  }
  return all
}

export const QUESTIONS = build()

// Guard against copy/paste duplicates in the content files — surfaces early in dev.
if (import.meta.env.DEV) {
  const seen = new Set()
  for (const q of QUESTIONS) {
    if (seen.has(q.id)) console.warn(`[content] duplicate question id: ${q.id}`)
    seen.add(q.id)
  }
}

export const QUESTION_BY_ID = Object.fromEntries(QUESTIONS.map((q) => [q.id, q]))

export const ALL_TAGS = [...new Set(QUESTIONS.flatMap((q) => q.tags))].sort()

export function topicStats() {
  const stats = {}
  for (const topic of TOPICS) {
    const list = QUESTIONS.filter((q) => q.topic === topic.id)
    stats[topic.id] = {
      total: list.length,
      answered: list.filter((q) => q.answered).length,
    }
  }
  return stats
}

export const TOTALS = {
  total: QUESTIONS.length,
  answered: QUESTIONS.filter((q) => q.answered).length,
}
