@id sql-clustered-vs-nonclustered
@level mid
@tags indexes, clustered, performance
@source docx, extra
@q What is the difference between a clustered and a non-clustered index? When would you use each?
@short A clustered index defines the physical order of the table — its leaf level *is* the data, so there can be only one. A non-clustered index is a separate B-tree whose leaf holds the key plus a pointer back to the row, so you can have many but may pay a key lookup.
@a
| | Clustered | Non-clustered |
|---|---|---|
| **Leaf level contains** | The actual data rows | Index key + row locator |
| **How many per table** | **One** (it *is* the table's order) | Up to 999 |
| **Storage** | No extra copy of the data | A separate structure, extra space |
| **Row locator** | — | Clustered key (or RID if the table is a heap) |
| **Lookup cost** | Seek → row, done | Seek → **key lookup** into the clustered index for non-covered columns |
| **Effect of a wide key** | Bloats **every** non-clustered index | Local |
| **Range scans** | Excellent — rows are physically adjacent | Good if the index covers the query |

A table **without** a clustered index is a **heap** — rows in no particular order, located by `RID` (file:page:slot).

## Why the clustered key choice matters so much

Every non-clustered index leaf stores the clustered key as its row locator. So a wide clustered key is duplicated across every other index on the table.

```sql
-- ❌ A 900-byte composite clustered key gets copied into every non-clustered index.
CREATE CLUSTERED INDEX CX_Orders ON Orders (CustomerName, OrderDescription, CreatedAt);

-- ✅ Narrow, unique, static, ever-increasing.
CREATE UNIQUE CLUSTERED INDEX CX_Orders ON Orders (OrderId);
```

**The four properties of a good clustered key** — worth reciting, they're a standard follow-up:

1. **Narrow** — it's duplicated into every non-clustered index.
2. **Unique** — otherwise SQL Server silently adds a 4-byte "uniquifier".
3. **Static** — updating a clustered key physically moves the row *and* rewrites the locator in every non-clustered index.
4. **Ever-increasing** — new rows append to the end, avoiding page splits.

That's why `IDENTITY`/`BIGINT` sequences are the classic choice, and why a random `UNIQUEIDENTIFIER` clustered key is a known anti-pattern: inserts land in random pages, causing constant page splits and fragmentation. If you must use GUIDs, `NEWSEQUENTIALID()` mitigates it — or cluster on an identity column and make the GUID a non-clustered unique index.

## The key lookup problem, and covering indexes

```sql
CREATE NONCLUSTERED INDEX IX_Orders_CustomerId ON Orders (CustomerId);

-- This query seeks the index for CustomerId, then does a KEY LOOKUP per row
-- to fetch Total and Status from the clustered index. Expensive at scale.
SELECT OrderId, Total, Status
FROM   Orders
WHERE  CustomerId = 42;
```

Fix it by **covering** the query — `INCLUDE` adds columns at the leaf level only, so they don't widen the key or affect sort order:

```sql
CREATE NONCLUSTERED INDEX IX_Orders_CustomerId
    ON Orders (CustomerId)          -- key: used for seeking and ordering
    INCLUDE (Total, Status);        -- payload: available without a lookup
```

Now the plan is a single index seek. The distinction is the point: **key columns for `WHERE`/`JOIN`/`ORDER BY`, `INCLUDE` columns for the `SELECT` list.**

## Filtered indexes — a strong thing to mention

```sql
-- Only 2% of orders are pending, but that's what the dashboard queries.
-- A tiny index instead of one covering 50M rows.
CREATE NONCLUSTERED INDEX IX_Orders_Pending
    ON Orders (CreatedAt DESC)
    INCLUDE (CustomerId, Total)
    WHERE Status = 'Pending';
```

## What I'd actually do

- **Cluster on the surrogate primary key** for OLTP tables — narrow, identity-based. Note that `PRIMARY KEY` creates a *clustered* index by default; that's a default, not a rule, and you can specify `PRIMARY KEY NONCLUSTERED`.
- **Cluster on the range-query column** when the dominant access pattern is a range. A time-series/audit table queried almost exclusively as `WHERE EventTime BETWEEN … ` benefits enormously from being clustered on `(EventTime, Id)` — the rows the query wants are physically contiguous.
- **Build non-clustered indexes for the actual query patterns**, covering where the key-lookup cost shows up in plans.
- **Don't index every column "just in case."** Each index is extra write cost, extra space, extra maintenance, and one more thing for the optimiser to consider.

@id sql-index-tradeoff
@level mid
@tags indexes, writes, performance
@source docx
@q Why can an index speed up SELECT queries but slow down INSERTs, UPDATEs and DELETEs?
@short An index is a second sorted copy of some columns. Reads get a seek instead of a scan; every write must also maintain each index, potentially splitting pages and updating locators — so indexes trade write throughput and space for read speed.
@a
## The read side

Without an index, finding `WHERE Email = 'x@y.com'` in 10 million rows means a **table scan** — read every page. With a B-tree index it's a **seek**: 3–4 page reads to traverse the tree. That's roughly O(log n) instead of O(n), which is the difference between 2ms and 8 seconds.

## The write side

```sql
-- Orders has 6 non-clustered indexes.
INSERT INTO Orders (CustomerId, Total, Status, CreatedAt) VALUES (42, 99.99, 'Pending', SYSUTCDATETIME());
```

That single logical insert becomes **7 physical writes**: one into the clustered index (the data) and one into each of the 6 non-clustered indexes — each requiring a tree traversal to find the right page, a page modification, and log records for all of it.

The costs, specifically:

**1. Per-index maintenance.** Each index must be kept sorted. More indexes = linearly more work per write.

**2. Page splits.** If the target page is full, SQL Server allocates a new page and moves ~half the rows. That's expensive (extra I/O, extra log) and leaves both pages half-empty — **fragmentation**. This is exactly what a random GUID key causes on every insert, and why an ever-increasing key avoids it: new rows always append to the last page.

**3. Transaction log volume.** Every index change is logged. More indexes means a bigger log, slower commits, longer backups, and more to ship in Always On / log shipping.

**4. Locking and blocking.** More structures to modify means locks held marginally longer, raising blocking and deadlock probability under concurrency.

**5. `UPDATE` can be worse than `INSERT`.** Updating an *indexed* column is a delete + insert within that index. Worse, updating a **clustered key** physically relocates the row and rewrites the row locator in *every* non-clustered index. Updating a non-indexed column touches only the data page.

```sql
-- Cheap: Notes isn't indexed.
UPDATE Orders SET Notes = 'Called customer' WHERE OrderId = 1;

-- Expensive: Status appears in 3 indexes → 3 delete+insert pairs plus the data page.
UPDATE Orders SET Status = 'Shipped' WHERE OrderId = 1;
```

**6. Space and cache pressure.** Indexes consume disk *and* buffer pool. Unused indexes evict useful data pages from memory, so they slow down queries that don't even use them.

## Finding the indexes that aren't earning their keep

```sql
-- Indexes with far more writes than reads are candidates for removal.
SELECT
    OBJECT_NAME(s.object_id)            AS TableName,
    i.name                              AS IndexName,
    s.user_seeks + s.user_scans + s.user_lookups AS Reads,
    s.user_updates                      AS Writes,
    ps.row_count,
    ps.used_page_count * 8 / 1024       AS SizeMB
FROM   sys.dm_db_index_usage_stats s
JOIN   sys.indexes i
       ON i.object_id = s.object_id AND i.index_id = s.index_id
JOIN   sys.dm_db_partition_stats ps
       ON ps.object_id = s.object_id AND ps.index_id = s.index_id
WHERE  s.database_id = DB_ID()
  AND  i.type_desc = 'NONCLUSTERED'
  AND  i.is_primary_key = 0
  AND  i.is_unique_constraint = 0
ORDER  BY s.user_updates - (s.user_seeks + s.user_scans + s.user_lookups) DESC;
```

**Caveat to state:** these DMVs reset on service restart (and, historically, on index rebuild). Judge over a full business cycle — a month-end report may be the only thing using an index, and dropping it in week two looks safe and isn't.

Also look for **duplicate and overlapping indexes**. An index on `(A)` is redundant when one on `(A, B)` exists — the latter can serve any query the former could. Consolidating those is usually free performance.

## The interview-ready framing

> "An index is a denormalised, sorted copy of part of the table, so it's the classic read/write trade-off. On an OLTP table I aim for a small number of carefully chosen covering indexes matched to real query patterns, and I actively hunt for unused and duplicate indexes — because each one taxes every write, inflates the log, and competes for buffer pool. On a reporting or read-replica workload I'd index far more liberally, since writes are batched and off the critical path."

@id sql-slow-query
@level senior
@tags performance, execution-plan, tuning
@source docx, docx:Q16
@q A query is slow on a 10M+ row table. How would you troubleshoot and optimise it?
@short Measure first: capture the actual execution plan and IO statistics, find the operator burning the time, then fix the specific cause — a missing or non-SARGable index, a bad cardinality estimate, parameter sniffing, or excessive rows being returned.
@a
## Step 1 — Establish what "slow" means and reproduce it

Duration alone isn't a diagnosis. Get the actual plan and the I/O:

```sql
SET STATISTICS IO, TIME ON;
-- In SSMS: Ctrl+M for the ACTUAL execution plan (not the estimated one)

SELECT o.OrderId, o.Total, c.Name
FROM   Orders o
JOIN   Customers c ON c.CustomerId = o.CustomerId
WHERE  o.Status = 'Pending'
  AND  o.CreatedAt >= '2026-01-01';
```

Read the plan for:
- **Scan vs seek** on large tables
- **Thick arrows** — row counts far above expectation
- **Estimated vs actual rows** diverging by 10× or more → a statistics/estimation problem
- **Key Lookups** in a loop → a non-covering index
- **Sort** and **Hash Match** spilling to `tempdb` (warning triangles on the operator)
- **Warnings**: implicit conversion, missing join predicate, excessive grants

## Step 2 — Find the expensive queries system-wide

**Query Store** (SQL 2016+) is the best tool and the one to name:

```sql
SELECT TOP 20
    qt.query_sql_text,
    rs.avg_duration / 1000.0    AS AvgDurationMs,
    rs.avg_logical_io_reads,
    rs.avg_cpu_time / 1000.0    AS AvgCpuMs,
    rs.count_executions,
    (rs.avg_duration * rs.count_executions) / 1000.0 AS TotalMs
FROM   sys.query_store_runtime_stats rs
JOIN   sys.query_store_plan p  ON p.plan_id  = rs.plan_id
JOIN   sys.query_store_query q ON q.query_id = p.query_id
JOIN   sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id
JOIN   sys.query_store_runtime_stats_interval i
       ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE  i.start_time > DATEADD(HOUR, -24, SYSUTCDATETIME())
ORDER  BY TotalMs DESC;   -- total impact, not just per-execution cost
```

Ordering by **total** time matters: a 50ms query run 2 million times hurts more than a 4-second query run twice.

## Step 3 — The usual root causes, in the order I check them

### Non-SARGable predicates

The single most common cause. A function or conversion on the *column* prevents an index seek:

```sql
-- ❌ Scan: YEAR() on the column defeats the index
WHERE YEAR(CreatedAt) = 2026

-- ✅ Seek: a range on the bare column
WHERE CreatedAt >= '2026-01-01' AND CreatedAt < '2027-01-01'

-- ❌ Scan
WHERE UPPER(Email) = 'A@B.COM'
-- ✅ Seek (SQL Server collations are case-insensitive by default anyway)
WHERE Email = 'a@b.com'

-- ❌ Scan
WHERE CAST(OrderId AS VARCHAR(20)) = '12345'
-- ✅ Seek
WHERE OrderId = 12345

-- ❌ Leading wildcard cannot seek
WHERE Name LIKE '%smith'
-- ✅ Prefix search can
WHERE Name LIKE 'smith%'
```

**The implicit-conversion trap** deserves special mention because it's invisible:

```sql
-- Column is VARCHAR(50); the parameter is NVARCHAR. SQL Server converts the
-- COLUMN (lower precedence), so every row is converted → index scan.
-- Plan shows a CONVERT_IMPLICIT warning. Common when EF sends NVARCHAR by default.
WHERE Email = @email     -- @email declared NVARCHAR(50)
```

Fix by matching the parameter type to the column, or in EF Core: `[Column(TypeName = "varchar(50)")]` / `.IsUnicode(false)`.

### Missing or wrong indexes

```sql
-- Missing-index DMV: suggestions, not commandments
SELECT
    ROUND(s.avg_total_user_cost * s.avg_user_impact * (s.user_seeks + s.user_scans), 0) AS Score,
    d.statement AS TableName,
    d.equality_columns, d.inequality_columns, d.included_columns,
    s.user_seeks, s.user_scans
FROM   sys.dm_db_missing_index_group_stats s
JOIN   sys.dm_db_missing_index_groups g  ON g.index_group_handle = s.group_handle
JOIN   sys.dm_db_missing_index_details d ON d.index_handle = g.index_handle
ORDER  BY Score DESC;
```

**Treat these as hints.** The DMV suggests one index per query in isolation, ignores write cost, and will happily recommend five overlapping indexes. Consolidate them by hand: order key columns equality-first, then inequality, and put `SELECT`-list columns in `INCLUDE`.

### Stale statistics / bad cardinality estimates

If estimated rows is 1 and actual is 400,000, the optimiser chose a nested loop when it needed a hash join.

```sql
-- Check staleness
SELECT
    OBJECT_NAME(s.object_id) AS TableName, s.name AS StatsName,
    sp.last_updated, sp.rows, sp.rows_sampled, sp.modification_counter
FROM   sys.stats s
CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) sp
WHERE  sp.modification_counter > sp.rows * 0.1
ORDER  BY sp.modification_counter DESC;

UPDATE STATISTICS Orders WITH FULLSCAN;
```

On large tables also consider `AUTO_UPDATE_STATISTICS_ASYNC` and — for very large tables where the default sampling is too sparse — a `PERSIST_SAMPLE_PERCENT` setting.

### Parameter sniffing

A procedure is fast for most inputs and pathologically slow for one. SQL Server compiled the plan for the *first* parameter value it saw and reuses it.

```sql
-- Diagnosis: the same proc has wildly different durations by parameter.
-- Fixes, roughly in order of preference:

-- 1. Recompile per execution — best when the data skew is real and plans should differ
SELECT … WHERE CustomerId = @customerId OPTION (RECOMPILE);

-- 2. Optimise for an average value rather than the sniffed one
OPTION (OPTIMIZE FOR UNKNOWN)

-- 3. Local variable copy (disables sniffing — the old trick, blunt but effective)
DECLARE @localCustomerId INT = @customerId;

-- 4. Branch the procedure into separate paths for the skewed cases
```

SQL Server 2022's **Parameter Sensitive Plan optimisation** addresses this automatically for some cases — worth mentioning if you're on 2022+.

### Returning too much data

```sql
-- ❌ 500,000 rows to a UI that shows 20
SELECT * FROM Orders WHERE Status = 'Pending';

-- ✅ Only the columns needed, only the page needed
SELECT OrderId, CustomerId, Total, CreatedAt
FROM   Orders
WHERE  Status = 'Pending'
ORDER  BY CreatedAt DESC, OrderId DESC
OFFSET @skip ROWS FETCH NEXT 20 ROWS ONLY;
```

`SELECT *` also destroys covering indexes — one extra column forces a lookup or scan.

### Blocking mistaken for slowness

```sql
-- Is it actually waiting on a lock rather than working?
SELECT
    r.session_id, r.status, r.wait_type, r.wait_time, r.blocking_session_id,
    t.text AS QueryText
FROM   sys.dm_exec_requests r
CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE  r.session_id > 50 AND r.blocking_session_id <> 0;
```

Wait types tell you where to look: `PAGEIOLATCH_*` → I/O, `LCK_M_*` → blocking, `CXPACKET` → parallelism skew, `SOS_SCHEDULER_YIELD` → CPU pressure, `RESOURCE_SEMAPHORE` → memory grant waits.

## Step 4 — Structural fixes when tuning isn't enough

- **Covering index** to eliminate key lookups.
- **Filtered index** when queries always target a small subset.
- **Indexed view** for an expensive, frequently repeated aggregation.
- **Partitioning** for very large tables — mainly a manageability and partition-elimination win, not a general speed-up. Be careful not to oversell it.
- **Columnstore index** for analytical aggregate queries over millions of rows — often a 10× win, and the right answer when someone runs reports against an OLTP table.
- **Read replica / Always On secondary** to move reporting off the transactional workload.
- **Denormalise or pre-aggregate** a summary table maintained incrementally, when the query genuinely must scan a lot.
- **Batch large `UPDATE`/`DELETE`** into chunks to avoid lock escalation and log growth:

```sql
WHILE 1 = 1
BEGIN
    DELETE TOP (5000) FROM AuditLog WHERE CreatedAt < DATEADD(YEAR, -2, SYSUTCDATETIME());
    IF @@ROWCOUNT = 0 BREAK;
    WAITFOR DELAY '00:00:00.100';   -- let other work through
END
```

## The framing that lands

> "I don't guess. I get the actual plan and `STATISTICS IO`, find the operator consuming the time, and check estimated vs actual rows — that one comparison usually tells me whether it's an indexing problem or an estimation problem. Then I fix the specific cause and **re-measure**. The most common findings in my experience are non-SARGable predicates (often an implicit conversion from EF sending NVARCHAR against a VARCHAR column), a missing covering index causing key lookups, and parameter sniffing on a procedure with skewed data."

@id sql-cte-vs-temp
@level mid
@tags cte, temp-tables, table-variables
@source docx:Q12, docx:Q24
@q What is a CTE? How does it compare with a temp table and a table variable, and when would you use each?
@short A CTE is a named inline subquery that exists only for the next statement — no materialisation, so it can be re-evaluated multiple times. Temp tables are physically materialised in tempdb with statistics and indexes; table variables are lighter but historically have poor cardinality estimates.
@a
## Syntax

```sql
-- CTE
WITH RecentOrders AS (
    SELECT OrderId, CustomerId, Total, CreatedAt
    FROM   Orders
    WHERE  CreatedAt >= DATEADD(DAY, -30, SYSUTCDATETIME())
)
SELECT c.Name, COUNT(*) AS OrderCount, SUM(r.Total) AS Revenue
FROM   RecentOrders r
JOIN   Customers c ON c.CustomerId = r.CustomerId
GROUP  BY c.Name;

-- Temp table (# = session-scoped, ## = global)
CREATE TABLE #RecentOrders
(
    OrderId    INT PRIMARY KEY,
    CustomerId INT,
    Total      DECIMAL(18,2),
    CreatedAt  DATETIME2
);

INSERT INTO #RecentOrders
SELECT OrderId, CustomerId, Total, CreatedAt
FROM   Orders
WHERE  CreatedAt >= DATEADD(DAY, -30, SYSUTCDATETIME());

CREATE NONCLUSTERED INDEX IX_Tmp_CustomerId ON #RecentOrders (CustomerId);

-- Table variable
DECLARE @RecentOrders TABLE
(
    OrderId    INT PRIMARY KEY,
    CustomerId INT,
    Total      DECIMAL(18,2)
);
```

## Comparison

| | CTE | Temp table (`#t`) | Table variable (`@t`) |
|---|---|---|---|
| **Materialised** | ❌ inlined into the plan | ✅ in `tempdb` | ✅ in `tempdb` (despite the myth of "in memory") |
| **Scope** | The single next statement | The session / procedure | The batch / procedure |
| **Statistics** | n/a — part of the outer plan | ✅ full | ❌ none (est. 1 row pre-2019) |
| **Indexes** | ❌ | ✅ any, after creation | ⚠️ only inline (PK/unique) |
| **Can be referenced multiple times** | ✅ but **re-evaluated each time** | ✅ computed once | ✅ computed once |
| **Recursion** | ✅ the only option | ❌ | ❌ |
| **Participates in transactions/rollback** | n/a | ✅ | ❌ mostly not — survives rollback |
| **Parallelism on insert** | n/a | ✅ | ❌ (serial) |
| **Triggers a recompile** | no | can | no |

## The two facts that decide most cases

**1. A CTE is not a temp table.** It's a named subquery. Reference it three times and SQL Server may execute the underlying query three times:

```sql
-- ⚠️ ExpensiveCalc may be evaluated TWICE — once per reference.
WITH ExpensiveCalc AS (
    SELECT CustomerId, SUM(Total) AS Revenue
    FROM   Orders
    GROUP  BY CustomerId       -- scans a 50M row table
)
SELECT a.CustomerId, a.Revenue, b.Revenue AS PeerRevenue
FROM   ExpensiveCalc a
JOIN   ExpensiveCalc b ON b.Revenue > a.Revenue * 2;
```

**When you need the result more than once, materialise it into a temp table.** That's the single most valuable practical point here.

**2. Table variables have no statistics.** Pre-2019 the optimiser estimated **1 row** regardless of actual content. Put 500,000 rows in a table variable and join it, and you get a nested loop plan designed for one row — catastrophically slow.

SQL Server 2019+ added **table variable deferred compilation**, which fixes the estimate on first use (under compatibility level 150+). Knowing both the old behaviour and the fix is a good signal, because plenty of production databases still run at older compatibility levels. `OPTION (RECOMPILE)` remains the workaround.

## Recursive CTEs — the unique capability

```sql
-- Walk an org hierarchy: the one thing only a CTE can do
WITH OrgChart AS (
    -- Anchor
    SELECT EmployeeId, ManagerId, Name, 0 AS Level,
           CAST(Name AS NVARCHAR(MAX)) AS Path
    FROM   Employees
    WHERE  ManagerId IS NULL

    UNION ALL

    -- Recursive member
    SELECT e.EmployeeId, e.ManagerId, e.Name, o.Level + 1,
           o.Path + ' > ' + e.Name
    FROM   Employees e
    JOIN   OrgChart o ON o.EmployeeId = e.ManagerId
    WHERE  o.Level < 20                 -- guard against cycles
)
SELECT EmployeeId, Name, Level, Path
FROM   OrgChart
ORDER  BY Path
OPTION (MAXRECURSION 100);              -- 0 = unlimited; default is 100
```

Always bound recursion. A cycle in the data with `MAXRECURSION 0` runs until `tempdb` fills.

## When I use each

**CTE** — readability, breaking a complex query into named steps, window-function wrappers (`ROW_NUMBER` for de-duplication or pagination), and recursion. Referenced **once**.

**Temp table** — when the intermediate result is large, expensive to compute, referenced multiple times, or needs its own index. Also when you want to break an enormous query into stages so the optimiser gets fresh, accurate statistics at each step. This is a real and underused tuning technique for monster reporting queries.

**Table variable** — genuinely small sets (tens to low hundreds of rows), and **table-valued parameters** passing data from .NET:

```csharp
// TVP is the efficient way to send a batch of ids or rows from .NET
var table = new DataTable();
table.Columns.Add("OrderId", typeof(int));
foreach (var id in orderIds) table.Rows.Add(id);

using var command = new SqlCommand("dbo.GetOrdersByIds", connection);
command.CommandType = CommandType.StoredProcedure;
var parameter = command.Parameters.AddWithValue("@OrderIds", table);
parameter.SqlDbType = SqlDbType.Structured;
parameter.TypeName = "dbo.IntList";
```

The alternative — building `WHERE OrderId IN (1,2,3,…,5000)` — produces a new plan for every distinct parameter count and hits the 2,100-parameter limit. TVPs are the right answer, and EF Core 8's `Contains` over a primitive collection now translates to `OPENJSON`, which solves the same problem.

@id sql-joins
@level mid
@tags joins, fundamentals
@source docx:Q13
@q Explain the different types of SQL JOIN with real-world examples.
@short INNER returns only matches; LEFT/RIGHT keep all rows from one side with NULLs for non-matches; FULL keeps both; CROSS produces the Cartesian product. Plus the semi/anti-joins (EXISTS/NOT EXISTS) and self-joins that interviews probe.
@a
## The core joins

```sql
-- INNER JOIN — customers WITH orders only
SELECT c.Name, o.OrderId, o.Total
FROM   Customers c
INNER  JOIN Orders o ON o.CustomerId = c.CustomerId;

-- LEFT JOIN — ALL customers, with order data where it exists (NULL otherwise)
-- Real use: "list every customer and their order count, including those with none"
SELECT c.Name, COUNT(o.OrderId) AS OrderCount
FROM   Customers c
LEFT   JOIN Orders o ON o.CustomerId = c.CustomerId
GROUP  BY c.Name;

-- RIGHT JOIN — the mirror image. Rare in practice; most people rewrite as LEFT
-- because reading right-to-left is unnatural.

-- FULL OUTER JOIN — everything from both sides
-- Real use: reconciling two systems — find records missing on either side
SELECT
    COALESCE(a.AccountRef, b.AccountRef) AS AccountRef,
    a.Balance AS LedgerBalance,
    b.Balance AS BankBalance
FROM   LedgerAccounts a
FULL   OUTER JOIN BankAccounts b ON b.AccountRef = a.AccountRef
WHERE  a.AccountRef IS NULL OR b.AccountRef IS NULL;   -- only the mismatches

-- CROSS JOIN — Cartesian product, every combination
-- Real use: generating a complete date × product matrix so a report has zero rows, not missing rows
SELECT d.CalendarDate, p.ProductId, ISNULL(s.Units, 0) AS Units
FROM   DimDate d
CROSS  JOIN Products p
LEFT   JOIN Sales s ON s.CalendarDate = d.CalendarDate AND s.ProductId = p.ProductId
WHERE  d.CalendarDate BETWEEN '2026-01-01' AND '2026-01-31';
```

## Self-join — a table joined to itself

```sql
-- Every employee with their manager's name
SELECT e.Name AS Employee, m.Name AS Manager
FROM   Employees e
LEFT   JOIN Employees m ON m.EmployeeId = e.ManagerId;
```

`LEFT` matters here — an `INNER JOIN` silently drops the CEO, who has no manager. That's a classic subtle bug.

## Semi-join and anti-join — via EXISTS

These have no `JOIN` keyword but are what you usually *mean*:

```sql
-- SEMI-JOIN: customers who have at least one order.
-- Better than INNER JOIN + DISTINCT — no duplicate rows to collapse, and it
-- can short-circuit on the first match.
SELECT c.Name
FROM   Customers c
WHERE  EXISTS (SELECT 1 FROM Orders o WHERE o.CustomerId = c.CustomerId);

-- ANTI-JOIN: customers who have NEVER ordered
SELECT c.Name
FROM   Customers c
WHERE  NOT EXISTS (SELECT 1 FROM Orders o WHERE o.CustomerId = c.CustomerId);
```

**Why `NOT EXISTS` over `NOT IN`** — a genuinely important difference:

```sql
-- ⚠️ If ANY CustomerId in Orders is NULL, this returns ZERO rows.
-- NOT IN with a NULL evaluates to UNKNOWN for every row.
SELECT Name FROM Customers
WHERE  CustomerId NOT IN (SELECT CustomerId FROM Orders);

-- ✅ NULL-safe
SELECT Name FROM Customers c
WHERE  NOT EXISTS (SELECT 1 FROM Orders o WHERE o.CustomerId = c.CustomerId);
```

This bites people in production and is a favourite interview trap.

## APPLY — the join people forget

```sql
-- CROSS APPLY: the 3 most recent orders PER customer.
-- A plain JOIN cannot do a correlated top-N-per-group.
SELECT c.Name, o.OrderId, o.Total, o.CreatedAt
FROM   Customers c
CROSS  APPLY (
    SELECT TOP 3 OrderId, Total, CreatedAt
    FROM   Orders
    WHERE  CustomerId = c.CustomerId       -- correlated: the key feature
    ORDER  BY CreatedAt DESC
) o;

-- OUTER APPLY: same, but keeps customers with no orders (like LEFT JOIN)
SELECT c.Name, o.OrderId
FROM   Customers c
OUTER  APPLY (
    SELECT TOP 1 OrderId FROM Orders WHERE CustomerId = c.CustomerId ORDER BY CreatedAt DESC
) o;
```

`CROSS APPLY` ≈ `INNER JOIN`, `OUTER APPLY` ≈ `LEFT JOIN`, but the right-hand side can reference the left. Essential for top-N-per-group and for calling table-valued functions per row.

## The gotcha that separates levels

**`WHERE` vs the `ON` clause on an outer join** — these are *not* equivalent:

```sql
-- ❌ Silently becomes an INNER JOIN.
-- The WHERE filter runs AFTER the join and discards the NULL rows the LEFT JOIN produced.
SELECT c.Name, o.OrderId
FROM   Customers c
LEFT   JOIN Orders o ON o.CustomerId = c.CustomerId
WHERE  o.Status = 'Pending';

-- ✅ Filter in the ON clause: customers are preserved, with NULL where
-- they have no *pending* order.
SELECT c.Name, o.OrderId
FROM   Customers c
LEFT   JOIN Orders o ON o.CustomerId = c.CustomerId AND o.Status = 'Pending';
```

Being asked to explain this is common. The rule: **conditions on the outer (preserved) table belong in `WHERE`; conditions on the inner (optional) table belong in `ON`.**

## Physical join operators — the follow-up

The `JOIN` keyword is logical; the optimiser picks the algorithm:

| Operator | How it works | Chosen when |
|---|---|---|
| **Nested Loops** | For each outer row, seek the inner | Small outer input, indexed inner |
| **Merge Join** | Both inputs sorted, walked together | Both sides sorted on the join key |
| **Hash Match** | Build a hash table on the smaller side, probe with the larger | Large unsorted inputs, no useful index |

A nested loop where a hash join belonged (or vice versa) is nearly always a **cardinality estimate** problem — stale statistics or a non-SARGable predicate — not a reason to force a join hint. Fix the estimate, not the plan.

@id sql-window-functions
@level mid
@tags window-functions, ranking, analytics
@source docx:Q13, docx:Q14
@q Write queries to find employees earning above their department average, and the top 5 customers by total purchase amount.
@short Both are window-function problems. Use AVG(...) OVER (PARTITION BY DepartmentId) to compare a row against its group without a self-join, and a simple aggregate with ORDER BY + TOP/FETCH for ranking — reaching for DENSE_RANK when ties must be included.
@a
## Employees earning above their department average

**The window-function solution — one pass, no self-join:**

```sql
WITH EmployeeWithDeptAverage AS (
    SELECT
        e.EmployeeId,
        e.Name,
        e.DepartmentId,
        e.Salary,
        AVG(e.Salary) OVER (PARTITION BY e.DepartmentId) AS DeptAverage
    FROM Employees e
)
SELECT
    Name,
    DepartmentId,
    Salary,
    CAST(DeptAverage AS DECIMAL(18,2))            AS DeptAverage,
    CAST(Salary - DeptAverage AS DECIMAL(18,2))   AS AboveAverageBy
FROM   EmployeeWithDeptAverage
WHERE  Salary > DeptAverage
ORDER  BY DepartmentId, Salary DESC;
```

The CTE is needed because **you cannot reference a window function in `WHERE`** — window functions are evaluated after `WHERE`, in the `SELECT` phase. Wrapping in a CTE or subquery is the standard workaround, and knowing *why* is the interesting part of the answer.

**The classic correlated-subquery version** — works, but re-aggregates per row:

```sql
SELECT e.Name, e.DepartmentId, e.Salary
FROM   Employees e
WHERE  e.Salary > (
    SELECT AVG(Salary) FROM Employees WHERE DepartmentId = e.DepartmentId
);
```

**The join-to-aggregate version** — usually the best plan on older versions:

```sql
SELECT e.Name, e.DepartmentId, e.Salary, d.AvgSalary
FROM   Employees e
JOIN   (SELECT DepartmentId, AVG(Salary) AS AvgSalary
        FROM   Employees
        GROUP  BY DepartmentId) d
       ON d.DepartmentId = e.DepartmentId
WHERE  e.Salary > d.AvgSalary;
```

**Which to pick:** the window version is clearest and normally best — it computes the average once per partition in a single scan. The derived-table version can win when a covering index on `(DepartmentId, Salary)` lets the aggregate be computed cheaply. The correlated subquery is the one to avoid at scale. Say you'd check the plan rather than asserting.

## Top 5 customers by total purchase amount

```sql
SELECT TOP 5
    c.CustomerId,
    c.Name,
    SUM(o.Total)  AS TotalPurchased,
    COUNT(*)      AS OrderCount
FROM   Customers c
JOIN   Orders o ON o.CustomerId = c.CustomerId
WHERE  o.Status = 'Completed'                    -- don't count cancelled orders
GROUP  BY c.CustomerId, c.Name
ORDER  BY TotalPurchased DESC;
```

**The ties problem — this is what the interviewer is really checking.** If customers 5 and 6 both spent exactly £10,000, `TOP 5` arbitrarily picks one:

```sql
-- Option A: include all ties at the boundary
SELECT TOP 5 WITH TIES
    c.CustomerId, c.Name, SUM(o.Total) AS TotalPurchased
FROM   Customers c
JOIN   Orders o ON o.CustomerId = c.CustomerId
GROUP  BY c.CustomerId, c.Name
ORDER  BY TotalPurchased DESC;      -- may return 6+ rows

-- Option B: explicit ranking, so the semantics are visible in the output
WITH Ranked AS (
    SELECT
        c.CustomerId,
        c.Name,
        SUM(o.Total) AS TotalPurchased,
        DENSE_RANK() OVER (ORDER BY SUM(o.Total) DESC) AS SpendRank
    FROM   Customers c
    JOIN   Orders o ON o.CustomerId = c.CustomerId
    GROUP  BY c.CustomerId, c.Name
)
SELECT CustomerId, Name, TotalPurchased, SpendRank
FROM   Ranked
WHERE  SpendRank <= 5
ORDER  BY SpendRank, Name;

-- Option C: deterministic — break the tie explicitly
SELECT TOP 5 …
ORDER  BY TotalPurchased DESC, c.CustomerId;    -- reproducible across runs
```

**Include customers with zero purchases?** Then `LEFT JOIN` and handle the `NULL`:

```sql
SELECT TOP 5
    c.CustomerId, c.Name, ISNULL(SUM(o.Total), 0) AS TotalPurchased
FROM   Customers c
LEFT   JOIN Orders o ON o.CustomerId = c.CustomerId AND o.Status = 'Completed'
GROUP  BY c.CustomerId, c.Name
ORDER  BY TotalPurchased DESC;
```

Note the `Status` filter moved into the `ON` clause — in the `WHERE` it would convert this back to an inner join.

## The ranking functions, since they always come up

```sql
SELECT
    Name, DepartmentId, Salary,
    ROW_NUMBER() OVER (PARTITION BY DepartmentId ORDER BY Salary DESC) AS RowNum,
    RANK()       OVER (PARTITION BY DepartmentId ORDER BY Salary DESC) AS Rnk,
    DENSE_RANK() OVER (PARTITION BY DepartmentId ORDER BY Salary DESC) AS DenseRnk,
    NTILE(4)     OVER (PARTITION BY DepartmentId ORDER BY Salary DESC) AS Quartile
FROM Employees;
```

For salaries 100, 90, 90, 80:

| Salary | `ROW_NUMBER` | `RANK` | `DENSE_RANK` |
|---|---|---|---|
| 100 | 1 | 1 | 1 |
| 90 | 2 | 2 | 2 |
| 90 | 3 | **2** | **2** |
| 80 | 4 | **4** (gap) | **3** (no gap) |

- **`ROW_NUMBER`** — always unique, arbitrary among ties. Use for de-duplication and pagination.
- **`RANK`** — ties share a rank, then it skips. "Joint 2nd, next is 4th."
- **`DENSE_RANK`** — ties share, no gaps. Use for "top 5 salary levels".
- **`NTILE(n)`** — buckets into n groups. Quartiles, percentile bands.

**Indexing note:** a window function's `PARTITION BY … ORDER BY …` maps directly onto an index. `CREATE INDEX IX_Employees_Dept_Salary ON Employees (DepartmentId, Salary DESC) INCLUDE (Name)` lets the whole thing run without a sort operator — which is usually the expensive part of the plan.

@id sql-remove-duplicates
@level mid
@tags duplicates, row-number, data-quality
@source docx:Q15
@q How would you safely remove duplicate records from a table?
@short Use ROW_NUMBER() OVER (PARTITION BY the duplicate-defining columns ORDER BY a tie-breaker) in a CTE, then DELETE WHERE RowNum > 1. Always define which row to keep, run the SELECT first, delete in batches, and add a unique constraint afterwards to stop recurrence.
@a
## The standard solution

```sql
-- Step 1: ALWAYS look before you delete.
WITH Duplicates AS (
    SELECT
        CustomerId,
        Email,
        CreatedAt,
        ROW_NUMBER() OVER (
            PARTITION BY Email              -- what makes rows "duplicate"
            ORDER BY CreatedAt ASC, CustomerId ASC   -- which one to KEEP (rank 1)
        ) AS RowNum
    FROM Customers
)
SELECT * FROM Duplicates WHERE RowNum > 1;   -- inspect the casualties first

-- Step 2: the delete. A CTE is updatable, so this deletes from the base table.
WITH Duplicates AS (
    SELECT
        ROW_NUMBER() OVER (
            PARTITION BY Email
            ORDER BY CreatedAt ASC, CustomerId ASC
        ) AS RowNum
    FROM Customers
)
DELETE FROM Duplicates WHERE RowNum > 1;
```

`ORDER BY` inside the window is the business decision: `CreatedAt ASC` keeps the **oldest**; `DESC` keeps the **newest**. Add a unique tie-breaker (`CustomerId`) or the choice is non-deterministic between identical timestamps.

## Safety practices that matter more than the syntax

**1. Back up or snapshot the affected rows.** This is irreversible.

```sql
SELECT * INTO Customers_Duplicates_Backup_20260910
FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY Email ORDER BY CreatedAt) AS RowNum
    FROM Customers
) x
WHERE RowNum > 1;
```

**2. Wrap in an explicit transaction and verify before committing.**

```sql
BEGIN TRANSACTION;

WITH Duplicates AS (…)
DELETE FROM Duplicates WHERE RowNum > 1;

PRINT CONCAT('Rows affected: ', @@ROWCOUNT);
SELECT COUNT(*) AS RemainingDuplicates FROM (
    SELECT Email FROM Customers GROUP BY Email HAVING COUNT(*) > 1
) x;

-- COMMIT TRANSACTION;   -- only after checking
-- ROLLBACK TRANSACTION;
```

**3. Batch it on large tables.** A single `DELETE` of 5 million rows escalates to a table lock, blows up the log, and blocks the application for minutes.

```sql
WHILE 1 = 1
BEGIN
    WITH Duplicates AS (
        SELECT TOP (5000)
            ROW_NUMBER() OVER (PARTITION BY Email ORDER BY CreatedAt, CustomerId) AS RowNum
        FROM Customers
    )
    DELETE FROM Duplicates WHERE RowNum > 1;

    IF @@ROWCOUNT = 0 BREAK;
    WAITFOR DELAY '00:00:00.200';   -- yield to application traffic
END
```

**4. Handle foreign keys first.** Deleting a duplicate customer that has orders either fails on the FK or, worse, cascades and deletes the orders. Re-parent the children before deleting:

```sql
-- Point child rows at the surviving parent, THEN delete the duplicates.
WITH Survivors AS (
    SELECT Email, MIN(CustomerId) AS KeepId
    FROM   Customers
    GROUP  BY Email
)
UPDATE o
SET    o.CustomerId = s.KeepId
FROM   Orders o
JOIN   Customers c ON c.CustomerId = o.CustomerId
JOIN   Survivors s ON s.Email = c.Email
WHERE  o.CustomerId <> s.KeepId;
```

This is the step people forget, and it's usually the real work in a de-duplication task.

## Alternative approaches

**When "duplicate" means every column is identical**, and the table is huge, rebuilding can beat deleting:

```sql
-- Often faster than a large DELETE: minimal logging, no fragmentation left behind.
SELECT DISTINCT * INTO Customers_Clean FROM Customers;

-- Then, in a maintenance window:
EXEC sp_rename 'Customers', 'Customers_Old';
EXEC sp_rename 'Customers_Clean', 'Customers';
-- Recreate indexes, constraints, triggers and permissions — they do NOT come along.
```

**Using `NOT IN` with the surviving keys** — simpler to read, generally worse plans:

```sql
DELETE FROM Customers
WHERE  CustomerId NOT IN (
    SELECT MIN(CustomerId) FROM Customers GROUP BY Email
);
```

## Prevent recurrence — the part that makes it a senior answer

Cleaning duplicates without preventing new ones means doing it again next quarter.

```sql
-- The real fix
ALTER TABLE Customers ADD CONSTRAINT UQ_Customers_Email UNIQUE (Email);

-- If NULLs are allowed and should not collide, use a filtered unique index
CREATE UNIQUE NONCLUSTERED INDEX UX_Customers_Email
    ON Customers (Email) WHERE Email IS NOT NULL;
```

Then handle the collision in the application rather than letting it silently insert:

```csharp
try
{
    _db.Customers.Add(customer);
    await _db.SaveChangesAsync(ct);
}
catch (DbUpdateException ex) when (ex.InnerException is SqlException { Number: 2601 or 2627 })
{
    // 2627 = unique constraint, 2601 = unique index
    return Conflict(new ProblemDetails { Title = "A customer with that email already exists." });
}
```

> The framing: "De-duplication is three tasks, and the `ROW_NUMBER` query is the easy one. First decide the business rule for which row survives and how to merge the losers' children. Then delete in batches with a backup. Then add the unique constraint — otherwise I'm scheduling the same work again. I'd also want to know *how* the duplicates got in: usually a missing constraint plus a retry without idempotency."

@id sql-stored-procedures
@level mid
@tags stored-procedures, security, performance
@source docx:Q15
@q What is a stored procedure and why would you use one in a real-time application?
@short A precompiled, named T-SQL program stored in the database. Benefits: a stable plan cache, reduced network chatter for multi-statement logic, a permission boundary that avoids granting table access, and the ability to change SQL without redeploying the app.
@a
```sql
CREATE OR ALTER PROCEDURE dbo.usp_CreateOrder
    @CustomerId     INT,
    @IdempotencyKey UNIQUEIDENTIFIER,
    @OrderId        INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;                 -- suppress "n rows affected" chatter
    SET XACT_ABORT ON;              -- abort and roll back the whole batch on error

    BEGIN TRY
        BEGIN TRANSACTION;

        -- Idempotency handled inside the same transaction as the write
        SELECT @OrderId = OrderId FROM dbo.Orders WHERE IdempotencyKey = @IdempotencyKey;

        IF @OrderId IS NOT NULL
        BEGIN
            COMMIT TRANSACTION;
            RETURN 0;               -- already created; safe replay
        END

        INSERT INTO dbo.Orders (CustomerId, Status, IdempotencyKey, CreatedAt)
        VALUES (@CustomerId, 'Pending', @IdempotencyKey, SYSUTCDATETIME());

        SET @OrderId = SCOPE_IDENTITY();   -- NOT @@IDENTITY: that crosses triggers

        UPDATE dbo.Customers
        SET    LastOrderAt = SYSUTCDATETIME(), OrderCount = OrderCount + 1
        WHERE  CustomerId = @CustomerId;

        COMMIT TRANSACTION;
        RETURN 0;
    END TRY
    BEGIN CATCH
        IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
        THROW;                      -- preserve the original error, line and severity
    END CATCH
END
```

Details worth pointing at: `SET XACT_ABORT ON`, `XACT_STATE()` before rolling back, bare `THROW` rather than `RAISERROR` (which loses the original error), and `SCOPE_IDENTITY()` rather than `@@IDENTITY` (which returns an identity generated by a trigger on another table — a genuinely nasty bug).

## The real benefits

**1. Plan reuse.** Procedures get a cached plan keyed by name, so repeated executions skip compilation. (Parameterised ad-hoc SQL also gets cached plans, so this benefit is smaller than the folklore suggests — see below.)

**2. Fewer network round trips.** Logic requiring 5 statements with intermediate results runs as one call instead of 5. On a chatty operation across a WAN, this dominates everything else.

**3. A security boundary — the strongest argument.** Grant `EXECUTE` on the procedure and *no* table permissions at all:

```sql
-- The app login can run this and nothing else. It cannot SELECT the tables
-- directly, cannot read columns the proc doesn't return, cannot craft ad-hoc SQL.
GRANT EXECUTE ON dbo.usp_CreateOrder TO app_user;
DENY SELECT, INSERT, UPDATE, DELETE ON dbo.Orders TO app_user;
```

**Ownership chaining** makes this work: because the procedure and tables share an owner, permissions aren't checked on the underlying objects. This dramatically reduces the blast radius of a compromised application account, and it's the reason many regulated environments mandate procedures.

**4. Change SQL without redeploying the application.** A production query fix is `ALTER PROCEDURE`, not a release. That's a genuine operational advantage during an incident.

**5. Encapsulating multi-statement transactions** where the transaction should be short and entirely server-side, avoiding a network round trip while holding locks.

## The counter-arguments — give these too

**Testability and source control.** Procedures live in the database, so they're easy to change untracked and hard to unit test. Mitigated by a database project (SSDT/`.sqlproj`), DbUp, or Flyway with migrations in Git — but it's real friction.

**Business logic sprawl.** Logic split between C# and T-SQL means two places to look, two skill sets, and no compiler checking across the boundary. T-SQL has poor abstraction facilities; complex logic becomes 800-line procedures.

**Portability.** Procedures tie you to SQL Server. Usually irrelevant, occasionally decisive.

**The "precompiled" claim is overstated.** Parameterised queries from EF Core or Dapper are also cached and reused. Procedures aren't magically faster.

**Debugging is harder** than stepping through C#, and observability is weaker — a procedure is one span in a distributed trace, so slow internals are opaque without extra instrumentation.

## Where I land

- **Use procedures for:** complex multi-statement transactions, bulk/set-based operations (`MERGE`, batch updates), anything where the security boundary matters, and performance-critical queries you may need to tune independently of a release.
- **Use EF Core / Dapper for:** ordinary CRUD and query composition, where LINQ's type safety, refactoring support and testability win.
- **Calling a procedure from EF Core:**

```csharp
var orderIdParam = new SqlParameter("@OrderId", SqlDbType.Int) { Direction = ParameterDirection.Output };

await _db.Database.ExecuteSqlRawAsync(
    "EXEC dbo.usp_CreateOrder @CustomerId, @IdempotencyKey, @OrderId OUTPUT",
    new SqlParameter("@CustomerId", customerId),
    new SqlParameter("@IdempotencyKey", idempotencyKey),
    orderIdParam,
    ct);

var orderId = (int)orderIdParam.Value;
```

Or with Dapper, which is generally more pleasant for procedures:

```csharp
var parameters = new DynamicParameters();
parameters.Add("@CustomerId", customerId);
parameters.Add("@IdempotencyKey", idempotencyKey);
parameters.Add("@OrderId", dbType: DbType.Int32, direction: ParameterDirection.Output);

await connection.ExecuteAsync("dbo.usp_CreateOrder", parameters,
    commandType: CommandType.StoredProcedure);

var orderId = parameters.Get<int>("@OrderId");
```

> "I don't treat it as all-or-nothing. Procedures where the security boundary or a complex server-side transaction justifies them; EF Core for the 80% that's ordinary data access. What I won't do is put business rules in both places — that's where the maintenance cost actually comes from."

@id sql-deadlocks
@level senior
@tags deadlocks, concurrency, locking
@source docx
@q What are the common causes of database deadlocks, and how would you troubleshoot and prevent them?
@short A deadlock is a cycle of lock dependencies — SQL Server kills the cheaper transaction as the victim. The usual causes are inconsistent access order, lock escalation from range scans, and read-then-write patterns. Capture the deadlock graph, then fix by ordering access consistently, shortening transactions, indexing, and considering snapshot isolation.
@a
## What a deadlock is (and isn't)

**Deadlock** — transaction A holds a lock B wants, and B holds one A wants. Neither can proceed. SQL Server's monitor detects the cycle (every ~5 seconds) and kills the transaction with the **lower rollback cost** as the deadlock victim, with error **1205**.

**Blocking** is not a deadlock — that's just waiting, and it resolves itself. People frequently conflate them; distinguishing them shows real experience.

## The common causes

### 1. Inconsistent access order — the textbook case

```sql
-- Transaction A
BEGIN TRAN;
UPDATE Accounts SET Balance = Balance - 100 WHERE AccountId = 1;   -- locks 1
UPDATE Accounts SET Balance = Balance + 100 WHERE AccountId = 2;   -- wants 2
COMMIT;

-- Transaction B (running concurrently)
BEGIN TRAN;
UPDATE Accounts SET Balance = Balance - 50 WHERE AccountId = 2;    -- locks 2
UPDATE Accounts SET Balance = Balance + 50 WHERE AccountId = 1;    -- wants 1  → DEADLOCK
```

**Fix: always touch resources in a deterministic order.**

```sql
-- Order by primary key so every transaction acquires locks in the same sequence.
DECLARE @first INT = IIF(@fromAccount < @toAccount, @fromAccount, @toAccount);
DECLARE @second INT = IIF(@fromAccount < @toAccount, @toAccount, @fromAccount);

BEGIN TRAN;
UPDATE Accounts SET Balance = Balance + (CASE WHEN AccountId = @fromAccount THEN -@amount ELSE @amount END)
WHERE AccountId = @first;

UPDATE Accounts SET Balance = Balance + (CASE WHEN AccountId = @fromAccount THEN -@amount ELSE @amount END)
WHERE AccountId = @second;
COMMIT;
```

### 2. Lock escalation from missing indexes

Without an index on the predicate, an `UPDATE … WHERE Status = 'Pending'` scans the table and takes locks on rows it doesn't even modify — massively widening the conflict surface. **Adding the right index is the most common real-world deadlock fix**, and it's the answer interviewers most want to hear, because it's unintuitive.

### 3. Lock conversion deadlocks (read-then-write)

```sql
-- Both transactions take a SHARED lock, then both try to upgrade to EXCLUSIVE.
BEGIN TRAN;
SELECT Balance FROM Accounts WHERE AccountId = 1;              -- S lock
UPDATE Accounts SET Balance = @new WHERE AccountId = 1;        -- wants X → cycle
COMMIT;
```

Fix with `UPDLOCK` on the read, so the intent to write is declared upfront:

```sql
SELECT Balance FROM Accounts WITH (UPDLOCK, ROWLOCK) WHERE AccountId = 1;
```

### 4. Long transactions and user interaction inside them

A transaction held open across an HTTP call, a message publish, or a user's think-time holds locks for orders of magnitude longer than needed.

### 5. Foreign keys without indexes

Deleting a parent row requires checking children. Without an index on the child's FK column, that's a scan taking wide locks. Always index foreign keys.

### 6. Escalation to table locks

Above ~5,000 locks in one statement, SQL Server escalates to a table lock. Batching large modifications avoids it.

## Troubleshooting — capture the deadlock graph

The `system_health` Extended Events session captures deadlocks **by default**, so the data is usually already there:

```sql
SELECT
    CAST(event_data AS XML) AS DeadlockGraph,
    CAST(event_data AS XML).value('(event/@timestamp)[1]', 'datetime2') AS OccurredAt
FROM (
    SELECT CAST(target_data AS XML) AS TargetData
    FROM   sys.dm_xe_session_targets st
    JOIN   sys.dm_xe_sessions s ON s.address = st.event_session_address
    WHERE  s.name = 'system_health' AND st.target_name = 'ring_buffer'
) AS Data
CROSS APPLY TargetData.nodes('RingBufferTarget/event[@name="xml_deadlock_report"]') AS X(event_data)
ORDER BY OccurredAt DESC;
```

Or a dedicated session for ongoing capture:

```sql
CREATE EVENT SESSION DeadlockCapture ON SERVER
ADD EVENT sqlserver.xml_deadlock_report
ADD TARGET package0.event_file (SET filename = N'deadlocks.xel', max_file_size = 50)
WITH (STARTUP_STATE = ON);

ALTER EVENT SESSION DeadlockCapture ON SERVER STATE = START;
```

**Read the graph for:** the resource each process holds vs waits for, the lock modes (S/U/X), the **`inputbuf`** showing the actual statement, the isolation level, and which process was the victim.

Also check the counter to know whether this is a real problem:

```sql
SELECT cntr_value AS DeadlocksSinceStartup
FROM   sys.dm_os_performance_counters
WHERE  counter_name = 'Number of Deadlocks/sec' AND instance_name = '_Total';
```

## Prevention

| Fix | Why it works |
|---|---|
| **Consistent resource ordering** | Breaks the cycle structurally |
| **Add the missing index** | Row/key locks instead of scan-wide locks |
| **Shorten transactions** | Less overlap window |
| **No I/O, HTTP or user input inside a transaction** | Same |
| **`READ_COMMITTED_SNAPSHOT`** | Readers stop blocking writers entirely |
| **Index foreign keys** | Avoids scans during cascade checks |
| **Batch big DML** | Avoids lock escalation |
| **Access tables in the same order in every proc** | Structural |
| **Lowest workable isolation level** | Fewer/shorter locks |

**`READ_COMMITTED_SNAPSHOT` is the single highest-leverage database-level change** for read/write deadlocks:

```sql
ALTER DATABASE MyDb SET ALLOW_SNAPSHOT_ISOLATION ON;
ALTER DATABASE MyDb SET READ_COMMITTED_SNAPSHOT ON;   -- requires no active connections
```

Readers get row versions from `tempdb` instead of taking shared locks, so **readers no longer block writers or deadlock with them**. Cost: `tempdb` I/O and space for the version store, and 14 extra bytes per row. Note this is the *default* on Azure SQL Database — worth knowing.

## Handling them in the application — because you can't eliminate them

Deadlocks are a normal, expected condition in a concurrent system. Retry with backoff:

```csharp
// EF Core: the built-in execution strategy already retries 1205 and transient errors.
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseSqlServer(connectionString, sql => sql.EnableRetryOnFailure(
        maxRetryCount: 3,
        maxRetryDelay: TimeSpan.FromSeconds(5),
        errorNumbersToAdd: [1205])));   // 1205 = deadlock victim
```

```csharp
// With an explicit transaction you must own the whole retry, since the
// transaction is rolled back — you cannot resume it.
var strategy = _db.Database.CreateExecutionStrategy();

await strategy.ExecuteAsync(async () =>
{
    await using var transaction = await _db.Database.BeginTransactionAsync(ct);

    await TransferAsync(fromAccount, toAccount, amount, ct);
    await _db.SaveChangesAsync(ct);

    await transaction.CommitAsync(ct);
});
```

**Retries must be idempotent.** Retrying "insert an order" without an idempotency key produces two orders — you've traded a deadlock for a duplicate, which is worse because it's silent.

> "A deadlock isn't a bug in itself, it's a symptom of a lock-ordering or lock-scope problem. I get the deadlock graph from `system_health`, read `inputbuf` to see the actual statements, and then decide: is this inconsistent ordering, or a scan taking too many locks? In my experience it's most often a missing index turning a targeted update into a range scan. Application-side I retry on 1205 with backoff, but only where the operation is idempotent."

@id sql-isolation-concurrency
@level senior
@tags isolation-levels, concurrency, mvcc
@source docx, pdf:Q144
@q Explain the SQL Server isolation levels, and the difference between optimistic and pessimistic concurrency.
@short Isolation levels trade consistency for concurrency by controlling which read phenomena are possible. Pessimistic concurrency locks rows so conflicts can't happen; optimistic concurrency detects at write time that a row changed and fails the update — usually via a rowversion token.
@a
## The read phenomena

| Phenomenon | What happens |
|---|---|
| **Dirty read** | You read another transaction's uncommitted change, which may roll back |
| **Non-repeatable read** | You read the same row twice in one transaction and get different values |
| **Phantom read** | You re-run a range query and new rows have appeared |

## The isolation levels

| Level | Dirty | Non-repeatable | Phantom | Mechanism |
|---|---|---|---|---|
| `READ UNCOMMITTED` | ✅ possible | ✅ | ✅ | No shared locks |
| `READ COMMITTED` *(default)* | ❌ | ✅ | ✅ | Shared locks held for the read only |
| `REPEATABLE READ` | ❌ | ❌ | ✅ | Shared locks held to commit |
| `SERIALIZABLE` | ❌ | ❌ | ❌ | Range locks |
| `SNAPSHOT` | ❌ | ❌ | ❌ | Row versioning in `tempdb` |
| `READ COMMITTED SNAPSHOT` | ❌ | ✅ | ✅ | Row versioning, statement-level |

**On `READ UNCOMMITTED` / `NOLOCK`:** it's not just dirty reads. A scan can **miss rows entirely or return the same row twice** if a page split occurs mid-scan. So `WITH (NOLOCK)` on a report that must reconcile is not a performance trick, it's a correctness bug. If you want non-blocking reads, use `READ_COMMITTED_SNAPSHOT`, which gives a transactionally consistent view without locks. Being able to say this crisply is a strong signal.

**`SNAPSHOT` vs `READ_COMMITTED_SNAPSHOT`:**
- `SNAPSHOT` — a consistent view as of the **transaction** start. Can fail at commit with error 3960 (update conflict), so it needs retry handling.
- `READ_COMMITTED_SNAPSHOT` — a consistent view as of each **statement** start. A drop-in replacement for the default that removes reader/writer blocking. No 3960. This is the default on Azure SQL Database.

## Pessimistic concurrency

**Assume conflict; prevent it with locks.** Take a lock when you read, hold it until you're done.

```sql
BEGIN TRANSACTION;

-- UPDLOCK: declare write intent now, so no one else can take an incompatible lock.
-- HOLDLOCK (= SERIALIZABLE): hold it to end of transaction.
SELECT Quantity
FROM   Inventory WITH (UPDLOCK, HOLDLOCK)
WHERE  ProductId = @productId;

IF @Quantity >= @requested
    UPDATE Inventory SET Quantity = Quantity - @requested WHERE ProductId = @productId;

COMMIT TRANSACTION;
```

- ✅ No lost updates, no retry logic, no user-visible conflict.
- ❌ Blocking, reduced throughput, deadlock risk, and it cannot span a user's think-time — you can't hold a database lock while a human reads a form.

**Use it for:** short, contended, correctness-critical operations — inventory decrement, seat/ticket allocation, sequence generation, money movement.

## Optimistic concurrency

**Assume no conflict; detect it at write time.** Read without locks, and on write verify nothing changed.

```sql
-- SQL Server's rowversion is auto-incremented on every UPDATE
ALTER TABLE Products ADD RowVersion ROWVERSION;
```

```sql
UPDATE Products
SET    Price = @newPrice, Name = @newName
WHERE  ProductId = @productId
  AND  RowVersion = @originalRowVersion;   -- the concurrency check

-- @@ROWCOUNT = 0 means someone else changed it since we read it.
```

In EF Core this is declarative:

```csharp
public sealed class Product
{
    public int ProductId { get; set; }
    public string Name { get; set; } = "";
    public decimal Price { get; set; }

    [Timestamp]                        // maps to ROWVERSION; EF adds it to the WHERE clause
    public byte[]? RowVersion { get; set; }
}

// Or fluently:
modelBuilder.Entity<Product>().Property(p => p.RowVersion).IsRowVersion();
```

```csharp
try
{
    product.Price = newPrice;
    await _db.SaveChangesAsync(ct);
}
catch (DbUpdateConcurrencyException ex)
{
    var entry = ex.Entries.Single();
    var databaseValues = await entry.GetDatabaseValuesAsync(ct);

    if (databaseValues is null)
        return Conflict("The product was deleted by another user.");

    // Three strategies — this is a business decision, not a technical one:
    //  1. Client wins  — overwrite: entry.OriginalValues.SetValues(databaseValues)
    //  2. Store wins   — discard our change and reload
    //  3. Merge/ask    — return 409 with both versions so the user decides
    return Conflict(new
    {
        message = "This product was modified by someone else.",
        yourValues = entry.CurrentValues.ToObject(),
        currentValues = databaseValues.ToObject(),
    });
}
```

Returning **409 Conflict** with both versions and letting the user resolve is usually the right API behaviour — silently overwriting is a lost update, and silently discarding loses the user's work.

- ✅ No locks, high concurrency, works across long user think-time and stateless HTTP.
- ❌ Work can be wasted; needs conflict-handling UX; poor fit for high-contention rows.

**Use it for:** the standard web/API case — "two users edit the same record and both click Save".

## The comparison

| | Pessimistic | Optimistic |
|---|---|---|
| **Assumes** | Conflicts are likely | Conflicts are rare |
| **Mechanism** | Locks at read time | Version check at write time |
| **Detects conflict** | Prevents it | After the fact |
| **Scales under contention** | ❌ blocking | ✅ until conflicts dominate |
| **Works across HTTP requests** | ❌ | ✅ |
| **Deadlock risk** | ✅ | ❌ |
| **User experience** | Waits | May be told to retry |

## The ETag equivalent at the API layer

Optimistic concurrency extends naturally to HTTP, which is a nice thing to connect:

```csharp
[HttpPut("{id:int}")]
public async Task<IActionResult> Update(
    int id, UpdateProductRequest request,
    [FromHeader(Name = "If-Match")] string? ifMatch, CancellationToken ct)
{
    var product = await _db.Products.FindAsync([id], ct);
    if (product is null) return NotFound();

    var currentETag = $"\"{Convert.ToBase64String(product.RowVersion!)}\"";

    if (ifMatch is not null && ifMatch != currentETag)
        return StatusCode(StatusCodes.Status412PreconditionFailed);

    // … apply changes, SaveChangesAsync, return the new ETag
    Response.Headers.ETag = currentETag;
    return NoContent();
}
```

`rowversion` → `ETag` → `If-Match` → `412` is the same pattern, end to end from database to HTTP.

> "For a typical web app I default to optimistic concurrency with `rowversion`, because you can't hold a lock across a user filling in a form, and I return 409 with both versions so the user resolves it. I switch to pessimistic — `UPDLOCK, HOLDLOCK` in a short transaction — for genuinely contended invariants like decrementing stock, where the retry rate under optimistic control would be unacceptable and overselling is not allowed."

@id sql-pagination-query
@level mid
@tags pagination, offset-fetch, keyset
@source docx:Q21
@q Write a SQL pagination query and implement pagination in a .NET Core Web API.
@short OFFSET/FETCH with a deterministic ORDER BY for the simple case; keyset pagination for large or live datasets. On the API side, clamp page size server-side, project to a DTO, and index to match the sort order.
@a
## OFFSET / FETCH

```sql
CREATE PROCEDURE dbo.usp_SearchOrders
    @Status   VARCHAR(20) = NULL,
    @Page     INT = 1,
    @PageSize INT = 20
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @Skip INT = (@Page - 1) * @PageSize;

    SELECT
        o.OrderId, o.CustomerId, c.Name AS CustomerName, o.Total, o.Status, o.CreatedAt,
        COUNT(*) OVER () AS TotalCount   -- total in the same round trip
    FROM   dbo.Orders o
    JOIN   dbo.Customers c ON c.CustomerId = o.CustomerId
    WHERE  (@Status IS NULL OR o.Status = @Status)
    ORDER  BY o.CreatedAt DESC, o.OrderId DESC     -- MUST be deterministic
    OFFSET @Skip ROWS FETCH NEXT @PageSize ROWS ONLY;
END
```

`COUNT(*) OVER ()` gets the total without a second query — convenient, though it does force the engine to evaluate the whole filtered set, so on very large results a separate (or omitted) count is faster.

**The `ORDER BY` must be deterministic.** With ties on `CreatedAt` and no tie-break, SQL Server may order those rows differently between page 1 and page 2 — a row appears twice, another never appears. Appending the primary key fixes it.

**The supporting index:**

```sql
CREATE NONCLUSTERED INDEX IX_Orders_Status_CreatedAt
    ON dbo.Orders (Status, CreatedAt DESC, OrderId DESC)
    INCLUDE (CustomerId, Total);
```

Pagination performance is an indexing problem. Match the index to `WHERE` columns first, then the `ORDER BY` columns in order and direction.

## Keyset pagination — for deep pages and live data

```sql
CREATE PROCEDURE dbo.usp_SearchOrdersKeyset
    @Status          VARCHAR(20) = NULL,
    @LastCreatedAt   DATETIME2 = NULL,
    @LastOrderId     INT = NULL,
    @PageSize        INT = 20
AS
BEGIN
    SET NOCOUNT ON;

    SELECT TOP (@PageSize)
        o.OrderId, o.CustomerId, o.Total, o.Status, o.CreatedAt
    FROM   dbo.Orders o
    WHERE  (@Status IS NULL OR o.Status = @Status)
      AND  (@LastCreatedAt IS NULL
            OR o.CreatedAt < @LastCreatedAt
            OR (o.CreatedAt = @LastCreatedAt AND o.OrderId < @LastOrderId))
    ORDER  BY o.CreatedAt DESC, o.OrderId DESC;
END
```

This is an index **seek** to the right position, so page 100,000 costs the same as page 1. `OFFSET 2000000` has to read and discard two million rows first.

## The .NET Core Web API side

```csharp
public sealed record PagedResult<T>(
    IReadOnlyList<T> Items, int Page, int PageSize, int TotalCount)
{
    public int TotalPages => PageSize == 0 ? 0 : (int)Math.Ceiling(TotalCount / (double)PageSize);
    public bool HasPrevious => Page > 1;
    public bool HasNext => Page < TotalPages;
}

public sealed record OrderQuery
{
    public string? Status { get; init; }
    public int Page { get; init; } = 1;
    public int PageSize { get; init; } = 20;
}
```

```csharp
[HttpGet]
[ProducesResponseType<PagedResult<OrderDto>>(StatusCodes.Status200OK)]
public async Task<ActionResult<PagedResult<OrderDto>>> Search(
    [FromQuery] OrderQuery query, CancellationToken ct)
{
    // Clamp server-side. ?pageSize=1000000 is a denial-of-service vector.
    var pageSize = Math.Clamp(query.PageSize, 1, 100);
    var page = Math.Max(query.Page, 1);

    var baseQuery = _db.Orders.AsNoTracking();

    if (!string.IsNullOrWhiteSpace(query.Status))
        baseQuery = baseQuery.Where(o => o.Status == query.Status);

    var totalCount = await baseQuery.CountAsync(ct);

    var items = await baseQuery
        .OrderByDescending(o => o.CreatedAt)
        .ThenByDescending(o => o.OrderId)          // deterministic
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        // Project in the query: only these columns reach SQL, no entity tracking,
        // no accidental N+1 from lazy-loaded navigations.
        .Select(o => new OrderDto(
            o.OrderId, o.CustomerId, o.Customer.Name, o.Total, o.Status, o.CreatedAt))
        .ToListAsync(ct);

    // Expose pagination metadata in a header too, for clients that prefer it.
    Response.Headers["X-Pagination"] = JsonSerializer.Serialize(new
    {
        page, pageSize, totalCount,
        totalPages = (int)Math.Ceiling(totalCount / (double)pageSize),
    });

    return Ok(new PagedResult<OrderDto>(items, page, pageSize, totalCount));
}
```

Remember `WithExposedHeaders("X-Pagination")` in your CORS policy, or a browser client can't read it.

## Mistakes to call out

**Paging in memory.** The single worst one:

```csharp
// ❌ Loads the ENTIRE table into memory, then takes 20 rows.
// ToListAsync() executes the query; everything after it is LINQ-to-Objects.
var all = await _db.Orders.ToListAsync(ct);
var page = all.Skip(skip).Take(20).ToList();

// ✅ Skip/Take before materialising → translated to OFFSET/FETCH
var page = await _db.Orders.Skip(skip).Take(20).ToListAsync(ct);
```

**`Skip`/`Take` without `OrderBy`.** EF Core warns, and results are non-deterministic.

**Counting on every request** when the client doesn't need it. Make it optional:

```csharp
// ?includeTotal=false skips the COUNT — often the more expensive half of the request
var totalCount = query.IncludeTotal ? await baseQuery.CountAsync(ct) : -1;
```

**Not clamping `pageSize`.** State this explicitly — it's a security answer as much as a performance one.

@id sql-optimistic-concurrency-efcore
@level senior
@tags concurrency, ef-core, rowversion
@source docx:Q6, docx:Q23, pdf:Q144
@q Two users edit the same record simultaneously and both click Save. How do you handle this with .NET Core, EF Core and SQL Server?
@short Add a rowversion column mapped as a concurrency token; EF Core includes it in the UPDATE's WHERE clause, so the second save affects 0 rows and throws DbUpdateConcurrencyException. Catch it and return 409 with both versions so the user resolves the conflict.
@a
Without protection this is the **lost update** problem: user A and user B both load version 1, A saves, B saves — and A's change vanishes with no error anywhere.

## 1. The database column

```sql
ALTER TABLE Products ADD RowVersion ROWVERSION;
```

`ROWVERSION` (synonym `TIMESTAMP`, unrelated to dates) is an 8-byte value SQL Server increments automatically on every update to the row. It's database-wide monotonic and needs no application involvement.

## 2. The EF Core mapping

```csharp
public sealed class Product
{
    public int ProductId { get; set; }
    public string Name { get; set; } = string.Empty;
    public decimal Price { get; set; }
    public int StockQuantity { get; set; }

    [Timestamp]
    public byte[]? RowVersion { get; set; }
}

// Or fluently — preferred, keeps the entity persistence-ignorant
modelBuilder.Entity<Product>()
    .Property(p => p.RowVersion)
    .IsRowVersion();
```

EF Core now generates:

```sql
UPDATE Products
SET    Price = @p0, Name = @p1
OUTPUT INSERTED.RowVersion
WHERE  ProductId = @p2 AND RowVersion = @p3;   -- the concurrency check
```

If another transaction updated the row, `RowVersion` no longer matches, `@@ROWCOUNT` is 0, and EF Core throws **`DbUpdateConcurrencyException`**.

## 3. Handling the conflict in the API

```csharp
[HttpPut("{id:int}")]
public async Task<IActionResult> Update(
    int id, UpdateProductRequest request, CancellationToken ct)
{
    var product = await _db.Products.FindAsync([id], ct);
    if (product is null) return NotFound();

    // The client echoes back the RowVersion it originally read.
    // This is what makes the check work across two stateless HTTP requests.
    _db.Entry(product).Property(p => p.RowVersion).OriginalValue = request.RowVersion;

    product.Name = request.Name;
    product.Price = request.Price;

    try
    {
        await _db.SaveChangesAsync(ct);
        return Ok(new ProductDto(product.ProductId, product.Name, product.Price, product.RowVersion!));
    }
    catch (DbUpdateConcurrencyException ex)
    {
        var entry = ex.Entries.Single();
        var databaseValues = await entry.GetDatabaseValuesAsync(ct);

        if (databaseValues is null)
            return Conflict(new ProblemDetails
            {
                Status = StatusCodes.Status409Conflict,
                Title = "Deleted",
                Detail = "This product was deleted by another user.",
            });

        var current = (Product)databaseValues.ToObject();

        return Conflict(new
        {
            title = "Concurrency conflict",
            detail = "This product was modified by another user while you were editing it.",
            yourChanges = new { request.Name, request.Price },
            currentValues = new { current.Name, current.Price, current.RowVersion },
        });
    }
}
```

**Setting `OriginalValue` explicitly is the crucial line.** Because HTTP is stateless, the `product` you just loaded has the *current* `RowVersion` — the check would always pass. You have to substitute the version the client actually saw.

## 4. The three resolution strategies

This is a **business decision**, and saying so is part of the answer:

```csharp
// A. Store wins — discard the user's edit, reload
await entry.ReloadAsync(ct);

// B. Client wins — force the overwrite by accepting the current DB version
entry.OriginalValues.SetValues(databaseValues);
await _db.SaveChangesAsync(ct);

// C. Merge / ask the user — return 409 with both versions (usually correct for a UI)
```

For a price field, "ask the user" is right. For a "last viewed at" timestamp, client-wins is fine. For an audit field, store-wins. Different fields on the same entity can warrant different strategies — which is an argument for property-level tokens rather than a whole-row `rowversion`.

## 5. The Angular / front-end half

```typescript
// The RowVersion round-trips as base64 through the API.
export interface Product {
  productId: number;
  name: string;
  price: number;
  rowVersion: string;    // base64 of byte[]
}

updateProduct(product: Product): Observable<Product> {
  return this.http.put<Product>(`/api/products/${product.productId}`, product).pipe(
    catchError((error: HttpErrorResponse) => {
      if (error.status === 409) {
        // Show a side-by-side diff and let the user choose.
        this.conflictDialog.open({
          yours: product,
          theirs: error.error.currentValues,
        });
        return EMPTY;
      }
      return throwError(() => error);
    })
  );
}
```

An HTTP interceptor is a clean place to catch 409 globally and route it to a conflict-resolution dialog.

## Variations worth mentioning

**Property-level concurrency tokens** — only conflict when the *same field* changed, so two users editing different columns both succeed:

```csharp
modelBuilder.Entity<Product>().Property(p => p.Price).IsConcurrencyToken();
```

Better UX, more false-negative risk if fields are semantically coupled (changing `Price` without seeing a `Currency` change).

**Pessimistic locking when optimistic isn't acceptable** — decrementing stock is the standard counter-example, because a conflict means overselling:

```csharp
await using var transaction = await _db.Database
    .BeginTransactionAsync(IsolationLevel.Serializable, ct);

var product = await _db.Products
    .FromSql($"SELECT * FROM Products WITH (UPDLOCK, ROWLOCK) WHERE ProductId = {id}")
    .SingleAsync(ct);

if (product.StockQuantity < quantity)
    return Conflict("Insufficient stock.");

product.StockQuantity -= quantity;
await _db.SaveChangesAsync(ct);
await transaction.CommitAsync(ct);
```

**Better still for a counter — make it atomic and skip the read entirely:**

```csharp
// One statement, no read-then-write race, no lock held across a round trip.
var rowsAffected = await _db.Products
    .Where(p => p.ProductId == id && p.StockQuantity >= quantity)
    .ExecuteUpdateAsync(s => s.SetProperty(p => p.StockQuantity, p => p.StockQuantity - quantity), ct);

if (rowsAffected == 0) return Conflict("Insufficient stock or product not found.");
```

This is the answer I'd lead with for stock: `ExecuteUpdateAsync` with the guard in the `WHERE` clause turns a concurrency problem into a single conditional statement. No optimistic retry, no pessimistic lock.

## Also add retry for genuine transients

```csharp
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseSqlServer(connectionString, sql => sql.EnableRetryOnFailure()));
```

But note: **do not blindly retry a concurrency conflict.** A deadlock (1205) is worth retrying; a `DbUpdateConcurrencyException` means the data genuinely changed and the user needs to see it.
