@id ef-change-tracking
@level mid
@tags change-tracking, asnotracking, performance
@source pdf:Q141, docx
@q How does EF Core change tracking actually work, and when should you use AsNoTracking()?
@short The change tracker snapshots each loaded entity's original values and compares them on SaveChanges to generate UPDATE statements. That costs memory and CPU per entity, so read-only queries should use AsNoTracking() — and projecting to a DTO skips tracking entirely.
@a
## What happens when you load an entity

```csharp
var order = await _db.Orders.FirstAsync(o => o.Id == id, ct);
```

EF Core:
1. Executes the SQL and materialises an `Order`.
2. Adds it to the `ChangeTracker` with state `Unchanged`.
3. Takes a **snapshot** of every scalar property's original value.
4. Registers it in the identity map, keyed by primary key.

```csharp
order.Total = 150m;   // no database call, no event — just a property set

// SaveChanges compares CURRENT values against the SNAPSHOT to find what changed
await _db.SaveChangesAsync(ct);
// UPDATE Orders SET Total = @p0 WHERE Id = @p1
```

Note it generates an `UPDATE` for **only the changed columns**, which is why the snapshot exists.

```csharp
// Inspecting the tracker is genuinely useful when debugging
var entry = _db.Entry(order);
Console.WriteLine(entry.State);                                  // Modified
Console.WriteLine(entry.Property(o => o.Total).OriginalValue);    // 100
Console.WriteLine(entry.Property(o => o.Total).CurrentValue);     // 150
Console.WriteLine(entry.Property(o => o.Total).IsModified);       // True

Console.WriteLine(_db.ChangeTracker.DebugView.LongView);          // the whole graph
```

## The identity map — a consequence people don't expect

```csharp
var a = await _db.Orders.FindAsync([id], ct);
var b = await _db.Orders.FindAsync([id], ct);   // NO second query — served from the tracker

Console.WriteLine(ReferenceEquals(a, b));       // True — the same instance
```

`Find` checks the tracker before the database. This means **a tracked context can serve stale data**: if another process updated the row, you still get the version you first loaded. Use `AsNoTracking()`, a fresh context, or `entry.ReloadAsync()` when freshness matters.

## The cost, and why AsNoTracking matters

Tracking costs, per entity: the snapshot allocation, tracker registration, and a fixup pass over navigations. For a query returning 10,000 rows you pay all of that 10,000 times, for entities you'll never modify.

```csharp
// ❌ Tracks 10,000 entities you're only going to serialise
var orders = await _db.Orders.Where(o => o.Status == status).ToListAsync(ct);

// ✅ ~2× faster and far less memory for a read
var orders = await _db.Orders.AsNoTracking()
    .Where(o => o.Status == status).ToListAsync(ct);

// ✅✅ Best — a projection never tracks, and only fetches the columns you need
var dtos = await _db.Orders
    .Where(o => o.Status == status)
    .Select(o => new OrderDto(o.Id, o.Customer.Name, o.Total))
    .ToListAsync(ct);
```

**A projection to a non-entity type is implicitly no-tracking**, so `AsNoTracking()` is redundant there. That's worth knowing — it means "always project for reads" subsumes the advice.

Make it the default for a read-heavy application:

```csharp
builder.Services.AddDbContext<AppDbContext>(options => options
    .UseSqlServer(connectionString)
    // Now you opt IN to tracking with .AsTracking() where you intend to write
    .UseQueryTrackingBehavior(QueryTrackingBehavior.NoTracking));
```

```csharp
// With that default, writes become explicit:
var order = await _db.Orders.AsTracking().FirstAsync(o => o.Id == id, ct);
order.Status = OrderStatus.Shipped;
await _db.SaveChangesAsync(ct);
```

There's also `AsNoTrackingWithIdentityResolution()` — no tracking, but it still de-duplicates repeated references in the graph. Useful when a projection would otherwise produce many copies of the same related object.

## Where tracking is the right thing

