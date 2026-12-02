@id af-triggers-bindings
@level mid
@tags triggers, bindings, fundamentals
@source extra
@q What are triggers and bindings in Azure Functions?
@short A trigger is what causes a function to run — exactly one per function. Bindings are declarative connections to data: input bindings supply data, output bindings write it, and you can have many. Together they remove most of the SDK plumbing you'd otherwise write.
@a
## The distinction

- **Trigger** — the event that invokes the function. **Exactly one per function.** It also usually supplies the payload.
- **Binding** — a declarative data connection. **Zero or more**, input and/or output. No trigger semantics; just data in and out.

## The common triggers

```csharp
// HTTP — an API endpoint
[Function("GetOrder")]
public async Task<HttpResponseData> GetOrder(
    [HttpTrigger(AuthorizationLevel.Function, "get", Route = "orders/{id:guid}")]
    HttpRequestData request,
    Guid id,
    CancellationToken ct)
{
    var order = await _orders.FindAsync(id, ct);
    var response = request.CreateResponse(order is null ? HttpStatusCode.NotFound : HttpStatusCode.OK);
    if (order is not null) await response.WriteAsJsonAsync(order, ct);
    return response;
}

// Timer — a scheduled job (NCRONTAB: sec min hour day month day-of-week)
[Function("NightlyReconciliation")]
public async Task Reconcile(
    [TimerTrigger("0 0 2 * * *")] TimerInfo timer,   // 02:00 daily
    CancellationToken ct)
{
    if (timer.IsPastDue)
        _logger.LogWarning("Timer is past due — a previous run may have been missed.");

    await _reconciliation.RunAsync(ct);
}

// Service Bus queue — the workhorse for reliable async processing
[Function("ProcessOrder")]
public async Task ProcessOrder(
    [ServiceBusTrigger("orders", Connection = "ServiceBusConnection")]
    ServiceBusReceivedMessage message,
    ServiceBusMessageActions actions,
    CancellationToken ct)
{
    try
    {
        var order = message.Body.ToObjectFromJson<OrderMessage>();
        await _orders.ProcessAsync(order, ct);
        await actions.CompleteMessageAsync(message, cancellationToken: ct);
    }
    catch (ValidationException ex)
    {
        // Permanently invalid — dead-letter immediately rather than retrying 10 times
        await actions.DeadLetterMessageAsync(message,
            deadLetterReason: "ValidationFailed",
            deadLetterErrorDescription: ex.Message,
            cancellationToken: ct);
    }
}

// Blob — react to an upload (Event Grid source is strongly preferred; see below)
[Function("ProcessUpload")]
public async Task ProcessUpload(
    [BlobTrigger("uploads/{name}", Source = BlobTriggerSource.EventGrid, Connection = "Storage")]
    Stream content,
    string name,
    CancellationToken ct)
    => await _importer.ImportAsync(name, content, ct);

// Cosmos DB change feed
[Function("OnOrderChanged")]
public async Task OnOrderChanged(
    [CosmosDBTrigger(
        databaseName: "shop", containerName: "orders",
        Connection = "CosmosConnection",
        LeaseContainerName = "leases", CreateLeaseContainerIfNotExists = true)]
    IReadOnlyList<OrderDocument> changes,
    CancellationToken ct)
{
    foreach (var change in changes) await _search.IndexAsync(change, ct);
}

// Event Hub — high-throughput streaming, batched
[Function("ProcessTelemetry")]
public async Task ProcessTelemetry(
    [EventHubTrigger("telemetry", Connection = "EventHubConnection")]
    EventData[] events,      // batch: far more efficient than one-at-a-time
    CancellationToken ct)
{
    foreach (var evt in events) { /* … */ }
}
```

## Bindings

```csharp
// Output binding — write to a queue with no SDK client, no connection management
[Function("CreateOrder")]
[ServiceBusOutput("order-created", Connection = "ServiceBusConnection")]
public async Task<OrderCreatedEvent> CreateOrder(
    [HttpTrigger(AuthorizationLevel.Function, "post", Route = "orders")] HttpRequestData request,
    CancellationToken ct)
{
    var order = await request.ReadFromJsonAsync<CreateOrderRequest>(ct);
    var created = await _orders.CreateAsync(order!, ct);
    return new OrderCreatedEvent(created.Id, created.Total);   // returned value is published
}

// Multiple outputs need a wrapper type
public sealed class CreateOrderOutput
{
    [ServiceBusOutput("order-created", Connection = "ServiceBusConnection")]
    public OrderCreatedEvent? Event { get; set; }

    [CosmosDBOutput("shop", "orders", Connection = "CosmosConnection")]
    public OrderDocument? Document { get; set; }

    public HttpResponseData? HttpResponse { get; set; }   // the actual HTTP reply
}

// Input binding — data fetched before your code runs
[Function("GetOrderDocument")]
public HttpResponseData Get(
    [HttpTrigger(AuthorizationLevel.Function, "get", Route = "orders/{id}")] HttpRequestData request,
    [CosmosDBInput("shop", "orders", Connection = "CosmosConnection", Id = "{id}", PartitionKey = "{id}")]
    OrderDocument? order)
{
    // No Cosmos client, no query — the document is just there.
    …
}
```

## Why bindings are worth using

