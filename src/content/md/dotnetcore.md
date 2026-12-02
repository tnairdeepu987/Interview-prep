@id core-di-lifetimes
@level mid
@tags dependency-injection, lifetimes, scoped, singleton
@source pdf:Q134, pdf:Q135, pdf:Q136, docx
@q When would you choose Transient, Scoped or Singleton? What problems can the wrong lifetime cause?
@short Transient: a new instance every resolution — cheap stateless services. Scoped: one per request — DbContext, per-request state. Singleton: one for the app lifetime — caches, HttpClient factories, config. The classic bug is a Singleton capturing a Scoped service, which leaks it for the process lifetime.
@a
| | Transient | Scoped | Singleton |
|---|---|---|---|
| **Instances** | One per resolution | One per request/scope | One per application |
| **Disposed** | End of the containing scope | End of the scope | Application shutdown |
| **Thread-safe required?** | No | No (one request = one thread logically) | **Yes** |
| **Typical** | Lightweight stateless services, validators | `DbContext`, repositories, unit of work, per-request context | Caches, `IHttpClientFactory`, `IOptions`, config, `ILogger<T>` |

```csharp
builder.Services.AddTransient<IOrderValidator, OrderValidator>();
builder.Services.AddScoped<IOrderRepository, OrderRepository>();
builder.Services.AddSingleton<IExchangeRateCache, ExchangeRateCache>();
```

## Why DbContext is Scoped

`AddDbContext<T>()` registers Scoped by default, and that's deliberate:

- **It's not thread-safe.** Concurrent use throws `A second operation was started on this context before a previous operation completed`.
- **It has a change tracker** that accumulates entities. A long-lived context grows without bound and eventually exhausts memory.
- **A request is a natural unit of work.** Everything in one request shares one context, so one `SaveChangesAsync()` commits the whole operation atomically, and entity identity is consistent — load the same order twice and you get the same instance.

## The classic bug: captive dependencies

```csharp
// ❌ A Singleton capturing a Scoped service
public sealed class OrderCache          // registered Singleton
{
    private readonly AppDbContext _db;  // Scoped — captured for the PROCESS lifetime
    public OrderCache(AppDbContext db) => _db = db;
}
```

What actually goes wrong:

1. **A memory leak** — that one `DbContext` and every entity it ever tracked stays alive forever.
2. **Stale data** — the change tracker keeps returning the first-loaded version of each entity.
3. **Concurrency exceptions** — multiple requests use the same non-thread-safe context simultaneously.
4. **A poisoned instance** — one failed operation leaves the context in a broken state permanently, so every subsequent request fails.

**The container catches this** — but only if validation is on:

```csharp
builder.Host.UseDefaultServiceProvider(options =>
{
    options.ValidateScopes = true;    // throws on captive dependencies
    options.ValidateOnBuild = true;   // catches missing registrations at startup
});
```

Both default to **on in Development, off in Production**. Enabling them everywhere converts a subtle runtime leak into a loud startup failure, which is what you want. This is a genuinely valuable thing to recommend.

```
InvalidOperationException: Cannot consume scoped service 'AppDbContext'
from singleton 'OrderCache'.
```

## The correct pattern for a singleton needing scoped services

```csharp
public sealed class OrderCache(IServiceScopeFactory scopeFactory) : IOrderCache
{
    public async Task<Order?> GetAsync(Guid id, CancellationToken ct)
    {
        // Create a scope per operation, dispose it when done.
        await using var scope = scopeFactory.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return await db.Orders.FindAsync([id], ct);
    }
}
```

The same applies to **`BackgroundService`, which is a singleton**:

```csharp
public sealed class OrderCleanupService(
    IServiceScopeFactory scopeFactory, ILogger<OrderCleanupService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(15));

        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            // A FRESH scope per iteration. Reusing one context across iterations
            // accumulates tracked entities until the process dies.
            await using var scope = scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            try
            {
                await db.Orders
                    .Where(o => o.Status == OrderStatus.Abandoned && o.CreatedAt < DateTime.UtcNow.AddDays(-30))
                    .ExecuteDeleteAsync(stoppingToken);
            }
            catch (Exception ex)
            {
                // Don't let one failure kill the loop
                logger.LogError(ex, "Cleanup iteration failed");
            }
        }
    }
}
```

