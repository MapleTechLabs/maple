# Infrastructure notes

Operational reference for the Alchemy stack (`alchemy.run.ts`, the per-app Worker modules
and factories, and `packages/infra`). Stack files keep only the rationale a reader needs in
order not to break the code; incidents, measurements and retired designs live in
`docs/infra-history.md`.

## The AI Worker (`maple-ai`)

`apps/ai` hosts every agent surface: the MCP transport and its tools, and the `ChatSession`
Durable Object, which runs every investigation (its autonomous pass and the follow-up
conversation on its page), pull request review, and the Slack/Discord bot's threads.
Those paths stay on api's hostname, so the OAuth issuer and the RFC 8707 resource identifiers
never move off api's origin. On deployed stages maple-ai claims them as zone routes on that
hostname (`@maple/infra/ai-routes`), which Cloudflare runs ahead of api's custom domain, so a
`/mcp` call never wakes an api isolate. Where no route exists (dev stages, api's workers.dev URL)
`apps/api` forwards the same paths over its service binding, and the security audit's writes
always go that way, since a route cannot match a method.

Two things a future change here needs to know:

- **The `ChatSession` class carries `transferredFrom: "api"`.** Dropping a locally hosted
  Durable Object class while keeping a cross-script reference is the shape that destroys a
  namespace, and alchemy refuses it before uploading. The property is inert once a stage
  has transferred, so it stays.
- **A Workflow has no equivalent.** Moving one to a new script mints a new physical
  workflow and orphans in-flight runs. `ClickHouseSchemaApplyWorkflow` stays on `api`.

## Layout

Alchemy is pinned to `2.0.0-beta.88` across the workspace. Providers now come from
`@alchemy.run/cloudflare`, `@alchemy.run/aws`, `@alchemy.run/neon` and
`@alchemy.run/planetscale`; core APIs still come from `alchemy`. Direct Distilled
dependencies share credential services with those providers. Test helpers
(`Core`, `Vitest`) come from `@alchemy.run/test`.
The split Cloudflare and AWS patches retain Maple's unchanged observability-destination
resume path and CloudTrail/Config propagation retries. Check both Bun source imports and
Node compiled imports when rebasing these patches: declaration checks do not parse source.

- `alchemy.run.ts`: the root stack. Provides `MapleStack` (stage, region, domains, public
  URLs, the `bun dev` blocks, the prd database branch) once, yields one module per app, and
  returns the deploy summary (also emitted as GitHub step outputs).
- `apps/<app>/src/worker.ts`: a Worker as one module. It is the alchemy Worker class the
  root yields, whose props are an Effect over `MapleStack`, and the bundle alchemy deploys
  (`api`, `ai`, `alerting`, `chat-bot`, `electric-sync`, `web`, `landing`, `local-ui`; see
  "Single-module Workers" below).
- `apps/<app>/alchemy.run.ts`: a `create*` factory for the apps that are not Workers
  (`ingest`, `electric` on ECS), owning that app's resources and nothing else's. `sandbox`
  also keeps its declaration here, because its `src/worker.ts` must stay a plain bundle
  entry (see "The sandbox Worker" below). The one api resource the ingest gateway shares
  (the replay bucket) is `packages/infra/src/cloudflare/replay-blobs.ts`.
- `packages/infra`: stage/region/domain/naming logic, the shared deploy-time env groups, and
  the few resources several Worker modules bind.
    - `region.ts`: `MapleRegion` (`us` | `eu`), the one axis both clouds key on. See
      "Regions" below.
    - `cloudflare/stage.ts`: `MapleStage`, `parseMapleDeployment` (stage and region off the
      alchemy stage string), domains, worker names, placement, storage jurisdiction,
      Hyperdrive resolution. Pure functions, unit-tested, no cloud calls.
    - `cloudflare/stack.ts`: `MapleStack`, what the root stack tells the Worker classes.
    - `cloudflare/observability.ts`: the Workers Observability destinations, declared once
      and yielded from every module that binds them (alchemy registers a resource by id, so
      a second yield returns the first's).
    - `aws/stage.ts`: AWS region, naming, EC2 and task sizing, Cloud Map, and which stages
      get an ingest fleet, a collector or Electric.
    - `aws/acm-dns-validation.ts` (`@maple/infra/acm`): ACM validation through the
      Cloudflare zone, and `publishProxiedCname` for each ALB's public hostname.
    - `env.ts`: the deploy-time env primitives and the shared groups the Workers spread.
    - `cloudflare/maple-db.ts`: `MAPLE_DB` in the stage's flavor (`MapleDb`, yielded from a
      Worker's init, or `mapleDbEnv` from its props). The runtime read of the binding
      (`readMapleDbBinding`) is in `worker-runtime.ts`.
    - `config-helpers.ts`, `cloudflare/worker-runtime.ts`, `cloudflare/workers-cache.ts`:
      the _runtime_ (in-Worker) side, each behind its own subpath export so a Worker bundle
      never reaches the deploy graph through `./cloudflare`. `worker-runtime.ts` is the
      `WorkerEnvironment` tag (alchemy's key, typed `Record<string, unknown>`),
      `workerEnvLayer(env)`, the env plus its `ConfigProvider` for a graph built over one
      env record, and `dischargeRuntimeContext`. Nothing reaches for `cloudflare:workers`.

**Read deploy-time config through `@maple/infra/env`, not `process.env`.** Alchemy resolves
config through a ConfigProvider built as `fromDotEnv(--env-file ?? ".env")` **orElse**
`fromEnv()` (`alchemy/Util/ConfigProvider.ts`), and never copies the file-sourced values
into `process.env`. A `process.env` read therefore silently ignores `.env` and
`--env-file`. It does so _selectively_: alchemy's own settings (`CLOUDFLARE_ACCOUNT_ID`,
`CI`, …) still pick them up, so half the deploy sees the file and half does not. `Config`
also reports every missing key in one pass instead of throwing on the first, and keeps the
failure in the typed error channel. `packages/alchemy-maple`'s `MapleEnvironment` is the
same pattern inside a provider. The runtime Worker env schemas use
`@maple/infra/config-helpers`, which `env.ts` builds on.

## Regions: one stack, one instance per deploy

A geographic instance is the whole stack (every Worker, the ingest fleet, Electric, the
replay bucket, the chat Durable Object) deployed against that instance's own Tinybird
workspace, application database and secrets. There is no per-org routing anywhere. An org's
region is the instance it was created on, and an EU hostname cannot reach a US resource
because the EU Workers are bound to none. Plan and rationale: `docs/eu-region-plan.md`.

- **The alchemy stage string carries the region.** `prd` is the US instance and `prd-eu`
  the EU one (`dev_makisuo-eu` is a dev stage of it; PR previews are US-only). Alchemy keys
  its state by stage, so the two instances never plan against each other's resources, and
  nothing has to set a second variable in lockstep. `parseMapleDeployment` is the one
  parser. `MapleStack` carries `region` to every Worker module.
- **`us` is unsuffixed** everywhere (Worker names, AWS names, hostnames), so adding `eu`
  renamed nothing: `maple-api` / `maple-api-eu`, `app.maple.dev` / `app.eu.maple.dev`,
  `maple-ingest` / `maple-ingest-eu`. `regionSuffix` in `region.ts` is the single rule.
- **Placement is a hint, jurisdiction is a pin.** `resolveWorkerPlacement` steers each
  instance's Workers beside its own database (us-east-1 / eu-central-1), best effort.
  `resolveStorageJurisdiction` puts the EU instance's R2 bucket and its Durable Objects in
  Cloudflare's `eu` jurisdiction, which is a hard storage guarantee on every plan. The DO
  jurisdiction is a property of the object id, so it is applied where ids are minted
  (`chatSessionStub`, reading the stack-derived `MAPLE_REGION`), not on the binding.
  Regional Services, the contractual execution guarantee, is an Enterprise add-on the
  account does not carry. The residency claim says so.
- **Shared apps stay on `us`.** The marketing site and the local-mode SPA hold no customer
  data and there is one `maple.dev`, so `profile.deploys.sharedApps` keeps them off the EU
  deploy.
- **Secrets** come from a per-instance Infisical environment (`prod`, `prod-eu`) holding the
  same variable names with that instance's values. Which deployable may bind which secret is
  declared in `packages/infra/src/secrets.ts` and enforced where the stack reads config
  (`withSecretGuard` in `alchemy.run.ts`, `packages/infra/src/secret-guard.ts`). A secret's
  `environments` also bounds where it may live: a deploy whose environment holds one outside
  that list fails, and `bun run secrets:drift` checks all four environments, including dev
  or preview holding a prd value. The deploy process itself sees its whole environment, so
  everything in `preview` is readable by the code of any PR with a preview label. `deploy-prd-instance.yml` picks the
  environment, the stage and the AWS region from one `region` input, and the stack refuses
  an `AWS_REGION` that disagrees with the stage. The EU deploy is opt-in through the
  `MAPLE_DEPLOY_EU` repository variable until its accounts exist.
- **EU prd declares its Hyperdrive configs; US prd looks its own up.** `database` in
  `resolveMapleProfile` is `"declared"` on EU: the deploy declares `Planetscale.PostgresRole` +
  `Cloudflare.Hyperdrive.Connection` pools sized from `profile.dbPools` (`api`, `alerting`). On US it is
  `"ref"`: the dashboard-managed configs, by id (`resolveHyperdriveRefId`). Both adopt `main`, and
  the Workers bind theirs via `mapleDbEnv`.
- **AI on the EU instance goes through OpenRouter's EU endpoint** (`eu.openrouter.ai`,
  `apps/ai/src/platform/Llm.ts`, #1052). Workers AI has no region pin, so
  `MAPLE_LLM_PROVIDER` stays unset there.

## Production access from a laptop

A developer machine holds no path to production that the deploy workflow does not.

- **Production deploys run in CI.** `bun run alchemy:deploy:prd` runs
  `scripts/prd-deploy-guard.ts` first, which refuses unless `CI=true` and
  `GITHUB_ACTIONS=true`. Break glass, in an incident only, with
  `MAPLE_PRD_DEPLOY_BREAK_GLASS="<reason>"`: the deploy prints a loud warning with the reason,
  and the person running it tells the team.
- **Sign-in helpers are development only.** `scripts/dev-signin.ts` and
  `apps/ios/scripts/measure-latency.sh` mint tickets with a `sk_test_` key and refuse a live
  one, so neither can sign in as a production user.
- **Tokens stay out of `ps` and the terminal.** The Tinybird scripts hand `tb` its token as
  `TB_TOKEN`, and a local `tinybird-pr-branch.ts up` writes the branch env to an owner-only
  file instead of printing it.
- **Impersonation is audited.** A Clerk session that carries an `act` claim (someone signed
  in as a member) resolves with `tenant.impersonation` set. The session paths of
  `SessionAuthorizationLive`, `ApiAuthorizationLive` and `ApiAuthorizationV2Live` write one
  `auth.impersonation` audit entry per session per isolate, naming the impersonator and the
  session. Impersonated sessions may write with the member's own role; their other entries name
  the member, and this entry ties the session to the impersonator. MCP and chat sessions in
  `apps/ai` write no `auth.impersonation` entry yet, and an entry whose delivery fails is not
  retried for that session in the same isolate.

## Local dev: one `alchemy dev` stack

`bun dev` (`scripts/dev.ts`) runs the whole local stack as a single `alchemy dev`:

```bash
bun dev             # everything
bun dev api web     # a subset of: api, ai, alerting, chat-bot, electric-sync, web, landing, ingest, local-ui, scraper
```

The Workers (**api, ai, alerting, chat-bot, electric-sync, web**) are served by alchemy's
local runtime from the same Worker classes that deploy them. web is a vite-source Worker,
so alchemy runs its vite dev server itself. Everything else (landing and local-ui as
vite/astro dev servers, ingest via `cargo run`, and the scraper) runs as a `Command.Dev`
child of the same stack (`DEV_PROCESS_APPS` in `@maple/infra/dev-urls`). Each child is that
app's own `dev` script, started by `createDevProcess` in `alchemy.run.ts`, kept alive across
stack restarts, and stopped with the stack. `Command.Dev` is a no-op on a deploy, so this is
dev-only by construction. The asset Workers' deploy shape (`Command.Build` plus an assets
Worker) never runs in dev.

Portless provides what alchemy's local runtime does not: named HTTPS hosts that several
worktrees share without anyone caring about ports. The routes are alchemy resources:
`Portless.Route` from `lib/alchemy-portless`, one per app the run serves (`serveWorker` and
the dev-process loop in `alchemy.run.ts`). A route reserves a loopback port, registers
`portless alias <hostname> <port>`, and removes the route again when it is torn down: with
the dev session, on a config change, or on `alchemy destroy`. Its `port` attribute feeds a
child process's `PORT` like any other Output. A Worker binds its port at plan time
(`Portless.workerDev`) and its route follows the Worker. The provider lives in alchemy's dev
sidecar, so a route survives a hot reload of the stack file.

**Ports are sticky, not pinned.** A route prefers a port derived from its identity (a hash
into 40000-49999; Workers use 50000-59999 so the two never collide). It walks forward if that
one is held (a second worktree running the same app), and only then takes an OS-chosen port.
So `api` lands on the same port run after run without anyone writing it down, and two
checkouts never fight over one. Linked worktrees get the branch-prefixed hostnames portless
itself produces (last branch segment, none for `main`: `fix-ui.api.localhost`). Each
non-Worker child is told its own name through `PORTLESS_URL`, which is how the vite/astro
configs find the api and ingest (`siblingUrl`).

What is left in `scripts/dev.ts` is a shim: `bun dev api web` becomes
`MAPLE_DEV_APPS=api,web`, then `alchemy dev`. A subset run still declares every resource (a
resource absent from the plan would be deleted from the account). It only leaves the other
Workers unserved (`dev: { mode: "external" }`) and starts no child process for them. The
stack hands the inter-app URLs to the Workers as env itself, so `.env.local` cannot override
them.

`isDevServer` (`ALCHEMY_DEV=true`, set by `alchemy dev`) switches the stack into this shape,
and `MAPLE_DEV_APPS` narrows it to the requested apps. Neither is stage-derived: a dev
_stage_ can still be deployed to the cloud, and a deploy is never partial.

Bindings, crons and exported classes come from the stack for dev and deploy alike; there are
no `wrangler.jsonc` files. `alchemy dev` runs each Worker's declared crons on their real
schedule, and `/cdn-cgi/handler/scheduled` triggers one on demand. Workers, KV, R2,
Hyperdrive, queues and consumers, Durable Objects, Workflows, rate limiters and `send_email`
(written as `.eml` files under `.alchemy/local/email/`) all come up `(local)`, with storage
under `.alchemy/local/`. The AI Gateway is declared on deployed stages only, since it has no
local emulation.

Gotchas:

- **The dev Hyperdrive origin must set `sslmode: "disable"`.** Alchemy defaults a local
  origin to `sslmode=prefer` (`Cloudflare/Hyperdrive/ConnectBinding.ts`). The driver then
  attempts TLS against the docker Postgres, which has SSL off, and every DB call 503s after
  the dial budget (`error.type = ConnectionError`; `CONNECT_TIMEOUT` under the old
  postgres.js driver). See `ManagedMapleDb`.
- **`MAPLE_OTEL_INGEST_KEY` is optional on dev stages only** (`selfObservabilityEnv`). The
  local stack resolves the same env contract as a deploy, and no developer has a real
  ingest key. Without the exemption the whole stack refuses to start over a key whose only
  job is exporting the Worker's own telemetry.
- Dev stacks run with `ALCHEMY_LOCAL_STATE=1`, so they never touch the account state store.
- `--env-file .env.local` is read once at start. A changed variable needs a restart.
- The children's logs share one terminal.
- A harness that cannot resolve `*.localhost` (the browser-verification preview) uses the
  sticky raw ports `bun dev` prints. `Portless.Route`'s `port` prop pins one outright.
- Ctrl-C stops the whole tree. The shim runs alchemy in its own process group and forwards
  the signal to the group, because alchemy's CLI is several node processes deep and a signal
  to any one of them stops nothing. The routes come off as alchemy tears the session down.
- If portless is not installed or its proxy is down, a route logs a warning and the app is
  reachable on `127.0.0.1:<port>` only. The inter-app URLs still name the `*.localhost`
  hosts, so start the proxy (`portless proxy start`) rather than work around it.

## Single-module Workers

A Worker is one module, `apps/<app>/src/worker.ts`: the alchemy Worker class the root stack
yields (`export default class Alerting extends Cloudflare.Worker<Alerting>()("alerting",
props, impl) {}`) and the bundle alchemy builds (`main: import.meta.url`). `props` is an
Effect that reads `MapleStack` (`@maple/infra/cloudflare`, provided once by the root from
`Alchemy.Stage`) and yields whatever other resources the Worker binds: its `Command.Build`,
the shared `ManagedMapleDb` or `WorkersObservabilityDestinations` (alchemy registers a
resource by id, so a second module yielding the same one gets the first's). `impl` runs once
per isolate on the first event and returns the handlers. No hand-written `export default
{ fetch }`, no factory arguments. A Worker that binds another (web's `API` service binding to
the api, which also carries the browser's same-origin `/_api/*` calls, api's and alerting's `AI_WORKER`) takes it as a service the root provides after
yielding it (`ApiWorker`, `AiWorker` in `@maple/infra/cloudflare`). A `Worker.ref` reads
stored state and cannot see a sibling the same deploy creates.

What each kind of Worker keeps beside the module:

- **org-eraser** serves no requests. Every ten minutes on production it drains `org_erasures`
  (a deleted org's conversations, replay objects and warehouse rows). It alone binds the replay
  bucket read-write and the warehouse delete token (`TINYBIRD_DELETE_TOKEN`), so no request
  Worker can delete either. It also empties the org's prefix in `migration-uploads`.

- **Crons** (`alerting`, `api`, `org-eraser`): `Cloudflare.Workers.cron(expression, handler)` in `impl`,
  under `CronEventSourceLive`, attaches the schedule at plan time and the listener at
  runtime. The source reports every fire as successful, so the platform's retry never
  engages. Nothing is lost: the ticks already log and swallow their own failures, the
  schedules re-fire, and the shell logs a failure outside a tick. alerting's ticks live in
  `src/scheduled.ts` behind a dynamic import, so the layer graph is off the startup path and
  out of the deploy process (where `impl` also runs), and the test imports it without a
  runtime. api's schedules are `src/worker/crons.ts`, with the tick bodies behind the same
  kind of dynamic import (`src/worker/modules.ts`). A cron fire is an event like any other:
  the bridge builds the telemetry into its scope and flushes after it, so the tick graph
  carries no tracer or logger of its own. One there would shadow the bridge's
  (`apps/alerting/src/worker-telemetry.test.ts` pins that a tick's spans export).
- **Queues** (`api`): `Cloudflare.Queues.consumeQueueMessages(queue, settings, handler)` in
  `impl`, under `Queues.EventSourceLive`, yields the `Consumer` resource at plan time and the
  listener at runtime (`src/worker/consumers.ts`, over the declarations in
  `src/resources/queues.ts`). Renaming a consumer's id needs `renamedFrom({ fqn })` from
  `alchemy/Rename` until every stage has deployed past it: alchemy then migrates the state
  row and plans a noop. Without it, the delete of the old row removes the physical consumer
  the new row had adopted.
- **Background telemetry** (`api`): queue batches and cron ticks run under their own SDK
  instance (`eventTelemetry` in `@maple/infra/worker-telemetry`, provided around the event),
  so `maple-vcs-sync` and `maple-planetscale-webhooks` keep their own service names.
  Background work sharing `maple-api` skewed its p99 to 32s (2026-09-04). The layer graphs
  those events build carry no tracer or logger of their own.
- **Durable Objects** (`ai`) **and Workflows** (`api`): alchemy's Effect-native forms,
  yielded from the init. `ChatSessionObject` (`apps/ai/src/chat/ChatSession.ts`) is
  `Cloudflare.DurableObject<Self>()("ChatSession", impl)` over the plain `ChatSession`
  class. The outer Effect resolves state and env. It also runs at plan time against a mock
  state, so it must not touch storage. The inner one builds the session and returns its
  methods as Effects, which alchemy's bridge runs per RPC call and hands back as-is. api
  and the other consumers bind it cross-script by class name.
  `ClickHouseSchemaApplyWorkflow` (`apps/api/src/workflows/*.ts`) is
  `Cloudflare.Workflow<Self>()(name, impl)` in the documented shape: the init resolves what
  the run needs, then returns an `Effect.fn` body. The body (`*.run.ts`) is an Effect on
  alchemy's step API. `durableStep` (`packages/backend-platform/src/platform/durable-step.ts`) is
  `Cloudflare.Workflows.task` over an Effect whose failure rejects the step, so Cloudflare
  retries it per config. The body reads `Database`, `Cloudflare.WorkerEnvironment` and
  `Cloudflare.WorkflowStep` as services. The class wraps a run in `withPgConnectionScope` +
  `DatabasePgLive` (one Postgres connection per run) and the run's own `eventTelemetry`
  (`maple-schema-apply`), which flushes when alchemy closes the run's scope. The Workflow is
  imported statically (check startup CPU with `apps/api/scripts/bench-startup-cpu.ts`). The
  yield is the
  whole declaration: the binding (named after the class, `ChatSession` or
  `ClickHouseSchemaApplyWorkflow`, which is what the services read off the env), the
  namespace, the physical workflow (`<worker>-<class>-<hash>`, alchemy's
  `makeWorkflowName`) and the generated entry's class export, with no hand-written entry. The
  only reference-form binding left is the cross-script `ChatSession` on the Workers that call it.
- **The chat-bot Worker** (`chat-bot`): chat-platform ingress, and the one Worker in the
  fleet with a **resident** Durable Object. `ConnectorSocket` (`src/socket/ConnectorSocket.ts`)
  holds one outbound WebSocket per socket-ingress connector in `@maple/chat-platform`'s
  registry, addressed by the connector's id. Hibernation covers only sockets the platform
  hands an object (`state.acceptWebSocket`). A socket the object dials itself keeps the
  object in memory for as long as it is open, so each socket connector costs one resident
  object. That is what an @mention costs on a platform that delivers mentions no other way.
  A platform that signs an HTTP webhook uses the same Worker's generic
  `POST /connectors/:connectorId/webhook` route and no Durable Object at all.

    A `* * * * *` cron is the start and recovery trigger. The Worker has no traffic of its
    own, so nothing would ever make a first request, and after a deploy or an eviction the
    next tick calls `ensureConnected` again. Between ticks the object's own alarm serves the
    connector's heartbeat, the reconnect backoff and a one-minute watchdog. A connector's
    fatal directive (a rejected credential, a permission the application was never granted)
    holds it down for six hours rather than forever, so fixing the credential is all a
    recovery needs.

    A second Durable Object, `ConnectorRelay` (`src/relay/ConnectorRelay.ts`), carries the
    turn a mention causes. There is one object per conversation, addressed by connector,
    workspace and channel. It resolves the org, claims a turn on maple-ai's `ChatSession` and
    streams the answer back into the conversation under its own `waitUntil`. An alarm every
    30s keeps it resident while it does, for the same reason the chat session arms one. It
    is a separate object because there is a single socket for the whole deployment: running
    turns there would either block the next frame behind a model run or pile every
    concurrent turn in the system into the object that holds the connection.

    The relay keeps two things in storage. The first is which conversations the bot opened
    itself, which is what lets a message that mentioned nobody still be answered there.
    `src/relay/conversation.ts` holds the whole rule: the conversation is the bot's own, its
    session has held a turn inside the last day, a human wrote the message, and it has text.
    The second is a checkpoint per turn it is relaying (`src/relay/settle.ts`): the turn's
    identity, the cursor it was claimed at and the refs of the platform messages posted for
    it, never what they say. An object evicted or redeployed mid-turn loses only the fiber
    rendering it, and the answer stops streaming. The keep-alive alarm wakes the fresh
    activation, which finds a checkpoint no fiber of its own holds. It leaves it until the
    turn's own `turn-end` is in the session's log (or the session runs nothing), then renders
    the final answer into the same messages in one pass (the ordinary driver: surplus
    messages emptied, a missing tail posted), then clears it. A checkpoint older than the
    session's own staleness ceiling plus a margin, one this build cannot decode, or one
    whose session cannot be reached is dropped. It costs one small storage write per
    platform message posted (not per edit), a delete per turn, and a prefix `list` per 30s
    alarm. Nothing new is resident.

    So the Worker binds, beyond its connector secrets: `ChatSession` cross-script on
    maple-ai; `MAPLE_DB` (the api's Hyperdrive config, one row per mention, read inside a
    connection scope that closes before the turn streams); `MAPLE_APP_BASE_URL` for the
    links a reply carries; and an optional `MAPLE_SHARE_TOKEN_HMAC_KEY`, without which a
    chart in a reply is relayed as text rather than as a picture.

    It takes **one public hostname on production instances** (`domains.chat`:
    `chat.maple.dev`, `chat.eu.maple.dev`). A webhook connector's platform is configured with
    a request URL inside the vendor's own application, and that URL has to keep working
    across deploys. That is what the custom domain buys; the socket half never needed one. A
    dev stage reaches the same route through portless. A PR preview gets no hostname and no
    connector config at all: a socket connector there would fight dev's bot session.
    The Worker is inert on a stage with no connector credentials. Every connector key is
    bound optional, and a connector without its configuration is skipped with one log line,
    so no socket is opened, the webhook route answers 503, and no turn is ever relayed.

    A connector whose install mints a credential per workspace (rather than using one
    deployment-wide secret) has it sealed into `chat_workspaces.credentials_{ciphertext,iv,tag}`,
    AAD-bound to `(org_id, connector, external_workspace_id)` (see `secret-encryption.md`).
    That is why chat-bot also binds `MAPLE_INGEST_KEY_ENCRYPTION_KEY` and
    `MAPLE_INGEST_KEY_DECRYPTION_KEYS`, optionally. Without it such a workspace fails
    its lookup and the mention goes unanswered, while every other connector runs normally.

- **The sandbox Worker** (`sandbox`): the one Worker in the fleet whose own module is its
  bundle entry. Its `Sandbox` Durable Object owns one container per repository per org and
  drives it through `ctx.container` (Sandbox SDK 1.0: the SDK no longer ships the class, only
  `DirectoryBackup`). Its one RPC method, `run`, takes the whole request, so the Worker makes
  one call per tool call. The deployed script must export that class and the SDK's
  `DirectoryBackupGateway` entrypoint. An Effect-native Worker cannot, because alchemy
  generates its entry (`makeEffectVirtualEntry`) and exports only the bridge classes it
  created. A plain module is used verbatim, so the exports in `apps/sandbox/src/worker.ts`
  are what bind, and the declaration lives in `apps/sandbox/alchemy.run.ts`. The container
  uses the `default` (fleet) scheduling policy: `durable_object` drops `maxInstances` and the
  per-stage `instanceType`, and switching needs a new application and DO namespace. The image is built
  from `apps/sandbox/image/Dockerfile`, which copies `sandbox-shim` from the
  `cloudflare/sandbox` tag matching the package version. It has no route and no
  hostname. maple-ai, whose agents run the sandbox tools, reaches it over a `SANDBOX`
  service binding, provided by the root as `SandboxWorker`. Every request carries
  `SANDBOX_INTERNAL_SERVICE_TOKEN`, deliberately not the shared `INTERNAL_SERVICE_TOKEN`,
  which lets its holder act as any organization.

    Only `prd` gets one (`profile.deploys.sandbox`); a PR preview's `sandbox_*` tools report
    unavailable. On a dev stage, `alchemy dev` would put a
    multi-gigabyte `docker pull` between every developer and `bun dev`.

    What runs inside is one full `git clone` per commit under `/workspace/maple/<sha>`, kept
    to the newest three. The clone is a **background process** the Worker polls, because a
    container request is capped well below what a cold clone of a real repository takes. A
    call that arrives first gets `SandboxRunCheckoutPending` and retries. One status script
    (`checkoutStatusScript`) reads the clone's state from `/var/lib/maple-clones/<sha>` (pid,
    exit code, stderr) and claims the clone with a `mkdir` when nobody has. A failed clone is
    reported once and cloned again on the next call. A command's timeout is coreutils
    `timeout`, which takes down everything the command started. The repository's bare mirror is
    archived to the `sandbox-mirrors` R2 bucket through `DirectoryBackup` and restored into a
    cold container before its first clone; the container never holds R2 credentials. The credential is a
    GitHub token minted for that one repository with read-only contents, passed in the clone
    process's environment and read by a git credential helper. It is never put in a command,
    because every process's arguments are readable by the account the agent's own commands
    run as, while a root process's environment is not. Commands run through a wrapper (`wrapCommand`): `env -i`
    with a fixed environment, `runuser` to an unprivileged account that does not own the
    tree, `unshare -n` for a network namespace with no egress, and each stream cut to the
    request's bound where it is produced. The command's real exit status and whether the
    namespace opened travel in a trailer, so a command exiting 97 is not mistaken for one
    that never ran.

    **`unshare -n` needs `CAP_SYS_ADMIN`, and whether Cloudflare's container runtime grants
    it is unverified.** Measured against the published image: under default container
    capabilities it fails and the wrapper refuses to run the command. With the capability
    added, the namespace opens and a lookup inside it is denied while the same lookup outside
    succeeds. If the platform withholds it, every sandbox command returns
    `SandboxRunIsolationUnavailable` and the tools are dead until the request stops asking
    for isolation. It fails closed, which is the intended direction, but it needs proving on
    a real deploy.

- **Assets** (`landing`, `local-ui`): the handler reads `Cloudflare.Workers.Request` and
  `env.ASSETS` and hands the web `Response` back through `HttpServerResponse.fromWeb`.
  landing's negotiation is a plain function in `src/handler.ts`, so a test can drive it
  without a runtime.
- **The application database** (`api`, `ai`, `alerting`, `pollers`, `security-audit`, `chat-bot`): on dev stages,
  `yield* MapleDb` in the init binds `MAPLE_DB` with
  `Hyperdrive.Connect(ManagedMapleDb)`. Everywhere else the props bind it through
  `mapleDbEnv`: dashboard configs looked up by id on US prd, declared per-pool configs on EU prd,
  and one shared config on the Neon branch for previews. `mapleDbEnv` also binds the migrated
  branch's name (`MAPLE_DB_BRANCH`), so Worker uploads wait for Drizzle migrations. The api's Workflow yields `MapleDb`
  too, from its outer phase. The root yields `ManagedMapleDb` first on dev stages so its
  `MAPLE_PG_URL` read happens outside any init, where alchemy's plan-time ConfigProvider
  would bind it as a secret. Every Postgres layer reads the `MapleDbConnection` port
  (`packages/backend-platform/src/platform/bindings.ts`), never the env.

**web** is a `Cloudflare.Website.Vite` Worker (`apps/web/src/worker.ts`). Alchemy owns its
vite build and its dev server, and the deployed entry is `src/worker-entry.ts`. Its props bind
the api Worker as `API`, handed over as `ApiWorker`. It carries no `WorkerTelemetry`.

Alchemy evaluates a Worker module in three places (the deploy process, `alchemy dev`, and
the deployed isolate). Two rules keep it honest about which one it is in:

- **Props are a plan-time Effect, guarded for the bundle.** The stage-derived props (`name`,
  `domain`, `env`, the portless `dev` block) read `MapleStack` (`@maple/infra/cloudflare`), a
  service the root stack provides once from `Alchemy.Stage`, so the module never imports
  portless or parses the stage itself. Alchemy also evaluates props inside the deployed
  bundle, where they are inert, so the props Effect returns early under
  `globalThis.__ALCHEMY_RUNTIME__`. Alchemy's bundler folds that to `true`, and the
  stack-side branch plus the `@maple/infra` modules only it reaches are dead-code-eliminated.
  Check by grepping the bundle under `.alchemy/bundles/electric-sync/` for a `maple.dev`
  hostname.
- **The app layer is built on the first request, not in init.** `impl` (init) also runs at
  plan time, and alchemy's plan-time ConfigProvider auto-binds every `Config` it sees read
  during init onto the Worker as a secret. That would override the explicit `env` contract
  (a PR preview's `ELECTRIC_URL` is derived, never the shared one). So the route graph is dynamic-imported
  and built once per isolate on the first `fetch` (`Effect.cached`), against a scope that is
  never closed. workerd has no isolate teardown, so nothing in the layer may need releasing.
- **The bridge serves the router and owns telemetry.** `fetch` is the `HttpRouter.toHttpEffect`
  handler as-is. The bridge renders its typed failures before its tracer runs
  (`RouteNotFound` becomes an Ok span with a 404; a defect becomes a 500, which the SDK
  records as an Error server span per OTel semconv), so no `orDie` sits on the request path.
  The one that did turned every 404 into an Error span.
  `apps/electric-sync/src/worker-bridge.test.ts` drives the real bridge path and pins all
  three outcomes. `apps/api/src/worker-bridge.test.ts` does the same for the api's liveness,
  preflight and graph-failure fast paths. Telemetry is one line on init,
  `Effect.provide(WorkerTelemetry({ serviceName }))` from `@maple/infra/worker-telemetry`, on
  the Workers that do work (api, ai, alerting, chat-bot, electric-sync). The asset Workers
  (landing, local-ui) deliberately have none: a server span per static page view is ingest
  volume spent observing a file read, and it would put the internal ingest key in a
  marketing site's env. Workers Observability covers their logs. `WorkerTelemetry` is the
  published `Maple.Telemetry` from `@maple-dev/alchemy/telemetry` (Maple's counterpart of
  alchemy's `Axiom.Telemetry` sugar) with Maple's own defaults. It registers the SDK's
  `requestLayer` with alchemy's `Telemetry.layer`, which builds it into each request scope
  and flushes after the response. There is no hand-rolled tracer, `waitUntil`, or flush
  shim. The key/endpoint bindings `Maple.Telemetry` can add stay off for our Workers:
  `selfObservabilityEnv(stage)` owns those, with the PR-preview rules.

The root stack imports the Worker modules, so the Alchemy-entrypoints typecheck
(`tsconfig.alchemy.json`) covers their runtime graphs and needs `@maple-dev/effect-sdk`
built first (`ci.yml`).

`apps/api/src/worker.ts` and `apps/ai/src/worker.ts` set rolldown
`strictExecutionOrder: false` so the DB module graph evaluates at script startup, not inside
the first Postgres call of each isolate. If chunking ever regresses into upstream #749
(`ScriptStartupError: Cannot access '<minified>' before initialization`), the deploy fails
loudly at upload: remove the override and warm the DB graph off the request path instead.

### The api Worker's layout (2026-09-07)

`apps/api/src/worker.ts` is the composition root only: props plus an init that reads as a
list of yields. What it composes lives beside it:

- `src/resources/*`: one file per resource the Worker binds, declared at module scope and
  inert until yielded (`queues.ts` and `env.ts` for the `Config`
  catalog). Stage-derived physical names come from `stageNamed` / `stageProps`
  (`@maple/infra/cloudflare`). They read alchemy's own `Stage`, one of the platform services
  a Worker's init may require (unlike `MapleStack`), behind the same `__ALCHEMY_RUNTIME__`
  guard as a Worker's props, because alchemy evaluates a resource's props Effect wherever it
  is yielded, the bundle included. A resource another app also yields lives in
  `@maple/infra/cloudflare` instead: the ingest factory yields `ReplayBlobs` to mint the
  gateway's writer token.
- `src/worker/*`: the runtime shell. `http.ts` (the lazily built route graph and `fetch`),
  `ai-forward.ts` (the forward to maple-ai), `crons.ts`, `consumers.ts`
  (`consumeQueueMessages` over the declarations, so no binding is read back off the host),
  `events.ts`, `modules.ts` (the dynamic imports), and `bindings.ts`.
- **Bindings are alchemy capabilities, read as Maple ports.** The init yields
  `Queues.WriteQueue(VcsSyncQueue)`, `R2.ReadBucket(ReplayBlobs)` and the
  `Cloudflare.RateLimit(...)`s (`worker/bindings.ts`). Each yield attaches the native
  binding at plan time, under the resource's logical id (so the queue and bucket bindings
  are `vcs-sync`, `replay-blobs`, …), and resolves it from the env in the isolate. The
  clients become the ports in `packages/backend-platform/src/platform/bindings.ts` (`VcsSyncQueueProducer`,
  `ApiV2RateLimit`, `ReplayBlobBucket`, `McpSessionStore`, …), which is what the services
  depend on. No service reads a binding off `WorkerEnvironment` by name any more, tests
  provide fakes, and a host without the binding (alerting, the CLI) provides nothing. The
  services that can degrade read the port through `Effect.serviceOption`. The clients'
  methods are colored with alchemy's `RuntimeContext`, a phantom that keeps them out of the
  init phase. The ports discharge it with `RuntimeContext.phantom`, as alchemy's own runtime
  helpers do.
- What stays on `env:`: `EMAIL` on prd, the cross-script `ChatSession` binding, the
  `AI_WORKER` service binding, and the stage partition the rate limiters key under.
  Alchemy's capabilities have no "bound on some stages" form, and the plan/runtime split
  makes a conditional yield lie on one side. `MAPLE_DB` is bound from the init (`MapleDb`,
  above) or the props (`mapleDbEnv`).
- The Worker env reaches a graph once, through the ports (`workerEnvLayer(env)` in
  `apiPorts`). The runtime modules (`vcs-sync-runtime.ts`, …) declare `WorkerEnvironment`
  and `ConfigProvider` as requirements and wire neither. A Durable Object or a Workflow run
  hands its own env record to the same helper.

## AWS: ingest, collector and Electric

The Rust OTLP gateway (`apps/ingest`) runs on an ECS EC2 fleet of Graviton c7gd instances,
one task per host in host networking, with the WAL on the local NVMe instance store. PR
previews run one t4g.small instead, with a 4 GiB WAL on the root volume (`WAL_STORAGE`). That is
the only ingest path. The OTel collector and Electric (`apps/electric`) run as ECS Fargate
services. The Prometheus and uptime scraper (`apps/scraper`, one per prd instance) is a Fargate singleton in the
same VPC with no inbound traffic; its single-file bundle is built inside Alchemy via
`Command.Build("scraper-bundle")`, and ECS replaces the task when its `/health` stops answering.

- **Tasks on a gateway host cannot reach the instance metadata service.** Host networking puts
  the task in the host's network namespace, where the IMDS hop limit does not apply. The boot
  script installs `maple-imds-block.service`, required by `ecs.service`, which drops metadata
  traffic from every non-root uid (the ECS agent and SSM run as root) on every boot. The instance
  facts the gateway tags its telemetry with are written to `/etc/maple-ingest/host-identity` at
  boot and mounted read-only (`INGEST_HOST_IDENTITY_FILE`). The task's own credentials come from
  the ECS agent endpoint, which is a different address.
- **The gateway writes to the warehouse with an append-only token.** `maple_ingest_append` is
  declared on the datasources the gateway and its collector post to (`INGEST_WRITTEN_DATASOURCES`,
  `@maple/domain/tinybird/ingest-token`), added to the datafiles by `scripts/write-tinybird-datafiles.ts`.
  The ingest deploy reads the token's value with the admin `TINYBIRD_TOKEN` through `resolveDerived`;
  the task and the collector only ever receive the append token. A new datasource the gateway
  writes goes in that set, and the warehouse project deploys before ingest.
- `AWS.providers()` is registered unconditionally: the `Alchemy.Stack` options are evaluated
  before `Alchemy.Stage` is readable, so it cannot be stage-derived.
- `profile.deploys.ingest` alone decides which stages get a fleet: prd **and PR previews**. Dev
  stages run the gateway through `cargo run` under `bun dev`. Do not reintroduce a global
  on/off env flag; say it in `profile.deploys.ingest`, where it is typed and unit-tested.
- **The account security baseline** (`@maple/infra/security-baseline`) is prd-only because every
  stage shares the account: `profile.deploys.awsSecurityBaseline` gives US prd the one
  multi-region CloudTrail trail (S3 + CloudWatch Logs) plus Config and GuardDuty in us-east-1,
  and EU prd Config and GuardDuty in eu-central-1. Its buckets and log group are retained.
  Config takes a daily snapshot and skips network interfaces: it bills per recorded change,
  and preview deploys churn the shared account. CloudTrail still logs every change.
- **Every workflow that deploys the stack must set `AWS_ACCOUNT_ID`.** Without it alchemy's
  `CI=true` credential path self-deadlocks on an STS lookup with no log line (#378).
- **The binary is compiled outside the image build** (`build-ingest-binary.yml`, native
  `ubuntu-24.04-arm` runner, inside `rust:1.94-bookworm` to match the runtime's glibc 2.36),
  because alchemy's docker build has no layer cache and would recompile every crate on each
  deploy. `apps/ingest/Dockerfile.prebuilt` copies the result.
- Public hostnames (`ingest`, `electric`) are proxied Cloudflare CNAMEs to the ALB, created
  by `publishProxiedCname`; their ACM certificates are validated in-stack by
  `issueRegionalCertificate` (`@maple/infra/acm`) using alchemy's native `dnsValidation: "external"`,
  `Cloudflare.DNS.Record`, and `AWS.ACM.CertificateValidation`.
- **The ingest ALB admits only Cloudflare's edge** (`cloudflareIpv4Ranges`, read at plan time
  from Cloudflare's published list), so `Cf-IPCountry` cannot be forged and
  `MAPLE_INGEST_TRUST_PROXY_GEO` is safe. A range change lands on the next deploy. PR previews
  get the same shape on `ingest-pr-<n>.maple.dev`.

## Schema migrations run in the deploy

The instance's PlanetScale `main` branch (`maple`, `maple-eu`) is a `Planetscale.PostgresBranch`
yielded into `MapleStack` on prd (`declarePrdDb`), with `migrations` at `packages/db/drizzle`.
Every Worker binds that branch's name (`MAPLE_DB_BRANCH`), so Alchemy orders Worker uploads after
Drizzle migrations. The ingest gateway's
and Electric's Postgres credentials are `Planetscale.PostgresRole`s on the same branch. See
`docs/persistence.md` for both.

Runtime roles (ingest gateway, the prd Hyperdrive roles) inherit `DB_ACCESS_ROLES.readWrite`
(`@maple/db/roles`: `pg_read_all_data` + `pg_write_all_data`): DML on every table, current and
future, and no DDL, TRUNCATE or ownership. Only migrations, which alchemy runs on a temporary
`postgres` role, change the schema. Electric stays on `postgres` because PlanetScale grants
REPLICATION only with it.

The ingest gateway runs on a login scoped to its own tables by default on prd. The
`ingest_gateway_role` migration creates `maple_ingest` (NOLOGIN) with exactly
`INGEST_GATEWAY_GRANTS` (`@maple/db/roles`). By default (when the GitHub environment variable
`MAPLE_INGEST_DB_SCOPED_ROLE` per region, read by the prd deploy, is unset or anything other than
`0`, `false`, `no`, or `off`, ignoring case and surrounding whitespace), the prd deploy creates a
login that inherits no built-in role, grants it `maple_ingest` as a short-lived admin login
(`IngestRoleMembership`, `@maple/infra/ingest-role-membership`), and only then rolls the
gateway onto it; the all-tables login is deleted at the end of that deploy. Setting the GitHub
environment variable `MAPLE_INGEST_DB_SCOPED_ROLE=0` (or `false`, `no`, `off`, case-insensitive)
for the region restores the all-tables login on the next prd deploy. A table the gateway starts
using needs a grant
migration, an `INGEST_GATEWAY_GRANTS` entry and a new statement in `roles.test.ts`'s gateway
fixtures; the test checks the grants and runs those fixed statements, not the gateway's own queries.

## Hyperdrive: why api and alerting have separate configs

`alerting` issues the large majority of Postgres queries, and sharing one config meant
sharing one origin pool, so the api queued behind the alerting crons. They now have
separate configs.

The configs **partition** the origin's connections rather than creating more. The
per-config `origin_connection_limit`s sum against the branch's `max_connections`, and
Hyperdrive does not coordinate between them, so over-provisioning one starves the other at
the database rather than at the pool.

`parseMapleStage` rejects `stg`; a new shared stage needs its own PlanetScale branch and
`profile.dbPools` sizing before it gets a `MAPLE_DB` binding.

EU prd's `profile.dbPools` (`packages/infra/src/profile.ts`) declares per-consumer
`Planetscale.PostgresRole` logins and `Cloudflare.Hyperdrive.Connection` configs
(`MapleDbResources.hyperdrives` in `alchemy.run.ts`).

US prd binds two dashboard-managed configs by id (`resolveHyperdriveRefId`): `maple-prd` (limit 60,
request-facing Workers) and `maple-alerting-prd` (limit 10, `alerting` and `pollers`). Declaring US
pools creates new configs, it does not adopt these: on 2026-12-21 that cut api's limit to 16, the
scheduled repository sync timed out waiting for connections, and background queries took about 3x
as long. Before trying again, size the api pool for that sync and compare query latency.

## Products besides Maple

The same API can serve other products' dashboards, each deployed on its own. `MAPLE_PRODUCTS`
(a plain value on api, alerting and maple-ai, absent by default) is a JSON array of
`{ id, name, appUrl, emailFromName, planIds, emailMarkUrl? }` (`@maple/domain/product`); a bad
list fails the boot. An org created from a product's app (matched by the request's exact
`Origin`) gets Clerk public metadata `product: <id>`; absent means Maple. That org's links,
emails, tickets and digests open its product's app (`OrgProductService`), OAuth and chat
callbacks started there return to it, and catalog plans in `planIds` carry `product`.
A product only picks links and names: access to the security product stays with
`SecurityProductAccess` (the rollout flag or a plan with the `security_product` feature).

A product's app on its own domain signs in as an auth satellite of the production instance: its
build sets `VITE_CLERK_SATELLITE_DOMAIN` and the primary's absolute sign-in and sign-up URLs, and
the satellite domain plus its `clerk.<domain>` CNAME are added in the auth provider's dashboard.
Maple's sign-in returns to a product's exact app origin and shows its name, from the public
`GET /api/auth/products` (id, name, app URL, mark; cached five minutes). Details and steps:
[`dashboard-apps.md`](dashboard-apps.md#signing-in-on-its-own-domain).

## Status page custom domains

Customer domains reach the status Worker through Cloudflare for SaaS on `maple.dev`: the zone's
fallback origin is the originless `status-domains.maple.dev` (declared by US prd only, a zone
singleton, skipped until `MAPLE_STATUS_DOMAINS_ZONE_ID` is set), and each custom hostname gets
its own Worker route to its stage's status Worker, created at runtime by the api and alerting
Workers with `MAPLE_STATUS_DOMAINS_API_TOKEN`. Never a `*/*` route on the zone: it would catch
proxied hostnames without a Worker, such as ingest. Setup steps and the lifecycle are in
[`status-page-custom-domains.md`](status-page-custom-domains.md).

## Audit log: the write-once copy

Audit entries flow `api` / `maple-ai` -> `audit-intake` queue -> the `audit-archive` Worker
(`apps/audit-archive`) -> `audit-events` queue -> api's consumer -> warehouse. The archive Worker
is the only consumer of `audit-intake`: it writes each batch, per org, to the `audit-archive` R2
bucket before forwarding it, so nothing reaches the warehouse without a kept copy. api holds a
producer binding to `audit-intake` and nothing else on that path: no binding to the bucket, none
to consume `audit-intake`, none to send to `audit-events`. A compromised api can neither delete the
copy nor drain entries before they are archived. Both queues dead-letter to `audit-events-dlq`.
Resources: `packages/infra/src/cloudflare/audit-events.ts`.

- **Lock.** On prd the bucket carries an R2 bucket lock rule (`audit-write-once`, prefix `audit/`):
  objects cannot be deleted or overwritten for `MAPLE_AUDIT_ARCHIVE_RETENTION_DAYS` days (default
  365), whoever signs the request. Preview and dev buckets are unlocked so their stages can be torn
  down. The bucket follows the instance's storage jurisdiction (EU data stays in the EU bucket) and
  is retained on removal.
- **Layout.** `audit/<orgId>/<yyyy>/<mm>/<dd>/<batch-id>.ndjson`, dated by archive time (UTC). Each
  line is `{"messageId": "...", "body": <the audit event as produced>}`; the body's `id` is the entry
  id. A redelivered batch writes a second object, so dedupe on `body.id`. A body without a usable org
  goes under `audit/_unattributed/`.
- **Reading it.** List and download with any S3 client using a read-only R2 token scoped to the
  bucket, e.g. `aws s3 ls s3://<bucket>/audit/<orgId>/2026/11/ --endpoint-url
  https://<account>.r2.cloudflarestorage.com` (the EU bucket uses `<account>.eu.r2...`). Bucket
  name: `resolveWorkerName("audit-archive", stage, region)`. Mint the token in the dashboard for the
  investigation and revoke it after; no Worker holds one.
- **Dropped sends.** A producer's queue send runs after the response, times out at 2 s and is retried
  once. If both attempts fail the entry is lost: `maple.audit.dropped` (counter and span attribute)
  plus an Error log `Audit entry dropped: queue send failed twice`. Alert on any non-zero value.

## Quarantined rows

Tinybird answers an insert with success and moves a row that fails its column types to
`<datasource>_quarantine`, so no error reaches the gateway. The pollers' `warehouse_quarantine` tick
counts those rows over the last hour, every 15 minutes, and logs `maple.pollers.quarantinedRows` and
`maple.pollers.quarantinedDatasources`, zeros included. `self-alert-warehouse-quarantine`
(`self-monitoring.ts`) fires above 100 an hour, or when the check has not reported for an hour, once
`MAPLE_OPS_API_KEY` and `MAPLE_OPS_ALERT_DESTINATION_IDS` are set. To find the cause, read `c__error`
and `OrgId` in the quarantine datasource.

Metric points holding NaN or infinity never get that far: the gateway leaves them out and counts them
per org in `ingest_non_finite_points_dropped_total`.

## Migration uploads

History and issues that a coding agent sends from another tool wait in the `migration-uploads` R2
bucket (`packages/infra/src/cloudflare/migration-uploads.ts`), one gzipped file per part of a day at
`v1/<orgId>/<migrationId>/`. api checks and writes them. The pollers' `MigrationImport` entity, one
per open migration, sends them through the ingest gateway like live data and deletes each file once
it is imported. Files of a finished or stopped migration are deleted on its next wake, at the latest
at the next hourly reconcile. A 90-day lifecycle rule catches what a crash left behind.

- **Where an import stands.** `migrations.import_state`, `import_error` and `next_attempt_at`, and
  per file `migration_files.state` and `imported_batches`. An import continues after the last batch
  the gateway accepted. A Worker that dies between a send and its checkpoint repeats that batch.
- **Hurrying one.** Set `migrations.next_attempt_at` to null. The next wake then starts at once.
- **Finding the rows.** Imported rows carry the resource attributes `maple.migration.id` and
  `maple.migration.tool` (product events carry them as attributes).
- **Checking that all of it arrived.** Five minutes after the import is done the pollers count the rows
  per tool, signal and UTC day into `migration_days.maple_records`. A day with fewer rows than were
  imported is counted again after 20, 80 and 320 minutes. Days past the retention stay empty.

## Cost decisions

These are cash-flow calls, not design ones. Revisit them rather than treating them as
architecture.

- **No NAT gateway** in the ingest VPC. NAT bills per GB processed on top of egress, and the
  gateway exists to push telemetry outbound. The EC2 hosts (tasks run in host networking)
  therefore carry public IPs, which is why the security-group split between the ALB and the
  hosts is load-bearing. The S3 gateway endpoint keeps ECR image pulls off the public path.
- **Same-region Tinybird.** Same-region egress is $0.01/GB vs $0.09/GB to the internet, and
  export dominates the bill. Verify `TINYBIRD_HOST` before changing `resolveAwsRegion`.
- **The OTel collector is prd-only** (`profile.deploys.collector`). The intent is every stage
  that deploys the gateway. The `preview:collector` label sets `MAPLE_DEPLOY_AWS_COLLECTOR=1`
  for one preview, and `scripts/ingest-preview-verify.sh` checks it.
- **PR previews are the whole stack minus the sandbox.** A Neon branch (`database:
  "preview"`), a Tinybird branch, an ingest fleet on `ingest-pr-<n>.maple.dev` and Electric on
  `electric-pr-<n>.maple.dev`. The AWS half costs real money, so a preview only exists while
  the PR carries the `preview` label, capped at `MAX_LIVE_PREVIEWS` live at once.
  `cleanup-preview-orphans.yml` sweeps what a missed teardown leaves. See `docs/pr-previews.md`.
- **The EU ingest fleet is sized to EU traffic** (`EU_PRD` in `packages/infra/src/profile.ts`):
  one c7gd.medium (autoscaling 1-3) and the collector at the non-prd size; Electric keeps
  the prd size. Managed scaling adds a host to roll a deploy. To scale it, raise the EU
  values there, or point `prd-eu` at `US_PRD`.
- **Ingest stamps its own revision.** Every ingest rollout launches fresh hosts, so its
  `COMMIT_SHA` is `INGEST_COMMIT_SHA` (the last commit touching `apps/ingest`, resolved in
  `deploy-prd-instance.yml`), not the deployed commit. A merge that leaves `apps/ingest` alone
  keeps the task definition and the fleet. That is also why ingest is not in
  `PRD_LOCKSTEP_REVISION_SERVICES`.
- **Graviton (ARM64).** The gateway, collector and Electric run `cpuArchitecture: "ARM64"`
  (`runtimePlatform`), cheaper than x86_64. `build-ingest-binary.yml` compiles natively on
  an arm64 runner.

## Things that have broken a deploy before

Each has a comment at the site.

- **A relative `dockerfile` path.** Alchemy has flipped how it resolves one between
  releases. Use absolute paths.
- **`listenerPort` vs `port` on `ECS.Service`.** `port` is the container port; the listener
  defaults to 443 once `certificateArn` is set. Setting `listenerPort` to the container port
  breaks both the Cloudflare proxy and the health check.
- **A security group that does not admit the listener port.** The listener is 443 only
  because a certificate is set; every stage that deploys ingest or Electric has a hostname.
- **An image whose architecture does not match the task.** Keep `runtimePlatform` explicit.
- **A cargo `--target-dir` inside the image context.** Alchemy's `hashDirectory` ignores
  `.dockerignore` and root-anchored gitignore rules, so the target dir would be hashed on
  every deploy.
- **An unvalidated ACM certificate.** Feed the listener the ARN returned by
  `issueRegionalCertificate`, not the raw certificate's own, so it waits for `ISSUED`.
- **A missing `AWS_ACCOUNT_ID`** in a deploy workflow (#378 deadlock, see above).