```csharp
// Tracking gives you the unit of work: load, mutate, save the whole graph once.
var order = await _db.Orders
    .Include(o => o.Items)
    .FirstAsync(o => o.Id == id, ct);

order.Status = OrderStatus.Confirmed;
order.Items.Add(new OrderItem { ProductId = productId, Quantity = 2 });
order.Items.Remove(order.Items.First(i => i.Id == removedItemId));

// One SaveChanges works out the UPDATE, the INSERT and the DELETE, in one transaction.
await _db.SaveChangesAsync(ct);
```

Doing that without tracking means writing the change detection yourself.

## Bulk operations — skip the tracker entirely

```csharp
// ❌ Loads 500,000 entities into memory to change one column
var orders = await _db.Orders.Where(o => o.Status == OrderStatus.Pending).ToListAsync(ct);
foreach (var order in orders) order.Status = OrderStatus.Expired;
await _db.SaveChangesAsync(ct);

// ✅ EF Core 7+: one UPDATE statement, nothing materialised
await _db.Orders
    .Where(o => o.Status == OrderStatus.Pending && o.CreatedAt < cutoff)
    .ExecuteUpdateAsync(s => s
        .SetProperty(o => o.Status, OrderStatus.Expired)
        .SetProperty(o => o.ExpiredAt, DateTime.UtcNow), ct);

await _db.Orders.Where(o => o.CreatedAt < archiveCutoff).ExecuteDeleteAsync(ct);
```

**Important caveat to state:** `ExecuteUpdateAsync`/`ExecuteDeleteAsync` bypass the change tracker, so they don't fire `SaveChanges` interceptors, don't update already-tracked entities in memory, and don't apply soft-delete query filters' inverse. They also execute immediately, outside any `SaveChanges` batch — so if you need them in a transaction with other work, open one explicitly.

## Related tuning knobs

```csharp
// For a bulk import loop, disabling AutoDetectChanges avoids an O(n²) scan
_db.ChangeTracker.AutoDetectChangesEnabled = false;
try
{
    foreach (var order in orders) _db.Orders.Add(order);
    _db.ChangeTracker.DetectChanges();       // once, at the end
    await _db.SaveChangesAsync(ct);
}
finally { _db.ChangeTracker.AutoDetectChangesEnabled = true; }

// Release tracked entities between batches
_db.ChangeTracker.Clear();
```

**Context pooling** removes the per-request context construction cost for high-throughput APIs:

```csharp
builder.Services.AddDbContextPool<AppDbContext>(
    options => options.UseSqlServer(connectionString), poolSize: 128);
```

The context is reset and returned to the pool rather than being rebuilt. The constraint: you can't hold per-context state, and it doesn't work if the context's constructor takes scoped dependencies.

> "Tracking is what makes the unit-of-work pattern work — load a graph, mutate it, one `SaveChanges`. But it's pure overhead for reads, so for any read path I project straight to a DTO in the query, which skips tracking *and* only selects the columns I need. For bulk changes I use `ExecuteUpdateAsync` rather than loading entities, while being aware it bypasses interceptors and doesn't update already-tracked instances."

@id ef-loading-n-plus-one
@level mid
@tags n-plus-one, eager-loading, lazy-loading, include
@source pdf:Q140, pdf:Q142, docx
@q Explain eager, lazy and explicit loading. What causes the N+1 query problem, and how do you fix it?
@short Eager loading uses Include to fetch related data in the same query; lazy loading fetches on first property access; explicit loading is an on-demand Load call. Lazy loading in a loop is the classic N+1 — one query for the parents plus one per parent. Fix it with a projection or Include.
@a
## The three strategies

```csharp
// EAGER — related data comes with the initial query
var orders = await _db.Orders
    .Include(o => o.Customer)
    .Include(o => o.Items)
        .ThenInclude(i => i.Product)
    .Where(o => o.Status == status)
    .ToListAsync(ct);

// LAZY — a proxy fetches on first access. Requires proxies + virtual navigations.
var order = await _db.Orders.FirstAsync(o => o.Id == id, ct);
var customerName = order.Customer.Name;      // ← a query fires HERE, invisibly

// EXPLICIT — you decide when, with no proxies
var order = await _db.Orders.FirstAsync(o => o.Id == id, ct);
await _db.Entry(order).Reference(o => o.Customer).LoadAsync(ct);
await _db.Entry(order).Collection(o => o.Items).Query()
    .Where(i => i.Quantity > 1)              // you can even filter the load
    .LoadAsync(ct);
```

