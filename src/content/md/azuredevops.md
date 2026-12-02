@id ado-cicd-pipeline
@level mid
@tags yaml-pipelines, ci-cd, deployment
@source docx
@q How do you implement CI/CD for a .NET application using Azure DevOps pipelines?
@short A multi-stage YAML pipeline: one Build stage that restores, builds, tests and publishes a versioned artifact, then Deploy stages per environment that consume that same artifact using deployment jobs bound to Environments with approvals. Build once, deploy many.
@a
## The pipeline

```yaml
# azure-pipelines.yml
trigger:
  branches:
    include: [main, release/*]
  paths:
    exclude: [docs/*, README.md]        # don't rebuild for doc changes

pr:
  branches:
    include: [main]

variables:
  buildConfiguration: Release
  dotnetVersion: '10.x'
  # Semantic version from the build number + the run counter
  version: $[format('1.4.{0}', counter('orders-api', 1))]

stages:
# ────────────────────────────────  BUILD  ────────────────────────────────
- stage: Build
  displayName: Build, test and package
  jobs:
  - job: BuildJob
    pool:
      vmImage: ubuntu-latest
    steps:
    - task: UseDotNet@2
      inputs:
        packageType: sdk
        version: $(dotnetVersion)

    # Cache NuGet packages — usually the biggest single time saving
    - task: Cache@2
      inputs:
        key: 'nuget | "$(Agent.OS)" | **/packages.lock.json,!**/bin/**'
        restoreKeys: 'nuget | "$(Agent.OS)"'
        path: $(NUGET_PACKAGES)
      displayName: Cache NuGet packages

    - task: DotNetCoreCLI@2
      displayName: Restore
      inputs:
        command: restore
        projects: '**/*.csproj'
        feedsToUse: config
        nugetConfigPath: NuGet.config

    - task: DotNetCoreCLI@2
      displayName: Build
      inputs:
        command: build
        projects: '**/*.csproj'
        arguments: >-
          --configuration $(buildConfiguration)
          --no-restore
          -p:Version=$(version)
          -p:ContinuousIntegrationBuild=true

    - task: DotNetCoreCLI@2
      displayName: Unit tests
      inputs:
        command: test
        projects: '**/*.UnitTests.csproj'
        arguments: >-
          --configuration $(buildConfiguration)
          --no-build
          --collect:"XPlat Code Coverage"
          --logger trx
        publishTestResults: true

    - task: PublishCodeCoverageResults@2
      inputs:
        summaryFileLocation: '$(Agent.TempDirectory)/**/coverage.cobertura.xml'

    - task: DotNetCoreCLI@2
      displayName: Publish web app
      inputs:
        command: publish
        publishWebProjects: true
        arguments: >-
          --configuration $(buildConfiguration)
          --no-build
          --output $(Build.ArtifactStagingDirectory)/app
        zipAfterPublish: true

    # EF Core migration bundle — a self-contained executable, no SDK needed at deploy time
    - script: |
        dotnet tool install --global dotnet-ef
        dotnet ef migrations bundle \
          --project src/Orders.Infrastructure \
          --startup-project src/Orders.Api \
          --configuration $(buildConfiguration) \
          --self-contained --runtime linux-x64 \
          --output $(Build.ArtifactStagingDirectory)/migrate
      displayName: Create EF migration bundle

    - publish: $(Build.ArtifactStagingDirectory)
      artifact: drop
      displayName: Publish artifact

# ────────────────────────────────  DEV  ────────────────────────────────
- stage: DeployDev
  displayName: Deploy to Dev
  dependsOn: Build
  condition: succeeded()
  jobs:
  - deployment: DeployDevJob
    environment: orders-dev          # an Environment resource: history, approvals, checks
    pool:
      vmImage: ubuntu-latest
    strategy:
      runOnce:
        deploy:
          steps:
          - download: current
            artifact: drop

          - task: AzureCLI@2
            displayName: Apply database migrations
            inputs:
              azureSubscription: sc-orders-dev
              scriptType: bash
              scriptLocation: inlineScript
              inlineScript: |
                chmod +x $(Pipeline.Workspace)/drop/migrate/efbundle
                $(Pipeline.Workspace)/drop/migrate/efbundle \
                  --connection "$(SqlConnectionString)"

          - task: AzureWebApp@1
            displayName: Deploy to App Service
            inputs:
              azureSubscription: sc-orders-dev
              appType: webAppLinux
              appName: orders-api-dev
              package: $(Pipeline.Workspace)/drop/app/*.zip
              deploymentMethod: zipDeploy

# ────────────────────────────────  PROD  ────────────────────────────────
- stage: DeployProd
  displayName: Deploy to Production
  dependsOn: DeployDev
  # Only main, and only if Dev succeeded
  condition: and(succeeded(), eq(variables['Build.SourceBranch'], 'refs/heads/main'))
  jobs:
  - deployment: DeployProdJob
    environment: orders-prod         # approvals configured on THIS environment
    pool:
      vmImage: ubuntu-latest
    strategy:
      runOnce:
        deploy:
          steps:
          - download: current
            artifact: drop

          - task: AzureWebApp@1
            displayName: Deploy to staging slot
            inputs:
              azureSubscription: sc-orders-prod
              appType: webAppLinux
              appName: orders-api-prod
              deployToSlotOrASE: true
              resourceGroupName: rg-orders-prod
              slotName: staging
              package: $(Pipeline.Workspace)/drop/app/*.zip

          # Warm up and smoke-test the slot BEFORE it takes production traffic
          - script: |
              for i in {1..12}; do
                code=$(curl -s -o /dev/null -w "%{http_code}" \
                  https://orders-api-prod-staging.azurewebsites.net/health/ready)
                [ "$code" = "200" ] && echo "Healthy" && exit 0
                echo "Attempt $i: got $code, retrying..."; sleep 10
              done
              echo "Slot failed health check"; exit 1
            displayName: Smoke test staging slot

          - task: AzureAppServiceManage@0
            displayName: Swap slots
            inputs:
              azureSubscription: sc-orders-prod
              action: 'Swap Slots'
              webAppName: orders-api-prod
              resourceGroupName: rg-orders-prod
              sourceSlot: staging
              swapWithProduction: true
```

## The principles behind it

**1. Build once, deploy many.** The artifact is built exactly once in the Build stage and the same binary flows to Dev → Test → Prod. Rebuilding per environment means the thing you tested is not the thing you shipped — this is the single most important CI/CD principle and worth stating first.

Corollary: **no environment-specific values baked at build time.** Configuration comes from App Service settings, Key Vault, or environment variables at runtime.

**2. Fail fast, cheapest checks first.** Compile → unit tests → integration tests → security scans → deploy. A build that takes 25 minutes to tell you about a typo will be worked around by the team.

**3. `deployment` jobs, not `job`.** Deployment jobs bind to an **Environment**, which gives you deployment history per environment, approvals and checks, and resource traceability. A plain `job` gives you none of that.

