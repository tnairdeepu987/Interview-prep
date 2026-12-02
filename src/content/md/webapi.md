@id webapi-rest-what
@level mid
@tags rest, http, design
@source pdf:Q100, docx
@q What is REST, and how is it implemented in ASP.NET Core Web API?
@short REST is an architectural style built on six constraints — resources addressed by URI, manipulated with uniform HTTP verbs, with stateless requests and cacheable responses. ASP.NET Core implements it with attribute-routed controllers or Minimal APIs returning status-coded results.
@a
REST (Representational State Transfer) is an **architectural style**, not a protocol or a library. Roy Fielding defined it with six constraints:

| Constraint | What it means | Why interviewers care |
|---|---|---|
| **Client–server** | UI and data storage evolve independently | Enables separate deploy cadence |
| **Statelessness** | Every request carries everything needed to serve it; no server session | This is what lets you scale horizontally |
| **Cacheability** | Responses declare whether they can be cached | Biggest single perf lever in HTTP |
| **Uniform interface** | Resources, standard verbs, self-descriptive messages, HATEOAS | The constraint most APIs actually break |
| **Layered system** | Proxies, gateways, CDNs can sit in between transparently | Why API gateways work at all |
| **Code on demand** *(optional)* | Server can ship executable code to the client | Rarely used |

**The honest senior answer:** most "REST APIs" in production are Level 2 on the Richardson Maturity Model — resources plus correct HTTP verbs, no hypermedia. That's a deliberate, defensible trade-off, and saying so shows judgment rather than dogma.

## How it maps to ASP.NET Core

```csharp
[ApiController]
[Route("api/v1/orders")]
public sealed class OrdersController : ControllerBase
{
    private readonly IOrderService _orders;

    public OrdersController(IOrderService orders) => _orders = orders;

    // Collection resource, filtered + paged. Safe + idempotent + cacheable.
    [HttpGet]
    [ProducesResponseType<PagedResult<OrderDto>>(StatusCodes.Status200OK)]
    public async Task<ActionResult<PagedResult<OrderDto>>> Search(
        [FromQuery] OrderQuery query, CancellationToken ct)
        => Ok(await _orders.SearchAsync(query, ct));

    // Single resource. 404 when absent — never 200 with a null body.
    [HttpGet("{id:guid}", Name = nameof(GetById))]
    [ProducesResponseType<OrderDto>(StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<ActionResult<OrderDto>> GetById(Guid id, CancellationToken ct)
    {
        var order = await _orders.FindAsync(id, ct);
        return order is null ? NotFound() : Ok(order);
    }

    // Creation. 201 + Location header pointing at the new resource.
    [HttpPost]
    [ProducesResponseType<OrderDto>(StatusCodes.Status201Created)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    public async Task<ActionResult<OrderDto>> Create(
        CreateOrderRequest request, CancellationToken ct)
    {
        var created = await _orders.CreateAsync(request, ct);
        return CreatedAtRoute(nameof(GetById), new { id = created.Id }, created);
    }

    // Full replacement — idempotent.
    [HttpPut("{id:guid}")]
    public async Task<IActionResult> Replace(
        Guid id, UpdateOrderRequest request, CancellationToken ct)
    {
        await _orders.ReplaceAsync(id, request, ct);
        return NoContent();
    }

    [HttpDelete("{id:guid}")]
    public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
    {
        await _orders.DeleteAsync(id, ct);
        return NoContent(); // idempotent: deleting twice still ends in "gone"
    }
}
```

## The details that separate levels

- **`[ApiController]`** is doing real work: automatic `400` with `ValidationProblemDetails` on invalid model state, binding-source inference (complex types from body), and `ProblemDetails` for error status codes.
- **Nouns in URIs, verbs in HTTP.** `POST /api/orders/{id}/cancel` is a pragmatic exception — cancellation is a business action, not a resource, and forcing `PATCH {"status":"cancelled"}` leaks domain rules into the client.
- **Route constraints** (`{id:guid}`) reject bad input at routing time rather than in your handler.
- **Statelessness is a real design constraint**, not a formality. Any in-memory per-user state (a cached basket, an auth session) breaks the moment you scale to two instances. Push it to Redis or the token.
- **Status codes carry meaning:** `201` + `Location` on create, `204` for a successful write with no body, `409` for a business conflict, `422` for semantically invalid input, `404` vs `403` chosen deliberately.

## Follow-ups to expect

> *"Is your API truly stateless?"* — If you use cookie auth with server-side sessions, no. Say so, and explain that the token or a distributed cache carries the state.
>
> *"Why not HATEOAS?"* — Cost/benefit: almost no client consumes link relations, it bloats payloads, and OpenAPI already gives clients a contract. Worth it only for long-lived public APIs with unknown consumers.

@id webapi-richardson
@level senior
@tags rest, maturity-model, design
@source pdf:Q99
@q What is the Richardson Maturity Model, and what are its levels?
@short A four-level scale (0–3) for how much of HTTP an API actually uses: single endpoint → many resources → proper verbs and status codes → hypermedia controls. Most production APIs sit at Level 2, deliberately.
@a
Leonard Richardson's model grades how far an API has gone toward true REST. It's a useful diagnostic vocabulary in design reviews.

## Level 0 — "The Swamp of POX"

One endpoint, one verb, the operation buried in the payload. HTTP is just a tunnel.

```http
POST /api/service
{ "action": "getOrder", "orderId": 42 }
```

SOAP and most legacy `.asmx`/RPC services live here. So do plenty of "REST" APIs with a single `POST /api/execute`.

## Level 1 — Resources

Many URIs, but still one verb and no status-code discipline.

```http
POST /api/orders/42     { "action": "get" }
POST /api/customers/7   { "action": "delete" }
```

Progress — you can now cache and route per resource — but the verb still lies.

## Level 2 — HTTP Verbs and Status Codes

Resources plus the correct method and meaningful status codes. **This is where the overwhelming majority of real APIs live, including good ones.**

```http
GET    /api/orders/42        → 200 OK
POST   /api/orders           → 201 Created + Location
PUT    /api/orders/42        → 204 No Content
DELETE /api/orders/42        → 204 No Content
GET    /api/orders/9999      → 404 Not Found
```

You get the whole HTTP ecosystem for free: caching by verb and URI, idempotent retries on `PUT`/`DELETE`, proxies and gateways that understand your traffic, standard client error handling.

## Level 3 — Hypermedia Controls (HATEOAS)

Responses tell the client what it can do next, so state transitions are discovered rather than hard-coded.

```json
{
  "id": 42,
  "status": "Pending",
  "total": 149.99,
  "_links": {
    "self":   { "href": "/api/orders/42" },
    "cancel": { "href": "/api/orders/42/cancel", "method": "POST" },
    "pay":    { "href": "/api/orders/42/payment", "method": "POST" }
  }
}
```

The point is **decoupling**: when an order becomes non-cancellable, the server drops the `cancel` link and no client needs redeploying. Standard formats exist — HAL, JSON:API, Siren.

## What to actually say in the interview

Grade your own API honestly and justify it:

> "We're at Level 2 by choice. Level 3 costs real payload size and server complexity, and in practice our clients are two first-party SPAs and a mobile app — they ship on our release train, so link-driven discovery buys us nothing. If we opened the API to third parties with independent release cycles, HATEOAS for state transitions would start paying for itself."

That answer shows you know the model *and* that you make cost/benefit calls. Claiming Level 3 when you have an `_links` property nobody reads is worse than admitting Level 2.

@id webapi-put-post-patch
@level mid
@tags http, idempotency, verbs
@source pdf:Q101, docx
@q What is the difference between POST, PUT and PATCH?
@short POST creates/appends and is neither safe nor idempotent; PUT replaces a resource wholesale and is idempotent; PATCH applies a partial modification and is not idempotent by default.
@a
| | POST | PUT | PATCH |
|---|---|---|---|
| **Intent** | Create, or a non-idempotent action | Full replace (create-or-replace at a known URI) | Partial update |
| **Idempotent** | ❌ No | ✅ Yes | ⚠️ Not by default |
| **Safe** | ❌ | ❌ | ❌ |
| **Client knows the URI?** | No — server assigns it | Yes | Yes |
| **Body** | The new resource | The **complete** resource | A description of *changes* |
| **Typical success** | `201 Created` + `Location` | `200 OK` / `204 No Content` | `200 OK` / `204 No Content` |

## Why idempotency is the real distinction

Call `PUT /api/orders/42` with the same body five times: the resource ends in the same state. That means a client, proxy or service mesh can safely retry it after a timeout.

Call `POST /api/orders` five times and you get five orders. This is exactly the "user clicked Pay twice" bug — and why non-idempotent endpoints need an explicit idempotency key.

## PUT is a *full* replacement — the classic bug

```csharp
// PUT /api/users/7  with  { "name": "Deepu", "email": "d@x.com" }
[HttpPut("{id:int}")]
public async Task<IActionResult> Replace(int id, UpdateUserRequest request, CancellationToken ct)
{
    var user = await _db.Users.FindAsync([id], ct);
    if (user is null) return NotFound();

    // Correct PUT semantics: every field is set from the request.
    // Any field the client omitted becomes its default — that is the contract.
    user.Name        = request.Name;
    user.Email       = request.Email;
    user.PhoneNumber = request.PhoneNumber; // omitted by client → null. Intentional.

    await _db.SaveChangesAsync(ct);
    return NoContent();
}
```

Clients that send only the fields they changed to a `PUT` silently wipe the rest. If partial updates are what you want, use `PATCH`.

## PATCH done properly

**JSON Patch (RFC 6902)** — an explicit list of operations, unambiguous about "set to null" vs "leave alone":

```csharp
// PATCH /api/users/7
// Content-Type: application/json-patch+json
// [ { "op": "replace", "path": "/email", "value": "new@x.com" },
//   { "op": "remove",  "path": "/phoneNumber" } ]
[HttpPatch("{id:int}")]
public async Task<IActionResult> Patch(
    int id, [FromBody] JsonPatchDocument<UserPatchModel> patch, CancellationToken ct)
{
    var user = await _db.Users.FindAsync([id], ct);
    if (user is null) return NotFound();

    var model = user.ToPatchModel();
    patch.ApplyTo(model, ModelState);          // records errors, doesn't throw
    if (!ModelState.IsValid) return ValidationProblem(ModelState);

    user.ApplyPatchModel(model);
    await _db.SaveChangesAsync(ct);
    return NoContent();
}
```

Needs the `Microsoft.AspNetCore.Mvc.NewtonsoftJson` package (`AddControllers().AddNewtonsoftJson()`) — `JsonPatchDocument` is not supported by `System.Text.Json`.

**JSON Merge Patch (RFC 7386)** is simpler and far more common in practice — send only the changed fields, `null` means "clear it". The catch: you can't distinguish "explicitly set to null" from "not mentioned" without a tri-state wrapper such as `Optional<T>` or `JsonElement` probing.

## Why PATCH isn't idempotent

Most `PATCH` bodies *are* idempotent in practice, but the spec doesn't guarantee it. `{ "op": "add", "path": "/tags/-", "value": "urgent" }` appends — run it three times, you get three tags.

## Follow-up: is POST ever idempotent?

Yes, if you make it so. Accept an `Idempotency-Key` header, persist the key with the response, and replay the stored response for repeats. That's how Stripe's API works, and it's the standard answer to "how do you stop double payments?"

