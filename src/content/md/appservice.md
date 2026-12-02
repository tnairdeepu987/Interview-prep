@id as-what-is
@level mid
@tags fundamentals, hosting, app-service-plan
@source docx:Q18
@q What is Azure App Service, and when would you choose it for a .NET application?
@short A managed PaaS for web apps and APIs: you deploy code or a container and Azure handles the OS, patching, load balancing, TLS and scaling. Choose it for HTTP workloads that need low operational overhead, deployment slots and easy custom domains.
@a
App Service runs your app on an **App Service Plan** — the set of VMs you're paying for. Multiple apps can share one plan (and therefore compete for its CPU and memory, which is a common cause of mystery slowdowns).

## The tiers, and what actually changes

| Tier | Slots | Always On | Autoscale | VNet integration | Typical use |
|---|---|---|---|---|---|
| **Free (F1) / Shared (D1)** | ❌ | ❌ | ❌ | ❌ | Experiments only — quota-limited, app is unloaded when idle |
| **Basic (B1–B3)** | ❌ | ✅ | ❌ manual only | ✅ | Dev/test |
| **Standard (S1–S3)** | 5 | ✅ | ✅ | ✅ | Small production |
| **Premium v3 (P0v3–P5v3)** | 20 | ✅ | ✅ + automatic scaling | ✅ | **Production default** |
| **Isolated v2 (ASE v3)** | 20 | ✅ | ✅ | dedicated VNet | Regulatory isolation, very large scale |

**Premium v3 is the practical production choice** — better price/performance than Standard (faster CPUs, more RAM per core), zone redundancy, and 20 slots. Standard is viable for small workloads. **Never Free or Basic for production**: no slots on Basic means no zero-downtime deploys, and Free unloads your app after 20 minutes of inactivity.

## When App Service is the right call

**Choose it when:**
- The workload is an **HTTP app or API** — that's what it's built for
- You want **minimum operational overhead** — no OS patching, no cluster
- You need **deployment slots** for blue-green releases
- **Custom domains and managed TLS certificates** should be a few clicks
- Built-in **authentication** ("Easy Auth") against Entra ID or social providers is appealing
- The team's expertise is .NET, not Kubernetes

**Choose something else when:**

| Need | Better fit |
|---|---|
| Event-driven, spiky, or scale-to-zero | **Azure Functions** |
| Containerised microservices with service discovery + mTLS | **Container Apps** |
| Full Kubernetes control, CRDs, sidecars, multi-cloud | **AKS** |
| Long-running non-HTTP background work | **Container Apps jobs** / Functions / WebJobs |
| Simple static SPA + API | **Static Web Apps** |

## Configuration — the part people get wrong

App Service **App Settings become environment variables**, and they **override** `appsettings.json`. That's the mechanism for environment-specific configuration:

```
// Portal app setting name → configuration key
ConnectionStrings__DefaultConnection    →  ConnectionStrings:DefaultConnection
Features__EnableNewPricing              →  Features:EnableNewPricing
```

Use **double underscore `__`** as the nesting separator. Colons work on Windows but **not on Linux**, so `__` is the portable choice and what I'd always use.

```csharp
// No code needed — the default host already reads environment variables,
// and they take precedence over appsettings.json.
var builder = WebApplication.CreateBuilder(args);
// Configuration order: appsettings.json → appsettings.{Env}.json → user secrets
//                      → environment variables → command line
```

Better still, keep secrets out entirely:

```csharp
builder.Configuration.AddAzureKeyVault(
    new Uri($"https://kv-orders-prod.vault.azure.net/"),
    new DefaultAzureCredential());   // uses the App Service managed identity
```

Or reference Key Vault directly from an app setting, so the app needs no Key Vault code:

```
@Microsoft.KeyVault(SecretUri=https://kv-orders-prod.vault.azure.net/secrets/StripeKey/)
```

## Settings that matter for a production .NET app

| Setting | Why |
|---|---|
| `ASPNETCORE_ENVIRONMENT=Production` | Or you'll ship the developer exception page |
| `WEBSITE_RUN_FROM_PACKAGE=1` | Runs from a mounted zip — atomic deploys, faster cold start, read-only wwwroot |
| **Always On** = On | Stops the app being unloaded when idle (and keeps background services alive) |
| **Health check path** = `/health/ready` | Azure removes unhealthy instances from rotation |
| **HTTP version** = 2.0, **HTTPS Only** = On, **Min TLS** = 1.2 | Baseline hardening |
| **ARR affinity** = **Off** | Session affinity cookie defeats even load distribution; off for stateless APIs |
| `WEBSITE_TIME_ZONE` | If any logic depends on local time (better: use UTC everywhere) |

**Turning off ARR affinity is a commonly missed one.** It's on by default, pins each client to one instance, and produces uneven load plus surprising behaviour after scale-out.

## Scaling

- **Scale up** — a bigger plan (more CPU/RAM per instance). For memory pressure or single-request CPU cost.
- **Scale out** — more instances. For throughput and availability. This is the one that matters most, and it requires your app to be **stateless**: no in-memory session, no local file writes you expect to persist, and a shared Data Protection key ring.

```csharp
// Required for cookie auth / antiforgery to survive scale-out, or users get
// randomly logged out as requests land on different instances.
builder.Services.AddDataProtection()
    .PersistKeysToAzureBlobStorage(new Uri(blobSasUri))
    .ProtectKeysWithAzureKeyVault(new Uri(keyUri), new DefaultAzureCredential())
    .SetApplicationName("orders-api");
```

> "App Service is my default for a .NET HTTP API unless there's a specific reason to go elsewhere. Premium v3 for production, because slots and zone redundancy matter and the price/performance is better than Standard. The things I always configure: Always On, a health check path, ARR affinity off, `WEBSITE_RUN_FROM_PACKAGE`, managed identity to Key Vault, and shared Data Protection keys so scale-out doesn't break cookie auth."

@id as-deployment-slots
@level mid
@tags deployment-slots, blue-green, swap
@source docx:Q6
@q How do you use deployment slots in Azure App Service?
@short Slots are live copies of your app with their own hostnames. Deploy to a staging slot, warm and test it, then swap — an instant routing change with no cold start and instant rollback by swapping back. Mark environment-specific settings as slot settings so they don't travel.
@a
## What a slot is

