import { assert, describe, it } from "@effect/vitest"
import { OrgId, UserId, WarehouseQueryError, type TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { QueryEngineService, type QueryEngineServiceApi } from "./QueryEngineService"
import { TelemetryReadService } from "./TelemetryReadService"
import { WarehouseQueryService } from "./WarehouseQueryService"
import { makeWarehouseServiceStub } from "../../testing/warehouse-test-support"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_telemetry_read_test"),
	userId: Schema.decodeSync(UserId)("user_telemetry_read_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const makeLayer = (
	cachedDirect: QueryEngineServiceApi["cachedDirect"],
	warehouseOverrides: Parameters<typeof makeWarehouseServiceStub>[0] = {},
) =>
	Layer.effect(TelemetryReadService, TelemetryReadService.make).pipe(
		Layer.provide(Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub(warehouseOverrides))),
		Layer.provide(
			Layer.succeed(QueryEngineService, {
				execute: () => Effect.die(new Error("execute not expected")),
				evaluate: () => Effect.die(new Error("evaluate not expected")),
				evaluateSeries: () => Effect.die(new Error("evaluateSeries not expected")),
				cachedDirect,
			}),
		),
	)

describe("TelemetryReadService.serviceBaselineRows", () => {
	const windowStartMs = Date.UTC(2026, 6, 15, 12, 0, 0)

	it.effect("propagates fiber interruption instead of swallowing it as an empty baseline", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>()
			const layer = makeLayer(() =>
				Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
			)
			const fiber = yield* TelemetryReadService.use((service) =>
				service.serviceBaselineRows(tenant, windowStartMs, {}),
			).pipe(Effect.provide(layer), Effect.forkChild)

			yield* Deferred.await(started)
			yield* Fiber.interrupt(fiber)
			const exit = yield* Fiber.await(fiber)

			assert.isTrue(Exit.hasInterrupts(exit))
			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
		}),
	)

	it.effect("degrades to an empty array when the baseline query fails", () => {
		const layer = makeLayer((_tenant, _route, _payload, effect) => effect, {
			compiledQuery: () =>
				Effect.fail(
					new WarehouseQueryError({ message: "warehouse unavailable", pipeName: "baseline" }),
				),
		})
		return Effect.gen(function* () {
			const service = yield* TelemetryReadService
			const rows = yield* service.serviceBaselineRows(tenant, windowStartMs, {})
			assert.deepStrictEqual(rows, [])
		}).pipe(Effect.provide(layer))
	})
})