Or use `IDbContextFactory<T>` when a component genuinely needs contexts on its own schedule:

```csharp
builder.Services.AddDbContextFactory<AppDbContext>(o => o.UseSqlServer(connectionString));

public sealed class Importer(IDbContextFactory<AppDbContext> factory)
{
    public async Task ImportAsync(IEnumerable<Order[]> batches, CancellationToken ct)
    {
        foreach (var batch in batches)
        {
            // A fresh context per batch — the change tracker never grows large
            await using var db = await factory.CreateDbContextAsync(ct);
            db.Orders.AddRange(batch);
            await db.SaveChangesAsync(ct);
        }
    }
}
```

## Transient's less-known problem

Transient services **are still tracked by the scope that resolved them** if they implement `IDisposable`:

```csharp
// ❌ A transient IDisposable resolved from the ROOT provider is never disposed
// until the application shuts down — an unbounded leak.
builder.Services.AddTransient<IExpensiveResource, ExpensiveResource>();

var resource = app.Services.GetRequiredService<IExpensiveResource>();   // root scope!
```

Resolve from a scope, not the root provider:

```csharp
await using var scope = app.Services.CreateAsyncScope();
var resource = scope.ServiceProvider.GetRequiredService<IExpensiveResource>();
```

Transient is also the wrong choice for anything expensive to construct — you pay the cost on every injection, and a service injected into five collaborators in one request is built five times.

## How the lifetimes compose

The rule: **a service can only depend on something with an equal or longer lifetime.**

```
Singleton  →  Singleton                 ✅
Singleton  →  Scoped / Transient        ❌ captive dependency
Scoped     →  Singleton / Scoped        ✅
Scoped     →  Transient                 ✅ (transient lives as long as the scope)
Transient  →  anything                  ✅
```

## Choosing, in practice

| Situation | Lifetime | Why |
|---|---|---|
| `DbContext`, repositories, unit of work | **Scoped** | Not thread-safe; request is the unit of work |
| Current-user / current-tenant accessor | **Scoped** | Per-request data |
| MediatR handlers, validators | **Transient** or Scoped | Stateless, cheap |
| In-memory cache, config, `HttpClient` factory | **Singleton** | Shared state, expensive to build |
| Anything holding mutable shared state | **Singleton** + explicit thread safety | And use `ConcurrentDictionary`/`Interlocked`, not `lock` around a `Dictionary` |
| Stateless helper with no dependencies | **Singleton** | Cheapest; nothing to leak |

## A subtlety worth mentioning

**Singleton state must be thread-safe, and people forget this because nothing fails in testing:**

```csharp
// ❌ A singleton with an unsynchronised Dictionary. Under concurrency this can
// corrupt the internal buckets and cause an infinite loop on read — a hung
// thread at 100% CPU that's very hard to diagnose.
public sealed class RateCache
{
    private readonly Dictionary<string, decimal> _rates = new();
    public void Set(string key, decimal rate) => _rates[key] = rate;
}

// ✅
private readonly ConcurrentDictionary<string, decimal> _rates = new();
```

> "My default is Scoped for anything touching the database or per-request state, Singleton for caches and expensive-to-construct clients, and Transient for stateless helpers. The bug I look for in reviews is a Singleton — including any `BackgroundService` — holding a `DbContext`, because it leaks memory, serves stale data, and eventually throws concurrency errors that look unrelated. I'd also turn on `ValidateScopes` and `ValidateOnBuild` in every environment, so that becomes a startup failure rather than a slow production leak."

