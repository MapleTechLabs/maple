import { describe, it } from "@effect/vitest"
import { expect } from "vitest"
import { Effect, Layer, Redacted } from "effect"
import { IngestKeys, IngestKeysProvider } from "../src/IngestKeys"
import { MapleApi } from "../src/MapleApi"

const unused = () => Effect.die("IngestKeys only reads")

const apiWith = (publicKey: string, privateKey: string) =>
	IngestKeysProvider().pipe(
		Layer.provide(
			Layer.succeed(MapleApi, {
				get: () =>
					Effect.succeed({
						public_key: publicKey,
						private_key: privateKey,
						public_rotated_at: "2026-01-01T00:00:00.000Z",
						private_rotated_at: "2026-01-01T00:00:00.000Z",
					}),
				post: unused,
				put: unused,
				patch: unused,
				upload: unused,
				delete: unused,
			}),
		),
	)

const planned = Effect.gen(function* () {
	const provider = yield* IngestKeys.Provider
	const result = yield* provider.diff!({
		id: "ingest",
		fqn: "test/ingest",
		instanceId: "i-1",
		olds: {},
		news: {},
		output: {
			publicKey: Redacted.make("maple_pk_a"),
			privateKey: Redacted.make("maple_sk_a"),
			publicRotatedAt: "2026-01-01T00:00:00.000Z",
			privateRotatedAt: "2026-01-01T00:00:00.000Z",
		},
		oldBindings: [],
		newBindings: [],
	})
	return result?.action
})

describe("Maple.IngestKeys", () => {
	it.effect("plans nothing while the keys are the ones in state", () =>
		Effect.gen(function* () {
			expect(yield* planned).toBeUndefined()
		}).pipe(Effect.provide(apiWith("maple_pk_a", "maple_sk_a"))),
	)

	it.effect("plans an update after the private key is rolled", () =>
		Effect.gen(function* () {
			expect(yield* planned).toBe("update")
		}).pipe(Effect.provide(apiWith("maple_pk_a", "maple_sk_b"))),
	)

	it.effect("plans an update after the public key is rolled", () =>
		Effect.gen(function* () {
			expect(yield* planned).toBe("update")
		}).pipe(Effect.provide(apiWith("maple_pk_b", "maple_sk_a"))),
	)
})
