@id arch-microservice-communication
@level senior
@tags microservices, messaging, resilience
@source docx:Q2, docx:Q7, docx
@q How should microservices communicate? What should happen when one service becomes unavailable?
@short Synchronously with HTTP or gRPC when the caller needs an immediate answer, asynchronously with a message broker when it doesn't. Prefer async — it removes the temporal coupling. When a dependency is down: timeouts, circuit breakers, fallbacks, and queueing the work rather than failing the user.
@a
## The two styles

| | Synchronous (HTTP / gRPC) | Asynchronous (Service Bus / Kafka / RabbitMQ) |
|---|---|---|
| **Coupling** | Temporal — both must be up | Only the broker must be up |
| **Consistency** | Immediate | Eventual |
| **Failure impact** | Cascades to the caller | Absorbed by the queue |
| **Latency** | Caller waits | Fire and forget |
| **Complexity** | Low | Higher — ordering, duplicates, DLQ |
| **Debuggability** | Easy — a request/response pair | Harder, needs tracing |
| **Best for** | Queries the user is waiting on | Commands, events, notifications |

**The default should be async**, and the reason is temporal coupling. If placing an order synchronously calls Inventory, Pricing, Fraud and Notifications, your availability is the *product* of five services' availability. At 99.9% each that's 99.5% — about 3.6 hours of downtime a month you didn't choose.

```csharp
// ❌ Four synchronous hops. Any one being down fails the order.
public async Task<Order> PlaceOrderAsync(CreateOrderRequest request, CancellationToken ct)
{
    await _inventory.ReserveAsync(request.Items, ct);
    var price = await _pricing.CalculateAsync(request, ct);
    await _fraud.CheckAsync(request, ct);
    var order = await _repository.CreateAsync(request, price, ct);
    await _notifications.SendConfirmationAsync(order, ct);   // does the user need this NOW?
    return order;
}

// ✅ Only what must be synchronous is. Everything else becomes an event.
public async Task<Order> PlaceOrderAsync(CreateOrderRequest request, CancellationToken ct)
{
    // Fraud and pricing genuinely gate the decision — keep them sync, with resilience.
    var price = await _pricing.CalculateAsync(request, ct);
    var fraudResult = await _fraud.CheckAsync(request, ct);
    if (fraudResult.IsBlocked) throw new OrderRejectedException(fraudResult.Reason);

    // The order and the outbox message commit in ONE transaction.
    await using var transaction = await _db.Database.BeginTransactionAsync(ct);

    var order = await _repository.CreateAsync(request, price, ct);
    _db.OutboxMessages.Add(OutboxMessage.For(new OrderPlaced(order.Id, order.Items)));

    await _db.SaveChangesAsync(ct);
    await transaction.CommitAsync(ct);

    // Inventory reservation and notification happen from the event. Inventory being
    // down delays fulfilment; it no longer fails the customer's request.
    return order;
}
```

## The transactional outbox — the pattern to name

The **dual-write problem**: you can't atomically write to your database *and* publish to a broker. Either can succeed while the other fails, leaving inconsistent state.

The outbox solves it: write the message into your own database, in the same transaction as the business change. A separate process reads the outbox and publishes.

```csharp
public sealed class OutboxPublisher(
    IServiceScopeFactory scopeFactory, ServiceBusSender sender, ILogger<OutboxPublisher> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));

        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            await using var scope = scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();

            // FOR UPDATE SKIP LOCKED (Postgres) or READPAST (SQL Server) lets
            // multiple publisher instances run without contending.
            var pending = await db.OutboxMessages
                .Where(m => m.ProcessedAt == null)
                .OrderBy(m => m.OccurredAt)
                .Take(50)
                .ToListAsync(stoppingToken);

            foreach (var message in pending)
            {
                try
                {
                    await sender.SendMessageAsync(new ServiceBusMessage(message.Payload)
                    {
                        // At-least-once from the outbox + dedup at the consumer = effectively once
                        MessageId = message.Id.ToString(),
                        Subject = message.Type,
                        CorrelationId = message.CorrelationId,
                    }, stoppingToken);

                    message.ProcessedAt = DateTime.UtcNow;
                }
                catch (Exception ex)
                {
                    message.Attempts++;
                    message.LastError = ex.Message;
                    logger.LogError(ex, "Failed to publish outbox message {Id}", message.Id);
                    break;   // stop the batch; retry next tick
                }
            }

            await db.SaveChangesAsync(stoppingToken);
        }
    }
}
```

