import { Array as Arr, Context, Effect, Layer, Number as Num, Option, Schema, String as Str } from "effect"
import { MAX_REPLAY_RANGE_PAYLOAD_BYTES } from "@maple/domain/http/v2"
import { type ObjectStore, ReplayBlobBucket } from "@maple/backend/platform/bindings"

// The ingest gateway stores each replay chunk's gzipped rrweb array as an
// object and writes a `session_replay_events` row that carries only the chunk's
// metadata, with an empty `Events`. This service turns those rows back into the
// inline payloads the player already expects, so the HTTP response shape is
// unchanged.
//
// Two states are normal, not errors:
//
//   - **No bucket.** Self-hosted installs and the Docker image of this API have
//     no R2, so no host provides `ReplayBlobBucket` and hydration becomes a
//     no-op.
//   - **Non-empty `events` on a row.** That row predates the R2 cutover, or was
//     written by a gateway with no bucket. It passes through untouched. This is
//     the dual-read, and it is the whole migration strategy: no backfill, the old
//     rows age out on their own TTL.
//
// An org on its own ClickHouse still has its chunks stored as objects by the
// hosted gateway. Its rows omit `RetentionDays` and read the column default, so
// the gateway keys those objects under the default period to match.

/**
 * Object key for one replay chunk.
 *
 * **Must stay byte-identical to `replay_object_key` in `apps/ingest/src/r2.rs`.**
 * Nothing at runtime cross-checks the two — a divergence reads as "every
 * recording is empty", so the shared shape is asserted in both test suites.
 */
export const replayObjectKey = (
	retentionDays: number,
	orgId: string,
	sessionId: string,
	chunkSeq: number,
): string => `${replayRetentionPrefix(retentionDays)}${legacyReplayObjectKey(orgId, sessionId, chunkSeq)}`

/** The bucket prefix one retention period's objects live under; each has its own lifecycle rule. */
export const replayRetentionPrefix = (retentionDays: number): string => `r${retentionDays}/`

/** Where objects were written before keys carried their period; kept readable until they expire. */
export const legacyReplayObjectKey = (orgId: string, sessionId: string, chunkSeq: number): string =>
	`v1/${orgId}/${sessionId}/${Str.padStart(8, "0")(String(chunkSeq))}.json.gz`

/** The subset of a `session_replay_events` row hydration needs. */
export interface HydratableChunk {
	readonly chunkSeq: number
	readonly events: string
	/** The row's stamped period, which names the object's key prefix. */
	readonly retentionDays?: number
}

export interface ReplayBlobStoreApi {
	/**
	 * Fill in `events` for every blob-backed chunk, preserving order.
	 *
	 * Chunks whose object is missing are **dropped**, not failed: a single
	 * absent chunk should cost you that slice of the recording, not the whole
	 * session. This matches how the player already tolerates a chunk it can't
	 * parse.
	 */
	readonly hydrate: <T extends HydratableChunk>(
		orgId: string,
		sessionId: string,
		chunks: readonly T[],
	) => Effect.Effect<T[]>
}

// Chunk fetches are independent; the player needs all of them before it can
// build the Replayer, so latency is the max, not the sum — but only if they
// overlap. Sequential gets across a long session would be a visible regression
// against the single ClickHouse round trip this replaces.
const FETCH_CONCURRENCY = 8

