import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { clickhouseConfig } from "./executor-test-support"
import { makeClientCache } from "./client-cache"
import type { WarehouseRoute } from "./ports"

const route = (key: string, headers?: Readonly<Record<string, string>>): WarehouseRoute => ({
	source: "org-byo",
	clientCacheKey: key,
	config: { ...clickhouseConfig, ...(headers ? { headers } : undefined) },
})
const countingCache = () => {
	let created = 0
	const get = makeClientCache(() =>
		Effect.sync(() => {
			created++
			return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
		}),
	)
	return { get, count: () => created }
}

describe("client cache", () => {
	it.effect("rebuilds clients when custom headers change, independent of key order", () =>
		Effect.gen(function* () {
			const { get, count } = countingCache()
			const original = yield* get(route("read", { id: "1", token: "a" }))
			assert.strictEqual(yield* get(route("read", { token: "a", id: "1" })), original)
			assert.notStrictEqual(yield* get(route("read", { id: "1", token: "b" })), original)
			assert.strictEqual(count(), 2)
		}),
	)
	it.effect("expires after 30 seconds from creation and isolates executor instances", () =>
		Effect.gen(function* () {
			const { get } = countingCache()
			const read = route("read")
			const original = yield* get(read)
			assert.notStrictEqual(yield* countingCache().get(read), original)
			yield* TestClock.adjust("29999 millis")
			assert.strictEqual(yield* get(read), original)
			yield* TestClock.adjust("1 millis")
			assert.notStrictEqual(yield* get(read), original)
		}),
	)
	it.effect("evicts the oldest entry when capacity is exceeded", () =>
		Effect.gen(function* () {
			const { get, count } = countingCache()
			for (let i = 0; i < 260; i++) {
				yield* TestClock.adjust("1 millis")
				yield* get(route("read:" + i))
			}
			assert.strictEqual(count(), 260)
			yield* get(route("read:0"))
			assert.strictEqual(count(), 261)
			yield* get(route("read:259"))
			assert.strictEqual(count(), 261)
		}),
	)
})