This gives **at-least-once** delivery, which combined with idempotent consumers gives you effectively-once processing. Guaranteeing exactly-once across a network is not possible; saying so is a good signal.

## When a service is unavailable

```csharp
builder.Services.AddHttpClient<IPricingClient, PricingClient>(client =>
    {
        client.BaseAddress = new Uri("https://pricing-service");
        client.Timeout = TimeSpan.FromSeconds(10);
    })
    .AddResilienceHandler("pricing", pipeline => pipeline
        .AddTimeout(TimeSpan.FromSeconds(8))              // total across retries
        .AddRetry(new HttpRetryStrategyOptions
        {
            MaxRetryAttempts = 2,
            BackoffType = DelayBackoffType.Exponential,
            UseJitter = true,
        })
        .AddCircuitBreaker(new HttpCircuitBreakerStrategyOptions
        {
            FailureRatio = 0.5,
            MinimumThroughput = 10,
            SamplingDuration = TimeSpan.FromSeconds(30),
            BreakDuration = TimeSpan.FromSeconds(15),
        })
        .AddTimeout(TimeSpan.FromSeconds(3)));            // per attempt
```

The layered response, in order:

1. **Timeout** — bound the damage. Without it, their slowness becomes your outage.
2. **Retry** transient faults only, with backoff and jitter. Never retry 4xx.
3. **Circuit breaker** — once it's clearly down, fail in milliseconds instead of holding a thread for each 3-second timeout. This is what stops a cascading failure.
4. **Fallback** — cached or default data, where the business allows it.
5. **Bulkhead** — a concurrency limit per dependency, so one slow service can't consume every thread.
6. **Queue the work** — the architectural fix. If it doesn't need to be synchronous, it shouldn't be.
7. **Degrade the feature, not the request** — return the order without the loyalty-points preview rather than failing the order.

And be explicit that **the answer depends on whether the dependency is hard or soft**. Pricing is hard — you can't take an order without a price. Notifications are soft — queue them. Classifying dependencies is the actual design work.

## Service discovery and the mesh

- **Container Apps / AKS** give you DNS-based internal discovery, so services call each other by name over the internal network with mTLS.
- **`Microsoft.Extensions.ServiceDiscovery`** (.NET Aspire) resolves logical names to endpoints from configuration:

```csharp
builder.Services.AddServiceDiscovery();
builder.Services.AddHttpClient<IPricingClient, PricingClient>(client =>
    client.BaseAddress = new Uri("https+http://pricing-service"));
```

- **Dapr** provides service invocation, pub/sub and state as sidecar building blocks — worth naming as an alternative to hand-rolling all of this.

## Distributed tracing is a prerequisite

With more than three services, "the order failed" is undiagnosable without end-to-end traces:

```csharp
builder.Services.AddOpenTelemetry()
    .ConfigureResource(r => r.AddService("orders-api"))
    .WithTracing(tracing => tracing
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddSqlClientInstrumentation()
        .AddSource("Orders.*")
        .AddAzureMonitorTraceExporter())
    .WithMetrics(metrics => metrics
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation()
        .AddRuntimeInstrumentation());
```

W3C trace-context propagates automatically across HTTP; for messaging you must **propagate the trace context in message headers** yourself or the trace breaks at the queue — a detail that catches people out.

@id arch-cqrs
@level senior
@tags cqrs, mediator, patterns
@source docx:Q8, pdf:Q179, pdf:Q181
@q What is CQRS? When does it genuinely add value versus being overengineering? How would you implement the Mediator pattern without a third-party library?

@id arch-clean-architecture
@level architect
@tags clean-architecture, vertical-slice, ddd
@source docx
@q How would you architect a highly scalable .NET application using Clean Architecture or Vertical Slice Architecture? Explain your decisions around domain boundaries, dependency inversion and maintainability.

