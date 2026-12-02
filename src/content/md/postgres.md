@id pg-vs-sqlserver
@level senior
@tags comparison, sql-server, migration
@source extra
@q What are the main differences between PostgreSQL and SQL Server that matter to a .NET developer?
@short Postgres uses MVCC so readers never block writers, folds unquoted identifiers to lowercase, is case-sensitive by default, needs external connection pooling, and requires VACUUM. SQL Server has better default tooling and locking-based reads unless you enable snapshot isolation.
@a
| | SQL Server | PostgreSQL |
|---|---|---|
| **Concurrency model** | Locking by default; MVCC only with snapshot isolation enabled | **MVCC always** — readers never block writers |
| **Identifier casing** | Case-insensitive, preserved | Unquoted identifiers folded to **lowercase**; `"Quoted"` preserves case |
| **String comparison** | Case-**insensitive** by default collation | Case-**sensitive** by default |
| **Connections** | Thread-based, cheap | **Process per connection** — expensive; needs PgBouncer at scale |
| **Maintenance** | Index rebuilds, statistics | **VACUUM/autovacuum** is mandatory, not optional |
| **Limit syntax** | `TOP` / `OFFSET…FETCH` | `LIMIT … OFFSET` (also supports `OFFSET…FETCH`) |
| **Auto-increment** | `IDENTITY` | `GENERATED … AS IDENTITY` or `serial` |
| **Upsert** | `MERGE` (historically buggy) | `INSERT … ON CONFLICT` (clean, atomic) |
| **JSON** | `nvarchar` + `JSON_VALUE`, `json` type in 2025 | **`jsonb`** — binary, GIN-indexable, first-class |
| **Index types** | B-tree, columnstore, full-text, spatial | B-tree, **GIN, GiST, BRIN**, hash, SP-GiST |
| **Boolean type** | ❌ `bit` | ✅ real `boolean` |
| **Arrays** | ❌ | ✅ native array columns |
| **Cost** | Licensed | Open source |

## The four that actually bite during a migration

### 1. Identifier casing

```sql
-- SQL Server: these are the same thing
SELECT CustomerId FROM Customers;
SELECT customerid FROM customers;

-- PostgreSQL: unquoted identifiers are folded to lowercase.
CREATE TABLE Customers (CustomerId int);   -- actually creates "customers"."customerid"
SELECT CustomerId FROM Customers;          -- works — both folded
SELECT "CustomerId" FROM "Customers";      -- ❌ ERROR: relation "Customers" does not exist
```

EF Core's Npgsql provider quotes everything, so `Customers.CustomerId` becomes `"Customers"."CustomerId"` and works — but then hand-written SQL and psql sessions must quote too. Most teams adopt **snake_case** to avoid the whole problem:

```csharp
builder.Services.AddDbContext<AppDbContext>(options => options
    .UseNpgsql(connectionString)
    .UseSnakeCaseNamingConvention());   // EFCore.NamingConventions package
// Customer.FirstName → customers.first_name — idiomatic Postgres, no quoting needed
```

### 2. Case-sensitive string comparison

```sql
-- SQL Server (default collation): matches 'Deepu', 'DEEPU', 'deepu'
SELECT * FROM Customers WHERE Name = 'deepu';

-- PostgreSQL: matches only exactly 'deepu'
SELECT * FROM customers WHERE name = 'deepu';
```

This silently breaks login-by-email, search, and any lookup ported from SQL Server. Options:

```sql
-- Best: the citext type — case-insensitive text, indexable
CREATE EXTENSION IF NOT EXISTS citext;
ALTER TABLE customers ALTER COLUMN email TYPE citext;

-- Or a case-insensitive collation (PG 12+)
CREATE COLLATION case_insensitive (provider = icu, locale = 'und-u-ks-level2', deterministic = false);

-- Or an expression index if you must use lower()
CREATE INDEX ix_customers_email_lower ON customers (lower(email));
SELECT * FROM customers WHERE lower(email) = lower(@email);   -- now SARGable
```

In EF Core, `EF.Functions.ILike(c.Name, "deepu%")` maps to Postgres `ILIKE` for case-insensitive matching.

### 3. Connection pooling is not optional

Postgres forks a **process** per connection (~5–10 MB each). 500 connections is 500 processes, and throughput *falls* past roughly 2–4× your core count.

```csharp
// Npgsql pools client-side — always keep this on and sized deliberately
"Host=…;Database=…;Maximum Pool Size=25;Minimum Pool Size=2;Connection Idle Lifetime=300"
```

At scale — many app instances, or serverless/Functions that scale out — put **PgBouncer** in front (transaction pooling mode). This is a genuine architectural difference from SQL Server; a .NET dev who's only used SQL Server will happily configure a 200-connection pool per instance and wonder why the database falls over.

Note: PgBouncer in transaction mode breaks prepared statements, so set `No Reset On Close=true;Max Auto Prepare=0` or use `Multiplexing`.

### 4. `DateTime` and `timestamptz`

Npgsql 6+ enforces a strict mapping that trips up ported code:

```csharp
// timestamp with time zone  ⇄  DateTime with Kind = Utc      ✅
// timestamp without time zone ⇄ DateTime with Kind = Unspecified

var when = DateTime.Now;              // Kind = Local
entity.CreatedAt = when;              // ❌ throws on save against timestamptz

entity.CreatedAt = DateTime.UtcNow;   // ✅
```

The right answer is to standardise on `timestamptz` and `DateTime.UtcNow` (or `DateTimeOffset`) everywhere. There's a legacy opt-out (`AppContext.SetSwitch("Npgsql.EnableLegacyTimestampBehavior", true)`) — mention it as a migration crutch, not a solution.

## Things Postgres does better, worth naming

- **`INSERT … ON CONFLICT`** — a genuinely atomic, race-free upsert, unlike `MERGE`'s well-documented concurrency issues.
- **`jsonb` with GIN indexes** — you can index *inside* a JSON document and query it efficiently.
- **Partial and expression indexes** — SQL Server has filtered indexes but no expression indexes.
- **`RETURNING`** on `INSERT`/`UPDATE`/`DELETE` — get the affected rows back in one statement.
- **Extensions** — PostGIS, `pg_trgm` for fuzzy search, `TimescaleDB`, `pgvector` for embeddings.
- **Transactional DDL** — you can roll back a schema change. Migrations become much safer.

## Things SQL Server does better

- **Tooling** — SSMS, Query Store, and the execution-plan viewer are still ahead of `pgAdmin` and `EXPLAIN`.
- **No VACUUM to reason about.** Postgres bloat and autovacuum tuning is real operational work.
- **Columnstore indexes** for analytics in the same engine.
- **Always On availability groups** are more mature than built-in Postgres replication tooling (though Patroni and managed services close the gap).

@id pg-mvcc
@level senior
@tags mvcc, concurrency, vacuum
@source extra
@q How does PostgreSQL's MVCC work, and why does it require VACUUM?
@short Every write creates a new row version stamped with transaction ids (xmin/xmax) rather than overwriting in place, so readers never block writers. Old versions become dead tuples that VACUUM must reclaim — otherwise the table bloats and transaction ids can wrap around.
@a
## How MVCC works

Postgres never updates a row in place. Every row version carries hidden system columns:

- **`xmin`** — the transaction id that created this version
- **`xmax`** — the transaction id that deleted/superseded it (0 if live)