@id core-request-pipeline
@level mid
@tags middleware, pipeline, request-lifecycle
@source pdf:Q91, pdf:Q92, docx
@q Can you explain the complete ASP.NET Core request lifecycle and middleware pipeline? Why does middleware order matter?
@short Kestrel receives the request and builds an HttpContext, which passes through the middleware pipeline — each component can act before and after calling next(). Routing selects an endpoint, authentication and authorization run, then the endpoint executes. Order matters because each middleware wraps everything registered after it.
@a
## The full path

```
1.  Kestrel accepts the TCP connection, parses HTTP, builds HttpContext
2.  The middleware pipeline runs (in registration order)
3.  Routing matches the request to an endpoint
4.  Authentication populates HttpContext.User
5.  Authorization evaluates policies from endpoint metadata
6.  The endpoint executes:
      • Controllers → filters → model binding → validation → action → result
      • Minimal API → endpoint filters → handler
7.  The result is serialised to the response body
8.  The response unwinds back OUT through the middleware, in reverse
9.  Kestrel writes it to the socket
```

The mental model that makes this click: **the pipeline is a set of nested Russian dolls, not a queue.** Each middleware wraps everything registered after it.

```csharp
app.Use(async (context, next) =>
{
    // ── Everything here runs on the way IN ──
    var start = Stopwatch.GetTimestamp();

    await next(context);          // ← everything registered AFTER this runs here

    // ── Everything here runs on the way OUT ──
    var elapsed = Stopwatch.GetElapsedTime(start);
    // ⚠️ You CANNOT set headers here if the response has already started
    logger.LogInformation("{Method} {Path} → {Status} in {Ms}ms",
        context.Request.Method, context.Request.Path,
        context.Response.StatusCode, elapsed.TotalMilliseconds);
});
```

## The canonical order, and what breaks if you get it wrong

```csharp
var app = builder.Build();

// 1. Exception handling FIRST — it must wrap everything downstream
app.UseExceptionHandler();
app.UseStatusCodePages();

// 2. HSTS and HTTPS redirection — before anything reads the body
app.UseHsts();
app.UseHttpsRedirection();

// 3. Forwarded headers — before anything reads the scheme or client IP
app.UseForwardedHeaders();

// 4. Static files — short-circuits, so it skips all the auth work below
app.UseStaticFiles();

// 5. Routing — selects the endpoint and makes its metadata available
app.UseRouting();

// 6. CORS — after routing (needs endpoint metadata), before auth
app.UseCors("spa");

// 7. Authentication — sets HttpContext.User
app.UseAuthentication();

// 8. Authorization — needs both User (step 7) and endpoint metadata (step 5)
app.UseAuthorization();

// 9. Rate limiting — after auth if partitioning by user
app.UseRateLimiter();

// 10. Response caching / output caching
app.UseOutputCache();

// 11. Endpoints — the terminal middleware
app.MapControllers();
```

The failures each misordering causes:

| Mistake | Result |
|---|---|
| `UseAuthorization` before `UseAuthentication` | `HttpContext.User` is empty — every request appears anonymous, so `[Authorize]` always 401s |
| `UseAuthentication`/`UseAuthorization` before `UseRouting` | No endpoint metadata, so `[Authorize]` attributes are invisible and **not enforced** |
| `UseExceptionHandler` late | Exceptions from earlier middleware escape and return a raw 500 with a stack trace |
| `UseCors` after `UseAuthorization` | Preflight `OPTIONS` gets 401 instead of the CORS headers |
| `UseStaticFiles` after auth | Every image and CSS file runs full JWT validation — pure waste |
| `UseForwardedHeaders` late | `Request.Scheme` is `http` behind a TLS-terminating proxy, so redirects and cookie `Secure` flags break |
| `UseHttpsRedirection` after something that writes | The redirect never happens |

**The `UseRouting` one is a security issue, not just a bug** — auth middleware placed before routing silently fails to enforce endpoint-level `[Authorize]`, so protected endpoints become public. Worth calling out specifically.

## The three ways to write middleware

