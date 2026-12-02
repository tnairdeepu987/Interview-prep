@id cs-ienumerable-iqueryable
@level mid
@tags linq, iqueryable, ef-core, deferred-execution
@source pdf:Q28, docx
@q What is the difference between IEnumerable, IQueryable and IAsyncEnumerable?
@short IEnumerable executes in memory with delegates; IQueryable builds an expression tree a provider translates to SQL, so filtering happens in the database; IAsyncEnumerable streams results asynchronously one at a time without buffering the whole set.
@a
| | `IEnumerable<T>` | `IQueryable<T>` | `IAsyncEnumerable<T>` |
|---|---|---|---|
| **Executes** | In memory (LINQ to Objects) | At the data source (translated) | In memory or streamed from the source |
| **Composition unit** | `Func<T, bool>` — a compiled delegate | `Expression<Func<T, bool>>` — a tree | either |
| **Deferred** | ✅ | ✅ | ✅ |
| **Enumeration** | synchronous, blocking | synchronous (or async via provider) | **asynchronous** per item |
| **Buffers everything?** | depends | depends | ❌ streams |
| **Consumed with** | `foreach` | `foreach` / `ToListAsync` | `await foreach` |

## The difference that matters in production

```csharp
// IQueryable: composed into ONE SQL statement.
// SELECT TOP 10 ... FROM Orders WHERE Total > 100 ORDER BY CreatedAt DESC
IQueryable<Order> query = _db.Orders;
var result = await query
    .Where(o => o.Total > 100)          // becomes SQL WHERE
    .OrderByDescending(o => o.CreatedAt)
    .Take(10)
    .ToListAsync(ct);

// IEnumerable: the moment you cast/materialise, filtering moves to memory.
// SELECT * FROM Orders  ← ALL 50 MILLION ROWS, then filtered in your process
IEnumerable<Order> enumerable = _db.Orders;     // ← the bug
var result = enumerable
    .Where(o => o.Total > 100)          // LINQ to Objects — runs in your app
    .Take(10)
    .ToList();
```

**This is the single most expensive accidental change in EF Core code.** Returning `IEnumerable<T>` from a repository method silently turns every downstream `Where` into an in-memory filter over the full table.

The same happens with `AsEnumerable()`, and — subtly — with **client evaluation**:

```csharp
// A method EF can't translate. In EF Core 3.0+ this THROWS rather than silently
// falling back to client evaluation, which was the right decision.
await _db.Orders.Where(o => MyCustomCheck(o.Total)).ToListAsync(ct);
// InvalidOperationException: The LINQ expression could not be translated.

// If you genuinely need in-memory logic, filter in the database FIRST,
// then be explicit about the switch:
var recent = await _db.Orders
    .Where(o => o.CreatedAt > cutoff)     // SQL — reduces to a manageable set
    .ToListAsync(ct);                     // materialise deliberately
var filtered = recent.Where(o => MyCustomCheck(o.Total)).ToList();   // in memory, on purpose
```

## Why the expression tree is the whole mechanism

```csharp
// IEnumerable takes a compiled delegate — an opaque blob of IL.
// Nothing can inspect it, so it can only be RUN.
Func<Order, bool> predicate = o => o.Total > 100;

// IQueryable takes an expression TREE — data describing the code.
// EF Core walks it and emits SQL.
Expression<Func<Order, bool>> expression = o => o.Total > 100;
//   Lambda
//     └── GreaterThan
//           ├── MemberAccess(o.Total)
//           └── Constant(100)
```

That's the answer to "how does EF Core turn LINQ into SQL?" — `IQueryable`'s methods accept `Expression<Func<...>>`, the provider visits the tree, and it composes a SQL statement. `IEnumerable`'s accept `Func<...>`, which can only be invoked.

## IAsyncEnumerable — streaming

```csharp
// ❌ Buffers 500,000 DTOs in memory before returning a byte
[HttpGet("export")]
public async Task<ActionResult<List<OrderDto>>> Export(CancellationToken ct)
    => Ok(await _db.Orders.Select(o => new OrderDto(o.Id, o.Total)).ToListAsync(ct));

// ✅ Streams — constant memory, and the client starts receiving data immediately
[HttpGet("export")]
public IAsyncEnumerable<OrderDto> Export(CancellationToken ct)
    => _db.Orders
        .AsNoTracking()
        .Select(o => new OrderDto(o.Id, o.Total))
        .AsAsyncEnumerable();
```

```csharp
// Consuming one
await foreach (var order in GetOrdersAsync(ct))
{
    await ProcessAsync(order, ct);
}

// Producing one
public async IAsyncEnumerable<Order> GetOrdersAsync(
    [EnumeratorCancellation] CancellationToken ct = default)
{
    await using var connection = new SqlConnection(_connectionString);
    await connection.OpenAsync(ct);

    await using var command = new SqlCommand("SELECT Id, Total FROM Orders", connection);
    await using var reader = await command.ExecuteReaderAsync(ct);

    while (await reader.ReadAsync(ct))
        yield return new Order { Id = reader.GetGuid(0), Total = reader.GetDecimal(1) };
}
```