**4. Deploy to a slot and swap.** No cold start for users, a real health check before traffic moves, and instant rollback by swapping back.

## Supporting configuration outside the YAML

**Branch policies on `main`** — this is where CI actually gets enforced:
- Require a successful build validation (this pipeline, `pr:` trigger)
- Minimum 1–2 reviewers, reset votes on new pushes
- No direct pushes; squash or rebase merge only
- Linked work items and resolved comments

**Environment approvals and checks** on `orders-prod`:
- Manual approval by the release group
- Business hours check (no Friday-evening deploys)
- Exclusive lock so two runs can't deploy concurrently
- Optionally an Azure Monitor check that fails if alerts are firing

## Templates — for more than one service

Once you have 5+ services, copy-pasted YAML rots. Extract templates:

```yaml
# templates/deploy-webapp.yml
parameters:
- name: environmentName
  type: string
- name: serviceConnection
  type: string
- name: appName
  type: string
- name: useSlot
  type: boolean
  default: true

jobs:
- deployment: Deploy_${{ parameters.environmentName }}
  environment: ${{ parameters.environmentName }}
  pool: { vmImage: ubuntu-latest }
  strategy:
    runOnce:
      deploy:
        steps:
        - download: current
          artifact: drop
        - task: AzureWebApp@1
          inputs:
            azureSubscription: ${{ parameters.serviceConnection }}
            appName: ${{ parameters.appName }}
            deployToSlotOrASE: ${{ parameters.useSlot }}
            slotName: staging
            package: $(Pipeline.Workspace)/drop/app/*.zip
```

```yaml
# In the main pipeline
- stage: DeployProd
  jobs:
  - template: templates/deploy-webapp.yml
    parameters:
      environmentName: orders-prod
      serviceConnection: sc-orders-prod
      appName: orders-api-prod
```

@id ado-secure-pipeline
@level architect
@tags security, supply-chain, workload-identity, key-vault
@source docx
@q How would you design a secure CI/CD pipeline for deploying .NET applications to Azure?
@short Remove long-lived secrets with workload identity federation, keep runtime secrets in Key Vault accessed by managed identity, scan code and dependencies in the pipeline, restrict who can change pipelines and approve production, and make every deployment traceable to a reviewed commit.
@a
Structure the answer around **what could go wrong**: stolen credentials, a malicious dependency, a malicious pipeline change, an unreviewed deployment, or secrets leaking into logs.

## 1. Eliminate long-lived credentials — the biggest single win

The traditional service connection holds a service principal **client secret** that expires annually, gets shared, and lives in Azure DevOps. Replace it with **workload identity federation** (OIDC):

```
Azure DevOps service connection  ──OIDC token──▶  Entra ID
                                                     │
                                       validates the federated credential
                                       (issuer + subject = this org/project/SC)
                                                     │
                                                     ▼
                                            short-lived access token
```

There is **no secret to store, leak or rotate**. Configure the service connection as "Workload Identity federation (automatic)" and Azure DevOps handles the federated credential on the app registration.

For runtime, the same principle: **managed identity** instead of connection strings.

```csharp
// No secrets in configuration at all
var credential = new DefaultAzureCredential();

builder.Configuration.AddAzureKeyVault(
    new Uri($"https://{builder.Configuration["KeyVaultName"]}.vault.azure.net/"),
    credential);

builder.Services.AddSingleton(new BlobServiceClient(
    new Uri($"https://{accountName}.blob.core.windows.net"), credential));
```

```
# Connection string with no password
Server=tcp:sql-orders.database.windows.net;Database=orders;Authentication=Active Directory Default;
```

## 2. Secrets that must exist: Key Vault + variable groups

```yaml
variables:
- group: orders-prod-secrets      # linked to Key Vault, not typed into Azure DevOps

steps:
- task: AzureKeyVault@2
  inputs:
    azureSubscription: sc-orders-prod
    KeyVaultName: kv-orders-prod
    SecretsFilter: 'ApiKey-Stripe,ConnectionStrings-Redis'
    RunAsPreJob: true
```

Rules:
- **Scope variable groups to specific pipelines**, not "all pipelines".
- **Secret variables are not passed to scripts automatically** — you must map them explicitly, which is a feature, not an annoyance:

```yaml
- script: ./deploy.sh
  env:
    STRIPE_KEY: $(ApiKey-Stripe)     # explicit; otherwise it isn't in the environment
```

- **Never `echo` a secret.** Azure DevOps masks known secret values in logs, but masking fails on transformed values (base64, substring, JSON-embedded). Treat masking as a safety net, not a control.
- **Separate vaults per environment** with separate access. A dev pipeline must not be able to read prod secrets.

## 3. Supply-chain and code security in the pipeline

```yaml
- stage: SecurityChecks
  dependsOn: Build
  jobs:
  - job: Scan
    pool: { vmImage: ubuntu-latest }
    steps:
    - download: current
      artifact: drop

    # Known-vulnerable NuGet packages, including transitive ones
    - script: |
        dotnet restore
        dotnet list package --vulnerable --include-transitive 2>&1 | tee vuln.txt
        if grep -q -E "Critical|High" vuln.txt; then
          echo "##vso[task.logissue type=error]High or critical vulnerable packages found"
          exit 1
        fi
      displayName: Dependency vulnerability scan

    # Deprecated / unmaintained packages — a warning, not a gate
    - script: dotnet list package --deprecated
      displayName: Deprecated package check
      continueOnError: true

    # Static analysis
    - task: SonarCloudPrepare@2
      inputs:
        SonarCloud: sonarcloud-sc
        organization: my-org
        scannerMode: MSBuild
        projectKey: orders-api
    # ... build ...
    - task: SonarCloudAnalyze@2
    - task: SonarCloudPublish@2
      inputs: { pollingTimeoutSec: 300 }

    # Secret scanning — catch a committed key before it ships
    - script: |
        docker run --rm -v "$(Build.SourcesDirectory):/repo" \
          zricethezav/gitleaks:latest detect --source=/repo --no-git -v
      displayName: Secret scan (gitleaks)

    # Container image scan, if containerised
    - script: |
        docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
          aquasec/trivy:latest image --exit-code 1 --severity HIGH,CRITICAL \
          $(containerRegistry)/orders-api:$(version)
      displayName: Container image scan (Trivy)
```

Also enable **GitHub Advanced Security for Azure DevOps** if licensed — it gives CodeQL, dependency scanning and push protection for secrets natively.

**Lock your dependencies:**
```xml
<!-- Directory.Build.props -->
<PropertyGroup>
  <RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>
  <RestoreLockedMode Condition="'$(ContinuousIntegrationBuild)' == 'true'">true</RestoreLockedMode>
  <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
</PropertyGroup>
```

`RestoreLockedMode` in CI means the build **fails** if `packages.lock.json` doesn't match — so a dependency cannot silently change between your local test and the pipeline. That's a real supply-chain control.

Use an internal feed with **upstream sources** so packages are cached and vetted, rather than pulling directly from nuget.org at build time.