@id arch-multi-tenancy
@level architect
@tags multi-tenancy, saas, isolation
@source docx, docx
@q How would you design a multi-tenant SaaS application with ASP.NET Core and EF Core? Cover tenant isolation, database strategy, caching, migrations, and preventing cross-tenant data leakage.

@id arch-payment-gateway
@level architect
@tags system-design, payments, solid
@source docx:Q3
@q How would you design a payment gateway using .NET Core and Web API? Which SOLID principles would you apply?

@id arch-scalable-web-api
@level senior
@tags system-design, scalability
@source docx, docx
@q How would you design a highly scalable .NET Web API? What happens when your API receives 10,000 concurrent requests?

@id arch-microservices-vs-monolith
@level architect
@tags microservices, modular-monolith, trade-offs
@source docx:Q6
@q Microservices versus modular monolith — how do you decide? Why did you choose microservices, and what problem did they solve?

@id arch-load-capacity
@level architect
@tags capacity-planning, load-testing
@source docx:Q5
@q How do you manage load in a large enterprise application? How do you determine how many users the system can support?

@id arch-messaging-millions
@level architect
@tags messaging, throughput, system-design
@source docx:Q7
@q How would you design a system that processes millions of messages per day?

@id arch-whiteboard-architecture
@level senior
@tags communication, architecture, behavioural
@source docx, docx
@q Can you explain your entire project's architecture on a whiteboard, without opening your code? Walk through the request and data flow, responsibilities, and major technical decisions.

@id arch-httpclient-factory
@level mid
@tags httpclient, httpclientfactory, sockets
@source pdf:Q186, pdf:Q187, pdf:Q188
@q What happens if you create a new HttpClient for every API call? What is HttpClientFactory, and what is the difference between a typed and a named client?

@id arch-polly
@level senior
@tags polly, resilience, retry, circuit-breaker
@source pdf:Q191, pdf:Q192, pdf:Q193, pdf:Q194
@q What is Polly, and how do you implement retry, circuit-breaker and fallback strategies with HttpClientFactory?

@id arch-delegating-handler
@level senior
@tags delegatinghandler, httpclient, cross-cutting
@source pdf:Q190, pdf:Q195
@q What is a DelegatingHandler, what are the common use cases, and how do you handle authentication and token refresh for outgoing requests?

@id arch-refit
@level mid
@tags refit, http-clients, code-generation
@source pdf:Q189
@q What is Refit, and how do you define an API interface using it?

@id arch-otel-pillars
@level senior
@tags opentelemetry, observability, tracing
@source pdf:Q196, pdf:Q197, pdf:Q198
@q What are the three pillars of observability in OpenTelemetry? What is the Collector, and what are spans and traces?

@id arch-otel-context-propagation
@level senior
@tags opentelemetry, baggage, distributed-tracing
@source pdf:Q199, pdf:Q202
@q How do you handle distributed context propagation and baggage between microservices? What are trace links and when are they useful?

@id arch-otel-sampling
@level senior
@tags opentelemetry, sampling, cardinality
@source pdf:Q200, pdf:Q203
@q Explain sampling in OpenTelemetry and why you'd use different strategies. How do you handle high-cardinality data in metrics?

@id arch-custom-metrics
@level senior
@tags metrics, counters, histograms
@source pdf:Q201
@q How do you create custom metrics — counters and histograms — in .NET?

@id arch-background-services
@level mid
@tags backgroundservice, hosted-service, scheduling
@source pdf:Q172, pdf:Q173, pdf:Q174
@q What is a background service in ASP.NET Core, how does it differ from IHostedService, and what happens on an unhandled exception?

@id arch-quartz
@level senior
@tags quartz, scheduling, cron
@source pdf:Q175, pdf:Q176
@q How do you schedule recurring tasks with Quartz.NET and cron expressions, and how do you inject dependencies into Quartz jobs?

@id arch-distributed-scheduling
@level architect
@tags scheduling, distributed-locks, leader-election
@source pdf:Q177, pdf:Q178
@q How do you avoid running the same scheduled job multiple times across instances? How would you architect distributed scheduling across multiple servers?