A **deployment slot** is a fully functioning instance of your app with its own hostname, sharing the App Service Plan's compute. Available on **Standard and above** (5 slots on Standard, 20 on Premium v3).

```
orders-api.azurewebsites.net              ← production slot
orders-api-staging.azurewebsites.net      ← staging slot
```

## The swap workflow

```bash
# 1. Deploy the new build to staging — production is untouched
az webapp deploy \
  --name orders-api --resource-group rg-orders-prod --slot staging \
  --src-path ./app.zip --type zip

# 2. Verify on the staging hostname
curl https://orders-api-staging.azurewebsites.net/health/ready

# 3. Swap
az webapp deployment slot swap \
  --name orders-api --resource-group rg-orders-prod \
  --slot staging --target-slot production

# 4. Rollback if needed — swap back. Seconds.
az webapp deployment slot swap \
  --name orders-api --resource-group rg-orders-prod \
  --slot staging --target-slot production
```

## What actually happens during a swap

This is the part worth explaining, because it's why slots beat a direct deploy:

1. **Apply the target slot's settings to the staging instance** — slot-specific settings, connection strings, and the `ASPNETCORE_ENVIRONMENT` value from production get applied to the staging worker.
2. **Restart the staging instance** with those production settings.
3. **Warm it up** — Azure sends requests to the instance's root (or `WEBSITE_SWAP_WARMUP_PING_PATH`) and waits for a healthy response.
4. **Only then swap the routing.** Production traffic moves to the already-warm worker.

**So the swap itself involves no cold start for users**, and the app is validated with production configuration before it takes traffic. A direct `az webapp deploy` to production restarts the app and the first users pay the JIT and startup cost.

Configure the warm-up properly or you lose most of the benefit:

```
WEBSITE_SWAP_WARMUP_PING_PATH      = /health/ready
WEBSITE_SWAP_WARMUP_PING_STATUSES  = 200
WEBSITE_WARMUP_PATH                = /health/ready
```

## Slot settings — the thing everyone gets wrong once

By default, **app settings swap with the slot**. That's usually wrong for anything environment-specific: swap and suddenly production is pointing at the staging database.

Mark those as **"Deployment slot setting"** (the checkbox in the portal) and they **stay with the slot**:

```bash
az webapp config appsettings set \
  --name orders-api --resource-group rg-orders-prod --slot staging \
  --slot-settings \
      ASPNETCORE_ENVIRONMENT=Staging \
      ConnectionStrings__DefaultConnection="Server=sql-staging..." \
      APPLICATIONINSIGHTS_CONNECTION_STRING="InstrumentationKey=staging..."
```

| Should be a slot setting | Should swap |
|---|---|
| Connection strings | Application version |
| `ASPNETCORE_ENVIRONMENT` | Feature flag defaults |
| App Insights connection string | Business configuration |
| External API endpoints (sandbox vs live) | Anything that is part of the release |

**Things that never swap**, regardless: publishing endpoints, custom domain names, TLS bindings, scale settings, always-on, and private endpoints.

## Auto-swap

```bash
az webapp deployment slot auto-swap \
  --name orders-api --resource-group rg-orders-prod --slot staging --auto-swap-slot production
```

A push to staging automatically warms and swaps. Convenient for dev/test; **I wouldn't use it in production** — it removes the deliberate verification and approval step, which is the main reason slots exist.

## Traffic routing — canary with slots

```bash
# Send 10% of production traffic to staging
az webapp traffic-routing set \
  --name orders-api --resource-group rg-orders-prod --distribution staging=10

az webapp traffic-routing clear --name orders-api --resource-group rg-orders-prod
```

Clients get an `x-ms-routing-name` cookie so they stay on one version for the session. Users can also opt in explicitly with `?x-ms-routing-name=staging` — handy for letting QA hit the new version on the production hostname.

## Limitations and gotchas to raise

**1. Slots share the App Service Plan's compute.** A load test against staging consumes the same CPU and memory as production. On a busy plan, running heavy tests in a slot can degrade production — a genuinely surprising failure mode.

**2. The database doesn't swap.** This is the big constraint. Blue-green at the app tier requires **backward-compatible schema changes**, because during and after the swap the new code runs against the same database the old code was using. Expand/contract migrations are the prerequisite.

**3. Slot count is limited** and they cost plan resources. Two (production + staging) is usually enough; more slots for parallel feature testing is a legitimate but more advanced use.

**4. Background services and singletons run in both slots.** A staging slot with `Always On` will happily run your `BackgroundService` — processing the same queue, sending the same emails, running the same nightly job. Guard it:

```csharp
public sealed class NightlyReconciliationService : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // WEBSITE_SLOT_NAME is "production" in the production slot.
        var slot = Environment.GetEnvironmentVariable("WEBSITE_SLOT_NAME");
        if (!string.Equals(slot, "production", StringComparison.OrdinalIgnoreCase))
        {
            _logger.LogInformation("Slot '{Slot}' — skipping scheduled work.", slot);
            return;
        }

        while (!stoppingToken.IsCancellationRequested) { /* … */ }
    }
}
```

Forgetting this causes duplicate processing, and it's a great thing to mention because it shows you've actually operated slots rather than read about them.

**5. Sticky sessions plus swaps** behave badly together. Another reason to keep ARR affinity off and the app stateless.

@id as-not-working
@level senior
@tags troubleshooting, diagnostics, startup-errors
@source docx:Q10, docx:Q17
@q After deploying a .NET application to Azure App Service, the application is not working. How would you troubleshoot it?
@short Work outward from the app: read the actual error (500.30/500.31/502.5 tell you a lot), enable App Service Logs and the log stream, check the startup exception in stdout, then verify configuration, the runtime stack, and dependency connectivity. "Diagnose and solve problems" first.
@a
## Step 0 — Read the actual error code

The status code narrows it enormously:

| Symptom | Most likely cause |
|---|---|
| **HTTP 500.30** — ANCM in-process start failure | The app threw during startup (`Program.cs`, DI validation, config binding) |
| **HTTP 500.31** — ANCM failed to find/load runtime | Target framework not installed / wrong runtime stack setting |
| **HTTP 500.32/500.33** | Wrong bitness, or handler misconfiguration |
| **HTTP 502.5** — process failure | Out-of-process app crashed or didn't listen on the right port |
| **HTTP 503** | No healthy instances — crash loop, plan exhausted, or platform |
| **"Your web app is running and waiting for your content"** | Deployment landed in the wrong place, or no app at all |
| **HTTP 404 on every route** | Wrong start-up file, missing `web.config`, or routing/base-path issue |
| **HTTP 500.19** | Malformed `web.config` |

## Step 1 — "Diagnose and solve problems"

The portal blade is genuinely the fastest first stop. It runs automated detectors for application crashes, container start failures, HTTP 5xx spikes, CPU/memory pressure and platform issues, and often names the problem outright.

## Step 2 — Turn on logging and read stdout

```bash
# Enable filesystem logging (auto-disables after 12 hours by design)
az webapp log config \
  --name orders-api --resource-group rg-orders-prod \
  --application-logging filesystem --level information \
  --web-server-logging filesystem --detailed-error-messages true --failed-request-tracing true

# Tail it live — this is where a startup exception appears
az webapp log tail --name orders-api --resource-group rg-orders-prod
```

For a **startup crash on Windows**, enable stdout capture explicitly in `web.config`:

```xml
<aspNetCore processPath="dotnet"
            arguments=".\Orders.Api.dll"
            stdoutLogEnabled="true"
            stdoutLogFile=".\logs\stdout"
            hostingModel="inprocess">
  <environmentVariables>
    <environmentVariable name="ASPNETCORE_DETAILEDERRORS" value="true" />
  </environmentVariables>
</aspNetCore>
```

Then read `/LogFiles/stdout_*.log` via Kudu. **This is where the real exception is** — the browser only shows "500.30 In-Process Start Failure", which tells you nothing about *why*.

**Kudu / Advanced Tools** at `https://<app>.scm.azurewebsites.net`:
- `/LogFiles/` — stdout, eventlog.xml, http logs
- **Debug console** — confirm the files you expect are actually deployed
- `/api/logs/docker` — container logs on Linux
- **Process Explorer** — is the process even running? Take a memory dump

## Step 3 — The common root causes, in order

### Configuration missing or wrongly named

The single most frequent cause. It works locally because you have `appsettings.Development.json` and user secrets; in Azure those don't exist.

```bash
az webapp config appsettings list --name orders-api --resource-group rg-orders-prod -o table
```

Watch for:
- **Nesting separator.** `ConnectionStrings__DefaultConnection`, with a **double underscore**. A colon works on Windows but **fails on Linux** — a classic "works in dev, breaks in the Linux plan" bug.
- **`ASPNETCORE_ENVIRONMENT`** not set, so the app looks for a `Production` config file that isn't there.
- **A failing options validation** at startup:

```csharp
// This is good practice AND a common cause of 500.30 — it fails fast by design.
builder.Services.AddOptions<StripeOptions>()
    .Bind(builder.Configuration.GetSection("Stripe"))
    .ValidateDataAnnotations()
    .ValidateOnStart();          // throws during startup if config is missing
```

### Wrong runtime stack

```bash
# Linux
az webapp config show --name orders-api --resource-group rg-orders-prod \
  --query "{linuxFxVersion:linuxFxVersion, netFrameworkVersion:netFrameworkVersion}"

az webapp config set --name orders-api --resource-group rg-orders-prod \
  --linux-fx-version "DOTNETCORE|10.0"
```

Deploying a .NET 10 app to a plan configured for .NET 8 gives you 500.31. Alternatively publish **self-contained** so the runtime travels with the app.

### Managed identity / Key Vault access

```csharp
builder.Configuration.AddAzureKeyVault(vaultUri, new DefaultAzureCredential());
// Throws at startup if the identity lacks "Key Vault Secrets User" → 500.30
```

Check the identity exists and has an RBAC assignment (or access policy) on the vault:

```bash
az webapp identity show --name orders-api --resource-group rg-orders-prod
az role assignment list --assignee <principalId> --scope <vault-resource-id> -o table
```

### Dependency connectivity — firewalls and networking

The app starts but every request fails. Test from *inside* the app service, which is the only test that counts:

```bash
# Kudu SSH / console
tcpping sql-orders.database.windows.net:1433
nameresolver sql-orders.database.windows.net
curl -v https://api.stripe.com
```

Check: SQL firewall "Allow Azure services", VNet integration configured, private endpoint DNS resolving, NSG rules, and whether outbound traffic is being forced through a firewall that's blocking it.

### The deployment didn't actually deploy what you think

```bash
# Look at the deployment log
az webapp log deployment show --name orders-api --resource-group rg-orders-prod
```

Common variants: `WEBSITE_RUN_FROM_PACKAGE=1` set but the zip wasn't updated; the artifact contained the wrong project; publish output nested one folder too deep.

### Linux container-specific

```bash
az webapp log tail --name orders-api --resource-group rg-orders-prod
# "Container didn't respond to HTTP pings on port 8080, failing to start"
```

The container **must listen on the port App Service tells it to**:

```csharp
// App Service Linux sets PORT (or WEBSITES_PORT). Honour it.
var port = Environment.GetEnvironmentVariable("PORT") ?? "8080";
builder.WebHost.UseUrls($"http://*:{port}");
```

```dockerfile
# Or in the Dockerfile
ENV ASPNETCORE_URLS=http://+:8080
EXPOSE 8080
```

Hardcoding `localhost:5000` means the platform's health ping never succeeds and the container is killed and restarted forever.

## Step 4 — Application Insights for anything non-obvious

```csharp
builder.Services.AddApplicationInsightsTelemetry();
```

```kql
// Exceptions since the deployment, grouped
exceptions
| where timestamp > ago(1h)
| summarize count() by type, outerMessage, operation_Name
| order by count_ desc

// Failed dependencies — is it SQL, an HTTP call, or Redis?
dependencies
| where timestamp > ago(1h) and success == false
| summarize count(), avg(duration) by type, target, resultCode
| order by count_ desc

// Correlate a failed request to its full trace
requests
| where timestamp > ago(1h) and success == false
| project timestamp, name, resultCode, operation_Id
| take 20
```

