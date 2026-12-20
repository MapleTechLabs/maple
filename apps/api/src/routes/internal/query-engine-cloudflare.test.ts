import { expect, it } from "@effect/vitest"
import { CloudflareInfraWorkersRequest, CurrentTenant } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, String as Str } from "effect"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { makeQueryRunners } from "@maple/backend-core/queries/query-runner"
import { makeCloudflareHandlers } from "./query-engine-cloudflare"

it.effect("warms the tenant once and joins same-named Workers by account through the registry cache", () =>
	Effect.gen(function* () {
		const tenant = systemTenant(OrgId.make("org_cf"), UserId.make("user_cf"))
		const payload = new CloudflareInfraWorkersRequest({
			startTime: "2026-11-29 00:00:00",
			endTime: "2026-11-30 00:00:00",
		})
		const counters = { serviceName: "cloudflare-worker/api", requests: 124, errors: 6, subrequests: 22 }
		const latency = { cpuP50Ms: 1, cpuP99Ms: 5, durationP50Ms: 10, durationP99Ms: 15 }
		const routes: string[] = []
		const warmed: string[] = []
		const warehouse = makeWarehouseServiceStub({
			warmRoute: (t) =>
				Effect.sync(() => {
					warmed.push(t.orgId)
				}),
			compiledQuery: compiledQueryAnswering((compiled, _options, t) => {
				expect(warmed).toEqual([tenant.orgId])
				expect(t.orgId).toBe(tenant.orgId)
				return Str.includes("FROM metrics_gauge")(compiled.sql)
					? [{ serviceName: counters.serviceName, accountId: "b", ...latency }]
					: [
							{ ...counters, accountId: "a" },
							{ ...counters, accountId: "b" },
						]
			}),
		})
		const { runQuery } = makeQueryRunners({
			warehouse,
			queryEngine: {
				execute: () => Effect.die("unexpected execute"),
				evaluate: () => Effect.die("unexpected evaluate"),
				evaluateSeries: () => Effect.die("unexpected evaluateSeries"),
				cachedDirect: (t, route, _key, read) => {
					expect(t.orgId).toBe(tenant.orgId)
					routes.push(route)
					return read
				},
			},
		})
		const response = yield* makeCloudflareHandlers(warehouse, runQuery)
			.cloudflareInfraWorkers({ payload })
			.pipe(Effect.provideService(CurrentTenant.Context, tenant))
		expect(routes).toHaveLength(2)
		expect(routes).toContain("cloudflareInfraWorkerCounters")
		expect(routes).toContain("cloudflareInfraWorkerLatency")
		expect(response.data).toEqual([
			{ ...counters, accountId: "a", cpuP50Ms: 0, cpuP99Ms: 0, durationP50Ms: 0, durationP99Ms: 0 },
			{ ...counters, accountId: "b", ...latency },
		])
	}),
)
