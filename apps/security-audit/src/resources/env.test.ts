import { describe, expect, it } from "@effect/vitest"
import { boundSecrets, configuredEnv, DEPLOY_CASES, grantedSecrets } from "@maple/infra/configured-env"
import { AuditEventsQueueProducer, SecurityAuditWorkflowStarter } from "@maple/backend-platform/bindings"
import { envPorts } from "@maple/backend-platform/env-ports"
import { layerMapleDbConnection } from "@maple/backend-platform/pg-connection-source"
import { Context, Effect, Layer } from "effect"
import { runServices } from "../security-audit/workflow.host"
import { buildApp } from "../worker/http"
import { securityAuditConfiguredEnv } from "./env"

type Deploy = (typeof DEPLOY_CASES)[number]

const envOf = (deploy: Deploy) =>
	configuredEnv(
		"security-audit",
		securityAuditConfiguredEnv({ ...deploy, sandbox: true }),
		deploy.environment,
	)

describe("security-audit configured env", () => {
	it.effect.each(DEPLOY_CASES)("builds its graphs from exactly what $name binds", (deploy) =>
		Effect.gen(function* () {
			const env = yield* envOf(deploy)
			const ports = Layer.mergeAll(
				Layer.mock(SecurityAuditWorkflowStarter, {}),
				Layer.mock(AuditEventsQueueProducer, {}),
				layerMapleDbConnection(env),
				envPorts(env),
			)
			yield* Effect.asVoid(buildApp(Context.empty(), ports))
			yield* Effect.scoped(Layer.build(runServices(env)))
		}),
	)

	it.effect("binds every secret the catalog grants it, and no other", () =>
		Effect.gen(function* () {
			const envs = yield* Effect.forEach(DEPLOY_CASES, envOf)
			expect(boundSecrets(envs)).toEqual(grantedSecrets("security-audit"))
		}),
	)
})