`[EnumeratorCancellation]` is easy to forget — without it the token passed to `WithCancellation()` never reaches your method body.

**The trade-off worth stating:** streaming holds the database connection and reader open for the whole enumeration. For a long-running consumer, that's a connection tied up for minutes. Buffering releases the connection immediately but costs memory. Choose based on which resource is scarcer.

## What I'd say in an interview

> "`IQueryable` is the one that matters, because the difference is *where the work happens*. The failure mode I actively watch for in reviews is a repository returning `IEnumerable<T>` — every caller's `Where` then runs in memory over the whole table, and it looks completely innocent at the call site. So repository methods either return `IQueryable<T>` deliberately, so composition still translates, or they return a fully-materialised `IReadOnlyList<T>` of exactly what was asked for. What I avoid is `IEnumerable<T>`, which hides which of those two you're getting."

@id cs-async-await
@level mid
@tags async, await, state-machine, threads
@source pdf:Q40, pdf:Q6, docx
@q How does async/await work, and why does it not automatically create a new thread?
@short The compiler rewrites the method into a state machine. At an await on an incomplete task the method returns to its caller, freeing the thread; the continuation runs later on whatever thread the awaiter schedules it to. For I/O there is no thread waiting at all — completion comes from an OS I/O port.
@a
## The key insight

**`async`/`await` is about not blocking a thread, not about using more threads.** For I/O-bound work, the whole point is that *no* thread is occupied during the wait.

```csharp
public async Task<Order> GetOrderAsync(Guid id)
{
    var order = await _db.Orders.FindAsync(id);   // ← no thread waits here
    return order;
}
```

While the database query is in flight, there is **no thread blocked**. The request is handed to the OS (an I/O completion port on Windows, epoll/kqueue on Linux); the thread returns to the pool to serve other requests. When the data arrives, the OS signals completion and a thread pool thread resumes the method from where it left off.

That's why an async API can serve thousands of concurrent requests with a handful of threads — and why blocking one is so costly.

## What the compiler generates

```csharp
// You write:
public async Task<int> GetTotalAsync(Guid id)
{
    var order = await _repository.FindAsync(id);
    var tax = await _taxService.CalculateAsync(order);
    return order.Subtotal + tax;
}
```

```csharp
// The compiler generates (conceptually) a state machine struct:
private struct GetTotalAsyncStateMachine : IAsyncStateMachine
{
    public int State;                                    // where we resumed from
    public AsyncTaskMethodBuilder<int> Builder;          // owns the returned Task
    public Guid Id;                                      // hoisted parameter
    private Order _order;                                // hoisted local
    private TaskAwaiter<Order> _awaiter1;

    public void MoveNext()
    {
        switch (State)
        {
            case -1:                                     // first call
                _awaiter1 = _repository.FindAsync(Id).GetAwaiter();
                if (!_awaiter1.IsCompleted)               // fast path if already done
                {
                    State = 0;
                    Builder.AwaitUnsafeOnCompleted(ref _awaiter1, ref this);
                    return;                               // ← RETURN to the caller
                }
                goto case 0;

            case 0:
                _order = _awaiter1.GetResult();           // rethrows any exception
                // ... second await, same pattern ...
                Builder.SetResult(_order.Subtotal + tax);
                return;
        }
    }
}
```

Points worth naming:

- **The state machine is a `struct`** in Release builds and is only **boxed onto the heap if the method actually suspends**. A method that completes synchronously allocates nothing beyond the `Task` — hence the hot-path optimisation of `ValueTask`.
- **Locals used across an `await` are hoisted into fields**, so they survive suspension. Locals not crossing an await stay on the stack.
- **`IsCompleted` is checked first.** If the task is already complete (a cache hit, a completed `Task.FromResult`), it runs entirely synchronously with no suspension and no allocation.
- **Exceptions are captured** into the `Task` and rethrown by `GetResult()`, which is why an async method's exception surfaces at the `await`, not at the call.

## When a thread *is* involved

```csharp
// I/O-bound: NO thread during the wait
await httpClient.GetAsync(url);
await sqlCommand.ExecuteReaderAsync();
await stream.ReadAsync(buffer);

// CPU-bound: a thread pool thread IS occupied for the duration.
// Task.Run doesn't make CPU work free — it just moves it off the current thread.
await Task.Run(() => ComputeExpensiveThing());
```

**In ASP.NET Core, don't use `Task.Run` for CPU work in a request handler.** You're already on a thread pool thread; moving the work to another pool thread adds overhead and gains nothing — you've consumed two threads instead of one. `Task.Run` is for offloading CPU work in a UI app to keep the message loop responsive; in a server the request thread *is* a worker.

## The rules that follow

**1. Async all the way down.** One blocking call negates the benefit and risks starvation:

```csharp
// ❌ Blocks a pool thread; can deadlock in contexts with a SynchronizationContext
var order = _repository.FindAsync(id).Result;
_repository.SaveAsync().Wait();
var x = _repository.LoadAsync().GetAwaiter().GetResult();

// ✅
var order = await _repository.FindAsync(id, ct);
```