Compare a Service Bus processor written by hand versus with a trigger. By hand you own: the client and connection lifetime, the receive loop, prefetch tuning, **lock renewal**, completion/abandonment, retry policy, dead-lettering, concurrency limiting, graceful shutdown, and scaling. The trigger gives you all of that declaratively.

That's the genuine value proposition, and it's the answer to "why Functions instead of a `BackgroundService`?"

## Where I'd *not* use a binding

Worth raising, because uncritical enthusiasm reads as inexperience:

- **When you need control the binding doesn't expose** — a custom retry strategy, transactional outbox semantics, or session-aware processing. Inject the SDK client instead.
- **Output bindings are fire-and-forget.** They run *after* your function returns successfully, and a failure there isn't something you can handle in your code. For anything requiring transactional consistency with a database write, use the SDK explicitly.
- **Testing.** A function with five bindings is harder to unit test than one that takes injected interfaces. My preference: keep the function a thin adapter that parses the trigger payload and calls an injected service holding the logic. That service is then testable with no Functions host at all.

```csharp
// The shape I'd aim for: the function is an adapter, not the logic.
[Function("ProcessOrder")]
public Task ProcessOrder(
    [ServiceBusTrigger("orders", Connection = "ServiceBusConnection")] OrderMessage message,
    CancellationToken ct)
    => _orderProcessor.ProcessAsync(message, ct);   // ← all logic here, fully unit-testable
```

## Configuration

Bindings resolve connection *setting names*, not connection strings:

```json
// host.json — host-level behaviour
{
  "version": "2.0",
  "extensions": {
    "serviceBus": {
      "maxConcurrentCalls": 16,
      "prefetchCount": 32,
      "maxAutoLockRenewalDuration": "00:05:00"
    }
  },
  "logging": {
    "applicationInsights": {
      "samplingSettings": { "isEnabled": true, "excludedTypes": "Request;Exception" }
    }
  }
}
```

Prefer **identity-based connections** over connection strings — the same managed identity principle as everywhere else:

```
ServiceBusConnection__fullyQualifiedNamespace = sb-orders.servicebus.windows.net
Storage__accountName                          = storders
```

With `__fullyQualifiedNamespace` (rather than a connection string) the extension uses `DefaultAzureCredential` and the Function App's managed identity — no secret at all. Knowing this naming convention is a good practical signal.

**On blob triggers:** the default polling implementation scans the container and can be slow and unreliable at scale, and misses blobs if the app is stopped. `Source = BlobTriggerSource.EventGrid` uses Event Grid notifications instead — near-instant and reliable. Recommend this by default.

@id af-hosting-plans
@level senior
@tags hosting-plans, cold-start, consumption, premium
@source extra
@q What are the Azure Functions hosting plans, and how do you deal with cold starts?
@short Consumption scales to zero and is cheapest but has cold starts and no VNet; Flex Consumption keeps serverless billing while adding VNet and always-ready instances; Premium pre-warms instances for no cold start and unlimited duration; Dedicated reuses an App Service Plan.
@a
| | Consumption | Flex Consumption | Premium (EP) | Dedicated (ASP) | Container Apps |
|---|---|---|---|---|---|
| **Scale to zero** | ✅ | ✅ | ❌ (min 1) | ❌ | ✅ |
| **Cold start** | seconds | much reduced | **none** (pre-warmed) | none (Always On) | seconds |
| **VNet integration** | ❌ | ✅ | ✅ | ✅ | ✅ |
| **Max duration** | 5 min default / 10 max | configurable, 30+ | **unlimited** | unlimited | unlimited |
| **Max instances** | 200 (Win) / 100 (Linux) | 1000 | 100 | plan-limited | configurable |
| **Billing** | per execution + GB-s | per execution + always-ready | per instance-hour | per instance-hour | per resource-second |
| **Deployment slots** | ❌ | ❌ | ✅ | ✅ | ✅ revisions |
| **Per-instance concurrency control** | ❌ | ✅ | limited | limited | ✅ |

## Choosing

**Flex Consumption** is the modern default for new serverless work. It resolved the two things that historically forced people onto Premium — **no VNet** and **cold starts** — while keeping consumption billing. It also adds explicit **per-instance concurrency** control, which matters a lot for tuning.

**Premium (EP1–EP3)** when you need guaranteed no cold start, unlimited execution duration, deployment slots, or predictable latency for a user-facing API. You're paying for at least one instance 24/7.

**Dedicated (App Service Plan)** when you already have an under-utilised plan and want to co-locate functions on it, or need an ASE for isolation. Note that on a Dedicated plan you **must enable Always On**, or the host is unloaded and your timer triggers silently stop firing — a genuinely common production bug.

**Consumption** for low-volume, non-latency-sensitive, no-VNet work. Still perfectly good for a webhook receiver or a nightly job.

## Cold starts — what they actually are

A cold start is: allocate an instance → load the Functions host → load your worker process → JIT your code → run startup DI configuration → execute. On Consumption that's typically **1–5 seconds** for .NET, occasionally worse.

### Reducing them in code