## The N+1 problem

```csharp
// ❌ 1 query for orders + 1 per order for the customer = 101 round trips
var orders = await _db.Orders.Take(100).ToListAsync(ct);

foreach (var order in orders)
{
    // Each access is a separate SELECT with its own network round trip
    Console.WriteLine($"{order.Customer.Name}: {order.Total}");
}
```

Even at 2ms per query that's 200ms of pure latency, and it scales linearly with the result count. On a page showing 500 rows it's a timeout.

**What makes it dangerous is how easily it's introduced.** Nobody writes it deliberately — it appears when someone adds a field to a DTO mapper, or an AutoMapper profile touches a navigation property, or a Razor view renders `order.Customer.Name`.

## The fixes

```csharp
// ✅ Best: project in the query. One SQL statement, only the needed columns,
//    no tracking, and it is structurally impossible to trigger a lazy load.
var dtos = await _db.Orders
    .Where(o => o.Status == status)
    .Select(o => new OrderDto(
        o.Id,
        o.Customer.Name,                                  // becomes a JOIN
        o.Total,
        o.Items.Count,                                    // becomes a subquery
        o.Items.Sum(i => i.Quantity * i.UnitPrice)))
    .ToListAsync(ct);

// ✅ Include, when you genuinely need the entities (e.g. to modify them)
var orders = await _db.Orders
    .Include(o => o.Customer)
    .Where(o => o.Status == status)
    .ToListAsync(ct);
```

## Why too many Includes also hurts — cartesian explosion

```csharp
// ⚠️ One order with 10 items and 5 shipments produces 10 × 5 = 50 rows,
//    with the order's columns duplicated across all of them.
var orders = await _db.Orders
    .Include(o => o.Items)
    .Include(o => o.Shipments)
    .Include(o => o.Payments)
    .ToListAsync(ct);
```

Multiple collection `Include`s multiply. With three collections of 10 items each you get 1,000 rows to transfer and de-duplicate for one order. EF Core warns about this (`MultipleCollectionIncludeWarning`).

**`AsSplitQuery()` is the fix:**

```csharp
var orders = await _db.Orders
    .Include(o => o.Items)
    .Include(o => o.Shipments)
    .AsSplitQuery()          // one query per collection instead of one giant join
    .ToListAsync(ct);
```

```sql
-- Instead of one join producing 1,000 duplicated rows:
SELECT * FROM Orders WHERE ...;
SELECT * FROM OrderItems WHERE OrderId IN (...);
SELECT * FROM Shipments WHERE OrderId IN (...);
```

**The trade-off, which is the interesting part:** split queries transfer far less data but are **not executed in one transaction by default**, so the collections could be inconsistent if another transaction commits between them. For a read at `READ COMMITTED` that's usually acceptable; if it isn't, wrap it in an explicit transaction or use a single query.

Set it as the default and opt out where you need consistency:

```csharp
options.UseSqlServer(connectionString, sql => sql.UseQuerySplittingBehavior(QuerySplittingBehavior.SplitQuery));
```

## Why I'd disable lazy loading

Lazy loading is off by default in EF Core, and I'd leave it that way:

- **It hides N+1** — the query fires on a property access with no visible call.
- **It breaks after the context is disposed** — `ObjectDisposedException` when a DTO mapper or serialiser touches a navigation outside the request scope.
- **Serialising an entity can pull the whole database** — a JSON serialiser walking navigations triggers a cascade of lazy loads, potentially in a circular reference.
- **It requires `virtual` navigations and proxies**, polluting your domain model.

If you do enable it:

```csharp
builder.Services.AddDbContext<AppDbContext>(options => options
    .UseLazyLoadingProxies()          // requires Microsoft.EntityFrameworkCore.Proxies
    .UseSqlServer(connectionString));
```

## Detecting N+1 before production

```csharp
// 1. Make the risky patterns throw in development and test
builder.Services.AddDbContext<AppDbContext>(options => options
    .UseSqlServer(connectionString)
    .ConfigureWarnings(w => w
        .Throw(RelationalEventId.MultipleCollectionIncludeWarning)
        .Throw(CoreEventId.LazyLoadOnDisposedContextWarning))
    .EnableSensitiveDataLogging(builder.Environment.IsDevelopment())
    .LogTo(Console.WriteLine, LogLevel.Information));
```