## 4. Protect the pipeline itself

A pipeline with production credentials is production access. Threat: someone opens a PR that modifies `azure-pipelines.yml` to exfiltrate secrets.

- **Require approval for PRs from forks**, and never let fork PRs access secrets (`Make secrets available to builds of forks` = off).
- **Branch policy on the YAML file path** — require a specific reviewer group for changes to `azure-pipelines.yml` and `/templates`.
- **Pipeline permissions on the service connection** — restrict which pipelines may use it; disable "Grant access permission to all pipelines".
- **Use `extends` with a template from a protected repository** — this is the strong control:

```yaml
# Consumer pipeline can only supply parameters; it cannot inject arbitrary steps
resources:
  repositories:
  - repository: templates
    type: git
    name: platform/pipeline-templates
    ref: refs/tags/v3.2.1        # pinned, not a moving branch

extends:
  template: dotnet-webapp.yml@templates
  parameters:
    appName: orders-api
    environments: [dev, test, prod]
```

Combined with **"required template" checks** on the environment, a deployment can only occur through the platform team's approved template. That's how you enforce governance at scale.

- **Pin task and image versions.** `ubuntu-latest` silently changes; `@2` on a task is a major version. For high-assurance pipelines, pin explicitly.

## 5. Governance on deployment

**Environment checks on production:**

| Check | Prevents |
|---|---|
| **Manual approval** (group, not individual) | Unreviewed deploys; bus-factor of one |
| **Business hours** | Friday 6pm deploys with nobody on call |
| **Exclusive lock** | Concurrent runs racing each other |
| **Required template** | Bypassing platform governance |
| **Azure Monitor alerts** | Deploying on top of an active incident |
| **Invoke REST API / Azure Function** | Custom gates — change-freeze windows, CAB ticket validation |

**Separation of duties:** the person who wrote the code should not be the sole approver of its production deployment. Configure approvals to exclude the requester where compliance requires it.

**Auditability:** every production deployment traces to a pipeline run → a commit → a PR → reviewers → linked work item. That chain is what an auditor asks for, and Azure DevOps gives it to you if you enforce the policies.

## 6. Least privilege on the deployment identity

The service principal should hold the narrowest role that works:

```bash
# ❌ Contributor on the subscription
az role assignment create --role Contributor --scope /subscriptions/$SUB_ID

# ✅ Scoped to the resource group, and only what deployment needs
az role assignment create \
  --role "Website Contributor" \
  --scope /subscriptions/$SUB_ID/resourceGroups/rg-orders-prod \
  --assignee $SP_OBJECT_ID
```

Separate identities for **infrastructure** provisioning (needs to create resources) and **application** deployment (only needs to push code). Most pipelines conflate them and hand app deploys the power to delete a database.

## 7. Runtime verification

Security doesn't end at deploy:

```yaml
- script: |
    # Fail the deployment if the app is serving with a bad TLS or header config
    curl -sI https://orders-api-prod.azurewebsites.net/health | tee headers.txt
    grep -qi "strict-transport-security" headers.txt || { echo "HSTS missing"; exit 1; }
    grep -qi "x-content-type-options" headers.txt || { echo "nosniff missing"; exit 1; }
  displayName: Post-deploy security header check
```

> **The framing:** "I'd design it so that there is no long-lived credential anywhere — workload identity federation for the pipeline, managed identity at runtime, Key Vault for what genuinely must be a secret. Then I'd treat the pipeline as production infrastructure: restricted service connections, `extends` templates from a protected repo, and environment checks including manual approval and required templates. And I'd gate on dependency and secret scanning with a locked package graph, because in my experience the supply chain is where the realistic risk is, not someone guessing a password."

@id ado-db-migrations
@level senior
@tags migrations, ef-core, database, zero-downtime
@source docx
@q How do you handle database migrations in a CI/CD pipeline?
@short Generate an EF Core migration bundle or idempotent SQL script at build time, apply it as an explicit pipeline step against a least-privileged identity, and make every migration backward-compatible so the old and new app versions can both run during rollout. Never call Database.Migrate() at app startup in production.
@a
## Why not `Database.Migrate()` at startup

```csharp
// ❌ Common, and wrong in production
using (var scope = app.Services.CreateScope())
{
    var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    await db.Database.MigrateAsync();
}
```

Problems:

1. **Race condition on scale-out.** Three instances start simultaneously and all try to migrate. EF Core takes a lock on the migrations-history table in recent versions, but you're still relying on it and the losers block on startup.
2. **The app identity needs DDL rights.** Your web app can now `DROP TABLE`. That's a large privilege for a process exposed to the internet.
3. **No visibility or control.** A migration failure becomes a crash-looping container, not a red pipeline step with the SQL error in the log.
4. **No dry run, no review.** Nobody saw the SQL before it ran against production.
5. **Rollback is undefined.** Redeploying the previous version doesn't undo the schema change.

It's fine for local development and integration tests. Not for production.

## The recommended approach: migration bundles

```bash
dotnet ef migrations bundle \
  --project src/Orders.Infrastructure \
  --startup-project src/Orders.Api \
  --self-contained --runtime linux-x64 \
  --output efbundle
```

This produces a **single self-contained executable** containing the migrations. Advantages over the alternatives: no .NET SDK or source code on the deployment agent, no `dotnet ef` tool install, and it's a versioned artifact you can promote through environments alongside the app.

```yaml
- task: AzureCLI@2
  displayName: Apply migrations
  inputs:
    azureSubscription: sc-orders-prod
    scriptType: bash
    scriptLocation: inlineScript
    inlineScript: |
      chmod +x $(Pipeline.Workspace)/drop/migrate/efbundle
      $(Pipeline.Workspace)/drop/migrate/efbundle \
        --connection "$(MigrationConnectionString)" \
        --verbose
```

## The alternative: idempotent SQL scripts

```bash
# Safe to run repeatedly — each migration is wrapped in an existence check
dotnet ef migrations script --idempotent --output migrations.sql
```

The big advantage: **a human or a DBA can review the SQL before it runs.** In regulated environments that review is mandatory, and this is the answer that satisfies it. Publish `migrations.sql` as an artifact, have it approved as part of the release, then apply with `Invoke-Sqlcmd` or `SqlAzureDacpacDeployment@1`.

For SQL Server specifically, **DACPAC** with an SSDT project is the other mature option — state-based rather than migration-based, with drift detection and a publish profile controlling whether data loss is permitted:

```yaml
- task: SqlAzureDacpacDeployment@1
  inputs:
    azureSubscription: sc-orders-prod
    ServerName: sql-orders.database.windows.net
    DatabaseName: orders
    deployType: DacpacTask
    DacpacFile: $(Pipeline.Workspace)/drop/Orders.Database.dacpac
    AdditionalArguments: '/p:BlockOnPossibleDataLoss=true'
```

## Zero-downtime migrations — the part that makes this senior