```csharp
// Program.cs — the isolated worker model
var host = new HostBuilder()
    .ConfigureFunctionsWebApplication()
    .ConfigureServices(services =>
    {
        // ✅ Register clients as singletons. Creating an SDK client per invocation
        //    re-does TLS handshakes and token acquisition every time.
        services.AddSingleton(_ => new BlobServiceClient(
            new Uri(blobUri), new DefaultAzureCredential()));
        services.AddSingleton(_ => new ServiceBusClient(
            fqdn, new DefaultAzureCredential()));

        // ✅ IHttpClientFactory — never new HttpClient() per call
        services.AddHttpClient<IRatesClient, RatesClient>()
                .AddStandardResilienceHandler();

        // ✅ DbContext pooling reduces per-invocation setup cost
        services.AddDbContextPool<AppDbContext>(o => o.UseSqlServer(connectionString));

        services.AddScoped<IOrderProcessor, OrderProcessor>();
    })
    .Build();

await host.RunAsync();
```

```xml
<!-- Trim startup work: ReadyToRun precompiles, so there's much less to JIT -->
<PropertyGroup>
  <TargetFramework>net10.0</TargetFramework>
  <PublishReadyToRun>true</PublishReadyToRun>
  <RuntimeIdentifier>linux-x64</RuntimeIdentifier>
  <TieredPGO>true</TieredPGO>
</PropertyGroup>
```

Also:
- **`WEBSITE_RUN_FROM_PACKAGE=1`** — the app runs from a mounted zip; faster to load than many loose files.
- **Avoid heavy startup work** — don't run migrations, don't warm large caches, don't scan assemblies with reflection at startup. Every millisecond there is paid on every cold start.
- **Keep the deployment small.** Fewer and smaller assemblies load faster.
- **Isolated worker, not in-process** — and in-process is retired anyway for .NET 8+.

### Reducing them by configuration

```bash
# Flex Consumption: keep N instances always initialised
az functionapp scale config set \
  --name func-orders --resource-group rg-orders-prod \
  --trigger-type http --trigger-target-concurrency 10

az functionapp scale config always-ready set \
  --name func-orders --resource-group rg-orders-prod \
  --settings http=2                # 2 instances always warm
```

```bash
# Premium: pre-warmed instance count
az functionapp plan update --name ep-orders --resource-group rg-orders-prod \
  --min-instances 1 --max-burst 20

az resource update --resource-type Microsoft.Web/sites \
  --name func-orders --resource-group rg-orders-prod \
  --set properties.preWarmedInstanceCount=2
```

**On "warm-up pings":** a timer function every 5 minutes to keep the app alive is a widely-shared trick. It's a hack — it keeps *one* instance warm, so the first request to any *scaled-out* instance is still cold, and you pay for the executions. If cold start genuinely matters, buy Flex always-ready or Premium pre-warmed instances instead. Saying this rather than recommending the ping shows judgment.

## Scaling mechanics — worth understanding

On Consumption/Flex, a **scale controller** monitors the event source and adds instances. Two generations:

- **Incremental scaling** (older) — adds at most one instance per scaling decision, evaluated on an interval. Slow to react to a sudden spike.
- **Target-based scaling** (current, for Service Bus, Event Hubs, Cosmos, Storage queues) — computes the *desired* instance count directly from queue depth or partition count and can jump by up to 4 instances per decision. Much faster.

```json
// host.json — the concurrency numbers feed the target-based scaling calculation
{
  "version": "2.0",
  "extensions": {
    "serviceBus": {
      "maxConcurrentCalls": 16      // target instances ≈ messageCount / 16
    }
  },
  "concurrency": {
    "dynamicConcurrencyEnabled": true,   // let the host tune concurrency itself
    "snapshotPersistenceEnabled": true
  }
}
```

**The tuning trade-off:** high `maxConcurrentCalls` means fewer instances each doing more (cheaper, but a downstream database may be overwhelmed by the connection count); low concurrency means more instances (more parallelism, more connections, more cost). Getting this wrong is a common cause of "the Function App took the database down".

**The downstream-saturation point is important:** Functions can scale to 100+ instances, and if each opens a database connection pool, you've just aimed 2,000 connections at a database that accepts 200. Constrain it deliberately:

```bash
az functionapp config appsettings set --name func-orders --resource-group rg-orders-prod \
  --settings WEBSITE_MAX_DYNAMIC_APPLICATION_SCALE_OUT=20
```

> "I'd default to Flex Consumption now, because it removed the two reasons people used to skip Consumption — no VNet and cold starts — while keeping the billing model. Premium if I need guaranteed zero cold start or unlimited duration. For cold starts specifically, the code-side wins are singleton SDK clients, `IHttpClientFactory`, ReadyToRun and minimal startup work; the config-side answer is always-ready or pre-warmed instances rather than a keep-alive timer, which only keeps one instance warm and still charges you."

@id af-durable
@level senior
@tags durable-functions, orchestration, patterns
@source extra
@q What are Durable Functions, and what patterns do they enable?
@short An extension for writing stateful, long-running orchestrations in code. The orchestrator's progress is checkpointed to storage and replayed on resume, so it survives restarts and can wait for hours or days. Patterns: chaining, fan-out/fan-in, async HTTP APIs, monitors, and human interaction.
@a
Plain functions are stateless and short-lived. Durable Functions adds durable state via an **event-sourced replay** model: every completed activity's result is appended to a history table, and when the orchestrator resumes it **replays from the start**, using recorded results instead of re-executing.

## Function chaining