```csharp
// 2. Assert on query count in integration tests — this catches regressions
//    that code review misses.
[Fact]
public async Task Search_executes_a_single_query()
{
    var counter = new QueryCountInterceptor();
    await using var db = CreateContext(counter);

    await _service.SearchOrdersAsync(new OrderQuery(), default);

    Assert.Equal(1, counter.Count);
}
```

```kql
// 3. Detect it in production telemetry
dependencies
| where timestamp > ago(1h) and type == "SQL"
| summarize sqlCalls = count() by operation_Id, operation_Name
| summarize p95Calls = percentile(sqlCalls, 95), maxCalls = max(sqlCalls) by operation_Name
| where p95Calls > 15
| order by p95Calls desc
```

## Filtered includes and other EF Core niceties

```csharp
// Filter and order inside an Include (EF Core 5+)
var orders = await _db.Orders
    .Include(o => o.Items.Where(i => !i.IsCancelled).OrderBy(i => i.LineNumber))
    .ToListAsync(ct);

// Load only what a screen needs, without entities at all
var summary = await _db.Orders
    .Where(o => o.CustomerId == customerId)
    .GroupBy(o => o.Status)
    .Select(g => new { Status = g.Key, Count = g.Count(), Total = g.Sum(o => o.Total) })
    .ToListAsync(ct);
```

> "The rule I apply: for read paths, project to a DTO in the query — that fixes N+1, avoids tracking, and only selects the columns needed, all at once. `Include` is for when I need the entities themselves to modify them, and once there's more than one collection I add `AsSplitQuery` to avoid the cartesian explosion, accepting that the collections aren't read in one transaction unless I wrap them. I'd keep lazy loading off, because its whole failure mode is being invisible at the call site."

@id ef-dbcontext-dbset
@level mid
@tags dbcontext, dbset, fundamentals
@source pdf:Q139, docx
@q What is the difference between DbContext and DbSet? What is Entity Framework Core and why do we use it?

@id ef-migrations
@level mid
@tags migrations, schema, tooling
@source pdf, docx
@q What are migrations in EF Core, and how do you use them? Explain Code-First, Database-First and Model-First approaches.

@id ef-context-pooling
@level senior
@tags context-pooling, performance, throughput
@source pdf:Q143
@q Explain context pooling and how it helps high-throughput applications.

@id ef-batch-operations
@level senior
@tags bulk-operations, executeupdate, performance
@source pdf:Q145
@q How do you handle batch update and delete operations in EF Core without loading entities?

@id ef-transactions
@level mid
@tags transactions, savechanges, unit-of-work
@source docx
@q How do you handle transactions in EF Core? What happens internally when you call SaveChanges()?

@id ef-dapper-vs-efcore
@level senior
@tags dapper, micro-orm, trade-offs
@source pdf, docx
@q When would you choose Dapper over EF Core, or use raw SQL instead?

@id ef-repository-pattern
@level senior
@tags repository, unit-of-work, abstraction
@source pdf, docx
@q Is the Repository and Unit of Work pattern with EF Core a necessary abstraction or unnecessary boilerplate?

@id ef-optimise-large-db
@level senior
@tags performance, optimisation, compiled-queries
@source docx, pdf
@q How do you optimise EF Core queries for a large database? Discuss projections, indexes, compiled queries and connection management.

@id ef-linq-joins
@level mid
@tags linq, joins, group-join
@source docx
@q How do joins work in LINQ — inner, left and group joins? When is SelectMany useful?

@id ef-linq-optimisation
@level senior
@tags linq, performance
@source docx
@q How can you optimise LINQ queries for performance?

@id ef-global-query-filters
@level senior
@tags query-filters, multi-tenancy, soft-delete
@source extra
@q How do global query filters work, and how would you use them for soft deletes and multi-tenancy?

@id ef-interceptors
@level senior
@tags interceptors, auditing, savechanges
@source extra
@q How do you use EF Core interceptors and SaveChanges overrides for auditing and domain events?
