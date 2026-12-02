@id auth-authn-vs-authz
@level mid
@tags fundamentals, claims
@source pdf:Q146
@q What is the difference between authentication and authorization?
@short Authentication establishes who you are and produces a ClaimsPrincipal. Authorization decides what that principal may do. In ASP.NET Core they are two distinct middleware, in a fixed order, and 401 vs 403 tells you which one failed.
@a
**Authentication (authn)** — *who are you?* Validates a credential (password, token, certificate, biometric) and produces an identity. The output is a `ClaimsPrincipal`.

**Authorization (authz)** — *what are you allowed to do?* Takes that established identity and evaluates policy against it. The output is allow or deny.

Authentication happens once per request; authorization can happen many times, at different granularities.

## In ASP.NET Core

```csharp
app.UseAuthentication();  // reads the credential, sets HttpContext.User
app.UseAuthorization();   // evaluates policies against HttpContext.User
```

**The order is not negotiable.** `UseAuthorization` needs a populated `HttpContext.User`; put it first and every authenticated request looks anonymous. Both must also come *after* `UseRouting`, because endpoint metadata (`[Authorize]`, `RequireAuthorization`) is what authorization reads.

```csharp
// Authentication: configure how a credential is turned into a principal
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options => { /* how to validate the token */ });

// Authorization: configure what principals are allowed to do
builder.Services.AddAuthorizationBuilder()
    .AddPolicy("orders:write", policy => policy
        .RequireAuthenticatedUser()
        .RequireClaim("scope", "orders.write"))
    .AddPolicy("AdultsOnly", policy => policy
        .Requirements.Add(new MinimumAgeRequirement(18)));
```

## The identity model

```csharp
ClaimsPrincipal user;                    // HttpContext.User — the whole authenticated subject
  └── ClaimsIdentity identity;           // one per authentication method (a user can have several)
        ├── AuthenticationType           // "Bearer", "Cookies", "Negotiate"
        ├── IsAuthenticated
        └── IEnumerable<Claim> Claims    // name/value pairs asserted about the subject
              └── Claim { Type, Value, Issuer }
```

A **claim** is just a statement about the subject — `sub: 5f3a…`, `email: d@x.com`, `role: Admin`, `scope: orders.write`. Roles are not special in ASP.NET Core; a role *is* a claim of type `ClaimTypes.Role`. That's why claim-based authorization subsumes role-based authorization.

```csharp
var userId = User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
var isAdmin = User.IsInRole("Admin");                    // sugar over a role-type claim
var canWrite = User.HasClaim("scope", "orders.write");
```

## How each failure surfaces

| Outcome | Status | Meaning |
|---|---|---|
| No/invalid/expired credential | **401** | Authentication failed — retry with a credential |
| Valid credential, insufficient rights | **403** | Authorization failed — retrying won't help |

## The distinction that actually catches people out

Authorization has **two levels**, and interviewers probe the second:

```csharp
[Authorize(Policy = "orders:read")]        // (1) Can this user read orders at all?
[HttpGet("{id:guid}")]
public async Task<IActionResult> GetById(Guid id, CancellationToken ct)
{
    var order = await _orders.FindAsync(id, ct);

    // (2) Can this user read THIS order? Endpoint-level policy cannot answer that —
    // it doesn't know the resource. Skipping this check is IDOR / OWASP API #1.
    if (order is null || order.CustomerId != User.GetCustomerId())
        return NotFound();

    return Ok(order);
}
```

Level 1 is **endpoint authorization** — declarative, attribute-driven. Level 2 is **resource-based authorization** — imperative, needs the loaded entity, and is where most real breaches live. For anything non-trivial, use `IAuthorizationService`:

```csharp
var result = await _authorization.AuthorizeAsync(User, order, "SameCustomerOrManager");
if (!result.Succeeded) return Forbid();
```

## A related third concept worth naming

**Accounting / auditing** — *what did you actually do?* The trio is sometimes called AAA. Mentioning that authorization decisions should be logged (especially denials) shows an operational mindset.

@id auth-cookie-vs-jwt
@level senior
@tags jwt, cookies, sessions
@source pdf:Q147
@q What is the difference between cookie authentication and JWT bearer authentication?
@short Cookies are stateful, browser-managed and server-revocable but vulnerable to CSRF. JWTs are stateless, sent explicitly in a header, work for any client type and cross-domain, but cannot be revoked before expiry. Same-site web apps → cookies; APIs and mobile → JWT.
@a
| | Cookie auth | JWT bearer |
|---|---|---|
| **State** | Usually server-side session, or an encrypted ticket in the cookie | Stateless — all claims travel in the token |
| **Transport** | `Cookie` header, sent **automatically** by the browser | `Authorization: Bearer …`, attached **explicitly** by code |
| **Revocation** | Easy — drop the session / bump a security stamp | Hard — valid until `exp` |
| **CSRF risk** | ✅ Yes — ambient credential | ❌ No — attacker can't set the header |
| **XSS risk** | Lower — `HttpOnly` hides it from JS | Higher if stored in `localStorage` |
| **Cross-domain / mobile** | Awkward | Natural |
| **Scales horizontally** | Needs shared session store or data-protection key ring | Trivially — any instance can validate |
| **Size** | Small opaque id (or a big encrypted ticket) | 500B–2KB on every request |

## Cookie authentication

```csharp
builder.Services
    .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
    .AddCookie(options =>
    {
        options.Cookie.HttpOnly = true;                       // JS cannot read it
        options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
        options.Cookie.SameSite = SameSiteMode.Strict;        // primary CSRF defence
        options.Cookie.Name = "__Host-auth";                  // __Host- prefix hardens scope
        options.ExpireTimeSpan = TimeSpan.FromHours(8);
        options.SlidingExpiration = true;                     // renew on activity
        options.LoginPath = "/login";

        // For an API surface, don't 302 to a login page — return status codes.
        options.Events.OnRedirectToLogin = ctx =>
        {
            ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return Task.CompletedTask;
        };
    });
```

The cookie's contents are an **encrypted, signed authentication ticket** protected by ASP.NET Core Data Protection. Across multiple instances the **key ring must be shared** — otherwise instance B can't decrypt instance A's cookie and users get logged out at random on every scale-out. That's a classic production bug:

```csharp
builder.Services.AddDataProtection()
    .PersistKeysToAzureBlobStorage(blobUri, credential)
    .ProtectKeysWithAzureKeyVault(keyVaultKeyUri, credential)
    .SetApplicationName("shared-app-name");   // must match across apps sharing cookies
```

## JWT bearer authentication

```csharp
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        options.Authority = builder.Configuration["Auth:Authority"]; // fetches OIDC metadata + JWKS
        options.Audience = builder.Configuration["Auth:Audience"];
        options.RequireHttpsMetadata = true;

        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
            ValidateIssuerSigningKey = true,
            ClockSkew = TimeSpan.FromSeconds(30),   // default is 5 MINUTES — usually too generous
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256],  // pin the algorithm
        };
    });
```

A JWT is three base64url parts: `header.payload.signature`. **The payload is signed, not encrypted** — anyone can read it at jwt.io. Never put secrets or sensitive PII in a JWT.

## The decision

**Use cookies when:** it's a same-site web app (MVC, Razor Pages, Blazor Server, or a SPA served from the same origin as the API). You get `HttpOnly` protection, server-side revocation, and no token-storage problem. Pair with antiforgery tokens and `SameSite`.

**Use JWT when:** you have non-browser clients (mobile, desktop, service-to-service), cross-domain APIs, or a third-party identity provider issuing tokens. Also when you need stateless horizontal scale with no shared session store.

## The nuance that impresses

**The BFF (Backend-for-Frontend) pattern gets you both.** This is now Microsoft's and the OAuth working group's recommendation for SPAs:

- The browser holds a **`HttpOnly` `SameSite` cookie** — no token in JavaScript, so XSS can't exfiltrate a credential.
- The server-side BFF holds the **access and refresh tokens** and attaches them to downstream API calls.

You get cookie-grade XSS protection *and* OAuth's delegation model, at the cost of the BFF being stateful. Naming this pattern, and explaining that "store the JWT in `localStorage`" is discouraged precisely because XSS then yields a bearer token, is a strong senior signal.

**On JWT revocation:** the honest answer is you can't revoke a stateless token, so you compensate — short access-token lifetimes (5–15 min), refresh tokens with rotation, and for truly urgent cases a denylist of `jti` values in Redis checked on each request. Note that the last option reintroduces the statefulness JWTs were chosen to avoid; that trade-off is the point.

@id auth-oauth2
@level senior
@tags oauth2, authorization-code, pkce, client-credentials
@source pdf:Q163
@q What is OAuth 2.0, and how is it used for securing APIs?
@short A delegated authorization framework: a resource owner grants a client limited, scoped access to an API without sharing credentials. It issues access tokens; it is not an authentication protocol — that's what OpenID Connect adds on top.
@a
OAuth 2.0 solves **delegated authorization**: letting an application act on a user's behalf, with limited scope, without ever seeing the user's password.

## The four roles

| Role | Who it is |
|---|---|
| **Resource Owner** | The user who owns the data |
| **Client** | The app requesting access (your SPA, mobile app, or service) |
| **Authorization Server** | Issues tokens — Entra ID, Auth0, Okta, Duende IdentityServer, Keycloak |
| **Resource Server** | The API that validates tokens and serves data |

## The grant types that matter in 2026

### Authorization Code + PKCE — the default for user-facing apps

Use this for **every** interactive client: SPAs, mobile, desktop, and server-rendered web apps.

```
1. Client → /authorize?response_type=code
              &client_id=spa
              &redirect_uri=https://app.example.com/callback
              &scope=openid profile orders.read
              &state=xyz                          ← CSRF protection
              &code_challenge=BASE64URL(SHA256(verifier))
              &code_challenge_method=S256

2. User authenticates at the Authorization Server, consents

3. AS → redirect back with ?code=abc&state=xyz

4. Client → /token   grant_type=authorization_code
                     code=abc
                     code_verifier=<the original random string>

5. AS validates SHA256(verifier) == challenge, returns:
   { access_token, refresh_token, id_token, expires_in, token_type: "Bearer" }
```

