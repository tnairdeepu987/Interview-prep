@id scn-api-slow
@level senior
@tags performance, troubleshooting, production
@source docx:Q1, docx, pdf
@q Your ASP.NET Core Web API response time has increased from 200ms to 3 seconds in production. How would you systematically troubleshoot it?
@short Don't guess — measure. Confirm the symptom and its scope, then use distributed tracing to find which layer owns the added latency: the database, an outbound dependency, GC/CPU, or infrastructure. Fix the bottleneck you measured, then re-measure.
@a
The interviewer is testing **method**, not whether you know that indexes exist. Lead with the method.

## Step 1 — Characterise before investigating

| Question | Why it matters |
|---|---|
| **All endpoints or specific ones?** | One endpoint → a query or a dependency. All → infrastructure, GC, or a shared resource |
| **When did it start?** | Correlate with a deployment, a config change, a data-volume threshold, or a dependency's incident |
| **Which percentile?** | p50 up → systemic. p99 only up → contention, GC pauses, or a cold cache |
| **All instances or one?** | One → that instance is unhealthy. All → shared cause |
| **All tenants/regions?** | One tenant → data volume or a specific query plan for that tenant's parameters |
| **Correlated with load?** | Yes → capacity/contention. No → an absolute change, e.g. a missing index |

```kql
requests
| where timestamp > ago(24h)
| summarize p50 = percentile(duration, 50), p95 = percentile(duration, 95),
            p99 = percentile(duration, 99), count()
          by bin(timestamp, 15m), operation_Name
| render timechart
```

**The single most valuable question is "what changed?"** A 15× regression is rarely spontaneous — it's a deployment, a data migration, a dependency upgrade, or a table that just crossed a size threshold where a scan stopped fitting in memory.

## Step 2 — Locate the latency with distributed tracing

```kql
// Where is the time actually spent? Total impact, not per-call.
dependencies
| where timestamp > ago(2h)
| summarize calls = count(), avgMs = avg(duration), p95 = percentile(duration, 95),
            totalSec = sum(duration) / 1000.0
          by type, target, name
| order by totalSec desc
```

Then pull a complete slow trace:

```kql
let slowOp = toscalar(
    requests
    | where timestamp > ago(1h) and duration > 3000
    | top 1 by duration desc
    | project operation_Id);
union
    (requests     | where operation_Id == slowOp | project timestamp, kind="request",    name, duration),
    (dependencies | where operation_Id == slowOp | project timestamp, kind="dependency", name, duration, target, type),
    (traces       | where operation_Id == slowOp | project timestamp, kind="trace",      message)
| order by timestamp asc
```

This immediately tells you the shape of the problem: **one slow call** (a query or an API), or **many fast calls** (N+1), or **a gap with no dependency activity** (CPU, GC, lock contention, or thread pool starvation).

## Step 3 — The causes, in rough order of how often I've found them

### N+1 queries — the most common by far

```kql
dependencies
| where timestamp > ago(1h) and type == "SQL"
| summarize sqlCalls = count(), sqlMs = sum(duration) by operation_Id, operation_Name
| summarize avgCalls = avg(sqlCalls), maxCalls = max(sqlCalls), p95Calls = percentile(sqlCalls, 95)
          by operation_Name
| where p95Calls > 15
| order by p95Calls desc
```

```csharp
// ❌ 1 query for orders + 1 per order for the customer = 101 round trips
var orders = await _db.Orders.Where(o => o.Status == status).ToListAsync(ct);
foreach (var order in orders)
    dtos.Add(new OrderDto(order.Id, order.Customer.Name, order.Total)); // lazy load per row

// ✅ One query, projected server-side
var dtos = await _db.Orders
    .Where(o => o.Status == status)
    .Select(o => new OrderDto(o.Id, o.Customer.Name, o.Total))
    .AsNoTracking()
    .ToListAsync(ct);
```

Often introduced by a "harmless" change — someone added a field to a DTO mapper that touches a navigation property.

### A slow query / missing index

Get the actual plan, don't speculate:

```sql
SET STATISTICS IO, TIME ON;
-- Ctrl+M in SSMS for the ACTUAL plan
```

Look for scans on large tables, estimated-vs-actual row divergence, key lookups, and implicit conversions. **The EF Core–specific trap:** EF sends `NVARCHAR` parameters by default; against a `VARCHAR` column that forces a conversion on the *column*, killing the index seek:

```csharp
// Fix at the model level
modelBuilder.Entity<Customer>().Property(c => c.Email)
    .HasColumnType("varchar(256)")
    .IsUnicode(false);
```

Also check **parameter sniffing** — a procedure fast for most inputs and pathological for one, because the cached plan was compiled for an unrepresentative parameter.

### A slow or newly-degraded external dependency

```kql
dependencies
| where timestamp > ago(24h) and type == "Http"
| summarize p95 = percentile(duration, 95), failures = countif(success == false)
          by bin(timestamp, 30m), target
| render timechart
```

If a third party got slower and you have **no timeout**, their latency becomes your latency — and their outage becomes yours. The fix is timeouts, retries with jitter, and a circuit breaker:

```csharp
builder.Services.AddHttpClient<IRatesClient, RatesClient>(client =>
    {
        client.Timeout = TimeSpan.FromSeconds(5);   // never leave this at the 100s default
    })
    .AddStandardResilienceHandler();
```

### Thread pool starvation

**Signature: high request queue length and high thread count with LOW CPU.** The app is doing nothing; every thread is blocked.

```csharp
// ❌ Each of these parks a pool thread doing nothing
var result = _service.GetAsync().Result;
_service.SaveAsync().Wait();
var data = _service.LoadAsync().GetAwaiter().GetResult();
var items = _db.Orders.ToList();        // sync EF on a hot path
```

One `.Result` on a hot path can take down an entire service under load. This is the cause that looks most mysterious and is most often the answer when latency degrades non-linearly with traffic.

### GC pressure

```kql
performanceCounters
| where timestamp > ago(3h) and name in ("% Time in GC", "Gen 2 Collections", "Private Bytes")
| summarize avg(value) by bin(timestamp, 5m), name
| render timechart
```

`% Time in GC` above ~10% is a problem. Usual causes: large object allocations (>85KB goes to the LOH), materialising huge result sets, string concatenation in loops, and `ToList()` on queries that should stream.

### Caching that stopped working

A cache with a low hit rate is worse than no cache — you pay the lookup *and* the miss. Check the hit ratio; a config change, a key-format change, or a Redis eviction policy change can silently drop it to near zero.

## Step 4 — Fix, then verify

Fix **the bottleneck you measured**, one change at a time, and re-measure. Two changes at once means you don't know which worked.

Then prevent recurrence:

```csharp
// Fail the build/test when a query pattern regresses
builder.Services.AddDbContext<AppDbContext>(options => options
    .UseSqlServer(connectionString)
    // Make N+1 and other risky patterns loud in dev and test
    .ConfigureWarnings(w => w.Throw(RelationalEventId.MultipleCollectionIncludeWarning)));
```

Add SLO-based alerting so you find out next time before your users do:

```kql
requests
| where timestamp > ago(10m)
| summarize p95 = percentile(duration, 95) by operation_Name
| where p95 > 1000
```

## The answer to give

> "First I'd establish scope and timing — is it every endpoint or one, which percentile moved, and what changed around that time. A 15× regression almost always has a trigger: a deployment, a data migration, or a dependency degrading.
>
> Then I use distributed tracing to find which layer owns the added 2.8 seconds. That immediately distinguishes one slow query from an N+1 pattern from a gap with no dependency activity, which points at CPU, GC or thread pool starvation.
>
> In my experience the most common findings are an N+1 introduced by an innocuous mapping change, a missing index or an implicit conversion defeating one, and sync-over-async causing thread pool starvation — that last one has the distinctive signature of high queue length with low CPU. I'd fix the measured bottleneck, re-measure, and then add an SLO alert on p95 so the next regression is caught by monitoring rather than by a user."

@id scn-duplicate-payment
@level senior
@tags idempotency, payments, concurrency
@source docx:Q3, docx:Q17, pdf:Q102
@q A user clicks Pay twice, or a client retries a payment request. How do you prevent duplicate processing?
@short Defence in depth, but the guarantee must be in the database: a client-supplied idempotency key with a unique constraint, checked and inserted in the same transaction as the payment. UI disabling and cache checks reduce frequency; only the unique index actually prevents it.
@a
Layer the defences, and be explicit about which layer is a *guarantee* versus a *mitigation*.

## Layer 1 (mitigation) — the client

```typescript
// Disable the button and generate ONE key per logical attempt
async function submitPayment(order: Order) {
  if (this.submitting) return;
  this.submitting = true;

  // Generated once, reused across retries of THIS attempt.
  // Generating it per HTTP call defeats the whole mechanism.
  const idempotencyKey = this.idempotencyKey ??= crypto.randomUUID();

  try {
    return await this.http.post('/api/payments', order, {
      headers: { 'Idempotency-Key': idempotencyKey }
    });
  } finally {
    this.submitting = false;
  }
}
```

This handles the impatient double-click and nothing else. A network retry, a load-balancer replay, or a user on a flaky mobile connection all bypass it.

## Layer 2 (the guarantee) — a unique constraint in the database

```sql
CREATE TABLE Payments (
    PaymentId       UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWSEQUENTIALID(),
    IdempotencyKey  NVARCHAR(64)     NOT NULL,
    OrderId         UNIQUEIDENTIFIER NOT NULL,
    CustomerId      UNIQUEIDENTIFIER NOT NULL,
    Amount          DECIMAL(18,2)    NOT NULL,
    Status          VARCHAR(20)      NOT NULL,
    ProviderRef     NVARCHAR(100)    NULL,
    RequestHash     VARBINARY(32)    NOT NULL,
    CreatedAt       DATETIME2        NOT NULL,
    CONSTRAINT UQ_Payments_IdempotencyKey UNIQUE (IdempotencyKey)
);
```

**This is the only component that can arbitrate atomically.** Two concurrent requests, on two instances, with the same key: the database lets exactly one insert succeed.

```csharp
public async Task<Result<PaymentDto>> ProcessAsync(
    PaymentRequest request, string idempotencyKey, CancellationToken ct)
{
    // Guard against key reuse with a DIFFERENT payload — that's a client bug
    // or an attack, and silently returning the old response would be wrong.
    var requestHash = SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(request));

    var existing = await _db.Payments
        .AsNoTracking()
        .FirstOrDefaultAsync(p => p.IdempotencyKey == idempotencyKey, ct);

    if (existing is not null)
    {
        if (!existing.RequestHash.SequenceEqual(requestHash))
            return Result.Conflict("This Idempotency-Key was used with a different request.");

        // Replay the original outcome. Same key + same payload = same answer.
        return Result.Ok(existing.ToDto());
    }

    var payment = new Payment
    {
        IdempotencyKey = idempotencyKey,
        OrderId = request.OrderId,
        CustomerId = request.CustomerId,
        Amount = request.Amount,
        RequestHash = requestHash,
        Status = PaymentStatus.Pending,      // claim the key BEFORE calling the provider
        CreatedAt = DateTime.UtcNow,
    };

    try
    {
        _db.Payments.Add(payment);
        await _db.SaveChangesAsync(ct);      // ← the race is resolved HERE
    }
    catch (DbUpdateException ex) when (IsUniqueViolation(ex))
    {
        // We lost the race. Return the winner's result.
        var winner = await _db.Payments
            .AsNoTracking()
            .FirstAsync(p => p.IdempotencyKey == idempotencyKey, ct);

        _logger.LogInformation(
            "Concurrent duplicate for key {Key}; returning existing payment {PaymentId}.",
            idempotencyKey, winner.PaymentId);

        return Result.Ok(winner.ToDto());
    }

    // The key is now claimed and committed. Safe to call the provider.
    return await ChargeAndFinaliseAsync(payment, request, ct);
}

private static bool IsUniqueViolation(DbUpdateException ex) =>
    ex.InnerException is SqlException { Number: 2601 or 2627 }          // SQL Server
    || ex.InnerException is PostgresException { SqlState: "23505" };    // PostgreSQL
```

**The ordering matters and is the subtle part:** insert the `Pending` row and commit **before** calling the payment provider. If you call the provider first and then insert, a crash in between leaves money taken with no record — the worst possible outcome.

## Layer 3 — idempotency at the payment provider too

```csharp
private async Task<Result<PaymentDto>> ChargeAndFinaliseAsync(
    Payment payment, PaymentRequest request, CancellationToken ct)
{
    try
    {
        // Pass OUR key through. Stripe, Adyen and others honour it, so even
        // if our retry logic misbehaves, the provider won't double-charge.
        var result = await _gateway.ChargeAsync(new ChargeRequest
        {
            Amount = payment.Amount,
            Currency = request.Currency,
            Source = request.PaymentToken,
            IdempotencyKey = payment.IdempotencyKey,
        }, ct);

        payment.Status = result.Succeeded ? PaymentStatus.Succeeded : PaymentStatus.Failed;
        payment.ProviderRef = result.Reference;
        await _db.SaveChangesAsync(ct);

        return result.Succeeded ? Result.Ok(payment.ToDto()) : Result.Failed(result.Error);
    }
    catch (Exception ex)
    {
        // Unknown outcome — the provider may or may not have charged.
        // Do NOT mark Failed. Mark it for reconciliation.
        payment.Status = PaymentStatus.Unknown;
        await _db.SaveChangesAsync(ct);

        _logger.LogError(ex, "Payment {PaymentId} outcome unknown — queued for reconciliation.",
            payment.PaymentId);

        await _reconciliation.EnqueueAsync(payment.PaymentId, ct);
        return Result.Accepted(payment.ToDto());     // 202, not 500
    }
}
```