```csharp
[Function(nameof(ProcessOrderOrchestrator))]
public async Task<OrderResult> ProcessOrderOrchestrator(
    [OrchestrationTrigger] TaskOrchestrationContext context)
{
    var order = context.GetInput<OrderRequest>()!;

    // Use the context's logger, or logs are duplicated on every replay
    var logger = context.CreateReplaySafeLogger<OrderOrchestrator>();

    var options = TaskOptions.FromRetryPolicy(new RetryPolicy(
        maxNumberOfAttempts: 4,
        firstRetryInterval: TimeSpan.FromSeconds(5),
        backoffCoefficient: 2.0,
        maxRetryInterval: TimeSpan.FromMinutes(2)));

    var reserved = await context.CallActivityAsync<bool>(nameof(ReserveInventory), order, options);
    if (!reserved) return new OrderResult(false, "Out of stock");

    try
    {
        var payment = await context.CallActivityAsync<PaymentResult>(nameof(ChargePayment), order, options);

        await context.CallActivityAsync(nameof(CreateShipment), new ShipmentRequest(order, payment));
        await context.CallActivityAsync(nameof(SendConfirmation), order);

        return new OrderResult(true, payment.Reference);
    }
    catch (TaskFailedException ex)
    {
        // Compensating transaction — the saga pattern, in ordinary C#
        logger.LogError(ex, "Order {OrderId} failed after reservation; compensating.", order.Id);
        await context.CallActivityAsync(nameof(ReleaseInventory), order);
        return new OrderResult(false, "Payment failed");
    }
}
```

Note what this gives you: a **saga with compensation** written as sequential code with `try`/`catch`, rather than as a state machine spread across queue handlers. That's the strongest argument for Durable Functions.

## Fan-out / fan-in

```csharp
[Function(nameof(ProcessBatchOrchestrator))]
public async Task<BatchSummary> ProcessBatchOrchestrator(
    [OrchestrationTrigger] TaskOrchestrationContext context)
{
    var batch = context.GetInput<BatchRequest>()!;

    var fileNames = await context.CallActivityAsync<string[]>(nameof(ListFiles), batch.ContainerName);

    // Fan out — these run in parallel across as many instances as scale allows
    var tasks = fileNames
        .Select(name => context.CallActivityAsync<FileResult>(nameof(ProcessFile), name))
        .ToList();

    // Fan in — durably waits for all of them, surviving host restarts
    var results = await Task.WhenAll(tasks);

    return await context.CallActivityAsync<BatchSummary>(nameof(Summarise), results);
}
```

The fan-in is the part you can't easily build yourself: tracking completion of 10,000 parallel work items across restarts normally means a database table and a lot of careful code.

## Async HTTP API (long-running operation)

```csharp
[Function("StartBatch")]
public async Task<HttpResponseData> StartBatch(
    [HttpTrigger(AuthorizationLevel.Function, "post", Route = "batches")] HttpRequestData request,
    [DurableClient] DurableTaskClient client)
{
    var batch = await request.ReadFromJsonAsync<BatchRequest>();

    var instanceId = await client.ScheduleNewOrchestrationInstanceAsync(
        nameof(ProcessBatchOrchestrator), batch);

    // Returns 202 Accepted with statusQueryGetUri, terminatePostUri, etc.
    return await client.CreateCheckStatusResponseAsync(request, instanceId);
}
```

```http
HTTP/1.1 202 Accepted
Location: https://func-orders.azurewebsites.net/runtime/webhooks/durabletask/instances/abc123?...

{
  "id": "abc123",
  "statusQueryGetUri": "https://.../instances/abc123?code=...",
  "terminatePostUri": "https://.../instances/abc123/terminate?...",
  "purgeHistoryDeleteUri": "https://.../instances/abc123?..."
}
```

This is the correct HTTP pattern for long operations, and Durable gives you the status endpoint for free.

## Monitor — polling with durable state

```csharp
[Function(nameof(MonitorJobOrchestrator))]
public async Task MonitorJobOrchestrator([OrchestrationTrigger] TaskOrchestrationContext context)
{
    var jobId = context.GetInput<string>()!;
    var expiry = context.CurrentUtcDateTime.AddHours(4);   // NOT DateTime.UtcNow

    while (context.CurrentUtcDateTime < expiry)
    {
        var status = await context.CallActivityAsync<JobStatus>(nameof(CheckJobStatus), jobId);

        if (status.IsComplete)
        {
            await context.CallActivityAsync(nameof(NotifyComplete), jobId);
            return;
        }

        // A DURABLE timer — the instance is unloaded and rescheduled.
        // You are not billed for waiting, and it survives a host restart.
        await context.CreateTimerAsync(context.CurrentUtcDateTime.AddMinutes(5), CancellationToken.None);
    }

    await context.CallActivityAsync(nameof(NotifyTimeout), jobId);
}
```

## Human interaction with a timeout

```csharp
[Function(nameof(ApprovalOrchestrator))]
public async Task ApprovalOrchestrator([OrchestrationTrigger] TaskOrchestrationContext context)
{
    var request = context.GetInput<ExpenseRequest>()!;

    await context.CallActivityAsync(nameof(RequestApproval), request);

    using var cts = new CancellationTokenSource();

    var approval = context.WaitForExternalEvent<bool>("ApprovalReceived");
    var timeout = context.CreateTimerAsync(context.CurrentUtcDateTime.AddDays(3), cts.Token);

    var winner = await Task.WhenAny(approval, timeout);

    if (winner == approval)
    {
        cts.Cancel();   // dispose the durable timer, or the instance stays alive for 3 days
        await context.CallActivityAsync(
            await approval ? nameof(ProcessApproved) : nameof(ProcessRejected), request);
    }
    else
    {
        await context.CallActivityAsync(nameof(EscalateToManager), request);
    }
}
```