```sql
SELECT xmin, xmax, ctid, * FROM accounts WHERE account_id = 1;
--  xmin  | xmax |  ctid  | account_id | balance
--  1042  |   0  | (0,1)  |     1      | 500.00
```

An `UPDATE` is really *insert a new version + mark the old one dead*:

```sql
BEGIN;                                          -- suppose this is txid 1050
UPDATE accounts SET balance = 400 WHERE account_id = 1;
-- Old version: xmin=1042, xmax=1050  (dead once 1050 commits)
-- New version: xmin=1050, xmax=0
COMMIT;
```

Each transaction sees a **snapshot**: row versions whose `xmin` committed before it started and whose `xmax` hadn't. The consequences are the headline features:

- **Readers never block writers. Writers never block readers.** No shared read locks exist at all.
- **`READ UNCOMMITTED` is meaningless** — Postgres treats it as `READ COMMITTED`. Dirty reads are structurally impossible.
- **No `NOLOCK` equivalent, and none needed.** Reads are already non-blocking and consistent.

Compare with SQL Server, where the default `READ COMMITTED` takes shared locks and readers *do* block writers — unless you enable `READ_COMMITTED_SNAPSHOT`, which implements essentially the Postgres behaviour using a `tempdb` version store.

## Why VACUUM is mandatory

Dead tuples don't disappear. Without cleanup:

**1. Table and index bloat.** A table updated a million times holds a million dead versions. Disk grows, and — worse — sequential scans read all those dead pages, so queries slow down proportionally to the bloat.

**2. Transaction ID wraparound.** XIDs are **32-bit**. After ~2 billion transactions they wrap, and rows could appear to be from the future. Postgres prevents data corruption by refusing to accept new writes:

```
ERROR: database is not accepting commands to avoid wraparound data loss in database "mydb"
HINT: Stop the postmaster and vacuum that database in single-user mode.
```

That's a full outage, and it's the classic Postgres horror story. `VACUUM` *freezes* old row versions, marking them as visible to everyone, which retires their XIDs.

**3. Stale statistics and the visibility map.** `VACUUM` (via `ANALYZE`) updates planner statistics and maintains the visibility map that enables **index-only scans**.

## VACUUM in practice

```sql
-- Regular VACUUM: marks dead space reusable. Non-blocking, runs concurrently.
VACUUM ANALYZE accounts;

-- VACUUM FULL: rewrites the table, returning space to the OS.
-- ⚠️ Takes an ACCESS EXCLUSIVE lock — the table is unavailable. Never casually in production.
VACUUM FULL accounts;

-- The production alternative: pg_repack rebuilds without a long exclusive lock.
```

The key distinction: **plain `VACUUM` makes space reusable *by the table*; `VACUUM FULL` returns it to the filesystem.** Routine maintenance is the former.

**Autovacuum** does this automatically, but its defaults are tuned for small databases. On a large, hot table it fires far too late:

```sql
-- Default: vacuum when dead tuples exceed 20% of the table.
-- On a 100M-row table that's 20M dead tuples before anything happens.
ALTER TABLE accounts SET (
    autovacuum_vacuum_scale_factor = 0.02,   -- 2% instead of 20%
    autovacuum_vacuum_threshold = 1000,
    autovacuum_analyze_scale_factor = 0.01,
    autovacuum_vacuum_cost_limit = 1000      -- let it work faster
);
```

## Monitoring — what I'd actually put on a dashboard

```sql
-- Bloat and vacuum health per table
SELECT
    schemaname, relname,
    n_live_tup, n_dead_tup,
    ROUND(100.0 * n_dead_tup / NULLIF(n_live_tup + n_dead_tup, 0), 2) AS dead_pct,
    last_autovacuum, last_autoanalyze,
    autovacuum_count
FROM   pg_stat_user_tables
WHERE  n_dead_tup > 1000
ORDER  BY n_dead_tup DESC;

-- Wraparound risk: how close is any database to the 2-billion limit?
SELECT
    datname,
    age(datfrozenxid) AS xid_age,
    ROUND(100.0 * age(datfrozenxid) / 2000000000, 2) AS pct_toward_wraparound
FROM   pg_database
ORDER  BY xid_age DESC;

-- Long-running transactions BLOCK vacuum — this is the usual root cause of bloat
SELECT pid, now() - xact_start AS duration, state, left(query, 80) AS query
FROM   pg_stat_activity
WHERE  xact_start IS NOT NULL AND now() - xact_start > interval '5 minutes'
ORDER  BY duration DESC;
```

**That last query is the one that matters most.** `VACUUM` cannot remove a dead tuple that any open snapshot might still need. A single forgotten `BEGIN;` in a psql session, an idle-in-transaction connection from a buggy app, or a stale replication slot will stop vacuum from reclaiming *anything* across the whole database — and the table bloats without limit while autovacuum appears to be running fine.

## The .NET connection

This is where it becomes a code review issue:

```csharp
// ❌ Holds a transaction open across an HTTP call — blocks VACUUM for its duration
await using var transaction = await _db.Database.BeginTransactionAsync(ct);
var order = await _db.Orders.FindAsync([id], ct);
await _paymentGateway.ChargeAsync(order.Total, ct);   // 3 seconds of network I/O
order.Status = OrderStatus.Paid;
await _db.SaveChangesAsync(ct);
await transaction.CommitAsync(ct);

// ✅ Do the external call outside the transaction; keep the transaction short.
var order = await _db.Orders.FindAsync([id], ct);
var result = await _paymentGateway.ChargeAsync(order.Total, ct);

await using var transaction = await _db.Database.BeginTransactionAsync(ct);
order.Status = OrderStatus.Paid;
order.PaymentReference = result.Reference;
await _db.SaveChangesAsync(ct);
await transaction.CommitAsync(ct);
```

Also watch for **connection leaks that leave sessions `idle in transaction`** — a `DbContext` not disposed, or an exception path that skips `CommitAsync`/`RollbackAsync`. On SQL Server that's a blocking problem; on Postgres it's *also* a bloat problem, which makes it worse and less obvious.

> The summary: "MVCC is why Postgres reads don't block writes and why there's no `NOLOCK` culture. The price is that dead tuples accumulate, so `VACUUM` isn't housekeeping you can skip — it's part of correctness, because of XID wraparound. The failure I'd look for first is a long-running or idle-in-transaction session, because that stops vacuum reclaiming anything database-wide."

@id pg-index-types
@level senior
@tags indexes, gin, gist, brin
@source extra
@q What index types does PostgreSQL offer, and when would you use each?
@short B-tree for ordinary comparisons and ordering; GIN for containment queries over jsonb, arrays and full-text; GiST for geometric, range and nearest-neighbour; BRIN for very large naturally-ordered tables; hash for equality only. Plus partial and expression indexes, which cut across all of them.
@a
| Type | Best for | Supports |
|---|---|---|
| **B-tree** *(default)* | Equality, ranges, sorting, uniqueness | `= < <= > >= BETWEEN IN`, `ORDER BY`, `LIKE 'prefix%'` |
| **GIN** | Composite values — "does this contain that?" | `jsonb @>`, arrays `@> && `, full-text `@@`, `pg_trgm` |
| **GiST** | Geometric, ranges, nearest-neighbour | PostGIS, `tsrange &&`, `<->` KNN |
| **BRIN** | Huge tables with natural physical ordering | Range predicates on correlated columns |
| **Hash** | Equality only | `=` — nothing else |
| **SP-GiST** | Non-balanced, partitioned data | quadtrees, IP prefixes, text prefixes |