During a rolling deployment or a slot swap, **old and new application code run simultaneously against one database**. So every migration must be backward-compatible with the currently deployed app version. Use the **expand/contract** pattern:

### Renaming a column, safely

```
❌ One release:  ALTER TABLE Customers RENAME COLUMN Name TO FullName;
   → Old instances still query [Name] → immediate 500s until rollout completes.
```

```
✅ Three releases:

Release 1 (EXPAND)
  - ADD FullName column, nullable
  - App writes BOTH Name and FullName; reads Name
  - Backfill: UPDATE Customers SET FullName = Name WHERE FullName IS NULL

Release 2 (MIGRATE READS)
  - App reads FullName, still writes both
  - Verify no code path reads Name

Release 3 (CONTRACT)
  - App writes only FullName
  - DROP COLUMN Name
```

Tedious, and it's the correct answer. Each release is independently deployable and rollback-safe.

### The compatibility rules

| Change | Safe in one release? |
|---|---|
| Add a nullable column | ✅ |
| Add a column with a default | ✅ (watch table rewrites on large tables) |
| Add a new table | ✅ |
| Add a non-unique index | ✅ (`ONLINE = ON` / `CONCURRENTLY`) |
| Drop a column | ❌ expand/contract |
| Rename anything | ❌ expand/contract |
| Add a `NOT NULL` column without a default | ❌ |
| Narrow a type, or add a constraint | ❌ deploy the app validation first |
| Add a unique index on existing data | ⚠️ only if data is already clean |

### Long-running DDL

```sql
-- ❌ Locks the table for the duration on a large table
CREATE INDEX IX_Orders_CustomerId ON Orders (CustomerId);

-- ✅ SQL Server Enterprise / Azure SQL
CREATE INDEX IX_Orders_CustomerId ON Orders (CustomerId) WITH (ONLINE = ON);

-- ✅ PostgreSQL
CREATE INDEX CONCURRENTLY ix_orders_customer_id ON orders (customer_id);
```

In EF Core, drop to raw SQL when the generated DDL isn't safe:

```csharp
public partial class AddOrdersCustomerIndex : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        // EF's default CreateIndex would lock the table.
        migrationBuilder.Sql(
            "CREATE INDEX IX_Orders_CustomerId ON Orders (CustomerId) WITH (ONLINE = ON);",
            suppressTransaction: true);   // CONCURRENTLY/ONLINE can't run in a transaction
    }

    protected override void Down(MigrationBuilder migrationBuilder)
        => migrationBuilder.Sql("DROP INDEX IX_Orders_CustomerId ON Orders;");
}
```

`suppressTransaction: true` is necessary and easy to forget — `CREATE INDEX CONCURRENTLY` fails inside a transaction block.

### Separate data backfills from schema changes

A migration that runs `UPDATE` over 50 million rows will time out and hold locks. Do the DDL in the migration; do the backfill as a batched, resumable background job or a separate pipeline step:

```csharp
// A one-off backfill runner, batched and idempotent
while (true)
{
    var updated = await _db.Database.ExecuteSqlRawAsync("""
        UPDATE TOP (5000) Customers
        SET    FullName = Name
        WHERE  FullName IS NULL
        """, ct);

    if (updated == 0) break;
    await Task.Delay(200, ct);   // let application traffic through
}
```

## Practices to state

- **Back up (or verify PITR) immediately before the migration step.** Azure SQL and Flexible Server give you point-in-time restore; know your RPO before you need it.
- **Run migrations against a restored copy of production** in a pre-prod stage. Schema changes that are instant on a 10k-row dev database can take 40 minutes on 200 million rows — and you want to discover that before the maintenance window.
- **A dedicated migration identity** with DDL rights, separate from the app's runtime identity which only needs DML.
- **Never edit a migration that has been applied** anywhere. Add a new one.
- **Review the generated SQL in the PR.** `dotnet ef migrations script --idempotent` in the pipeline, published as an artifact, makes schema change visible in code review.
- **`Down()` migrations are mostly theatre.** They're untested and can't recover dropped data. Real rollback is a forward fix plus point-in-time restore — say this rather than claiming you'd roll back a migration.
- **Migrations run once per deployment, before the app**, and the app must be able to start against both the old and new schema.

@id ado-agents-pools
@level mid
@tags agents, self-hosted, pools
@source extra
@q What is the difference between Microsoft-hosted and self-hosted agents, and when would you use each?
@short Microsoft-hosted agents are clean ephemeral VMs with no maintenance but no persistent cache and no network access to private resources. Self-hosted agents give you private-network access, caching, custom tooling and cost control, at the price of patching and isolation concerns.
@a
| | Microsoft-hosted | Self-hosted |
|---|---|---|
| **Maintenance** | None | You patch, update, monitor |
| **State** | Fresh VM per job — guaranteed clean | Persistent — faster, but can leak state |
| **Caching** | Only via the `Cache@2` task | Local disk, Docker layers, NuGet folder |
| **Private network access** | ❌ (needs public endpoints or a self-hosted alternative) | ✅ VNet, private endpoints, on-prem |
| **Custom software** | Install per job | Pre-installed |
| **Concurrency cost** | Per parallel job | Free agents, you pay for the VMs |
| **Long jobs** | 60 min (free tier) / 360 min (paid) | Unlimited |
| **Disk / spec** | Fixed (~2 cores, 7 GB RAM, ~80 GB) | Whatever you provision |
| **Security isolation** | Strong — VM destroyed after | Weaker — a malicious build can persist |

## When Microsoft-hosted is right

Default to it. A standard .NET web app that builds, tests and deploys to Azure public endpoints needs nothing else, and "no maintenance" is worth a lot.

```yaml
pool:
  vmImage: ubuntu-latest      # cheapest and fastest for .NET Core
  # windows-latest — needed for .NET Framework, MSIX, full MSBuild
  # macos-latest   — needed for iOS/macOS builds
```

Use `ubuntu-latest` unless you need Windows. It starts faster and, on paid tiers, costs less.

## When you need self-hosted

**1. Private network access — the most common reason.** Deploying to an App Service with private endpoints, a SQL Server behind a VNet, or an on-prem target. A Microsoft-hosted agent has no route to those.

Alternatives before you build a VM fleet:
- **Managed DevOps Pools** (or the older Azure Virtual Machine Scale Set agents) — Microsoft manages the image and lifecycle, you get VNet injection. Best of both, and the modern answer.
- Add the hosted agent IP ranges to a firewall allow-list — workable but the ranges are broad and change weekly.

**2. Build performance through caching.** A large solution with heavy NuGet restore and Docker builds is dramatically faster on an agent with a warm cache. Where a hosted agent takes 14 minutes, a self-hosted one with warm layers may take 4.

**3. Specialised or licensed tooling** — a specific SDK version, a licensed static analyser, GPU-dependent tests, or an emulator.

**4. Cost at scale.** Past a certain volume of parallel jobs, running your own scale set is cheaper than buying parallel jobs — though factor in the engineering time to maintain it.