```csharp
// 1. Inline — fine for small, one-off concerns
app.Use(async (context, next) =>
{
    context.Response.Headers["X-Correlation-Id"] = Activity.Current?.TraceId.ToString();
    await next(context);
});

// 2. Convention-based — a plain class. Constructed ONCE (effectively singleton),
//    so constructor-inject only singletons; take scoped services as Invoke parameters.
public sealed class CorrelationMiddleware
{
    private readonly RequestDelegate _next;
    public CorrelationMiddleware(RequestDelegate next) => _next = next;

    // Scoped services can be injected HERE, per request
    public async Task InvokeAsync(HttpContext context, ICurrentUser currentUser, ILogger<CorrelationMiddleware> logger)
    {
        using (logger.BeginScope(new Dictionary<string, object>
        {
            ["CorrelationId"] = context.TraceIdentifier,
            ["UserId"] = currentUser.Id ?? "anonymous",
        }))
        {
            await _next(context);
        }
    }
}
app.UseMiddleware<CorrelationMiddleware>();

// 3. Factory-based — IMiddleware. Activated per request, so scoped
//    constructor injection works normally. Must be registered in DI.
public sealed class TenantResolutionMiddleware(ITenantStore tenants, ICurrentTenant currentTenant)
    : IMiddleware
{
    public async Task InvokeAsync(HttpContext context, RequestDelegate next)
    {
        var host = context.Request.Host.Host;
        var tenant = await tenants.FindByHostAsync(host, context.RequestAborted);

        if (tenant is null)
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;                       // short-circuit: don't call next
        }

        currentTenant.Set(tenant);
        await next(context);
    }
}
builder.Services.AddScoped<TenantResolutionMiddleware>();
app.UseMiddleware<TenantResolutionMiddleware>();
```

**The convention-based lifetime gap is a real bug source:** injecting a `DbContext` into a convention-based middleware's constructor gives you one context for the whole application, with all the captive-dependency problems. Either take it as an `InvokeAsync` parameter, or use `IMiddleware`.

## Use vs Run vs Map

```csharp
app.Use(async (context, next) => { … await next(context); });  // can continue
app.Run(async context => { await context.Response.WriteAsync("Terminal"); });  // never continues

app.Map("/admin", admin =>            // a branch with its own pipeline
{
    admin.UseMiddleware<AdminAuditMiddleware>();
    admin.Run(async context => { … });
});

app.MapWhen(context => context.Request.Headers.ContainsKey("X-Api-Key"),
    branch => branch.UseMiddleware<ApiKeyMiddleware>());
```

## The critical constraint: headers lock once the response starts

```csharp
// ❌ Throws: "Headers are read-only, response has already started."
app.Use(async (context, next) =>
{
    await next(context);
    context.Response.Headers["X-Duration"] = elapsed.ToString();   // too late
});

// ✅ Register a callback that fires just before the first byte is written
app.Use(async (context, next) =>
{
    var start = Stopwatch.GetTimestamp();

    context.Response.OnStarting(() =>
    {
        context.Response.Headers["X-Duration"] =
            Stopwatch.GetElapsedTime(start).TotalMilliseconds.ToString("F1");
        return Task.CompletedTask;
    });

    await next(context);
});
```

`OnStarting` and `OnCompleted` are the correct hooks, and knowing they exist is a good practical signal.

## Where filters fit

Middleware runs for **every** request, including static files and health checks, and knows nothing about MVC. **Filters** run inside the endpoint, after model binding, and can see the controller, action, arguments and `ModelState`.

The decision rule: **does the concern need to know which action is running or the bound model? Then it's a filter. Is it about HTTP and should apply to everything? Then it's middleware.**

@id core-hosted-service
@level mid
@tags ihostedservice, backgroundservice, hosting
@source pdf:Q79, pdf:Q80, docx
@q What is IHostedService, what is a typical use case, and how does graceful shutdown work?

@id core-webapplicationbuilder
@level mid
@tags hosting, startup, configuration
@source pdf:Q78
@q What is WebApplicationBuilder, and how does it simplify host and app configuration?

