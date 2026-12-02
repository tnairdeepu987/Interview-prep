// Reports question counts and answer coverage per topic.
// Run with: npm run stats
import { readdirSync, readFileSync } from 'node:fs'
import { join, basename } from 'node:path'

const MD_DIR = join(import.meta.dirname, '..', 'src', 'content', 'md')

let totalQuestions = 0
let totalAnswered = 0
let totalWords = 0
const rows = []

for (const file of readdirSync(MD_DIR).filter((f) => f.endsWith('.md'))) {
  const raw = readFileSync(join(MD_DIR, file), 'utf8')
  const chunks = raw.split(/^(?=@id\s)/m).filter((c) => c.trim().startsWith('@id'))

  let answered = 0
  let words = 0

  for (const chunk of chunks) {
    const answerStart = chunk.search(/^@a\s*$/m)
    if (answerStart !== -1) {
      const answer = chunk.slice(answerStart + 3).trim()
      if (answer.length > 0) {
        answered++
        words += answer.split(/\s+/).length
      }
    }
  }

  rows.push({
    topic: basename(file, '.md'),
    questions: chunks.length,
    answered,
    pending: chunks.length - answered,
    words,
  })

  totalQuestions += chunks.length
  totalAnswered += answered
  totalWords += words
}

rows.sort((a, b) => b.questions - a.questions)

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)

console.log('')
console.log(pad('TOPIC', 16), padL('QUESTIONS', 10), padL('ANSWERED', 9), padL('PENDING', 8), padL('WORDS', 8))
console.log('-'.repeat(55))

for (const row of rows) {
  console.log(
    pad(row.topic, 16),
    padL(row.questions, 10),
    padL(row.answered, 9),
    padL(row.pending, 8),
    padL(row.words.toLocaleString(), 8),
  )
}

console.log('-'.repeat(55))
console.log(
  pad('TOTAL', 16),
  padL(totalQuestions, 10),
  padL(totalAnswered, 9),
  padL(totalQuestions - totalAnswered, 8),
  padL(totalWords.toLocaleString(), 8),
)
console.log('')
console.log(
  `Answer coverage: ${Math.round((totalAnswered / totalQuestions) * 100)}% ` +
    `(${totalAnswered}/${totalQuestions})`,
)
console.log('')