## Setting one up

```bash
mkdir myagent && cd myagent
curl -O https://vstsagentpackage.azureedge.net/agent/3.x.x/vsts-agent-linux-x64-3.x.x.tar.gz
tar zxvf vsts-agent-linux-x64-3.x.x.tar.gz

# Authenticate with a PAT scoped to "Agent Pools (read, manage)" only
./config.sh --unattended \
  --url https://dev.azure.com/my-org \
  --auth pat --token $PAT \
  --pool linux-vnet-pool \
  --agent $(hostname) \
  --acceptTeeEula

sudo ./svc.sh install
sudo ./svc.sh start
```

```yaml
pool:
  name: linux-vnet-pool
  demands:
  - docker
  - Agent.OS -equals Linux
```

## The self-hosted risks to raise

**State leakage between builds** is the subtle one. A previous job leaves a modified global NuGet config, a stale `bin` folder, or a cached credential, and a later build passes when it shouldn't (or fails mysteriously). Mitigate:

```yaml
steps:
- checkout: self
  clean: true          # clean the working directory

# Or, better, run the job in a container for per-job isolation
container: mcr.microsoft.com/dotnet/sdk:10.0
```

**Security.** A self-hosted agent runs whatever a pipeline tells it to. If any repository in the org can target that pool, a malicious PR can run arbitrary code on a machine inside your VNet, with whatever identity the agent holds. Controls:
- **Restrict pool permissions** to specific projects and pipelines.
- **Never grant the agent's managed identity broad Azure rights.**
- **Prefer ephemeral agents** — a scale set configured to destroy and recreate the VM after each job, which recovers hosted-agent-style isolation.
- Don't run agents as root/administrator.

**Maintenance drift.** Agents fall behind on OS patches, SDK versions and agent software. Bake images with Packer or use Managed DevOps Pools rather than hand-configuring VMs that nobody dares touch a year later.

> "I default to Microsoft-hosted because clean, patched, zero-maintenance agents are worth a lot, and I reach for self-hosted only for a concrete reason — usually private network access. In that case I'd choose Managed DevOps Pools or an ephemeral scale set rather than persistent VMs, because a long-lived agent inside my VNet that any pipeline can target is a real lateral-movement risk."

@id ado-deployment-strategies
@level senior
@tags deployment, blue-green, canary, slots
@source extra
@q What deployment strategies can you implement in Azure DevOps, and how do you choose between them?
@short runOnce for simple deploys, rolling for gradual instance-by-instance replacement, and canary for exposing a small traffic percentage first. On Azure, blue-green is usually implemented with App Service deployment slots, and canary with Front Door or App Gateway weighting.
@a
## The built-in strategies

```yaml
# 1. runOnce — deploy everywhere at once
- deployment: Deploy
  environment: orders-prod
  strategy:
    runOnce:
      preDeploy:
        steps: [ { script: echo "Take a backup" } ]
      deploy:
        steps: [ { task: AzureWebApp@1, inputs: { … } } ]
      routeTraffic:
        steps: [ { script: echo "Shift traffic" } ]
      on:
        failure:
          steps: [ { script: ./rollback.sh } ]
        success:
          steps: [ { script: ./notify.sh } ]

# 2. rolling — replace instances in batches (VM / VMSS targets)
- deployment: Deploy
  environment:
    name: orders-prod
    resourceType: VirtualMachine
  strategy:
    rolling:
      maxParallel: 25%          # never take more than a quarter out at once
      preDeploy: { steps: [ … ] }
      deploy: { steps: [ … ] }
      routeTraffic: { steps: [ … ] }
      postRouteTraffic:
        steps:
        - script: ./check-error-rate.sh    # abort the rollout if this batch is unhealthy
      on:
        failure: { steps: [ { script: ./rollback.sh } ] }

# 3. canary — expose to a small slice, then increase
- deployment: Deploy
  environment:
    name: orders-prod
    resourceType: Kubernetes
  strategy:
    canary:
      increments: [10, 25, 50]   # a manual-approval check gates each increment
      preDeploy: { steps: [ … ] }
      deploy: { steps: [ … ] }
      postRouteTraffic:
        steps:
        - script: ./compare-canary-metrics.sh
```

## Blue-green with App Service slots — the practical Azure pattern

This is what most .NET teams actually do, and it's what I'd describe:

```yaml
- deployment: BlueGreen
  environment: orders-prod
  strategy:
    runOnce:
      deploy:
        steps:
        - download: current
          artifact: drop

        # 1. Deploy to the idle (green) slot — production traffic untouched
        - task: AzureWebApp@1
          displayName: Deploy to staging slot
          inputs:
            azureSubscription: sc-orders-prod
            appName: orders-api-prod
            deployToSlotOrASE: true
            resourceGroupName: rg-orders-prod
            slotName: staging
            package: $(Pipeline.Workspace)/drop/app/*.zip

        # 2. Verify the slot on its own hostname
        - script: |
            set -e
            for i in $(seq 1 18); do
              code=$(curl -s -o /dev/null -w "%{http_code}" \
                "https://orders-api-prod-staging.azurewebsites.net/health/ready")
              if [ "$code" = "200" ]; then echo "Ready"; break; fi
              if [ "$i" = "18" ]; then echo "Never became ready"; exit 1; fi
              sleep 10
            done

            # Real smoke tests, not just a health ping
            ./scripts/smoke-tests.sh https://orders-api-prod-staging.azurewebsites.net
          displayName: Validate staging slot

        # 3. Swap — an instantaneous routing change, not a redeploy
        - task: AzureAppServiceManage@0
          displayName: Swap to production
          inputs:
            azureSubscription: sc-orders-prod
            action: 'Swap Slots'
            webAppName: orders-api-prod
            resourceGroupName: rg-orders-prod
            sourceSlot: staging
            swapWithProduction: true

        # 4. Watch production briefly; swap back if it degrades
        - script: |
            sleep 120
            ./scripts/check-error-rate.sh --threshold 1.0 || {
              echo "Error rate elevated — swapping back"
              az webapp deployment slot swap \
                --name orders-api-prod --resource-group rg-orders-prod \
                --slot staging --target-slot production
              exit 1
            }
          displayName: Post-swap verification
```

**Why the swap is better than deploying to production directly:**
- **No cold start for users.** The slot is already warmed; the swap triggers a warm-up against the slot before routing changes.
- **Instant rollback** — swap back. Seconds, not a redeploy.
- **A real pre-production test** against production configuration, on production infrastructure.

**The details that matter:** mark environment-specific settings as **slot settings** (they stay with the slot rather than swapping), and configure `WEBSITE_SWAP_WARMUP_PING_PATH` so the platform warms the app before completing the swap.

## Canary on Azure App Service

```bash
# Route 10% of traffic to the staging slot
az webapp traffic-routing set \
  --name orders-api-prod --resource-group rg-orders-prod \
  --distribution staging=10

# Watch, then increase
az webapp traffic-routing set --distribution staging=50
# Then swap, or reset:
az webapp traffic-routing clear --name orders-api-prod --resource-group rg-orders-prod
```