@id arch-masstransit
@level senior
@tags masstransit, sagas, message-broker
@source pdf:Q182, pdf:Q183, pdf:Q184, pdf:Q185
@q What is MassTransit, how do you configure it with a broker, how do you define and consume messages, and what are sagas and retry policies?

@id arch-mediatr-notifications
@level mid
@tags mediatr, notifications, pipeline-behaviours
@source pdf:Q180
@q How do you send and handle notifications using MediatR, and what are pipeline behaviours used for?

@id arch-deployment-types
@level mid
@tags deployment, self-contained, runtime-identifier
@source pdf:Q204, pdf:Q205, pdf:Q206
@q What is the difference between framework-dependent and self-contained deployment? How do you publish for a specific runtime and configure environment-specific appsettings?

@id arch-dockerfile
@level mid
@tags docker, multi-stage-build, image-size
@source pdf:Q207, pdf:Q208, pdf:Q209, pdf:Q210
@q How do you write a Dockerfile for an ASP.NET Core app? What is a multi-stage build, how do you optimise image size, and how do you pass configuration in?

@id arch-docker-compose
@level mid
@tags docker-compose, health-checks, local-dev
@source pdf:Q211, pdf:Q212
@q How do you configure a Docker Compose file for an ASP.NET Core app with PostgreSQL and Redis, including health checks?

@id arch-aspire
@level senior
@tags aspire, local-development, orchestration
@source pdf:Q213, pdf:Q214, pdf:Q215
@q What is .NET Aspire, how does it simplify local development, and how do you deploy an Aspire application and configure its observability?

@id arch-rate-limiting-design
@level senior
@tags rate-limiting, distributed, api-design
@source pdf:Q47, docx:Q1
@q How would you implement rate limiting across multiple instances so the limit is global rather than per-instance?

@id arch-enterprise-migration
@level architect
@tags migration, modernisation, dotnet-framework
@source docx:Q3
@q You are leading the modernisation of a 20-million-line .NET Framework application into cloud-native .NET microservices across 25 countries. What migration strategy would you recommend while ensuring zero business disruption?

@id arch-incident-response-scale
@level architect
@tags incident-response, aks, rollback
@source docx:Q2
@q A failed deployment across 1,500 microservices on AKS causes a six-hour outage with major business impact. What would be your incident response, rollback and recovery strategy?

@id arch-change-failure-rate
@level architect
@tags dora-metrics, cicd, quality-engineering
@source docx:Q4
@q Your organisation executes 50,000 deployments annually but the change failure rate has risen from 3% to 18%. How would you redesign the CI/CD pipeline, release governance and quality engineering practices?

@id arch-security-remediation
@level architect
@tags security, vulnerability-management, prioritisation
@source docx:Q6
@q A security assessment identifies 450 critical vulnerabilities across enterprise .NET applications. How would you prioritise remediation while maintaining delivery commitments?

@id arch-executive-kpis
@level architect
@tags kpis, dora, leadership
@source docx:Q9
@q Which executive KPIs would you present monthly to measure application performance, deployment frequency, MTTR, change failure rate, cloud cost, security compliance and platform availability?

@id arch-ecommerce-peak
@level architect
@tags scalability, system-design, peak-load
@source docx:Q7
@q Your e-commerce platform degrades during peak sales, with CPU above 98% and database latency over 2 seconds. How would you redesign the architecture for scalability and resilience?

@id arch-ai-enabled-platform
@level architect
@tags azure-openai, event-driven, kafka, semantic-kernel
@source docx:Q8
@q Your organisation plans to integrate Azure OpenAI, Semantic Kernel, AI agents, event-driven architecture, Redis, Kafka and Service Bus into existing .NET applications. How would you design an enterprise-grade AI-enabled solution?

@id arch-hundred-day-plan
@level architect
@tags leadership, transformation, behavioural
@source docx:Q10
@q If you joined tomorrow as a senior .NET developer or architect, what would your 100-day engineering transformation roadmap look like, and what measurable outcomes would you commit to?

@id arch-team-leadership
@level architect
@tags leadership, mentoring, behavioural
@source docx:Q12
@q How many team members have you managed or technically led, and how do you approach technical leadership and mentoring?