## B-tree — the default, and usually right

```sql
CREATE INDEX ix_orders_created_at ON orders (created_at DESC);
CREATE UNIQUE INDEX ux_customers_email ON customers (email);

-- Composite: column order matters, same as SQL Server. Leftmost prefix rule applies.
CREATE INDEX ix_orders_status_created ON orders (status, created_at DESC);
```

**Index-only scans** are the Postgres analogue of a covering index. PG 11+ supports `INCLUDE`:

```sql
CREATE INDEX ix_orders_customer ON orders (customer_id) INCLUDE (total, status);
```

An index-only scan also needs the **visibility map** to be current — which means a recently vacuumed table. That's a nice link back to why VACUUM affects read performance, not just space.

## GIN — the one that makes Postgres special

```sql
-- Indexing INSIDE a jsonb document
CREATE INDEX ix_events_payload ON events USING GIN (payload);

SELECT * FROM events WHERE payload @> '{"type": "order.created"}';       -- uses the index
SELECT * FROM events WHERE payload -> 'user' ->> 'tier' = 'premium';    -- does NOT

-- jsonb_path_ops is smaller and faster, but only supports @> and @?
CREATE INDEX ix_events_payload_path ON events USING GIN (payload jsonb_path_ops);

-- Expression index for a specific hot key — much smaller than indexing the whole document
CREATE INDEX ix_events_type ON events ((payload ->> 'type'));

-- Array containment
CREATE INDEX ix_articles_tags ON articles USING GIN (tags);
SELECT * FROM articles WHERE tags @> ARRAY['postgres'];
SELECT * FROM articles WHERE tags && ARRAY['postgres', 'dotnet'];   -- overlaps

-- Full-text search
ALTER TABLE articles ADD search_vector tsvector
    GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || body)) STORED;
CREATE INDEX ix_articles_fts ON articles USING GIN (search_vector);

SELECT title, ts_rank(search_vector, query) AS rank
FROM   articles, websearch_to_tsquery('english', 'postgres indexing') query
WHERE  search_vector @@ query
ORDER  BY rank DESC;

-- Fuzzy / trigram matching — makes LIKE '%middle%' indexable, which B-tree cannot do
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX ix_customers_name_trgm ON customers USING GIN (name gin_trgm_ops);
SELECT * FROM customers WHERE name ILIKE '%smit%';           -- now uses the index
SELECT * FROM customers ORDER BY name <-> 'smith' LIMIT 10;  -- similarity ranking
```

**The `pg_trgm` point is worth volunteering** — "make `LIKE '%term%'` fast" is normally impossible in SQL Server without full-text search, and here it's one index.

**GIN trade-off:** slower to update than B-tree and larger. `fastupdate` batches insertions into a pending list, which speeds writes but makes some reads scan that list. For write-heavy JSON, an expression index on the specific key you query beats indexing the whole document.

## BRIN — tiny indexes for enormous tables

```sql
-- A 500M-row time-series table where rows are inserted in time order.
-- A B-tree on created_at would be gigabytes; this BRIN is a few megabytes.
CREATE INDEX ix_metrics_time_brin ON metrics USING BRIN (created_at) WITH (pages_per_range = 64);

SELECT * FROM metrics WHERE created_at BETWEEN '2026-09-01' AND '2026-09-02';
```

BRIN stores min/max per block range and skips ranges that can't match. **It only works when physical order correlates with the column** — insert-ordered timestamps, monotonic IDs. On randomly distributed data it's useless. Check first:

```sql
SELECT attname, correlation FROM pg_stats WHERE tablename = 'metrics' AND attname = 'created_at';
-- correlation near 1.0 or -1.0 → BRIN will work well
```

## Partial and expression indexes — cross-cutting and underused

```sql
-- Partial: index only the rows you actually query. Tiny and fast.
CREATE INDEX ix_orders_pending ON orders (created_at DESC)
    WHERE status = 'pending';

-- Enforce "one active subscription per customer" without a trigger
CREATE UNIQUE INDEX ux_active_subscription ON subscriptions (customer_id)
    WHERE cancelled_at IS NULL;

-- Expression: makes a function call SARGable
CREATE INDEX ix_customers_email_lower ON customers (lower(email));
SELECT * FROM customers WHERE lower(email) = lower($1);
```

That unique partial index is an elegant pattern — a business rule enforced by the database with no application code and no race condition.

## Hash — narrow usefulness

```sql
CREATE INDEX ix_sessions_token ON sessions USING HASH (token);
```

Equality only: no ranges, no sorting, no uniqueness. Slightly smaller than B-tree for long values. WAL-logged and crash-safe only from PG 10 onward. Honest answer: **rarely worth it** — B-tree does everything hash does plus more, and the size difference seldom justifies the loss of flexibility.

## Operational notes that matter in production

```sql
-- ALWAYS use CONCURRENTLY in production: builds without an exclusive write lock.
CREATE INDEX CONCURRENTLY ix_orders_customer ON orders (customer_id);
-- Costs: two table passes, cannot run inside a transaction, and on failure
-- leaves an INVALID index you must drop manually.

SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;

-- Find unused indexes
SELECT
    schemaname, relname, indexrelname,
    idx_scan,
    pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM   pg_stat_user_indexes
WHERE  idx_scan = 0 AND indexrelname NOT LIKE '%_pkey'
ORDER  BY pg_relation_size(indexrelid) DESC;
```

EF Core exposes most of this:

```csharp
modelBuilder.Entity<Event>()
    .HasIndex(e => e.Payload)
    .HasMethod("gin");

modelBuilder.Entity<Order>()
    .HasIndex(o => o.CreatedAt)
    .HasFilter("status = 'pending'")     // partial index
    .HasDatabaseName("ix_orders_pending");
```

@id pg-explain-analyze
@level senior
@tags explain, performance, tuning
@source extra
@q How do you read EXPLAIN ANALYZE output in PostgreSQL to diagnose a slow query?
@short EXPLAIN (ANALYZE, BUFFERS) runs the query and reports actual time, rows and loops per node. Compare estimated vs actual rows to find planner misestimates, look for Seq Scans on large tables, check loops on nested nodes, and watch for disk-based sorts or hash batches.
@a
## Always use the full form

```sql
EXPLAIN (ANALYZE, BUFFERS, VERBOSE, SETTINGS, FORMAT TEXT)
SELECT c.name, COUNT(o.order_id) AS order_count, SUM(o.total) AS revenue
FROM   customers c
JOIN   orders o ON o.customer_id = c.customer_id
WHERE  o.created_at >= '2026-01-01'
GROUP  BY c.customer_id, c.name
ORDER  BY revenue DESC
LIMIT  20;
```

- **`ANALYZE`** actually executes the query and reports real timings. ⚠️ It executes writes too — wrap `INSERT`/`UPDATE`/`DELETE` in `BEGIN; … ROLLBACK;`.
- **`BUFFERS`** shows shared hits vs reads — the difference between cache-warm and disk-bound.
- **`SETTINGS`** shows non-default planner settings, which is invaluable when a query behaves differently across environments.

## Reading the output