## The structured answer

> "First I read the specific error — a 500.30 means my code threw during startup, a 500.31 means the runtime isn't there, and a 502.5 means the process died. That distinction saves a lot of time. Then I go to Diagnose and Solve Problems, enable App Service Logs and tail the log stream, and find the actual exception in stdout — the browser error tells you the category, not the cause.
>
> In my experience the top causes are configuration: a missing app setting, or the nesting separator being `:` instead of `__` on a Linux plan. After that it's the managed identity lacking Key Vault access, a wrong runtime stack, or a firewall blocking SQL. For connectivity I test from inside the app with `tcpping` in the Kudu console, because that's the only place the answer is meaningful."

@id as-503-intermittent
@level senior
@tags troubleshooting, 503, snat, scaling
@source docx
@q An API hosted on Azure App Service is intermittently returning 503 errors. How would you investigate and resolve it?
@short Intermittent 503 means some requests find no healthy instance. The usual causes are SNAT port exhaustion, thread pool starvation from sync-over-async, an app crash loop on some instances, plan resource exhaustion, or autoscale lagging behind traffic.
@a
**Intermittent** is the key word. A constant 503 is a deployment problem; an intermittent one is a capacity, resource-exhaustion or partial-failure problem.

## Step 1 — Characterise the pattern

```kql
// Is it correlated with load, with time, or with specific instances?
requests
| where timestamp > ago(6h) and resultCode == "503"
| summarize failures = count() by bin(timestamp, 5m), cloud_RoleInstance
| render timechart
```

- **Clustered on one instance** → that instance is unhealthy (crash loop, memory leak, port exhaustion)
- **Correlated with traffic spikes** → capacity or autoscale lag
- **Periodic** → a scheduled job saturating the plan, or a recycle
- **All instances at once** → plan-level exhaustion or a downstream dependency

## Step 2 — SNAT port exhaustion (the most common non-obvious cause)

App Service instances get a **limited pool of SNAT ports (~128 per instance)** for outbound connections to public IPs. Exhaust them and outbound calls fail or hang, which cascades into 503s.

```kql
// The signature: outbound dependency calls timing out in bursts
dependencies
| where timestamp > ago(3h) and type in ("Http", "SQL")
| summarize total = count(),
            failures = countif(success == false),
            p95 = percentile(duration, 95)
          by bin(timestamp, 5m), target
| where failures > 0
| order by timestamp desc
```

Also check the portal metric **"SNAT Connection Count"** and the "SNAT Port Exhaustion" detector in Diagnose and Solve Problems.

**The root cause is almost always `HttpClient` misuse:**

```csharp
// ❌ Every call opens a new socket that lingers in TIME_WAIT for ~4 minutes.
// At 100 req/s you exhaust 128 ports in about a second.
public async Task<Rate> GetRateAsync(string currency)
{
    using var client = new HttpClient();          // ← the bug
    return await client.GetFromJsonAsync<Rate>($"https://api.rates.com/{currency}");
}
```

```csharp
// ✅ IHttpClientFactory pools and reuses handlers/connections
builder.Services.AddHttpClient<IRatesClient, RatesClient>(client =>
    {
        client.BaseAddress = new Uri("https://api.rates.com");
        client.Timeout = TimeSpan.FromSeconds(10);      // ALWAYS set a timeout
    })
    .SetHandlerLifetime(TimeSpan.FromMinutes(5))        // balances DNS refresh vs socket reuse
    .AddStandardResilienceHandler();                    // Polly: retry + circuit breaker + timeout
```

Other fixes:
- **Use private endpoints / service endpoints** for Azure PaaS dependencies — traffic stays on the Azure backbone and doesn't consume SNAT ports at all. This is the structural fix.
- **NAT Gateway** attached to the VNet-integrated subnet gives you far more ports.
- **Scale out** — more instances means more port pools (a mitigation, not a fix).
- **Connection pooling for databases** — never open a `SqlConnection` per operation without pooling.

## Step 3 — Thread pool starvation

Sync-over-async blocks pool threads. The pool grows slowly (roughly one thread per 500ms after the initial count), so a burst produces queued requests, timeouts and 503s.

```kql
performanceCounters
| where timestamp > ago(3h) and name in ("Thread Count", "Requests In Application Queue")
| summarize avg(value) by bin(timestamp, 5m), name
| render timechart
```

```csharp
// ❌ Every one of these blocks a thread pool thread while doing nothing
var result = _service.GetDataAsync().Result;
_service.SaveAsync().Wait();
var data = _service.LoadAsync().GetAwaiter().GetResult();
var items = dbContext.Orders.ToList();          // sync EF call on a hot path

// ✅ Async all the way down
var result = await _service.GetDataAsync(ct);
var items = await dbContext.Orders.ToListAsync(ct);
```

**The signature to look for:** high request queue length and high thread count with *low* CPU. The app is doing nothing — every thread is blocked waiting. High CPU with high queue is a different problem (genuine compute saturation).

A `dotnet-counters`/dump check confirms it:
```
ThreadPool Thread Count: 340        ← way above core count
ThreadPool Queue Length: 1,200      ← work waiting for a thread
CPU Usage: 12%                      ← nothing is actually computing
```

## Step 4 — Plan resource exhaustion

```kql
// Memory working set and CPU against the plan's limits
performanceCounters
| where timestamp > ago(6h)
| where name in ("% Processor Time", "Private Bytes", "Available Bytes")
| summarize avg(value), max(value) by bin(timestamp, 5m), name, cloud_RoleInstance
| render timechart
```

Things to check:
- **Multiple apps on one plan.** Slots and other apps share the plan's CPU and memory. A load test in staging, or a noisy sibling app, starves production. Check what else is on the plan.
- **Memory limit hit → instance recycle → 503 during restart.** Look for a sawtooth memory graph (a leak) versus a flat high line (genuinely undersized).
- **A `BackgroundService` doing heavy work** in the same process as the API, competing for the same CPU.

## Step 5 — Autoscale lag

```bash
az monitor autoscale show --name orders-autoscale --resource-group rg-orders-prod
```

