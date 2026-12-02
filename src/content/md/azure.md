@id az-hosting-comparison
@level senior
@tags app-service, container-apps, aks, functions, hosting
@source docx:Q14, docx
@q What is the difference between Azure App Service, Azure Container Apps, AKS and Azure Functions? When would you choose each?
@short App Service for HTTP apps with minimal ops; Container Apps for containerised microservices with serverless scaling and built-in mTLS/Dapr; AKS when you need full Kubernetes control and have the expertise; Functions for event-driven, spiky work. Most real estates mix them.
@a
| | App Service | Container Apps | AKS | Functions |
|---|---|---|---|---|
| **Abstraction** | PaaS web apps | Managed serverless containers | Full Kubernetes | Event-driven handlers |
| **Ops burden** | Lowest | Low | **Highest** | Lowest |
| **Scale to zero** | ❌ | ✅ | ⚠️ with KEDA + node autoscale | ✅ |
| **Event-driven scaling** | Limited | ✅ KEDA built in | ✅ KEDA (you install it) | ✅ native |
| **Kubernetes API / CRDs / operators** | ❌ | ❌ | ✅ | ❌ |
| **Service mesh, mTLS** | ❌ | ✅ built in, plus Dapr | ✅ Istio/Linkerd | ❌ |
| **Deployment slots** | ✅ | ✅ revisions + traffic split | ✅ via deployments | ✅ Premium/Dedicated |
| **Cost, low volume** | Medium (always on) | **Low** | High (control plane + nodes) | Lowest |
| **Cost, high steady volume** | Medium | Medium | **Lowest** (dense packing) | Can be highest |
| **Skills needed** | .NET | .NET + containers | .NET + Kubernetes | .NET |

## How I'd decide

**App Service** — a small number of HTTP apps, steady traffic, no containerisation appetite. Deployment slots, managed certificates and Easy Auth make it the fastest path to a production web API. My default for a single .NET API.

**Container Apps** — my default for a **microservice estate**. It gives you the parts of Kubernetes teams actually use — revisions with traffic splitting, autoscaling on HTTP or queue depth, internal service discovery, mTLS between services, Dapr for pub/sub and state — without anyone operating a cluster, patching nodes, or debugging an ingress controller at 2am.

**AKS** — when you have a concrete need: existing Kubernetes expertise, specific operators or CRDs, sidecars beyond what Container Apps allows, a hard multi-cloud portability requirement, or very high steady volume where dense bin-packing genuinely cuts cost. AKS is a good platform *and* a real ongoing commitment — node pool upgrades, CNI choices, ingress, cert-manager, RBAC and autoscaler tuning become someone's job.

**Functions** — genuinely event-driven and spiky work: queue processors, timer jobs, webhook receivers, blob and Cosmos change-feed triggers. The triggers and bindings remove a lot of plumbing.

## The answer that lands

> "I'd resist picking one for everything. On a recent system: the customer-facing API on App Service because traffic was steady and I wanted slots and no cold start; background processors as Functions because the Service Bus trigger handles lock renewal, retries and scaling for free; and when we split into more services, Container Apps rather than AKS — because we needed revisions, internal mTLS and queue-based autoscaling, but nobody on the team wanted to own a Kubernetes cluster, and Container Apps gave us the first list without the second.
>
> The thing that would move me to AKS is a requirement Container Apps can't express — a specific operator, or arbitrary sidecars — or the team already having deep Kubernetes skills. I wouldn't choose it for a résumé."

@id az-service-bus-vs-queues
@level senior
@tags service-bus, storage-queues, messaging
@source docx:Q13
@q When would you choose Azure Service Bus over Azure Storage Queues? Explain the trade-offs.

@id az-service-bus-event-grid-event-hub
@level senior
@tags service-bus, event-grid, event-hubs, messaging
@source docx
@q Explain the difference between Azure Service Bus, Event Grid and Event Hubs. When would you use each?

@id az-secrets-management
@level senior
@tags key-vault, managed-identity, secrets
@source docx, docx
@q How do you securely manage secrets, connection strings, certificates and API keys in Azure?

@id az-high-availability
@level architect
@tags high-availability, multi-region, resilience
@source docx:Q11
@q How would you design a highly available application across multiple Azure regions?

@id az-disaster-recovery
@level architect
@tags disaster-recovery, rpo, rto, business-continuity
@source docx:Q13, docx
@q What is disaster recovery, and how would you design it for a business-critical enterprise Azure application? Explain RPO and RTO.

@id az-service-bus-backlog
@level senior
@tags service-bus, troubleshooting, throughput
@source docx:Q12
@q Your Azure Service Bus queue keeps growing and messages are not being processed fast enough. How would you troubleshoot it?

@id az-cost-optimisation
@level architect
@tags cost, finops, optimisation
@source docx:Q15
@q Your Azure bill increased by 40% this month. How would you identify the root cause and optimise cloud costs?

@id az-traffic-spikes
@level senior
@tags autoscale, capacity, spikes
@source docx:Q11
@q Your application needs to support sudden traffic spikes during peak hours. How would you design for that on Azure?

@id az-api-management
@level senior
@tags api-management, api-gateway, policies
@source docx:Q11, docx
@q Why would you use an API Gateway in microservices, and when would you choose Azure API Management instead?

@id az-redis-caching
@level senior
@tags redis, caching, distributed-cache
@source docx, pdf:Q165, pdf:Q166
@q Where would you use Redis caching? What is IDistributedCache, and how do you implement expiration and eviction policies?

@id az-hybrid-cache
@level senior
@tags hybridcache, caching, fusioncache
@source pdf:Q169, pdf:Q170, pdf:Q171
@q What is HybridCache and how does it combine in-memory and distributed caching? What problem does FusionCache solve?

@id az-output-cache
@level mid
@tags output-cache, caching, performance
@source pdf:Q167, pdf:Q168
@q What is OutputCache in ASP.NET Core, how do you configure it for endpoints, and how do you vary it by request parameters or user?

@id az-monitoring-production
@level senior
@tags monitoring, application-insights, observability
@source docx
@q How would you monitor a production API? What metrics would you monitor for a high-traffic ASP.NET Core application?

@id az-openai-integration
@level senior
@tags azure-openai, semantic-kernel, rag, ai
@source docx
@q How do you integrate Azure OpenAI with a .NET Core application? What is Semantic Kernel, and how would you implement RAG in .NET?

@id az-entra-external-id
@level senior
@tags entra-id, b2c, identity
@source docx
@q What is the difference between Entra ID (workforce) and Entra External ID / B2C (customer identity)? When would you use each?

@id az-signalr-service
@level senior
@tags signalr, real-time, scaling
@source extra
@q When would you use Azure SignalR Service instead of self-hosted SignalR, and how does it change your scaling model?

@id az-front-door
@level senior
@tags front-door, cdn, waf, global-routing
@source extra
@q What is Azure Front Door, and how does it differ from Application Gateway and Traffic Manager?