Clients are sticky via the `x-ms-routing-name` cookie, so a user doesn't flip between versions mid-session. For finer control — geography, headers, weighted backends — use **Azure Front Door** or **Application Gateway** in front of two App Services.

## Choosing

| Strategy | Use when | Cost / drawback |
|---|---|---|
| **runOnce** | Non-prod; stateless apps with fast rollback; low-risk changes | Brief exposure of all users to a bad release |
| **Blue-green (slots)** | The default for App Service production | Double resources briefly; DB must support both versions |
| **Canary** | High-risk changes, large user base, ML/algorithm changes you need to measure | Needs good metrics and traffic-splitting infrastructure; both versions live at once |
| **Rolling** | VM/VMSS or AKS fleets | Both versions live during rollout; slower |
| **Feature flags** | Decoupling *release* from *deploy* | Flag debt; needs a flag management discipline |

## Feature flags — the point worth making

The most valuable answer here reframes the question:

> "Deployment strategy controls *infrastructure* risk. Feature flags control *feature* risk, and they're often the better tool. With Azure App Configuration feature flags, I deploy the new code dark to 100% of instances, then enable the feature for 1% of users, then 10%, then everyone — and turning it off is a config change, not a deployment. That gives me canary semantics without traffic-splitting infrastructure, and it lets me roll back a feature in seconds while leaving the deployment in place."

```csharp
builder.Configuration.AddAzureAppConfiguration(options => options
    .Connect(new Uri(endpoint), new DefaultAzureCredential())
    .UseFeatureFlags(flags => flags.SetRefreshInterval(TimeSpan.FromSeconds(30))));

builder.Services.AddFeatureManagement().AddFeatureFilter<TargetingFilter>();
```

```csharp
if (await _featureManager.IsEnabledAsync("NewPricingEngine"))
    return await _newPricing.CalculateAsync(request, ct);

return await _legacyPricing.CalculateAsync(request, ct);
```

**And the constraint that limits all of these:** none of them help if the *database* schema isn't backward-compatible. Blue-green with a breaking migration means the blue slot breaks the moment you migrate. Expand/contract migrations are the prerequisite for any of this to work.

@id ado-branching-policies
@level mid
@tags branching, pull-requests, branch-policies
@source extra
@q What branching strategy and branch policies would you use in Azure DevOps?
@short Trunk-based development with short-lived feature branches and PRs into main, protected by build validation, required reviewers and linked work items. Release branches only if you must support multiple versions in production. Long-lived develop/feature branches create merge pain without buying much.
@a
## The strategies

**Trunk-based / GitHub Flow** — what I'd recommend for most teams:

```
main ──●──●──●──●──●──●──▶  always deployable
        \        /
         ●──●──●            feature/ORD-142-idempotency  (1–3 days)
```

- Short-lived branches (hours to a few days), merged via PR
- `main` is always releasable; every merge can deploy
- Incomplete work hidden behind feature flags, not behind long branches

**GitFlow** — `develop`, `release/*`, `hotfix/*`, `feature/*`:

Heavier. Justified when you ship versioned software to customers who upgrade on their own schedule (desktop apps, on-prem products, SDKs). For a continuously deployed web service it mostly adds merge overhead and a second integration branch that drifts.

**Release branches with trunk-based** — the middle ground I'd actually use for a service with a formal release cadence:

```
main ──●──●──●──●──●──●──●──▶
           \
            release/1.4 ──●──▶   cherry-pick hotfixes here, merge back to main
```

## The policies that matter

Configure on `main` under **Repos → Branches → Branch policies**:

**1. Require a minimum number of reviewers**
- 1–2 reviewers; 1 is realistic for most teams
- ✅ **Reset votes when new changes are pushed** — otherwise someone approves, the author pushes something different, and it merges unreviewed
- ❌ Don't allow requestors to approve their own changes
- ✅ Prohibit the most recent pusher from approving

**2. Build validation** — the real CI gate
```yaml
pr:
  branches:
    include: [main]
```
Set the policy to **required**, with "Build expiration: immediately when main is updated" so a PR can't merge on a stale build after main has moved.

**3. Check for linked work items** — traceability from deployed code back to a requirement. Auditors ask; also genuinely useful during incidents.

**4. Check for comment resolution** — required, so review comments can't be ignored.

**5. Automatically included reviewers by path** — this one's underused and high value:
```
/src/**/Migrations/*    → database team (required)
/azure-pipelines.yml    → platform team (required)
/src/**/Security/*      → security champions (required)
/terraform/**           → platform team (required)
```

**6. Limit merge types.** Pick one and be consistent:
- **Squash merge** — one commit per PR, linear clean history. My default; branch-level noise disappears and `git bisect` works well.
- **Rebase and fast-forward** — linear history preserving individual commits.
- **No fast-forward (merge commit)** — preserves branch topology; noisier.

**7. Status checks** from external services — SonarCloud quality gate, security scans.

## Naming and workflow conventions

```
feature/ORD-142-add-idempotency-key
bugfix/ORD-198-null-reference-in-pricing
hotfix/ORD-205-payment-timeout
release/1.4
```

Prefixing with the work item id makes the link between branch, PR, commit and deployment automatic — and Azure DevOps will auto-link if you reference `#142` in the commit message.

## Enforcing the pieces policies can't

**Commit message conventions** via a server-side hook or a PR check, enabling automatic changelog generation and semantic versioning:

```
feat(orders): add idempotency key support
fix(pricing): handle null discount code
chore(deps): bump Npgsql to 9.0.2
```

**Keep PRs small.** No policy enforces this, but it's the highest-leverage practice: a 200-line PR gets a real review, a 2,000-line PR gets a rubber stamp. If a change must be large, split it into a stack of PRs.

## Where I'd land in an interview

> "Trunk-based with short-lived branches and squash merges into a protected `main`, plus feature flags so incomplete work can ship dark. Policies: required build validation with immediate expiration, one or two reviewers with votes reset on push, linked work items, comment resolution, and path-based required reviewers for migrations and pipeline files.
>
> I'd only add release branches if we had to support more than one version in production simultaneously. The reason I avoid GitFlow for services is that long-lived branches defer integration pain rather than removing it — you find out about conflicts and behavioural clashes at the worst possible moment. Feature flags solve the same 'not ready to release' problem without the merge cost."

@id ado-microservices-deployment
@level architect
@tags microservices, aks, container-apps, deployment
@source docx
@q How would you deploy microservices, and which Azure services would you choose?
@short Container Apps for most .NET microservices — managed Kubernetes semantics without the cluster overhead, with scale-to-zero, KEDA and Dapr. AKS when you need full Kubernetes control or have platform expertise. App Service for a small number of always-on HTTP services.
@a
## The hosting options compared

