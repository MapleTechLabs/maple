import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { OrgId, UserId } from "@maple/primitives"
import type { TenantContext } from "@maple/domain/http"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { CurrentMcpTenant } from "../tenant"
import { emptyResultHints } from "./empty-result-hints"

const window = { startTime: "2026-12-20 00:00:00", endTime: "2026-12-20 01:00:00" }
const tenant: TenantContext = {
	orgId: OrgId.make("org_test"),
	userId: UserId.make("user_test"),
	roles: [],
	permissions: [],
	authMode: "self_hosted",
}

const makeLayers = (pipes: Record<string, ReadonlyArray<Record<string, unknown>>>) => {
	const called: Array<string> = []
	const warehouse = Layer.mock(WarehouseQueryService, {
		query: (_tenant, request) => {
			called.push(request.pipeName)
			return Effect.succeed({ data: pipes[request.pipeName] ?? [] })
		},
		asExecutor: () => ({
			orgId: tenant.orgId,
			query: () => Effect.die("unused"),
			compiledQuery: () => Effect.die("unused"),
			compiledQueryFirst: () => Effect.die("unused"),
		}),
	})
	const engine = Layer.mock(QueryEngineService, {})
	const mcpTenant = Layer.succeed(CurrentMcpTenant, tenant)
	return { layer: Layer.mergeAll(warehouse, engine, mcpTenant), called }
}

describe("emptyResultHints", () => {
	it.effect("reads logs_facets for log searches so active log-only services are not flagged absent", () =>
		Effect.gen(function* () {
			const { layer, called } = makeLayers({
				services_facets: [{ facetType: "service", name: "traced-api" }],
				logs_facets: [
					{ facetType: "service", serviceName: "log-only-worker", deploymentEnv: "" },
					{ facetType: "deploymentEnv", serviceName: "", deploymentEnv: "production" },
				],
			})

			const active = yield* emptyResultHints(
				{ service: "log-only-worker", environments: ["production"] },
				window,
				{ source: "logs" },
			).pipe(Effect.provide(layer))

			assert.deepStrictEqual(active, [])
			assert.deepStrictEqual(called, ["logs_facets"])

			const typo = yield* emptyResultHints({ service: "log-only-workr" }, window, {
				source: "logs",
			}).pipe(Effect.provide(layer))

			assert.lengthOf(typo, 1)
			assert.include(typo[0] ?? "", 'Did you mean "log-only-worker"?')
		}),
	)

	it.effect("keeps reading services_facets for trace searches by default", () =>
		Effect.gen(function* () {
			const { layer, called } = makeLayers({
				services_facets: [{ facetType: "service", name: "traced-api" }],
				logs_facets: [],
			})

			const hints = yield* emptyResultHints({ service: "traced-ap" }, window).pipe(
				Effect.provide(layer),
			)

			assert.deepStrictEqual(called, ["services_facets"])
			assert.lengthOf(hints, 1)
			assert.include(hints[0] ?? "", 'Did you mean "traced-api"?')
			// A service that only sends metrics may be there: say which signal was checked.
			assert.include(hints[0] ?? "", "was not seen in this window's traces")
		}),
	)
})
