# .NET Interview Prep

A self-contained study app for .NET / .NET Core / Azure / SQL interview preparation.
Browse questions by topic, self-test in flashcard mode, and track what you've mastered.

Built from two source documents: Anton Martyniuk's *.NET Senior Playbook* (215 questions)
and a collection of LinkedIn-sourced question sets covering architect-level design,
production scenarios, SQL Server, Azure and front-end topics.

## Running it

```bash
npm install
npm run dev
```

Then open the URL Vite prints (default `http://localhost:5173`).

```bash
npm run build     # static output in dist/ — host anywhere
npm run preview   # serve the production build locally
npm run stats     # question counts and answer coverage per topic
```

There is no backend. Progress is stored in your browser's `localStorage`.

## Deploying

`dist/` is a plain static site (`base` is relative, so sub-path hosting works).

- **Azure Static Web Apps** — `swa deploy ./dist`, or point a GitHub Action at the repo
- **GitHub Pages** — publish `dist/`
- **Any web server / blob storage with static hosting**

## Using the app

**Browse** — pick a topic in the sidebar, click a question to reveal the answer.
Questions are collapsed by default so you can self-test first.

**Study** — flashcard mode over whatever the current filters select. Answer out loud,
then reveal. Keyboard: `space` reveal, `1` needs review, `2` got it, `←`/`→` move.

**Progress** — coverage per topic, with the three weakest topics surfaced as
"focus next on". Progress is per-browser and can be reset.

**Filters** — level (mid / senior / architect), status (unseen / review / mastered),
and "answered only" to hide questions whose answers aren't written yet.
Search covers question text, answer bodies, tags and source references.

The `source` pill on each card maps back to the original document — `pdf:Q147`
is question 147 in the Senior Playbook, `docx` is one of the LinkedIn sets — so you
can cross-reference against the source material.

## Content status

Run `npm run stats` for current numbers. At the time of writing: **275 questions,
96 with full answers** (~81,000 words), with the rest present as question-only
entries so the bank is complete and browsable.

Fully answered topics:

| Topic | Questions |
|---|---|
| .NET Core Web API | 19 |
| Authentication & Authorization | 14 |
| Scenario-Based | 12 |
| SQL Server | 12 |
| PostgreSQL | 9 |
| Azure DevOps | 8 |
| Azure App Service | 7 |
| Azure Functions | 5 |

Awaiting answers: C# & .NET Runtime (74), Architecture & System Design (36),
.NET Core / ASP.NET Core (24), Azure Platform (17), Angular & React (16),
EF Core (12).

## Adding or editing content

All content lives in `src/content/md/<topic>.md`. One file per topic; the filename
must match a topic `id` in `src/content/topics.js`.

Questions are separated by a line starting with `@id`. The format:

```markdown
@id webapi-rest-what
@level mid
@tags rest, http, design
@source pdf:Q100, docx
@q What is REST, and how is it implemented in ASP.NET Core Web API?
@short A one-line headline answer, shown in a callout above the full answer.
@a
The full answer, in **markdown**. Tables, fenced code blocks with language tags
(`csharp`, `sql`, `yaml`, `bash`, `json`), blockquotes and lists all render.
```

| Field | Required | Notes |
|---|---|---|
| `@id` | yes | Unique across all files; kebab-case |
| `@q` | yes | Single line |
| `@level` | no | `mid` \| `senior` \| `architect` (default `senior`) |
| `@tags` | no | Comma separated; searchable and shown as pills |
| `@source` | no | Provenance, e.g. `pdf:Q147`, `docx`, `extra` |
| `@short` | no | One-line summary shown as a callout |
| `@a` | no | On its own line; everything after it is the answer. **Omit to leave the question as a stub** — it shows as "answer pending" |

Notes:

- Write `<T>` literally in `@q` / `@short`, not `&lt;T&gt;` — those fields render as
  plain text and React escapes them already.
- Avoid `${` in code samples; the markdown is parsed at runtime but shell examples
  read better as `$VAR` anyway.
- Duplicate `@id` values are logged as a console warning in dev.

To add a topic: add an entry to `TOPICS` in `src/content/topics.js`, then create
`src/content/md/<that-id>.md`.

## Project layout

```
src/
  App.jsx                    view state, filtering, search
  styles.css                 all styling (CSS variables, light/dark)
  content/
    topics.js                topic catalogue and level definitions
    loader.js                parses the markdown files into question objects
    md/*.md                  the content — one file per topic
  components/
    Sidebar.jsx              topic navigation with per-topic progress
    QuestionCard.jsx         collapsible question + answer
    StudyMode.jsx            flashcard mode with keyboard shortcuts
    ProgressView.jsx         coverage dashboard
    Markdown.jsx             marked + highlight.js rendering
  hooks/
    useProgress.js           localStorage-backed progress and preferences
scripts/
  content-stats.mjs          coverage reporting
```

Content is loaded at build time via `import.meta.glob('./md/*.md', { query: '?raw' })`,
so adding a file needs no registration beyond the topic entry.

## A note on the answers

The answers are written for interview use, not as reference documentation. They
aim to include the trade-off and the "what I'd actually do" framing, because most
senior interviews are testing judgment rather than recall. Several end with a
suggested verbal answer — treat those as a structure to adapt, not a script to
memorise. Code targets .NET 10 / .NET 8 (current LTS releases).