| | App Service | Container Apps | AKS | Azure Functions |
|---|---|---|---|---|
| **Abstraction** | PaaS web apps | Managed serverless containers | Full Kubernetes | Serverless functions |
| **Ops burden** | Lowest | Low | **Highest** | Lowest |
| **Scale to zero** | ❌ | ✅ | ⚠️ (with KEDA + node autoscale) | ✅ |
| **Event-driven scaling** | Limited | ✅ KEDA built in | ✅ KEDA (you install it) | ✅ native |
| **Service mesh / mTLS** | ❌ | ✅ built-in mTLS, Dapr | ✅ Istio/Linkerd | ❌ |
| **Kubernetes API access** | ❌ | ❌ | ✅ | ❌ |
| **Sidecars, DaemonSets, CRDs** | ❌ | limited | ✅ | ❌ |
| **Cost at low volume** | Medium (always on) | **Low** (scale to zero) | High (control plane + nodes) | Lowest |
| **Cost at high steady volume** | Medium | Medium | **Lowest** (dense packing) | Can be highest |
| **Team skill needed** | .NET | .NET + containers | .NET + Kubernetes | .NET |

## What I'd choose, and why

**Azure Container Apps for most .NET microservice estates.** It gives you the parts of Kubernetes that teams actually use — revisions, traffic splitting, autoscaling on HTTP/queue depth, internal service discovery, mTLS between services, Dapr for pub/sub and state — without anyone having to operate a cluster, patch nodes, or debug an ingress controller at 2am.

```yaml
# Container Apps deployment
- task: AzureContainerApps@1
  inputs:
    azureSubscription: sc-orders-prod
    containerAppName: orders-api
    resourceGroup: rg-orders-prod
    imageToDeploy: $(acrName).azurecr.io/orders-api:$(version)
    targetPort: 8080
    ingress: internal              # only reachable from inside the environment
```

```bicep
resource ordersApi 'Microsoft.App/containerApps@2024-03-01' = {
  name: 'orders-api'
  properties: {
    managedEnvironmentId: containerAppEnvironment.id
    configuration: {
      ingress: { external: false, targetPort: 8080, transport: 'auto' }  // auto enables HTTP/2 + gRPC
      registries: [{ server: '${acrName}.azurecr.io', identity: 'system' }]
    }
    template: {
      containers: [{
        name: 'orders-api'
        image: '${acrName}.azurecr.io/orders-api:${version}'
        resources: { cpu: json('0.5'), memory: '1Gi' }
        probes: [
          { type: 'Liveness',  httpGet: { path: '/health/live',  port: 8080 } }
          { type: 'Readiness', httpGet: { path: '/health/ready', port: 8080 } }
        ]
      }]
      scale: {
        minReplicas: 1        // 0 for genuinely bursty workers; 1 avoids cold-start on HTTP
        maxReplicas: 30
        rules: [
          { name: 'http', http: { metadata: { concurrentRequests: '50' } } }
          {
            name: 'queue'
            custom: {
              type: 'azure-servicebus'
              metadata: { queueName: 'orders', messageCount: '20' }
              auth: [{ secretRef: 'sb-connection', triggerParameter: 'connection' }]
            }
          }
        ]
      }
    }
  }
  identity: { type: 'SystemAssigned' }   // managed identity — no secrets
}
```

**AKS when** you genuinely need it: existing Kubernetes expertise on the team, a requirement for specific operators/CRDs, sidecars beyond what Container Apps allows, multi-cloud portability as a hard constraint, or very high steady-state volume where dense bin-packing meaningfully cuts cost. AKS is a good platform and a real ongoing commitment — node pool upgrades, CNI choices, ingress, cert management, RBAC, and cluster autoscaler tuning are somebody's job.

**App Service when** you have a handful of always-on HTTP services and no containerisation appetite. Deployment slots, easy custom domains and certificates, and the simplest operational story.

**Azure Functions when** the workload is genuinely event-driven and spiky — queue processors, webhook receivers, scheduled jobs, blob triggers.

**Mixing is normal and correct:** synchronous APIs on Container Apps, background processors as Functions, and a legacy service left on App Service until it's worth moving.

## The supporting services

| Concern | Service |
|---|---|
| **Container registry** | Azure Container Registry (Premium for geo-replication + private endpoints) |
| **Async messaging** | Service Bus (queues/topics, ordering, sessions, DLQ) |
| **Event streaming** | Event Hubs (high-throughput telemetry), Event Grid (reactive Azure events) |
| **API gateway** | API Management (external, with policies) or Container Apps ingress (internal) |
| **Edge / WAF / global routing** | Azure Front Door |
| **Secrets** | Key Vault + managed identity |
| **Configuration + feature flags** | App Configuration |
| **Observability** | Application Insights + Log Analytics, OpenTelemetry from the apps |
| **Data** | Azure SQL / PostgreSQL Flexible Server per service; Cosmos DB where the access pattern fits |
| **Caching** | Azure Cache for Redis (or Managed Redis) |

## The pipeline shape for many services

The organisational question matters as much as the technology:

```
repos/
  orders-service/     azure-pipelines.yml  ──▶ builds + deploys ONLY orders
  pricing-service/    azure-pipelines.yml
  shipping-service/   azure-pipelines.yml
  platform-templates/ (protected)  ──▶ shared extends templates
  infrastructure/     (Bicep/Terraform, deployed separately)
```

**Independent deployability is the point of microservices** — a pipeline that deploys all 12 services together has recreated a distributed monolith with extra network calls. One pipeline per service, each independently releasable.

For a monorepo, use **path filters** so a change to one service doesn't rebuild everything:

```yaml
trigger:
  branches: { include: [main] }
  paths:
    include: [src/Orders/*, shared/Contracts/*]
```

And use the **`extends` template pattern** so 12 pipelines share one governed definition rather than 12 divergent copies.

## What I'd raise unprompted

**Deploy infrastructure separately from applications.** Bicep/Terraform in its own pipeline with its own approvals; application pipelines only push code. Conflating them means every app deploy has permission to delete a database.

**Contract testing between services.** Independent deployment only works if you know you haven't broken a consumer. Pact or consumer-driven contract tests in each service's pipeline catch that at build time instead of in production.

**Distributed tracing from day one.** With 12 services, "the API is slow" is unanswerable without end-to-end traces. OpenTelemetry with W3C trace-context propagation into Application Insights, configured before you need it.

**Don't start with microservices.** If asked to design a greenfield system, the honest senior answer is a **modular monolith** with clear internal boundaries, extracted into services only where you have a demonstrated need — independent scaling, independent release cadence, or team autonomy at a scale that justifies the operational cost. Saying this shows judgment rather than résumé-driven architecture.

@id ado-iac
@level senior
@tags bicep, terraform, infrastructure-as-code
@source extra
@q How do you manage Azure infrastructure as code, and how does it fit into your pipelines?
@short Bicep for Azure-only estates, Terraform for multi-cloud or where you want state-based planning across providers. Deploy it from a separate pipeline with its own approvals, run what-if/plan as a review artifact, and never let the application pipeline provision infrastructure.
@a
## Bicep vs Terraform