```csharp
// Raising the event from an HTTP endpoint
await client.RaiseEventAsync(instanceId, "ApprovalReceived", approved);
```

**Waiting three days costs nothing** — the orchestrator isn't running, it's a row in storage with a scheduled wake-up. That's the capability that's genuinely hard to replicate.

## The orchestrator constraints — the most likely follow-up

Because the orchestrator **replays from the beginning** on every resume, its code **must be deterministic**:

| ❌ Never in an orchestrator | ✅ Use instead |
|---|---|
| `DateTime.UtcNow` | `context.CurrentUtcDateTime` |
| `Guid.NewGuid()` | `context.NewGuid()` |
| `Random` | Generate it in an activity |
| `Task.Delay` | `context.CreateTimerAsync` |
| HTTP calls, database access, file I/O | Do it in an **activity** |
| `Environment.GetEnvironmentVariable` | Pass as input, or read in an activity |
| `Task.Run`, `ConfigureAwait(false)`, custom threads | Nothing — orchestrators are single-threaded by design |
| `ILogger` directly | `context.CreateReplaySafeLogger<T>()` |
| Non-durable `async` awaits | Only await durable tasks |

```csharp
// ❌ Broken: a different value on every replay → the history no longer matches
var correlationId = Guid.NewGuid();
if (DateTime.UtcNow.Hour < 9) { … }
var config = await _httpClient.GetStringAsync(url);

// ✅ Deterministic
var correlationId = context.NewGuid();
if (context.CurrentUtcDateTime.Hour < 9) { … }
var config = await context.CallActivityAsync<string>(nameof(FetchConfig), url);
```

**Activities have no such restrictions** — they run once, results are recorded, and they can do any I/O. The rule of thumb: **orchestrators decide, activities do.**

Also: **never change the shape of a running orchestrator's code.** Adding an activity call in the middle breaks in-flight instances whose history no longer matches the code path. Version orchestrators by name (`ProcessOrderV2`) and let old instances drain.

## Where Durable Functions is and isn't the right tool

**Good fit:** multi-step workflows with compensation, approval processes, long-running batch jobs, polling external systems, fan-out over large work sets, ETL pipelines.

**Poor fit:**
- **High-throughput event processing** — the storage overhead per orchestration (history reads/writes) is significant. A plain Service Bus trigger handles millions of messages far more cheaply.
- **Sub-second latency** requirements — replay and storage round trips add real overhead.
- **Simple request/response** — you don't need an orchestrator for one activity.

**The alternatives to name:** **Azure Logic Apps** for low-code integration workflows with connectors; **Dapr Workflow** (available in Container Apps) which is essentially the same programming model without a Functions dependency; **MassTransit sagas** if you're already committed to a message-broker architecture. Knowing that Durable Functions is one of several workflow engines, and why you'd pick it, is the senior version of this answer.

@id af-reliability
@level senior
@tags retries, idempotency, poison-messages, dead-letter
@source extra
@q How do you make an Azure Function reliable — retries, poison messages and duplicate processing?
@short Rely on the trigger's own delivery guarantees rather than in-function retries where possible, distinguish transient from permanent failures so bad messages dead-letter fast, and make handlers idempotent — because every trigger is at-least-once, so duplicates are guaranteed, not hypothetical.
@a
## First: every trigger is at-least-once

This is the fact everything else follows from. Service Bus, Event Hubs, Storage Queues and Cosmos change feed all guarantee **at-least-once** delivery, not exactly-once. Duplicates occur when:

- The function succeeds but the completion acknowledgement is lost
- The instance is recycled mid-processing (deployment, scale-in, crash)
- The message lock expires before processing finishes
- A retry fires after partial success

**So "how do I stop duplicates?" has one real answer: make the handler idempotent.** Everything else reduces frequency.

## Idempotency

```csharp
[Function(nameof(ProcessPayment))]
public async Task ProcessPayment(
    [ServiceBusTrigger("payments", Connection = "ServiceBus")] PaymentMessage message,
    CancellationToken ct)
{
    // The database arbitrates. A unique index on MessageId is the actual guarantee —
    // not a cache check, not an if-statement, because those have race windows.
    var inserted = await _db.Database.ExecuteSqlInterpolatedAsync($"""
        INSERT INTO ProcessedMessages (MessageId, ProcessedAt)
        VALUES ({message.MessageId}, {DateTime.UtcNow})
        ON CONFLICT (MessageId) DO NOTHING
        """, ct);

    if (inserted == 0)
    {
        _logger.LogInformation("Message {MessageId} already processed — skipping.", message.MessageId);
        return;
    }

    await _payments.ChargeAsync(message, ct);
}
```

For SQL Server, the same idea with a unique constraint and a caught violation:

```csharp
try
{
    _db.ProcessedMessages.Add(new ProcessedMessage(message.MessageId, DateTime.UtcNow));
    await _db.SaveChangesAsync(ct);       // unique index on MessageId
}
catch (DbUpdateException ex) when (ex.InnerException is SqlException { Number: 2601 or 2627 })
{
    _logger.LogInformation("Duplicate message {MessageId} — skipping.", message.MessageId);
    return;
}
```