**2. `async void` is dangerous.** It has no `Task` to carry the exception, so an unhandled exception is raised on the thread pool and **crashes the process**. It's also un-awaitable, so callers can't know when it finished. Only acceptable for event handlers.

```csharp
// ❌
public async void ProcessOrder(Order order) { await _service.SaveAsync(order); }

// ✅
public async Task ProcessOrderAsync(Order order, CancellationToken ct)
    => await _service.SaveAsync(order, ct);
```

**3. `ConfigureAwait(false)` in libraries.** It says "resume on any thread; I don't need the original context". In ASP.NET Core there is **no `SynchronizationContext`**, so it changes nothing there — but in a library that might be consumed by WinForms/WPF, it prevents the classic deadlock and avoids an unnecessary context post. Modern guidance: use it in library code, don't bother in ASP.NET Core app code.

**4. Flow the `CancellationToken`.** All the way down, always.

**5. Don't wrap sync in async.** `Task.FromResult` on a synchronous method is honest; `Task.Run(() => SyncMethod())` inside a library to "make it async" just burns a thread.

## The classic deadlock — be able to explain it

```csharp
// In a context WITH a SynchronizationContext (WinForms, WPF, legacy ASP.NET):
public ActionResult Index()
{
    var data = GetDataAsync().Result;   // blocks the UI/request thread
    return View(data);
}

private async Task<string> GetDataAsync()
{
    await _httpClient.GetStringAsync(url);   // captures the context
    return "done";                            // ← needs the context thread to resume
}
```

The thread holds the context and is blocked on `.Result`; the continuation needs that same context to resume. Neither can proceed. `ConfigureAwait(false)` on the inner await breaks it — but the real fix is to never block.

**ASP.NET Core removed the `SynchronizationContext`**, so this specific deadlock doesn't occur there. Sync-over-async still causes **thread pool starvation** under load, which produces the same user-visible symptom by a different mechanism. Knowing both, and which applies where, is the senior answer.