**The `Unknown` state is the mark of someone who has actually built payments.** A timeout does not mean failure — the charge may have gone through and the response was lost. Marking it `Failed` and letting the user retry is how you double-charge. You need a reconciliation job that queries the provider for the true status of `Unknown` payments.

## The API surface

```csharp
[HttpPost]
[ProducesResponseType<PaymentDto>(StatusCodes.Status201Created)]
[ProducesResponseType<PaymentDto>(StatusCodes.Status200OK)]      // replay
[ProducesResponseType(StatusCodes.Status409Conflict)]
public async Task<IActionResult> Create(
    PaymentRequest request,
    [FromHeader(Name = "Idempotency-Key")] string? idempotencyKey,
    CancellationToken ct)
{
    if (string.IsNullOrWhiteSpace(idempotencyKey) || idempotencyKey.Length > 64)
        return BadRequest(new ProblemDetails
        {
            Title = "A valid Idempotency-Key header is required for this endpoint.",
        });

    var result = await _payments.ProcessAsync(request, idempotencyKey, ct);

    return result.Status switch
    {
        ResultStatus.Created  => CreatedAtAction(nameof(GetById), new { id = result.Value!.Id }, result.Value),
        ResultStatus.Ok       => Ok(result.Value),          // idempotent replay
        ResultStatus.Accepted => Accepted(result.Value),    // outcome pending reconciliation
        ResultStatus.Conflict => Conflict(new ProblemDetails { Title = result.Error }),
        _                     => BadRequest(new ProblemDetails { Title = result.Error }),
    };
}
```

**Requiring the header rather than defaulting it** is the right call for a payments endpoint — a missing key should be a client error, not silently unprotected.

## Why the obvious approaches fail

| Approach | Why it's insufficient |
|---|---|
| **Disable the button** | Doesn't survive a refresh, network retry, or a non-browser client |
| **Check "does a payment exist?" then insert** | TOCTOU race — both requests check, both find nothing, both insert |
| **Distributed lock in Redis** | Better, but Redis failure/expiry loses the guarantee; adds a dependency on the critical path |
| **Cache the response by key** | Two concurrent requests can both miss the cache |
| **Rely on the provider only** | Your own database still records two payments |
| **A database transaction alone** | A transaction gives atomicity, not uniqueness. You still need the constraint |

## Operational details worth mentioning

- **Retention.** Keep keys for at least as long as any client might retry — 24 hours minimum, often 7–30 days for payments. Prune with a background job.
- **Scope the key.** Unique per API key/tenant, not globally, or one customer's key can collide with another's.
- **Return the same status code on replay** as clients expect. Some designs return `200` on replay and `201` on first creation; be consistent and document it.
- **Log every replay.** A spike in replays is a signal — a client with broken retry logic, or an attack.

> "The one-sentence version: the client-supplied idempotency key with a unique constraint is the guarantee, and everything else is a mitigation. The two details I'd emphasise are committing the `Pending` row *before* calling the provider — so a crash never leaves an untracked charge — and having an `Unknown` state with a reconciliation job, because a gateway timeout genuinely doesn't tell you whether money moved."

@id scn-resilient-external-api
@level senior
@tags resilience, polly, circuit-breaker, timeouts
@source docx:Q2, docx:Q9
@q Your application calls an external API that sometimes fails or responds slowly. How would you make the integration resilient?
@short Timeouts first, then retries with exponential backoff and jitter for transient faults only, a circuit breaker to stop hammering a dead dependency, a fallback for graceful degradation, and bulkhead isolation so one slow dependency can't consume all your threads.
@a
## Start with the failure modes

| Failure | Right response |
|---|---|
| Transient network blip / 503 | **Retry** with backoff |
| Slow response | **Timeout** — then decide |
| Sustained outage | **Circuit breaker** — fail fast, stop wasting resources |
| Rate limited (429) | Respect `Retry-After`; back off hard |
| Bad request (4xx) | **Do not retry** — it will fail identically |
| Partial degradation | **Fallback** to cached/default data |
| Slow dependency exhausting your threads | **Bulkhead** isolation |

**Timeouts are the most important and most often missing.** `HttpClient`'s default timeout is 100 seconds. Without changing it, a hanging dependency holds your request threads for over a minute each, and you fall over long before they do.

## The modern implementation — `Microsoft.Extensions.Http.Resilience`

```csharp
builder.Services.AddHttpClient<IRatesClient, RatesClient>(client =>
    {
        client.BaseAddress = new Uri(builder.Configuration["Rates:BaseUrl"]!);
        client.Timeout = TimeSpan.FromSeconds(30);   // outer ceiling for all attempts
    })
    .AddResilienceHandler("rates", (pipeline, context) =>
    {
        // ORDER MATTERS: outermost first.
        // Total timeout → retry → circuit breaker → per-attempt timeout
        pipeline
            .AddTimeout(new HttpTimeoutStrategyOptions
            {
                Timeout = TimeSpan.FromSeconds(20),      // across all retries
            })
            .AddRetry(new HttpRetryStrategyOptions
            {
                MaxRetryAttempts = 3,
                BackoffType = DelayBackoffType.Exponential,
                UseJitter = true,                        // prevents synchronised retry storms
                Delay = TimeSpan.FromMilliseconds(500),
                ShouldHandle = args => ValueTask.FromResult(
                    args.Outcome switch
                    {
                        // Retry transient faults only
                        { Result: { StatusCode: HttpStatusCode.RequestTimeout } } => true,
                        { Result: { StatusCode: HttpStatusCode.TooManyRequests } } => true,
                        { Result.StatusCode: >= HttpStatusCode.InternalServerError } => true,
                        { Exception: HttpRequestException } => true,
                        { Exception: TimeoutRejectedException } => true,
                        // NEVER retry 400/401/403/404/422 — deterministic failures
                        _ => false,
                    }),
                OnRetry = args =>
                {
                    _logger.LogWarning(
                        "Retry {Attempt} for {Url} after {Delay}ms — {Reason}",
                        args.AttemptNumber, args.Outcome.Result?.RequestMessage?.RequestUri,
                        args.RetryDelay.TotalMilliseconds,
                        args.Outcome.Exception?.Message ?? args.Outcome.Result?.StatusCode.ToString());
                    return default;
                },
            })
            .AddCircuitBreaker(new HttpCircuitBreakerStrategyOptions
            {
                FailureRatio = 0.5,                       // 50% of requests failing
                MinimumThroughput = 10,                   // ...over at least 10 requests
                SamplingDuration = TimeSpan.FromSeconds(30),
                BreakDuration = TimeSpan.FromSeconds(15),
                OnOpened = args =>
                {
                    _logger.LogError("Circuit OPENED for rates API for {Duration}s",
                        args.BreakDuration.TotalSeconds);
                    return default;
                },
                OnClosed = args =>
                {
                    _logger.LogInformation("Circuit CLOSED for rates API — recovered");
                    return default;
                },
            })
            .AddTimeout(TimeSpan.FromSeconds(5));         // per individual attempt
    });
```

Or, when the defaults are fine — which they usually are:

```csharp
builder.Services.AddHttpClient<IRatesClient, RatesClient>()
    .AddStandardResilienceHandler();   // sensible retry + breaker + timeout + rate limiter
```