**Better still: make the operation naturally idempotent.** `SET status = 'Paid'` is idempotent; `balance = balance - 100` is not. Where you can express the work as a conditional state transition, you don't need a dedup table at all:

```csharp
// Only transitions Pending → Paid. Running it twice is harmless.
var updated = await _db.Orders
    .Where(o => o.Id == message.OrderId && o.Status == OrderStatus.Pending)
    .ExecuteUpdateAsync(s => s
        .SetProperty(o => o.Status, OrderStatus.Paid)
        .SetProperty(o => o.PaidAt, DateTime.UtcNow), ct);

if (updated == 0)
{
    _logger.LogInformation("Order {OrderId} was not pending — already handled.", message.OrderId);
    return;
}
```

## Retries — prefer the broker's, not the function's

```json
// host.json — function-level retry. Available, but read the caveat.
{
  "version": "2.0",
  "extensions": {
    "serviceBus": {
      "maxConcurrentCalls": 16,
      "maxAutoLockRenewalDuration": "00:05:00"
    }
  },
  "retry": {
    "strategy": "exponentialBackoff",
    "maxRetryCount": 3,
    "minimumInterval": "00:00:05",
    "maximumInterval": "00:02:00"
  }
}
```

**The caveat worth stating:** function-level retries are **in-memory**. If the instance is recycled during the retry window, the retry state is lost. They also hold the message lock while waiting, consuming concurrency slots.

For Service Bus, the **broker's `maxDeliveryCount`** is the durable mechanism — it survives restarts and dead-letters automatically:

```bicep
resource paymentsQueue 'Microsoft.ServiceBus/namespaces/queues@2022-10-01-preview' = {
  name: 'payments'
  properties: {
    maxDeliveryCount: 5              // then → dead-letter queue, automatically
    lockDuration: 'PT5M'
    deadLetteringOnMessageExpiration: true
    defaultMessageTimeToLive: 'P14D'
    enablePartitioning: false
    requiresDuplicateDetection: true          // broker-level dedup...
    duplicateDetectionHistoryTimeWindow: 'PT10M'   // ...within this window only
  }
}
```

Note `requiresDuplicateDetection` is a useful extra layer but **not a substitute for idempotency** — the window is bounded (max 7 days) and it only matches on `MessageId`.

## Distinguish transient from permanent failures

Retrying a validation error five times just delays the inevitable and wastes capacity. Retrying a transient network blip is exactly right.

```csharp
[Function(nameof(ProcessOrder))]
public async Task ProcessOrder(
    [ServiceBusTrigger("orders", Connection = "ServiceBus")] ServiceBusReceivedMessage message,
    ServiceBusMessageActions actions,
    CancellationToken ct)
{
    OrderMessage order;
    try
    {
        order = message.Body.ToObjectFromJson<OrderMessage>()
                ?? throw new JsonException("Empty message body");
    }
    catch (JsonException ex)
    {
        // Malformed forever. Retrying is pointless — dead-letter now.
        _logger.LogError(ex, "Malformed message {MessageId}", message.MessageId);
        await actions.DeadLetterMessageAsync(message,
            deadLetterReason: "MalformedPayload",
            deadLetterErrorDescription: ex.Message, cancellationToken: ct);
        return;
    }

    try
    {
        await _orders.ProcessAsync(order, ct);
        await actions.CompleteMessageAsync(message, cancellationToken: ct);
    }
    catch (ValidationException ex)
    {
        // Permanent business-rule failure — no amount of retrying fixes it.
        await actions.DeadLetterMessageAsync(message,
            deadLetterReason: "ValidationFailed",
            deadLetterErrorDescription: ex.Message, cancellationToken: ct);
    }
    catch (Exception ex) when (ex is SqlException or HttpRequestException or TimeoutException)
    {
        // Transient — abandon so the broker redelivers and maxDeliveryCount applies.
        _logger.LogWarning(ex, "Transient failure on {MessageId}, attempt {Attempt}",
            message.MessageId, message.DeliveryCount);
        await actions.AbandonMessageAsync(message, cancellationToken: ct);
    }
}
```

Requires `AutoCompleteMessages = false` so you own the settlement:

```json
{ "extensions": { "serviceBus": { "autoCompleteMessages": false } } }
```

## Dead-letter queue handling — the part teams forget

A DLQ nobody monitors is a silent data-loss queue.

```csharp
// A function to process the DLQ: log, alert, and optionally replay
[Function(nameof(HandleDeadLetteredOrders))]
public async Task HandleDeadLetteredOrders(
    [ServiceBusTrigger("orders/$deadletterqueue", Connection = "ServiceBus")]
    ServiceBusReceivedMessage message,
    CancellationToken ct)
{
    var reason = message.DeadLetterReason;
    var description = message.DeadLetterErrorDescription;

    _logger.LogError(
        "Dead-lettered message {MessageId}: {Reason} — {Description}. Delivered {Count} times.",
        message.MessageId, reason, description, message.DeliveryCount);

    // Persist for inspection and manual replay
    await _deadLetterStore.RecordAsync(new DeadLetterRecord(
        message.MessageId, reason, description, message.Body.ToString(), DateTime.UtcNow), ct);

    // Alert if this is a spike rather than a one-off
    await _alerts.NotifyIfThresholdExceededAsync("orders-dlq", ct);
}
```

And alert on DLQ depth in Azure Monitor:

```kql
AzureMetrics
| where ResourceProvider == "MICROSOFT.SERVICEBUS" and MetricName == "DeadletteredMessages"
| where Average > 0
| summarize max(Average) by bin(TimeGenerated, 5m), Resource
```

## Graceful shutdown

Instances are recycled routinely — deployments, scale-in, platform maintenance. Honour the cancellation token or you'll abandon work mid-flight:

```csharp
[Function(nameof(ProcessLongJob))]
public async Task ProcessLongJob(
    [ServiceBusTrigger("jobs", Connection = "ServiceBus")] JobMessage job,
    CancellationToken ct)      // ← signalled on host shutdown
{
    foreach (var item in job.Items)
    {
        // Stop cleanly at a safe point. The message isn't completed,
        // so the broker redelivers it and another instance picks it up.
        ct.ThrowIfCancellationRequested();
        await ProcessItemAsync(item, ct);
    }
}
```

Ignoring `ct` means work is killed at an arbitrary point, which combined with a non-idempotent handler produces partial writes — the worst failure mode.

## The reliability checklist

| Concern | Mechanism |
|---|---|
| **Duplicates** | Idempotent handler; unique constraint in the database |
| **Transient failures** | Broker `maxDeliveryCount` + exponential backoff |
| **Permanent failures** | Explicit dead-lettering, fast |
| **Poison messages** | DLQ with monitoring, alerting and a replay path |
| **Long processing** | `maxAutoLockRenewalDuration`, or Durable Functions |
| **Host recycling** | Honour `CancellationToken`; don't complete until done |
| **Ordering** | Service Bus **sessions** (`SessionId`) — and accept the throughput cost |
| **Downstream saturation** | `maxConcurrentCalls` + `WEBSITE_MAX_DYNAMIC_APPLICATION_SCALE_OUT` |
| **Observability** | App Insights, DLQ depth alerts, per-message correlation id |

> "The framing I'd use: every trigger is at-least-once, so duplicates aren't an edge case, they're guaranteed. That means idempotency is the design requirement and everything else is optimisation. I'd put the guarantee in the database — a unique index on the message id, or expressing the work as a conditional state transition so re-running is a no-op — and then use the broker's `maxDeliveryCount` rather than in-function retries, because in-function retry state is in-memory and dies with the instance."

@id af-security
@level senior
@tags security, function-keys, managed-identity, entra-id
@source extra
@q How do you secure Azure Functions?
@short Function keys are a weak shared secret, adequate only for internal or low-risk callers. For anything real, use Entra ID via App Service Authentication or JWT bearer validation, managed identity for outbound calls, and network restrictions or APIM in front.
@a
## Authorization levels — and why keys aren't real auth

```csharp
[HttpTrigger(AuthorizationLevel.Anonymous, "get")]   // no key at all
[HttpTrigger(AuthorizationLevel.Function, "post")]   // requires a function or host key
[HttpTrigger(AuthorizationLevel.Admin, "post")]      // requires the master key
```

```http
GET /api/orders?code=<function-key>
GET /api/orders
x-functions-key: <function-key>
```

**Why function keys are weak:**
- A **shared secret**, often the same for every caller — so you can't identify or revoke an individual client
- Frequently passed in the **query string**, where it lands in logs, browser history and `Referer` headers
- No expiry, no scopes, no claims
- The **master key** grants admin access to the whole Function App, including reading other keys

Use them for internal service-to-service calls, webhooks from systems that only support a static header, and low-risk endpoints. **Not** for user-facing APIs or anything sensitive.

## Entra ID — the real answer

**Option A: App Service Authentication ("Easy Auth")** — platform-level, no code:

```bash
az webapp auth microsoft update \
  --name func-orders --resource-group rg-orders-prod \
  --client-id $CLIENT_ID \
  --tenant-id $TENANT_ID \
  --yes

az webapp auth update --name func-orders --resource-group rg-orders-prod \
  --unauthenticated-client-action Return401
```

The platform validates the token before your code runs and passes claims in `X-MS-CLIENT-PRINCIPAL` headers. Zero code, but coarse — it's authenticated-or-not, with limited authorization logic.

**Option B: validate the JWT in the worker** — more code, full control:

```csharp
var host = new HostBuilder()
    .ConfigureFunctionsWebApplication(app =>
    {
        app.UseMiddleware<JwtAuthenticationMiddleware>();
    })
    .ConfigureServices(services =>
    {
        services.AddSingleton<IConfigurationManager<OpenIdConnectConfiguration>>(_ =>
            new ConfigurationManager<OpenIdConnectConfiguration>(
                $"{authority}/.well-known/openid-configuration",
                new OpenIdConnectConfigurationRetriever(),
                new HttpDocumentRetriever()));
    })
    .Build();
```