export class ReplayChunkDecodeError extends Schema.TaggedError<ReplayChunkDecodeError>()(
	"@maple/backend/platform/ReplayChunkDecodeError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/** Hard ceiling on a single decompressed replay chunk to stop gzip bombs before buffering. */
export const MAX_REPLAY_CHUNK_DECOMPRESSED_BYTES = MAX_REPLAY_RANGE_PAYLOAD_BYTES

const decodeGzip = (
	bytes: Uint8Array,
	maxBytes: number = MAX_REPLAY_CHUNK_DECOMPRESSED_BYTES,
): Effect.Effect<string, ReplayChunkDecodeError> =>
	Effect.acquireUseRelease(
		Effect.sync(() =>
			new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")).getReader(),
		),
		(reader) => {
			const decoder = new TextDecoder()
			const parts: string[] = []
			const readNext = (totalBytes: number): Effect.Effect<string, ReplayChunkDecodeError> =>
				Effect.tryPromise({
					try: () => reader.read(),
					catch: (cause) =>
						new ReplayChunkDecodeError({
							message: "Failed to gunzip replay chunk",
							cause,
						}),
				}).pipe(
					Effect.flatMap((chunk) => {
						if (chunk.done) {
							parts.push(decoder.decode())
							return Effect.succeed(Arr.join(parts, ""))
						}
						const nextTotal = Num.sum(totalBytes, chunk.value.byteLength)
						if (nextTotal > maxBytes) {
							return Effect.tryPromise({
								try: () => reader.cancel("Replay chunk exceeds decompressed byte limit"),
								catch: () => undefined,
							}).pipe(
								Effect.ignore,
								Effect.andThen(
									Effect.fail(
										new ReplayChunkDecodeError({
											message: `Decompressed replay chunk exceeds ${maxBytes} byte limit`,
											cause: `size>${maxBytes}`,
										}),
									),
								),
							)
						}
						parts.push(decoder.decode(chunk.value, { stream: true }))
						return readNext(nextTotal)
					}),
				)
			return readNext(0)
		},
		(reader) =>
			Effect.sync(() => {
				reader.releaseLock()
			}),
	)

const makeHydrate =
	(bucket: ObjectStore) =>
	<T extends HydratableChunk>(orgId: string, sessionId: string, chunks: readonly T[]) =>
		Effect.forEach(
			chunks,
			(chunk) => {
				// Pre-cutover row: the payload is already in hand.
				if (chunk.events !== "") return Effect.succeedSome(chunk)
				const legacyKey = legacyReplayObjectKey(orgId, sessionId, chunk.chunkSeq)
				const key =
					chunk.retentionDays === undefined
						? legacyKey
						: replayObjectKey(chunk.retentionDays, orgId, sessionId, chunk.chunkSeq)
				// A row stamped before keys carried the period points at the legacy key.
				const fetch =
					key === legacyKey
						? bucket.getBytes(key)
						: bucket
								.getBytes(key)
								.pipe(Effect.filterOrElse(Option.isSome, () => bucket.getBytes(legacyKey)))
				return fetch.pipe(
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.succeed(Option.none<T>()),
							onSome: (bytes) =>
								decodeGzip(bytes).pipe(
									Effect.map((events) => Option.some({ ...chunk, events })),
								),
						}),
					),
					// A failed fetch degrades the recording rather than the request.
					// Logged at warning because a nonzero rate here means either the
					// bucket lifecycle is outrunning the table TTL or the ingest-side
					// key scheme has drifted from this one.
					Effect.catch((cause) =>
						Effect.logWarning("replay chunk payload unavailable").pipe(
							Effect.annotateLogs({ orgId, sessionId, key, cause: String(cause) }),
							Effect.as(Option.none<T>()),
						),
					),
				)
			},
			{ concurrency: FETCH_CONCURRENCY },
		).pipe(Effect.map(Arr.getSomes))

export class ReplayBlobStore extends Context.Service<ReplayBlobStore, ReplayBlobStoreApi>()(
	"@maple/backend/platform/ReplayBlobStore",
	{
		make: Effect.gen(function* () {
			const bucket = yield* Effect.serviceOption(ReplayBlobBucket)
			if (Option.isNone(bucket)) {
				// Expected on self-hosted / Docker / tests. Every row will carry its
				// payload inline there, so hydration has nothing to do.
				return { hydrate: (_orgId, _sessionId, chunks) => Effect.succeed([...chunks]) }
			}
			return { hydrate: makeHydrate(bucket.value) }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