| | Bicep | Terraform |
|---|---|---|
| **Scope** | Azure only | Multi-cloud + many providers |
| **State** | Azure Resource Manager holds it | A state file you must store and lock |
| **Preview** | `what-if` | `plan` (generally more accurate) |
| **Day-1 resource support** | Immediate — it's ARM | Lags slightly behind Azure releases |
| **Deleting resources** | Only in `Complete` mode (risky) | Explicit in the plan |
| **Language** | Purpose-built DSL, transpiles to ARM | HCL |
| **Modules** | Registry / local / ACR | Registry / git |
| **Cost** | Free | Free (OSS); paid for Terraform Cloud |

**Bicep** if you're Azure-only: no state file to manage or corrupt, immediate support for new resource types and properties, and it's a first-class Microsoft tool. **Terraform** if you span clouds, already have Terraform expertise, or want `plan` output that reliably includes deletions.

## Bicep with a pipeline

```bicep
// main.bicep
targetScope = 'resourceGroup'

@description('Environment short name')
@allowed(['dev', 'test', 'prod'])
param environment string

param location string = resourceGroup().location

@secure()
param sqlAdminObjectId string

var namePrefix = 'orders-${environment}'
var isProd = environment == 'prod'

module appServicePlan 'modules/app-service-plan.bicep' = {
  name: 'plan-deploy'
  params: {
    name: 'asp-${namePrefix}'
    location: location
    sku: isProd ? 'P1v3' : 'B1'
    zoneRedundant: isProd
  }
}

module webApp 'modules/web-app.bicep' = {
  name: 'app-deploy'
  params: {
    name: 'app-${namePrefix}'
    location: location
    serverFarmId: appServicePlan.outputs.id
    keyVaultName: keyVault.outputs.name
    // Slots only where they're useful
    createStagingSlot: isProd
    appSettings: {
      'ASPNETCORE_ENVIRONMENT': isProd ? 'Production' : 'Development'
      'APPLICATIONINSIGHTS_CONNECTION_STRING': appInsights.outputs.connectionString
    }
  }
}

module keyVault 'modules/key-vault.bicep' = {
  name: 'kv-deploy'
  params: {
    name: 'kv-${namePrefix}'
    location: location
    enablePurgeProtection: isProd     // irreversible — only where required
    // Grant the web app's managed identity read access
    secretsReaderPrincipalIds: [webApp.outputs.principalId]
  }
}

output webAppName string = webApp.outputs.name
output webAppPrincipalId string = webApp.outputs.principalId
```

```yaml
# infrastructure-pipeline.yml — SEPARATE from the app pipeline
trigger:
  branches: { include: [main] }
  paths: { include: [infrastructure/*] }

stages:
- stage: Validate
  jobs:
  - job: Lint
    steps:
    - script: az bicep build --file infrastructure/main.bicep
      displayName: Compile Bicep
    - script: az bicep lint --file infrastructure/main.bicep
      displayName: Lint

    # PSRule adds Azure Well-Architected checks — a genuinely useful gate
    - task: ps-rule-assert@2
      inputs:
        inputType: repository
        modules: PSRule.Rules.Azure

- stage: Plan
  dependsOn: Validate
  jobs:
  - job: WhatIf
    steps:
    - task: AzureCLI@2
      displayName: what-if
      inputs:
        azureSubscription: sc-infra-prod
        scriptType: bash
        scriptLocation: inlineScript
        inlineScript: |
          az deployment group what-if \
            --resource-group rg-orders-prod \
            --template-file infrastructure/main.bicep \
            --parameters infrastructure/params/prod.bicepparam \
            --result-format FullResourcePayloads \
            > whatif.txt
          cat whatif.txt
    # Publish the diff so an approver can actually read it before saying yes
    - publish: whatif.txt
      artifact: whatif-prod

- stage: Apply
  dependsOn: Plan
  jobs:
  - deployment: ApplyProd
    environment: orders-prod-infra    # separate environment, separate approvers
    strategy:
      runOnce:
        deploy:
          steps:
          - task: AzureCLI@2
            inputs:
              azureSubscription: sc-infra-prod
              scriptType: bash
              scriptLocation: inlineScript
              inlineScript: |
                az deployment group create \
                  --resource-group rg-orders-prod \
                  --template-file infrastructure/main.bicep \
                  --parameters infrastructure/params/prod.bicepparam \
                  --mode Incremental
```

## The practices that matter

**1. Separate infrastructure and application pipelines.** Different change cadence, different blast radius, different approvers, different identities. The application deployment identity should have `Website Contributor` on one resource group — not the ability to create or delete resources.

**2. Publish the `what-if` / `plan` as a reviewable artifact.** An approval on a production infrastructure change is meaningless if the approver can't see what will change. This is the single most valuable practice here.

**3. `Incremental` mode, essentially always.** `Complete` mode **deletes** any resource in the resource group not present in the template. It's occasionally the right tool for enforcing drift-free state; it is also how people accidentally delete a database.

**4. Parameter files per environment, one template.**

```bicep
// params/prod.bicepparam
using '../main.bicep'
param environment = 'prod'
param sqlAdminObjectId = '...'
```

Divergent templates per environment defeats the purpose — the point is that prod differs from dev only in parameters.

**5. Never put secrets in templates or parameter files.** Reference Key Vault:

```bicep
resource kv 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: 'kv-orders-prod'
}

module app 'modules/web-app.bicep' = {
  params: {
    // Resolved at deployment time by ARM; never appears in the template or logs
    someSecret: kv.getSecret('ThirdPartyApiKey')
  }
}
```

**6. IaC should provision identities and role assignments too.** The managed identity, its Key Vault access policy, and its RBAC assignments belong in the template — otherwise your "infrastructure as code" produces resources that need manual permission clicks to actually work.

**7. Detect drift.** Someone will change something in the portal during an incident. A scheduled pipeline running `what-if` against production and failing if there's a diff turns silent drift into a visible alert.

```yaml
schedules:
- cron: "0 6 * * *"
  displayName: Daily drift check
  branches: { include: [main] }
  always: true
```

**8. Terraform state, if you use Terraform:** remote backend in Azure Storage with blob leasing for locking, one state file per environment, and never in source control.

```hcl
terraform {
  backend "azurerm" {
    resource_group_name  = "rg-tfstate"
    storage_account_name = "sttfstateorders"
    container_name       = "tfstate"
    key                  = "prod.terraform.tfstate"
    use_azuread_auth     = true    # managed identity, no storage key
  }
}
```

> "I'd use Bicep for an Azure-only estate because there's no state file to manage and new resource properties are available immediately. The pipeline discipline matters more than the tool though: infrastructure in its own pipeline with its own approvers, `what-if` published as an artifact so approval is informed, `Incremental` mode, one template with per-environment parameter files, and a scheduled drift check. And role assignments live in the template — otherwise the deployment produces resources that need someone clicking in the portal to actually function."