@id webapi-idempotency-http
@level senior
@tags http, idempotency, reliability
@source pdf:Q102
@q Explain idempotency. Which HTTP methods are idempotent, and which are safe?
@short Idempotent means N identical requests leave the server in the same state as one. GET, HEAD, PUT, DELETE, OPTIONS, TRACE are idempotent; GET, HEAD, OPTIONS, TRACE are also safe (no state change). POST and PATCH are neither.
@a
**Idempotent**: making the same request many times has the same *effect on server state* as making it once. Note it constrains **state**, not the response — `DELETE` returning `204` then `404` is still idempotent, because the resource is gone either way.

**Safe**: the request isn't intended to change state at all. Safe implies idempotent; the reverse isn't true.

| Method | Safe | Idempotent | Cacheable |
|---|---|---|---|
| `GET` | ✅ | ✅ | ✅ |
| `HEAD` | ✅ | ✅ | ✅ |
| `OPTIONS` | ✅ | ✅ | ❌ |
| `TRACE` | ✅ | ✅ | ❌ |
| `PUT` | ❌ | ✅ | ❌ |
| `DELETE` | ❌ | ✅ | ❌ |
| `POST` | ❌ | ❌ | ⚠️ only with explicit freshness headers |
| `PATCH` | ❌ | ❌ | ❌ |

## Why this matters operationally

Idempotency is what makes **retries safe**. Every layer between your client and your handler may retry: HTTP client policies (Polly), load balancers, service meshes, mobile networks, and impatient users hitting F5.

The dangerous case is a request that *succeeded* but whose response was lost — a gateway timeout at 30s while the server committed at 31s. The client can't tell "never happened" from "happened, ack lost". Only idempotency resolves it.

## Making POST idempotent with an idempotency key

```csharp
public sealed class IdempotencyFilter : IAsyncActionFilter
{
    private readonly IDistributedCache _cache;
    public IdempotencyFilter(IDistributedCache cache) => _cache = cache;

    public async Task OnActionExecutionAsync(
        ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var header = context.HttpContext.Request.Headers["Idempotency-Key"].FirstOrDefault();
        if (string.IsNullOrWhiteSpace(header))
        {
            context.Result = new BadRequestObjectResult(
                new ProblemDetails { Title = "Idempotency-Key header is required." });
            return;
        }

        var cacheKey = $"idem:{header}";
        var cached = await _cache.GetStringAsync(cacheKey);
        if (cached is not null)
        {
            // Replay the original response instead of doing the work twice.
            var stored = JsonSerializer.Deserialize<StoredResponse>(cached)!;
            context.Result = new ObjectResult(stored.Body) { StatusCode = stored.StatusCode };
            return;
        }

        var executed = await next();

        if (executed.Result is ObjectResult { StatusCode: >= 200 and < 300 } ok)
        {
            await _cache.SetStringAsync(
                cacheKey,
                JsonSerializer.Serialize(new StoredResponse(ok.StatusCode!.Value, ok.Value)),
                new DistributedCacheEntryOptions { AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(24) });
        }
    }

    private sealed record StoredResponse(int StatusCode, object? Body);
}
```

**Caveat worth raising yourself:** a cache-based filter has a race — two concurrent requests with the same key can both miss. For money, the guarantee belongs in the database: a unique index on the idempotency key, inserted in the same transaction as the business write.

```sql
CREATE UNIQUE INDEX UX_Payments_IdempotencyKey
    ON Payments (IdempotencyKey) WHERE IdempotencyKey IS NOT NULL;
```

Catch the duplicate-key violation and return the existing record. The database is the only component that can arbitrate this atomically.

## Related: conditional requests

`If-Match` with an ETag gives you idempotency *and* optimistic concurrency:

```http
PUT /api/orders/42
If-Match: "a1b2c3"
```

Return `412 Precondition Failed` if the ETag no longer matches — the resource changed under the client.

@id webapi-401-403
@level mid
@tags http, security, status-codes
@source pdf:Q103
@q What is the difference between 401 Unauthorized and 403 Forbidden?
@short 401 means "I don't know who you are" — authentication is missing, malformed or expired, and the client should retry with credentials. 403 means "I know who you are and you still can't do this" — retrying won't help.
@a
The names are historically confusing: **401 is really "Unauthenticated"** and **403 is really "Unauthorized"**.

| | 401 Unauthorized | 403 Forbidden |
|---|---|---|
| **Meaning** | Who are you? | I know you. No. |
| **Cause** | No/expired/invalid token | Valid identity, insufficient permission |
| **Required header** | `WWW-Authenticate` (per RFC 9110) | none |
| **Client should** | Authenticate and retry | Not retry — show "access denied" |
| **SPA should** | Refresh the token, then retry once | Route to an error page |

## How ASP.NET Core produces each

The distinction is baked into the authentication/authorization split:

```csharp
app.UseAuthentication(); // sets HttpContext.User; a bad token leaves it unauthenticated
app.UseAuthorization();  // evaluates policies against that User
```

- `[Authorize]` on an endpoint with **no valid principal** → the authentication handler's `ChallengeAsync` → **401**.
- `[Authorize(Roles = "Admin")]` with a **valid principal lacking the role** → `ForbidAsync` → **403**.

```csharp
[Authorize]                                   // 401 if not signed in
[HttpDelete("{id:guid}")]
public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
{
    var order = await _orders.FindAsync(id, ct);
    if (order is null) return NotFound();

    // Explicit resource-based check → 403, because identity is fine
    // but this user doesn't own this order.
    if (order.CustomerId != User.GetCustomerId())
        return Forbid();

    await _orders.DeleteAsync(id, ct);
    return NoContent();
}
```

`Forbid()` and `Challenge()` run through the auth scheme; `new StatusCodeResult(403)` bypasses it. Prefer the former so your scheme can add the right headers.

## The security nuance interviewers probe

Sometimes **403 leaks information**. If `GET /api/documents/{id}` returns `403` for a document that exists and `404` for one that doesn't, an attacker can enumerate valid IDs — that's an IDOR-adjacent information disclosure.

For sensitive resources, return **404 for both cases**:

```csharp
var doc = await _docs.FindAsync(id, ct);
// Deliberately indistinguishable: "doesn't exist" and "not yours" look identical.
if (doc is null || doc.OwnerId != User.GetUserId())
    return NotFound();
```

GitHub does exactly this for private repositories. Raising this trade-off unprompted lands well.

## Related codes people confuse with these

- **`400 Bad Request`** — malformed syntax. Not an auth outcome.
- **`422 Unprocessable Content`** — syntactically valid, semantically wrong.
- **`419` / `440`** — non-standard "session expired" codes; don't invent these, use `401`.

@id webapi-iactionresult
@level mid
@tags controllers, return-types, openapi
@source docx
@q What is the difference between IActionResult and ActionResult<T> in .NET Core?
@short IActionResult only says "some HTTP result"; ActionResult<T> adds the success payload type, so Swagger/OpenAPI and clients get a typed contract while you can still return NotFound() or BadRequest().
@a
All three common shapes compile, but they expose different amounts of information:

```csharp
// 1. Concrete type — clearest contract, but you can't return 404 without throwing.
[HttpGet("{id:guid}")]
public async Task<OrderDto> GetById(Guid id, CancellationToken ct) => ...;

// 2. IActionResult — total flexibility, zero type information.
[HttpGet("{id:guid}")]
public async Task<IActionResult> GetById(Guid id, CancellationToken ct)
{
    var order = await _orders.FindAsync(id, ct);
    return order is null ? NotFound() : Ok(order); // returns object, as far as tooling knows
}

// 3. ActionResult<T> — flexibility AND the payload type. Usually the right default.
[HttpGet("{id:guid}")]
[ProducesResponseType(StatusCodes.Status404NotFound)]
public async Task<ActionResult<OrderDto>> GetById(Guid id, CancellationToken ct)
{
    var order = await _orders.FindAsync(id, ct);
    return order is null ? NotFound() : Ok(order);
}
```

## Why `ActionResult<T>` wins by default

`ActionResult<T>` has **implicit conversion operators** from both `T` and `ActionResult`. That's what lets you write `return order;` *and* `return NotFound();` from the same method — and it's why the framework's `ApiExplorer` can infer that a `200` carries an `OrderDto`.

Without it you must annotate manually or your generated OpenAPI/Swagger says the 200 response body is `object`, which then produces useless generated clients:

```csharp
// With IActionResult you have to spell out what ActionResult<T> already knows:
[ProducesResponseType<OrderDto>(StatusCodes.Status200OK)]
[ProducesResponseType(StatusCodes.Status404NotFound)]
public async Task<IActionResult> GetById(Guid id) { ... }
```

## Trade-offs at a glance

| Return type | Multiple status codes | Type-safe contract | OpenAPI without attributes | Unit-test friction |
|---|---|---|---|---|
| `T` | ❌ (must throw) | ✅ | ✅ | lowest — assert on the object |
| `IActionResult` | ✅ | ❌ | ❌ | highest — cast the result |
| `ActionResult<T>` | ✅ | ✅ | ✅ (200 inferred) | medium — `result.Result as OkObjectResult` |

## Testing implication

```csharp
[Fact]
public async Task GetById_returns_404_when_missing()
{
    var result = await _controller.GetById(Guid.NewGuid(), default);
    Assert.IsType<NotFoundResult>(result.Result);   // .Result is the ActionResult side
}

[Fact]
public async Task GetById_returns_the_order()
{
    var result = await _controller.GetById(_knownId, default);
    var ok = Assert.IsType<OkObjectResult>(result.Result);
    var dto = Assert.IsType<OrderDto>(ok.Value);
    Assert.Equal(_knownId, dto.Id);
}
```

## The Minimal API equivalent

Minimal APIs solved the same problem differently, with `TypedResults` and the union type `Results<T1, T2>`:

```csharp
app.MapGet("/orders/{id:guid}",
    async Task<Results<Ok<OrderDto>, NotFound>> (Guid id, IOrderService svc, CancellationToken ct) =>
    {
        var order = await svc.FindAsync(id, ct);
        return order is null ? TypedResults.NotFound() : TypedResults.Ok(order);
    });
```

`Results<Ok<OrderDto>, NotFound>` declares *every* possible status code in the signature, so OpenAPI is fully described with no attributes at all — and the compiler stops you returning a status you didn't declare. It's the most precise of the options.

**One-line summary for the interview:** prefer `ActionResult<T>` in controllers and `Results<...>`/`TypedResults` in Minimal APIs; reach for bare `IActionResult` only when the payload genuinely varies.

@id webapi-model-binding
@level mid
@tags model-binding, controllers
@source pdf:Q81, pdf:Q82
@q What is model binding, and what is the difference between [FromBody], [FromQuery], [FromRoute] and [FromForm]?
@short Model binding maps HTTP request data onto action-parameter CLR types. The attributes force a specific source; without them [ApiController] infers complex types from the body and simple types from route/query. Only one parameter can come [FromBody].
@a
Model binding is the framework step that turns raw HTTP text into typed method arguments — parsing route values, query strings, form fields, headers and the body, then running validation.

## The sources

| Attribute | Reads from | Typical use |
|---|---|---|
| `[FromRoute]` | URL path segments | `/orders/{id}` |
| `[FromQuery]` | Query string | filters, paging, sorting |
| `[FromBody]` | Request body, deserialised by the configured formatter | `POST`/`PUT` payloads |
| `[FromForm]` | `application/x-www-form-urlencoded` or `multipart/form-data` | file uploads, HTML forms |
| `[FromHeader]` | A request header | `Idempotency-Key`, `X-Correlation-Id` |
| `[FromServices]` | The DI container, not the request | resolving a service per-action |
| `[AsParameters]` | Explodes a struct/record into individual bound params | Minimal API query objects |

