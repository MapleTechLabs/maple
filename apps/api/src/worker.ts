/**
 * The api Worker (alchemy single-module form): both the resource the root stack
 * yields and the init the deployed isolate runs. Hosted classes (the Workflow)
 * are exported from the generated entry because the init yields them.
 */
import {
	AiWorker,
	createMapleAwsOidcKey,
	createMapleDeviceTokenKey,
	mapleDbEnv,
	MapleStack,
	mapleWorkerProps,
	SandboxWorker,
	SecurityAuditWorker,
} from "@maple/infra/cloudflare"
import { WORKER_PURE_OPTIONS } from "@maple/infra/worker-build"
import { IsolateAge } from "@maple/infra/isolate-age"
import { isolateContext } from "@maple/infra/worker-http"
import { WorkerTelemetry } from "@maple/infra/worker-telemetry"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { makeRandom } from "alchemy/Random"
import * as AlchemyTelemetry from "alchemy/Telemetry"
import { Effect, Option } from "effect"
import { makeVcsSyncIsolateCaches } from "@maple/backend/services/integrations/vcs/vcs-sync-isolate-caches"
import { ApiObservabilityLive } from "./http/api-observability"
import { apiTelemetryOptions } from "./telemetry-options"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { apiConfiguredEnv } from "./resources/env"
import { ApiBindingsLive, apiPorts, bindApiClients } from "./worker/bindings"
import { registerQueueConsumers } from "./worker/consumers"
import { registerCrons } from "./worker/crons"
import { makeAppGraphs, makeFetch } from "./worker/http"
import { vcsSyncBatchRoute } from "./worker/vcs-sync"
import { SELF_BINDING, VCS_SYNC_HOP_SECRET } from "./worker/vcs-sync-dispatch"
import ClickHouseSchemaApplyWorkflow from "./workflows/ClickHouseSchemaApplyWorkflow"

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { stage, region, domains, devEnv, db } = stack
	// api keeps the hostname and OAuth, and forwards `/mcp` and chat to maple-ai,
	// and `/api/security-audit/*` writes/settings to maple-security-audit.
	const ai = yield* AiWorker
	const securityAudit = yield* SecurityAuditWorker
	// Resolved up front so a misconfigured deploy fails before applying anything.
	// Absent on stages without a sandbox; repository scans are then neither queued nor run.
	const sandbox = yield* Effect.serviceOption(SandboxWorker)
	const configuredEnv = yield* resolveWorkerEnv(
		"api",
		apiConfiguredEnv(stage, region, domains, { sandbox: stack.profile.deploys.sandbox }),
	)
	return {
		main: import.meta.url,
		...mapleWorkerProps("api", stack),
		workersDev: true,
		// Eager module evaluation keeps the DB graph's init off the first Postgres
		// dial of a cold isolate (docs/infra-history.md, "The cold-start regression").
		build: { output: { strictExecutionOrder: false }, pure: WORKER_PURE_OPTIONS },
		// Custom domain, not a zone route: routes create no DNS, so pr hosts would NXDOMAIN.
		...(domains.api === undefined ? undefined : { domain: domains.api }),
		// `devEnv` last, so `.env.local` cannot override the inter-app URLs.
		env: {
			...mapleDbEnv(db, "api"),
			AI_WORKER: ai,
			SECURITY_AUDIT_WORKER: securityAudit,
			...(Option.isSome(sandbox) ? { SANDBOX: sandbox.value } : undefined),
			// VCS sync batches hop through it so they run where placement applies.
			[SELF_BINDING]: Cloudflare.Workers.Self,
			// Minted once and kept in state; bound to this Worker alone.
			[VCS_SYNC_HOP_SECRET]: yield* makeRandom("VcsSyncHopSecret"),
			...configuredEnv,
			...Option.match(Option.fromUndefinedOr(stack.shadowToken), {
				onNone: () => undefined,
				onSome: (token) => ({ SHADOW_INTERNAL_TOKEN: token }),
			}),
			...(yield* createMapleAwsOidcKey),
			...(yield* createMapleDeviceTokenKey),
			...devEnv,
		},
	}
})

export default class MapleApi extends Cloudflare.Worker<MapleApi>()(
	"api",
	props,
	Effect.gen(function* () {
		// Yielding a hosted class binds, registers and exports it; do not move it to another Worker.
		const schemaApply = yield* ClickHouseSchemaApplyWorkflow
		const clients = yield* bindApiClients
		const env = yield* Cloudflare.WorkerEnvironment
		const ports = apiPorts(clients, schemaApply, env)
		// Graphs build on the first event, not here: init also runs at plan time, where
		// alchemy would auto-bind every `Config` read. Lazy build keeps `/health` answering.
		const context = yield* Effect.context()
		const isolate = isolateContext(context)
		const { app, queryApp } = yield* makeAppGraphs(isolate, ports)
		yield* registerCrons(ports)
		// The init runs once per isolate, so these caches outlive each VCS batch's layer.
		const vcsSyncCaches = yield* makeVcsSyncIsolateCaches
		yield* registerQueueConsumers(ports, env, vcsSyncCaches)
		return {
			fetch: yield* makeFetch(app, ports, queryApp, vcsSyncBatchRoute(ports, env, vcsSyncCaches)),
		}
	}).pipe(
		// The init is the entry point: cron and queue sources need the host Worker.
		Effect.provide([
			ApiBindingsLive,
			// The init runs once per isolate, so this is the isolate's request counter.
			IsolateAge.layer,
			Cloudflare.Workers.CronEventSourceLive,
			Cloudflare.Queues.EventSourceLive,
			WorkerTelemetry(apiTelemetryOptions),
			// Read by the bridge's `HttpMiddleware.tracer`; cannot live in the app graph.
			AlchemyTelemetry.layer(ApiObservabilityLive),
		]),
	),
) {}