@id cs-abstract-vs-interface
@level mid
@tags oop, interfaces, abstract-classes
@source pdf:Q8, docx
@q What is the difference between an abstract class and an interface, and when would you use each?
@short An abstract class is a partial implementation with state, constructors and access modifiers, and a class can inherit only one. An interface is a capability contract with no state, and a type can implement many. Use an abstract class to share implementation, an interface to describe a capability.
@a
| | Abstract class | Interface |
|---|---|---|
| **Multiple inheritance** | ❌ one base class | ✅ many interfaces |
| **Instance fields / state** | ✅ | ❌ |
| **Constructors** | ✅ | ❌ |
| **Access modifiers on members** | ✅ | public by default; others allowed since C# 8 |
| **Static members** | ✅ | ✅ (C# 8+), incl. static abstract (C# 11) |
| **Default implementations** | ✅ always | ✅ since C# 8 (with caveats) |
| **Models** | "is a" — identity | "can do" — capability |
| **Versioning** | Add a virtual member freely | Adding a member breaks implementers (unless defaulted) |

## Abstract class — share implementation and enforce a shape

```csharp
public abstract class PaymentProcessor
{
    private readonly ILogger _logger;                    // state — interfaces can't
    protected PaymentProcessor(ILogger logger) => _logger = logger;  // constructor

    // Template Method: the algorithm is fixed here, the steps vary in subclasses.
    public async Task<PaymentResult> ProcessAsync(PaymentRequest request, CancellationToken ct)
    {
        _logger.LogInformation("Processing {Amount} via {Processor}", request.Amount, Name);

        if (!Validate(request, out var error))
            return PaymentResult.Invalid(error);

        try
        {
            var result = await ChargeAsync(request, ct);
            await RecordAuditAsync(request, result, ct);      // shared, not overridable
            return result;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Charge failed for {Amount}", request.Amount);
            throw;
        }
    }

    protected abstract string Name { get; }
    protected abstract Task<PaymentResult> ChargeAsync(PaymentRequest request, CancellationToken ct);

    // A virtual hook with a sensible default subclasses may override
    protected virtual bool Validate(PaymentRequest request, out string? error)
    {
        error = request.Amount <= 0 ? "Amount must be positive." : null;
        return error is null;
    }

    private Task RecordAuditAsync(PaymentRequest request, PaymentResult result, CancellationToken ct)
        => /* shared behaviour every processor gets, and none can skip */ Task.CompletedTask;
}

public sealed class StripeProcessor(ILogger<StripeProcessor> logger, IStripeClient client)
    : PaymentProcessor(logger)
{
    protected override string Name => "Stripe";

    protected override async Task<PaymentResult> ChargeAsync(
        PaymentRequest request, CancellationToken ct)
        => (await client.ChargeAsync(request.Amount, request.Token, ct)).ToResult();
}
```

The value here is the **Template Method** pattern: the sequence and the cross-cutting steps are guaranteed, and subclasses can't accidentally skip the audit.

## Interface — describe a capability, enable composition

```csharp
// Small, focused capabilities that can be mixed independently
public interface IPaymentProcessor
{
    Task<PaymentResult> ProcessAsync(PaymentRequest request, CancellationToken ct);
}

public interface IRefundable
{
    Task<RefundResult> RefundAsync(string transactionId, decimal amount, CancellationToken ct);
}

public interface IRecurringBillable
{
    Task<SubscriptionResult> CreateSubscriptionAsync(SubscriptionRequest request, CancellationToken ct);
}

// A type composes exactly the capabilities it has
public sealed class StripeProcessor : IPaymentProcessor, IRefundable, IRecurringBillable { … }
public sealed class BankTransferProcessor : IPaymentProcessor { … }   // no refunds, no subscriptions
```

That's **interface segregation** in action: `BankTransferProcessor` isn't forced to throw `NotSupportedException` from a `RefundAsync` it can't implement. Consumers depend only on what they use:

```csharp
public sealed class RefundService(IRefundable processor)   // can't be handed a non-refundable one
{
    public Task<RefundResult> IssueAsync(string transactionId, decimal amount, CancellationToken ct)
        => processor.RefundAsync(transactionId, amount, ct);
}
```

## Default interface implementations (C# 8+) — and why they don't replace abstract classes

```csharp
public interface INotifier
{
    Task SendAsync(string message, CancellationToken ct);

    // A default — existing implementers keep compiling when this is added
    Task SendUrgentAsync(string message, CancellationToken ct)
        => SendAsync($"[URGENT] {message}", ct);
}
```

Genuinely useful for **versioning an interface without breaking implementers** — the original motivation was letting .NET add members to existing interfaces.

But they're **not** a substitute for an abstract base:
- **No instance state.** You still can't hold a field, so shared behaviour that needs data doesn't work.
- **No constructors**, so no dependency injection into the shared logic.
- **Not inherited into the implementing type's own API** — you must call it through the interface, which surprises people:

```csharp
INotifier notifier = new EmailNotifier();
await notifier.SendUrgentAsync("...", ct);      // ✅ works

var email = new EmailNotifier();
await email.SendUrgentAsync("...", ct);          // ❌ does not compile
```

## How I'd choose

**Interface when:**
- Describing a **capability** the type has (`IDisposable`, `IValidator<T>`, `IRefundable`)
- Multiple unrelated types need it
- You want to **mock it in tests** — and this is the practical driver most of the time
- It's a **dependency injection boundary**
- A type needs several of them

**Abstract class when:**
- There's **real shared implementation**, especially any needing state or constructor dependencies
- You want to enforce an **algorithm's structure** (Template Method) while varying steps
- The types genuinely form an **"is-a" hierarchy** with a common identity

**Frequently both:**

```csharp
// The interface is the contract consumers and tests depend on.
// The abstract class is an implementation convenience for concrete types.
public interface IPaymentProcessor { Task<PaymentResult> ProcessAsync(…); }

public abstract class PaymentProcessorBase : IPaymentProcessor { … }   // shared plumbing

public sealed class StripeProcessor : PaymentProcessorBase { … }
```

This is the pattern in the .NET BCL itself (`Stream` is an abstract class, `IDisposable` an interface) and in ASP.NET Core (`ControllerBase`, `BackgroundService` are abstract classes implementing interfaces).

## The follow-up: how do you get multiple inheritance in C#?

C# has no multiple *class* inheritance (to avoid the diamond problem), but you can get the effect:

```csharp
// 1. Implement multiple interfaces, composing behaviour
public sealed class Report : IExportable, IPrintable, IEmailable
{
    private readonly ExportHelper _export = new();      // 2. Composition over inheritance
    private readonly PrintHelper _print = new();

    public Task ExportAsync(Stream target, CancellationToken ct) => _export.WriteAsync(this, target, ct);
    public Task PrintAsync(CancellationToken ct) => _print.PrintAsync(this, ct);
}
```

**And if two interfaces declare the same member**, use an explicit interface implementation to give each its own behaviour:

```csharp
public interface IFileLogger { void Log(string message); }
public interface IDatabaseLogger { void Log(string message); }

public sealed class DualLogger : IFileLogger, IDatabaseLogger
{
    // Explicit implementations: not public members of DualLogger, only reachable
    // through the specific interface. This is how you disambiguate.
    void IFileLogger.Log(string message) => File.AppendAllText("app.log", message);
    void IDatabaseLogger.Log(string message) => _db.Logs.Add(new Log(message));
}

var logger = new DualLogger();
// logger.Log("x");                        // ❌ doesn't compile — no public Log
((IFileLogger)logger).Log("to file");      // ✅
((IDatabaseLogger)logger).Log("to db");    // ✅
```

@id cs-solid
@level mid
@tags solid, design-principles, oop
@source docx, extra
@q Explain the SOLID principles with real project examples. Which one have you violated, and why?
@short Single responsibility, Open/closed, Liskov substitution, Interface segregation, Dependency inversion. The valuable answer uses concrete examples from real code and admits a deliberate violation with its reasoning — SOLID is a set of heuristics, not laws.
@a
## S — Single Responsibility

*A class should have one reason to change.* Note it's about **reasons to change**, not "one method" — that's the common misreading.

```csharp
// ❌ Three reasons to change: business rules, email templating, persistence
public sealed class OrderService
{
    public async Task PlaceOrderAsync(Order order)
    {
        if (order.Total <= 0) throw new ArgumentException();
        _db.Orders.Add(order);
        await _db.SaveChangesAsync();

        var body = $"<h1>Thanks!</h1><p>Order {order.Id} for {order.Total:C}</p>";
        await _smtp.SendMailAsync(new MailMessage(...) { Body = body, IsBodyHtml = true });

        await File.AppendAllTextAsync("orders.csv", $"{order.Id},{order.Total}\n");
    }
}

// ✅ Each collaborator changes for its own reason
public sealed class OrderService(
    IOrderRepository repository,
    IOrderNotifier notifier,
    IOrderValidator validator)
{
    public async Task<Result<Order>> PlaceOrderAsync(CreateOrderRequest request, CancellationToken ct)
    {
        var validation = await validator.ValidateAsync(request, ct);
        if (!validation.IsValid) return Result.Invalid(validation.Errors);

        var order = await repository.CreateAsync(request, ct);
        await notifier.NotifyOrderPlacedAsync(order, ct);
        return Result.Ok(order);
    }
}
```

## O — Open/Closed

*Open for extension, closed for modification.* Adding a case shouldn't mean editing existing, tested code.

```csharp
// ❌ Every new payment method edits this switch — and its tests
public decimal CalculateFee(Payment payment) => payment.Method switch
{
    PaymentMethod.CreditCard => payment.Amount * 0.029m + 0.30m,
    PaymentMethod.BankTransfer => 0.50m,
    PaymentMethod.PayPal => payment.Amount * 0.034m + 0.35m,
    // add crypto → edit here, retest everything
    _ => throw new NotSupportedException(),
};

// ✅ Add a class, register it, change nothing else
public interface IFeeCalculator
{
    PaymentMethod Method { get; }
    decimal Calculate(decimal amount);
}

public sealed class CreditCardFeeCalculator : IFeeCalculator
{
    public PaymentMethod Method => PaymentMethod.CreditCard;
    public decimal Calculate(decimal amount) => amount * 0.029m + 0.30m;
}

public sealed class FeeService(IEnumerable<IFeeCalculator> calculators)
{
    private readonly Dictionary<PaymentMethod, IFeeCalculator> _byMethod =
        calculators.ToDictionary(c => c.Method);

    public decimal Calculate(Payment payment) =>
        _byMethod.TryGetValue(payment.Method, out var calculator)
            ? calculator.Calculate(payment.Amount)
            : throw new NotSupportedException($"No fee calculator for {payment.Method}");
}
```

**Be pragmatic about this one:** a `switch` over a genuinely closed set (days of the week) is fine and clearer. Apply OCP where you expect variation, not everywhere.

## L — Liskov Substitution

*A subtype must be usable anywhere its base type is, without surprising the caller.*

```csharp
// ❌ Violates LSP: the base contract implies refunds work
public abstract class PaymentProcessor
{
    public abstract Task RefundAsync(string transactionId, decimal amount);
}

public sealed class BankTransferProcessor : PaymentProcessor
{
    public override Task RefundAsync(string transactionId, decimal amount)
        => throw new NotSupportedException("Bank transfers cannot be refunded.");
        // Any code holding a PaymentProcessor now breaks unpredictably
}

// ✅ Refundability is a separate capability — the type system enforces it
public interface IPaymentProcessor { Task<PaymentResult> ProcessAsync(…); }
public interface IRefundable { Task<RefundResult> RefundAsync(…); }

public sealed class BankTransferProcessor : IPaymentProcessor { }        // honestly no refunds
public sealed class StripeProcessor : IPaymentProcessor, IRefundable { } // both
```

`throw new NotSupportedException()` in an override is almost always an LSP violation and a signal the abstraction is wrong. Other tells: strengthening preconditions, weakening postconditions, or a derived type that throws where the base returned.

## I — Interface Segregation

*No client should be forced to depend on methods it doesn't use.*

```csharp
// ❌ A fat interface. Every implementer must handle everything;
//    every test double must stub 8 methods to test one.
public interface IRepository
{
    Task<Order?> GetByIdAsync(Guid id);
    Task<List<Order>> GetAllAsync();
    Task AddAsync(Order order);
    Task UpdateAsync(Order order);
    Task DeleteAsync(Guid id);
    Task<int> CountAsync();
    Task BulkImportAsync(Stream csv);
    Task<byte[]> ExportToExcelAsync();
}

// ✅ Segregated by what callers actually need
public interface IOrderReader
{
    Task<Order?> GetByIdAsync(Guid id, CancellationToken ct);
    Task<IReadOnlyList<Order>> SearchAsync(OrderQuery query, CancellationToken ct);
}

public interface IOrderWriter
{
    Task<Order> AddAsync(CreateOrderRequest request, CancellationToken ct);
    Task UpdateAsync(Order order, CancellationToken ct);
}

// A read-only reporting service can now depend on exactly what it uses —
// and the compiler guarantees it can't write.
public sealed class OrderReportService(IOrderReader reader) { … }
```

The practical benefit shows up in tests: a narrow interface is trivial to fake.

## D — Dependency Inversion

*Depend on abstractions, not concretions. High-level policy shouldn't depend on low-level detail.*

```csharp
// ❌ Business logic bolted to infrastructure. Untestable without a real SMTP server and database.
public sealed class OrderService
{
    private readonly SqlConnection _connection = new(Config.ConnectionString);
    private readonly SmtpClient _smtp = new("smtp.company.com");
}

// ✅ The domain declares what it needs; infrastructure implements it.
// Note the interface belongs in the DOMAIN layer, not the infrastructure layer —
// that's the "inversion", and it's the part people miss.
namespace Orders.Domain.Abstractions;
public interface IOrderRepository { Task<Order?> FindAsync(Guid id, CancellationToken ct); }

namespace Orders.Infrastructure.Persistence;
internal sealed class SqlOrderRepository(AppDbContext db) : IOrderRepository { … }
```

**Which way the dependency points is the whole principle.** If `Domain` references `Infrastructure`, you have DI (the container) without dependency *inversion*. Put the interfaces where they're consumed.

## The question that actually differentiates: which have you violated?

Have a real answer ready. Something like:

> "I've deliberately violated **Interface Segregation** on a small internal service. We had a generic `IRepository<T>` with the full CRUD surface, and strictly some consumers only read. Splitting it into readers and writers would have meant about 30 extra interfaces across the solution for a codebase of five people where nobody was confused by it. The cost of the abstraction exceeded the cost of the violation.
>
> Where I wouldn't make that trade: if we'd had a component that must be provably read-only for a compliance reason, the type system enforcing it becomes worth 30 interfaces.
>
> The one I've regretted violating is **Dependency Inversion** — I once let the domain project reference EF Core directly for convenience. It compiled and shipped fine, but it made the domain untestable without a database, and unpicking it 18 months later took a week. That taught me the direction of the dependency is worth defending even when the immediate cost looks trivial."

That structure — a defensible violation with reasoning, plus one you got wrong and what you learned — is exactly what the question is for. **SOLID principles are heuristics that trade complexity for flexibility; applying all five maximally produces an over-abstracted codebase**, and saying so is a sign of experience rather than of not knowing the rules.

@id cs-value-vs-reference
@level mid
@tags types, memory, stack-heap
@source pdf:Q1
@q What is the difference between a value type and a reference type in C#?

@id cs-float-double-decimal
@level mid
@tags types, numerics, precision
@source pdf:Q2
@q What is the difference between float, double and decimal, and when would you use each?

@id cs-string-stringbuilder
@level mid
@tags strings, performance, immutability
@source pdf:Q3, docx
@q What is the difference between string and StringBuilder, and why are strings immutable?

@id cs-boxing
@level mid
@tags boxing, performance, memory
@source pdf:Q4, docx
@q What are boxing and unboxing? Show an example, explain the cost, and where they occur in a real application.

@id cs-ref-struct
@level senior
@tags ref-struct, span, stack
@source pdf:Q5
@q What is a ref struct? What restrictions apply and what problem does it solve?

@id cs-null-operators
@level mid
@tags operators, null-handling
@source pdf:Q6
@q What are the null-coalescing (??) and null-conditional (?.) operators?

@id cs-foreach-compilation
@level senior
@tags foreach, compiler, duck-typing
@source pdf:Q7
@q What does a foreach loop compile to under the hood?

@id cs-polymorphism
@level mid
@tags oop, polymorphism, virtual
@source pdf:Q9, docx
@q What is polymorphism, and how does C# support it via virtual and override? Give a real-world example from a project.

@id cs-primary-constructor
@level mid
@tags csharp-12, constructors
@source pdf:Q10
@q What is a primary constructor (C# 12) and how does it differ from a traditional constructor?

@id cs-init-setters
@level mid
@tags immutability, init, properties
@source pdf:Q11
@q What are init-only setters and what problem do they solve?

@id cs-virtual-dispatch
@level architect
@tags clr, vtable, dispatch, performance
@source pdf:Q12
@q How does the runtime dispatch a virtual call (vtable lookup) versus an interface call?

@id cs-record-vs-class
@level mid
@tags records, immutability, equality
@source pdf:Q13, docx
@q What is a record in C# and how does it differ from a class? When would you choose each?

@id cs-record-equality
@level mid
@tags records, equality, gethashcode
@source pdf:Q14
@q How does equality work for records compared to classes?

@id cs-record-struct
@level senior
@tags records, structs, performance
@source pdf:Q15
@q When would you prefer a record struct over a record class?

@id cs-generic-constraints
@level mid
@tags generics, constraints
@source pdf:Q16
@q What are generic constraints and what kinds are available?

@id cs-variance
@level senior
@tags generics, covariance, contravariance
@source pdf:Q17
@q Explain covariance and contravariance with in and out. Give an example with IEnumerable<T> and Action<T>.

@id cs-generic-jit
@level architect
@tags generics, jit, performance
@source pdf:Q18
@q How does the JIT specialise generic code for value types versus reference types, and what is the performance impact?

@id cs-ienumerable-icollection
@level mid
@tags collections, interfaces
@source pdf:Q19
@q What is the difference between IEnumerable<T> and ICollection<T>?

@id cs-concurrent-collections
@level senior
@tags collections, concurrency, thread-safety
@source pdf:Q20
@q What are concurrent collections in .NET? Name a few and their use cases.

@id cs-frozen-collections
@level senior
@tags collections, performance, frozen
@source pdf:Q21
@q What is a FrozenSet<T> / FrozenDictionary<TKey, TValue> and when does it outperform a regular dictionary?

@id cs-dictionary-internals
@level senior
@tags collections, hashing, internals
@source pdf:Q22
@q How is Dictionary<TKey, TValue> implemented internally, and what affects its lookup performance?

@id cs-concurrentdictionary-locking
@level architect
@tags concurrency, locking, internals
@source pdf:Q23
@q How does ConcurrentDictionary handle concurrent updates internally? Explain its locking strategy.

@id cs-delegate-vs-event
@level mid
@tags delegates, events
@source pdf:Q24
@q What is the difference between a delegate and an event?

@id cs-closures
@level senior
@tags closures, captured-variables, lambdas
@source pdf:Q25
@q What is a closure and what are the captured-variable rules?

@id cs-expression-trees
@level senior
@tags expression-trees, linq, delegates
@source pdf:Q26, pdf:Q31
@q What is an expression tree, how does it differ from a delegate, and how does the EF Core LINQ provider translate expression trees to SQL?

@id cs-multicast-delegate
@level senior
@tags delegates, exceptions
@source pdf:Q27
@q What is a multicast delegate and what happens if one handler throws?

@id cs-deferred-execution
@level mid
@tags linq, deferred-execution
@source pdf:Q29, docx
@q What is deferred execution in LINQ, and how does it differ from immediate execution? Give an example where it matters.

@id cs-iasyncenumerable
@level senior
@tags async, streaming, iasyncenumerable
@source pdf:Q30
@q What is IAsyncEnumerable<T> and how do you consume it with await foreach?

@id cs-count-vs-any
@level mid
@tags linq, performance
@source pdf:Q32
@q Why is Count() == 0 worse than Any() on an IEnumerable<T>, and are there cases where it's fine?

@id cs-list-patterns
@level mid
@tags pattern-matching, csharp-11
@source pdf:Q33
@q What is a list pattern (C# 11) and what does it enable?

@id cs-nullable-reference-types
@level senior
@tags nullable, compiler, runtime
@source pdf:Q34
@q What is the runtime behaviour of nullable reference types — is the annotation enforced at runtime?

@id cs-throw-vs-throw-ex
@level mid
@tags exceptions, stack-trace
@source pdf:Q35
@q What is the difference between throw ex and throw inside a catch block?

@id cs-exception-cost
@level senior
@tags exceptions, performance, control-flow
@source pdf:Q36
@q What is the cost of throwing exceptions in .NET, and why should you avoid using them for control flow?

@id cs-stack-unwinding
@level architect
@tags clr, exceptions, jit
@source pdf:Q37
@q How does the CLR unwind the stack when an exception is thrown, and what does the JIT do at try/catch boundaries?

@id cs-task-vs-valuetask
@level senior
@tags async, valuetask, performance
@source pdf:Q38
@q What is the difference between Task and ValueTask, and when should you use each?

@id cs-configureawait
@level senior
@tags async, configureawait, synchronizationcontext
@source pdf:Q39
@q What is the purpose of ConfigureAwait(false), and when should you use it?

@id cs-synchronizationcontext
@level senior
@tags async, synchronizationcontext
@source pdf:Q41
@q What is SynchronizationContext and how does it affect await resumption?

@id cs-async-void
@level mid
@tags async, async-void, exceptions
@source pdf:Q42
@q What is the difference between async void and async Task, and why is async void dangerous?

@id cs-async-deadlock
@level senior
@tags async, deadlock, sync-over-async
@source pdf:Q43
@q Why does a deadlock occur when you call .Result or .Wait() on a Task in a context with a SynchronizationContext?

@id cs-lock-compilation
@level senior
@tags locking, threading, monitor
@source pdf:Q44
@q What is lock and what does it compile to?

@id cs-lock-object-csharp13
@level senior
@tags locking, csharp-13, threading
@source pdf:Q45
@q What is the new Lock object in C# 13 and how does it improve over locking on an arbitrary object?

@id cs-channels
@level senior
@tags channels, producer-consumer, concurrency
@source pdf:Q46
@q What is Channel<T> in .NET, and what scenarios does it solve compared to BlockingCollection<T>?

@id cs-threadpool-starvation
@level senior
@tags threadpool, starvation, diagnostics
@source pdf:Q47, docx
@q What causes ThreadPool starvation in ASP.NET Core, and how do you diagnose it?

@id cs-gc-generations
@level senior
@tags gc, memory, generations
@source pdf:Q48, docx
@q How does .NET garbage collection work? Explain generations 0, 1 and 2 and how objects are promoted.

@id cs-loh
@level senior
@tags gc, loh, memory
@source pdf:Q49
@q What is the Large Object Heap (LOH) and why does it matter for performance?

@id cs-workstation-vs-server-gc
@level senior
@tags gc, configuration, performance
@source pdf:Q50
@q What is the difference between workstation GC and server GC?

@id cs-dispose-pattern
@level mid
@tags idisposable, dispose-pattern, finalizers
@source pdf:Q51
@q What is the dispose pattern, and why does it include Dispose(bool disposing)?

@id cs-memory-leak-diagnosis
@level senior
@tags memory-leak, diagnostics, tools
@source pdf:Q52
@q How do you diagnose a memory leak in a .NET application, and what tools would you use?

@id cs-reflection-cost
@level senior
@tags reflection, performance, caching
@source pdf:Q53
@q What is the performance cost of reflection, and how can you cache reflection results?

@id cs-source-generators
@level senior
@tags source-generators, reflection, aot
@source pdf:Q54
@q How do source generators compare to reflection for solving the same problems?

@id cs-span
@level senior
@tags span, memory, performance
@source pdf:Q55
@q What is Span<T> and what problem does it solve?

@id cs-span-field-restriction
@level architect
@tags span, memory, ref-struct
@source pdf:Q56
@q Why can Span<T> not be used as a field on a regular class, and what is the workaround?

@id cs-arraypool
@level senior
@tags arraypool, memory, performance
@source pdf:Q57
@q What is ArrayPool<T> and when should you use it?

@id cs-stj-source-generator
@level senior
@tags json, serialization, source-generators
@source pdf:Q58
@q What is the source-generator mode of System.Text.Json, and when should you use it?

@id cs-binaryformatter
@level senior
@tags serialization, security
@source pdf:Q59
@q Why was BinaryFormatter deprecated, and what should you use instead?

@id cs-field-keyword
@level mid
@tags csharp-14, properties
@source pdf:Q60
@q What is the field keyword (C# 14) and what problem does it solve in property setters?

@id cs-callerargumentexpression
@level mid
@tags attributes, guard-clauses
@source pdf:Q61
@q What is CallerArgumentExpression and how is it useful for guard clauses?

@id cs-tiered-compilation
@level senior
@tags jit, tiered-compilation, startup
@source pdf:Q62
@q What is tiered compilation in .NET, and how does it improve startup versus steady-state performance?

@id cs-native-aot
@level senior
@tags aot, deployment, trade-offs
@source pdf:Q63
@q What is Native AOT and what are the trade-offs of using it?

@id cs-pgo
@level architect
@tags jit, pgo, optimisation
@source pdf:Q64
@q What is PGO (profile-guided optimisation) and dynamic PGO in .NET?

@id cs-benchmarkdotnet
@level senior
@tags benchmarking, performance, measurement
@source pdf:Q65, pdf:Q66
@q Why should you not use Stopwatch and a for loop as a substitute for BenchmarkDotNet, and what does MemoryDiagnoser measure?

@id cs-streams
@level mid
@tags io, streams
@source pdf:Q67
@q What is the difference between Stream, MemoryStream and FileStream?

@id cs-randomaccess
@level senior
@tags io, randomaccess, performance
@source pdf:Q68
@q What is RandomAccess (introduced in .NET 6), and what scenario does it improve?

@id cs-central-package-management
@level mid
@tags nuget, tooling, msbuild
@source pdf:Q69
@q What is Central Package Management and Directory.Packages.props?

@id cs-directory-build-props
@level mid
@tags msbuild, csproj, tooling
@source pdf:Q70
@q What is Directory.Build.props / Directory.Build.targets, and what is it for?

@id cs-multi-targeting
@level mid
@tags msbuild, multi-targeting
@source pdf:Q71
@q What is multi-targeting, and when would you use it?

@id cs-build-vs-publish
@level mid
@tags dotnet-cli, deployment
@source pdf:Q72
@q What is the difference between dotnet build and dotnet publish?

@id cs-global-json
@level mid
@tags dotnet-cli, sdk-versioning
@source pdf:Q73
@q What is global.json, and what problem does it solve in multi-version environments?

@id cs-taskcompletionsource
@level senior
@tags async, tcs, interop
@source pdf:Q74
@q What is TaskCompletionSource<T>, and what is a common use case for it?

@id cs-whenall-whenany
@level mid
@tags async, task-composition
@source pdf:Q75, docx
@q What is the difference between Task.WhenAll and Task.WhenAny, and when should you use Parallel.ForEachAsync instead?

@id cs-ref-out-in
@level mid
@tags parameters, ref, out, in
@source docx
@q What is the difference between ref, out and in parameters?

@id cs-cancellationtoken
@level mid
@tags cancellation, async
@source docx
@q What is a CancellationToken and when have you actually used one?

@id cs-design-patterns
@level senior
@tags design-patterns, singleton, factory
@source docx
@q Which design patterns have you used in real projects? Explain the Singleton and Factory patterns with examples.

@id cs-dotnet-vs-dotnetcore
@level mid
@tags dotnet-framework, dotnet-core, migration
@source docx
@q What are the main differences between .NET Framework and .NET Core / modern .NET?