Autoscale takes minutes: metric aggregation window (typically 5 min) + evaluation + instance provisioning + app warm-up. A sharp traffic spike outruns it.

Fixes:
- **Raise the minimum instance count** so you have headroom for the spike, rather than scaling into it
- **Scale on a leading indicator** — HTTP queue length or requests/instance reacts faster than CPU
- **Shorten the cool-down** for scale-out (keep it long for scale-in to avoid flapping)
- **Premium v3 automatic scaling** reacts faster than rule-based autoscale
- **Pre-scale on a schedule** for known peaks (a sale, month-end)

```json
{
  "metricTrigger": {
    "metricName": "HttpQueueLength",
    "operator": "GreaterThan",
    "threshold": 20,
    "timeGrain": "PT1M",
    "timeWindow": "PT5M",
    "statistic": "Average"
  },
  "scaleAction": { "direction": "Increase", "type": "ChangeCount", "value": "3", "cooldown": "PT2M" }
}
```

## Step 6 — Health check misconfiguration

```
Health check path = /health/ready
```

Two failure modes worth knowing:

**Too aggressive** — a readiness check that calls the database and fails during a brief blip removes *every* instance from rotation, and now you have a total outage caused by the health check. Keep readiness checks shallow and use a degraded state rather than unhealthy for non-critical dependencies:

```csharp
builder.Services.AddHealthChecks()
    // Liveness: is the process alive? Nothing external.
    .AddCheck("self", () => HealthCheckResult.Healthy(), tags: ["live"])
    // Readiness: can we serve traffic? Only HARD dependencies.
    .AddSqlServer(connectionString, name: "sql", tags: ["ready"])
    // Redis is a cache — degraded, not unhealthy. We can serve without it.
    .AddRedis(redisConnection, name: "redis", failureStatus: HealthStatus.Degraded, tags: ["ready"]);

app.MapHealthChecks("/health/live",  new() { Predicate = c => c.Tags.Contains("live") });
app.MapHealthChecks("/health/ready", new() { Predicate = c => c.Tags.Contains("ready") });
```

**Missing entirely** — then Azure keeps routing to a crashed instance, producing exactly the intermittent 503 pattern.

## Auto-heal as a stopgap

Not a fix, but it buys time while you find the real cause:

```xml
<!-- web.config -->
<system.webServer>
  <monitoring>
    <triggers>
      <slowRequests timeTaken="00:00:45" count="10" timeInterval="00:02:00" />
      <statusCodes>
        <add statusCode="500" subStatusCode="0" count="20" timeInterval="00:02:00" />
      </statusCodes>
      <privateBytesInKB>1500000</privateBytesInKB>
    </triggers>
    <actions>
      <!-- Take a dump BEFORE recycling, or you lose the evidence -->
      <action value="CustomAction" />
      <customAction exe="D:\devtools\sysinternals\procdump.exe"
                    parameters="-accepteula -ma %PROCESS_ID% D:\home\LogFiles\dumps" />
    </actions>
  </monitoring>
</system.webServer>
```

## The answer to give

> "Intermittent 503 means some requests find no healthy instance, so I'd look at whether it correlates with load, with time, or with a specific instance — that split points at capacity versus resource exhaustion versus a bad instance.
>
> The two causes I'd check first are **SNAT port exhaustion** and **thread pool starvation**, because they're both self-inflicted and both common. SNAT exhaustion shows up as bursts of outbound dependency timeouts and is almost always `new HttpClient()` per request; the fix is `IHttpClientFactory` plus private endpoints so Azure PaaS traffic doesn't consume ports at all. Thread pool starvation has a distinctive signature — high queue length and thread count with *low* CPU — and it's sync-over-async somewhere on the hot path.
>
> After that: plan-level CPU/memory exhaustion (including a noisy sibling app or a load test in a slot sharing the plan), autoscale lagging a spike, and a readiness probe that's too aggressive and pulls every instance out of rotation over a transient blip."

@id as-vs-functions
@level mid
@tags azure-functions, comparison, hosting
@source docx:Q23
@q What is the difference between Azure App Service and Azure Functions? When would you choose each?
@short App Service hosts a continuously running web application you scale by instance. Functions is event-driven: individual handlers triggered by HTTP, queues, timers or blobs, scaling per-event and able to scale to zero. Choose Functions for spiky event work, App Service for always-on APIs.
@a
| | App Service | Azure Functions |
|---|---|---|
| **Model** | A long-running web app | Event-triggered handlers |
| **Unit of work** | The whole application | A single function invocation |
| **Triggers** | HTTP only | HTTP, Timer, Queue, Blob, Service Bus, Event Hub, Cosmos DB change feed, Event Grid, SignalR… |
| **Scale to zero** | ❌ (always billed) | ✅ (Consumption / Flex Consumption) |
| **Scaling unit** | Instances you configure | Per-event, automatic |
| **Billing** | Per instance-hour | Per execution + GB-seconds (Consumption) |
| **Cold start** | Only after idle unload / restart | Real concern on Consumption |
| **Max duration** | Unlimited | 5 min default, 10 min max (Consumption); unlimited on Premium/Dedicated |
| **State** | In-process (but be stateless anyway) | Stateless; Durable Functions for orchestration |
| **Deployment slots** | ✅ | ✅ (Premium/Dedicated) |

Note that Functions *runs on* App Service infrastructure — a Function App on a Dedicated plan is literally an App Service Plan. The difference is the programming and scaling model, not the underlying compute.

## Choose Azure Functions when

**The workload is genuinely event-driven and spiky.**

```csharp
// A queue processor: Functions handles polling, retries, scaling and dead-lettering
public sealed class OrderProcessor(ILogger<OrderProcessor> logger, IOrderService orders)
{
    [Function(nameof(ProcessOrder))]
    public async Task ProcessOrder(
        [ServiceBusTrigger("orders", Connection = "ServiceBus")] OrderMessage message,
        FunctionContext context,
        CancellationToken ct)
    {
        logger.LogInformation("Processing order {OrderId}", message.OrderId);
        await orders.ProcessAsync(message, ct);
    }
}
```

