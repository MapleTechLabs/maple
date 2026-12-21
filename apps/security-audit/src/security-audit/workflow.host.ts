/**
 * The audit Workflow's heavy half, loaded on a run's first replay rather than at Worker startup:
 * the engine, the agent runtime and the backend services stay off the init's CPU budget.
 */
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { DatabasePgLive } from "@maple/backend-platform/DatabasePgLive"
import { Env } from "@maple/backend-platform/Env"
import {
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	SandboxInternalServiceToken,
} from "@maple/infra/secrets"
import { envPorts } from "@maple/backend-platform/env-ports"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import { SandboxClient } from "@maple/backend-security/sandbox/client"
import { VcsSourceService } from "@maple/backend-vcs/VcsSourceService"
import { CloudflareRepoSandboxLive } from "@maple/backend-security/sandbox/CloudflareRepoSandbox"
import { ExecutorService } from "@maple/backend-security/sandbox/ExecutorService"
import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
import { OrgOpenRouterKeyService } from "@maple/backend-core/org/OrgOpenRouterKeyService"
import { AiCredits } from "@maple/backend-core/billing/AiCredits"
import { SecurityAuditStore } from "@maple/backend-security/security-audit/SecurityAuditStore"
import type { SecurityAuditWorkflowPayload } from "@maple/domain/security-audit"
import { eventTelemetry } from "@maple/infra/worker-telemetry"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { runSecurityAuditWorkflow } from "./workflow.run"

// Its own service name: hour-long background runs would skew maple-ai's request percentiles.
const auditTelemetry = eventTelemetry({ serviceName: "maple-security-audit", flushEvery: "30 seconds" })

/**
 * The run's services over the host Worker's env: database, store, credits, the org's OpenRouter key,
 * the repository sandbox and the execution sandbox.
 */
export const runServices = (env: Record<string, unknown>) => {
	const base = Layer.mergeAll(
		DatabasePgLive,
		Env.layer,
		GithubAppPrivateKey.layer,
		GithubAppClientSecret.layer,
		GithubAppWebhookSecret.layer,
		SandboxInternalServiceToken.layer,
		EdgeCacheServiceLive,
		FetchHttpClient.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(layerMapleDbConnection(env), envPorts(env))))
	const sandbox = Layer.merge(
		RepoSandboxService.layer.pipe(Layer.provide(CloudflareRepoSandboxLive)),
		ExecutorService.layer,
	).pipe(Layer.provide(Layer.mergeAll(VcsSourceService.layer, SandboxClient.layer)))
	return Layer.mergeAll(
		SecurityAuditStore.layer,
		AiCredits.layer,
		OrgOpenRouterKeyService.layer,
		BillingCustomerResolver.layer,
		sandbox,
	).pipe(Layer.provideMerge(base))
}

export const runHostedAudit = (payload: SecurityAuditWorkflowPayload, env: Record<string, unknown>) =>
	withPgConnectionScope(runSecurityAuditWorkflow(payload)).pipe(
		// The Workflow run is the entry point these layers belong to.
		Effect.provide([runServices(env), auditTelemetry]),
	)