```csharp
[HttpPost("customers/{customerId:guid}/orders")]
public async Task<ActionResult<OrderDto>> Create(
    [FromRoute]  Guid customerId,          // from the path
    [FromQuery]  bool notify,              // ?notify=true
    [FromHeader(Name = "Idempotency-Key")] string idempotencyKey,
    [FromBody]   CreateOrderRequest body,  // the JSON payload
    CancellationToken ct)                  // special-cased, never bound
{ ... }
```

## Inference rules under `[ApiController]`

This is the part that trips people up. With `[ApiController]`, binding sources are **inferred**, so most attributes are redundant:

1. Parameter name matches a route template token → **`[FromRoute]`**
2. Complex type (a class/record that isn't a "simple" type) → **`[FromBody]`**
3. Types with a `TryParse`, and `IFormFile`/`IFormFileCollection` → **`[FromForm]`**
4. Everything else (simple types: `int`, `string`, `Guid`, `DateTime`, enums) → **`[FromQuery]`**
5. Types registered in DI → **`[FromServices]`**

Without `[ApiController]`, complex types default to **query/form**, not body — which is exactly why a plain MVC controller silently receives an all-null model from a JSON `POST`.

## Rules and gotchas worth stating

**Only one `[FromBody]` parameter per action.** The body is a forward-only stream read once. Two body parameters throw at startup. If you need multiple values, wrap them in one request record — which is better API design anyway.

**Binding `GET` bodies doesn't work by default** and shouldn't; put filters in the query string. For complex search criteria, bind an object from the query:

```csharp
public sealed record OrderQuery(
    string? Status, DateOnly? From, DateOnly? To, int Page = 1, int PageSize = 20);

// GET /api/orders?status=Pending&from=2026-01-01&page=2
[HttpGet]
public Task<ActionResult<PagedResult<OrderDto>>> Search([FromQuery] OrderQuery query, ...)
```

**Binding failure vs validation failure.** `?page=abc` for an `int page` is a *binding* error and lands in `ModelState` as a type-conversion message you don't control. `?page=-5` binds fine and is caught by *validation*. Both produce `400`, but only the second gives a friendly message — so validate ranges rather than relying on binding.

**Overposting is a binding concern.** Binding straight to an EF entity lets a caller set fields you never intended:

```csharp
// ❌ Caller can POST { "isAdmin": true } or { "id": 999 }
public async Task<IActionResult> Create(User user) { _db.Users.Add(user); ... }

// ✅ Bind to a request DTO that only contains what a client may set.
public sealed record CreateUserRequest(string Name, string Email);
```

**`CancellationToken` is special-cased** — it's supplied from `HttpContext.RequestAborted`, never bound from the request.

## Customising it

- `IModelBinder` + `IModelBinderProvider` for genuinely custom formats (e.g. a comma-separated list into a strongly-typed ID collection).
- `TypeConverter` or a `static TryParse` on your type is usually enough for simple types — the framework picks it up automatically.
- `[ModelBinder(typeof(MyBinder))]` to apply one to a single parameter.

@id webapi-versioning
@level senior
@tags versioning, api-design, backward-compatibility
@source pdf:Q107, pdf:Q108, pdf:Q109, docx
@q How do you implement versioning in a Web API, and how do you avoid breaking existing consumers?
@short Four strategies — URL segment, query string, custom header, and media-type negotiation. Use Asp.Versioning.Mvc, prefer URL segments for public APIs, and treat additive-only change plus a deprecation window as the real compatibility mechanism.
@a
## The four strategies

| Strategy | Example | Pros | Cons |
|---|---|---|---|
| **URL segment** | `/api/v2/orders` | Obvious, cache/CDN-friendly, trivially testable in a browser | URI for a resource changes across versions — purists object |
| **Query string** | `/api/orders?api-version=2.0` | Easy to default, URI stays stable | Easy to forget; messier caching |
| **Custom header** | `X-Api-Version: 2.0` | Clean URIs | Invisible in a browser, awkward to curl, breaks naive caches |
| **Media type** | `Accept: application/json;v=2.0` | Most "correct" per HTTP | Highest friction; poor tooling support |

**What I'd pick:** URL segment for public/partner APIs — discoverability and cacheability beat purity, and every gateway understands it. Header or media-type versioning for internal APIs where clients are generated from OpenAPI anyway.

## Implementation with `Asp.Versioning`

The modern package is `Asp.Versioning.Mvc` (+ `Asp.Versioning.Mvc.ApiExplorer` for Swagger); the old `Microsoft.AspNetCore.Mvc.Versioning` is its predecessor.

```csharp
builder.Services
    .AddApiVersioning(options =>
    {
        options.DefaultApiVersion = new ApiVersion(1, 0);
        options.AssumeDefaultVersionWhenUnspecified = true; // don't break unversioned callers
        options.ReportApiVersions = true;                   // api-supported-versions header
        options.ApiVersionReader = ApiVersionReader.Combine( // accept several styles
            new UrlSegmentApiVersionReader(),
            new QueryStringApiVersionReader("api-version"),
            new HeaderApiVersionReader("X-Api-Version"));
    })
    .AddApiExplorer(options =>
    {
        options.GroupNameFormat = "'v'VVV";
        options.SubstituteApiVersionInUrl = true; // /api/v{version}/… resolves in Swagger
    });
```

```csharp
[ApiController]
[Route("api/v{version:apiVersion}/orders")]
[ApiVersion("1.0", Deprecated = true)]   // still served, advertised as deprecated
[ApiVersion("2.0")]
public sealed class OrdersController : ControllerBase
{
    [HttpGet("{id:guid}")]
    [MapToApiVersion("1.0")]
    public Task<ActionResult<OrderDtoV1>> GetV1(Guid id, CancellationToken ct) => ...;

    [HttpGet("{id:guid}")]
    [MapToApiVersion("2.0")]
    public Task<ActionResult<OrderDtoV2>> GetV2(Guid id, CancellationToken ct) => ...;
}
```

`Deprecated = true` surfaces in the `api-deprecated-versions` response header — machine-readable notice, not just release notes.

Minimal APIs use version sets:

```csharp
var versions = app.NewApiVersionSet()
    .HasApiVersion(new ApiVersion(1, 0))
    .HasApiVersion(new ApiVersion(2, 0))
    .ReportApiVersions()
    .Build();

app.MapGet("/api/v{version:apiVersion}/orders/{id:guid}", GetOrderV2)
   .WithApiVersionSet(versions)
   .MapToApiVersion(new ApiVersion(2, 0));
```

## The part that actually prevents breakage

Versioning is the escape hatch. Compatibility discipline is the real answer:

**Additive-only changes are safe.** Adding an optional field, a new endpoint, or a new enum member *that old clients can ignore* needs no new version. Tolerant readers (`System.Text.Json` ignores unknown properties by default) make this work.

**These are breaking, always:**
- Removing or renaming a field
- Narrowing a type (`string` → `int`) or tightening validation
- Changing the meaning of an existing field — the worst kind, because it compiles and silently corrupts
- Making an optional request field required
- Changing a success status code or error shape

**Deprecation process, not just a header:**
1. Ship v2; keep v1 fully working.
2. Mark v1 deprecated in headers, OpenAPI and docs, with a firm sunset date (see the `Sunset` header, RFC 8594).
3. **Instrument per-version usage** — log the resolved API version with the client ID on every request. You cannot retire a version you can't measure.
4. Contact the remaining callers directly. Dashboards find them; emails move them.
5. Retire only after usage hits zero and the window has passed.

**Keep versions cheap.** Version the *contract*, not the whole stack: v1 and v2 controllers should map to one shared domain service, with per-version DTO mapping at the edge. Two parallel implementations of the same business logic is how a v3 becomes unaffordable.

> A good closing line: "The number of live versions is a maintenance budget. I aim for two — current and previous — with a published sunset date on the previous one."

@id webapi-global-exception
@level mid
@tags error-handling, problem-details, middleware
@source pdf:Q123, pdf:Q124, pdf:Q125, pdf:Q126, docx
@q How would you implement global exception handling and return consistent error responses from all APIs?
@short Use IExceptionHandler (.NET 8+) registered via AddExceptionHandler plus UseExceptionHandler, map exception types to status codes, and return RFC 9457 ProblemDetails with a correlation id. Never leak stack traces outside Development.
@a
Three mechanisms exist, and knowing when each applies is the answer.

## The modern approach: `IExceptionHandler` (.NET 8+)

```csharp
public sealed class GlobalExceptionHandler : IExceptionHandler
{
    private readonly IProblemDetailsService _problemDetails;
    private readonly ILogger<GlobalExceptionHandler> _logger;

    public GlobalExceptionHandler(
        IProblemDetailsService problemDetails, ILogger<GlobalExceptionHandler> logger)
    {
        _problemDetails = problemDetails;
        _logger = logger;
    }

    public async ValueTask<bool> TryHandleAsync(
        HttpContext context, Exception exception, CancellationToken ct)
    {
        var (status, title) = exception switch
        {
            NotFoundException          => (StatusCodes.Status404NotFound,   "Resource not found"),
            ValidationException        => (StatusCodes.Status400BadRequest, "Validation failed"),
            BusinessRuleException      => (StatusCodes.Status409Conflict,   "Business rule violated"),
            DbUpdateConcurrencyException => (StatusCodes.Status409Conflict, "The record was modified by someone else"),
            UnauthorizedAccessException => (StatusCodes.Status403Forbidden, "Access denied"),
            TimeoutException           => (StatusCodes.Status504GatewayTimeout, "Upstream timed out"),
            OperationCanceledException => (StatusCodes.Status499ClientClosedRequest, "Request cancelled"),
            _                          => (StatusCodes.Status500InternalServerError, "An unexpected error occurred"),
        };

        // 5xx is our bug: log as Error. 4xx is the caller's: Warning, so alerts stay meaningful.
        if (status >= 500)
            _logger.LogError(exception, "Unhandled exception on {Method} {Path}",
                context.Request.Method, context.Request.Path);
        else
            _logger.LogWarning(exception, "Handled {ExceptionType}: {Message}",
                exception.GetType().Name, exception.Message);

        context.Response.StatusCode = status;

        return await _problemDetails.TryWriteAsync(new ProblemDetailsContext
        {
            HttpContext = context,
            Exception = exception,
            ProblemDetails = new ProblemDetails
            {
                Status = status,
                Title = title,
                // Safe to echo our own exception messages; never a raw framework message.
                Detail = status >= 500 ? "See the trace id for details." : exception.Message,
                Type = $"https://httpstatuses.io/{status}",
                Instance = $"{context.Request.Method} {context.Request.Path}",
            },
        });
    }
}
```

Registration — order matters, and `UseExceptionHandler` must be early in the pipeline so it wraps everything after it:

```csharp
builder.Services.AddExceptionHandler<GlobalExceptionHandler>();
builder.Services.AddProblemDetails(options =>
{
    options.CustomizeProblemDetails = ctx =>
    {
        // A trace id on every error is the single highest-value thing you can add.
        ctx.ProblemDetails.Extensions["traceId"] =
            Activity.Current?.Id ?? ctx.HttpContext.TraceIdentifier;
        ctx.ProblemDetails.Extensions["requestId"] = ctx.HttpContext.TraceIdentifier;
    };
});

var app = builder.Build();

app.UseExceptionHandler();   // first, so it catches everything downstream
app.UseStatusCodePages();    // ProblemDetails for bare 404/405 with no body
```

You can register **multiple handlers**; they run in registration order until one returns `true`. That's useful for keeping a focused `ValidationExceptionHandler` separate from the catch-all.

## The output — RFC 9457 Problem Details

```json
{
  "type": "https://httpstatuses.io/409",
  "title": "Business rule violated",
  "status": 409,
  "detail": "Order 42 has already shipped and cannot be cancelled.",
  "instance": "POST /api/v1/orders/42/cancel",
  "traceId": "00-8a3c1f...-01",
  "requestId": "0HN7GK2P9QJ1U:00000003"
}
```

RFC 9457 (which obsoletes RFC 7807) is worth naming — it means clients get one predictable error shape, and `Content-Type: application/problem+json` tells them so.

For validation errors, `ValidationProblemDetails` adds the per-field `errors` dictionary:

```json
{
  "title": "One or more validation errors occurred.",
  "status": 400,
  "errors": {
    "Email": ["'Email' is not a valid email address."],
    "Quantity": ["'Quantity' must be greater than 0."]
  }
}
```

## The two older mechanisms

**`UseExceptionHandler` with an inline lambda** — fine for small services, and still what `IExceptionHandler` runs on top of:

```csharp
app.UseExceptionHandler(handler => handler.Run(async context =>
{
    var feature = context.Features.Get<IExceptionHandlerFeature>();
    context.Response.StatusCode = StatusCodes.Status500InternalServerError;
    await context.Response.WriteAsJsonAsync(new ProblemDetails { /* … */ });
}));
```

**Custom middleware with try/catch** — the pre-.NET 8 pattern. Still valid, and still what you'll find in existing codebases:

```csharp
public sealed class ExceptionMiddleware
{
    private readonly RequestDelegate _next;
    public ExceptionMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(HttpContext context)
    {
        try { await _next(context); }
        catch (Exception ex) { /* map, log, write ProblemDetails */ }
    }
}
```

**`IExceptionFilter` / `ExceptionFilterAttribute`** is the MVC-only option. It sees `ActionContext` (useful — you know the controller and action), but it **only catches exceptions from the MVC pipeline**. Exceptions in earlier middleware, in model binding, or in Minimal API endpoints escape it. That limitation is the usual reason to prefer middleware/`IExceptionHandler`.

## Rules that matter in production

- **Never leak internals outside Development.** No stack traces, no SQL, no connection strings, no inner-exception chains. Log them; return a trace id.
- **Log 5xx as `Error`, 4xx as `Warning`.** Otherwise a client sending bad input pages your on-call.
- **`OperationCanceledException` is usually not an error** — it's a client that hung up. Logging it as `Error` creates phantom incident noise.
- **Don't use exceptions for expected control flow.** "Order not found" on a lookup is a `404` return, not a thrown exception; throwing costs ~microseconds each and destroys hot-path throughput.
- **`UseDeveloperExceptionPage()`** only inside `if (app.Environment.IsDevelopment())`.
- **Correlate.** Emit `traceId` from `Activity.Current` so the error a user reports maps to a distributed trace in App Insights.

@id webapi-validation
@level mid
@tags validation, fluentvalidation, dataannotations
@source pdf:Q110, pdf:Q111, pdf:Q112, pdf:Q113, pdf:Q114
@q What is FluentValidation and why might you use it over DataAnnotations?
@short DataAnnotations are attributes on the model — quick, but limited to simple per-property rules and awkward to test or inject into. FluentValidation puts rules in a separate testable class with conditionals, cross-property logic, async DB checks and DI.
@a
| | DataAnnotations | FluentValidation |
|---|---|---|
| **Where rules live** | Attributes on the DTO | A separate `AbstractValidator<T>` |
| **Cross-property rules** | Painful (`IValidatableObject`) | First-class (`When`, `Must`, `RuleFor(x => x)`) |
| **Async / DB-backed rules** | Not supported | `MustAsync`, `WhenAsync` |
| **DI into rules** | No | Constructor injection |
| **Unit-testable in isolation** | Awkward | Trivial |
| **Conditional rule sets** | No | `RuleSet`, `When` |
| **Keeps DTOs clean** | Cluttered with attributes | POCOs stay POCOs |
| **Built in?** | ✅ | ❌ NuGet package |

## The setup

```csharp
builder.Services.AddValidatorsFromAssemblyContaining<CreateOrderRequestValidator>();
builder.Services.AddFluentValidationAutoValidation();  // FluentValidation.AspNetCore
```

## A validator that shows what attributes can't do

```csharp
public sealed class CreateOrderRequestValidator : AbstractValidator<CreateOrderRequest>
{
    public CreateOrderRequestValidator(ICustomerRepository customers, IProductRepository products)
    {
        RuleFor(x => x.CustomerId)
            .NotEmpty()
            // Async, DB-backed, with an injected dependency. Impossible with DataAnnotations.
            .MustAsync(async (id, ct) => await customers.ExistsAsync(id, ct))
                .WithMessage("Customer {PropertyValue} does not exist.")
            .WithErrorCode("CUSTOMER_NOT_FOUND");

        RuleFor(x => x.Items)
            .NotEmpty().WithMessage("An order must contain at least one item.")
            .Must(items => items.Select(i => i.ProductId).Distinct().Count() == items.Count)
                .WithMessage("Duplicate products — merge them into a single line with a higher quantity.");

        // Child-collection validation: each item gets its own validator,
        // and error paths come back as Items[0].Quantity.
        RuleForEach(x => x.Items).SetValidator(new OrderItemValidator(products));

        // Cross-property rule with a condition.
        When(x => x.DiscountCode is not null, () =>
        {
            RuleFor(x => x.DiscountCode)
                .Matches("^[A-Z0-9]{6,12}$").WithMessage("Malformed discount code.");

            RuleFor(x => x)
                .Must(x => x.Items.Sum(i => i.UnitPrice * i.Quantity) >= 50m)
                .WithName("DiscountCode")
                .WithMessage("Discount codes require a subtotal of at least 50.");
        });

        // Delivery date must be a future business day — real logic, not a regex.
        RuleFor(x => x.RequestedDeliveryDate)
            .GreaterThan(_ => DateOnly.FromDateTime(DateTime.UtcNow))
            .Must(BeABusinessDay).WithMessage("Deliveries are not scheduled on weekends.");
    }

    private static bool BeABusinessDay(DateOnly date)
        => date.DayOfWeek is not (DayOfWeek.Saturday or DayOfWeek.Sunday);
}

public sealed class OrderItemValidator : AbstractValidator<OrderItemRequest>
{
    public OrderItemValidator(IProductRepository products)
    {
        RuleFor(x => x.Quantity).InclusiveBetween(1, 1000);
        RuleFor(x => x.UnitPrice).GreaterThan(0);
        RuleFor(x => x.ProductId)
            .MustAsync(async (id, ct) => await products.IsAvailableAsync(id, ct))
            .WithMessage("Product {PropertyValue} is not available for sale.");
    }
}
```

## Returning errors as Problem Details

Auto-validation writes to `ModelState`, so `[ApiController]` already produces `ValidationProblemDetails`. For explicit control — and this is the pattern I prefer, because validation failure is not an exception — validate inside the handler or a filter:

```csharp
public sealed class ValidationFilter<T> : IEndpointFilter where T : class
{
    public async ValueTask<object?> InvokeAsync(
        EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var model = context.Arguments.OfType<T>().FirstOrDefault();
        var validator = context.HttpContext.RequestServices.GetService<IValidator<T>>();

        if (model is not null && validator is not null)
        {
            var result = await validator.ValidateAsync(model, context.HttpContext.RequestAborted);
            if (!result.IsValid)
                return TypedResults.ValidationProblem(result.ToDictionary());
        }

        return await next(context);
    }
}

app.MapPost("/orders", CreateOrder).AddEndpointFilter<ValidationFilter<CreateOrderRequest>>();
```

`result.ToDictionary()` produces exactly the `errors` shape `ValidationProblemDetails` expects.

## Testing — the strongest practical argument

```csharp
[Fact]
public async Task Rejects_duplicate_products()
{
    var validator = new CreateOrderRequestValidator(_customers, _products);
    var request = new CreateOrderRequest(_customerId, [
        new OrderItemRequest(_productId, 1, 10m),
        new OrderItemRequest(_productId, 2, 10m),
    ], DiscountCode: null, RequestedDeliveryDate: _monday);

    var result = await validator.TestValidateAsync(request);

    result.ShouldHaveValidationErrorFor(x => x.Items)
          .WithErrorMessage("Duplicate products — merge them into a single line with a higher quantity.");
}
```

`TestValidateAsync` comes from `FluentValidation.TestHelper`. Validation rules are business rules; being able to unit-test them without spinning up the HTTP stack is worth a lot.

## Where I'd draw the line

Use **DataAnnotations** for trivial DTOs where `[Required]`/`[StringLength]` says everything — and note that they also drive OpenAPI schema constraints, which FluentValidation doesn't do out of the box.

Use **FluentValidation** once rules become conditional, cross-property, or need data.

**A caution worth volunteering:** async DB checks inside validators create a TOCTOU race — the customer can be deleted between validation and the write. Validators give good error messages; the database's foreign keys and unique indexes give the actual guarantee. Keep both.

@id webapi-middleware-vs-filters
@level senior
@tags middleware, filters, pipeline
@source docx, pdf:Q95
@q What is the difference between Middleware, Action Filters and Endpoint Filters? When would you use each?
@short Middleware wraps every request and knows nothing about MVC. Filters run inside MVC and see the controller, action, arguments and model state. Endpoint filters are the Minimal API equivalent. Cross-cutting HTTP concerns → middleware; concerns needing action context → filters.
@a
| | Middleware | Filters (MVC) | Endpoint Filters (Minimal API) |
|---|---|---|---|
| **Scope** | Every request through the pipeline | Only requests that reach MVC | One endpoint / route group |
| **Knows the action?** | ❌ | ✅ controller, action, parameters, `ModelState` | ✅ arguments via `context.Arguments` |
| **Can short-circuit?** | ✅ | ✅ | ✅ |
| **Runs for static files, health checks?** | ✅ | ❌ | ❌ |
| **Registered** | `app.Use…` | attribute, controller, or global `MvcOptions.Filters` | `.AddEndpointFilter<T>()` |
| **DI** | ctor (singleton) or `IMiddlewareFactory` | `[ServiceFilter]`, `[TypeFilter]`, or ctor | ctor / `RequestServices` |

## Where they sit

```
Request
  → Middleware: exception handler
  → Middleware: HTTPS redirect, HSTS
  → Middleware: routing            ← endpoint selected here
  → Middleware: CORS
  → Middleware: authentication     ← HttpContext.User set
  → Middleware: authorization
  → Middleware: rate limiter
      → Endpoint execution
          → Authorization filters
          → Resource filters (before)
              → Model binding + validation
              → Action filters (before)
                  → ACTION METHOD
              → Action filters (after)
              → Exception filters (on throw)
          → Resource filters (after)
          → Result filters → result executed
Response ← unwinds back out through the middleware
```

The critical structural fact: **model binding happens inside MVC**, after all middleware. Middleware cannot see your bound model — only the raw request. That single fact decides most "which one?" questions.

## Use middleware when

The concern is about **HTTP itself** and applies to everything:

```csharp
public sealed class CorrelationIdMiddleware
{
    private const string HeaderName = "X-Correlation-Id";
    private readonly RequestDelegate _next;

    public CorrelationIdMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(HttpContext context, ILogger<CorrelationIdMiddleware> logger)
    {
        var correlationId = context.Request.Headers[HeaderName].FirstOrDefault()
                            ?? Activity.Current?.TraceId.ToString()
                            ?? Guid.NewGuid().ToString("n");

        context.Items[HeaderName] = correlationId;
        // Set the header before anything writes to the body — headers lock once flushed.
        context.Response.OnStarting(() =>
        {
            context.Response.Headers[HeaderName] = correlationId;
            return Task.CompletedTask;
        });

        // Every log line in this request now carries the id.
        using (logger.BeginScope(new Dictionary<string, object> { ["CorrelationId"] = correlationId }))
        {
            await _next(context);
        }
    }
}
```

Good middleware candidates: exception handling, request/response logging, correlation IDs, authentication, CORS, HTTPS redirection, compression, rate limiting, static files, health checks, tenant resolution from a host header.

## Use a filter when

You need **action context** — the bound model, the action's attributes, `ModelState`, or the result before it's serialised:

```csharp
// Audit what was actually called, with the resolved arguments and the outcome.
public sealed class AuditActionFilter : IAsyncActionFilter
{
    private readonly IAuditLog _audit;
    public AuditActionFilter(IAuditLog audit) => _audit = audit;

    public async Task OnActionExecutionAsync(
        ActionExecutingContext context, ActionExecutionDelegate next)
    {
        // Available here and nowhere in middleware:
        var action = context.ActionDescriptor.DisplayName;
        var args = context.ActionArguments;              // the BOUND model
        var skipAudit = context.ActionDescriptor.EndpointMetadata.OfType<NoAuditAttribute>().Any();

        var executed = await next();

        if (!skipAudit)
        {
            await _audit.RecordAsync(new AuditEntry(
                Action: action,
                UserId: context.HttpContext.User.GetUserId(),
                Arguments: args,
                Succeeded: executed.Exception is null,
                StatusCode: (executed.Result as IStatusCodeActionResult)?.StatusCode));
        }
    }
}
```

The five filter types, in execution order:

1. **Authorization filters** — first, short-circuit unauthorised requests before anything expensive.
2. **Resource filters** — wrap everything including model binding. The right place for MVC-level caching (`OnResourceExecuting` can set the result and skip binding entirely).
3. **Action filters** — around the action method; see and can mutate arguments and the result.
4. **Exception filters** — unhandled exceptions from the action.
5. **Result filters** — around result execution/serialisation.

## Ordering rules

Default scope order is **Global → Controller → Action** on the way in, and reversed on the way out. Override with `IOrderedFilter`:

```csharp
[TypeFilter<AuditActionFilter>(Order = 10)]  // lower Order runs earlier
```

`Order` beats scope: an action filter with `Order = -1` runs before a global filter with `Order = 0`.

## Endpoint filters — the Minimal API answer

```csharp
public sealed class TimingFilter : IEndpointFilter
{
    private readonly ILogger<TimingFilter> _logger;
    public TimingFilter(ILogger<TimingFilter> logger) => _logger = logger;

    public async ValueTask<object?> InvokeAsync(
        EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var start = Stopwatch.GetTimestamp();
        var result = await next(context);
        var elapsed = Stopwatch.GetElapsedTime(start);

        if (elapsed.TotalMilliseconds > 500)
            _logger.LogWarning("Slow endpoint {Endpoint} took {Elapsed}ms",
                context.HttpContext.GetEndpoint()?.DisplayName, elapsed.TotalMilliseconds);

        return result;
    }
}

var group = app.MapGroup("/api/orders")
               .AddEndpointFilter<TimingFilter>()   // applies to the whole group
               .RequireAuthorization();

group.MapPost("/", CreateOrder).AddEndpointFilter<ValidationFilter<CreateOrderRequest>>();
```

Simpler model than MVC filters — one interface, `next(context)`, return the result — and it composes onto route groups.

## The interview-ready decision rule

> "Does the concern need to know *which action* is running, or the *bound model*? If yes, it's a filter. If it's about the HTTP request/response and should apply to everything — including static files and health checks — it's middleware. In Minimal APIs I reach for endpoint filters and route groups instead of MVC filters."

@id webapi-rate-limiting
@level senior
@tags rate-limiting, resilience, throttling
@source docx, extra
@q What is rate limiting, and how do you implement it in a .NET Web API?
@short Capping requests per client per window to protect capacity and prevent abuse. .NET 7+ ships Microsoft.AspNetCore.RateLimiting with fixed window, sliding window, token bucket and concurrency limiters — partition by API key or user, return 429 with Retry-After.
@a
Rate limiting protects a finite resource from being consumed faster than it can serve. Three distinct motivations, and they need different configurations:

1. **Abuse prevention** — credential stuffing, scraping, DoS.
2. **Fair use / multi-tenancy** — one noisy tenant must not starve the rest.
3. **Backpressure** — shed load deliberately rather than collapsing when a downstream dependency saturates.

## The four built-in algorithms

| Algorithm | Behaviour | Best for |
|---|---|---|
| **Fixed window** | N requests per fixed interval, counter resets on the boundary | Simple quotas. Weakness: 2N burst across a boundary |
| **Sliding window** | Window divided into segments that roll forward | Smoother than fixed, still simple to reason about |
| **Token bucket** | Tokens refill at a steady rate; each request takes one | Steady average rate **with** controlled bursts — usually the best default for public APIs |
| **Concurrency** | Caps in-flight requests, not arrival rate | Protecting a bounded downstream (a DB with 100 connections, a legacy SOAP service) |

## Implementation

```csharp
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

    // Per-authenticated-user token bucket; anonymous callers share a per-IP bucket.
    options.AddPolicy("per-user", httpContext =>
    {
        var partitionKey = httpContext.User.Identity?.IsAuthenticated == true
            ? $"user:{httpContext.User.GetUserId()}"
            : $"ip:{httpContext.Connection.RemoteIpAddress}";

        return RateLimitPartition.GetTokenBucketLimiter(partitionKey, _ =>
            new TokenBucketRateLimiterOptions
            {
                TokenLimit = 100,                                  // burst capacity
                TokensPerPeriod = 20,                              // sustained 20/s
                ReplenishmentPeriod = TimeSpan.FromSeconds(1),
                QueueLimit = 0,                                    // reject, don't queue
                QueueProcessingOrder = QueueProcessingOrder.OldestFirst,
                AutoReplenishment = true,
            });
    });

    // Tight limit on login to blunt credential stuffing.
    options.AddFixedWindowLimiter("login", o =>
    {
        o.PermitLimit = 5;
        o.Window = TimeSpan.FromMinutes(1);
        o.QueueLimit = 0;
    });

    // Protect a downstream that only tolerates 20 concurrent calls.
    options.AddConcurrencyLimiter("legacy-backend", o =>
    {
        o.PermitLimit = 20;
        o.QueueLimit = 50;
        o.QueueProcessingOrder = QueueProcessingOrder.OldestFirst;
    });

    // Tier limits by subscription — the multi-tenant case.
    options.AddPolicy("by-tier", httpContext =>
    {
        var tier = httpContext.User.FindFirst("subscription_tier")?.Value ?? "free";
        var permits = tier switch { "enterprise" => 10_000, "pro" => 1_000, _ => 60 };

        return RateLimitPartition.GetFixedWindowLimiter(
            $"{tier}:{httpContext.User.GetUserId()}",
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = permits, Window = TimeSpan.FromMinutes(1),
            });
    });

    // A good 429 tells the client when to come back.
    options.OnRejected = async (context, ct) =>
    {
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.HttpContext.Response.Headers.RetryAfter =
                ((int)retryAfter.TotalSeconds).ToString(NumberFormatInfo.InvariantInfo);

        context.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        await context.HttpContext.Response.WriteAsJsonAsync(new ProblemDetails
        {
            Status = StatusCodes.Status429TooManyRequests,
            Title = "Too many requests",
            Detail = "Rate limit exceeded. Retry after the interval in the Retry-After header.",
        }, ct);
    };
});

var app = builder.Build();

// After auth — the partition key needs HttpContext.User populated.
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();
```

Applying it:

```csharp
app.MapPost("/api/auth/login", Login).RequireRateLimiting("login");
app.MapGroup("/api/orders").RequireRateLimiting("per-user");

[EnableRateLimiting("by-tier")]
public sealed class ReportsController : ControllerBase { }

[DisableRateLimiting]                       // exempt a health check
public IActionResult Health() => Ok();
```

## The details that show real experience

**Placement matters twice over.** `UseRateLimiter` must come *after* authentication if you partition by user. But if the goal is DoS protection, that's backwards — you're now doing JWT signature validation for traffic you intend to reject. In practice you want volumetric limiting at the edge (Azure Front Door, APIM, WAF) and fine-grained per-user limiting in the app.

**The built-in limiter is per-instance.** Three App Service instances with `PermitLimit = 100` means an effective limit of 300, and it drifts as you autoscale. For a real global quota you need shared state — a Redis counter, or push the concern to Azure API Management. Volunteer this; it's the standard follow-up.

```csharp
// Sketch of a Redis-backed sliding window (INCR + EXPIRE, atomic via Lua in practice)
var key = $"rl:{userId}:{DateTimeOffset.UtcNow.ToUnixTimeSeconds() / 60}";
var count = await _redis.StringIncrementAsync(key);
if (count == 1) await _redis.KeyExpireAsync(key, TimeSpan.FromMinutes(2));
if (count > permitLimit) return Results.StatusCode(429);
```

**`QueueLimit` is a latency decision.** Queueing turns rejection into waiting. For interactive APIs, reject fast — a `429` the client retries beats a request held for 8 seconds. For a concurrency limiter guarding a downstream, a small queue smooths bursts usefully.

**Choose the partition key carefully.** Per-IP punishes everyone behind a corporate NAT or mobile carrier gateway. Prefer API key or user ID for authenticated traffic; use IP only as an anonymous fallback, and read the real client IP via `UseForwardedHeaders` when behind a proxy — otherwise every request appears to come from the load balancer.

**Tell clients where they stand.** Emit `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (or the standardising `RateLimit` header). Clients that can self-throttle generate far fewer 429s.

**Always exempt health checks and probes** — rate-limiting your own liveness probe causes the outage it was meant to prevent.

@id webapi-pagination
@level mid
@tags pagination, performance, sql
@source pdf:Q105, docx:Q21
@q What are the common strategies for pagination in REST APIs, and how do you implement one efficiently?
@short Offset (OFFSET/FETCH) is simple but degrades on deep pages and can skip or duplicate rows under concurrent writes. Keyset/cursor pagination stays O(page size) at any depth and is stable — the right default for large or live datasets.
@a
## Offset pagination

```http
GET /api/orders?page=3&pageSize=20
```

```sql
SELECT OrderId, CustomerId, Total, CreatedAt
FROM   Orders
WHERE  Status = @status
ORDER  BY CreatedAt DESC, OrderId DESC
OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY;
```

```csharp
public sealed record PagedResult<T>(IReadOnlyList<T> Items, int Page, int PageSize, int TotalCount)
{
    public int TotalPages => (int)Math.Ceiling(TotalCount / (double)PageSize);
    public bool HasNext => Page < TotalPages;
}

[HttpGet]
public async Task<ActionResult<PagedResult<OrderDto>>> Search(
    [FromQuery] OrderQuery query, CancellationToken ct)
{
    // Clamp server-side. Never trust the client with pageSize — ?pageSize=1000000 is a DoS.
    var pageSize = Math.Clamp(query.PageSize, 1, 100);
    var page = Math.Max(query.Page, 1);

    var baseQuery = _db.Orders.AsNoTracking().Where(o => o.Status == query.Status);

    var total = await baseQuery.CountAsync(ct);          // extra round trip

    var items = await baseQuery
        .OrderByDescending(o => o.CreatedAt).ThenByDescending(o => o.OrderId) // MUST be deterministic
        .Skip((page - 1) * pageSize)
        .Take(pageSize)
        .Select(o => new OrderDto(o.OrderId, o.CustomerId, o.Total, o.CreatedAt)) // project, don't load entities
        .ToListAsync(ct);

    return Ok(new PagedResult<OrderDto>(items, page, pageSize, total));
}
```

**The two problems, and you should raise both:**

**1. Deep pages get slow.** `OFFSET 500000 ROWS` makes the engine locate and discard 500,000 rows before returning 20. Cost grows linearly with offset. Page 1 is instant; page 25,000 times out.

**2. Concurrent writes shift the window.** If a new order is inserted while a user moves from page 1 to page 2 on `ORDER BY CreatedAt DESC`, everything shifts down one — the user sees a row from page 1 again, and a row is silently skipped. For a data-export loop, that's lost records.

Also: `COUNT(*)` over a large filtered set is often more expensive than the page itself. Offer `includeTotal=false`, or an approximate count from statistics.

## Keyset (cursor) pagination — the scalable answer

Instead of "skip N rows", say "give me rows *after this specific row*":

```sql
SELECT TOP (@take) OrderId, CustomerId, Total, CreatedAt
FROM   Orders
WHERE  Status = @status
  AND  (CreatedAt < @lastCreatedAt
        OR (CreatedAt = @lastCreatedAt AND OrderId < @lastOrderId))  -- tie-break
ORDER  BY CreatedAt DESC, OrderId DESC;
```

With an index on `(Status, CreatedAt DESC, OrderId DESC)` this is an index **seek** — the same cost on page 1 and page 100,000.

```csharp
public sealed record Cursor(DateTime CreatedAt, Guid OrderId)
{
    public string Encode() => Convert.ToBase64String(
        JsonSerializer.SerializeToUtf8Bytes(this)).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static Cursor? Decode(string? value)
    {
        if (string.IsNullOrEmpty(value)) return null;
        var padded = value.Replace('-', '+').Replace('_', '/')
                          .PadRight((value.Length + 3) / 4 * 4, '=');
        return JsonSerializer.Deserialize<Cursor>(Convert.FromBase64String(padded));
    }
}

[HttpGet]
public async Task<ActionResult<CursorPage<OrderDto>>> Search(
    [FromQuery] string? cursor, [FromQuery] int pageSize, CancellationToken ct)
{
    var take = Math.Clamp(pageSize, 1, 100);
    var after = Cursor.Decode(cursor);

    var query = _db.Orders.AsNoTracking().Where(o => o.Status == OrderStatus.Pending);

    if (after is not null)
    {
        query = query.Where(o =>
            o.CreatedAt < after.CreatedAt ||
            (o.CreatedAt == after.CreatedAt && o.OrderId < after.OrderId));
    }

    // Fetch one extra row to learn whether another page exists, without a COUNT.
    var rows = await query
        .OrderByDescending(o => o.CreatedAt).ThenByDescending(o => o.OrderId)
        .Take(take + 1)
        .Select(o => new OrderDto(o.OrderId, o.CustomerId, o.Total, o.CreatedAt))
        .ToListAsync(ct);

    var hasMore = rows.Count > take;
    var items = hasMore ? rows[..take] : rows;
    var next = hasMore ? new Cursor(items[^1].CreatedAt, items[^1].Id).Encode() : null;

    return Ok(new CursorPage<OrderDto>(items, next));
}
```

Opaque, base64url-encoded cursors are deliberate: clients can't hand-craft them, and you can change the internal shape without breaking them.

## Comparison

| | Offset | Keyset / cursor |
|---|---|---|
| Deep-page performance | degrades linearly | constant |
| Stable under writes | ❌ skips/duplicates | ✅ |
| "Jump to page 500" | ✅ | ❌ next/prev only |
| Total page count | ✅ | ✅ only with an extra count |
| Client complexity | trivial | must carry the cursor |
| Right for | admin grids, small stable sets | infinite scroll, feeds, exports, large tables |

## What I'd actually build

Support **both**. Offset for the admin UI that genuinely needs "page 7 of 42"; cursor for mobile feeds, public APIs and any data-export path. And regardless of strategy:

- **Always `ORDER BY` a deterministic, unique key** (or append the PK as a tie-break). Without it, SQL Server may return rows in a different order between pages and pagination breaks in ways that look like ghosts.
- **Clamp `pageSize` server-side** and document the maximum.
- **Index to match the sort** — pagination performance is an indexing problem wearing an API costume.
- **Project to a DTO** in the query. `.Include()`-ing graphs then paging in memory is the most common cause of a "slow paged endpoint".

@id webapi-minimal-vs-controllers
@level senior
@tags minimal-api, controllers, architecture
@source pdf:Q76, pdf:Q77, pdf:Q86, pdf:Q90
@q When would you choose Minimal APIs over controllers, and what are the trade-offs in a large enterprise application?
@short Minimal APIs have less ceremony, faster startup, lower per-request overhead and support Native AOT. Controllers bring convention, built-in model validation, MVC filters and familiarity. Minimal APIs scale fine in large apps if you enforce structure with route groups and endpoint classes.
@a
## The two styles

```csharp
// Controller
[ApiController]
[Route("api/orders")]
public sealed class OrdersController(IOrderService orders) : ControllerBase
{
    [HttpGet("{id:guid}")]
    public async Task<ActionResult<OrderDto>> GetById(Guid id, CancellationToken ct)
        => await orders.FindAsync(id, ct) is { } o ? Ok(o) : NotFound();
}

// Minimal API
app.MapGet("/api/orders/{id:guid}",
    async Task<Results<Ok<OrderDto>, NotFound>> (Guid id, IOrderService orders, CancellationToken ct)
        => await orders.FindAsync(id, ct) is { } o ? TypedResults.Ok(o) : TypedResults.NotFound());
```

## Trade-offs

| | Minimal APIs | Controllers |
|---|---|---|
| **Per-request overhead** | Lower — no controller activation, no action-descriptor machinery | Higher |
| **Startup / memory** | Faster, smaller | Heavier (MVC's ApiExplorer, conventions) |
| **Native AOT** | ✅ supported | ❌ not supported |
| **Automatic model validation** | ❌ until .NET 10 added built-in support; before that, DIY via filters | ✅ `[ApiController]` + `ModelState` |
| **Filters** | `IEndpointFilter` (simpler, one interface) | 5 filter types, ordering, scopes |
| **Convention & discoverability** | You impose it | Framework imposes it |
| **`ProblemDetails` on errors** | Needs `AddProblemDetails()` | Automatic under `[ApiController]` |
| **OpenAPI precision** | Excellent via `Results<...>` union types | Needs `[ProducesResponseType]` |
| **Model binding sources** | Inferred; `[AsParameters]` for grouping | Inferred under `[ApiController]` |
| **`IActionResult` ecosystem** | `TypedResults` | Full MVC result types, content negotiation, `ViewResult` |

## The honest answer on "large enterprise application"

The usual objection is that Minimal APIs turn into a 3,000-line `Program.cs`. That's a discipline problem, not a framework limit. The pattern that scales:

```csharp
// One file per feature, implementing a shared marker interface.
public interface IEndpointModule
{
    void MapEndpoints(IEndpointRouteBuilder routes);
}

public sealed class OrderEndpoints : IEndpointModule
{
    public void MapEndpoints(IEndpointRouteBuilder routes)
    {
        var group = routes.MapGroup("/api/v1/orders")
            .WithTags("Orders")
            .RequireAuthorization()
            .RequireRateLimiting("per-user")
            .AddEndpointFilter<TimingFilter>()
            .WithOpenApi();

        group.MapGet("/{id:guid}", GetById).WithName(nameof(GetById));
        group.MapGet("/", Search);
        group.MapPost("/", Create)
             .AddEndpointFilter<ValidationFilter<CreateOrderRequest>>()
             .RequireAuthorization("orders:write");
        group.MapDelete("/{id:guid}", Delete).RequireAuthorization("orders:admin");
    }

    // Handlers are plain static methods — trivially unit-testable, no HttpContext needed.
    private static async Task<Results<Ok<OrderDto>, NotFound>> GetById(
        Guid id, IOrderService orders, CancellationToken ct)
        => await orders.FindAsync(id, ct) is { } order
            ? TypedResults.Ok(order)
            : TypedResults.NotFound();

    private static async Task<Results<Created<OrderDto>, ValidationProblem>> Create(
        CreateOrderRequest request, IOrderService orders, CancellationToken ct)
    {
        var created = await orders.CreateAsync(request, ct);
        return TypedResults.Created($"/api/v1/orders/{created.Id}", created);
    }
}
```

```csharp
// Program.cs stays small: discover and map every module.
foreach (var module in typeof(Program).Assembly
             .GetTypes()
             .Where(t => typeof(IEndpointModule).IsAssignableFrom(t) && !t.IsAbstract)
             .Select(t => (IEndpointModule)Activator.CreateInstance(t)!))
{
    module.MapEndpoints(app);
}
```

This gives you *better* structure than controllers in one respect: **route groups make cross-cutting policy explicit and local**. `RequireAuthorization("orders:write")` sits next to the endpoint it guards, rather than in an attribute you have to remember to add. Forgetting `[Authorize]` on a new controller action is a classic production security bug; a group inherits it by default.

## What I'd choose

- **New microservice, small-to-medium API, or Native AOT / cold-start-sensitive (Azure Functions, containers that scale to zero)** → Minimal APIs with the module pattern.
- **Existing MVC codebase, or you need server-rendered views, content negotiation, or lean heavily on MVC filters and conventions** → controllers. Consistency beats micro-optimisation.
- **Mixing both in one app is fully supported** and is a reasonable migration path: keep existing controllers, write new features as Minimal API modules.

**Don't oversell the perf gap.** Minimal APIs measurably reduce per-request allocation and startup time, but for a typical API doing a database call, the request is dominated by I/O — the framework overhead is noise. Choose on **AOT support, cold start, and code organisation**, not on throughput benchmarks. Saying that shows you've measured rather than repeated a blog post.

@id webapi-secure-api
@level senior
@tags security, owasp, sql-injection, xss, csrf, overposting
@source docx
@q How would you secure a Web API against unauthorized access, SQL injection, XSS, CSRF and overposting?
@short Layer defences: authentication + authorization on every endpoint by default, parameterised queries for SQLi, output encoding and a CSP for XSS, antiforgery tokens only where cookies are used, and explicit request DTOs to stop overposting.
@a
## 1. Unauthorized access

**Default to deny.** The most common real-world hole is a new endpoint that nobody remembered to decorate.

```csharp
// Every endpoint requires auth unless it explicitly opts out.
builder.Services.AddAuthorizationBuilder()
    .SetFallbackPolicy(new AuthorizationPolicyBuilder()
        .RequireAuthenticatedUser()
        .Build());

// Now an omission fails closed; opting out is a deliberate, reviewable act.
app.MapGet("/health", () => Results.Ok()).AllowAnonymous();
```

Then: validate the JWT properly (signature, `iss`, `aud`, `exp`, and the algorithm), use short-lived access tokens with rotating refresh tokens, and enforce **resource-level** authorization — not just role checks:

```csharp
// Role says "can read orders". It does NOT say "can read THIS order".
// Missing this check is IDOR — OWASP API #1, Broken Object Level Authorization.
var order = await _orders.FindAsync(id, ct);
if (order is null || order.CustomerId != User.GetCustomerId())
    return NotFound(); // 404 not 403 — don't confirm the id exists
```

## 2. SQL injection

**Parameterise. Always.** EF Core and Dapper both parameterise by default — the danger is string concatenation and dynamic SQL.

```csharp
// ❌ Injectable: '; DROP TABLE Users; --
var sql = $"SELECT * FROM Users WHERE Email = '{email}'";
await _db.Database.ExecuteSqlRawAsync(sql);

// ✅ FromSqlInterpolated — the interpolation holes become SqlParameters, not text
await _db.Users.FromSqlInterpolated($"SELECT * FROM Users WHERE Email = {email}").ToListAsync(ct);

// ✅ Explicit parameters with FromSqlRaw
await _db.Users.FromSqlRaw("SELECT * FROM Users WHERE Email = {0}", email).ToListAsync(ct);

// ✅ Dapper
await conn.QueryAsync<User>("SELECT * FROM Users WHERE Email = @Email", new { Email = email });
```

**The trap in dynamic SQL:** identifiers can't be parameterised. `ORDER BY @column` is not valid SQL, so people concatenate — and `?sortBy=Name; DROP TABLE...` walks in. Allow-list instead:

```csharp
// Never interpolate a column name from user input. Map it.
private static readonly Dictionary<string, string> SortableColumns = new(StringComparer.OrdinalIgnoreCase)
{
    ["name"] = "Name", ["created"] = "CreatedAt", ["total"] = "Total",
};

if (!SortableColumns.TryGetValue(request.SortBy ?? "created", out var column))
    return BadRequest("Unsupported sort field.");
```

Also: run the app's SQL login with least privilege (`db_datareader`/`db_datawriter`, `EXECUTE` on specific procs — never `db_owner`), and prefer stored procedures or EF LINQ over hand-built SQL.

## 3. XSS

For a **pure JSON API**, XSS risk is mostly *stored* XSS — you persist a script and a browser client renders it as HTML.

- **Encode on output, in the client.** React/Angular escape interpolated values by default; the vulnerabilities come from `dangerouslySetInnerHTML` and `[innerHTML]`.
- **Sanitise on input** when you must accept rich text. Use a real allow-list sanitiser (`HtmlSanitizer` / Ganss.Xss), never a regex.
- **Don't reflect user input into HTML from the API.** Error pages that echo the query string are a classic reflected-XSS vector.
- **Send a Content Security Policy** and the supporting headers:

```csharp
app.Use(async (context, next) =>
{
    var headers = context.Response.Headers;
    headers["Content-Security-Policy"] =
        "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'";
    headers["X-Content-Type-Options"] = "nosniff";   // stops MIME-sniffing a JSON body as HTML
    headers["Referrer-Policy"] = "no-referrer";
    headers["X-Frame-Options"] = "DENY";
    await next();
});

app.UseHsts();
app.UseHttpsRedirection();
```

`nosniff` matters more than people expect: without it, IE/older browsers could interpret a JSON response containing markup as HTML and execute it.

## 4. CSRF

**The key insight: CSRF only applies to *ambient* credentials** — cookies, Windows auth, TLS client certs — things the browser attaches automatically to a cross-site request.

- **`Authorization: Bearer <token>` APIs are not CSRF-vulnerable**, because an attacker's page cannot make the browser add that header. Saying this crisply is the mark of someone who understands the attack rather than reciting mitigations.
- **Cookie-authenticated APIs need antiforgery tokens:**

```csharp
builder.Services.AddAntiforgery(o => o.HeaderName = "X-CSRF-TOKEN");
app.UseAntiforgery();

// Minimal APIs validate antiforgery automatically for form-bound endpoints;
// for MVC, decorate the write endpoints:
[HttpPost]
[ValidateAntiForgeryToken]
public async Task<IActionResult> Transfer(TransferRequest request) { ... }
```

- **Set `SameSite` on auth cookies** — `Lax` blocks most cross-site POSTs; `Strict` for high-value sessions:

```csharp
options.Cookie.SameSite = SameSiteMode.Strict;
options.Cookie.HttpOnly = true;      // JavaScript can't read it → limits XSS impact
options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
```

- **CORS is not a CSRF defence.** A simple cross-origin `POST` is *sent* regardless; CORS only stops the attacker *reading* the response. And never combine `AllowAnyOrigin()` with `AllowCredentials()` — the framework throws, correctly.

## 5. Overposting (mass assignment)

Binding straight to a domain entity lets a caller set anything the entity exposes.

```csharp
// ❌ POST { "email": "a@b.com", "isAdmin": true, "accountBalance": 999999 }
[HttpPost]
public async Task<IActionResult> Register(User user)
{
    _db.Users.Add(user);            // privilege escalation in one line
    await _db.SaveChangesAsync();
    return Ok();
}

// ✅ A request DTO is the allow-list. Only these fields can ever be set by a client.
public sealed record RegisterRequest(string Email, string Password, string DisplayName);

[HttpPost]
public async Task<IActionResult> Register(RegisterRequest request, CancellationToken ct)
{
    var user = new User
    {
        Email = request.Email,
        DisplayName = request.DisplayName,
        PasswordHash = _hasher.Hash(request.Password),
        IsAdmin = false,                   // set by us, never by the caller
        CreatedAt = DateTime.UtcNow,
    };
    _db.Users.Add(user);
    await _db.SaveChangesAsync(ct);
    return CreatedAtAction(nameof(GetById), new { id = user.Id }, user.ToDto());
}
```

The same applies on the way out: return DTOs, not entities, or you'll leak `PasswordHash`, internal IDs and navigation graphs. `[JsonIgnore]` is a patch, not a design.

## The rest of the checklist

- **Rate limit** authentication endpoints specifically — 5/minute per IP blunts credential stuffing.
- **Cap request size** (`MaxRequestBodySize`) and JSON depth to stop payload-based DoS.
- **Secrets in Key Vault** with managed identity — never `appsettings.json`, never source control.
- **Scan dependencies** (`dotnet list package --vulnerable --include-transitive`) in CI; OWASP A06 is outdated components.
- **Log auth failures and authorization denials**, but never log tokens, passwords, or full PII.
- **Disable verbose errors in production** — stack traces are reconnaissance.
- **Validate `Content-Type`** and reject unexpected media types rather than trying to parse them.

> Frame it as OWASP API Security Top 10 if you can: Broken Object Level Authorization (#1) and Broken Authentication (#2) cause far more real breaches than injection does today — which is why I'd put resource-level authorization checks at the top of the list.

@id webapi-rest-grpc-graphql
@level senior
@tags grpc, graphql, rest, protocols
@source docx
@q REST vs gRPC vs GraphQL — which would you choose and why?
@short REST for public APIs and browser clients; gRPC for internal service-to-service where latency and strong contracts matter; GraphQL when many diverse clients need to shape their own queries over a graph. They coexist — pick per boundary, not per company.
@a
| | REST | gRPC | GraphQL |
|---|---|---|---|
| **Transport / format** | HTTP/1.1+, JSON | HTTP/2, Protobuf (binary) | HTTP, JSON |
| **Contract** | OpenAPI (optional, often drifts) | `.proto` — mandatory, code-generated | SDL schema — mandatory, introspectable |
| **Payload size** | Baseline | ~30–50% smaller | Baseline or smaller (you fetch only what you ask for) |
| **Streaming** | SSE / WebSockets bolted on | Native, bidirectional | Subscriptions (over WS) |
| **Browser support** | Native | Needs gRPC-Web + a proxy | Native |
| **Caching** | Excellent — HTTP verbs and URIs | Poor — you build it | Poor — single `POST /graphql` endpoint |
| **Over/under-fetching** | Common | Fixed per method | Solved by design |
| **Tooling / debuggability** | curl, Postman, browser | needs `grpcurl` / generated client | GraphiQL, introspection |
| **Learning curve** | Low | Medium | Medium–high (N+1, depth limits, auth per field) |

## When I'd pick each

**REST** — the default for anything **public, partner-facing, or browser-consumed**. Cacheable by CDNs and proxies, debuggable with a URL, universally understood, and the HTTP semantics do real work for you. If a stranger has to integrate with it, REST.

**gRPC** — **internal service-to-service** calls, especially high-volume or latency-sensitive ones. The `.proto` file is a contract you can't drift from, code generation gives you a typed client on both sides, HTTP/2 multiplexing avoids connection churn, and Protobuf is genuinely smaller and faster to serialise.

```protobuf
service PricingService {
  rpc CalculatePrice (PriceRequest) returns (PriceResponse);
  rpc StreamPriceUpdates (PriceStreamRequest) returns (stream PriceUpdate);
}

message PriceRequest {
  string sku = 1;
  int32 quantity = 2;
  string customer_tier = 3;
}
```

```csharp
// Server
public sealed class PricingService : Pricing.PricingBase
{
    public override async Task<PriceResponse> CalculatePrice(
        PriceRequest request, ServerCallContext context)
        => new PriceResponse { Amount = await _engine.PriceAsync(request.Sku, request.Quantity) };
}

// Client — typed, DI-registered, with Polly resilience
builder.Services.AddGrpcClient<Pricing.PricingClient>(o =>
    o.Address = new Uri("https://pricing-service"))
    .AddStandardResilienceHandler();
```

Note gRPC's streaming isn't just a nice-to-have — server streaming for live price feeds or client streaming for bulk upload are genuinely awkward in REST.

**GraphQL** — when **many different clients need different shapes of the same graph**, and you'd otherwise be shipping a new REST endpoint every sprint for each screen. A mobile app that needs 4 fields and a web dashboard that needs 40, over the same entities, is the canonical fit.

```graphql
query OrderDetail($id: ID!) {
  order(id: $id) {
    id
    total
    customer { name email }          # one round trip instead of three
    items { product { name sku } quantity }
  }
}
```

In .NET, **Hot Chocolate** is the mature choice.

## The trade-offs I'd volunteer

**gRPC's browser problem is real.** Browsers can't speak raw gRPC — you need gRPC-Web plus a proxy (Envoy, or `Grpc.AspNetCore.Web`), which costs you bidirectional streaming. This is precisely why the common architecture is **REST/GraphQL at the edge, gRPC behind it**.

**GraphQL moves complexity to the server, it doesn't remove it:**
- **N+1 queries** are the default failure mode. `orders { customer { name } }` over 100 orders = 101 database calls unless you use DataLoader batching.
- **Query cost must be bounded** — depth limits, complexity scoring, and a persisted-query allow-list, or a single nested query becomes a DoS.
- **Authorization gets fine-grained.** Every field may need its own check; "this user can see the order but not the customer's email" is much harder than guarding an endpoint.
- **HTTP caching is gone.** One `POST /graphql` means no CDN, no `ETag`, no `Cache-Control`. You rebuild it in the resolver layer.

**REST's weaknesses are also real:** over-fetching, chatty clients making 6 calls to render a screen, and OpenAPI specs that drift from the implementation unless generated from code and tested in CI.

## The answer that lands

> "These aren't competitors at the same boundary. In the last system I worked on: REST for the public API and the SPA — because CDN caching and easy partner onboarding mattered; gRPC between internal services — because the `.proto` contract stopped integration bugs and we needed sub-10ms serialisation on a hot pricing path; and we considered GraphQL for the mobile BFF but chose a purpose-built REST aggregation endpoint instead, since we had exactly two clients and DataLoader plus query-cost limiting wasn't worth the operational surface for that."

That's a per-boundary decision with named reasons — which is what the question is really testing.

@id webapi-hateoas
@level senior
@tags rest, hateoas, hypermedia
@source pdf:Q104
@q What is HATEOAS, and how does it relate to REST Level 3?
@short Hypermedia As The Engine Of Application State — responses include links describing the valid next transitions, so clients discover available actions instead of hard-coding URIs and business rules. It is Richardson Level 3 and rare in practice.
@a
HATEOAS means the **server tells the client what it can do next**, in the response itself.

```json
{
  "id": 42,
  "status": "Pending",
  "total": 149.99,
  "_links": {
    "self":    { "href": "/api/orders/42", "method": "GET" },
    "cancel":  { "href": "/api/orders/42/cancel", "method": "POST" },
    "pay":     { "href": "/api/orders/42/payment", "method": "POST" },
    "customer":{ "href": "/api/customers/7", "method": "GET" }
  }
}
```

Once the order ships, the server simply stops emitting `cancel` and `pay`, and emits `track` and `return` instead. **No client changes.** The business rule "a shipped order can't be cancelled" lives in exactly one place.

## Implementing it

```csharp
public sealed class OrderResource
{
    public Guid Id { get; init; }
    public string Status { get; init; } = "";
    public decimal Total { get; init; }

    [JsonPropertyName("_links")]
    public Dictionary<string, Link> Links { get; init; } = new();
}

public sealed record Link(string Href, string Method = "GET", string? Title = null);

private OrderResource ToResource(Order order)
{
    var resource = new OrderResource { Id = order.Id, Status = order.Status.ToString(), Total = order.Total };

    resource.Links["self"] = new Link(Url.Link(nameof(GetById), new { id = order.Id })!);

    // Links are emitted only when the transition is genuinely legal *for this user*.
    if (order.CanBeCancelled)
        resource.Links["cancel"] = new Link($"/api/orders/{order.Id}/cancel", "POST", "Cancel this order");

    if (order.AwaitingPayment && User.HasClaim("scope", "payments:write"))
        resource.Links["pay"] = new Link($"/api/orders/{order.Id}/payment", "POST", "Pay for this order");

    return resource;
}
```

Note the authorization angle: emitting links conditionally on claims means a UI can render its buttons purely from the response, with no duplicated permission logic in the client.

## Standard formats

Don't invent your own link shape if you can avoid it:

- **HAL** — `_links` and `_embedded`. Simplest, widest .NET support.
- **JSON:API** — opinionated and complete: relationships, sparse fieldsets, includes, pagination links.
- **Siren** — models actions with their fields, not just hrefs, so a client can render a form.
- **OData** — Microsoft's take, with `@odata.nextLink` and rich query semantics.

## Why almost nobody does it

Be ready for "so do you use it?" — the honest answer is usually no, and here's why:

1. **Clients don't consume links.** Developers read the docs and hard-code `/api/orders/42/cancel`. The decoupling benefit only materialises if clients are actually written link-driven, and they almost never are.
2. **Payloads bloat.** Link objects can outweigh the data, which matters on mobile.
3. **OpenAPI already solves discovery** for the common case — typed clients generated from a spec.
4. **Caching gets murkier** when responses vary by user permissions.
5. **Real cost, deferred benefit.** You pay now; you'd only collect if clients evolve independently.

## Where it genuinely pays

- **Long-lived public APIs with unknown third-party consumers** you can't coordinate a release with.
- **Workflow-heavy domains** — insurance claims, loan applications, order fulfilment — where "what can I do next?" *is* the domain, and the state machine is complex enough that duplicating it client-side is a bug factory.
- **Paging links specifically.** Even Level 2 APIs should return `next`/`prev` links. This is the 5%-effort, 80%-value slice of hypermedia, and it's why cursor pagination is so much nicer with links than with documented cursor construction.

> "I'd characterise our APIs as Level 2 with hypermedia pagination. Full HATEOAS is architecturally correct, but it only pays off when clients are written to follow links, and I've never worked with a client team that did. Where it *would* change my mind: a public API with third-party consumers and a complicated state machine — then encoding legal transitions server-side stops every integrator reimplementing our rules."

@id webapi-data-shaping
@level senior
@tags rest, performance, payload
@source pdf:Q106
@q What is data shaping in REST APIs and why is it useful?
@short Letting the client choose which fields come back — ?fields=id,name,total — so mobile and dashboard clients aren't forced into the same payload. It cuts bandwidth and over-fetching, at the cost of caching, typed contracts and OpenAPI accuracy.
@a
Data shaping (sparse fieldsets) addresses **over-fetching**: one endpoint serves a list view needing 3 fields and a detail view needing 30, so somebody is always paying for data they discard.

```http
GET /api/orders?fields=id,total,status
GET /api/orders/42?fields=id,customer.name,items.sku
```

## Implementation approaches

**1. Projection at the database (best).** Translate requested fields into the SQL `SELECT` so you never read the columns:

```csharp
// Allow-list is mandatory — never build SQL or expressions from raw client strings.
private static readonly Dictionary<string, Expression<Func<Order, object?>>> Selectable =
    new(StringComparer.OrdinalIgnoreCase)
    {
        ["id"] = o => o.Id,
        ["total"] = o => o.Total,
        ["status"] = o => o.Status,
        ["createdAt"] = o => o.CreatedAt,
        ["customerName"] = o => o.Customer.Name,
    };

public async Task<IReadOnlyList<Dictionary<string, object?>>> ShapeAsync(
    IQueryable<Order> query, string? fields, CancellationToken ct)
{
    var requested = (fields ?? "id,total,status")
        .Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
        .Where(Selectable.ContainsKey)
        .Distinct(StringComparer.OrdinalIgnoreCase)
        .ToArray();

    if (requested.Length == 0)
        throw new ValidationException("No valid fields requested.");

    // Build a dynamic projection so only the requested columns reach SQL.
    var shaped = await query
        .Select(BuildSelector(requested))
        .ToListAsync(ct);

    return shaped;
}
```

**2. Shape after materialising.** Load the full entity, then filter properties by reflection into a `Dictionary<string, object?>` or `ExpandoObject`. Much simpler, and it saves *bandwidth* but not *database work* — the expensive part is often the query, not the serialisation.

**3. Let a framework do it.** OData (`$select`, `$expand`) and GraphQL solve this as a first-class feature. If data shaping is a core requirement rather than an optimisation, that's a signal you may want one of them rather than a bespoke `?fields=`.

## The costs — this is what the question is really probing

**HTTP caching degrades.** `/api/orders?fields=id` and `/api/orders?fields=id,total` are different cache entries for the same underlying data. Cache hit rates fall as clients use arbitrary field combinations. `Vary` doesn't save you — the variation is in the URI.

**You lose the typed contract.** Returning `Dictionary<string, object?>` means OpenAPI can't describe the response, generated clients get `object`, and compile-time safety is gone. This is the biggest practical objection.

**Security must be re-checked per field.** Field selection is an authorization surface: `?fields=passwordHash,internalNotes,customer.ssn` must fail. An **allow-list is non-negotiable** — never reflect arbitrary property names, and apply per-field claim checks where fields have different sensitivity.

**Testing and validation surface multiplies.** Every field combination is technically a different response shape. What happens on an unknown field — ignore it, or `400`? (Prefer `400`; silent ignoring hides client bugs.)

**Nested shaping gets hard fast.** `fields=items.product.name` needs a parser, a depth limit, and careful EF projection or you reintroduce N+1.

## What I'd actually do

For most APIs, **skip generic data shaping** and instead offer **a small number of purpose-built representations**:

```http
GET /api/orders/42              → full detail
GET /api/orders?view=summary    → the 5 fields the list screen needs
GET /api/orders?view=export     → the flat shape the CSV job needs
```

Two or three named, versioned, OpenAPI-describable views capture nearly all the bandwidth win, keep the contract typed and cacheable, and are far easier to secure and test. Reach for `?fields=` (or GraphQL/OData) only when you genuinely have many clients with unpredictable and diverging needs — which is a real situation, just rarer than it's assumed to be.

@id webapi-openapi
@level mid
@tags openapi, swagger, documentation
@source pdf:Q48, extra
@q How do you document a .NET Web API, and what changed with OpenAPI in recent .NET versions?
@short .NET 9 replaced the Swashbuckle template dependency with the built-in Microsoft.AspNetCore.OpenApi package — AddOpenApi() plus MapOpenApi() generates the document, and you bring your own UI such as Scalar or Swagger UI.
@a
## What changed

For years the ASP.NET Core Web API template shipped **Swashbuckle.AspNetCore**. Swashbuckle's maintenance slowed, and from **.NET 9** the templates use Microsoft's own **`Microsoft.AspNetCore.OpenApi`** package instead. It generates the OpenAPI *document*; it deliberately does **not** ship a UI.

```csharp
builder.Services.AddOpenApi(options =>
{
    options.AddDocumentTransformer((document, context, ct) =>
    {
        document.Info = new OpenApiInfo
        {
            Title = "Orders API",
            Version = "v1",
            Description = "Order management for the storefront.",
            Contact = new OpenApiContact { Name = "Platform Team", Email = "platform@example.com" },
        };
        return Task.CompletedTask;
    });
});

var app = builder.Build();

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();          // serves /openapi/v1.json
    app.MapScalarApiReference(); // Scalar.AspNetCore — the UI, at /scalar/v1
}
```

Swagger UI still works if you prefer it (`app.UseSwaggerUI(o => o.SwaggerEndpoint("/openapi/v1.json", "v1"))`), and Swashbuckle remains a perfectly reasonable choice on existing projects.

## Making the generated document actually good

A spec that says every response is `200: object` is worse than no spec — it produces useless generated clients.

**Controllers** need explicit response types:

```csharp
[HttpPost]
[ProducesResponseType<OrderDto>(StatusCodes.Status201Created)]
[ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
[ProducesResponseType(StatusCodes.Status409Conflict)]
public async Task<ActionResult<OrderDto>> Create(CreateOrderRequest request, CancellationToken ct)
```

**Minimal APIs** describe themselves via the return type — this is genuinely nicer:

```csharp
app.MapPost("/orders",
    async Task<Results<Created<OrderDto>, ValidationProblem, Conflict<ProblemDetails>>>
        (CreateOrderRequest request, IOrderService svc, CancellationToken ct) => { ... })
   .WithName("CreateOrder")
   .WithSummary("Creates a new order")
   .WithDescription("Requires the orders:write scope. Supply an Idempotency-Key header.")
   .WithTags("Orders");
```

Every status code is in the signature, so the document is complete and the compiler enforces it.

**Enable XML comments** so your `///` docs reach the spec:

```xml
<PropertyGroup>
  <GenerateDocumentationFile>true</GenerateDocumentationFile>
  <NoWarn>$(NoWarn);CS1591</NoWarn>
</PropertyGroup>
```

**Document authentication**, or every "try it out" fails:

```csharp
options.AddDocumentTransformer((document, context, ct) =>
{
    document.Components ??= new OpenApiComponents();
    document.Components.SecuritySchemes["bearer"] = new OpenApiSecurityScheme
    {
        Type = SecuritySchemeType.Http,
        Scheme = "bearer",
        BearerFormat = "JWT",
        In = ParameterLocation.Header,
    };
    return Task.CompletedTask;
});
```

## The practices that matter beyond wiring it up

- **Don't expose Swagger UI in production** by default. It's a map of your attack surface. If you must, put it behind authentication.
- **Version the document** alongside the API — one document per API version via `AddApiExplorer` and `GroupNameFormat`.
- **Generate clients from the spec** (NSwag, Kiota, `openapi-generator`) rather than hand-writing them, and **commit the generated spec** so a PR diff shows contract changes. That turns "did we break a consumer?" into a code review question.
- **Add spec-diff checks in CI.** Compare the generated document against the committed baseline and fail the build on a breaking change (removed field, narrowed type). This is the single highest-value thing you can do for API compatibility, and it's a strong thing to mention.
- **Use `ProblemDetails` consistently** so the error schema is documented once rather than per-endpoint.