**What PKCE (RFC 7636) prevents:** a malicious app on the same device intercepting the redirect and stealing the authorization code. Without the `code_verifier`, a stolen code is useless. Originally for mobile, **now mandatory for all clients including confidential ones** — OAuth 2.1 folds it in.

**Why the code, not the token, comes back in the redirect:** the code arrives in a URL (logged by proxies, in browser history, in `Referer` headers) but is single-use and useless without the verifier. The token is exchanged over a direct back-channel POST.

### Client Credentials — service-to-service

No user involved. The client *is* the subject.

```csharp
// Daemon / background service calling a downstream API
builder.Services.AddHttpClient("inventory")
    .AddHttpMessageHandler(sp =>
    {
        var credential = new DefaultAzureCredential();   // managed identity in Azure
        return new TokenHandler(credential, ["api://inventory/.default"]);
    });
```

Prefer **managed identity** in Azure so there's no client secret at all. If you must use a secret, prefer a **certificate** over a shared secret, and keep it in Key Vault.

### Device Authorization Grant — input-constrained devices

TVs, CLIs, IoT. Shows a code and a URL for the user to visit on a phone. This is how `az login --use-device-code` works.

### Deprecated — know these, and know they're dead

- **Implicit flow** (`response_type=token`) — returned the access token in the URL fragment. Killed by token leakage via history, `Referer` and logs. Replaced by code+PKCE.
- **Resource Owner Password Credentials (ROPC)** — the client collects the username and password directly. Defeats the entire purpose of OAuth, blocks MFA and federation. Removed in OAuth 2.1.

Being able to say "implicit and ROPC are removed in OAuth 2.1, and PKCE is now required everywhere" is a differentiator.

## Securing your API as a Resource Server

```csharp
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        options.Authority = "https://login.microsoftonline.com/{tenant}/v2.0";
        options.Audience = "api://orders";
    });

// Scopes are what OAuth actually gives you. Enforce them per endpoint.
builder.Services.AddAuthorizationBuilder()
    .AddPolicy("orders:read", p => p.RequireClaim("scp", "orders.read"))
    .AddPolicy("orders:write", p => p.RequireClaim("scp", "orders.write"));

app.MapGet("/api/orders", GetOrders).RequireAuthorization("orders:read");
app.MapPost("/api/orders", CreateOrder).RequireAuthorization("orders:write");
```

**Scopes vs roles — the distinction interviewers like:**
- A **scope** (`scp`) is what the *client app* was delegated permission to do. "This app may read orders."
- A **role/app permission** (`roles`) is what the *subject* is. "This user is a Manager."

Both can appear in one token, and you frequently need both checks: the app must be allowed to write orders **and** the user must have permission for this particular order. Entra ID surfaces delegated permissions in `scp` and application permissions in `roles`.

## Common mistakes worth naming

- **Using OAuth 2.0 for authentication.** An access token says "this bearer may call this API" — it says nothing reliable about who the user is, and it isn't meant for your client to parse. Use OIDC's `id_token` for identity.
- **Not validating the `aud` claim.** Without it, a token minted for a *different* API is accepted by yours — a token-passing vulnerability.
- **Storing client secrets in config or source.** Key Vault + managed identity.
- **Requesting more scope than needed.** Ask for `orders.read`, not `.default` covering everything.
- **Treating the access token as opaque-to-nobody.** Your API validates it; your *client* should not read it. Only the `id_token` is for the client.

@id auth-oidc
@level senior
@tags oidc, id-token, discovery
@source pdf:Q164
@q What is OpenID Connect, and how does it differ from OAuth 2.0?
@short OIDC is an authentication layer on top of OAuth 2.0. OAuth gives you an access token for calling APIs (authorization); OIDC adds an id_token (a signed JWT about the user), a userinfo endpoint, standard scopes and a discovery document — turning it into a real authentication protocol.
@a
The one-line framing: **OAuth 2.0 is authorization; OIDC is authentication built on it.**

OAuth was never designed to tell you *who the user is*. People used it that way anyway, badly and insecurely, so OIDC standardised it.