```
Limit  (cost=48210.55..48210.60 rows=20 width=48) (actual time=892.451..892.457 rows=20 loops=1)
  Buffers: shared hit=12 read=8214
  ->  Sort  (cost=48210.55..48338.12 rows=51028 width=48) (actual time=892.449..892.452 rows=20 loops=1)
        Sort Key: (sum(o.total)) DESC
        Sort Method: top-N heapsort  Memory: 28kB
        ->  HashAggregate  (cost=45912.30..46422.58 rows=51028 width=48) (actual time=871.201..884.933 rows=48122 loops=1)
              Group Key: c.customer_id, c.name
              Batches: 1  Memory Usage: 6161kB
              ->  Hash Join  (cost=1842.63..40118.44 rows=772515 width=26) (actual time=18.442..612.887 rows=771204 loops=1)
                    Hash Cond: (o.customer_id = c.customer_id)
                    ->  Seq Scan on orders o  (cost=0.00..36255.00 rows=772515 width=14) (actual time=0.019..341.552 rows=771204 loops=1)
                          Filter: (created_at >= '2026-01-01'::date)
                          Rows Removed by Filter: 428796
                    ->  Hash  (cost=1204.28..1204.28 rows=51028 width=20) (actual time=18.311..18.312 rows=51028 loops=1)
                          Buckets: 65536  Batches: 1  Memory Usage: 3113kB
                          ->  Seq Scan on customers c  (cost=0.00..1204.28 rows=51028 width=20)
Planning Time: 0.412 ms
Execution Time: 893.201 ms
```

**Read it inside-out** — the innermost/most-indented node runs first.

### The numbers that matter

| Field | Meaning |
|---|---|
| `cost=start..total` | Planner's arbitrary cost units. Useful only for **comparing** nodes |
| `rows=` (in `cost=`) | **Estimated** rows |
| `actual time=first..last` | Real milliseconds, **per loop** |
| `rows=` (in `actual`) | **Actual** rows, **per loop** |
| `loops=` | How many times this node ran |

**Total time for a node = `actual time` (last) × `loops`.** Forgetting to multiply by `loops` is the most common misreading — a node showing `actual time=0.021..0.024 rows=1 loops=500000` is 12 seconds, not 24 microseconds.

### What I look for, in order

**1. Estimated vs actual row divergence.** This is the highest-signal check. `rows=1` estimated vs `rows=400000` actual means the planner chose a nested loop for what needed a hash join. Root causes: stale statistics, correlated columns, or a non-SARGable predicate.

```sql
ANALYZE orders;                                    -- refresh statistics
ALTER TABLE orders ALTER COLUMN status SET STATISTICS 1000;   -- finer histogram
CREATE STATISTICS stx_orders_status_created (dependencies)
    ON status, created_at FROM orders;             -- multivariate: PG 10+
```

Extended statistics are the fix for correlated columns — the planner otherwise assumes independence and multiplies selectivities, badly underestimating.

**2. `Seq Scan` on a large table with a selective filter.** In the plan above, `Rows Removed by Filter: 428796` on a sequential scan is the smoking gun:

```sql
CREATE INDEX ix_orders_created_at ON orders (created_at) INCLUDE (customer_id, total);
```

Note a `Seq Scan` isn't automatically wrong — when a query touches 40% of a table, a scan genuinely beats an index. Judge it by the ratio of returned rows to filtered rows.

**3. Sorts and hashes spilling to disk.**

```
Sort Method: external merge  Disk: 24560kB      ← spilled, needs more work_mem
Sort Method: quicksort  Memory: 3113kB          ← fine, in memory
Batches: 8  Memory Usage: 4096kB                ← hash spilled to 8 batches
```

`work_mem` is **per sort/hash node per connection**, not global — the classic misconfiguration is setting it to 512MB globally and running out of RAM under concurrency.

```sql
SET LOCAL work_mem = '64MB';   -- for this transaction only; the safe way
```

**4. `Rows Removed by Filter`** high on any node — you're reading rows to throw them away. Index or restructure.

**5. `BUFFERS`.** `shared hit` is cache; `shared read` is disk. A query with `read=8214` is I/O-bound; the same query with `hit=8214` after warming is a completely different problem.

**6. Nested Loop with high `loops`.** Usually the visible symptom of the misestimate in point 1.

## The scan types

| Node | Meaning |
|---|---|
| **Seq Scan** | Read the whole table |
| **Index Scan** | Walk the index, fetch each row from the heap |
| **Index Only Scan** | Everything came from the index — no heap access. The fastest case |
| **Bitmap Index Scan + Bitmap Heap Scan** | Collect matching pages, then read them in physical order. Chosen for medium selectivity — more efficient than many random single-row fetches |

An `Index Only Scan` degrading to `Index Scan` with high `Heap Fetches` means the visibility map is stale → the table needs vacuuming.

## Tooling and monitoring