That's the whole worker. No hosted service, no polling loop, no manual scaling rule, no lock-renewal code. The **bindings** are the real value — they remove a lot of infrastructure plumbing.

**Other good fits:**
- **Scheduled jobs** — a timer trigger replaces a Windows scheduled task or a `BackgroundService` you have to keep alive
- **Reacting to Azure events** — blob uploaded, Cosmos document changed, Event Grid notification
- **Webhook receivers** — bursty, short-lived, unpredictable volume
- **Glue code** between services
- **Highly variable load** where paying for idle instances is wasteful
- **Fan-out/fan-in orchestration** via Durable Functions

## Choose App Service when

- **A full HTTP API or web app** with consistent traffic — you're paying for the instance anyway, and you avoid cold starts entirely
- **Long-running requests** beyond the Functions timeout
- **You want the full ASP.NET Core pipeline** — middleware, filters, model binding, routing conventions, MVC, Razor, SignalR with sticky configuration
- **Predictable, steady load**, where a reserved instance is cheaper than per-execution billing
- **In-memory caching matters** and you want a long-lived warm process

## The cost crossover — worth being concrete

Consumption billing is very cheap at low volume and can become **more expensive** than a dedicated plan at high steady volume. A function invoked millions of times per hour continuously will often cost more than a Premium v3 instance running the same work.

Rough rule: **spiky or low-volume → Consumption; high steady volume → Dedicated/Premium or App Service.** Measure rather than assume; the crossover depends heavily on execution duration and memory.

## Cold starts, and the plans that fix them

| Plan | Scale to zero | Cold start | VNet | Notes |
|---|---|---|---|---|
| **Consumption** | ✅ | seconds | ❌ | Cheapest; the classic cold-start complaint |
| **Flex Consumption** | ✅ | much reduced | ✅ | Per-instance concurrency control, always-ready instances |
| **Premium (EP)** | ❌ (min 1) | none (pre-warmed) | ✅ | Predictable latency, unlimited duration |
| **Dedicated (App Service Plan)** | ❌ | none | ✅ | Reuse an existing plan |

**Flex Consumption** is the notable improvement — it keeps the serverless billing model while adding VNet integration and always-ready instances, which historically forced people onto Premium. If cold start and VNet were your reasons for avoiding Consumption, that changed.

Also mitigate in code: use the **isolated worker model**, trim what runs at startup, avoid heavy DI graphs and eager initialisation, and consider ReadyToRun.

## The isolated worker model — say this if asked about .NET Functions

```csharp
// Program.cs — the isolated worker model, the only supported model for .NET 8+
var host = new HostBuilder()
    .ConfigureFunctionsWebApplication()          // ASP.NET Core integration
    .ConfigureServices((context, services) =>
    {
        services.AddApplicationInsightsTelemetryWorkerService();
        services.ConfigureFunctionsApplicationInsights();

        services.AddDbContext<AppDbContext>(o =>
            o.UseSqlServer(context.Configuration.GetConnectionString("Sql")));
        services.AddScoped<IOrderService, OrderService>();
    })
    .Build();

await host.RunAsync();
```

The isolated worker runs your code in a **separate process** from the Functions host, so you choose your .NET version independently, use your own DI container and middleware, and avoid assembly conflicts with the host. The old in-process model is retired — knowing that distinction is a current-knowledge signal.

## Mixing them is the normal answer

> "They're complementary, and most systems I've worked on use both: the customer-facing API on App Service because traffic is steady and I want the full ASP.NET Core pipeline with no cold start, and the background work — queue processors, nightly reconciliation, blob-triggered imports, webhook receivers — as Functions, because the triggers and bindings remove a lot of plumbing and the scaling is automatic.
>
> The specific thing that would push me to put an *API* on Functions is very spiky, low-average traffic where scale-to-zero saves real money. The thing that would push me away is needing sub-100ms consistent latency, which means Premium anyway — and at that point App Service is usually simpler."

@id as-networking
@level senior
@tags networking, vnet, private-endpoint, access-restrictions
@source extra
@q How do you secure App Service networking — VNet integration, private endpoints and access restrictions?
@short VNet integration controls outbound traffic (reaching private resources); private endpoints control inbound (making the app reachable only from a VNet); access restrictions are IP/service-tag rules on the public endpoint. They solve different directions and are usually combined.
@a
The distinction that gets confused constantly:

| Feature | Direction | What it does |
|---|---|---|
| **VNet Integration** | **Outbound** | App can reach resources in a VNet (SQL private endpoint, internal API, on-prem via ExpressRoute) |
| **Private Endpoint** | **Inbound** | App gets a private IP in your VNet; the public endpoint can be disabled |
| **Access Restrictions** | **Inbound** | IP allow/deny rules and service tags on the *public* endpoint |
| **Service Endpoints** | Outbound | Restricts a PaaS resource to accept traffic only from specific subnets |

## Outbound: VNet integration

```bash
az webapp vnet-integration add \
  --name orders-api --resource-group rg-orders-prod \
  --vnet vnet-orders --subnet snet-appservice-integration
```

Requirements and behaviour:
- The subnet must be **delegated** to `Microsoft.Web/serverFarms` and **dedicated to this purpose**
- Size it generously — `/26` minimum in practice; each instance consumes an address, and scaling out needs headroom
- By default only **RFC1918 private traffic** is routed through the VNet. To send *all* outbound traffic (so it can be inspected by a firewall or NAT Gateway):

```bash
az webapp config set --name orders-api --resource-group rg-orders-prod \
  --generic-configurations '{"vnetRouteAllEnabled": true}'
```

`vnetRouteAllEnabled` is what people miss when their firewall rules "aren't being applied" — the traffic never entered the VNet.

Once integrated, the app can reach a **private endpoint** for SQL, Storage, Key Vault or Redis, and you can then disable public access on those resources entirely:

```bash
az sql server update --name sql-orders --resource-group rg-orders-prod \
  --enable-public-network false
```

That's the meaningful security outcome: the database has **no public endpoint at all**, so a leaked connection string is far less useful.

## Inbound: private endpoint