**Ordering is the detail interviewers probe.** A per-attempt timeout must sit *inside* the retry (so each attempt gets its own budget), and the total timeout must sit *outside* it (so three retries can't take 60 seconds). Getting this inverted is a common bug.

## Why jitter matters

Without jitter, every client that failed at the same moment retries at the same moment — a synchronised thundering herd that keeps a recovering service down. `UseJitter = true` randomises the delay and is close to free.

## Circuit breaker — the concept to explain clearly

```
CLOSED  ──failure ratio exceeded──▶  OPEN  ──break duration elapsed──▶  HALF-OPEN
   ▲                                                                        │
   └──────────── trial request succeeds ────────────────────────────────────┘
                          (fails → back to OPEN)
```

- **Closed** — normal operation, failures counted.
- **Open** — requests **fail immediately** without a network call.
- **Half-open** — one trial request; success closes the circuit, failure re-opens it.

**Why failing fast is better than trying:** when a dependency is down, every request that waits for a 5-second timeout holds a thread and a connection. At 200 req/s that's 1,000 threads parked on a service you already know is broken — and now *your* service is down too. The circuit breaker converts a slow cascading failure into a fast, contained one.

## Fallback — graceful degradation

```csharp
public sealed class RatesService : IRatesService
{
    private readonly IRatesClient _client;
    private readonly HybridCache _cache;
    private readonly ILogger<RatesService> _logger;

    public async Task<ExchangeRate> GetRateAsync(string currency, CancellationToken ct)
    {
        try
        {
            var rate = await _client.GetRateAsync(currency, ct);

            // Keep a long-lived copy specifically to serve as a fallback
            await _cache.SetAsync($"rate-fallback:{currency}", rate,
                new HybridCacheEntryOptions { Expiration = TimeSpan.FromHours(24) }, ct: ct);

            return rate;
        }
        catch (Exception ex) when (ex is BrokenCircuitException or HttpRequestException or TimeoutRejectedException)
        {
            var stale = await _cache.GetOrDefaultAsync<ExchangeRate>($"rate-fallback:{currency}", ct);

            if (stale is not null)
            {
                _logger.LogWarning(ex,
                    "Rates API unavailable — serving rate from {AsOf} (stale by {Age}).",
                    stale.AsOf, DateTime.UtcNow - stale.AsOf);

                // Tell the caller the data is degraded rather than pretending it's fresh
                return stale with { IsStale = true };
            }

            throw;   // no fallback available — fail honestly
        }
    }
}
```

**The business question matters more than the code:** is a stale exchange rate acceptable? For displaying an approximate price, yes. For settling a trade, absolutely not — you must fail. Saying "this is a product decision, and here's how I'd ask it" is the senior move.

## Bulkhead isolation

```csharp
.AddConcurrencyLimiter(new ConcurrencyLimiterOptions
{
    PermitLimit = 20,      // at most 20 concurrent calls to THIS dependency
    QueueLimit = 10,
})
```

Without this, one slow dependency can consume every available thread and take down endpoints that don't even use it. The bulkhead caps the damage: calls to the slow dependency queue and then fail, while the rest of your API keeps serving.

## Beyond retries — the architectural answer

The strongest version of this answer questions the synchronous call:

> "Retries and circuit breakers make a synchronous dependency less fragile, but they can't make it *not* a dependency. If the external call isn't needed to produce the response, I'd take it off the request path entirely: accept the request, persist an outbox record, return `202`, and have a background worker do the call with retries. Then the external API being down delays fulfilment instead of failing the user's request."

```csharp
// Transactional outbox: the business write and the intent to call out commit together
await using var transaction = await _db.Database.BeginTransactionAsync(ct);

_db.Orders.Add(order);
_db.OutboxMessages.Add(new OutboxMessage
{
    Type = nameof(NotifyFulfilmentPartner),
    Payload = JsonSerializer.Serialize(new { order.Id, order.Total }),
    OccurredAt = DateTime.UtcNow,
});

await _db.SaveChangesAsync(ct);
await transaction.CommitAsync(ct);
// A worker drains the outbox with retries. No lost messages, no dual-write problem.
```

## Observability — non-negotiable

```csharp
// Emit metrics so you can see the breaker state and retry rate on a dashboard
OnOpened = args =>
{
    _circuitBreakerOpenings.Add(1, new KeyValuePair<string, object?>("dependency", "rates-api"));
    return default;
}
```

Alert on **circuit-breaker openings** and **retry rate**, not just error rate. A high retry rate that's still succeeding means a dependency is degrading — that's your early warning before it becomes an incident.

## The checklist

| Control | Purpose |
|---|---|
| **Timeout** (per-attempt + total) | Bound the damage. **Never skip this** |
| **Retry** with exponential backoff + jitter | Survive transient faults without a herd |
| **Retry only transient faults** | Don't retry 4xx |
| **Circuit breaker** | Fail fast when it's genuinely down |
| **Fallback** | Degrade gracefully where the business allows |
| **Bulkhead / concurrency limit** | Contain the blast radius |
| **Idempotency keys on writes** | Make retries safe |
| **Outbox + async** | Remove the dependency from the request path |
| **Metrics on breaker state and retries** | Early warning |

@id scn-background-work
@level senior
@tags background-jobs, backgroundservice, queues
@source docx:Q4
@q A task takes several minutes to complete and should not block the API response. How would you design it in .NET?
@short Accept the request, persist the job, return 202 Accepted with a status URL, and process it out of band. Use a durable queue plus a worker for anything that matters — an in-process BackgroundService with a channel loses work when the instance recycles.
@a
## The API contract — async request/reply

```csharp
[HttpPost("reports")]
[ProducesResponseType<JobAccepted>(StatusCodes.Status202Accepted)]
public async Task<IActionResult> RequestReport(ReportRequest request, CancellationToken ct)
{
    var job = new ReportJob
    {
        JobId = Guid.CreateVersion7(),         // time-ordered, index-friendly
        Status = JobStatus.Queued,
        RequestedBy = User.GetUserId(),
        Parameters = JsonSerializer.Serialize(request),
        CreatedAt = DateTime.UtcNow,
    };

    // Persist FIRST so the job survives even if enqueueing fails
    _db.ReportJobs.Add(job);
    await _db.SaveChangesAsync(ct);

    await _queue.EnqueueAsync(new GenerateReportMessage(job.JobId), ct);

    // 202 + a Location the client can poll
    return Accepted(
        Url.Action(nameof(GetJobStatus), new { id = job.JobId }),
        new JobAccepted(job.JobId, JobStatus.Queued,
            StatusUrl: Url.Action(nameof(GetJobStatus), new { id = job.JobId })!));
}

[HttpGet("reports/{id:guid}")]
public async Task<IActionResult> GetJobStatus(Guid id, CancellationToken ct)
{
    var job = await _db.ReportJobs.AsNoTracking()
        .FirstOrDefaultAsync(j => j.JobId == id, ct);

    if (job is null) return NotFound();
    if (job.RequestedBy != User.GetUserId()) return NotFound();   // don't leak existence

    return job.Status switch
    {
        JobStatus.Completed => Ok(new JobResult(job.JobId, job.Status, job.ResultUrl)),
        JobStatus.Failed    => Ok(new JobResult(job.JobId, job.Status, Error: job.Error)),
        // 200 with a progress body; the client keeps polling
        _ => Ok(new JobProgress(job.JobId, job.Status, job.PercentComplete)),
    };
}
```

The client then either **polls** the status URL, or you **push** completion via SignalR or a webhook — better UX, no polling load.

## Option A — durable queue + worker (what I'd default to)

```csharp
public sealed class ReportWorker : BackgroundService
{
    private readonly ServiceBusClient _serviceBus;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<ReportWorker> _logger;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var processor = _serviceBus.CreateProcessor("report-jobs", new ServiceBusProcessorOptions
        {
            MaxConcurrentCalls = 4,
            AutoCompleteMessages = false,
            MaxAutoLockRenewalDuration = TimeSpan.FromMinutes(30),  // long-running work
        });

        processor.ProcessMessageAsync += async args =>
        {
            var message = args.Message.Body.ToObjectFromJson<GenerateReportMessage>();

            // BackgroundService is a SINGLETON — you must create a scope
            // to resolve scoped services like DbContext.
            await using var scope = _scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var generator = scope.ServiceProvider.GetRequiredService<IReportGenerator>();

            var job = await db.ReportJobs.FirstOrDefaultAsync(
                j => j.JobId == message.JobId, args.CancellationToken);

            if (job is null || job.Status == JobStatus.Completed)
            {
                await args.CompleteMessageAsync(args.Message);   // idempotent: already done
                return;
            }

            try
            {
                job.Status = JobStatus.Running;
                job.StartedAt = DateTime.UtcNow;
                await db.SaveChangesAsync(args.CancellationToken);

                var url = await generator.GenerateAsync(
                    job,
                    // Report progress so the status endpoint is useful
                    progress: async pct =>
                    {
                        job.PercentComplete = pct;
                        await db.SaveChangesAsync(args.CancellationToken);
                    },
                    args.CancellationToken);

                job.Status = JobStatus.Completed;
                job.ResultUrl = url;
                job.CompletedAt = DateTime.UtcNow;
                await db.SaveChangesAsync(args.CancellationToken);

                await args.CompleteMessageAsync(args.Message);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                // Shutting down: abandon so another instance picks it up.
                job.Status = JobStatus.Queued;
                await db.SaveChangesAsync(CancellationToken.None);
                await args.AbandonMessageAsync(args.Message);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Report job {JobId} failed", message.JobId);

                if (args.Message.DeliveryCount >= 3)
                {
                    job.Status = JobStatus.Failed;
                    job.Error = ex.Message;
                    await db.SaveChangesAsync(CancellationToken.None);
                    await args.DeadLetterMessageAsync(args.Message, "ProcessingFailed", ex.Message);
                }
                else
                {
                    await args.AbandonMessageAsync(args.Message);   // retry
                }
            }
        };

        processor.ProcessErrorAsync += args =>
        {
            _logger.LogError(args.Exception, "Service Bus error in {Source}", args.ErrorSource);
            return Task.CompletedTask;
        };

        await processor.StartProcessingAsync(stoppingToken);
        await Task.Delay(Timeout.Infinite, stoppingToken);
        await processor.StopProcessingAsync(CancellationToken.None);
    }
}
```

**Why durable:** the work survives instance recycling, deployments and crashes; it scales independently of the API; and retries plus dead-lettering are handled by the broker.

## Option B — in-process channel (only for genuinely disposable work)

```csharp
public sealed class BackgroundTaskQueue
{
    private readonly Channel<Func<IServiceProvider, CancellationToken, ValueTask>> _channel =
        Channel.CreateBounded<Func<IServiceProvider, CancellationToken, ValueTask>>(
            new BoundedChannelOptions(100) { FullMode = BoundedChannelFullMode.Wait });

    public ValueTask EnqueueAsync(
        Func<IServiceProvider, CancellationToken, ValueTask> work, CancellationToken ct = default)
        => _channel.Writer.WriteAsync(work, ct);

    public IAsyncEnumerable<Func<IServiceProvider, CancellationToken, ValueTask>> ReadAllAsync(
        CancellationToken ct) => _channel.Reader.ReadAllAsync(ct);
}

public sealed class QueuedHostedService(
    BackgroundTaskQueue queue, IServiceScopeFactory scopeFactory, ILogger<QueuedHostedService> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var work in queue.ReadAllAsync(stoppingToken))
        {
            await using var scope = scopeFactory.CreateAsyncScope();
            try { await work(scope.ServiceProvider, stoppingToken); }
            catch (Exception ex) { logger.LogError(ex, "Background work item failed"); }
            // Note: one unhandled exception must not kill the loop
        }
    }
}
```

**Be explicit about the limitation:** in-flight and queued work is **lost** when the process stops. Deployments happen weekly; scale-in happens hourly. So this is fine for a fire-and-forget cache warm or an audit write you can afford to lose, and wrong for anything a user is waiting on.

The bounded channel matters too — an unbounded one is a memory leak waiting for a traffic spike.

## Option C — Hangfire (persistent jobs with a dashboard)

```csharp
builder.Services.AddHangfire(config => config
    .UseSqlServerStorage(builder.Configuration.GetConnectionString("Hangfire")));
builder.Services.AddHangfireServer(options => options.WorkerCount = 4);

// Fire and forget
var jobId = BackgroundJob.Enqueue<IReportGenerator>(g => g.GenerateAsync(request, CancellationToken.None));

// Delayed
BackgroundJob.Schedule<IEmailSender>(s => s.SendReminderAsync(orderId), TimeSpan.FromDays(3));

// Recurring
RecurringJob.AddOrUpdate<IReconciliationService>(
    "nightly-reconciliation", s => s.RunAsync(CancellationToken.None), Cron.Daily(2));

// Continuation
BackgroundJob.ContinueJobWith<INotifier>(jobId, n => n.NotifyCompleteAsync(request.UserId));
```

Genuinely pragmatic: persistent storage, automatic retries, a built-in dashboard, and recurring jobs — without standing up a broker. Good middle ground for a monolith or small service.

## Option D — Azure Functions / Container Apps job

Move the work out of the API process entirely. Best when the work is resource-hungry (CPU or memory) and would otherwise compete with request handling, or when it needs to scale on a completely different curve.

## Choosing

| Option | Durable | Scales independently | Complexity | Use when |
|---|---|---|---|---|
| **Channel + `BackgroundService`** | ❌ | ❌ | lowest | Truly disposable work |
| **Hangfire** | ✅ | ⚠️ same process by default | low | Monolith, recurring jobs, want a dashboard |
| **Queue + worker** | ✅ | ✅ | medium | **Default for work that matters** |
| **Functions / Container Apps job** | ✅ | ✅ | medium | Heavy or spiky work, separate scaling |

## The cross-cutting concerns

Whatever you choose:

**Idempotency** — the message will be delivered more than once. Design for it.

**Graceful shutdown** — honour the token and give yourself time to finish:

```csharp
builder.Services.Configure<HostOptions>(options =>
{
    options.ShutdownTimeout = TimeSpan.FromSeconds(60);   // default is only 5 seconds
    options.BackgroundServiceExceptionBehavior = BackgroundServiceExceptionBehavior.Ignore;
});
```

`BackgroundServiceExceptionBehavior` defaults to `StopHost` — an unhandled exception in one background service **takes down the whole application**. That's a genuinely surprising default and worth knowing.

**Scoped services need a scope.** `BackgroundService` is a singleton; injecting a `DbContext` directly into its constructor gives you one context for the process lifetime — it accumulates tracked entities until it exhausts memory, and one failure poisons it permanently. Always `CreateAsyncScope()` per work item.

**Don't run in every slot/instance.** For scheduled work, guard on `WEBSITE_SLOT_NAME` or use a distributed lock, or a nightly job runs N times.

**Observability** — job duration, queue depth, failure rate, and DLQ depth. Alert on queue depth growing: that's the signal that consumers can't keep up.

@id scn-high-memory
@level senior
@tags memory, gc, diagnostics, dotnet-dump
@source docx:Q5, docx:Q8
@q Your application is consuming too much memory in production. How would you identify and fix it?
@short Distinguish a leak (steadily rising, never recovers) from high steady usage or GC pressure. Capture a dump with dotnet-gcdump or dotnet-dump, analyse it for the largest object graphs and what roots them, then fix the retention. The usual causes are static collections, event handlers, HttpClient misuse and captured scopes.
@a
## Step 1 — Characterise the shape

```kql
performanceCounters
| where timestamp > ago(24h)
| where name in ("Private Bytes", "% Time in GC", "Gen 2 Collections", "Gen 0 Collections")
| summarize avg(value), max(value) by bin(timestamp, 10m), name, cloud_RoleInstance
| render timechart
```

| Pattern | Diagnosis |
|---|---|
| **Sawtooth, returns to baseline** | Healthy. GC is working |
| **Steady climb, never recovers, ends in OOM/recycle** | **A leak** — objects are rooted and can't be collected |
| **High but flat** | Not a leak. Undersized instance, or a legitimately large cache |
| **High `% Time in GC` (>10%) with churn** | **Allocation pressure**, not a leak — too much garbage, too fast |
| **Growth correlated with traffic, plateaus** | Probably fine — server GC is lazy by design |

**A critical caveat:** .NET's server GC is deliberately greedy. It doesn't return memory to the OS aggressively, because that's faster. **High memory is not automatically a leak.** Getting this distinction right is most of the answer.

## Step 2 — Capture evidence

```bash
# In App Service: Kudu SSH, or via the "Diagnose and solve problems" collector
dotnet-counters ps

# Watch live — cheapest first step
dotnet-counters monitor --process-id 1234 \
  --counters System.Runtime[dotnet.gc.heap.total_allocated,dotnet.gc.pause.time],Microsoft.AspNetCore.Hosting

# A GC dump: small, safe, shows the object graph. Start here.
dotnet-gcdump collect --process-id 1234 --output /home/LogFiles/heap.gcdump

# A full dump: large, pauses the process, but has everything
dotnet-dump collect --process-id 1234 --type Full --output /home/LogFiles/full.dmp
```

**Take two gcdumps 10–15 minutes apart** and diff them. What grew is your leak. Visual Studio and PerfView both open `.gcdump` and show the delta — this is the single most effective technique.

For App Service specifically, **Application Insights Snapshot Debugger** and the **memory dump collector** in "Diagnose and solve problems" avoid needing shell access. **Auto-heal with a `procdump` custom action** captures the dump *before* the recycle, which is important — otherwise the evidence disappears with the process.

## Step 3 — Analyse

```bash
dotnet-dump analyze /home/LogFiles/full.dmp
```

```
# What's on the heap, by size
> dumpheap -stat

Statistics:
      MT    Count    TotalSize Class Name
7ffb...   1284102    102728160 System.String
7ffb...    891203     71296240 Orders.Domain.Order
7ffb...       412     58720256 System.Byte[]
...

# Who is holding these objects alive? THIS is the actual answer.
> dumpheap -mt 7ffb... -min 85000        # LOH candidates
> gcroot 000001f8c2a41230

Found 1 unique roots:
  HandleTable:
    000001F8C0031234 (strong handle)
    -> 000001F8C2B00100 Orders.Api.Services.OrderCache
    -> 000001F8C2B00988 System.Collections.Generic.Dictionary<Guid, Order>
    -> 000001F8C2A41230 Orders.Domain.Order
```

`gcroot` is the key command — knowing *what* is on the heap is only half of it; you need to know **what's rooting it**.

## Step 4 — The usual causes

### Static or singleton collections that only grow

```csharp
// ❌ An unbounded cache. Every distinct key is retained forever.
public static class OrderCache
{
    private static readonly Dictionary<Guid, Order> Cache = new();
    public static void Add(Order order) => Cache[order.Id] = order;   // never removed
}

// ✅ Bounded, with eviction and size accounting
builder.Services.AddMemoryCache(options =>
{
    options.SizeLimit = 10_000;              // requires every entry to declare a size
    options.CompactionPercentage = 0.25;
});

_cache.Set(key, order, new MemoryCacheEntryOptions
{
    Size = 1,
    AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(10),
    SlidingExpiration = TimeSpan.FromMinutes(2),
});
```

**`SizeLimit` is unset by default**, which means `IMemoryCache` will happily consume all available memory. That's the most common "leak" I've seen that isn't strictly a leak.

### Event handler subscriptions never removed

```csharp
// ❌ The publisher holds a reference to the subscriber. If the publisher is
//    long-lived and subscribers are per-request, every subscriber is retained.
public sealed class OrderService
{
    public OrderService(IEventBus bus) => bus.OrderCreated += OnOrderCreated;   // never -=
}

// ✅ Unsubscribe on dispose
public sealed class OrderService : IDisposable
{
    private readonly IEventBus _bus;
    public OrderService(IEventBus bus) { _bus = bus; _bus.OrderCreated += OnOrderCreated; }
    public void Dispose() => _bus.OrderCreated -= OnOrderCreated;
}
```

### `HttpClient` misuse

```csharp
// ❌ Socket exhaustion AND handler accumulation
using var client = new HttpClient();

// ✅
builder.Services.AddHttpClient<IRatesClient, RatesClient>();
```

### Captured scopes / singletons holding scoped services

```csharp
// ❌ A singleton capturing a DbContext keeps it — and every entity it has
//    ever tracked — alive for the lifetime of the process.
public sealed class OrderCache          // registered as Singleton
{
    private readonly AppDbContext _db;  // captured scoped dependency
    public OrderCache(AppDbContext db) => _db = db;
}

// ✅ Resolve per operation
public sealed class OrderCache(IServiceScopeFactory scopeFactory)
{
    public async Task<Order?> GetAsync(Guid id, CancellationToken ct)
    {
        await using var scope = scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return await db.Orders.FindAsync([id], ct);
    }
}
```

Enable scope validation so this fails loudly rather than leaking quietly:

```csharp
builder.Host.UseDefaultServiceProvider((context, options) =>
{
    options.ValidateScopes = true;      // on by default in Development only
    options.ValidateOnBuild = true;
});
```

### Change tracker accumulation

```csharp
// ❌ A long-lived context tracking 500,000 entities
foreach (var batch in batches)
{
    _db.Orders.AddRange(batch);
    await _db.SaveChangesAsync(ct);   // tracked entities are NEVER released
}

// ✅ AsNoTracking for reads; a fresh context per batch for writes
var orders = await _db.Orders.AsNoTracking().Where(...).ToListAsync(ct);

foreach (var batch in batches)
{
    await using var context = await _contextFactory.CreateDbContextAsync(ct);
    context.Orders.AddRange(batch);
    await context.SaveChangesAsync(ct);
}
```

### Large Object Heap fragmentation

Objects over **85,000 bytes** go on the LOH, which isn't compacted by default. Large arrays, big JSON strings, and file buffers fragment it — so you get OOM despite apparently having free memory.

```csharp
// ❌ Buffers the entire file in memory, on the LOH
var bytes = await File.ReadAllBytesAsync(path, ct);
var json = JsonSerializer.Deserialize<List<Order>>(bytes);

// ✅ Stream it — constant memory regardless of file size
await using var stream = File.OpenRead(path);
await foreach (var order in JsonSerializer.DeserializeAsyncEnumerable<Order>(stream, cancellationToken: ct))
    await ProcessAsync(order, ct);

// ✅ Pool large buffers instead of allocating them
var buffer = ArrayPool<byte>.Shared.Rent(1024 * 100);
try { /* use buffer */ }
finally { ArrayPool<byte>.Shared.Return(buffer); }
```

### Streaming instead of buffering, at the API boundary

```csharp
// ❌ Materialises 200,000 rows in memory before writing a byte
[HttpGet("export")]
public async Task<ActionResult<List<OrderDto>>> Export(CancellationToken ct)
    => Ok(await _db.Orders.Select(o => new OrderDto(...)).ToListAsync(ct));

// ✅ IAsyncEnumerable streams — constant memory, and the client gets data sooner
[HttpGet("export")]
public IAsyncEnumerable<OrderDto> Export(CancellationToken ct)
    => _db.Orders.AsNoTracking().Select(o => new OrderDto(...)).AsAsyncEnumerable();
```

## Step 5 — GC configuration, once the code is right

```xml
<PropertyGroup>
  <!-- Server GC: higher throughput, more memory. Default for ASP.NET Core. -->
  <ServerGarbageCollection>true</ServerGarbageCollection>
  <ConcurrentGarbageCollection>true</ConcurrentGarbageCollection>
</PropertyGroup>
```

```json
// runtimeconfig — for containers with a memory limit
{
  "configProperties": {
    "System.GC.Server": true,
    "System.GC.HeapHardLimitPercent": 75,   // stay under the container limit
    "System.GC.Conserve": 5                 // trade some throughput for lower footprint
  }
}
```

**In containers, `ServerGarbageCollection` with many cores and a low memory limit is a known trap** — server GC allocates a heap per core, so a 16-core node with a 512MB limit gets OOM-killed. Either set `DOTNET_GCHeapHardLimit`, or use workstation GC for small containers.

## The answer

> "First I'd establish whether it's actually a leak: a sawtooth that returns to baseline is healthy, a monotonic climb ending in a recycle is a leak, and high-but-flat usually means an undersized instance or server GC being lazy — which it is by design. That distinction saves a lot of wasted effort.
>
> If it's a leak, I take two `dotnet-gcdump` captures 15 minutes apart and diff them, then use `gcroot` on the biggest growers to find what's holding them. Knowing *what's* on the heap isn't enough; you need what roots it.
>
> The causes I've actually found: an `IMemoryCache` with no `SizeLimit` set, which is the default; a singleton capturing a scoped `DbContext` so every entity it ever tracked stays alive; event handlers never unsubscribed; and buffering large payloads onto the LOH where they fragment. And in containers, server GC with a low memory limit gets OOM-killed for reasons that look nothing like an application leak."

@id scn-cannot-reproduce
@level senior
@tags debugging, production, observability
@source docx:Q8, docx:Q9
@q A production error is occurring, but you cannot reproduce it locally. How would you diagnose it?
@short Stop trying to reproduce and start gathering evidence from production: the full exception with context, a distributed trace for a failing request, and Snapshot Debugger to see local variables at the throw site. Then work through the systematic differences between the environments.
@a
The instinct to reproduce locally is often the wrong one — the bug exists *because* production differs. Gather evidence where it happens.

## Step 1 — Get the complete exception, with context

```kql
exceptions
| where timestamp > ago(24h)
| where type == "System.NullReferenceException"
| project timestamp, operation_Id, operation_Name, outerMessage, details,
          cloud_RoleInstance, appVersion = tostring(customDimensions["AppVersion"]),
          tenant = tostring(customDimensions["TenantId"]),
          user = user_AuthenticatedId
| take 50
```

Then look for the pattern in **which** requests fail:

```kql
exceptions
| where timestamp > ago(24h) and problemId contains "NullReference"
| summarize failures = count()
        by tenant = tostring(customDimensions["TenantId"]),
           instance = cloud_RoleInstance,
           version = tostring(customDimensions["AppVersion"])
| order by failures desc
```

**One tenant?** Their data is different — a null field, an unusual configuration, a much larger dataset. **One instance?** That instance is unhealthy. **One version?** A regression. **Only after a deployment?** A config or migration difference. This single query often solves it.

## Step 2 — Snapshot Debugger — the most underused tool

```xml
<PackageReference Include="Microsoft.ApplicationInsights.SnapshotCollector" Version="1.4.*" />
```

```json
{
  "SnapshotCollectorConfiguration": {
    "IsEnabledInDeveloperMode": false,
    "ThresholdForSnapshotting": 1,
    "MaximumSnapshotsRequired": 3,
    "MaximumCollectionPlanSize": 50,
    "SnapshotsPerTenMinutesLimit": 1
  }
}
```

When an exception is thrown, this captures a **mini-dump with local variable values** at the throw site. You then open it in Visual Studio and inspect the actual state — the parameter that was null, the collection that was empty, the config value that was wrong. **It answers "what was the data?" which is the question you're actually asking**, and it's the single best answer to "can't reproduce locally".

**Profiler** is its counterpart for performance: it samples call stacks in production and shows you the hot path.

## Step 3 — The full trace for one failing request

```kql
let opId = "8a3c1f9e2b4d5c6a7b8c9d0e1f2a3b4c";
union
    (requests     | where operation_Id == opId),
    (dependencies | where operation_Id == opId),
    (traces       | where operation_Id == opId),
    (exceptions   | where operation_Id == opId),
    (customEvents | where operation_Id == opId)
| project timestamp, itemType, name, message, resultCode, duration, success, target
| order by timestamp asc
```

This shows the sequence: which calls succeeded, what the app logged, and exactly where it diverged from the happy path.

## Step 4 — Work through the environment differences systematically

| Difference | How it bites | How to check |
|---|---|---|
| **Configuration** | A setting missing or differently named | `az webapp config appsettings list`; log resolved (non-secret) config at startup |
| **Data volume & shape** | 100 rows locally, 50M in prod; nulls, unicode, edge-case values | Restore a prod copy to a test environment |
| **Concurrency** | Race conditions and deadlocks only appear under load | Load test; use `Interlocked`/locks correctly |
| **Case sensitivity** | Linux is case-sensitive; Windows dev isn't. `Config.json` vs `config.json` | Develop on Linux containers |
| **Culture** | `ToString()`/parsing differs by server locale | `InvariantCulture` everywhere; set `InvariantGlobalization` |
| **Time zone** | Server in UTC, dev machine local | UTC everywhere; `DateTimeOffset` |
| **Identity/permissions** | Managed identity in prod, your dev login locally | Check RBAC on the actual identity |
| **Network** | Firewalls, private endpoints, DNS, proxies | `tcpping`/`nameresolver` from Kudu |
| **Scale-out** | In-memory state, unsynchronised Data Protection keys | Run 2+ instances in test |
| **Build config** | `Release` optimisations, different `#if DEBUG` paths | Test in Release |
| **Cold start** | Startup-only race conditions | Restart the app under load |

**The scale-out one catches people constantly.** Locally you run one instance and in-memory caching, sessions and singleton counters all appear to work. With three instances you get inconsistent reads, random logouts (unsynchronised Data Protection keys), and duplicate scheduled jobs.

## Step 5 — Improve observability where you're blind

If the logs don't tell you enough, the real fix is better instrumentation:

```csharp
// Log the decision points, with the values that drove them
_logger.LogInformation(
    "Pricing {OrderId}: tier={Tier} basePrice={BasePrice} discountCode={DiscountCode} " +
    "eligibleForDiscount={Eligible}",
    order.Id, customer.Tier, basePrice, request.DiscountCode, isEligible);
```

```csharp
// Custom activity spans so a code path becomes visible in the trace
private static readonly ActivitySource ActivitySource = new("Orders.Pricing");

using var activity = ActivitySource.StartActivity("CalculateDiscount");
activity?.SetTag("order.id", order.Id);
activity?.SetTag("customer.tier", customer.Tier);
activity?.SetTag("discount.applied", discount);
```

**Temporarily raise the log level** for the specific area, rather than for everything:

```json
{
  "Logging": {
    "LogLevel": {
      "Default": "Warning",
      "Orders.Pricing": "Debug"          // just this namespace
    }
  }
}
```

With `IOptionsMonitor` and Azure App Configuration, you can change this **without a redeployment** — genuinely valuable mid-incident.

Better still, make it conditional so you can capture detail for one affected tenant only:

```csharp
// Dynamic, targeted diagnostics: verbose logging for one tenant, normal for everyone else
if (await _featureManager.IsEnabledAsync("VerbosePricingDiagnostics")
    && tenantId == _diagnosticsOptions.CurrentValue.TargetTenantId)
{
    _logger.LogDebug("Pricing inputs: {@Request} {@Customer} {@Rules}", request, customer, rules);
}
```

## Step 6 — Reproduce with production-like conditions

Once you know *what* differs, reproduce deliberately:

- **Restore a production database copy** to a test environment (anonymised). Data shape is the most common cause.
- **Run in a container matching the production image**, on Linux, in Release, with the production config.
- **Scale to 2+ instances** in the test environment.
- **Write a failing test from the production data** — that's the artifact that proves the fix and prevents regression:

```csharp
[Fact]
public async Task Prices_order_when_customer_has_no_tier()
{
    // Reproduces INC-4821: tenant 8f3a had customers with Tier = null,
    // which is impossible according to the schema but existed from a 2024 import.
    var customer = new Customer { Id = _id, Tier = null };

    var result = await _pricing.CalculateAsync(_order, customer, default);

    Assert.Equal(_order.BasePrice, result.Total);   // falls back to no discount
}
```

## The answer

> "I'd stop trying to reproduce it and start gathering evidence from production. The most valuable single query is grouping the exception by tenant, instance and app version — that immediately tells me whether it's a data problem, a bad instance, or a regression.
>
> Then Snapshot Debugger, because it captures local variable values at the throw site, and 'what was the actual data?' is usually the whole question. If instrumentation is too thin to answer it, adding structured logging at the decision points is the real fix — and with App Configuration I can raise the log level for one namespace and one tenant without a deployment.
>
> On environment differences, the ones I check first are data shape, missing configuration, case sensitivity on Linux, and scale-out — because locally everyone runs a single instance, so in-memory state and unsynchronised Data Protection keys look fine right up until production."

@id scn-di-per-customer
@level senior
@tags dependency-injection, strategy-pattern, keyed-services
@source docx:Q6
@q You need different implementations of the same service for different customers or business conditions. How would you design this with dependency injection?
@short Use keyed services (.NET 8+) or a factory that selects a strategy at runtime. Register all implementations, resolve by a key derived from the tenant or condition, and keep the selection logic in one place rather than scattering if/else through the codebase.
@a
## Option 1 — Keyed services (.NET 8+), the cleanest for a known set

```csharp
public interface IPricingStrategy
{
    Task<decimal> CalculateAsync(Order order, CancellationToken ct);
}

public sealed class StandardPricing : IPricingStrategy { … }
public sealed class EnterprisePricing : IPricingStrategy { … }
public sealed class PartnerPricing : IPricingStrategy { … }
```

```csharp
builder.Services.AddKeyedScoped<IPricingStrategy, StandardPricing>("standard");
builder.Services.AddKeyedScoped<IPricingStrategy, EnterprisePricing>("enterprise");
builder.Services.AddKeyedScoped<IPricingStrategy, PartnerPricing>("partner");
```

```csharp
// Inject a specific one where the choice is static
public sealed class EnterpriseOrderService(
    [FromKeyedServices("enterprise")] IPricingStrategy pricing)
{
    public Task<decimal> QuoteAsync(Order order, CancellationToken ct)
        => pricing.CalculateAsync(order, ct);
}

// Or resolve dynamically where the choice depends on the request
public sealed class OrderService(IServiceProvider services, ICurrentTenant tenant)
{
    public async Task<decimal> QuoteAsync(Order order, CancellationToken ct)
    {
        var key = tenant.Current.PricingModel;      // "enterprise"
        var strategy = services.GetRequiredKeyedService<IPricingStrategy>(key);
        return await strategy.CalculateAsync(order, ct);
    }
}
```

**The trade-off to name:** dynamic resolution via `IServiceProvider` is service location, which hides dependencies and is harder to test. Confine it to one factory class rather than sprinkling it through your services.

## Option 2 — A factory, when selection has real logic

This is what I'd usually build, because the *selection rule* deserves to be a first-class, testable thing:

```csharp
public interface IPricingStrategyFactory
{
    IPricingStrategy Create(Customer customer);
}

public sealed class PricingStrategyFactory : IPricingStrategyFactory
{
    private readonly IServiceProvider _services;
    private readonly IFeatureManager _features;
    private readonly ILogger<PricingStrategyFactory> _logger;

    public PricingStrategyFactory(
        IServiceProvider services, IFeatureManager features, ILogger<PricingStrategyFactory> logger)
    {
        _services = services;
        _features = features;
        _logger = logger;
    }

    public IPricingStrategy Create(Customer customer)
    {
        // ALL the selection logic lives here, in one testable place.
        var key = customer switch
        {
            { ContractType: ContractType.Partner } => "partner",
            { Tier: CustomerTier.Enterprise } => "enterprise",
            { Tier: CustomerTier.Premium, AnnualSpend: > 100_000 } => "enterprise",
            _ => "standard",
        };

        _logger.LogDebug("Selected {Strategy} pricing for customer {CustomerId}", key, customer.Id);

        return _services.GetRequiredKeyedService<IPricingStrategy>(key);
    }
}
```

```csharp
[Fact]
public void High_spending_premium_customers_get_enterprise_pricing()
{
    var customer = new Customer { Tier = CustomerTier.Premium, AnnualSpend = 150_000 };
    var strategy = _factory.Create(customer);
    Assert.IsType<EnterprisePricing>(strategy);
}
```

## Option 3 — Self-selecting strategies (open/closed)

When you want to add an implementation without touching the selector:

```csharp
public interface IPricingStrategy
{
    bool AppliesTo(Customer customer);       // each strategy declares its own applicability
    int Priority { get; }                    // resolves overlaps deterministically
    Task<decimal> CalculateAsync(Order order, CancellationToken ct);
}

public sealed class PartnerPricing : IPricingStrategy
{
    public bool AppliesTo(Customer customer) => customer.ContractType == ContractType.Partner;
    public int Priority => 100;
    public Task<decimal> CalculateAsync(Order order, CancellationToken ct) => …;
}

public sealed class StandardPricing : IPricingStrategy
{
    public bool AppliesTo(Customer customer) => true;   // the fallback
    public int Priority => 0;
    public Task<decimal> CalculateAsync(Order order, CancellationToken ct) => …;
}
```

```csharp
// Register them all — order doesn't matter, Priority decides
builder.Services.AddScoped<IPricingStrategy, PartnerPricing>();
builder.Services.AddScoped<IPricingStrategy, EnterprisePricing>();
builder.Services.AddScoped<IPricingStrategy, StandardPricing>();

// Inject the whole collection
public sealed class OrderService(IEnumerable<IPricingStrategy> strategies)
{
    public Task<decimal> QuoteAsync(Order order, Customer customer, CancellationToken ct)
    {
        var strategy = strategies
            .Where(s => s.AppliesTo(customer))
            .OrderByDescending(s => s.Priority)
            .First();

        return strategy.CalculateAsync(order, ct);
    }
}
```

**Genuinely open/closed** — adding `GovernmentPricing` means adding one class and one registration. No existing code changes. The cost is that applicability logic is distributed, so "why did this customer get that price?" requires looking in several files. Log the selection.

## Option 4 — Configuration-driven registration

When the mapping is deployment-specific rather than code-specific:

```json
{
  "Pricing": {
    "TenantStrategies": {
      "acme-corp": "enterprise",
      "globex": "partner",
      "default": "standard"
    }
  }
}
```

```csharp
builder.Services.Configure<PricingOptions>(builder.Configuration.GetSection("Pricing"));

builder.Services.AddScoped<IPricingStrategy>(services =>
{
    var options = services.GetRequiredService<IOptionsSnapshot<PricingOptions>>().Value;
    var tenant = services.GetRequiredService<ICurrentTenant>().Current.Slug;

    var key = options.TenantStrategies.GetValueOrDefault(tenant)
              ?? options.TenantStrategies["default"];

    return services.GetRequiredKeyedService<IPricingStrategy>(key);
});
```

With Azure App Configuration and `IOptionsSnapshot`, you can **change a tenant's strategy without redeploying** — which is often the actual business requirement behind this question.

## Option 5 — The decorator pattern, for layered behaviour

Sometimes the requirement isn't "different implementations" but "the same implementation plus extra behaviour for some customers":

```csharp
public sealed class AuditedPricing(IPricingStrategy inner, IAuditLog audit) : IPricingStrategy
{
    public async Task<decimal> CalculateAsync(Order order, CancellationToken ct)
    {
        var price = await inner.CalculateAsync(order, ct);
        await audit.RecordPriceCalculationAsync(order.Id, price, ct);   // regulated customers
        return price;
    }
}

// Compose at registration
builder.Services.AddScoped<IPricingStrategy>(services =>
{
    IPricingStrategy strategy = services.GetRequiredKeyedService<IPricingStrategy>(key);

    if (tenant.RequiresAuditTrail)
        strategy = new AuditedPricing(strategy, services.GetRequiredService<IAuditLog>());

    return strategy;
});
```

Scrutor makes this tidier: `services.Decorate<IPricingStrategy, AuditedPricing>()`.

## Choosing

| Approach | Best when | Watch out for |
|---|---|---|
| **Keyed services** | Small fixed set, key known at the call site | Service location if resolved dynamically |
| **Factory** | Selection has real business logic | One more indirection |
| **Self-selecting** | Implementations added often; open/closed matters | Applicability logic is distributed |
| **Config-driven** | Mapping changes without a deploy | Runtime failure if a key is wrong — validate at startup |
| **Decorator** | Additive behaviour, not alternative behaviour | Composition order matters |

## What I'd say

> "I'd start with keyed services plus a factory, because that keeps the *selection rule* in one testable class while the implementations stay independent. The factory is the important part — the failure mode I want to avoid is `if (customer.Tier == Enterprise)` appearing in fifteen places, because then adding a tier means finding all fifteen.
>
> If new implementations get added frequently I'd switch to self-selecting strategies with an `AppliesTo` predicate and a priority, which is genuinely open/closed. And if the business needs to change a customer's pricing model without a deployment, I'd drive the mapping from Azure App Configuration with `IOptionsSnapshot` — validated at startup so a bad key fails fast rather than at 3am."

Also worth flagging: **validate the configuration at startup** so a typo'd strategy key doesn't become a runtime `InvalidOperationException` on a customer's request.

```csharp
builder.Services.AddOptions<PricingOptions>()
    .Bind(builder.Configuration.GetSection("Pricing"))
    .Validate(options => options.TenantStrategies.Values.All(v => ValidKeys.Contains(v)),
        "Pricing configuration references an unknown strategy key.")
    .ValidateOnStart();
```

@id scn-redis-down
@level senior
@tags resilience, caching, graceful-degradation
@source docx:Q18, docx:Q19
@q Redis goes down. Should your entire application go down with it? And what should your API return if the database is unavailable?
@short No — a cache is an optimisation, so a Redis outage should degrade performance, not availability. A database outage is different: it's usually a hard dependency, so return 503 with Retry-After, fail fast via a circuit breaker, and serve read-only or cached responses where the business allows.
@a
The two halves of this question test the same skill — **classifying dependencies as hard or soft** — and they have opposite answers.

## Redis: a soft dependency

```csharp
public sealed class ProductService : IProductService
{
    private readonly IDistributedCache _cache;
    private readonly IProductRepository _repository;
    private readonly ILogger<ProductService> _logger;

    public async Task<Product?> GetAsync(int id, CancellationToken ct)
    {
        var key = $"product:{id}";

        // Cache READ failure must never fail the request.
        try
        {
            var cached = await _cache.GetStringAsync(key, ct);
            if (cached is not null)
                return JsonSerializer.Deserialize<Product>(cached);
        }
        catch (Exception ex) when (ex is RedisConnectionException or RedisTimeoutException)
        {
            // Log once at Warning, not per request at Error — or you'll DoS your own logging.
            _logger.LogWarning(ex, "Cache read failed for {Key}; falling back to the database.", key);
        }

        var product = await _repository.FindAsync(id, ct);
        if (product is null) return null;

        // Cache WRITE failure must also never fail the request.
        try
        {
            await _cache.SetStringAsync(key, JsonSerializer.Serialize(product),
                new DistributedCacheEntryOptions { AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(10) },
                ct);
        }
        catch (Exception ex) when (ex is RedisConnectionException or RedisTimeoutException)
        {
            _logger.LogWarning(ex, "Cache write failed for {Key}.", key);
        }

        return product;
    }
}
```

Doing this by hand everywhere is repetitive and easy to get wrong. **`HybridCache` (.NET 9+) handles it for you** — L1 in-memory plus L2 distributed, with stampede protection and tolerance of L2 failures:

```csharp
builder.Services.AddHybridCache(options =>
{
    options.DefaultEntryOptions = new HybridCacheEntryOptions
    {
        Expiration = TimeSpan.FromMinutes(10),          // L2 (Redis)
        LocalCacheExpiration = TimeSpan.FromMinutes(1), // L1 (in-memory)
    };
});
builder.Services.AddStackExchangeRedisCache(o => o.Configuration = redisConnectionString);
```

```csharp
// One call. Handles the stampede, the L1/L2 tiers, and L2 being unavailable.
public Task<Product?> GetAsync(int id, CancellationToken ct)
    => _cache.GetOrCreateAsync(
        $"product:{id}",
        async token => await _repository.FindAsync(id, token),
        cancellationToken: ct);
```

**The L1 tier is the real resilience win:** when Redis is down, the in-memory cache still absorbs most reads, so the database sees a fraction of the traffic rather than all of it.

### The things that must be considered before calling Redis "soft"

Be careful here — **not everything people put in Redis is a cache:**

| What's in Redis | Hard or soft? |
|---|---|
| Cached query results | **Soft** — fall back to the source |
| Session state / shopping baskets | **Hard** — losing it loses user data |
| Distributed locks | **Hard-ish** — losing them risks duplicate processing |
| Rate-limiting counters | **Depends** — fail open (allow) or closed (reject)? A business decision |
| SignalR backplane | **Hard** — cross-instance messaging breaks |
| Idempotency keys | **Hard** — which is exactly why they belong in the database |

**The thundering herd is the real risk.** When Redis drops, every request that was a cache hit becomes a database query simultaneously. If Redis was absorbing 95% of reads, your database suddenly gets 20× its normal load and falls over — so the *cache* outage becomes a *database* outage. Mitigations: the L1 tier, a circuit breaker in front of the database, a concurrency limiter, and load shedding.

```csharp
// Cap concurrent database calls so a cache outage can't stampede it
builder.Services.AddResiliencePipeline("db", pipeline => pipeline
    .AddConcurrencyLimiter(permitLimit: 50, queueLimit: 100)
    .AddTimeout(TimeSpan.FromSeconds(5)));
```

Also configure the Redis client not to hang:

```csharp
var options = ConfigurationOptions.Parse(connectionString);
options.AbortOnConnectFail = false;      // keep retrying in the background, don't throw forever
options.ConnectTimeout = 2000;
options.SyncTimeout = 1000;              // fail fast — a cache read must never be slow
options.ConnectRetry = 3;
```

`AbortOnConnectFail = false` matters: with the default, a Redis outage at startup means the multiplexer never reconnects even after Redis returns.

## The database: usually a hard dependency

```csharp
app.UseExceptionHandler();

public sealed class DatabaseUnavailableHandler : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(
        HttpContext context, Exception exception, CancellationToken ct)
    {
        if (exception is not (SqlException or NpgsqlException or BrokenCircuitException
                              or TimeoutException { Source: "Microsoft.Data.SqlClient" }))
            return false;

        _logger.LogError(exception, "Database unavailable for {Path}", context.Request.Path);

        context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
        // Tell clients WHEN to retry — this is what stops a retry storm.
        context.Response.Headers.RetryAfter = "30";

        await context.Response.WriteAsJsonAsync(new ProblemDetails
        {
            Status = StatusCodes.Status503ServiceUnavailable,
            Title = "Service temporarily unavailable",
            Detail = "A required backend service is unavailable. Please retry shortly.",
            Extensions = { ["traceId"] = Activity.Current?.Id },
        }, ct);

        return true;
    }
}
```

**Why 503 and not 500:**

| | 500 | 503 |
|---|---|---|
| **Means** | We have a bug | We're temporarily unavailable |
| **Client should retry?** | No — it'll fail again | **Yes**, after `Retry-After` |
| **Load balancer** | Keeps routing | Can remove the instance |
| **Honest?** | No — this isn't a code defect | Yes |

And `Retry-After` is important: without it, every client retries immediately and you get a synchronised retry storm against a database that's trying to recover.

## Circuit breaker on the database too

```csharp
builder.Services.AddResiliencePipeline("database", pipeline => pipeline
    .AddCircuitBreaker(new CircuitBreakerStrategyOptions
    {
        FailureRatio = 0.5,
        MinimumThroughput = 10,
        SamplingDuration = TimeSpan.FromSeconds(30),
        BreakDuration = TimeSpan.FromSeconds(15),
    })
    .AddTimeout(TimeSpan.FromSeconds(5)));
```

Without this, every request waits for a 30-second connection timeout while holding a thread. Your API becomes unresponsive for requests that don't even touch the database. **Fail fast in 5ms rather than slowly in 30s** — same reasoning as with any external dependency.

Do keep EF Core's transient retry for genuine blips:

```csharp
builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseSqlServer(connectionString, sql => sql.EnableRetryOnFailure(
        maxRetryCount: 3, maxRetryDelay: TimeSpan.FromSeconds(5), errorNumbersToAdd: null)));
```

An Azure SQL failover takes seconds; retry handles it invisibly. A sustained outage needs the circuit breaker.

## Where you *can* degrade instead of failing

```csharp
// Read-only mode: serve cached reads, reject writes cleanly
[HttpGet("{id:int}")]
public async Task<IActionResult> GetProduct(int id, CancellationToken ct)
{
    try
    {
        return Ok(await _products.GetAsync(id, ct));
    }
    catch (BrokenCircuitException)
    {
        // Stale data with an honest header beats an error page for a catalogue page
        var stale = await _cache.GetOrDefaultAsync<Product>($"product-fallback:{id}", ct);
        if (stale is null) throw;

        Response.Headers["X-Data-Freshness"] = "stale";
        Response.Headers.Warning = "110 - \"Response is stale\"";
        return Ok(stale);
    }
}

[HttpPost]
public async Task<IActionResult> CreateOrder(CreateOrderRequest request, CancellationToken ct)
{
    // Writes cannot be faked. But you CAN accept them for later processing
    // if the business tolerates eventual fulfilment.
    if (_circuitState.IsDatabaseDown)
    {
        await _durableQueue.EnqueueAsync(request, ct);   // an outbox that isn't the database
        return Accepted(new { message = "Your order has been queued and will be confirmed shortly." });
    }

    return Ok(await _orders.CreateAsync(request, ct));
}
```

## Health checks must reflect the distinction

```csharp
builder.Services.AddHealthChecks()
    .AddCheck("self", () => HealthCheckResult.Healthy(), tags: ["live"])
    // HARD dependency → Unhealthy → remove this instance from rotation
    .AddSqlServer(connectionString, name: "sql",
        failureStatus: HealthStatus.Unhealthy, tags: ["ready"])
    // SOFT dependency → Degraded → keep serving traffic
    .AddRedis(redisConnectionString, name: "redis",
        failureStatus: HealthStatus.Degraded, tags: ["ready"]);

app.MapHealthChecks("/health/live", new()
{
    Predicate = check => check.Tags.Contains("live"),
});

app.MapHealthChecks("/health/ready", new()
{
    Predicate = check => check.Tags.Contains("ready"),
    // Degraded must still return 200, or the load balancer pulls every instance
    ResultStatusCodes =
    {
        [HealthStatus.Healthy] = StatusCodes.Status200OK,
        [HealthStatus.Degraded] = StatusCodes.Status200OK,
        [HealthStatus.Unhealthy] = StatusCodes.Status503ServiceUnavailable,
    },
});
```

**Mapping `Degraded` to 200 is the crucial line.** If Redis being down marks every instance unhealthy, your load balancer removes all of them — and a cache outage becomes a total outage caused by your own health check.

## The answer

> "These test the same judgment: is the dependency hard or soft? Redis is normally soft — it's an optimisation, so I wrap cache reads and writes so failures log a warning and fall through to the source, and I'd use `HybridCache` so the L1 in-memory tier absorbs most reads while Redis is out. The real risk isn't the cache outage, it's the thundering herd hitting the database when 95% of reads stop being cache hits, so I'd put a concurrency limiter and circuit breaker in front of the database.
>
> The important caveat is that not everything in Redis is a cache. Session state, distributed locks and idempotency keys are hard dependencies — which is a good argument for keeping idempotency keys in the database instead.
>
> The database is normally hard. I'd return **503 with `Retry-After`**, not 500, because it's honest, it tells clients to retry, and it lets the load balancer act. And I'd put a circuit breaker in front so requests fail in milliseconds rather than each holding a thread for a 30-second connection timeout. Where the business allows it I'd degrade rather than fail: serve stale reads with an `X-Data-Freshness` header, and queue writes for later confirmation.
>
> Finally, the health check has to encode that distinction — Redis down is `Degraded` and must still return 200, or the health check turns a cache outage into a full outage."

@id scn-scale-10x
@level senior
@tags scalability, capacity, load
@source docx:Q5, docx:Q20, docx:Q15
@q Traffic suddenly increases 10×, or your API must handle 10,000 concurrent requests. What would you scale first, and what changes would you make?
@short Measure to find the actual constraint before scaling anything. Usually it's the database, not the app tier. Then: caching to remove load, async all the way down, connection pool sizing, horizontal scale-out on the app, read replicas, and shedding load gracefully at the edge.
@a
## First: find the constraint, don't scale blindly

Scaling the wrong tier costs money and fixes nothing. Worse, **scaling the app tier when the database is the bottleneck makes things worse** — more instances means more connections hammering an already-saturated database.

```kql
// Where does request time actually go?
requests
| where timestamp > ago(1h)
| join kind=leftouter (
    dependencies
    | where timestamp > ago(1h)
    | summarize depTime = sum(duration), depCalls = count() by operation_Id
) on operation_Id
| summarize
    avgTotal = avg(duration),
    avgDependency = avg(depTime),
    avgSelf = avg(duration - coalesce(depTime, 0.0)),   // time in YOUR code
    avgDepCalls = avg(depCalls)
  by operation_Name
| order by avgTotal desc
```

If `avgDependency` dominates, scaling app instances won't help. If `avgSelf` dominates, it's your CPU or GC.

## The order I'd work through

### 1. Remove load — caching is the highest-leverage change

Serving from cache is 100–1000× cheaper than a database query. A 90% hit rate turns 10× traffic into 1.9× database load.

```csharp
builder.Services.AddHybridCache(options =>
{
    options.DefaultEntryOptions = new HybridCacheEntryOptions
    {
        Expiration = TimeSpan.FromMinutes(10),
        LocalCacheExpiration = TimeSpan.FromMinutes(1),   // L1 absorbs the bulk
    };
});
```

```csharp
// Stampede protection is the part hand-rolled caches get wrong: on a cache miss
// under load, 1,000 concurrent requests all query the database. HybridCache
// coalesces them into one.
public Task<Product?> GetAsync(int id, CancellationToken ct)
    => _cache.GetOrCreateAsync($"product:{id}",
        async token => await _repository.FindAsync(id, token),
        cancellationToken: ct);
```

Layer it:
- **Output caching** for identical anonymous responses — the request never reaches your code
- **CDN / Front Door** for static and cacheable content — never reaches your region
- **`ETag` / `304 Not Modified`** — the response body never crosses the network

```csharp
builder.Services.AddOutputCache(options =>
{
    options.AddPolicy("catalogue", policy => policy
        .Expire(TimeSpan.FromMinutes(5))
        .SetVaryByQuery("category", "page"));
});

app.MapGet("/api/products", GetProducts).CacheOutput("catalogue");
```

### 2. Fix async and connection handling — often free capacity

```csharp
// ❌ One of these on a hot path can cap your throughput regardless of instance count
var result = _service.GetAsync().Result;
var items = _db.Orders.ToList();

// ✅
var result = await _service.GetAsync(ct);
var items = await _db.Orders.ToListAsync(ct);
```

**Thread pool starvation is the most common reason an app "can't scale".** Its signature is high queue length with low CPU — you're not compute-bound, you're blocked. Fixing sync-over-async can multiply throughput without adding a single instance.

**Connection pool arithmetic matters here:**

```
20 app instances × Max Pool Size 100 = 2,000 potential connections
Azure SQL (or Postgres max_connections) = 200-ish
→ connection timeouts, which look like an app problem
```

```csharp
// Size the pool deliberately. An I/O-bound API holds a connection only during a query.
"Server=…;Max Pool Size=30;Min Pool Size=5;Connection Timeout=15"
```

For PostgreSQL, add **PgBouncer** in transaction mode — Postgres forks a process per connection, so this is not optional at scale.

### 3. Scale out the app tier

```json
{
  "profiles": [{
    "capacity": { "minimum": "5", "maximum": "40", "default": "8" },
    "rules": [{
      "metricTrigger": {
        "metricName": "HttpQueueLength",   // reacts faster than CPU
        "operator": "GreaterThan", "threshold": 20,
        "timeGrain": "PT1M", "timeWindow": "PT5M", "statistic": "Average"
      },
      "scaleAction": { "direction": "Increase", "type": "ChangeCount", "value": "4", "cooldown": "PT2M" }
    }]
  }]
}
```

**Autoscale can't handle a sudden 10× spike** — metric window + evaluation + provisioning + warm-up is several minutes. So:
- **Raise the minimum instance count** to have headroom, rather than scaling into the spike
- **Scale on a leading indicator** (queue length, requests/instance) not CPU
- **Pre-scale on a schedule** for known events
- **Aggressive scale-out, conservative scale-in** to avoid flapping

Prerequisite: **the app must be stateless.** No in-memory session, no local file dependence, shared Data Protection keys, ARR affinity off.

### 4. Scale the data tier — usually the real constraint

| Technique | When |
|---|---|
| **Query and index tuning** | **Always first** — it's free capacity |
| **Read replicas** | Read-heavy workloads; route reads to a secondary |
| **Scale up** (more vCores) | Simplest; buys headroom quickly |
| **Connection pooling / PgBouncer** | Connection count is the bottleneck |
| **Sharding / partitioning by tenant** | Very large scale; high complexity |
| **CQRS with a read store** | Read and write models diverge; reads need denormalisation |
| **Move hot counters out of the RDBMS** | Redis `INCR` instead of `UPDATE … SET count = count + 1` |

```csharp
// Read/write splitting: send reads to a replica
public sealed class OrderQueryService(
    [FromKeyedServices("readonly")] AppDbContext readContext)
{
    public Task<List<OrderDto>> SearchAsync(OrderQuery query, CancellationToken ct)
        => readContext.Orders.AsNoTracking()
            .Where(...).Select(...).ToListAsync(ct);
}
```

```csharp
// Azure SQL: ApplicationIntent routes to a readable secondary
builder.Services.AddKeyedDbContext<AppDbContext>("readonly", options =>
    options.UseSqlServer(readOnlyConnectionString));   // "…;ApplicationIntent=ReadOnly;"
```

**Caveat to state:** replicas are asynchronously replicated, so reads are eventually consistent. Read-your-own-writes breaks — after a user creates an order, reading it from a replica may 404. Route the immediately-following read to the primary, or handle it in the UI.

### 5. Move work off the request path

```csharp
[HttpPost]
public async Task<IActionResult> CreateOrder(CreateOrderRequest request, CancellationToken ct)
{
    // Only what the user must have synchronously
    var order = await _orders.CreateAsync(request, ct);

    // Everything else becomes a message: email, analytics, warehouse notification,
    // loyalty points, search indexing.
    await _outbox.PublishAsync(new OrderCreated(order.Id), ct);

    return CreatedAtAction(nameof(GetById), new { id = order.Id }, order.ToDto());
}
```

This often cuts response time by more than any infrastructure change, and it lets the slow parts scale independently.

### 6. Shed load gracefully at the limit

The honest answer includes what happens when you *can't* scale enough:

```csharp
builder.Services.AddRateLimiter(options =>
{
    options.AddPolicy("per-user", context => RateLimitPartition.GetTokenBucketLimiter(
        context.User.GetUserId() ?? context.Connection.RemoteIpAddress!.ToString(),
        _ => new TokenBucketRateLimiterOptions
        {
            TokenLimit = 100, TokensPerPeriod = 20,
            ReplenishmentPeriod = TimeSpan.FromSeconds(1), QueueLimit = 0,
        }));

    options.OnRejected = async (context, ct) =>
    {
        context.HttpContext.Response.Headers.RetryAfter = "2";
        context.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
    };
});
```

**Rejecting 5% of requests fast is far better than serving 100% slowly and then collapsing.** Also prioritise: shed non-essential endpoints (reports, exports) before checkout.

### 7. Load test to verify

```bash
# k6 — verify the change actually helped, and find the new ceiling
k6 run --vus 1000 --duration 5m load-test.js
```

Test **at 10× and beyond** to find the breaking point, and watch the whole system — app CPU, database DTU/CPU, connection counts, queue depth, cache hit rate. Don't just check that the API responded.

## The answer

> "I'd measure before scaling anything, because in my experience the app tier is rarely the constraint — it's usually the database, and adding app instances then makes it worse by multiplying connections.
>
> The order I'd work in: first remove load with caching, because a 90% hit rate turns 10× traffic into under 2× database load, and use `HybridCache` so the L1 tier and stampede protection come for free. Second, fix any sync-over-async — thread pool starvation is the most common reason an app can't scale, and its signature is high queue length with low CPU, so fixing it is free throughput. Third, size connection pools deliberately, because instances × pool size is what the database actually sees.
>
> Then horizontal scale-out with autoscaling on queue length rather than CPU, and a raised *minimum* count — autoscale takes minutes and can't catch a sudden 10× spike. On the data tier: query tuning first, then read replicas, accepting that they're eventually consistent so read-your-own-writes needs care.
>
> And I'd include load shedding, because there's always a limit. A rate limiter that rejects 5% quickly with `Retry-After` is much better than serving everyone slowly and then falling over."

@id scn-monolith-to-microservices
@level architect
@tags microservices, migration, strangler-fig, ddd
@source docx:Q10, docx
@q You need to split a large .NET monolith into microservices. How would you decide service boundaries and migrate safely?
@short Boundaries follow business capabilities and DDD bounded contexts, validated by what data and what teams change together — not by technical layers. Migrate incrementally with the strangler fig pattern, extracting the highest-value, most loosely-coupled capability first, and be willing to conclude a modular monolith is the right answer.
@a
## Start by challenging the premise

The most valuable thing you can say first:

> "Before splitting, I'd want to know what problem we're solving. 'Microservices' isn't a goal — independent deployability, independent scaling, or team autonomy are. If the pain is deployment risk, the fix might be better tests and feature flags. If it's one slow module, extract just that. If it's team coordination overhead at 60 engineers, that's a genuine case for service boundaries.
>
> And a **modular monolith** — clear internal module boundaries, separate schemas, no cross-module database access, communication through in-process interfaces — gets you most of the maintainability benefit with none of the distributed-systems cost. It's also the ideal *preparation* for extraction, because the boundaries are already proven."

That reframing is what distinguishes an architect answer from a résumé answer.

## Finding the boundaries

### Business capabilities, not technical layers

```
❌ Technical layers as "services":
   - Data Access Service
   - Business Logic Service
   - Notification Service      ← a shared utility, not a capability
   Result: a distributed monolith. Every feature touches all three.

✅ Business capabilities:
   - Ordering        (place, cancel, track)
   - Inventory       (stock levels, reservations)
   - Payments        (authorise, capture, refund)
   - Shipping        (rates, labels, tracking)
   - Identity        (accounts, authentication)
   Result: most changes are contained in one service.
```

**The test: can a typical feature be delivered by changing one service?** If a "add a discount code" story touches four services, the boundaries are wrong.

### The techniques I'd use

**1. Event storming / domain analysis.** Get domain experts in a room and map the business events chronologically — `OrderPlaced`, `PaymentAuthorised`, `StockReserved`, `ShipmentDispatched`. Clusters of related events with a shared vocabulary reveal **bounded contexts**. The clearest signal is **the same word meaning different things**: a "Customer" in Sales (a lead with a pipeline stage) is not a "Customer" in Shipping (an address and delivery preferences). Those are two contexts, and forcing one shared model is what creates coupling.

**2. Look at what changes together.** Mine the git history:

```bash
# Files that consistently change in the same commits belong together
git log --format=format: --name-only --since=18.months \
  | grep -v '^$' | sort | uniq -c | sort -rn | head -50
```

High co-change coupling across a proposed boundary is a warning; low coupling is a confirmation.

**3. Look at the data.** This is usually the binding constraint. Map which tables are read and written by which modules:

```sql
-- Which modules touch which tables? Use it to find the natural seams.
SELECT
    OBJECT_NAME(d.referencing_id) AS Procedure_,
    d.referenced_entity_name       AS Table_
FROM   sys.sql_expression_dependencies d
WHERE  d.referenced_id IS NOT NULL
ORDER  BY Table_, Procedure_;
```

A table written by five modules is either a genuinely shared concept that needs an owner, or a sign the modules aren't really separate.

**4. Consider team structure (inverse Conway).** Services that span teams generate coordination overhead; services owned end-to-end by one team can move independently. Design boundaries you can actually staff.

**5. Consider scaling and availability needs.** A capability that needs 10× the capacity of everything else, or a stricter availability target, is a candidate on those grounds alone.

## Migrating safely — the strangler fig

```
Phase 0: Modularise in place
  One deployable, clear module boundaries, separate schemas
  ┌────────────────────────────────────────┐
  │ Monolith                               │
  │  [Ordering] [Inventory] [Payments]     │  ← enforce: no cross-module
  │   schema:    schema:     schema:       │     table access, no shared
  │   ordering   inventory   payments      │     entities
  └────────────────────────────────────────┘

Phase 1: Route through a facade
  Client → API Gateway → Monolith
  (all traffic through the gateway, so routing can change without client changes)

Phase 2: Extract ONE service
  Client → Gateway ─┬─▶ Monolith
                    └─▶ Payments Service (new)

Phase 3: Repeat, highest value first
```

### Choosing the first extraction

Pick something that is:
- **Loosely coupled** already — few dependencies in and out
- **High value** — a real scaling, availability or deploy-frequency pain
- **Well understood** — you don't want to discover the domain during a migration
- **Not on the critical path for everything** — so a mistake is survivable

**Do not start with the hardest, most central module.** The first extraction is where you build the platform capabilities — CI/CD templates, observability, service-to-service auth, contract testing. Learn on something forgiving.

### Doing an extraction

```csharp
// Step 1: Define the contract as an interface INSIDE the monolith first.
// This proves the boundary before any network is involved.
public interface IPaymentService
{
    Task<PaymentResult> AuthoriseAsync(AuthoriseRequest request, CancellationToken ct);
    Task<RefundResult> RefundAsync(RefundRequest request, CancellationToken ct);
}

// Step 2: The existing in-process implementation continues to satisfy it.
internal sealed class InProcessPaymentService : IPaymentService { … }

// Step 3: Build the new remote implementation against the SAME interface.
internal sealed class RemotePaymentService(HttpClient http) : IPaymentService
{
    public async Task<PaymentResult> AuthoriseAsync(AuthoriseRequest request, CancellationToken ct)
    {
        var response = await http.PostAsJsonAsync("/payments/authorise", request, ct);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<PaymentResult>(ct))!;
    }
}

// Step 4: Switch with a feature flag, per-percentage. Instant rollback.
builder.Services.AddScoped<IPaymentService>(services =>
{
    var features = services.GetRequiredService<IFeatureManager>();
    return features.IsEnabledAsync("UseRemotePaymentService").GetAwaiter().GetResult()
        ? services.GetRequiredService<RemotePaymentService>()
        : services.GetRequiredService<InProcessPaymentService>();
});
```

**Run both and compare** before cutting over — the "branch by abstraction" plus shadow-comparison technique:

```csharp
// Call both, serve the old result, log discrepancies. Catches behavioural
// differences before they reach a customer.
var legacy = await _inProcess.AuthoriseAsync(request, ct);

if (await _features.IsEnabledAsync("ShadowCompareaPayments"))
{
    _ = Task.Run(async () =>
    {
        try
        {
            var candidate = await _remote.AuthoriseAsync(request, ct);
            if (!candidate.Equivalent(legacy))
                _logger.LogWarning("Shadow mismatch for {RequestId}: legacy={@Legacy} candidate={@Candidate}",
                    request.Id, legacy, candidate);
        }
        catch (Exception ex) { _logger.LogError(ex, "Shadow call failed"); }
    }, CancellationToken.None);
}

return legacy;
```

### Splitting the data — the genuinely hard part

The app split is straightforward; the database split is where migrations fail.

**Step 1 — Logical separation first.** Separate schemas, and forbid cross-schema joins and foreign keys. Enforce it in review and, ideally, with a database user per module that lacks permission on other schemas. **Do this before extracting anything.** If you can't do it, your boundaries are wrong and extraction will fail.

**Step 2 — Replace joins with API calls or data duplication.**

```csharp
// ❌ Before: a join across what will become a service boundary
var orders = await _db.Orders
    .Include(o => o.Customer)          // Customers will belong to another service
    .Where(o => o.Status == status)
    .ToListAsync(ct);

// ✅ After: own the data you need. Denormalise deliberately.
// The order stores the customer name AS AT ORDER TIME — which is more correct
// anyway, since an invoice shouldn't change when a customer renames themselves.
public sealed class Order
{
    public Guid CustomerId { get; set; }
    public string CustomerNameSnapshot { get; set; } = "";   // captured at creation
    public string ShippingAddressSnapshot { get; set; } = "";
}
```

**Framing denormalisation as correctness rather than a compromise is a strong point.** Many "joins" across boundaries are actually temporal bugs in the monolith.

**Step 3 — Distributed transactions become sagas.**

```csharp
// A 2PC transaction across services is not available. Use a saga with compensation.
// Durable Functions, MassTransit sagas, or Dapr Workflow all express this.
[Function(nameof(PlaceOrderSaga))]
public async Task<OrderResult> PlaceOrderSaga([OrchestrationTrigger] TaskOrchestrationContext context)
{
    var order = context.GetInput<OrderRequest>()!;

    var reservation = await context.CallActivityAsync<Reservation>(nameof(ReserveStock), order);

    try
    {
        var payment = await context.CallActivityAsync<Payment>(nameof(AuthorisePayment), order);

        try
        {
            await context.CallActivityAsync(nameof(CreateShipment), new(order, payment));
            return new OrderResult(true, payment.Reference);
        }
        catch
        {
            await context.CallActivityAsync(nameof(RefundPayment), payment);   // compensate
            throw;
        }
    }
    catch
    {
        await context.CallActivityAsync(nameof(ReleaseStock), reservation);     // compensate
        return new OrderResult(false, "Order could not be completed");
    }
}
```

And be honest about the consequence: **you're trading ACID for eventual consistency**, which is a *product* decision. "Your order is confirmed" may become "we're processing your order". Someone in the business needs to agree to that.

**Step 4 — Sync data during transition** using the outbox pattern or CDC (Debezium, SQL Server CDC) so both stores stay current while you cut over gradually.

## The platform capabilities you need first

Extraction fails without these, so build them during the first extraction:

| Capability | Why |
|---|---|
| **Distributed tracing** | "The order failed" is undiagnosable across 8 services without it |
| **Centralised structured logging** | Same reason |
| **CI/CD templates** | 12 hand-maintained pipelines diverge immediately |
| **Contract testing** (Pact) | Independent deploys are only safe if you know you haven't broken a consumer |
| **Service-to-service auth** | Managed identity / mTLS, not shared secrets |
| **Resilience defaults** | Timeouts, retries, circuit breakers as a shared library |
| **A service catalogue** | Ownership, runbooks, dependencies |
| **API versioning strategy** | Consumers won't upgrade in lockstep |

## The risks to name

- **The distributed monolith** — services that must deploy together. Worse than a monolith: same coupling, plus network failures.
- **Chatty boundaries** — a page rendering 40 cross-service calls. Boundaries drawn in the wrong place.
- **Shared database** — the most common failed migration. If two services write the same tables, they're one service.
- **No observability** — debugging becomes archaeology.
- **Big-bang rewrite** — extract incrementally, always with a working system.
- **Underestimating operational cost** — 12 services means 12 pipelines, 12 dashboards, 12 on-call runbooks, and 12 sets of dependency upgrades.

## The answer

> "First I'd challenge whether we need it, and name the modular monolith as a serious alternative — it delivers most of the maintainability benefit without distributed-systems cost, and it's also the right preparation for extraction because it proves the boundaries.
>
> For boundaries: business capabilities via event storming and bounded contexts, validated against what actually changes together in the git history and which modules touch which tables. The test I'd apply is whether a typical feature can be delivered by changing one service.
>
> For migration: strangler fig, behind a gateway, one capability at a time, starting with something loosely coupled and valuable rather than the hardest thing. I'd define the contract as an interface inside the monolith first, build the remote implementation against the same interface, and cut over behind a feature flag with shadow comparison so behavioural differences show up in logs rather than in customer complaints.
>
> The database is the hard part and the reason most of these fail. Logical separation — separate schemas, no cross-schema joins — has to come *before* extraction. Cross-boundary joins become either API calls or deliberate denormalisation, and I'd point out that snapshotting a customer name onto an order is more correct than joining anyway. Distributed transactions become sagas with compensation, which means trading ACID for eventual consistency — and that's a product decision the business has to agree to, not something I can decide in the architecture."

@id scn-high-cpu-low-traffic
@level senior
@tags cpu, profiling, diagnostics
@source docx:Q3
@q Your application shows high CPU usage but low traffic. How would you investigate?
@short High CPU with low traffic means work happening that isn't request-driven: a runaway background job, a tight polling loop, excessive GC, a regex or serialisation hot path, or an infinite retry. Profile to get the actual call stacks rather than guessing.
@a
## The candidates

| Cause | Signature |
|---|---|
| **Excessive GC** | `% Time in GC` > 10%, high Gen2 collections |
| **Background job in a loop** | CPU constant regardless of traffic; often started at a fixed time |
| **Tight polling loop** | `while(true)` with no delay, or a delay that's too short |
| **Infinite retry** | High CPU plus repeated identical log lines / dependency failures |
| **Regex catastrophic backtracking** | CPU spikes tied to specific inputs (ReDoS) |
| **Serialisation on a hot path** | Large payloads; JSON dominates the profile |
| **Lock contention / spin** | High CPU, low throughput, threads in `SpinWait` |
| **Cryptography** | Password hashing (by design), certificate validation, excessive TLS handshakes |
| **A noisy neighbour** | Another app on the same App Service Plan — not your process at all |

## Step 1 — Confirm it's actually your process

```bash
# Kudu SSH / Process Explorer — which process is burning CPU?
dotnet-counters ps
top -b -n 1
```

On App Service, **check what else shares the plan** — other apps and slots consume the same CPU. A load test in a staging slot looks exactly like your production app going mad.

## Step 2 — Counters before dumps

```bash
dotnet-counters monitor --process-id 1234 --refresh-interval 2 \
  --counters System.Runtime,Microsoft.AspNetCore.Hosting
```

```
[System.Runtime]
    cpu-usage (%)                              94
    gc-heap-size (MB)                          1,842
    gen-2-gc-count (count / 1 min)             47      ← very high
    time-in-gc (%)                             38      ← the answer is GC
    threadpool-thread-count                    12
    threadpool-queue-length                    0       ← not starvation
[Microsoft.AspNetCore.Hosting]
    current-requests                           2       ← genuinely low traffic
    requests-per-second                        3
```

That reading diagnoses it in seconds: **38% time in GC with 47 Gen2 collections per minute and only 3 req/s** means something is allocating enormously outside request handling.

Contrast with:
```
    time-in-gc (%)                             2       ← GC is fine
    cpu-usage (%)                              91      ← real compute
```
which points at a compute loop instead.

## Step 3 — Get the call stacks

```bash
# Sample for 30 seconds — gives you a proper CPU profile
dotnet-trace collect --process-id 1234 --duration 00:00:30 \
  --profile cpu-sampling --output /home/LogFiles/cpu.nettrace

# Open cpu.nettrace in PerfView or Visual Studio; look at "Hot Path" / inclusive time
```

Or, if you can't get a shell, **Application Insights Profiler** does exactly this in production with negligible overhead, and it's the answer to give if asked "how, without shell access?".

A quick stack sample from a dump also works:

```bash
dotnet-dump collect --process-id 1234 --type Mini --output /home/LogFiles/mini.dmp
dotnet-dump analyze /home/LogFiles/mini.dmp
```
```
> clrstack -all          # what is every thread doing right now?
> dumpheap -stat         # what's being allocated?
```

Repeat `clrstack -all` on two or three samples — a method that appears in every sample is your hot path.

## Step 4 — The specific fixes

### Runaway background service

```csharp
// ❌ A "delay" that isn't. Burns a core doing nothing.
protected override async Task ExecuteAsync(CancellationToken stoppingToken)
{
    while (!stoppingToken.IsCancellationRequested)
    {
        await ProcessPendingAsync(stoppingToken);
        // No delay at all → spins as fast as the CPU allows when there's no work
    }
}

// ✅ Wait for work rather than polling for it
protected override async Task ExecuteAsync(CancellationToken stoppingToken)
{
    // Best: event-driven. The channel/queue wakes us only when there IS work.
    await foreach (var item in _queue.ReadAllAsync(stoppingToken))
        await ProcessAsync(item, stoppingToken);
}

// ✅ Or, if you must poll, back off when idle
using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
while (await timer.WaitForNextTickAsync(stoppingToken))
{
    var processed = await ProcessPendingAsync(stoppingToken);
    if (processed == 0) await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken);
}
```

Also: **the same background service runs in every instance and every slot.** Ten instances polling a queue every 100ms is 100 queries/second of pure overhead.

### Infinite retry loop

```csharp
// ❌ No cap, no backoff. A permanently-failing dependency pins a core.
while (true)
{
    try { await CallDependencyAsync(ct); break; }
    catch { /* swallow and immediately retry */ }
}

// ✅ Bounded, with backoff, and it eventually gives up
var pipeline = new ResiliencePipelineBuilder()
    .AddRetry(new RetryStrategyOptions
    {
        MaxRetryAttempts = 5,
        BackoffType = DelayBackoffType.Exponential,
        UseJitter = true,
    })
    .Build();

await pipeline.ExecuteAsync(async token => await CallDependencyAsync(token), ct);
```

Retrying a **permanent** failure forever is the version of this I've seen most: a misconfigured connection string, a retry with no attempt cap, and 100% CPU on a service handling no traffic.

### GC pressure

```csharp
// ❌ Allocation-heavy hot path
foreach (var order in orders)
    csv += $"{order.Id},{order.Total}\n";    // a new string per iteration

// ✅
var builder = new StringBuilder();
foreach (var order in orders)
    builder.Append(order.Id).Append(',').Append(order.Total).Append('\n');

// ✅ Better still — stream, don't buffer
await using var writer = new StreamWriter(stream);
await foreach (var order in orders.WithCancellation(ct))
    await writer.WriteLineAsync($"{order.Id},{order.Total}");
```

Check the largest allocators:
```bash
dotnet-counters monitor --process-id 1234 --counters System.Runtime[alloc-rate]
```

### Catastrophic regex backtracking (ReDoS)

```csharp
// ❌ Nested quantifiers: certain inputs take exponential time.
// A 30-character malicious input can pin a core for minutes.
var regex = new Regex(@"^(\w+\s?)+$");

// ✅ Always set a timeout, use compiled + source-generated regex,
//    and avoid nested quantifiers.
[GeneratedRegex(@"^\w+(?:\s\w+)*$", RegexOptions.NonBacktracking, matchTimeoutMilliseconds: 100)]
private static partial Regex NameRegex();
```

`RegexOptions.NonBacktracking` guarantees linear time — the cleanest fix, and worth naming. A `matchTimeout` is the minimum defence for any regex applied to user input.

### Lock contention

```
> clrstack -all
# Many threads in System.Threading.SpinWait.SpinOnce or Monitor.Enter
```

Contention on a hot lock burns CPU in spinning. Reduce the critical section, use `ConcurrentDictionary` instead of `lock` around a `Dictionary`, or partition the lock.

## Step 5 — Prevent recurrence

```csharp
// Instrument background work so it's visible, not invisible
private static readonly Meter Meter = new("Orders.Background");
private static readonly Counter<long> JobRuns = Meter.CreateCounter<long>("background.job.runs");
private static readonly Histogram<double> JobDuration =
    Meter.CreateHistogram<double>("background.job.duration", "ms");

var start = Stopwatch.GetTimestamp();
await ProcessPendingAsync(ct);
JobDuration.Record(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
JobRuns.Add(1);
```

Alert on **CPU high while requests-per-second is low** — that specific combination is exactly this failure mode, and it's not covered by a plain CPU alert.

## The answer

> "High CPU with low traffic means the work isn't request-driven, so I'd look for something running independently of requests. I'd start with `dotnet-counters`, because `time-in-gc` versus `cpu-usage` immediately splits it into a GC problem or a real compute loop — that takes seconds and rules out half the candidates.
>
> Then `dotnet-trace` with CPU sampling, or Application Insights Profiler if I can't get a shell, to get the actual hot path rather than guessing.
>
> The causes I've actually found: a `BackgroundService` with a polling loop and no delay, so it spins whenever there's no work; an unbounded retry against a permanently misconfigured dependency; and GC pressure from string concatenation building a large export. And I'd check whether it's even my process — on App Service, other apps and slots on the same plan share the CPU, so a load test in staging looks identical to a production bug."

@id scn-critical-incident
@level senior
@tags incident-response, postmortem, behavioural
@source docx:Q9, docx
@q Describe a critical production issue you handled. How did you troubleshoot it, find the root cause, and prevent it recurring?
@short Answer with a structured narrative: situation and business impact, how you stabilised first and diagnosed second, the actual root cause, the fix, and the systemic changes that prevent recurrence. Include what the incident revealed about your process, not just the bug.
@a
This is a **behavioural question with a technical core**. Prepare one real story and structure it deliberately. Use STAR, but weight it toward diagnosis and prevention.

## The structure to use

**1. Situation and impact — lead with the business consequence, briefly**

> "Our checkout API started returning 503s during a promotional campaign. About 40% of checkout attempts were failing, for roughly 90 minutes, at peak trading. That's the detail that mattered to everyone else in the room."

Quantify it: users affected, duration, revenue or SLA impact. This shows you understand why it mattered, not just what broke.

**2. Immediate response — stabilise before you diagnose**

This is the part that most distinguishes experienced engineers. Say it explicitly:

> "The first thing I did was **not** debug. I checked whether we'd deployed recently — we had, 40 minutes earlier — and initiated a slot swap back to the previous version while I kept investigating. Restoring service and finding the cause are separate activities, and doing them in that order is the difference between a 90-minute incident and a four-hour one.
>
> I also made sure someone was handling comms — updating the status page and keeping the business informed — so I wasn't being interrupted every five minutes for updates."

**3. Diagnosis — show method, not luck**

> "The rollback didn't fully fix it, which was informative: it meant the deployment was a trigger, not the cause. Application Insights showed the 503s clustered on specific instances, not spread evenly, which pointed at instance-level resource exhaustion rather than a code bug.
>
> The dependency telemetry showed our payment gateway calls timing out in bursts — but the gateway's own status page was green, and their latency from other systems was normal. That combination suggested the problem was on our side of the connection.
>
> The SNAT connection count metric was pegged. The new deployment had introduced a `new HttpClient()` inside a helper method for a fraud-check call. Under campaign traffic that exhausted the SNAT port pool, so *all* outbound calls started failing, including the payment gateway. Rolling back removed the new code path, but the ports were still in `TIME_WAIT` for four minutes, which is why recovery wasn't instant."

Note what this narrative demonstrates: reading the *shape* of the telemetry, using a negative result as evidence, and understanding a platform-level constraint.

**4. Root cause — go past the first answer**

> "The proximate cause was `new HttpClient()` per call. But that's not the root cause — the root cause was that we had no way to catch it. Specifically:
>
> - There was **no load test** in the pipeline, so a change that only fails at scale couldn't be caught pre-production.
> - We had **no alert on SNAT port usage**, so we found out from customers rather than from monitoring.
> - The **code review missed it** because the reviewer had no reason to know that `new HttpClient()` is a platform-level hazard — it's not obviously wrong.
> - **Timeouts were unset**, so the failure mode was slow rather than fast, which turned a contained problem into a cascading one."

Explicitly separating proximate from systemic cause is the single strongest signal in this answer.

**5. The fix — immediate and structural**

> "Immediately: replaced it with `IHttpClientFactory`, set explicit timeouts, and deployed.
>
> Structurally:
> - Added an **analyzer/lint rule** that fails the build on `new HttpClient()`, so this specific class of bug can't recur — that's better than a wiki page nobody reads.
> - Added **private endpoints** for our Azure PaaS dependencies, so that traffic doesn't consume SNAT ports at all, and a **NAT Gateway** for third-party calls to expand the pool.
> - Added **alerts on SNAT connection count** and on circuit-breaker openings.
> - Added a **k6 load test stage** in the pipeline at 3× expected peak for the checkout path.
> - Set **default timeouts and resilience handlers** in a shared library so new HTTP clients are safe by default rather than by remembering."

**6. What it changed about how we worked**

> "The blameless postmortem produced two process changes beyond the technical ones. First, we made 'has this been load tested?' an explicit checklist item for changes to the checkout path. Second, we realised our runbook had no guidance on 'roll back first, diagnose second' — people were reluctant to roll back without understanding the cause. We made that explicit, which shortened our next incident considerably."

## What interviewers are assessing

| Signal | How to show it |
|---|---|
| **Stabilise before diagnose** | Say you rolled back first, explicitly |
| **Systematic diagnosis** | Telemetry-driven, hypotheses tested, negative results used |
| **Root cause depth** | Distinguish proximate from systemic |
| **Prevention over blame** | Guardrails and automation, not "we told people to be careful" |
| **Communication** | Status page, stakeholder updates, delegating comms |
| **Ownership without blame** | "We" and "I", never naming individuals |
| **Learning** | What you'd do differently; what it revealed about the process |

## Practical advice for preparing this

- **Have one story rehearsed** and know its numbers. Vagueness reads as fabrication.
- **Own your part.** If you wrote the bug, say so — it's more credible and it demonstrates the blameless-postmortem mindset you're claiming to have.
- **Don't blame a person or another team.** "The vendor's API was slow" is fine as a *fact*; "the vendor caused an outage" without mentioning that you had no timeout is not.
- **If you haven't handled a *critical* incident**, say so honestly and describe the most serious thing you have handled, plus how you'd approach a critical one. Inventing a story that collapses under follow-up questions is much worse.
- **Be ready for the drill-downs:** "How did you know it was SNAT and not the gateway?", "Why didn't the rollback fix it immediately?", "What would you have done if there'd been no recent deployment?", "How long until you were confident it was resolved?"

## The related question: "tell me about a technical decision that failed"

Same structure, different emphasis. What makes this answer good:

> "We introduced MediatR and a full CQRS structure on a service with about 15 endpoints and no read/write asymmetry. The reasoning was that it would scale as the service grew. In practice it added indirection for no benefit: every simple lookup became a command, a handler, and a validator across three files, and new team members took noticeably longer to become productive.
>
> What I got wrong was designing for a scale we didn't have and couldn't confidently predict. We removed it and went back to injected services with the logic in one place per feature.
>
> What I took from it: I now ask 'what does this pattern *cost* if the growth I'm anticipating doesn't happen?' — because the cost is paid immediately and the benefit is speculative. I still reach for CQRS where reads and writes genuinely diverge, but I need evidence of that divergence, not an expectation of it."

The key is that the lesson is a **transferable decision rule**, not "we shouldn't have used MediatR."