**Paste the plan into [explain.dalibo.com](https://explain.dalibo.com) or explain.depesz.com** — they highlight the expensive node and estimation errors visually. Genuinely worth naming in an interview; nobody enjoys reading raw text plans.

```sql
-- Find the queries worth optimising in the first place
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

SELECT
    calls,
    ROUND(total_exec_time::numeric, 1)  AS total_ms,
    ROUND(mean_exec_time::numeric, 2)   AS mean_ms,
    rows,
    ROUND(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS cache_hit_pct,
    left(query, 100) AS query
FROM   pg_stat_statements
ORDER  BY total_exec_time DESC
LIMIT  20;
```

Order by **total** time, not mean — the same reasoning as SQL Server's Query Store.

```sql
-- Log slow queries so you catch them without being logged in
ALTER SYSTEM SET log_min_duration_statement = '1000ms';
ALTER SYSTEM SET auto_explain.log_min_duration = '3000ms';   -- plans for the worst ones
ALTER SYSTEM SET auto_explain.log_analyze = on;
```

`auto_explain` capturing plans for slow queries automatically is the single best thing to enable before you need it.

@id pg-jsonb
@level senior
@tags jsonb, json, indexing
@source extra
@q What is the difference between json and jsonb in PostgreSQL, and how do you query and index JSON data?
@short json stores the text verbatim; jsonb stores a parsed binary form that is deduplicated, reordered, indexable with GIN and far faster to query. Use jsonb unless you must preserve exact input formatting and key order.
@a
| | `json` | `jsonb` |
|---|---|---|
| **Storage** | Exact input text | Decomposed binary |
| **Parse cost** | On every read | Once, on write |
| **Preserves key order / whitespace** | ✅ | ❌ |
| **Duplicate keys** | Kept | Last one wins |
| **Indexable (GIN)** | ❌ | ✅ |
| **Containment operators** (`@>`, `?`) | ❌ | ✅ |
| **Write speed** | Slightly faster | Slightly slower |

**Use `jsonb`.** The only reason for `json` is a legal/audit requirement to store the byte-exact original document.

## Querying

```sql
CREATE TABLE events (
    event_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payload    jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
```

```sql
-- Operators, and the crucial -> vs ->> distinction
SELECT
    payload -> 'user'                AS user_object,  -- returns jsonb
    payload -> 'user' ->> 'email'    AS email,        -- returns text
    payload #> '{items,0,sku}'       AS first_sku,    -- path, returns jsonb
    payload #>> '{items,0,sku}'      AS first_sku_txt -- path, returns text
FROM events;

-- Containment: @> is "left contains right". This is the indexable workhorse.
SELECT * FROM events WHERE payload @> '{"type": "order.created"}';
SELECT * FROM events WHERE payload @> '{"user": {"tier": "premium"}}';   -- nested

-- Key existence
SELECT * FROM events WHERE payload ? 'discount_code';        -- has the key
SELECT * FROM events WHERE payload ?| ARRAY['a', 'b'];       -- has ANY key
SELECT * FROM events WHERE payload ?& ARRAY['a', 'b'];       -- has ALL keys

-- JSONPath (PG 12+) — powerful for conditions inside arrays
SELECT * FROM events
WHERE  payload @? '$.items[*] ? (@.quantity > 10)';

-- Expanding arrays into rows
SELECT e.event_id, item ->> 'sku' AS sku, (item ->> 'quantity')::int AS qty
FROM   events e
CROSS  JOIN LATERAL jsonb_array_elements(e.payload -> 'items') AS item;

-- Aggregating back into JSON
SELECT jsonb_agg(jsonb_build_object('sku', sku, 'total', total)) FROM sales_summary;
```

## Indexing — the part that determines whether this is fast

```sql
-- 1. Full GIN index: supports @>, ?, ?|, ?&, @?, @@
CREATE INDEX ix_events_payload ON events USING GIN (payload);

-- 2. jsonb_path_ops: ~2-3x smaller and faster, but ONLY @> and @?
--    Cannot answer key-existence (?) queries.
CREATE INDEX ix_events_payload_path ON events USING GIN (payload jsonb_path_ops);

-- 3. Expression index on a single hot key — smallest and fastest of all
--    when you always filter on the same field.
CREATE INDEX ix_events_type ON events ((payload ->> 'type'));
SELECT * FROM events WHERE payload ->> 'type' = 'order.created';   -- uses it

-- 4. Combine with a partial index
CREATE INDEX ix_events_premium ON events ((payload -> 'user' ->> 'id'))
    WHERE payload @> '{"user": {"tier": "premium"}}';
```

**The trap that catches everyone:** a GIN index on the whole document serves `@>` but **not** `->>` equality.

```sql
-- ✅ Uses the GIN index
WHERE payload @> '{"type": "order.created"}'

-- ❌ Does NOT use the GIN index — needs the expression index instead
WHERE payload ->> 'type' = 'order.created'
```

These look equivalent and index completely differently. Always confirm with `EXPLAIN`.

## Generated columns — the pattern I'd usually reach for

```sql
-- Promote a hot JSON field to a real typed column, maintained automatically.
ALTER TABLE events
ADD COLUMN event_type text GENERATED ALWAYS AS (payload ->> 'type') STORED;

CREATE INDEX ix_events_event_type ON events (event_type);

-- Now query it like any normal column: plain B-tree, full statistics,
-- ordinary planner behaviour, and it works naturally in EF Core.
SELECT * FROM events WHERE event_type = 'order.created';
```

This gives you schema-on-read flexibility for the long tail *and* first-class relational performance for the fields you actually filter on. It's the best of both, and worth proposing.

## In EF Core with Npgsql

```csharp
public sealed class Event
{
    public long EventId { get; set; }

    // Option A: strongly typed POCO, serialised to jsonb automatically
    public EventPayload Payload { get; set; } = new();

    // Option B: JsonDocument for schemaless data
    public JsonDocument? RawPayload { get; set; }
}

modelBuilder.Entity<Event>(entity =>
{
    entity.Property(e => e.Payload).HasColumnType("jsonb");
    entity.HasIndex(e => e.Payload).HasMethod("gin");
});
```

```csharp
// Npgsql translates these into jsonb operators server-side
var premium = await _db.Events
    .Where(e => e.Payload.User.Tier == "premium")     // → payload #>> '{User,Tier}'
    .ToListAsync(ct);

// Explicit containment, which is what actually uses the GIN index
var created = await _db.Events
    .Where(e => EF.Functions.JsonContains(e.Payload, """{"type":"order.created"}"""))
    .ToListAsync(ct);
```

## When not to use jsonb

Be ready with this — it's the mature half of the answer:

- **Don't use it as a substitute for schema design.** If a field is always present, always the same type, and queried often, it's a column. `jsonb` gives you no type checking, no foreign keys, no `NOT NULL`, and worse statistics.
- **Planner estimates on `jsonb` predicates are poor.** No per-key histograms means the optimiser guesses, which produces bad join orders on large tables.
- **Rows get big.** A large document is TOASTed (stored out-of-line and compressed), so reads become extra I/O. Updating one key rewrites the whole document.
- **Genuinely good fits:** event/audit payloads, third-party webhook bodies, sparse or per-tenant custom fields, API responses cached verbatim, and configuration blobs.

> "I use `jsonb` for data that's genuinely variable — webhook payloads, per-tenant custom fields — and I promote any field I filter on into a generated column with a B-tree index. Indexing `jsonb` well means knowing that a GIN index serves `@>` but not `->>`, which is the mistake I see most often."

@id pg-upsert
@level mid
@tags upsert, on-conflict, idempotency
@source extra
@q How do you perform an upsert in PostgreSQL, and why is ON CONFLICT better than the alternatives?
@short INSERT … ON CONFLICT (key) DO UPDATE is a single atomic statement that resolves the race internally using the unique index. Check-then-insert in application code, or MERGE, both have race windows that ON CONFLICT does not.
@a
## The syntax

```sql
-- Requires a unique index/constraint on the conflict target
INSERT INTO product_stock (product_id, quantity, updated_at)
VALUES ($1, $2, now())
ON CONFLICT (product_id)
DO UPDATE SET
    quantity   = product_stock.quantity + EXCLUDED.quantity,   -- EXCLUDED = the proposed row
    updated_at = now()
RETURNING product_id, quantity;
```

`EXCLUDED` is the pseudo-table holding the row you tried to insert. That's what lets you write "add to the existing value" versus "replace it".

```sql
-- DO NOTHING: insert if absent, silently skip if present. Perfect for idempotent ingestion.
INSERT INTO processed_messages (message_id, processed_at)
VALUES ($1, now())
ON CONFLICT (message_id) DO NOTHING;
-- 0 rows affected → we've already handled this message. Exactly-once processing, cheaply.

-- Conditional update: only overwrite if the incoming data is newer
INSERT INTO customer_profile (customer_id, display_name, updated_at)
VALUES ($1, $2, $3)
ON CONFLICT (customer_id)
DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = EXCLUDED.updated_at
WHERE customer_profile.updated_at < EXCLUDED.updated_at;   -- last-write-wins, safely

-- Target a partial unique index by repeating its predicate
INSERT INTO subscriptions (customer_id, plan, cancelled_at)
VALUES ($1, $2, NULL)
ON CONFLICT (customer_id) WHERE cancelled_at IS NULL
DO UPDATE SET plan = EXCLUDED.plan;

-- Target a named constraint instead of columns
ON CONFLICT ON CONSTRAINT ux_customers_email DO UPDATE SET …
```

## Why the alternatives are wrong

**Check-then-insert has a race window:**

```csharp
// ❌ Two concurrent requests both find nothing, both insert, one throws.
var existing = await _db.ProductStock.FindAsync([productId], ct);
if (existing is null)
    _db.ProductStock.Add(new ProductStock { ProductId = productId, Quantity = qty });
else
    existing.Quantity += qty;

await _db.SaveChangesAsync(ct);   // 23505 unique_violation under concurrency
```

The gap between the read and the write is the bug. It's invisible in testing and appears under load.

**Catching the unique violation and retrying** works but is clumsy: an exception per collision, a wasted round trip, and you have to distinguish *which* constraint failed.

**`MERGE`** exists in Postgres 15+ and in SQL Server, but SQL Server's `MERGE` has a long history of concurrency bugs — under concurrent execution it can raise unique-key violations or deadlock unless you add `HOLDLOCK`. `ON CONFLICT` uses the unique index itself to arbitrate, so it's atomic by construction. That contrast is a good thing to draw.

## In EF Core

EF Core has no native upsert. Three options:

```csharp
// 1. Raw SQL — most direct, full control
await _db.Database.ExecuteSqlInterpolatedAsync($"""
    INSERT INTO product_stock (product_id, quantity, updated_at)
    VALUES ({productId}, {quantity}, now())
    ON CONFLICT (product_id)
    DO UPDATE SET quantity = product_stock.quantity + EXCLUDED.quantity,
                  updated_at = now()
    """, ct);
```

```csharp
// 2. The idempotent-insert pattern — my usual choice for message processing
var inserted = await _db.Database.ExecuteSqlInterpolatedAsync($"""
    INSERT INTO processed_messages (message_id, processed_at)
    VALUES ({messageId}, now())
    ON CONFLICT (message_id) DO NOTHING
    """, ct);

if (inserted == 0)
{
    _logger.LogInformation("Message {MessageId} already processed, skipping.", messageId);
    return;
}

await HandleMessageAsync(message, ct);
```

That's a complete, race-free exactly-once guard in two statements, and it's a strong answer to "how do you prevent duplicate processing?"

```csharp
// 3. A library — FlexLabs.Upsert or Z.EntityFramework.Extensions
await _db.ProductStock
    .Upsert(new ProductStock { ProductId = productId, Quantity = quantity })
    .On(p => p.ProductId)
    .WhenMatched((existing, incoming) => new ProductStock
    {
        Quantity = existing.Quantity + incoming.Quantity,
        UpdatedAt = DateTime.UtcNow,
    })
    .RunAsync(ct);
```

## Details worth knowing

- **A unique index is mandatory** on the conflict target. Without one you get `ON CONFLICT DO UPDATE requires inference specification or constraint name`.
- **`ON CONFLICT` only sees committed rows plus the conflicting insert.** Two concurrent upserts serialise on the index; the loser sees the winner's row and performs the update.
- **`RETURNING` tells you what happened.** Combine with `xmax = 0` to distinguish insert from update:

```sql
INSERT INTO … ON CONFLICT … DO UPDATE SET …
RETURNING product_id, (xmax = 0) AS was_inserted;
```

- **Bulk upsert works too** — `VALUES` with many rows plus one `ON CONFLICT` clause, which is far faster than a statement per row.
- **`DO UPDATE` still fires triggers and still writes a new row version**, so a no-op upsert isn't free — it creates a dead tuple for VACUUM. For high-volume "touch" operations, add a `WHERE` guard so genuinely unchanged rows aren't rewritten.

@id pg-isolation-locking
@level senior
@tags isolation, locking, select-for-update
@source extra
@q Explain PostgreSQL's isolation levels and row locking. How do you implement pessimistic locking?
@short Postgres has three effective levels — READ COMMITTED (default), REPEATABLE READ (a true snapshot), and SERIALIZABLE (SSI, which aborts conflicting transactions). READ UNCOMMITTED is treated as READ COMMITTED. Pessimistic locking uses SELECT … FOR UPDATE.
@a
## The isolation levels

| Level | Dirty read | Non-repeatable | Phantom | Serialization anomaly |
|---|---|---|---|---|
| `READ UNCOMMITTED` | ❌ *(same as RC)* | ✅ | ✅ | ✅ |
| `READ COMMITTED` *(default)* | ❌ | ✅ | ✅ | ✅ |
| `REPEATABLE READ` | ❌ | ❌ | ❌ *(stronger than the standard requires)* | ✅ |
| `SERIALIZABLE` | ❌ | ❌ | ❌ | ❌ |

Two differences from SQL Server worth stating:

1. **`READ UNCOMMITTED` doesn't exist functionally.** MVCC makes dirty reads impossible, so Postgres silently upgrades it to `READ COMMITTED`. There is no `NOLOCK`.
2. **`REPEATABLE READ` also prevents phantoms**, because it's implemented as a transaction-level snapshot rather than as row locks. The SQL standard permits phantoms at this level; Postgres just doesn't have them.

## READ COMMITTED — and its surprising behaviour

Each *statement* sees a fresh snapshot. That produces a subtlety people get wrong:

```sql
-- Session A
BEGIN;
UPDATE accounts SET balance = balance - 100 WHERE account_id = 1;
-- not committed yet

-- Session B
BEGIN;
UPDATE accounts SET balance = balance * 1.1 WHERE account_id = 1;
-- BLOCKS, waiting for A

-- Session A: COMMIT;
-- Session B now RE-EVALUATES the row against the new committed version
-- and applies 1.1x to the POST-A balance. Not to what it originally read.
```

This is why `balance = balance - 100` is safe under concurrency but a read-then-write in application code is not.

## REPEATABLE READ — a stable snapshot

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- Every statement sees the database as of transaction start.
SELECT SUM(total) FROM orders;      -- consistent
-- ... other transactions commit ...
SELECT SUM(total) FROM orders;      -- IDENTICAL result
COMMIT;
```

Ideal for reports and exports that must be internally consistent. The cost: a write conflict raises

```
ERROR: could not serialize access due to concurrent update   (SQLSTATE 40001)
```

so any transaction that writes at this level needs retry logic.

## SERIALIZABLE — SSI

Postgres implements true serializability via **Serializable Snapshot Isolation**: it tracks read/write dependencies and aborts transactions that would produce a non-serializable outcome.

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;
-- Enforce "at most one on-call engineer per team" without any explicit locking
SELECT COUNT(*) FROM shifts WHERE team_id = 7 AND on_call = true;
INSERT INTO shifts (team_id, engineer_id, on_call) VALUES (7, 42, true);
COMMIT;   -- may raise 40001 if a concurrent transaction broke the invariant
```

The appeal is that you write the naive code and the database guarantees correctness. The cost is that you **must** handle 40001 with a retry, and throughput drops under high conflict. Unlike SQL Server's `SERIALIZABLE` (which uses range locks and blocks), Postgres doesn't block — it lets both proceed and aborts one at commit. That's a meaningful architectural difference.

## Pessimistic locking — `SELECT … FOR UPDATE`

```sql
BEGIN;

-- Takes a row-level exclusive lock. Other transactions wanting to lock
-- or update this row block until we commit.
SELECT quantity FROM product_stock WHERE product_id = $1 FOR UPDATE;

-- Safe: nobody else can change it between our read and our write.
UPDATE product_stock SET quantity = quantity - $2 WHERE product_id = $1;

COMMIT;
```

The variants matter:

```sql
-- Fail fast instead of waiting
SELECT … FOR UPDATE NOWAIT;                 -- raises 55P03 immediately if locked

-- Skip locked rows entirely — the queue-worker pattern
SELECT job_id, payload FROM jobs
WHERE  status = 'pending'
ORDER  BY created_at
LIMIT  10
FOR UPDATE SKIP LOCKED;                     -- each worker gets a DIFFERENT batch

-- Weaker locks
SELECT … FOR NO KEY UPDATE;    -- allows concurrent FK reference checks
SELECT … FOR SHARE;            -- others may read-lock, not write
SELECT … FOR KEY SHARE;        -- weakest; blocks only key changes
```

**`FOR UPDATE SKIP LOCKED` is the standout feature.** It turns a Postgres table into a competing-consumers work queue with no extra infrastructure — no Service Bus, no Redis. Workers never contend, and each claims a distinct batch. Worth volunteering; it's the answer to "how would you build a job queue without a broker?"

```csharp
// Claiming a batch of jobs in EF Core
var jobs = await _db.Jobs
    .FromSql($"""
        SELECT * FROM jobs
        WHERE status = 'pending'
        ORDER BY created_at
        LIMIT {batchSize}
        FOR UPDATE SKIP LOCKED
        """)
    .ToListAsync(ct);

foreach (var job in jobs) job.Status = JobStatus.Processing;
await _db.SaveChangesAsync(ct);   // commit releases the locks
```

## Advisory locks — application-level mutexes

```sql
-- Session-scoped: held until released or the session ends
SELECT pg_advisory_lock(hashtext('nightly-billing-run'));
SELECT pg_advisory_unlock(hashtext('nightly-billing-run'));

-- Transaction-scoped: auto-released at commit/rollback. Safer — no leak on crash.
SELECT pg_advisory_xact_lock(12345);

-- Non-blocking
SELECT pg_try_advisory_lock(12345);   -- true if acquired, false immediately otherwise
```

This is the clean answer to **"how do you stop a scheduled job running on multiple instances?"** — every instance tries `pg_try_advisory_lock` and only the winner proceeds. No leader election, no distributed lock service.

```csharp
public async Task<bool> TryRunExclusivelyAsync(string jobName, Func<Task> work, CancellationToken ct)
{
    await using var connection = new NpgsqlConnection(_connectionString);
    await connection.OpenAsync(ct);

    await using var command = new NpgsqlCommand(
        "SELECT pg_try_advisory_lock(hashtext(@name))", connection);
    command.Parameters.AddWithValue("name", jobName);

    var acquired = (bool)(await command.ExecuteScalarAsync(ct))!;
    if (!acquired)
    {
        _logger.LogInformation("{JobName} is already running elsewhere, skipping.", jobName);
        return false;
    }

    try { await work(); return true; }
    finally
    {
        // Session-scoped lock: must release explicitly. Held while the connection lives.
        await using var unlock = new NpgsqlCommand(
            "SELECT pg_advisory_unlock(hashtext(@name))", connection);
        unlock.Parameters.AddWithValue("name", jobName);
        await unlock.ExecuteScalarAsync(ct);
    }
}
```

## Handling serialization failures in .NET

```csharp
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseNpgsql(connectionString, npgsql => npgsql.EnableRetryOnFailure(
        maxRetryCount: 3, maxRetryDelay: TimeSpan.FromSeconds(2), errorCodesToAdd: ["40001", "40P01"])));
// 40001 = serialization_failure, 40P01 = deadlock_detected
```

As always: **retries must be idempotent**, and the retry has to re-run the whole transaction from the start — you can't resume an aborted one.

@id pg-connection-pooling
@level senior
@tags connection-pooling, pgbouncer, npgsql, scaling
@source extra
@q Why does PostgreSQL need external connection pooling, and how do you configure it with .NET?
@short Postgres forks an OS process per connection, so each costs several MB and throughput falls once connections exceed a few times the core count. Npgsql pools client-side per process; PgBouncer pools server-side across all instances, which is what you need when scaling out.
@a
## The root cause

SQL Server handles a connection with a **thread**; Postgres forks a **process**. Each backend process costs roughly 5–10 MB of memory plus scheduling overhead, and they all contend for shared memory structures.

The practical consequence: Postgres throughput **peaks** at roughly 2–4× the CPU core count and then *declines*. 500 open connections on an 8-core instance is slower than 30, not faster.

## Two layers of pooling — and why you often need both

### Layer 1: Npgsql's built-in pool (per application process)

```csharp
// Always on by default. The numbers matter.
"Host=pg.example.com;Database=orders;Username=app;Password=…;" +
"Maximum Pool Size=25;" +          // per process
"Minimum Pool Size=2;" +
"Connection Idle Lifetime=300;" +  // close idle connections after 5 min
"Connection Pruning Interval=10;" +
"Timeout=15;" +                    // wait for a connection from the pool
"Command Timeout=30;" +
"Max Auto Prepare=20"             // auto-prepare frequently used statements
```

The arithmetic that catches people out:

```
10 App Service instances × Maximum Pool Size 100 = 1,000 possible connections
Postgres max_connections = 200
→ "FATAL: sorry, too many clients already" under load
```

**Size it deliberately:** `Maximum Pool Size × instance count` must stay comfortably under `max_connections`, leaving headroom for migrations, admin sessions and monitoring. For an I/O-bound API, 10–25 per instance is usually plenty — a connection is only held for the duration of a query.

### Layer 2: PgBouncer (shared, server-side)

When you have many instances, or a workload that scales to zero and back (Azure Functions, Container Apps, Lambda), client-side pooling can't help — each new process opens fresh connections.

```ini
[databases]
orders = host=pg.internal port=5432 dbname=orders

[pgbouncer]
pool_mode = transaction          ; the important setting — see below
max_client_conn = 2000           ; clients may connect
default_pool_size = 25           ; actual backend connections per user/db
reserve_pool_size = 5
server_idle_timeout = 600
```

**The three pool modes:**

| Mode | A backend connection is held for | Notes |
|---|---|---|
| `session` | The whole client session | Little benefit; safest |
| **`transaction`** | One transaction | **The useful mode.** 2,000 clients → 25 backends |
| `statement` | One statement | Multi-statement transactions break |

## The PgBouncer + Npgsql gotcha

`transaction` mode reuses a backend across clients, so **anything session-scoped breaks**: prepared statements, `SET` parameters, `LISTEN/NOTIFY`, advisory session locks, temp tables, `WITH HOLD` cursors.

Npgsql auto-prepares statements by default, which collides with this:

```csharp
// Required when going through PgBouncer in transaction mode
"Host=pgbouncer.internal;Database=orders;Username=app;Password=…;" +
"Max Auto Prepare=0;" +            // disable server-side prepared statements
"No Reset On Close=true;" +        // PgBouncer handles reset itself
"Maximum Pool Size=20"
```

Missing `Max Auto Prepare=0` produces the confusing intermittent error `prepared statement "_p1" already exists` — a genuinely common production incident, and naming it is a strong signal you've run this stack.

Newer Npgsql versions support `Multiplexing=true`, which batches commands over fewer physical connections inside the driver and reduces the need for PgBouncer in some workloads. Also note **Azure Database for PostgreSQL Flexible Server has PgBouncer built in** (enable `pgbouncer` and connect on port 6432) — no separate deployment.

## Monitoring

```sql
-- What's connected, and what state is it in?
SELECT state, count(*), max(now() - state_change) AS longest
FROM   pg_stat_activity
WHERE  datname = current_database()
GROUP  BY state;

-- 'idle in transaction' is the dangerous one: holds locks AND blocks VACUUM
SELECT pid, usename, application_name,
       now() - xact_start AS txn_age,
       now() - state_change AS in_state,
       left(query, 80) AS last_query
FROM   pg_stat_activity
WHERE  state = 'idle in transaction'
ORDER  BY xact_start;

-- Headroom
SELECT
    (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max_conn,
    count(*) AS current_conn
FROM pg_stat_activity;
```

Backstops worth configuring:

```sql
ALTER SYSTEM SET idle_in_transaction_session_timeout = '60s';  -- kill leaked transactions
ALTER SYSTEM SET statement_timeout = '30s';                    -- kill runaway queries
```

`idle_in_transaction_session_timeout` is a genuinely valuable safety net — it converts a silent bloat-and-blocking incident into a visible application error.

## Common mistakes

- **A `DbContext` per request is correct; a connection per request held open is not.** EF Core opens the connection lazily and returns it to the pool on dispose — as long as you dispose. A `DbContext` resolved as a singleton, or one captured in a long-lived object, holds a connection forever.
- **Not disposing** — `await using var context = …` or DI-scoped lifetime. A leaked context is a leaked connection.
- **`Maximum Pool Size` copied from a SQL Server config.** SQL Server's default is 100 and that's fine there; on Postgres × 20 instances it's an outage.
- **Running migrations through PgBouncer.** DDL and advisory locks need a session; point migrations at the database directly on 5432.
- **Assuming more connections means more throughput.** It's the opposite past the knee of the curve. If queries are queueing, the fix is usually faster queries or a read replica, not a bigger pool.

@id pg-partitioning
@level senior
@tags partitioning, scaling, time-series
@source extra
@q How does table partitioning work in PostgreSQL, and when is it worth doing?
@short Declarative partitioning splits one logical table into physical child tables by range, list or hash. The wins are cheap bulk deletion by dropping partitions, partition pruning on queries, and smaller per-partition indexes and vacuum work — not general query speed.
@a
## Declarative partitioning (PG 10+, mature from 12+)

```sql
-- Parent: no data of its own, and the partition key MUST be in the primary key
CREATE TABLE events (
    event_id   bigint GENERATED ALWAYS AS IDENTITY,
    tenant_id  int NOT NULL,
    event_type text NOT NULL,
    payload    jsonb,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (event_id, created_at)     -- partition key included: a real constraint
) PARTITION BY RANGE (created_at);

-- Monthly partitions
CREATE TABLE events_2026_08 PARTITION OF events
    FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
CREATE TABLE events_2026_09 PARTITION OF events
    FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');

-- Catch-all so inserts outside defined ranges don't fail
CREATE TABLE events_default PARTITION OF events DEFAULT;

-- Indexes created on the parent propagate to all partitions, including future ones
CREATE INDEX ix_events_tenant_created ON events (tenant_id, created_at DESC);
```

Other strategies:

```sql
-- LIST: discrete values, e.g. per-region or per-status
CREATE TABLE orders (…) PARTITION BY LIST (region);
CREATE TABLE orders_emea PARTITION OF orders FOR VALUES IN ('UK', 'DE', 'FR');

-- HASH: even distribution when there's no natural range — e.g. multi-tenant spread
CREATE TABLE sessions (…) PARTITION BY HASH (user_id);
CREATE TABLE sessions_0 PARTITION OF sessions FOR VALUES WITH (MODULUS 4, REMAINDER 0);
```

## The real benefits — be precise about these

**1. Bulk deletion becomes instant.** This is the strongest argument by a wide margin.

```sql
-- Deleting a month of data the normal way: hours of I/O, huge WAL volume,
-- massive bloat, and autovacuum work for days afterwards.
DELETE FROM events WHERE created_at < '2026-08-01';

-- With partitioning: a metadata operation. Milliseconds. No bloat.
DROP TABLE events_2026_07;
-- or keep it around, detached:
ALTER TABLE events DETACH PARTITION events_2026_07;
```

For any table with a retention policy, this alone justifies partitioning.

**2. Partition pruning.** The planner skips partitions that can't match:

```sql
EXPLAIN SELECT count(*) FROM events WHERE created_at >= '2026-09-01';
-- Only scans events_2026_09. Confirm in the plan:
--   Append
--     ->  Seq Scan on events_2026_09
--   (other partitions absent = pruned)
```

**Pruning only works when the partition key is in the predicate.** A query filtering solely on `tenant_id` must scan every partition — which is *worse* than one unpartitioned table, because it's now N index scans instead of one. This is the trap.

**3. Cheaper maintenance.** `VACUUM`, `ANALYZE` and index rebuilds operate per partition, so they finish and can run in parallel. On a 2 TB table, autovacuum on the whole thing may never keep up; per-monthly-partition it's routine.

**4. Smaller, shallower indexes.** An index on a 50M-row partition is faster to traverse than one on a 2B-row table.

## What partitioning does *not* do

Say this explicitly, because it's the most common misconception:

- **It does not generally make queries faster.** A well-indexed unpartitioned table serving point lookups is not improved by partitioning — you're replacing one B-tree seek with a pruning step plus a B-tree seek.
- **It can make queries slower.** Queries that don't include the partition key fan out across all partitions.
- **Unique constraints can't span partitions** unless the partition key is part of them. You cannot have a globally unique `email` column on a table partitioned by `created_at`. This is often the blocker.
- **Foreign keys referencing a partitioned table** were unsupported before PG 12 and still carry restrictions.
- **Too many partitions hurts.** Planning time grows with partition count; thousands of partitions makes every query's planning phase expensive. Keep it in the tens-to-low-hundreds.

## Automation — needed in production

Partitions don't create themselves, and a missing partition means failed inserts (or everything landing in `DEFAULT`, which then can't be pruned).