```bash
az network private-endpoint create \
  --name pe-orders-api --resource-group rg-orders-prod \
  --vnet-name vnet-orders --subnet snet-privateendpoints \
  --private-connection-resource-id $(az webapp show -n orders-api -g rg-orders-prod --query id -o tsv) \
  --group-id sites \
  --connection-name orders-api-connection
```

A private endpoint gives the app a private IP and **implicitly disables public access**. Consequences to plan for:

- **DNS must resolve to the private IP.** Link a `privatelink.azurewebsites.net` private DNS zone to the VNet, or resolution still returns the public address and nothing works. DNS is where most private endpoint problems live.
- **Kudu/SCM is also private** — deployments must come from inside the VNet. That means a **self-hosted agent** or **Managed DevOps Pool** in the VNet, which is one of the main reasons teams need self-hosted agents.
- **The slot needs its own private endpoint** if you want private access to staging.
- Front it with **Azure Front Door Premium** or **Application Gateway** for public access with a WAF, so the app itself stays private.

## Access restrictions — the lighter option

When a private endpoint is more than you need:

```bash
# Only allow traffic from Front Door, and from the office
az webapp config access-restriction add \
  --name orders-api --resource-group rg-orders-prod \
  --rule-name 'AllowFrontDoor' --priority 100 \
  --service-tag AzureFrontDoor.Backend --action Allow

az webapp config access-restriction add \
  --name orders-api --resource-group rg-orders-prod \
  --rule-name 'AllowOffice' --priority 200 \
  --ip-address 203.0.113.0/24 --action Allow

# Restrict the SCM/Kudu site separately — it is NOT covered by the main rules
az webapp config access-restriction add \
  --name orders-api --resource-group rg-orders-prod --scm-site true \
  --rule-name 'AllowBuildAgents' --priority 100 \
  --ip-address 198.51.100.0/24 --action Allow
```

Two important details:

1. **Adding any Allow rule creates an implicit Deny All** at the end. That's the behaviour you want, but it surprises people who add one Allow rule and lock themselves out.
2. **The SCM site has separate rules.** Locking down the main site while leaving `*.scm.azurewebsites.net` open is a real and common gap — Kudu can read files, run commands and download secrets.

**Service tags alone aren't sufficient for Front Door.** `AzureFrontDoor.Backend` allows *any* Front Door instance, including someone else's. Also verify the `X-Azure-FDID` header matches your profile:

```csharp
app.Use(async (context, next) =>
{
    // Defence in depth: confirm the request came through OUR Front Door profile.
    var expectedFrontDoorId = builder.Configuration["FrontDoor:Id"];
    if (!string.IsNullOrEmpty(expectedFrontDoorId))
    {
        var actual = context.Request.Headers["X-Azure-FDID"].FirstOrDefault();
        if (!string.Equals(actual, expectedFrontDoorId, StringComparison.OrdinalIgnoreCase))
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
    }
    await next();
});
```

## Handling forwarded headers

Behind Front Door, Application Gateway or any reverse proxy, your app sees the proxy's IP unless you configure this — which breaks rate limiting, IP-based auditing and redirect URL generation:

```csharp
builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    // Must be set, or the middleware refuses unknown proxies
    options.KnownNetworks.Clear();
    options.KnownProxies.Clear();
});

var app = builder.Build();
app.UseForwardedHeaders();   // FIRST — before anything that reads the scheme or IP
```

Clearing `KnownNetworks`/`KnownProxies` trusts any proxy, which is only safe when the app is *only* reachable through your proxy — i.e. you've also locked down access restrictions or used a private endpoint. Say that caveat; it's the security-aware version of the answer.

## A reference architecture

```
Internet
  │
  ▼
Azure Front Door Premium  (WAF, TLS termination, global routing, caching)
  │  private link to origin
  ▼
App Service (private endpoint, public access disabled)
  │  VNet integration, vnetRouteAllEnabled
  ▼
snet-appservice-integration
  │
  ├──▶ Private Endpoint ──▶ Azure SQL       (public access disabled)
  ├──▶ Private Endpoint ──▶ Key Vault       (public access disabled)
  ├──▶ Private Endpoint ──▶ Storage         (public access disabled)
  ├──▶ Private Endpoint ──▶ Redis           (public access disabled)
  └──▶ NAT Gateway / Azure Firewall ──▶ third-party APIs (fixed egress IP, more SNAT ports)
```

The **NAT Gateway** on the integration subnet is worth calling out: it gives you a stable outbound IP (which third parties often need to allow-list) and a much larger SNAT port pool, which directly addresses the SNAT exhaustion failure mode.

@id as-diagnostics
@level senior
@tags application-insights, kql, monitoring, log-analytics
@source docx:Q20
@q How do you troubleshoot a production issue in Azure using Application Insights and Log Analytics?
@short Instrument with Application Insights (or OpenTelemetry), then work from symptom to cause with KQL: find failing or slow requests, use the operation_Id to pull the whole distributed trace, check the dependency that's actually slow, and confirm with exceptions and performance counters.
@a
## Instrumentation first

```csharp
builder.Services.AddApplicationInsightsTelemetry();

// Enrich every telemetry item with context you'll want when querying
builder.Services.AddSingleton<ITelemetryInitializer, UserContextInitializer>();

// Sample to control cost, but keep all failures
builder.Services.Configure<TelemetryConfiguration>(config =>
{
    var builder = config.DefaultTelemetrySink.TelemetryProcessorChainBuilder;
    builder.UseAdaptiveSampling(maxTelemetryItemsPerSecond: 20, excludedTypes: "Exception");
    builder.Build();
});
```

```csharp
public sealed class UserContextInitializer : ITelemetryInitializer
{
    private readonly IHttpContextAccessor _accessor;
    public UserContextInitializer(IHttpContextAccessor accessor) => _accessor = accessor;

    public void Initialize(ITelemetry telemetry)
    {
        var user = _accessor.HttpContext?.User;
        if (user?.Identity?.IsAuthenticated != true) return;

        telemetry.Context.User.AuthenticatedUserId = user.FindFirst("sub")?.Value;
        if (telemetry is ISupportProperties props)
            props.Properties["TenantId"] = user.FindFirst("tenant_id")?.Value ?? "unknown";
    }
}
```

Structured logging so the properties are queryable, not buried in a message string:

```csharp
// ✅ OrderId and Total become queryable dimensions in customDimensions
_logger.LogInformation("Order {OrderId} created for {CustomerId} totalling {Total}",
    order.Id, order.CustomerId, order.Total);

// ❌ One opaque string — you cannot aggregate by OrderId
_logger.LogInformation($"Order {order.Id} created for {order.CustomerId}");
```

## The KQL queries I'd actually run

**1. What's failing?**

```kql
requests
| where timestamp > ago(1h)
| summarize
    total = count(),
    failed = countif(success == false),
    failureRate = round(100.0 * countif(success == false) / count(), 2),
    p50 = percentile(duration, 50),
    p95 = percentile(duration, 95),
    p99 = percentile(duration, 99)
  by operation_Name
| where total > 10
| order by failureRate desc, p95 desc
```

**2. Why is it failing?**

```kql
exceptions
| where timestamp > ago(1h)
| summarize count(), min(timestamp), max(timestamp)
        by problemId, type, outerMessage, operation_Name
| order by count_ desc
| take 20
```

**3. Follow one request end to end — the highest-value query**

```kql
// Grab a failing operation_Id...
requests
| where timestamp > ago(1h) and success == false
| project timestamp, operation_Id, operation_Name, resultCode
| take 5
```

```kql
// ...then pull EVERYTHING that happened in that operation, across services
let opId = "8a3c1f9e2b4d5c6a7b8c9d0e1f2a3b4c";
union
    (requests     | where operation_Id == opId | project timestamp, itemType = "request",    name, duration, success, resultCode),
    (dependencies | where operation_Id == opId | project timestamp, itemType = "dependency", name, duration, success, resultCode = resultCode, target, type),
    (traces       | where operation_Id == opId | project timestamp, itemType = "trace",      message, severityLevel),
    (exceptions   | where operation_Id == opId | project timestamp, itemType = "exception",  type = type, outerMessage)
| order by timestamp asc
```

That's a complete distributed trace for one user's failed request, across every service that participated. It's what turns "the API is slow" into "the pricing service's call to Redis timed out".

**4. Where is the time going?**

```kql
dependencies
| where timestamp > ago(3h)
| summarize
    calls = count(),
    failures = countif(success == false),
    avgMs = round(avg(duration), 1),
    p95 = round(percentile(duration, 95), 1),
    totalSeconds = round(sum(duration) / 1000, 1)
  by type, target, name
| order by totalSeconds desc      // total impact, not per-call cost
| take 25
```

**5. The N+1 detector** — a genuinely useful one to have ready:

```kql
// Requests making an implausible number of SQL calls
dependencies
| where timestamp > ago(1h) and type == "SQL"
| summarize sqlCalls = count(), sqlTime = sum(duration) by operation_Id, operation_Name
| where sqlCalls > 20
| summarize
    occurrences = count(),
    avgCalls = round(avg(sqlCalls), 0),
    maxCalls = max(sqlCalls),
    avgSqlTimeMs = round(avg(sqlTime), 0)
  by operation_Name
| order by avgCalls desc
```

**6. Did the deployment cause it?**

```kql
requests
| where timestamp > ago(6h)
| extend version = tostring(customDimensions["AppVersion"])
| summarize
    failureRate = round(100.0 * countif(success == false) / count(), 2),
    p95 = percentile(duration, 95),
    count()
  by version, bin(timestamp, 10m)
| render timechart
```

**7. Resource pressure**

```kql
performanceCounters
| where timestamp > ago(6h)
| where name in ("% Processor Time", "Private Bytes", "Requests In Application Queue", "Thread Count")
| summarize avg(value), max(value) by bin(timestamp, 5m), name, cloud_RoleInstance
| render timechart
```

**8. Is it everyone, or one tenant?**

```kql
requests
| where timestamp > ago(2h) and success == false
| extend tenant = tostring(customDimensions["TenantId"])
| summarize failures = count() by tenant, resultCode
| order by failures desc
```

That distinction — systemic versus one tenant, one region, one instance — changes the whole investigation, and it's why enriching telemetry up front matters.

## The portal features worth naming

- **Application Map** — service topology with failure rates and latencies on the edges. The fastest way to see *which* service in a chain is the problem.
- **End-to-end transaction details** — the Gantt view of a single operation. Same data as the union query, without writing KQL.
- **Failures blade** — groups exceptions by `problemId` and links to affected operations.
- **Performance blade** — request duration distribution, and "drill into samples" for the slow tail specifically. Looking at p95 samples rather than averages is the right instinct.
- **Live Metrics** — sub-second telemetry, invaluable during an active deployment or incident.
- **Smart Detection** — automatic anomaly alerts on failure rate and latency.
- **Profiler and Snapshot Debugger** — Profiler samples call stacks in production to find the hot path; Snapshot Debugger captures local variables at the point an exception was thrown. These are the two most underused features, and they answer "I can't reproduce it locally".

## Alerts, so you find out before your users tell you

```kql
// Alert rule query: failure rate above 5% over 5 minutes
requests
| where timestamp > ago(5m)
| summarize failureRate = 100.0 * countif(success == false) / count()
| where failureRate > 5
```

Alert on **symptoms users feel** — availability, p95 latency, failure rate, queue depth — not on causes like CPU. High CPU with fast responses isn't an incident; slow responses with low CPU is.

Add **availability tests** (standard tests) from multiple regions so you detect a total outage even when no telemetry is arriving — an app that's completely down sends no `requests` rows, so a failure-rate alert never fires. That gap catches people out.

## The structured answer

> "I'd start from the symptom in Application Insights: the Failures and Performance blades to find which operation degraded and when, then use Application Map to see whether it's my service or a dependency. Then I take one failing `operation_Id` and union requests, dependencies, traces and exceptions to get the full distributed trace — that usually identifies the exact call that's failing or slow.
>
> The things that make this work have to be in place beforehand: structured logging with properties rather than interpolated strings, a telemetry initialiser adding tenant and user context so I can tell systemic from isolated, and availability tests from multiple regions so a total outage still alerts when no telemetry is flowing. And for 'it only happens in production', Snapshot Debugger and Profiler are the tools most people forget they have."
