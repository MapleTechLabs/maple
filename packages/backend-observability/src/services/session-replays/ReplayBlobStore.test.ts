import { describe, it } from "@effect/vitest"
import { expect } from "vitest"
import { Effect, Layer, Option, Array as Arr, String as Str } from "effect"
import { type ObjectStore, ReplayBlobBucket } from "@maple/backend-platform/bindings"
import { MAX_REPLAY_CHUNK_DECOMPRESSED_BYTES, ReplayBlobStore, replayObjectKey } from "./ReplayBlobStore"

const gzip = (text: string): Effect.Effect<Uint8Array> =>
	Effect.promise(async () => {
		const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))
		return new Uint8Array(await new Response(stream).arrayBuffer())
	})

/** Minimal stand-in for the bucket port. */
const fakeBucket = (objects: Record<string, Uint8Array>, onGet?: (key: string) => void): ObjectStore => ({
	getBytes: (key) =>
		Effect.sync(() => {
			onGet?.(key)
			return Option.fromNullishOr(objects[key])
		}),
})

const runWithBucket = <A>(
	bucket: ObjectStore,
	program: (store: typeof ReplayBlobStore.Service) => Effect.Effect<A>,
) =>
	Effect.gen(function* () {
		const store = yield* ReplayBlobStore
		return yield* program(store)
	}).pipe(
		Effect.provide(ReplayBlobStore.layer.pipe(Layer.provide(Layer.succeed(ReplayBlobBucket, bucket)))),
	)

describe("ReplayBlobStore.hydrate", () => {
	const events = '[{"type":2,"timestamp":1}]'

	it.live("drops a chunk whose object is not valid gzip rather than failing the request", () =>
		Effect.gen(function* () {
			const bucket = fakeBucket({
				"v1/org_1/sess_1/00000000.json.gz": new TextEncoder().encode("not gzip"),
				"v1/org_1/sess_1/00000001.json.gz": yield* gzip(events),
			})
			const result = yield* runWithBucket(bucket, (store) =>
				store.hydrate("org_1", "sess_1", [
					{ chunkSeq: 0, events: "" },
					{ chunkSeq: 1, events: "" },
				]),
			)
			expect(result).toEqual([{ chunkSeq: 1, events }])
		}),
	)

	it.live("preserves chunk order despite concurrent fetches", () =>
		Effect.gen(function* () {
			const objects: Record<string, Uint8Array> = {}
			for (let seq = 0; seq < 20; seq++) {
				objects[replayObjectKey(30, "org_1", "sess_1", seq)] = yield* gzip(`[${seq}]`)
			}
			const result = yield* runWithBucket(fakeBucket(objects), (store) =>
				store.hydrate(
					"org_1",
					"sess_1",
					Array.from({ length: 20 }, (_, seq) => ({
						chunkSeq: seq,
						events: "",
						retentionDays: 30,
					})),
				),
			)
			expect(Arr.map(result, (chunk) => chunk.events)).toEqual(
				Array.from({ length: 20 }, (_, seq) => `[${seq}]`),
			)
		}),
	)

	it.live("hydrates chunks up to the 15 MiB ingest ceiling and drops only chunks exceeding it", () =>
		Effect.gen(function* () {
			const largeValid = Str.repeat(7_000_000)(" ")
			const oversized = Str.repeat(MAX_REPLAY_CHUNK_DECOMPRESSED_BYTES + 1)(" ")
			const bucket = fakeBucket({
				"v1/org_1/sess_1/00000000.json.gz": yield* gzip(oversized),
				"v1/org_1/sess_1/00000001.json.gz": yield* gzip(largeValid),
				"v1/org_1/sess_1/00000002.json.gz": yield* gzip(events),
			})
			const result = yield* runWithBucket(bucket, (store) =>
				store.hydrate("org_1", "sess_1", [
					{ chunkSeq: 0, events: "" },
					{ chunkSeq: 1, events: "" },
					{ chunkSeq: 2, events: "" },
				]),
			)
			expect(result).toEqual([
				{ chunkSeq: 1, events: largeValid },
				{ chunkSeq: 2, events },
			])
		}),
	)

	it.live("is a no-op when the binding is absent", () =>
		Effect.gen(function* () {
			// Self-hosted and the Docker image of this API have no R2 at all. Every
			// row there carries its payload inline, so hydration must pass through
			// rather than erroring on a missing binding.
			const chunks = [
				{ chunkSeq: 0, events },
				{ chunkSeq: 1, events: "" },
			]
			const result = yield* Effect.gen(function* () {
				const store = yield* ReplayBlobStore
				return yield* store.hydrate("org_1", "sess_1", chunks)
			}).pipe(Effect.provide(ReplayBlobStore.layer))
			expect(result).toEqual(chunks)
		}),
	)
})