@id core-project-types
@level mid
@tags project-types, hosting
@source pdf:Q76
@q What are the main ASP.NET Core web project types?

@id core-controller-lifecycle
@level mid
@tags controllers, lifecycle
@source pdf:Q84
@q Explain the lifecycle of a controller in ASP.NET Core — when is it created and disposed?

@id core-controller-exceptions
@level mid
@tags exceptions, filters, controllers
@source pdf:Q85
@q How can you handle exceptions globally for all controllers?

@id core-minimal-api-security
@level mid
@tags minimal-api, authorization
@source pdf:Q87, pdf:Q88, pdf:Q89
@q How do you secure Minimal API endpoints, implement versioning, and what filters do Minimal APIs support?

@id core-middleware-types
@level senior
@tags middleware, imiddleware, factory
@source pdf:Q93
@q What is the difference between convention-based and factory-based middleware?

@id core-middleware-exceptions
@level mid
@tags middleware, error-handling
@source pdf:Q94
@q How do you handle exceptions globally using middleware?

@id core-filter-types
@level senior
@tags filters, ordering, scopes
@source pdf:Q95, pdf:Q96, pdf:Q97, pdf:Q98
@q Name the main types of filters in ASP.NET Core. How do you control their order, what are filter scopes, and how is precedence resolved?

@id core-options-pattern
@level mid
@tags configuration, options-pattern
@source pdf:Q119
@q What is the options pattern, and why is it preferred over reading IConfiguration directly?

@id core-options-variants
@level senior
@tags configuration, ioptions, ioptionsmonitor
@source pdf:Q120
@q What is the difference between IOptions<T>, IOptionsSnapshot<T> and IOptionsMonitor<T>?

@id core-options-validation
@level mid
@tags configuration, validation
@source pdf:Q121
@q How do you validate configuration bound to a class, and fail fast at startup?

@id core-secure-config
@level mid
@tags configuration, secrets, key-vault
@source pdf:Q122, docx
@q How do you secure sensitive configuration values such as API keys and connection strings? How do you manage configuration across environments?

@id core-structured-logging
@level mid
@tags logging, structured-logging, serilog
@source pdf:Q127, pdf:Q131, docx
@q What is structured logging and why should you use it? How do you handle logging and log-file rotation in .NET Core?

@id core-log-scopes
@level senior
@tags logging, scopes, correlation
@source pdf:Q128
@q What are scopes in ASP.NET Core logging, and how do you use them?

@id core-efcore-logging
@level mid
@tags logging, ef-core, diagnostics
@source pdf:Q129
@q How do you enable logging for EF Core database commands?

@id core-log-aggregation
@level senior
@tags logging, observability, production
@source pdf:Q130
@q How do you implement log aggregation and monitoring for production environments?

@id core-health-checks
@level mid
@tags health-checks, liveness, readiness
@source pdf:Q132, pdf:Q133
@q What is the difference between a liveness probe and a readiness probe, and how do you implement a custom health check?

@id core-circular-dependencies
@level senior
@tags dependency-injection, circular-dependencies
@source pdf:Q137
@q How do you handle circular dependencies in DI?

@id core-conditional-di
@level senior
@tags dependency-injection, keyed-services
@source pdf:Q138
@q How would you implement conditional dependency resolution based on configuration?

@id core-kestrel
@level mid
@tags kestrel, hosting, iis
@source docx
@q What is Kestrel and how does it work in ASP.NET Core? How do you deploy an ASP.NET Core app in IIS versus Kestrel?

@id core-signalr
@level senior
@tags signalr, real-time, websockets
@source pdf:Q49
@q How does real-time communication with SignalR work, and what do you need to consider when scaling it out?

@id core-response-compression
@level mid
@tags compression, performance
@source pdf:Q46
@q How does response compression work in ASP.NET Core, and what are the security considerations?

@id core-static-files
@level mid
@tags static-files, hosting
@source pdf:Q54
@q How do you serve and secure static files in ASP.NET Core?
