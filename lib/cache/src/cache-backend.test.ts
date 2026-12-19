import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect } from "effect"
import { makeMemoryBackend } from "./cache-backend"

const HOUR_MS = 3_600_000

describe("makeMemoryBackend", () => {
	it.effect("drops expired entries whose keys are never read again", () =>
		Effect.gen(function* () {
			const backend = makeMemoryBackend()
			yield* backend.put("pinned", "live", "kept", 100_000 * 3600, 0)
			// One key per hour with a one-hour TTL: each is expired before the next is written.
			yield* Effect.forEach(Arr.range(1, 5000), (hour) =>
				backend.put("baseline", `org_1:${hour}`, hour, 3600, hour * HOUR_MS * 2),
			)

			assert.isBelow(backend.size(), 1000)
			assert.strictEqual(yield* backend.get("pinned", "live", 5000 * HOUR_MS * 2), "kept")
		}),
	)

	it.effect("keeps every entry that has not expired", () =>
		Effect.gen(function* () {
			const backend = makeMemoryBackend()
			const keys = Arr.range(1, 2000)
			yield* Effect.forEach(keys, (n) => backend.put("bucket", `k${n}`, n, 3600, n))
			const values = yield* Effect.forEach(keys, (n) => backend.get("bucket", `k${n}`, 5000))

			assert.deepStrictEqual(values, keys)
		}),
	)

	it.effect("drops expired entries before evicting live entries on overflow", () =>
		Effect.gen(function* () {
			const backend = makeMemoryBackend({ maxEntries: 2 })
			yield* backend.put("b", "live", "stay", 3600, 0)
			yield* backend.put("b", "short", "gone", 10, 0)
			// At t=20s, `short` has expired; inserting `fresh` should drop `short`, not `live`.
			yield* backend.put("b", "fresh", "new", 3600, 20_000)

			assert.strictEqual(backend.size(), 2)
			assert.strictEqual(yield* backend.get("b", "live", 20_001), "stay")
			assert.strictEqual(yield* backend.get("b", "fresh", 20_001), "new")
			assert.isUndefined(yield* backend.get("b", "short", 20_001))
		}),
	)
})
