/**
 * The security-audit Worker (alchemy single-module form): hosts `SecurityAuditWorkflow` and
 * `/api/security-audit/*` writes/settings, isolated from `apps/ai`'s interactive MCP/chat surface.
 * Reached over `apps/api`'s `SECURITY_AUDIT_WORKER` service binding.
 */
import { mapleDbEnv, MapleStack, mapleWorkerProps, SandboxWorker } from "@maple/infra/cloudflare"
import { cachedRecoverable } from "@maple/infra/cached-recoverable"
import { resolveWorkerEnv } from "@maple/infra/secret-guard"
import { mapleWorkerBuild } from "@maple/infra/worker-build"
import { IsolateAge } from "@maple/infra/isolate-age"
import { isolateContext } from "@maple/infra/worker-http"
import { WorkerTelemetry } from "@maple/infra/worker-telemetry"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as AlchemyTelemetry from "alchemy/Telemetry"
import { Effect, Option } from "effect"
import { securityAuditConfiguredEnv } from "./resources/env"
import SecurityAuditWorkflow from "./security-audit/SecurityAuditWorkflow"
import { bindSecurityAuditClients, SecurityAuditBindingsLive, securityAuditPorts } from "./worker/bindings"
import { buildApp, makeFetch } from "./worker/http"
import { SecurityAuditObservabilityLive } from "./worker/observability"

/** `__ALCHEMY_RUNTIME__` folds to `true` in the bundle, so the stack-side branch is tree-shaken. */
const props = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url }
	const stack = yield* MapleStack
	const { devEnv, db } = stack
	// Absent on stages without a sandbox; `SandboxClient` then reports the tools unavailable.
	const sandbox = yield* Effect.serviceOption(SandboxWorker)
	const env = yield* resolveWorkerEnv(
		"security-audit",
		securityAuditConfiguredEnv({
			stage: stack.stage,
			region: stack.region,
			domains: stack.domains,
			sandbox: stack.profile.deploys.sandbox,
		}),
	)
	return {
		main: import.meta.url,
		...mapleWorkerProps("security-audit", stack),
		workersDev: false,
		build: mapleWorkerBuild({ strictExecutionOrder: false }),
		// A security-audit Workflow step is one agent run that parses up to 20 minutes of streamed
		// model output; the paid-plan ceiling keeps it inside one step's CPU budget. One Workflow
		// invocation runs many agents, and the default 10,000 outbound requests cut a run short.
		limits: { cpuMs: 300_000, subrequests: 100_000 },
		// `devEnv` last, so `.env.local` cannot override the inter-app URLs.
		env: {
			...mapleDbEnv(db, "security-audit"),
			...(Option.isSome(sandbox) ? { SANDBOX: sandbox.value } : undefined),
			...env,
			...devEnv,
		},
	}
})

export default class SecurityAudit extends Cloudflare.Worker<SecurityAudit>()(
	"security-audit",
	props,
	Effect.gen(function* () {
		// Yielding the Workflow binds, registers and exports it from this Worker.
		const audits = yield* SecurityAuditWorkflow
		const clients = yield* bindSecurityAuditClients
		const env = yield* Cloudflare.WorkerEnvironment
		const ports = securityAuditPorts(clients, env, audits)
		const context = yield* Effect.context()
		const isolate = isolateContext(context)
		const app = yield* cachedRecoverable(buildApp(isolate, ports))
		return { fetch: yield* makeFetch(app, ports) }
	}).pipe(
		Effect.provide([
			SecurityAuditBindingsLive,
			IsolateAge.layer,
			WorkerTelemetry({ serviceName: "maple-security-audit" }),
			AlchemyTelemetry.layer(SecurityAuditObservabilityLive),
		]),
	),
) {}