| | OAuth 2.0 | OpenID Connect |
|---|---|---|
| **Answers** | "May this app do X?" | "Who is this user?" (plus OAuth's answer) |
| **Primary token** | `access_token` (often opaque; format not specified) | `id_token` — **always a signed JWT** |
| **Audience of the token** | The Resource Server (API) | The Client |
| **Standard claims** | none defined | `sub`, `iss`, `aud`, `exp`, `iat`, `nonce`, `auth_time`, `email`, `name`… |
| **Scopes** | app-defined | `openid` (required), plus `profile`, `email`, `address`, `phone`, `offline_access` |
| **Metadata discovery** | — | `/.well-known/openid-configuration` |
| **User info** | — | `/userinfo` endpoint |
| **Logout** | — | RP-initiated logout, front/back-channel logout |

## What triggers OIDC

Adding `openid` to the scope. That's it:

```
GET /authorize?response_type=code
    &client_id=web
    &scope=openid profile email offline_access orders.read
    &nonce=n-0S6_WzA2Mj            ← replay protection, specific to OIDC
    &state=xyz
    &code_challenge=…&code_challenge_method=S256
```

`offline_access` is what asks for a refresh token.

## The id_token

```json
{
  "iss": "https://login.microsoftonline.com/{tenant}/v2.0",
  "aud": "your-client-id",
  "sub": "AAAAAAAA-BBBB-CCCC",
  "exp": 1789012345,
  "iat": 1789008745,
  "nonce": "n-0S6_WzA2Mj",
  "auth_time": 1789008700,
  "name": "Deepu Nair",
  "email": "deepu@example.com",
  "amr": ["pwd", "mfa"]
}
```

Critical distinctions:

- **`aud` is your client id**, not an API. An `id_token` is for the client to learn who logged in; **never send it to an API as a bearer token**, and never accept one at your API.
- **`sub` is the stable user identifier.** Use it as your foreign key — not `email`, which changes.
- **`nonce` must be validated** against the value you sent, to stop token replay.
- **`amr`** tells you *how* they authenticated. `"mfa"` in `amr` lets you require step-up authentication for sensitive operations — a genuinely useful, under-used claim.

## The discovery document

```
GET https://login.microsoftonline.com/{tenant}/v2.0/.well-known/openid-configuration
```

```json
{
  "issuer": "https://login.microsoftonline.com/{tenant}/v2.0",
  "authorization_endpoint": "…/oauth2/v2.0/authorize",
  "token_endpoint": "…/oauth2/v2.0/token",
  "jwks_uri": "…/discovery/v2.0/keys",
  "end_session_endpoint": "…/oauth2/v2.0/logout",
  "id_token_signing_alg_values_supported": ["RS256"]
}
```

This is why `options.Authority = "…"` is all the configuration a .NET API needs — the handler fetches this document, pulls the **JWKS** (the signing public keys), and caches it. It also means **key rotation is automatic**: the IdP publishes a new key, your app picks it up on the next refresh. Hard-coding a signing key breaks that.

## In .NET

```csharp
// A web app doing interactive sign-in (OIDC) — hybrid cookie + OIDC
builder.Services
    .AddAuthentication(options =>
    {
        options.DefaultScheme = CookieAuthenticationDefaults.AuthenticationScheme;
        options.DefaultChallengeScheme = OpenIdConnectDefaults.AuthenticationScheme;
    })
    .AddCookie()                     // the local session after sign-in
    .AddOpenIdConnect(options =>
    {
        options.Authority = builder.Configuration["Oidc:Authority"];
        options.ClientId = builder.Configuration["Oidc:ClientId"];
        options.ClientSecret = builder.Configuration["Oidc:ClientSecret"];
        options.ResponseType = OpenIdConnectResponseType.Code;   // code flow
        options.UsePkce = true;
        options.SaveTokens = true;                               // keep tokens for downstream calls
        options.GetClaimsFromUserInfoEndpoint = true;
        options.Scope.Clear();
        options.Scope.Add("openid");
        options.Scope.Add("profile");
        options.Scope.Add("email");
        options.Scope.Add("offline_access");
        options.TokenValidationParameters.NameClaimType = "name";
    });
```

For Entra ID specifically, `Microsoft.Identity.Web` wraps all of this:

```csharp
// Web app signing users in
builder.Services
    .AddMicrosoftIdentityWebAppAuthentication(builder.Configuration, "AzureAd")
    .EnableTokenAcquisitionToCallDownstreamApi(["api://orders/orders.read"])
    .AddInMemoryTokenCaches();

// Or, protecting an API
builder.Services.AddMicrosoftIdentityWebApiAuthentication(builder.Configuration, "AzureAd");
```

## The summary that answers the question well

> "OAuth 2.0 gives me an access token so an app can call an API on a user's behalf — it's about permission, and the token is meant for the API. OIDC layers authentication on the same flows: I add the `openid` scope and get an `id_token`, a signed JWT whose audience is my client, containing standardised identity claims. Practically, I use OIDC to sign users in and OAuth access tokens to call APIs — and the mistake I watch for in reviews is anyone sending an `id_token` to an API, or an API accepting one."

@id auth-refresh-tokens
@level senior
@tags jwt, refresh-tokens, rotation
@source pdf:Q148, docx
@q What are refresh tokens? Explain the authentication flow with JWT plus refresh tokens.
@short A long-lived credential used only to obtain new short-lived access tokens, so a compromised access token expires in minutes while users stay signed in for weeks. Best practice is one-time-use rotation with reuse detection that revokes the whole token family.
@a
Refresh tokens resolve a direct tension:

- **Short access-token lifetime** limits the damage window of a stolen token — but forces re-login constantly.
- **Long lifetime** is convenient — but a leaked token is valid for as long as it lives, and JWTs can't be revoked.

Refresh tokens give you both: a **5–15 minute access token** plus a **long-lived refresh token** that is stored securely, sent rarely (only to the token endpoint), and — crucially — **can be revoked**, because it's checked against server state.

## The flow

```
1. POST /auth/login  { email, password }
   → { accessToken (15 min JWT), refreshToken (30 days, opaque), expiresIn: 900 }

2. Client calls APIs with:  Authorization: Bearer <accessToken>

3. Access token expires → API returns 401

4. POST /auth/refresh  { refreshToken }
   → Server validates: exists? not expired? not revoked? not already used?
   → Issues a NEW access token AND a NEW refresh token (rotation)
   → Marks the old refresh token used, linked to its replacement
   
5. Client retries the original request with the new access token

6. If the refresh token is invalid/reused → 401, force full re-login
```

## Implementation with rotation and reuse detection

```csharp
public sealed class RefreshToken
{
    public Guid Id { get; init; }
    public required string TokenHash { get; init; }   // store a HASH, never the raw token
    public Guid UserId { get; init; }
    public Guid FamilyId { get; init; }               // links a rotation chain together
    public DateTime ExpiresAt { get; init; }
    public DateTime? RevokedAt { get; set; }
    public DateTime? UsedAt { get; set; }
    public Guid? ReplacedByTokenId { get; set; }
    public string? CreatedByIp { get; init; }

    public bool IsActive => RevokedAt is null && UsedAt is null && DateTime.UtcNow < ExpiresAt;
}
```

```csharp
public async Task<TokenPair> RefreshAsync(string presentedToken, string ip, CancellationToken ct)
{
    var hash = Sha256(presentedToken);
    var stored = await _db.RefreshTokens
        .FirstOrDefaultAsync(t => t.TokenHash == hash, ct);

    if (stored is null)
        throw new SecurityTokenException("Unknown refresh token.");

    // ---- Reuse detection: the single most important part ----
    // An already-used token means either a replay attack or a stolen token.
    // We cannot tell which, so we assume compromise and kill the whole family.
    if (stored.UsedAt is not null)
    {
        await RevokeFamilyAsync(stored.FamilyId, ct);
        _logger.LogWarning(
            "Refresh token reuse detected for user {UserId}, family {FamilyId} from {Ip}. Family revoked.",
            stored.UserId, stored.FamilyId, ip);
        throw new SecurityTokenException("Refresh token reuse detected.");
    }

    if (!stored.IsActive)
        throw new SecurityTokenException("Refresh token is expired or revoked.");

    var user = await _db.Users.FindAsync([stored.UserId], ct)
               ?? throw new SecurityTokenException("User no longer exists.");

    // Re-check the user is still allowed in — this is the revocation window closing.
    if (user.IsLockedOut || user.IsDisabled)
    {
        await RevokeFamilyAsync(stored.FamilyId, ct);
        throw new SecurityTokenException("User is no longer active.");
    }

    // ---- Rotate ----
    var (raw, replacement) = CreateRefreshToken(user.Id, stored.FamilyId, ip);

    stored.UsedAt = DateTime.UtcNow;
    stored.ReplacedByTokenId = replacement.Id;
    _db.RefreshTokens.Add(replacement);
    await _db.SaveChangesAsync(ct);

    return new TokenPair(CreateAccessToken(user), raw, 900);
}

private async Task RevokeFamilyAsync(Guid familyId, CancellationToken ct) =>
    await _db.RefreshTokens
        .Where(t => t.FamilyId == familyId && t.RevokedAt == null)
        .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTime.UtcNow), ct);
```

**Why family revocation matters:** if an attacker steals refresh token `RT1` and uses it, they get `RT2`. When the legitimate user next presents `RT1`, the server sees a used token — and cannot distinguish victim from attacker. Revoking the entire family logs both out, and the real user simply re-authenticates. That's the correct, conservative outcome, and it's the design in the OAuth Security Best Current Practice.

## Client-side handling

```csharp
// A DelegatingHandler that refreshes once on 401 — with a lock to stop a
// thundering herd of parallel refreshes when several requests 401 together.
public sealed class RefreshingAuthHandler : DelegatingHandler
{
    private readonly ITokenStore _tokens;
    private static readonly SemaphoreSlim Gate = new(1, 1);

    protected override async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, CancellationToken ct)
    {
        request.Headers.Authorization =
            new AuthenticationHeaderValue("Bearer", await _tokens.GetAccessTokenAsync(ct));

        var response = await base.SendAsync(request, ct);
        if (response.StatusCode != HttpStatusCode.Unauthorized) return response;

        await Gate.WaitAsync(ct);
        try
        {
            // Another request may have refreshed while we waited.
            if (await _tokens.IsAccessTokenExpiredAsync(ct))
                await _tokens.RefreshAsync(ct);
        }
        finally { Gate.Release(); }

        response.Dispose();
        request = await CloneAsync(request);   // a sent request cannot be reused
        request.Headers.Authorization =
            new AuthenticationHeaderValue("Bearer", await _tokens.GetAccessTokenAsync(ct));
        return await base.SendAsync(request, ct);
    }
}
```

Note `CloneAsync` — you cannot resend an `HttpRequestMessage`. Forgetting that produces `InvalidOperationException: The request message was already sent`.

## Storage — where the real arguments happen

| Client | Store refresh token in | Why |
|---|---|---|
| **SPA** | `HttpOnly` `Secure` `SameSite=Strict` cookie, via a BFF | `localStorage` is readable by any XSS |
| **Mobile** | iOS Keychain / Android Keystore | OS-backed encryption |
| **Server-side web app** | Server-side token cache keyed by session | Never reaches the browser |
| **Desktop** | DPAPI / OS credential store | — |

**Never `localStorage`.** One XSS and the attacker has a 30-day credential. This is precisely why the BFF pattern is now the recommended SPA architecture.

## Practices to state

- **Rotate on every use** (one-time-use), with reuse detection and family revocation.
- **Store only a hash** of the refresh token. A database leak then yields nothing usable.
- **Bind to context** where you can — device id, or at least log IP/user-agent and alert on impossible changes.
- **Cap absolute lifetime** as well as sliding: e.g. sliding 14 days but a hard 90-day ceiling forcing full re-auth.
- **Revoke on logout, password change, role change, and account disable.** A password change that leaves refresh tokens alive is a real finding.
- **Prune expired rows** with a background job, or the table grows without bound.

@id auth-jwt-validation
@level senior
@tags jwt, validation, jwks
@source pdf:Q160
@q How do you validate a JWT's signature and claims? Where does validation happen?
@short The JwtBearer handler validates it on every request, in middleware, before your code runs: signature against the IdP's JWKS keys, then issuer, audience, lifetime and algorithm. It's stateless — no call to the IdP per request, because the signing keys are cached.
@a
## What must be validated, and why each matters

| Check | Parameter | What breaks without it |
|---|---|---|
| **Signature** | `ValidateIssuerSigningKey` + `IssuerSigningKey(s)` | Anyone can forge any token |
| **Issuer** | `ValidateIssuer` + `ValidIssuer` | A token from another IdP is accepted |
| **Audience** | `ValidateAudience` + `ValidAudience` | A token minted for a *different API* works on yours |
| **Lifetime** | `ValidateLifetime` (`exp`, `nbf`) | Expired tokens live forever |
| **Algorithm** | `ValidAlgorithms` | Algorithm-confusion attacks (`alg: none`, RS256→HS256) |

## The configuration

```csharp
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        // With an Authority, the handler fetches /.well-known/openid-configuration,
        // pulls the JWKS, and caches the signing keys — so validation is fully local
        // and key rotation is picked up automatically.
        options.Authority = builder.Configuration["Auth:Authority"];
        options.Audience = builder.Configuration["Auth:Audience"];
        options.RequireHttpsMetadata = true;      // never false outside local dev

        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuerSigningKey = true,
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
            RequireExpirationTime = true,
            RequireSignedTokens = true,

            // Pin the algorithm. This is the fix for algorithm-confusion attacks.
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256],

            // Default ClockSkew is 5 minutes — a "15-minute" token really lives 20.
            ClockSkew = TimeSpan.FromSeconds(30),

            NameClaimType = "name",
            RoleClaimType = "roles",
        };

        options.Events = new JwtBearerEvents
        {
            OnAuthenticationFailed = ctx =>
            {
                // Tell the client *why*, so a SPA knows to refresh rather than re-login.
                if (ctx.Exception is SecurityTokenExpiredException)
                    ctx.Response.Headers["x-token-expired"] = "true";

                _logger.LogWarning(ctx.Exception, "JWT validation failed");
                return Task.CompletedTask;
            },

            // SignalR/WebSockets can't set headers — read the token from the query string.
            OnMessageReceived = ctx =>
            {
                var token = ctx.Request.Query["access_token"];
                var path = ctx.HttpContext.Request.Path;
                if (!string.IsNullOrEmpty(token) && path.StartsWithSegments("/hubs"))
                    ctx.Token = token;
                return Task.CompletedTask;
            },
        };
    });
```

## Where validation happens

**In `UseAuthentication()` middleware, on every request, before your endpoint executes.** The sequence:

1. Handler extracts the token from `Authorization: Bearer …`.
2. Reads the `kid` (key id) from the JWT header.
3. Looks up the matching public key in the **cached JWKS**.
4. Verifies the signature, then the registered claims.
5. On success, builds a `ClaimsPrincipal` and assigns `HttpContext.User`. On failure, leaves the user unauthenticated → `[Authorize]` produces **401**.

**This is entirely local — no network call to the IdP per request.** That's the point of a signed JWT and the reason it scales. The metadata/JWKS document is fetched on startup and refreshed periodically (`AutomaticRefreshInterval`, default 12 hours; `RefreshInterval` sets the floor for on-demand refresh when an unknown `kid` appears).

## Symmetric vs asymmetric signing

```csharp
// Symmetric (HS256) — the same secret signs and validates.
// Fine when one app both issues and validates. Every validator can also FORGE.
IssuerSigningKey = new SymmetricSecurityKey(
    Encoding.UTF8.GetBytes(builder.Configuration["Jwt:Secret"]!)),  // ≥ 256 bits

// Asymmetric (RS256/ES256) — IdP signs with a private key, APIs validate with the public key.
// Correct for any multi-service architecture: a compromised API can't mint tokens.
```

Use **RS256** with an external IdP; reserve HS256 for a single self-contained service, and keep the secret in Key Vault.

## Validating manually (when you need to)

```csharp
var handler = new JsonWebTokenHandler();
var result = await handler.ValidateTokenAsync(token, new TokenValidationParameters { /* … */ });

if (!result.IsValid)
{
    _logger.LogWarning(result.Exception, "Token rejected");
    return null;
}
var principal = new ClaimsPrincipal(result.ClaimsIdentity);
```

`JsonWebTokenHandler` is the modern, faster replacement for `JwtSecurityTokenHandler` in Microsoft.IdentityModel 7+/8+.

## The mistakes that actually appear in code reviews

- **`ValidateAudience = false`.** Usually added to "make it work". It means any token from that issuer — including one for a completely different API — is accepted.
- **`RequireHttpsMetadata = false`** left in production config. Metadata over HTTP is MITM-able, and MITM of the JWKS means forged tokens.
- **Default `ClockSkew`.** Five minutes is a lot when your access token is deliberately short-lived.
- **No `ValidAlgorithms`.** The classic attack: take an RS256 token, change `alg` to `HS256`, and sign with the *public key* as the HMAC secret. Libraries that trust the header's `alg` accept it. .NET's defaults are safe here, but pinning is defence in depth.
- **Claim-name surprises.** ASP.NET Core maps some JWT claims to long WS-Fed URIs (`sub` → `ClaimTypes.NameIdentifier`). If `User.FindFirst("sub")` returns null, that's why. Disable with:

```csharp
JsonWebTokenHandler.DefaultInboundClaimTypeMap.Clear();
// or per-handler: options.MapInboundClaims = false;
```

- **Forgetting `UseAuthentication` entirely**, or putting it after `UseAuthorization`. Every request then looks anonymous.

@id auth-refresh-risks
@level senior
@tags refresh-tokens, security, revocation
@source pdf:Q161, pdf:Q162
@q What are the security risks associated with refresh tokens, and how do you invalidate them?
@short The risk is a long-lived, replayable, high-value credential. Mitigate with one-time-use rotation, reuse detection that revokes the token family, hashed storage, and absolute lifetime caps. Invalidate by revoking server-side records on logout, password change, or role change.
@a
## The risks

**1. Long-lived, high-value credential.** A 30-day refresh token is worth far more to an attacker than a 15-minute access token. It's the crown jewel of your auth system.

**2. Replay.** Without one-time-use, a captured token can be redeemed repeatedly and indefinitely.

**3. Insecure storage.** `localStorage` in a SPA means any XSS yields a 30-day credential. This is the single most common real-world failure.

**4. Token theft is invisible.** Unlike a password change, a stolen refresh token produces no user-visible signal. Without reuse detection you may never know.

**5. Stale authorization.** Roles and permissions are baked into access tokens. If a user is demoted but their refresh token keeps minting tokens with the old claims, they retain privileges they've lost — until you re-check on refresh.

**6. Unbounded sliding sessions.** "Sliding 30 days" with no absolute cap means an active session never requires re-authentication. Ever.

**7. Family growth / DoS.** Every rotation writes a row. Without pruning, the table grows without bound.

## Mitigations

```csharp
public sealed class RefreshTokenOptions
{
    public TimeSpan SlidingLifetime { get; init; } = TimeSpan.FromDays(14);
    public TimeSpan AbsoluteLifetime { get; init; } = TimeSpan.FromDays(90); // hard ceiling
    public bool RotateOnUse { get; init; } = true;
    public bool RevokeFamilyOnReuse { get; init; } = true;
}
```

- **One-time use + rotation.** Every refresh returns a new refresh token and burns the old one.
- **Reuse detection → revoke the whole family.** A replayed token means either an attacker or the victim; you can't tell, so revoke everything in the chain and force re-authentication.
- **Store a hash, never the raw token.** A leaked database then yields nothing redeemable — same reasoning as password hashing.
- **Absolute lifetime cap** alongside the sliding window.
- **Bind to context.** Device id where available; otherwise record IP and user-agent and alert on implausible jumps. (Don't *hard-block* on IP — mobile users change networks constantly.)
- **Re-validate the user on every refresh** — locked out, disabled, password changed, roles changed. This is where stale authorization gets fixed.
- **Never in `localStorage`.** `HttpOnly` cookie via a BFF for SPAs; Keychain/Keystore on mobile.
- **Rate-limit the refresh endpoint** — it's a brute-force target.

## Invalidation — the full matrix

```csharp
public sealed class TokenRevocationService
{
    // Logout: kill just this session's chain, leave other devices signed in.
    public Task RevokeFamilyAsync(Guid familyId, CancellationToken ct) =>
        _db.RefreshTokens
           .Where(t => t.FamilyId == familyId && t.RevokedAt == null)
           .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTime.UtcNow), ct);

    // Password change, "sign out everywhere", account compromise, role change.
    public Task RevokeAllForUserAsync(Guid userId, CancellationToken ct) =>
        _db.RefreshTokens
           .Where(t => t.UserId == userId && t.RevokedAt == null)
           .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTime.UtcNow), ct);
}
```

| Event | Action |
|---|---|
| **Logout (this device)** | Revoke the family |
| **Logout everywhere** | Revoke all families for the user |
| **Password change / reset** | Revoke all — non-negotiable |
| **Role or permission change** | Revoke all, so new claims take effect immediately |
| **Account disabled / offboarded** | Revoke all |
| **Reuse detected** | Revoke the family, log a security event, consider alerting the user |
| **Suspicious activity** | Revoke all + force MFA on next sign-in |

## The access-token gap — be honest about it

Revoking a refresh token stops *future* access tokens. **The access token already issued stays valid until it expires.** There is no way around that with stateless JWTs; you can only choose your trade-off:

**Option A — accept the window (usually right).** Keep access tokens at 5–15 minutes. A revoked user retains access for at most that long. Simple, fast, no shared state.

**Option B — a revocation denylist for urgent cases.** Check a Redis set of revoked `jti` or `sub` values per request:

```csharp
options.Events.OnTokenValidated = async ctx =>
{
    var jti = ctx.Principal?.FindFirst("jti")?.Value;
    var sub = ctx.Principal?.FindFirst("sub")?.Value;

    // TTL on these keys = max access token lifetime, so the set stays tiny.
    if (jti is not null && await _cache.KeyExistsAsync($"revoked:jti:{jti}"))
        ctx.Fail("Token has been revoked.");
    else if (sub is not null && await _cache.KeyExistsAsync($"revoked:sub:{sub}"))
        ctx.Fail("All sessions for this user have been revoked.");
};
```

Note the cost you're accepting: **a Redis round trip per request, and a hard dependency on Redis for authentication**. If Redis is down, do you fail open (insecure) or closed (outage)? That question is the reason most teams choose Option A.

**Option C — ASP.NET Core Identity's security stamp.** A `SecurityStamp` claim in the token is compared against the user's current stamp; any credential change bumps the stamp and invalidates outstanding tokens. Costs a user lookup per validation, but it's a well-trodden middle ground.

> The senior answer: "I default to short access tokens plus rotating refresh tokens with reuse detection, and I accept a sub-15-minute revocation window. I'd only add a per-request denylist for genuinely high-stakes operations — and I'd scope the check to those endpoints rather than paying for it globally."

@id auth-policy-based
@level senior
@tags authorization, policies, claims, requirements
@source pdf:Q149, pdf:Q150, pdf:Q151
@q How do you implement policy-based and claim-based authorization, including custom requirements and handlers?
@short Define named policies at startup with AddAuthorizationBuilder, express non-trivial rules as an IAuthorizationRequirement plus an AuthorizationHandler, and apply them with [Authorize(Policy = "…")] or RequireAuthorization("…"). Use resource-based handlers via IAuthorizationService for per-entity checks.
@a
## Why policies rather than roles

`[Authorize(Roles = "Admin,Manager,Supervisor")]` scatters business rules across attributes. Adding a role means editing every endpoint. Policies name the *requirement*, not the role:

```csharp
[Authorize(Policy = "CanApproveExpenses")]   // the rule lives in one place
```

## Declarative policies

```csharp
builder.Services.AddAuthorizationBuilder()
    // Claim-based
    .AddPolicy("orders:write", p => p.RequireClaim("scope", "orders.write"))

    // Multiple acceptable values (OR within one claim type)
    .AddPolicy("Finance", p => p.RequireClaim("department", "Finance", "Accounting", "Treasury"))

    // Roles, still available and still just claims underneath
    .AddPolicy("Admin", p => p.RequireRole("Admin", "SuperAdmin"))

    // Combined requirements are ANDed
    .AddPolicy("SeniorFinance", p => p
        .RequireAuthenticatedUser()
        .RequireClaim("department", "Finance")
        .RequireClaim("grade", "L5", "L6", "L7"))

    // Arbitrary logic via an assertion — quick, but not unit-testable in isolation
    .AddPolicy("EmployedOverAYear", p => p.RequireAssertion(ctx =>
    {
        var hired = ctx.User.FindFirst("hire_date")?.Value;
        return DateTime.TryParse(hired, out var date)
               && date < DateTime.UtcNow.AddYears(-1);
    }))

    // Custom requirement — the scalable option
    .AddPolicy("AdultsOnly", p => p.Requirements.Add(new MinimumAgeRequirement(18)))

    // Restrict to a specific authentication scheme
    .AddPolicy("ApiKeyOnly", p => p
        .AddAuthenticationSchemes("ApiKey")
        .RequireAuthenticatedUser());

// Fail closed: everything requires auth unless it explicitly opts out.
builder.Services.AddAuthorizationBuilder()
    .SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());
```

## Requirements and handlers

A **requirement** is a marker carrying parameters — it holds data, not logic:

```csharp
public sealed class MinimumAgeRequirement : IAuthorizationRequirement
{
    public int MinimumAge { get; }
    public MinimumAgeRequirement(int minimumAge) => MinimumAge = minimumAge;
}
```

A **handler** contains the logic and can inject services:

```csharp
public sealed class MinimumAgeHandler : AuthorizationHandler<MinimumAgeRequirement>
{
    private readonly ILogger<MinimumAgeHandler> _logger;
    private readonly TimeProvider _time;

    public MinimumAgeHandler(ILogger<MinimumAgeHandler> logger, TimeProvider time)
    {
        _logger = logger;
        _time = time;
    }

    protected override Task HandleRequirementAsync(
        AuthorizationHandlerContext context, MinimumAgeRequirement requirement)
    {
        var dobClaim = context.User.FindFirst(c => c.Type == ClaimTypes.DateOfBirth);
        if (dobClaim is null || !DateTime.TryParse(dobClaim.Value, out var dob))
            return Task.CompletedTask;   // neither Succeed nor Fail → requirement unmet

        var age = _time.GetUtcNow().Year - dob.Year;
        if (dob.Date > _time.GetUtcNow().AddYears(-age).Date) age--;

        if (age >= requirement.MinimumAge)
            context.Succeed(requirement);
        else
            _logger.LogInformation("Age requirement not met: {Age} < {Required}", age, requirement.MinimumAge);

        return Task.CompletedTask;
    }
}

builder.Services.AddSingleton<IAuthorizationHandler, MinimumAgeHandler>();
```

**The three outcomes — this is a favourite follow-up:**

| Call | Effect |
|---|---|
| `context.Succeed(requirement)` | This requirement is satisfied |
| `context.Fail()` | **Global veto** — the policy fails even if another handler succeeded |
| *(neither)* | Requirement unmet, but another handler for the same requirement may still succeed |

**Multiple handlers for one requirement are ORed.** Register both `ManagerCanApproveHandler` and `OwnerCanApproveHandler` for `ApproveRequirement` and either succeeding is enough. That's the clean way to express "a manager *or* the document owner". Use `Fail()` sparingly — it overrides everything, which is right for a hard rule like "suspended accounts can never act", and wrong as a default.

## Resource-based authorization — the important one

Endpoint policies can't see the entity. For "can this user edit *this* document", use the two-generic handler:

```csharp
public sealed class DocumentOwnerHandler
    : AuthorizationHandler<OperationAuthorizationRequirement, Document>
{
    protected override Task HandleRequirementAsync(
        AuthorizationHandlerContext context,
        OperationAuthorizationRequirement requirement,
        Document resource)
    {
        var userId = context.User.FindFirst(ClaimTypes.NameIdentifier)?.Value;

        var allowed = requirement.Name switch
        {
            "Read"   => resource.OwnerId == userId
                        || resource.SharedWith.Contains(userId!)
                        || context.User.IsInRole("Auditor"),
            "Update" => resource.OwnerId == userId && !resource.IsLocked,
            "Delete" => resource.OwnerId == userId && resource.Status == DocumentStatus.Draft,
            _        => false,
        };

        if (allowed) context.Succeed(requirement);
        return Task.CompletedTask;
    }
}
```

```csharp
[HttpPut("{id:guid}")]
public async Task<IActionResult> Update(Guid id, UpdateDocumentRequest request, CancellationToken ct)
{
    var document = await _documents.FindAsync(id, ct);
    if (document is null) return NotFound();

    // The resource is loaded, so the handler can reason about it.
    var result = await _authorization.AuthorizeAsync(
        User, document, new OperationAuthorizationRequirement { Name = "Update" });

    if (!result.Succeeded)
        return User.Identity?.IsAuthenticated == true ? Forbid() : Challenge();

    await _documents.UpdateAsync(document, request, ct);
    return NoContent();
}
```

## Dynamic, data-driven policies

When permissions live in a database and can't be enumerated at startup, replace the policy provider:

```csharp
public sealed class PermissionPolicyProvider : IAuthorizationPolicyProvider
{
    private readonly DefaultAuthorizationPolicyProvider _fallback;

    public PermissionPolicyProvider(IOptions<AuthorizationOptions> options)
        => _fallback = new DefaultAuthorizationPolicyProvider(options);

    public Task<AuthorizationPolicy?> GetPolicyAsync(string policyName)
    {
        // [Authorize(Policy = "Permission:invoices.approve")] — built on demand.
        if (policyName.StartsWith("Permission:", StringComparison.OrdinalIgnoreCase))
        {
            var permission = policyName["Permission:".Length..];
            return Task.FromResult<AuthorizationPolicy?>(new AuthorizationPolicyBuilder()
                .AddRequirements(new PermissionRequirement(permission))
                .Build());
        }
        return _fallback.GetPolicyAsync(policyName);
    }

    public Task<AuthorizationPolicy> GetDefaultPolicyAsync() => _fallback.GetDefaultPolicyAsync();
    public Task<AuthorizationPolicy?> GetFallbackPolicyAsync() => _fallback.GetFallbackPolicyAsync();
}

builder.Services.AddSingleton<IAuthorizationPolicyProvider, PermissionPolicyProvider>();
```

This is the pattern behind fine-grained permission systems — hundreds of permissions without hundreds of `AddPolicy` calls.

## What to say

> "I use roles as coarse buckets and policies for actual rules, because a policy names the business requirement rather than the role that happens to satisfy it today. Anything involving a specific entity goes through `IAuthorizationService` with a resource-based handler — endpoint attributes structurally cannot answer 'is this *your* order', and that gap is where IDOR bugs come from."

@id auth-claims-transformation
@level senior
@tags claims, authorization, extensibility
@source pdf:Q152
@q Describe a scenario where claims transformation is necessary and how to implement it.
@short Use IClaimsTransformation to enrich the principal after authentication with claims the token doesn't carry — database-held permissions, tenant id, or normalised roles from an external IdP. It runs on every request, so cache the lookup.
@a
## Why you'd need it

The token comes from an identity provider you may not control, and it rarely carries everything authorization needs.

**Scenario 1 — permissions too numerous for a token.** Entra ID issues group object IDs. Your app has 200 fine-grained permissions (`invoices.approve`, `orders.refund`). Putting all of them in a JWT would bloat it past header limits — and Entra caps the `groups` claim anyway, replacing it with a `_claim_names` overage indicator. So the token says "member of group X"; the database says what group X may do.

**Scenario 2 — normalising across IdPs.** Google sends `email`, Entra sends `preferred_username`, your legacy SAML IdP sends a WS-Fed URI. Your authorization code shouldn't care.

**Scenario 3 — multi-tenancy.** Resolve `TenantId` once per request from the user record or the host header, and make it a claim so every query filter and policy can rely on it.

**Scenario 4 — computed claims.** `subscription_tier` derived from a live billing lookup, or `is_manager` from the org hierarchy.

## Implementation

```csharp
public sealed class PermissionClaimsTransformation : IClaimsTransformation
{
    private readonly IPermissionService _permissions;
    private readonly IMemoryCache _cache;
    private readonly ILogger<PermissionClaimsTransformation> _logger;

    public PermissionClaimsTransformation(
        IPermissionService permissions, IMemoryCache cache,
        ILogger<PermissionClaimsTransformation> logger)
    {
        _permissions = permissions;
        _cache = cache;
        _logger = logger;
    }

    public async Task<ClaimsPrincipal> TransformAsync(ClaimsPrincipal principal)
    {
        // MUST be idempotent — see the warning below.
        if (principal.HasClaim(c => c.Type == "permissions_loaded"))
            return principal;

        var userId = principal.FindFirst(ClaimTypes.NameIdentifier)?.Value;
        if (userId is null) return principal;

        // Runs on EVERY request. Without caching this is a DB call per request.
        var permissions = await _cache.GetOrCreateAsync(
            $"perms:{userId}",
            async entry =>
            {
                entry.AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(5);
                return await _permissions.GetForUserAsync(userId);
            }) ?? [];

        // Clone — never mutate the original identity in place.
        var identity = new ClaimsIdentity(
            principal.Identity, principal.Claims, principal.Identity!.AuthenticationType,
            ClaimTypes.NameIdentifier, ClaimTypes.Role);

        foreach (var permission in permissions)
            identity.AddClaim(new Claim("permission", permission));

        var tenantId = await _permissions.GetTenantIdAsync(userId);
        if (tenantId is not null)
            identity.AddClaim(new Claim("tenant_id", tenantId));

        identity.AddClaim(new Claim("permissions_loaded", "true"));

        return new ClaimsPrincipal(identity);
    }
}

builder.Services.AddScoped<IClaimsTransformation, PermissionClaimsTransformation>();
```

Then authorization is plain claim checks:

```csharp
builder.Services.AddAuthorizationBuilder()
    .AddPolicy("invoices:approve", p => p.RequireClaim("permission", "invoices.approve"));
```

## The two traps — and interviewers ask about both

**1. It runs on every request, and can run more than once per request.** Anything expensive inside it multiplies by your request rate. Two consequences:

- **Cache the lookup** (as above), and accept the staleness window — a revoked permission takes up to the cache TTL to take effect. Make that TTL a conscious decision, and provide a cache-bust on permission change.
- **Make it idempotent.** The classic bug is appending claims without a guard, so a principal accumulates duplicate claims — harmless-looking until a `Select` over claims produces duplicates, or the cookie grows past its size limit on every round trip.

**2. Don't use it to add claims to a cookie-authenticated session** expecting persistence — the transformation output is per-request and isn't written back to the cookie. For cookie auth, add durable claims during sign-in (in `OnTicketReceived` / when calling `SignInAsync`) instead.

## Alternatives to weigh

| Approach | When it's better |
|---|---|
| **`IClaimsTransformation`** | Claims needed by *authorization policies* on most requests |
| **Enrich at sign-in** (`OnTokenValidated`, `OnTicketReceived`) | Cookie auth, or claims that should persist in the ticket. Runs once per sign-in, not per request |
| **A scoped `ICurrentUser` service** | Data the app needs but policies don't. Cheaper and clearer than stuffing everything into claims |
| **Ask the IdP to add the claim** | Entra ID custom claims / optional claims / claims mapping policy. Best when the IdP owns the data |

A good closing point: *"if the data isn't needed by an authorization policy, I'd put it in a scoped `ICurrentUser` service rather than a claim — claims transformation runs on every request and the principal isn't a general-purpose cache."*

@id auth-jwt-implementation
@level mid
@tags jwt, implementation, tokens
@source docx
@q How have you implemented authentication and authorization using JWT? Where and how is the token validated?
@short Issue a signed JWT at login containing sub, roles/scopes and exp; the client sends it as a Bearer header; the JwtBearer middleware validates signature, issuer, audience and lifetime locally on every request before the endpoint runs, then policies authorize the resulting ClaimsPrincipal.
@a
This is the "walk me through it" question. Structure the answer as **issue → transmit → validate → authorize**.

## 1. Issuing the token

```csharp
public sealed class TokenService : ITokenService
{
    private readonly JwtOptions _options;
    private readonly SigningCredentials _credentials;

    public TokenService(IOptions<JwtOptions> options)
    {
        _options = options.Value;
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_options.Secret));
        _credentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);
    }

    public string CreateAccessToken(User user, IEnumerable<string> permissions)
    {
        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
            new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString()), // unique id, enables denylisting
            new(JwtRegisteredClaimNames.Email, user.Email),
            new("tenant_id", user.TenantId.ToString()),
        };

        claims.AddRange(user.Roles.Select(r => new Claim(ClaimTypes.Role, r)));
        claims.AddRange(permissions.Select(p => new Claim("permission", p)));

        var token = new JwtSecurityToken(
            issuer: _options.Issuer,
            audience: _options.Audience,
            claims: claims,
            notBefore: DateTime.UtcNow,
            expires: DateTime.UtcNow.AddMinutes(15),   // deliberately short
            signingCredentials: _credentials);

        return new JwtSecurityTokenHandler().WriteToken(token);
    }
}
```

```csharp
[HttpPost("login")]
[AllowAnonymous]
[EnableRateLimiting("login")]     // blunt credential stuffing
public async Task<ActionResult<TokenResponse>> Login(LoginRequest request, CancellationToken ct)
{
    var user = await _users.FindByEmailAsync(request.Email, ct);

    // Verify even when the user is missing, so timing doesn't reveal account existence.
    if (user is null || !_hasher.Verify(request.Password, user.PasswordHash))
        return Unauthorized(new ProblemDetails { Title = "Invalid credentials." });
        // Note: same message either way — never "no such user" vs "wrong password".

    if (user.IsLockedOut) return Forbid();

    var permissions = await _permissions.GetForUserAsync(user.Id, ct);
    var refreshToken = await _refreshTokens.IssueAsync(user.Id, HttpContext.GetClientIp(), ct);

    return Ok(new TokenResponse(
        AccessToken: _tokens.CreateAccessToken(user, permissions),
        RefreshToken: refreshToken,
        ExpiresIn: 900));
}
```

## 2. Transmitting it

```http
GET /api/orders HTTP/1.1
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI1ZjNh…
```

Always over HTTPS. Never in a query string (they land in logs, history and `Referer`) — the exception being WebSockets/SignalR, which can't set headers, handled via `OnMessageReceived`.

## 3. Validating it — *where* matters

**In `UseAuthentication()` middleware, on every request, before your controller or endpoint runs.**

```csharp
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = new SymmetricSecurityKey(
                Encoding.UTF8.GetBytes(builder.Configuration["Jwt:Secret"]!)),
            ValidateIssuer = true,
            ValidIssuer = builder.Configuration["Jwt:Issuer"],
            ValidateAudience = true,
            ValidAudience = builder.Configuration["Jwt:Audience"],
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromSeconds(30),
            ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
        };
    });

var app = builder.Build();

app.UseAuthentication();   // validates the token, sets HttpContext.User
app.UseAuthorization();    // evaluates [Authorize] / policies
```

**Emphasise that validation is local.** The signature is verified with a key the API already holds (or a cached JWKS public key from the `Authority`) — **no call to the identity provider per request**. That's the whole scalability argument for JWTs, and it's the point interviewers want to hear.

Sequence on each request:
1. Extract the bearer token from the header.
2. Verify the signature.
3. Check `iss`, `aud`, `exp`/`nbf`, and the algorithm.
4. Build a `ClaimsPrincipal` → `HttpContext.User`.
5. Failure → `User` stays unauthenticated → `[Authorize]` returns **401**.

## 4. Authorizing

```csharp
[Authorize]                                             // any valid token
[Authorize(Roles = "Admin")]                            // role claim
[Authorize(Policy = "invoices:approve")]                // named policy
public sealed class InvoicesController : ControllerBase
{
    [HttpPost("{id:guid}/approve")]
    public async Task<IActionResult> Approve(Guid id, CancellationToken ct)
    {
        var invoice = await _invoices.FindAsync(id, ct);
        if (invoice is null) return NotFound();

        // Endpoint policy said "may approve invoices"; this says "may approve THIS one".
        if (invoice.TenantId != User.GetTenantId())
            return NotFound();       // cross-tenant: behave as if it doesn't exist

        if (invoice.CreatedBy == User.GetUserId())
            return Forbid();         // separation of duties — can't approve your own

        await _invoices.ApproveAsync(invoice, User.GetUserId(), ct);
        return NoContent();
    }
}
```

## Points that make the answer senior

- **Access token 15 minutes; refresh token rotating, hashed, revocable.** State the lifetimes and why.
- **The `sub` claim maps to your user id**, and beware ASP.NET Core's inbound claim mapping renaming `sub` to `ClaimTypes.NameIdentifier`.
- **RS256 over HS256 in multi-service systems** — with HS256 every service that can validate can also forge.
- **Same error message for unknown user and wrong password**, and verify the hash either way to avoid a timing oracle.
- **Secrets from Key Vault**, not `appsettings.json`. A JWT signing secret in source control is a total compromise.
- **Revocation is the honest weak point** — say the window is bounded by the access-token lifetime, and that you'd only add a `jti` denylist if the business needed instant revocation.
- **Tenant isolation is an authorization concern**, enforced per resource, not just by a claim's presence.

@id auth-entra-id
@level senior
@tags entra-id, azure-ad, microsoft-identity-web, managed-identity
@source docx
@q What is Microsoft Entra ID, and how do you implement authentication and authorization with a .NET Core Web API?
@short Entra ID (formerly Azure AD) is Microsoft's cloud identity provider — an OIDC/OAuth 2.0 authorization server with enterprise features like conditional access and MFA. In .NET you protect an API with Microsoft.Identity.Web and authorize on scopes (delegated) or app roles (application).
@a
**Microsoft Entra ID** is the renamed Azure Active Directory: a managed identity provider offering OIDC/OAuth 2.0, SSO, MFA, conditional access, B2B guest access, group management, and managed identities for Azure resources. For a .NET team it means you don't build or operate login, MFA, password reset, or token issuance.

## Protecting an API

```csharp
// Program.cs — Microsoft.Identity.Web wraps the JwtBearer setup
builder.Services.AddMicrosoftIdentityWebApiAuthentication(builder.Configuration, "AzureAd");

builder.Services.AddAuthorizationBuilder()
    .AddPolicy("orders:read", p => p.RequireScopeOrAppPermission(
        scopes: ["Orders.Read"], appPermissions: ["Orders.Read.All"]))
    .AddPolicy("orders:admin", p => p.RequireRole("OrdersAdministrator"));
```

```json
{
  "AzureAd": {
    "Instance": "https://login.microsoftonline.com/",
    "TenantId": "<tenant-guid>",
    "ClientId": "<api-app-registration-client-id>",
    "Audience": "api://<api-client-id>"
  }
}
```

That's it — the package configures `Authority`, JWKS retrieval, issuer validation (including the v2.0 issuer format) and audience validation.

## Delegated vs application permissions — the key distinction

| | Delegated (scopes) | Application (app roles) |
|---|---|---|
| **Claim** | `scp` | `roles` |
| **Subject** | A user, via an app acting on their behalf | The app itself, no user |
| **Flow** | Authorization code + PKCE | Client credentials |
| **Consent** | User or admin | Admin only |
| **Means** | "This app may read orders *as this user*" | "This service may read *all* orders" |

```csharp
// Enforcing a delegated scope
[HttpGet]
[RequiredScope("Orders.Read")]
public async Task<ActionResult<IEnumerable<OrderDto>>> GetMine(CancellationToken ct)
    => Ok(await _orders.ForUserAsync(User.GetObjectId()!, ct));

// Enforcing an application permission (daemon callers)
[HttpGet("all")]
[Authorize(Roles = "Orders.Read.All")]
public async Task<ActionResult<IEnumerable<OrderDto>>> GetAll(CancellationToken ct)
    => Ok(await _orders.AllAsync(ct));
```

A subtle but important check — **an app permission token has no user**, so `User.GetObjectId()` is null and any "only your own records" logic silently returns everything. Guard explicitly:

```csharp
// Reject a user-less token on an endpoint whose logic assumes a user.
if (!User.HasClaim(c => c.Type == "scp"))
    return Forbid("This endpoint requires a delegated (user) token.");
```

## Calling a downstream API (on-behalf-of)

```csharp
builder.Services
    .AddMicrosoftIdentityWebApiAuthentication(builder.Configuration, "AzureAd")
    .EnableTokenAcquisitionToCallDownstreamApi(["api://inventory/Inventory.Read"])
    .AddDistributedTokenCaches();   // Redis-backed, so the cache survives scale-out

// In a service
public sealed class InventoryClient
{
    private readonly ITokenAcquisition _tokenAcquisition;
    private readonly HttpClient _http;

    public async Task<StockLevel> GetStockAsync(string sku, CancellationToken ct)
    {
        // On-Behalf-Of: exchanges the incoming user token for a downstream token,
        // preserving the user's identity across the service hop.
        var token = await _tokenAcquisition.GetAccessTokenForUserAsync(
            ["api://inventory/Inventory.Read"]);

        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await _http.GetFromJsonAsync<StockLevel>($"/stock/{sku}", ct)
               ?? throw new InvalidOperationException();
    }
}
```

Use `AddDistributedTokenCaches` rather than `AddInMemoryTokenCaches` in production — in-memory caches mean every instance re-acquires tokens, and you can hit Entra throttling.

## Managed identity — the answer for service-to-service

For an App Service or Function calling SQL, Key Vault, Storage or another API, **there should be no secret at all**:

```csharp
// No client secret, no connection string password, nothing to rotate or leak.
var credential = new DefaultAzureCredential();

builder.Services.AddSingleton(new SecretClient(new Uri(keyVaultUrl), credential));
builder.Services.AddDbContext<AppDbContext>(o =>
    o.UseSqlServer(builder.Configuration.GetConnectionString("Sql")));
// Connection string: "Server=…;Database=…;Authentication=Active Directory Default;"
```

`DefaultAzureCredential` chains credential sources — environment variables, managed identity, Azure CLI, Visual Studio — so the same code works locally with your developer login and in Azure with the managed identity. That's the detail worth mentioning: it removes the "works on my machine" gap in auth.

## Group and role claims — the overage trap

Entra can emit group membership as a `groups` claim, but **if the user is in too many groups (roughly 200 for a JWT), Entra omits it** and sends `_claim_names` / `_claim_sources` pointing at Microsoft Graph instead. Code that reads `groups` then silently sees no groups and denies access — for exactly the most privileged users, who are in the most groups.

Two fixes, and prefer the first:
1. **Use app roles** rather than groups. Roles are defined per app registration, stay small, and are the intended mechanism for authorization.
2. If you need groups, handle overage by calling Graph, and cache it.

## Points that show experience

- **`ClientId` vs `Audience`:** the API's audience is typically `api://<client-id>`. A mismatch is the most common cause of a 401 with a token that "looks fine".
- **v1.0 vs v2.0 endpoints** issue different issuer values and claim shapes (`ver` claim). Mixing them breaks issuer validation.
- **Conditional access and MFA are the IdP's job** — a real argument for Entra over rolling your own. Check the `amr` claim for step-up on sensitive operations.
- **Multi-tenant apps** need `ValidateIssuer` handled per-tenant via `IssuerValidator`, not a single `ValidIssuer`.
- **B2C / External ID** is the separate product for customer-facing identity with custom sign-up flows; Entra ID proper is for workforce identity. Knowing which to reach for is a design question.

@id auth-cors
@level mid
@tags cors, preflight, browser-security
@source pdf:Q158, pdf:Q159
@q What is CORS, how do preflight requests work, and what are the risks of a permissive policy?
@short CORS is a browser mechanism that relaxes the same-origin policy via server response headers. Non-simple requests trigger a preflight OPTIONS that the server must answer with the allowed origin, methods and headers. A wildcard origin with credentials is the dangerous misconfiguration.
@a
Browsers enforce the **same-origin policy**: JavaScript on `https://app.example.com` may not read a response from `https://api.example.com` (different origin = scheme + host + port). **CORS** is how a server opts in to being read cross-origin.

Two things to be clear about, because interviewers probe them:
1. **CORS is enforced by the browser, not the server.** curl, Postman and server-to-server calls ignore it entirely.
2. **CORS is not a security control for your API.** It protects *users* from malicious sites reading their data — it does not stop anyone calling your API. Authentication and authorization do that.

## Simple vs preflighted requests

A request is **simple** (no preflight) only if all of these hold:
- Method is `GET`, `HEAD` or `POST`
- Headers are limited to CORS-safelisted ones (`Accept`, `Accept-Language`, `Content-Language`, `Content-Type`)
- `Content-Type` is `application/x-www-form-urlencoded`, `multipart/form-data`, or `text/plain`

**`Content-Type: application/json` fails that last condition** — which is why virtually every real API call is preflighted.

## The preflight exchange

```http
OPTIONS /api/orders HTTP/1.1
Origin: https://app.example.com
Access-Control-Request-Method: POST
Access-Control-Request-Headers: content-type, authorization
```

```http
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Methods: GET, POST, PUT, DELETE
Access-Control-Allow-Headers: Content-Type, Authorization
Access-Control-Allow-Credentials: true
Access-Control-Max-Age: 3600
Vary: Origin
```

Only then does the browser send the real `POST`. `Access-Control-Max-Age` caches the preflight result so you don't pay a round trip per request — worth setting, since a missing `Max-Age` doubles the request count for a chatty SPA.

## Configuration in ASP.NET Core

```csharp
builder.Services.AddCors(options =>
{
    options.AddPolicy("spa", policy => policy
        .WithOrigins(
            "https://app.example.com",
            "https://staging.example.com")   // explicit list, from configuration
        .WithMethods("GET", "POST", "PUT", "DELETE")
        .WithHeaders("Content-Type", "Authorization", "X-Correlation-Id")
        .WithExposedHeaders("X-Pagination", "X-Correlation-Id")  // else JS can't read them
        .AllowCredentials()
        .SetPreflightMaxAge(TimeSpan.FromHours(1)));
});

var app = builder.Build();

// Order matters: after UseRouting, before UseAuthentication/UseAuthorization.
app.UseRouting();
app.UseCors("spa");
app.UseAuthentication();
app.UseAuthorization();
```

**`WithExposedHeaders` is easy to miss** — by default JavaScript can only read a safelisted set of response headers. Your pagination or correlation header is invisible to the client until you expose it.

## The risks of permissiveness

**1. `AllowAnyOrigin()` + `AllowCredentials()` — the critical one.**

```csharp
// ❌ ASP.NET Core throws at runtime, correctly:
policy.AllowAnyOrigin().AllowCredentials();
```

The spec forbids `Access-Control-Allow-Origin: *` together with credentials, because it would let **any website** make authenticated requests with the victim's cookies and read the responses. That's a full account-takeover primitive.

**2. Reflecting the `Origin` header — the same bug in disguise.**

```csharp
// ❌ This is AllowAnyOrigin with extra steps, and it DOES pass the credentials check.
policy.SetIsOriginAllowed(_ => true).AllowCredentials();
```

This is a genuinely common finding in security reviews. It looks like a policy; it allows everything.

**3. Sloppy origin matching.**

```csharp
// ❌ "https://app.example.com.evil.com" passes a naive EndsWith/Contains check
policy.SetIsOriginAllowed(origin => origin.Contains("example.com"));

// ✅ Exact matching against a configured allow-list
policy.WithOrigins(builder.Configuration.GetSection("Cors:Origins").Get<string[]>()!);
```

**4. Forgetting `Vary: Origin`.** With multiple allowed origins, a shared cache can serve origin A's `Access-Control-Allow-Origin` to origin B. ASP.NET Core adds `Vary: Origin` for you when the policy is origin-dependent — but if you set the header manually in middleware, you own this.

**5. `AllowAnyHeader().AllowAnyMethod()` without credentials** is much less dangerous but still widens what a hostile page can probe. Prefer explicit lists.

## The clarification worth volunteering

> "A permissive CORS policy doesn't let attackers *call* my API — they could always do that from a server. What it changes is whether a malicious *web page* can make the victim's browser send its cookies and then read the response. So CORS misconfiguration is a user-facing vulnerability, and the fix is an explicit origin allow-list plus `SameSite` cookies — not tightening CORS as a substitute for authorization."

Also worth noting: for a same-origin SPA served by the same host as the API (or via a reverse proxy path like `/api`), you don't need CORS at all. Removing the cross-origin setup is often the better answer than configuring it.

@id auth-identity-config
@level mid
@tags aspnet-identity, 2fa, lockout, passwords
@source pdf:Q153, pdf:Q154, pdf:Q155, pdf:Q156
@q How do you configure password rules, two-factor authentication, and lockout in ASP.NET Core Identity? How do you combine Identity with JWT?
@short Configure all three through IdentityOptions at registration. 2FA uses the built-in authenticator-app (TOTP) support via GenerateTwoFactorTokenAsync/VerifyTwoFactorTokenAsync. For APIs, use Identity as the user store and issue your own JWTs rather than using cookie sign-in.
@a
## Configuration

```csharp
builder.Services
    .AddIdentity<ApplicationUser, IdentityRole>(options =>
    {
        // ---- Password policy ----
        options.Password.RequiredLength = 12;          // length beats complexity
        options.Password.RequiredUniqueChars = 4;
        options.Password.RequireDigit = true;
        options.Password.RequireLowercase = true;
        options.Password.RequireUppercase = true;
        options.Password.RequireNonAlphanumeric = false; // see the NIST note below

        // ---- Lockout ----
        options.Lockout.MaxFailedAccessAttempts = 5;
        options.Lockout.DefaultLockoutTimeSpan = TimeSpan.FromMinutes(15);
        options.Lockout.AllowedForNewUsers = true;

        // ---- User ----
        options.User.RequireUniqueEmail = true;
        options.SignIn.RequireConfirmedEmail = true;
        options.SignIn.RequireConfirmedAccount = true;

        // ---- Tokens ----
        options.Tokens.AuthenticatorTokenProvider = TokenOptions.DefaultAuthenticatorProvider;
    })
    .AddEntityFrameworkStores<AppDbContext>()
    .AddDefaultTokenProviders();      // required for 2FA, email confirmation, password reset
```

A point worth making: **NIST SP 800-63B now recommends length and breach-checking over composition rules**. Forcing `!@#` mostly produces `Password1!`. A 12+ character minimum plus a check against known-breached passwords (`HaveIBeenPwned` k-anonymity API) is stronger than more character classes. Implement it as a custom validator:

```csharp
public sealed class BreachedPasswordValidator<TUser> : IPasswordValidator<TUser> where TUser : class
{
    private readonly IPwnedPasswordClient _pwned;

    public async Task<IdentityResult> ValidateAsync(
        UserManager<TUser> manager, TUser user, string? password)
    {
        if (password is not null && await _pwned.IsBreachedAsync(password))
            return IdentityResult.Failed(new IdentityError
            {
                Code = "BreachedPassword",
                Description = "This password has appeared in a known data breach. Choose another.",
            });

        return IdentityResult.Success;
    }
}

builder.Services.AddScoped<IPasswordValidator<ApplicationUser>,
                           BreachedPasswordValidator<ApplicationUser>>();
```

## Lockout — how it actually engages

Lockout only increments when you let it:

```csharp
// lockoutOnFailure: true is REQUIRED — the default is false, and forgetting it
// silently disables lockout entirely. A very common bug.
var result = await _signInManager.PasswordSignInAsync(
    email, password, isPersistent: false, lockoutOnFailure: true);

if (result.IsLockedOut)
    return StatusCode(StatusCodes.Status423Locked, new ProblemDetails
    {
        Title = "Account temporarily locked",
        Detail = "Too many failed attempts. Try again in 15 minutes.",
    });

if (result.RequiresTwoFactor) return Ok(new { requiresTwoFactor = true });
if (!result.Succeeded) return Unauthorized();
```

If you don't use `SignInManager` (typical for a JWT API), drive it yourself:

```csharp
if (await _userManager.IsLockedOutAsync(user))
    return StatusCode(423);

if (!await _userManager.CheckPasswordAsync(user, request.Password))
{
    await _userManager.AccessFailedAsync(user);   // increments, locks out at the threshold
    return Unauthorized();
}

await _userManager.ResetAccessFailedCountAsync(user);
```

**Lockout is a DoS vector** worth naming: an attacker who knows a victim's email can lock them out repeatedly. Mitigations are IP-based rate limiting *plus* lockout, a short lockout window with exponential backoff, and CAPTCHA after N failures rather than a hard lock.

## Two-factor authentication (TOTP)

```csharp
// 1. Enrolment — produce the shared secret and the QR payload
[HttpPost("2fa/enable")]
public async Task<ActionResult<TwoFactorSetup>> Enable(CancellationToken ct)
{
    var user = await _userManager.GetUserAsync(User);

    var key = await _userManager.GetAuthenticatorKeyAsync(user!);
    if (string.IsNullOrEmpty(key))
    {
        await _userManager.ResetAuthenticatorKeyAsync(user!);
        key = await _userManager.GetAuthenticatorKeyAsync(user!);
    }

    // otpauth URI — this is what the QR code encodes for Authenticator/Authy
    var uri = $"otpauth://totp/{Uri.EscapeDataString("MyApp")}:{Uri.EscapeDataString(user!.Email!)}"
            + $"?secret={key}&issuer={Uri.EscapeDataString("MyApp")}&digits=6";

    return Ok(new TwoFactorSetup(SharedKey: FormatKey(key!), QrCodeUri: uri));
}

// 2. Verify the first code before turning 2FA on — proves the user's app is synced
[HttpPost("2fa/verify")]
public async Task<IActionResult> Verify(VerifyTwoFactorRequest request, CancellationToken ct)
{
    var user = await _userManager.GetUserAsync(User);

    var valid = await _userManager.VerifyTwoFactorTokenAsync(
        user!, _userManager.Options.Tokens.AuthenticatorTokenProvider, request.Code);

    if (!valid) return BadRequest(new ProblemDetails { Title = "Invalid verification code." });

    await _userManager.SetTwoFactorEnabledAsync(user!, true);

    // Recovery codes matter — without them, a lost phone means a lost account.
    var recoveryCodes = await _userManager.GenerateNewTwoFactorRecoveryCodesAsync(user!, 10);
    return Ok(new { recoveryCodes });   // shown ONCE
}
```

At sign-in, TOTP is a second step: authenticate the password, then require the code before issuing real tokens. Don't hand out an access token after step one.

## Identity + JWT — the combination question

Identity's default sign-in is **cookie-based**. For an API you want Identity as the **user store and password/2FA machinery**, but your own JWT issuance:

```csharp
// Use AddIdentityCore — it omits the cookie-based SignInManager plumbing you don't want.
builder.Services
    .AddIdentityCore<ApplicationUser>(options => { /* … */ })
    .AddRoles<IdentityRole>()
    .AddEntityFrameworkStores<AppDbContext>()
    .AddSignInManager()
    .AddDefaultTokenProviders();

builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options => { /* validation parameters */ });
```

```csharp
[HttpPost("login")]
public async Task<ActionResult<TokenResponse>> Login(LoginRequest request, CancellationToken ct)
{
    var user = await _userManager.FindByEmailAsync(request.Email);
    if (user is null) return Unauthorized();
    if (await _userManager.IsLockedOutAsync(user)) return StatusCode(423);

    if (!await _userManager.CheckPasswordAsync(user, request.Password))
    {
        await _userManager.AccessFailedAsync(user);
        return Unauthorized();
    }

    if (await _userManager.GetTwoFactorEnabledAsync(user))
        return Ok(new { requiresTwoFactor = true, ticket = _tokens.CreateTwoFactorTicket(user) });

    await _userManager.ResetAccessFailedCountAsync(user);

    var roles = await _userManager.GetRolesAsync(user);
    // Include the security stamp so credential changes can invalidate live tokens.
    var stamp = await _userManager.GetSecurityStampAsync(user);

    return Ok(new TokenResponse(
        _tokens.CreateAccessToken(user, roles, stamp),
        await _refreshTokens.IssueAsync(user.Id, ct),
        900));
}
```

.NET 8 also added `MapIdentityApi<TUser>()`, which scaffolds register/login/refresh/2FA endpoints with bearer tokens for you. It's genuinely useful for prototypes; for production I'd usually still hand-roll the token endpoints, because you'll want custom claims, your own refresh-token rotation, and control over error shapes.

**On custom user stores** (the NoSQL question): implement `IUserStore<TUser>` plus the optional interfaces you need — `IUserPasswordStore`, `IUserEmailStore`, `IUserRoleStore`, `IUserTwoFactorStore`, `IUserSecurityStampStore`. `UserManager` only calls what you implement, so you can start minimal and add capability as needed.

@id auth-api-keys
@level mid
@tags api-keys, machine-to-machine, security
@source docx
@q How do you secure a Web API using API keys, and when would you choose keys over JWT or OAuth?
@short API keys identify a calling application with a single long-lived secret — simple, good for server-to-server and partner integrations. They carry no claims, no expiry and no user context, so prefer OAuth client credentials or managed identity when you control both ends.
@a
## Implementing API key authentication properly

The right way is a real authentication handler, so `[Authorize]`, policies and `HttpContext.User` all work normally:

```csharp
public sealed class ApiKeyAuthenticationOptions : AuthenticationSchemeOptions
{
    public const string Scheme = "ApiKey";
    public string HeaderName { get; set; } = "X-Api-Key";
}

public sealed class ApiKeyAuthenticationHandler
    : AuthenticationHandler<ApiKeyAuthenticationOptions>
{
    private readonly IApiKeyStore _keys;

    public ApiKeyAuthenticationHandler(
        IOptionsMonitor<ApiKeyAuthenticationOptions> options,
        ILoggerFactory logger, UrlEncoder encoder, IApiKeyStore keys)
        : base(options, logger, encoder) => _keys = keys;

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!Request.Headers.TryGetValue(Options.HeaderName, out var values))
            return AuthenticateResult.NoResult();   // not "fail" — let another scheme try

        var presented = values.ToString();
        if (string.IsNullOrWhiteSpace(presented))
            return AuthenticateResult.Fail("Empty API key.");

        // Look up by HASH — keys are stored hashed, exactly like passwords.
        var record = await _keys.FindByHashAsync(Hash(presented));

        if (record is null || record.RevokedAt is not null)
            return AuthenticateResult.Fail("Invalid API key.");

        if (record.ExpiresAt < DateTimeOffset.UtcNow)
            return AuthenticateResult.Fail("Expired API key.");

        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, record.ClientId),
            new(ClaimTypes.Name, record.ClientName),
            new("client_type", "service"),
        };
        claims.AddRange(record.Scopes.Select(s => new Claim("scope", s)));

        var identity = new ClaimsIdentity(claims, Scheme.Name);
        var ticket = new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name);

        _ = _keys.RecordUsageAsync(record.Id, Context.GetClientIp());  // fire and forget

        return AuthenticateResult.Success(ticket);
    }

    private static string Hash(string key)
        => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)));
}
```

```csharp
builder.Services
    .AddAuthentication()
    .AddScheme<ApiKeyAuthenticationOptions, ApiKeyAuthenticationHandler>(
        ApiKeyAuthenticationOptions.Scheme, _ => { })
    .AddJwtBearer();   // both schemes coexist

// Accept either scheme, per endpoint.
builder.Services.AddAuthorizationBuilder()
    .AddPolicy("PartnerOrUser", p => p
        .AddAuthenticationSchemes(ApiKeyAuthenticationOptions.Scheme, JwtBearerDefaults.AuthenticationScheme)
        .RequireAuthenticatedUser());
```

## Non-negotiable practices

- **Hash keys at rest.** A leaked database of plaintext keys is a breach; hashed keys are useless to an attacker. Show the key **once** at creation and never again.
- **Prefix keys for detectability** — `myapp_live_8f3a…`, `myapp_test_…`. GitHub's secret scanning can then find leaked keys, and you can tell live from test at a glance.
- **Generate with a CSPRNG**, ≥256 bits: `RandomNumberGenerator.GetBytes(32)`. Never `Guid.NewGuid()` — GUIDs are not cryptographically random and are only 122 bits.
- **Scope every key.** A key should carry the minimum permissions its integration needs, not blanket access.
- **Support rotation without downtime** — allow two active keys per client so a partner can roll one, deploy, then revoke the old.
- **Set an expiry.** A key with no expiry is a permanent credential; 90–365 days with a renewal path is far better.
- **Never in a query string.** `?api_key=…` lands in access logs, browser history and `Referer` headers. Header only.
- **Rate limit per key**, and log usage per key so you can detect abuse and identify the owner of anomalous traffic.
- **Compare in constant time** if you compare raw values anywhere (`CryptographicOperations.FixedTimeEquals`). Hash lookups sidestep this.

## API keys vs the alternatives

| | API key | OAuth client credentials | Managed identity |
|---|---|---|---|
| **Identifies** | An app | An app | An Azure resource |
| **Expiry** | Whatever you set (often never) | Short-lived tokens | Short-lived, platform-rotated |
| **Carries claims/scopes** | Only what you store server-side | ✅ in the token | ✅ in the token |
| **Revocation** | Immediate (server-side lookup) | Token lives until `exp` | — |
| **Secret to manage** | ✅ the key itself | ✅ client secret or cert | ❌ **none** |
| **Validation cost** | A store lookup per request | Local signature check | Local signature check |
| **Complexity** | Low | Medium | Low |

## When I'd choose each

**API keys** — third-party/partner integrations where simplicity drives adoption (webhook senders, low-trust read-only feeds, internal tooling and scripts). The pragmatic argument is real: a partner can integrate with `curl -H "X-Api-Key: …"` in five minutes, and no OAuth library.

**OAuth client credentials** — service-to-service where you want short-lived tokens, scopes in the token, and no per-request database lookup. The right default when both ends are yours and you already run an IdP.

**Managed identity** — anything Azure-to-Azure. **There is no secret to leak, rotate or commit**, which eliminates an entire class of incident. If the caller and callee are both in Azure, this should be the default and the other two need justification.

## What to say about the weaknesses

> "An API key is a bearer secret with no expiry and no claims — it's effectively a password for an application. That means the security depends entirely on my key management: hashing at rest, scoping, rotation, expiry and per-key rate limiting. Where I control both sides I prefer OAuth client credentials or, in Azure, managed identity, because short-lived tokens and no stored secret remove the failure modes that actually cause incidents. I'd reach for API keys when partner onboarding friction is the binding constraint."