```sql
-- pg_partman handles creation and retention declaratively
CREATE EXTENSION pg_partman;

SELECT partman.create_parent(
    p_parent_table => 'public.events',
    p_control      => 'created_at',
    p_interval     => '1 month',
    p_premake      => 3            -- keep 3 future partitions ready
);

UPDATE partman.part_config
SET    retention = '12 months', retention_keep_table = false
WHERE  parent_table = 'public.events';
```

Alternatively, a scheduled job (`pg_cron`, or a .NET `BackgroundService`) that creates next month's partition. **Monitor for it** — the failure mode is silent until inserts start failing.

## EF Core notes

EF Core has no partitioning awareness; the partitioned table looks like an ordinary table:

```csharp
modelBuilder.Entity<Event>(entity =>
{
    entity.ToTable("events");
    entity.HasKey(e => new { e.EventId, e.CreatedAt });   // must include the partition key
});
```

Two practical consequences:

1. **Create partitions via raw SQL in migrations**, since EF can't model them:

```csharp
migrationBuilder.Sql("""
    CREATE TABLE events_2026_10 PARTITION OF events
        FOR VALUES FROM ('2026-10-01') TO ('2026-11-01');
    """);
```

2. **Always filter on the partition key** in your LINQ, or you lose pruning:

```csharp
// ❌ Scans every partition
await _db.Events.Where(e => e.TenantId == tenantId).ToListAsync(ct);

// ✅ Prunes to one or two partitions
await _db.Events
    .Where(e => e.TenantId == tenantId && e.CreatedAt >= from && e.CreatedAt < to)
    .ToListAsync(ct);
```

## When I'd do it

**Yes:** time-series or event/audit tables with a retention policy, tables past a few hundred GB where vacuum can't keep up, and workloads where nearly every query filters on the same natural range key.

**No:** because the table "feels big". Under ~100 GB with good indexes, partitioning adds operational complexity for no measurable gain. And if the real problem is analytical queries over an OLTP table, a read replica or a columnar extension is usually the better answer.

> "I partition for **data lifecycle management** first — `DROP TABLE` instead of a 200-million-row `DELETE` is transformative, and it fixes the bloat problem that DELETE creates. Query pruning is a secondary benefit, and only if the partition key is genuinely in the predicates. I'd push back on partitioning proposed purely as a performance fix without checking the indexes first."