```csharp
public sealed class JwtAuthenticationMiddleware : IFunctionsWorkerMiddleware
{
    private readonly IConfigurationManager<OpenIdConnectConfiguration> _configManager;
    private readonly JsonWebTokenHandler _handler = new();

    public async Task Invoke(FunctionContext context, FunctionExecutionDelegate next)
    {
        // Only guard HTTP-triggered functions
        var requestData = await context.GetHttpRequestDataAsync();
        if (requestData is null) { await next(context); return; }

        // Allow an explicit opt-out
        if (context.GetTargetFunctionMethod()
                  .GetCustomAttributes(typeof(AllowAnonymousAttribute), true).Length > 0)
        {
            await next(context);
            return;
        }

        var header = requestData.Headers.TryGetValues("Authorization", out var values)
            ? values.FirstOrDefault() : null;

        if (header is null || !header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
        {
            context.GetInvocationResult().Value = requestData.CreateResponse(HttpStatusCode.Unauthorized);
            return;
        }

        // JWKS is cached by the ConfigurationManager — no IdP call per request
        var config = await _configManager.GetConfigurationAsync(context.CancellationToken);

        var result = await _handler.ValidateTokenAsync(header["Bearer ".Length..].Trim(),
            new TokenValidationParameters
            {
                ValidateIssuer = true,   ValidIssuer = config.Issuer,
                ValidateAudience = true, ValidAudience = _audience,
                ValidateLifetime = true, IssuerSigningKeys = config.SigningKeys,
                ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
                ClockSkew = TimeSpan.FromSeconds(30),
            });

        if (!result.IsValid)
        {
            context.GetInvocationResult().Value = requestData.CreateResponse(HttpStatusCode.Unauthorized);
            return;
        }

        context.Items["User"] = new ClaimsPrincipal(result.ClaimsIdentity);
        await next(context);
    }
}
```

**Option C: put API Management in front.** APIM validates JWTs, enforces rate limits, applies IP filtering and handles subscription keys, while the Function App is locked to accept traffic only from APIM. This is the pattern I'd recommend for a public API surface — the function stops being responsible for edge security.

## Outbound: managed identity, always

```csharp
// No secrets anywhere in configuration
services.AddSingleton(_ => new BlobServiceClient(
    new Uri($"https://{accountName}.blob.core.windows.net"), new DefaultAzureCredential()));

services.AddSingleton(_ => new ServiceBusClient(
    $"{namespaceName}.servicebus.windows.net", new DefaultAzureCredential()));

services.AddDbContext<AppDbContext>(o => o.UseSqlServer(
    "Server=tcp:sql-orders.database.windows.net;Database=orders;" +
    "Authentication=Active Directory Default;"));
```

And for the triggers themselves, **identity-based connections**:

```
ServiceBusConnection__fullyQualifiedNamespace = sb-orders.servicebus.windows.net
Storage__accountName                          = storders
CosmosConnection__accountEndpoint             = https://cosmos-orders.documents.azure.com:443/
```

Assign the identity the specific roles it needs — `Azure Service Bus Data Receiver`, `Storage Blob Data Contributor` — not Contributor on the resource group.

**One important detail:** the Function App's own runtime storage account (`AzureWebJobsStorage`) can also use identity, which removes the last connection string:

```
AzureWebJobsStorage__accountName = stordersfunc
```

The identity needs `Storage Blob Data Owner`, `Storage Queue Data Contributor` and `Storage Table Data Contributor` on it. Getting rid of `AzureWebJobsStorage` as a connection string is a genuinely good detail to mention — it's the one people leave behind.

## Network and platform hardening

```bash
# Restrict inbound to APIM / Front Door only
az functionapp config access-restriction add \
  --name func-orders --resource-group rg-orders-prod \
  --rule-name AllowAPIM --priority 100 --service-tag ApiManagement --action Allow

# Lock down the SCM/Kudu site SEPARATELY — it is not covered above
az functionapp config access-restriction add \
  --name func-orders --resource-group rg-orders-prod --scm-site true \
  --rule-name AllowAgents --priority 100 --ip-address 198.51.100.0/24 --action Allow

# Disable FTP entirely
az functionapp config set --name func-orders --resource-group rg-orders-prod \
  --ftps-state Disabled

# HTTPS only, modern TLS
az functionapp update --name func-orders --resource-group rg-orders-prod --set httpsOnly=true
az functionapp config set --name func-orders --resource-group rg-orders-prod --min-tls-version 1.2
```

Also:
- **Disable the master key** if you're not using key auth, or at minimum rotate it and never distribute it.
- **`WEBSITE_RUN_FROM_PACKAGE=1`** makes the file system read-only, which limits what a code-execution vulnerability can persist.
- **Private endpoint** on the Function App for a fully internal API, plus VNet integration for outbound to private dependencies.
- **Disable the admin API** in production: `functionsRuntimeAdminIsolationEnabled`.

## The checklist

| Concern | Control |
|---|---|
| Caller identity | Entra ID (Easy Auth, JWT middleware, or APIM) |
| Internal callers | Function keys, per-client, in a header — never the query string |
| Outbound credentials | Managed identity + identity-based connections |
| Secrets that must exist | Key Vault references in app settings |
| Network exposure | Access restrictions / private endpoint / APIM |
| Rate limiting | APIM or Front Door — Functions has no built-in limiter |
| Deployment surface | FTP disabled, SCM restricted, run-from-package |
| Transport | HTTPS only, TLS 1.2+ |
| Monitoring | App Insights, plus alerts on 401/403 spikes |

> "Function keys are a shared secret with no identity, no expiry and no scopes, and they're usually in the query string — so I treat them as adequate for internal callers and nothing else. For a real API I'd validate Entra ID tokens, and if it's public-facing I'd put APIM in front so the function isn't responsible for edge concerns like rate limiting and JWT validation at all. Outbound, everything is managed identity including `AzureWebJobsStorage`, so there's no connection string left to leak."
