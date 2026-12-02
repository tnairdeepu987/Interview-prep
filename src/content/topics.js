// Topic catalogue. `id` must match the markdown filename in src/content/md/<id>.md
export const TOPICS = [
  {
    id: 'csharp',
    name: 'C# & .NET Runtime',
    group: 'Language & Platform',
    blurb: 'Types, OOP, generics, LINQ, async/await, threading, GC, Span, CLR/JIT/AOT, tooling.',
  },
  {
    id: 'dotnetcore',
    name: '.NET Core / ASP.NET Core',
    group: 'Language & Platform',
    blurb: 'Hosting, request pipeline, middleware, filters, DI lifetimes, configuration, logging, health checks.',
  },
  {
    id: 'webapi',
    name: '.NET Core Web API',
    group: 'Language & Platform',
    blurb: 'REST design, model binding, versioning, validation, error handling, rate limiting, OpenAPI.',
  },
  {
    id: 'efcore',
    name: 'EF Core & Data Access',
    group: 'Data',
    blurb: 'DbContext, change tracking, loading strategies, N+1, concurrency, migrations, Dapper trade-offs.',
  },
  {
    id: 'sqlserver',
    name: 'SQL Server',
    group: 'Data',
    blurb: 'Indexes, execution plans, query tuning, CTEs, window functions, deadlocks, isolation levels.',
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    group: 'Data',
    blurb: 'MVCC, vacuum, index types, JSONB, EXPLAIN ANALYZE, partitioning, and how it differs from SQL Server.',
  },
  {
    id: 'auth',
    name: 'Authentication & Authorization',
    group: 'Security',
    blurb: 'OAuth 2.0, OpenID Connect, JWT, refresh tokens, cookies, policies, claims, Entra ID, API security.',
  },
  {
    id: 'azuredevops',
    name: 'Azure DevOps',
    group: 'Cloud & DevOps',
    blurb: 'YAML pipelines, stages, templates, environments, approvals, artifacts, secure CI/CD, IaC.',
  },
  {
    id: 'appservice',
    name: 'Azure App Service',
    group: 'Cloud & DevOps',
    blurb: 'Plans, scaling, deployment slots, configuration, diagnostics, networking, troubleshooting 5xx.',
  },
  {
    id: 'functions',
    name: 'Azure Functions',
    group: 'Cloud & DevOps',
    blurb: 'Triggers and bindings, isolated worker, hosting plans, cold starts, Durable Functions, scaling.',
  },
  {
    id: 'azure',
    name: 'Azure Platform & Services',
    group: 'Cloud & DevOps',
    blurb: 'Service Bus, Event Grid/Hub, Key Vault, managed identity, App Insights, AKS, cost, DR, HA.',
  },
  {
    id: 'architecture',
    name: 'Architecture & System Design',
    group: 'Design',
    blurb: 'Microservices, CQRS, clean architecture, resilience, caching, idempotency, multi-tenancy, observability.',
  },
  {
    id: 'scenarios',
    name: 'Scenario-Based',
    group: 'Design',
    blurb: 'Production troubleshooting and design-under-pressure questions that decide senior interviews.',
  },
  {
    id: 'frontend',
    name: 'Angular & React',
    group: 'Design',
    blurb: 'Full-stack credibility: lifecycle, change detection, RxJS, hooks, state, interceptors, performance.',
  },
]

export const TOPIC_BY_ID = Object.fromEntries(TOPICS.map((t) => [t.id, t]))

export const GROUPS = [...new Set(TOPICS.map((t) => t.group))]

export const LEVELS = [
  { id: 'mid', name: 'Mid', hint: 'Expected from any working .NET developer' },
  { id: 'senior', name: 'Senior', hint: 'Depth, trade-offs, production experience' },
  { id: 'architect', name: 'Architect', hint: 'System design, org-scale decisions' },
]
