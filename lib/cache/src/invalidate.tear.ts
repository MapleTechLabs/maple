import { fail, g, generated, knownBug, test } from "@maple/oracle/simulation"
import * as Oracle from "@maple/oracle/simulation"
import { Effect, Fiber, Number as Num } from "effect"
import { createHash } from "node:crypto"
import { makeMemoryBackend } from "./cache-backend"
import { makeEdgeCacheService } from "./edge-cache"
import { makeOutboundSlotsCell } from "./outbound-slots"

// Requests read a value through the cache while its source changes. Whoever changes the source
// evicts the entry afterwards, as the membership webhook does. Once every read and eviction has
// ended, the cache may be empty but never serves an answer older than the source.
const TTL_SECONDS = 300

/** WebCrypto hashes on a thread pool, outside tear's control; the same digest, on this thread. */
crypto.subtle.digest = (_algorithm, data) => {
	const bytes = ArrayBuffer.isView(data)
		? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
		: new Uint8Array(data)
	return Promise.resolve(new Uint8Array(createHash("sha256").update(bytes).digest()).buffer)
}

interface Read {
	readonly startMs: number
	readonly computeMs: number
}
interface Life {
	readonly reads: ReadonlyArray<Read>
	/** When the source changes; the eviction follows at once. */
	readonly changes: ReadonlyArray<number>
}
interface Reply {
	readonly source: number
	readonly served: number
	/** Whether a lookup was still to store its value when the source last changed. */
	readonly overlapped: boolean
	readonly slotsHeld: number
}

const live = (bug: string | undefined, { reads, changes }: Life) =>
	Effect.gen(function* () {
		const slots = makeOutboundSlotsCell()
		const cache = makeEdgeCacheService(makeMemoryBackend(), 40, slots)
		const entry = { bucket: "org-membership", key: "user_1" }
		let source = 0
		let lookups = 0
		let overlapped = false
		const read = (computeMs: number) =>
			Effect.suspend(() => {
				let looking = false
				return cache
					.getOrCompute(
						{ ...entry, ttlSeconds: TTL_SECONDS },
						Effect.gen(function* () {
							lookups = Num.increment(lookups)
							looking = true
							const value = source
							if (computeMs > 0) yield* Effect.sleep(computeMs)
							return value
						}),
					)
					.pipe(
						Effect.ensuring(
							Effect.sync(() => {
								if (looking) lookups = Num.decrement(lookups)
							}),
						),
					)
			})
		const readers = yield* Effect.forEach(reads, ({ startMs, computeMs }) =>
			Effect.forkChild(Effect.andThen(Effect.sleep(startMs), read(computeMs))),
		)
		const writers = yield* Effect.forEach(changes, (atMs) =>
			Effect.forkChild(
				Effect.gen(function* () {
					yield* Effect.sleep(atMs)
					source = Num.increment(source)
					// Only the last change counts: its eviction clears whatever earlier lookups left.
					overlapped = lookups > 0
					// The planted fault: the change is never followed by an eviction.
					if (bug !== "no-eviction") yield* cache.invalidate(entry)
				}),
			),
		)
		yield* Effect.forEach(readers, (fiber) => Fiber.await(fiber), { discard: true })
		yield* Effect.forEach(writers, (fiber) => Fiber.await(fiber), { discard: true })
		const { value } = yield* read(0)
		return { source, served: value, overlapped, slotsHeld: slots.held() } satisfies Reply
	})

const edge = Oracle.effectHost({
	open: (bug) => bug,
	maxOpsBeforeYield: 32,
	run: (bug, life: Life) => live(bug, life),
	observe: () => null,
})

const lives = g.object({
	reads: g.array(
		g.object({
			startMs: g.element([0, 1, 10, 50] as const),
			computeMs: g.element([0, 5, 20, 100] as const),
		}),
		{ maxLen: 4 },
	),
	changes: g.array(g.element([0, 1, 5, 15, 60] as const), { maxLen: 3 }),
})

const id = "cache-invalidation"

export default test({
	id,
	bug: "no-eviction",
	maxSteps: 1,
	hosts: { app: edge },
	choices: () => [generated("Life", lives)],
	act: (w, life: Life) => {
		w.hosts.app.send(life)
	},
	reply(_w, _sent, reply) {
		const { source, served, overlapped, slotsHeld } = reply as Reply
		if (slotsHeld !== 0) fail(`${id}.slot-leak`, `${slotsHeld} slots still held`)
		if (served > source) fail(`${id}.future`, "a value the source never had")
		// A read that computed before the change writes after the eviction, and undoes it for a whole TTL.
		if (served < source && overlapped) knownBug(`${id}.stale-after-overlap`)
		if (served < source) fail(`${id}.stale`, `served version ${served}, the source is at ${source}`)
	},
})
