import { assert, describe, it } from "@effect/vitest"
import { WarehouseAuthError, WarehouseConfigError, WarehouseUpstreamError } from "@maple/domain/http"
import { makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { Cause, Effect } from "effect"
import {
	causeHasWarehouseConfigClassError,
	isOrgWarehouseQuarantined,
	quarantineOnConfigClassCause,
	quarantineOrgWarehouse,
	runWarehouseOrgTurn,
} from "./warehouse-org-quarantine"

const authError = new WarehouseAuthError({ message: "invalid authentication token", pipeName: "p" })

it("causeHasWarehouseConfigClassError", () => {
	// matches a direct auth failure
	assert.isTrue(causeHasWarehouseConfigClassError(Cause.fail(authError)))

	// matches a config failure
	assert.isTrue(
		causeHasWarehouseConfigClassError(
			Cause.fail(new WarehouseConfigError({ message: "unknown database", pipeName: "p" })),
		),
	)

	// matches an auth error wrapped as the cause of a service error
	const wrapped = { _tag: "@maple/http/errors/AnomalyPersistenceError", cause: authError }
	assert.isTrue(causeHasWarehouseConfigClassError(Cause.fail(wrapped)))

	// matches an auth error raised as a defect
	assert.isTrue(causeHasWarehouseConfigClassError(Cause.die(authError)))

	// does not match transient upstream failures
	assert.isFalse(
		causeHasWarehouseConfigClassError(
			Cause.fail(new WarehouseUpstreamError({ message: "503", pipeName: "p" })),
		),
	)

	// does not match untagged errors
	assert.isFalse(causeHasWarehouseConfigClassError(Cause.fail(new Error("boom"))))
})

it.effect("org quarantine", () =>
	Effect.gen(function* () {
		{
			// round-trips through the edge cache
			const edgeCache = makeEdgeCacheService(makeMemoryBackend())
			assert.isFalse(yield* isOrgWarehouseQuarantined(edgeCache, "org_a"))
			yield* quarantineOrgWarehouse(edgeCache, "org_a", 1_000)
			assert.isTrue(yield* isOrgWarehouseQuarantined(edgeCache, "org_a"))
			assert.isFalse(yield* isOrgWarehouseQuarantined(edgeCache, "org_b"))
		}
		{
			// quarantines only on config-class causes
			const edgeCache = makeEdgeCacheService(makeMemoryBackend())
			const transient = yield* quarantineOnConfigClassCause(
				edgeCache,
				"org_a",
				Cause.fail(new WarehouseUpstreamError({ message: "503", pipeName: "p" })),
				1_000,
			)
			assert.isFalse(transient)
			assert.isFalse(yield* isOrgWarehouseQuarantined(edgeCache, "org_a"))

			const config = yield* quarantineOnConfigClassCause(
				edgeCache,
				"org_a",
				Cause.fail(authError),
				1_000,
			)
			assert.isTrue(config)
			assert.isTrue(yield* isOrgWarehouseQuarantined(edgeCache, "org_a"))
		}
	}),
)

describe("runWarehouseOrgTurn", () => {
	const turn = { skipped: "skipped", failed: Effect.succeed("failed"), failureMessage: "tick failed" }

	it.effect("parks an org whose turn fails config-class, then skips it", () =>
		Effect.gen(function* () {
			{
				const edgeCache = makeEdgeCacheService(makeMemoryBackend())
				const first = yield* runWarehouseOrgTurn(
					edgeCache,
					"org_a",
					1_000,
					Effect.fail(authError),
					turn,
				)
				const second = yield* runWarehouseOrgTurn(
					edgeCache,
					"org_a",
					2_000,
					Effect.succeed("ran"),
					turn,
				)
				assert.deepStrictEqual([first, second], ["failed", "skipped"])
			}
			{
				// keeps running an org after a transient failure
				const edgeCache = makeEdgeCacheService(makeMemoryBackend())
				const upstream = new WarehouseUpstreamError({ message: "503", pipeName: "p" })
				const first = yield* runWarehouseOrgTurn(
					edgeCache,
					"org_a",
					1_000,
					Effect.fail(upstream),
					turn,
				)
				const second = yield* runWarehouseOrgTurn(
					edgeCache,
					"org_a",
					2_000,
					Effect.succeed("ran"),
					turn,
				)
				assert.deepStrictEqual([first, second], ["failed", "ran"])
			}
		}),
	)
})
