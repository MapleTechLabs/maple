import * as Policy from "@maple/domain/policy"
import { CurrentTenant } from "@maple/domain/http"
import { Effect, Fiber, Ref, Schema } from "effect"
import { it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import { HttpClientError, HttpClientRequest } from "effect/http"
import { describe, expect, test } from "vitest"
import { makeSessionTenantCache, sessionGrantsOf } from "./session-tenant"

const tenant = Schema.decodeSync(CurrentTenant.TenantSchema)({
	orgId: "org_parity",
	userId: "user_ada",
	roles: ["root"],
	permissions: Policy.allPermissions,
	authMode: "self_hosted",
})

describe("session tenant cache", () => {
	test("a failed read is asked again by the next reader; a good one is shared", async () => {
		const outcome = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reads = yield* Ref.make(0)
					const fetchTenant = Effect.flatMap(
						Ref.updateAndGet(reads, (count) => count + 1),
						(count) => (count === 1 ? Effect.fail("network blip") : Effect.succeed(tenant)),
					)
					const cache = yield* makeSessionTenantCache(fetchTenant, Effect.succeedSome("token_1"))
					const first = yield* Effect.result(cache.get)
					const second = yield* cache.get
					yield* cache.get
					return { isFirstFailure: first._tag === "Failure", second, reads: yield* Ref.get(reads) }
				}),
			),
		)
		expect(outcome.isFirstFailure).toBe(true)
		expect(outcome.second.userId).toBe("user_ada")
		expect(outcome.reads).toBe(2)
	})
})

describe("session read", () => {
	test("keeps the permissions this build knows and drops ones a newer API added", () => {
		const read = Schema.decodeSync(CurrentTenant.SessionTenantResponse)({
			orgId: "org_parity",
			userId: "user_ada",
			roles: ["org:member"],
			permissions: ["telemetry:read", "reports:schedule", "alerts:manage"],
			authMode: "clerk",
		})
		expect(read.permissions).toEqual(["telemetry:read", "alerts:manage"])
	})
})

describe("session grants", () => {
	const sessionRequest = HttpClientRequest.get("https://api.maple.dev/api/auth/session")
	const dropped = new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({ request: sessionRequest }),
	})
	const timedOut = new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({
			request: sessionRequest,
			cause: new DOMException("No response", "TimeoutError"),
		}),
	})
	const flaky = (failures: number, failure: HttpClientError.HttpClientError = dropped) =>
		Effect.gen(function* () {
			const reads = yield* Ref.make(0)
			const read = Effect.flatMap(
				Ref.updateAndGet(reads, (count) => count + 1),
				(count) => (count <= failures ? Effect.fail(failure) : Effect.succeed(tenant)),
			)
			return { reads, read }
		})

	it.effect("a timeout is not asked again: it would only wait out the deadline twice more", () =>
		Effect.gen(function* () {
			const { reads, read } = yield* flaky(1, timedOut)
			const fiber = yield* Effect.forkChild(sessionGrantsOf(read))
			yield* TestClock.adjust("10 seconds")
			expect(yield* Fiber.join(fiber)).toBeNull()
			expect(yield* Ref.get(reads)).toBe(1)
		}),
	)

	it.effect("a transient failure is asked again and answers with the session's grants", () =>
		Effect.gen(function* () {
			const { reads, read } = yield* flaky(1)
			const fiber = yield* Effect.forkChild(sessionGrantsOf(read))
			yield* TestClock.adjust("10 seconds")
			expect(yield* Fiber.join(fiber)).toEqual(Policy.allPermissions)
			expect(yield* Ref.get(reads)).toBe(2)
		}),
	)

	it.effect("a session that never answers is unknown, not a session without grants", () =>
		Effect.gen(function* () {
			const { reads, read } = yield* flaky(10)
			const fiber = yield* Effect.forkChild(sessionGrantsOf(read))
			yield* TestClock.adjust("10 seconds")
			expect(yield* Fiber.join(fiber)).toBeNull()
			expect(yield* Ref.get(reads)).toBe(3)
		}),
	)
})
